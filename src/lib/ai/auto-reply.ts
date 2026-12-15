import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { broadcastTranscriptText, loadRecentBroadcast } from './broadcast-context'
import { retrieveKnowledge } from './knowledge'
import {
  buildLeadCheckPrompt,
  extractLead,
  hasOpenDeal,
  LEAD_CAPTURE_NOTE,
  parseLeadCheck,
  saveLeadDeal,
  type CapturedLead,
} from './leads'
import { AllModelsBusyError, failoverKind, generateWithFallback } from './model-chain'
import { buildSystemPrompt } from './defaults'
import { buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import {
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import {
  sendTypingIndicator,
  getMediaUrl,
  downloadMedia,
} from '@/lib/whatsapp/meta-api'
import {
  AI_BUSINESS_PICKER_TEXT,
  AI_BUSINESS_WELCOME_ASK_PREFIX,
  businessWelcomeAskText,
  unclearBusinessNote,
  businessChosenNote,
  businessWelcomeText,
  businessGreetingText,
  HANDOFF_SECOND_LOOK_NOTE,
  GENERIC_GREETING_TEXT,
  isGreeting,
  buildBusinessInstructions,
  buildClassifierPrompt,
  businessFromReplyId,
  classifierMessages,
  combineInstructions,
  loadActiveBusinesses,
  parseClassification,
  parseSwitch,
  type AiBusiness,
} from './businesses'
import type { AiConfig, ChatImage, ChatMessage, GenerateResult } from './types'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'

/** Sent to the customer when the AI hands a conversation to a human. */
export const AI_HANDOFF_MESSAGE =
  "Sure! I'll pass this to our team, someone will reply here shortly."

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string
  /** Id of the button / list row the customer tapped, when the inbound
   *  is a tap. Only the business-choice buttons reach the bot. */
  interactiveReplyId?: string | null
  /** The inbound is a tap on a quick-reply button of a template we sent
   *  (its label is in the chat). The bot stands down if an
   *  `interactive_reply` automation may answer it. */
  templateButtonTap?: boolean
  /** Meta media id of an image the customer sent in this inbound. The
   *  bot downloads it and shows it to the model (vision). */
  inboundImageMediaId?: string | null
  /** How many times this reply was already queued because every model
   *  was busy (0 / absent for a fresh inbound). */
  pendingAttempts?: number
}

/** Largest image (bytes) we pass to the model. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const busy = await runAutoReply(args)
  if (!busy) {
    // Answered (or nothing to answer): any reply still queued for this
    // conversation is covered by this one.
    await clearPendingReply(args.conversationId)
    return
  }
  // Every model is out of quota / down, or the account is over its reply
  // rate. Stay silent: if there is room again soon, wait for it here;
  // otherwise queue the reply and send it later (see `retryDueAiReplies`).
  const wait = busy.getTime() - Date.now()
  if (!args.pendingAttempts && wait <= IN_PROCESS_WAIT_MS) {
    await sleep(Math.max(0, wait) + 500)
    const again = await runAutoReply({ ...args, pendingAttempts: 1 })
    if (!again) return
    await queuePendingReply({ ...args, pendingAttempts: 1 }, again)
    return
  }
  await queuePendingReply(args, busy)
}

/**
 * Send the queued auto-replies whose models should be free again. Run
 * from the webhook (any incoming WhatsApp event) and from the cron
 * endpoint. Each row is claimed by deleting it, so two runs never send
 * the same reply; one that is still busy is queued again.
 */
export async function retryDueAiReplies(
  opts: { accountId?: string; limit?: number } = {},
): Promise<number> {
  const db = supabaseAdmin()
  let query = db
    .from('ai_pending_replies')
    .select('*')
    .lte('retry_at', new Date().toISOString())
    .order('retry_at', { ascending: true })
    .limit(opts.limit ?? 5)
  if (opts.accountId) query = query.eq('account_id', opts.accountId)
  const { data, error } = await query
  if (error) {
    console.error('[ai auto-reply] loading queued replies failed:', error)
    return 0
  }
  let sent = 0
  for (const row of (data ?? []) as PendingReplyRow[]) {
    const { data: claimed } = await db
      .from('ai_pending_replies')
      .delete()
      .eq('conversation_id', row.conversation_id)
      .eq('retry_at', row.retry_at)
      .select('conversation_id')
    if (!claimed || claimed.length === 0) continue // someone else took it
    // WhatsApp only lets us reply within 24h of the customer's message.
    if (Date.now() - Date.parse(row.created_at) > PENDING_MAX_AGE_MS) continue
    // Already answered since (by a person, or by the bot on a newer
    // message)? Then there is nothing left to reply to.
    const { data: last } = await db
      .from('messages')
      .select('sender_type')
      .eq('conversation_id', row.conversation_id)
      .order('created_at', { ascending: false })
      .limit(1)
    if (last?.[0] && last[0].sender_type !== 'customer') continue
    await dispatchInboundToAiReply({
      accountId: row.account_id,
      conversationId: row.conversation_id,
      contactId: row.contact_id,
      configOwnerUserId: row.config_owner_user_id,
      inboundMessageId: row.inbound_message_id ?? undefined,
      interactiveReplyId: row.interactive_reply_id,
      inboundImageMediaId: row.inbound_image_media_id,
      pendingAttempts: row.attempts + 1,
    })
    sent++
  }
  return sent
}

interface PendingReplyRow {
  conversation_id: string
  account_id: string
  contact_id: string
  config_owner_user_id: string
  inbound_message_id: string | null
  interactive_reply_id: string | null
  inbound_image_media_id: string | null
  retry_at: string
  attempts: number
  created_at: string
}

/** Queued replies older than this are dropped (24h WhatsApp window). */
const PENDING_MAX_AGE_MS = 23 * 60 * 60 * 1000

async function queuePendingReply(args: DispatchArgs, retryAt: Date): Promise<void> {
  try {
    const row: Record<string, unknown> = {
      conversation_id: args.conversationId,
      account_id: args.accountId,
      contact_id: args.contactId,
      config_owner_user_id: args.configOwnerUserId,
      inbound_message_id: args.inboundMessageId ?? null,
      interactive_reply_id: args.interactiveReplyId ?? null,
      inbound_image_media_id: args.inboundImageMediaId ?? null,
      retry_at: retryAt.toISOString(),
      attempts: args.pendingAttempts ?? 0,
    }
    // A new customer message restarts the 24h window; a retry keeps it.
    if (!args.pendingAttempts) row.created_at = new Date().toISOString()
    const { error } = await supabaseAdmin()
      .from('ai_pending_replies')
      .upsert(row, { onConflict: 'conversation_id' })
    if (error) console.error('[ai auto-reply] queueing the reply failed:', error)
  } catch (err) {
    console.error('[ai auto-reply] queueing the reply failed:', err)
  }
}

async function clearPendingReply(conversationId: string): Promise<void> {
  try {
    await supabaseAdmin()
      .from('ai_pending_replies')
      .delete()
      .eq('conversation_id', conversationId)
  } catch {
    // Best-effort: a stale row is skipped by `retryDueAiReplies`, which
    // checks the conversation was not answered since.
  }
}

/** Longest we keep a webhook call alive waiting for a model to free up. */
const IN_PROCESS_WAIT_MS = 120_000

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** One attempt. Returns when every model will be free again, if they
 *  were all busy; nothing otherwise. Never throws. */
async function runAutoReply(args: DispatchArgs): Promise<Date | void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    interactiveReplyId,
    inboundImageMediaId,
  } = args

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in(
        'trigger_type',
        args.templateButtonTap
          ? ['new_message_received', 'keyword_match', 'interactive_reply']
          : ['new_message_received', 'keyword_match'],
      )
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select(
        'assigned_agent_id, ai_autoreply_disabled, ai_reply_count, ai_business_id',
      )
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    if (conv.assigned_agent_id) return // a human owns this thread
    if (conv.ai_autoreply_disabled) return // handed off / turned off here

    // A customer coming back after a long silence starts a new enquiry:
    // it gets a fresh reply budget (and, below, the business is worked
    // out again).
    const returned = await returnedAfterSilence(db, conversationId)
    let replyCount: number = conv.ai_reply_count ?? 0
    if (returned && replyCount > 0) {
      const { error: resetErr } = await db
        .from('conversations')
        .update({ ai_reply_count: 0 })
        .eq('id', conversationId)
      if (resetErr) console.error('[ai auto-reply] resetting the reply count failed:', resetErr)
      else replyCount = 0
    }

    // A broadcast the customer may be answering. It isn't stored as a
    // chat message, so it is added to the transcript here (by time).
    const broadcast = await loadRecentBroadcast(db, accountId, contactId)
    const answeringBroadcast =
      !!broadcast && (await isReplyToBroadcast(db, conversationId, broadcast.sentAt))
    const broadcastMessage: ChatMessage | null = broadcast?.text
      ? { role: 'assistant', content: broadcastTranscriptText(broadcast.text) }
      : null

    // Our own fixed hand-off notices carry no information, and a model
    // that sees several of them tends to repeat the pattern — drop them.
    const messages = (
      await buildConversationContext(
        db,
        conversationId,
        undefined,
        broadcast && broadcastMessage ? { at: broadcast.sentAt, message: broadcastMessage } : null,
      )
    ).filter((m) => !(m.role === 'assistant' && m.content === AI_HANDOFF_MESSAGE))
    // A reply to the broadcast starts a new topic: what came before it
    // is about something else.
    if (answeringBroadcast && broadcastMessage) {
      const at = messages.indexOf(broadcastMessage)
      if (at > 0) messages.splice(0, at)
    }

    /**
     * Stop auto-replying on this thread and hand it to a human: (a) pause
     * the bot here (sticky until re-enabled), (b) route the conversation
     * to the configured handoff agent — null leaves it in the shared
     * queue — (c) leave a short internal note so whoever picks it up has
     * context, and (d) tell the customer a person is coming. Assigning
     * fires the `on_conversation_assigned` trigger, which notifies the
     * agent.
     */
    const handOff = async () => {
      const summary = buildHandoffSummary({ messages, replyCount })
      await db
        .from('conversations')
        .update({ ai_autoreply_disabled: true, ai_handoff_summary: summary })
        .eq('id', conversationId)
      // Only set the assignee when a target is configured AND the thread
      // isn't already owned — never stomp an existing human assignment.
      if (config.handoffAgentId) {
        await db
          .from('conversations')
          .update({ assigned_agent_id: config.handoffAgentId })
          .eq('id', conversationId)
          .is('assigned_agent_id', null)
      }
      // Best-effort: the handoff above has already happened.
      try {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text: AI_HANDOFF_MESSAGE,
          aiGenerated: true,
        })
      } catch (err) {
        console.error('[ai auto-reply] handoff message failed:', err)
      }
    }

    // The bot has used its replies on this enquiry: rather than going
    // quiet (the customer would get no answer and nobody would know),
    // hand the conversation to a person.
    if (replyCount >= config.autoReplyMaxPerConversation) {
      if (messages.length === 0) return
      console.info('[ai auto-reply] decision', {
        conversationId,
        replyLimitReached: true,
        handoff: true,
      })
      await handOff()
      return
    }

    // Several businesses on one number: which one is this about? A tap
    // on one of our choice buttons answers it outright.
    const businesses = await loadActiveBusinesses(db, accountId)
    let business: AiBusiness | null =
      businesses.find((b) => b.id === conv.ai_business_id) ?? null
    // A customer coming back after a long silence starts a new enquiry:
    // forget the business and work it out again (or ask).
    let freshStart = false
    if (business && businesses.length > 1 && returned) {
      business = null
      freshStart = true
    }
    // Replying to a broadcast: answer for the business it was sent for
    // (or, if none was chosen, work it out from the broadcast and reply).
    if (answeringBroadcast) {
      freshStart = false
      const campaignBusiness = broadcast?.businessId
        ? (businesses.find((b) => b.id === broadcast.businessId) ?? null)
        : null
      if (campaignBusiness) {
        business = campaignBusiness
        if (conv.ai_business_id !== campaignBusiness.id) {
          await saveBusiness(db, conversationId, campaignBusiness.id)
        }
      } else if (businesses.length > 1) {
        business = null
      }
    }
    const tapped = businessFromReplyId(interactiveReplyId, businesses)
    if (tapped) {
      business = tapped
      // The tap's label is in the transcript; say it in words instead.
      if (messages.at(-1)?.role === 'user') messages.pop()
      messages.push({ role: 'user', content: `I'd like to know about ${tapped.name}.` })
      await saveBusiness(db, conversationId, tapped.id)
    } else if (interactiveReplyId) {
      return // a tap on something else — not ours to answer
    }

    if (messages.length === 0) return

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → the
    // reply waits (like when every model is busy) and is sent once there
    // is room, spread over the next minute so a queue doesn't come back
    // all at once.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — replying later.`,
      )
      return new Date(acctLimit.reset + Math.floor(Math.random() * 60_000))
    }

    // Every gate has passed — we're committed to attempting a reply, so
    // show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first, so there's
    // nothing to undo on the handoff / no-text path. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    if (inboundMessageId) {
      await showTypingIndicator(db, accountId, inboundMessageId)
    }

    // Let a vision model see the image the customer just sent.
    if (inboundImageMediaId) {
      const image = await loadInboundImage(db, accountId, inboundImageMediaId)
      if (image) attachImageToLastUserTurn(messages, image)
    }

    // Extra instruction for every answer in this run (set when the
    // business is still unclear).
    let baseNote: string | null = null

    // Lead capture: the model flags real buying intent; we turn it into
    // a deal (see `saveLeadDeal`).
    const leadCaptureOn = !!(config.leadPipelineId && config.leadStageId)
    let capturedLead: CapturedLead | null = null

    const logUsage = (
      usage: GenerateResult['usage'],
      used: GenerateResult['usedModel'] = undefined,
    ) => {
      // Fire-and-forget so it never adds latency to the customer-facing
      // send: `logAiUsage` swallows its own errors, so the floating
      // promise can't reject. Logged whatever the outcome — the provider
      // call happened either way.
      void logAiUsage(db, {
        accountId,
        conversationId,
        mode: 'auto_reply',
        provider: used?.provider ?? config.provider,
        model: used?.model ?? config.model,
        usage,
      })
    }

    if (businesses.length > 0 && !business) {
      if (businesses.length === 1) {
        business = businesses[0]
      } else if (
        !isGreeting(latestUserMessage(messages)) ||
        (answeringBroadcast && !!broadcastMessage)
      ) {
        // After a long silence, judge by the new message alone — the old
        // history is about the previous enquiry.
        const recent = freshStart ? messages.slice(-1) : messages
        business = await classifyBusiness(accountId, config, businesses, recent, logUsage)
      }
      if (business) {
        await saveBusiness(db, conversationId, business.id)
      } else if (shouldWelcome(messages, businesses, freshStart)) {
        // Still unclear (e.g. just "hi"): welcome the customer and ask
        // what they are looking for; their answer tells us the business.
        if (
          inboundMessageId &&
          (await hasNewerInbound(db, conversationId, inboundMessageId))
        ) {
          return
        }
        if (!(await claimReplySlot(db, conversationId, config))) return
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text: businessWelcomeAskText(businesses),
          aiGenerated: true,
        })
        console.info('[ai auto-reply] decision', {
          conversationId,
          business: null,
          welcomed: true,
        })
        return
      } else {
        // We already welcomed them and it is still unclear: answer in
        // general, and ask which business if the answer depends on it.
        baseNote = unclearBusinessNote(businesses)
      }
    }

    let result = await answerFor(business, baseNote)
    let text = result.text
    let handoff = result.handoff

    // The customer moved on to another business on this number: switch
    // the conversation over and answer again, once, for that business.
    let switched = false
    if (business && businesses.length > 1) {
      const sw = parseSwitch(text, businesses)
      text = sw.text
      // A bare greeting is never a reason to change business.
      if (
        sw.target &&
        sw.target.id !== business.id &&
        !isGreeting(latestUserMessage(messages))
      ) {
        business = sw.target
        await saveBusiness(db, conversationId, business.id)
        switched = true
        // The earlier history is about the other business (quotes,
        // hand-offs…) and pulls the model toward handing off again:
        // answer the new enquiry on its own.
        messages.splice(0, messages.length - 1)
        result = await answerFor(business, null)
        handoff = result.handoff
        text = parseSwitch(result.text, businesses).text
      }
    }

    // Weaker models hand off too eagerly. When the business details (or
    // retrieved knowledge) may already hold the answer to a real
    // question, take one more look before pulling in a human.
    if (
      handoff &&
      !tapped &&
      (business || result.knowledgeUsed) &&
      !isGreeting(latestUserMessage(messages))
    ) {
      const second = await answerFor(
        business,
        [baseNote, HANDOFF_SECOND_LOOK_NOTE].filter(Boolean).join('\n\n'),
      )
      const parsed = parseSwitch(second.text, businesses)
      if (!second.handoff && parsed.text) {
        handoff = false
        text = parsed.text
      }
    }

    // A fresh tap on a business button is never a reason to hand off:
    // if the model bails (it has no question to answer yet), welcome the
    // customer to that business and ask what they'd like to know.
    if (tapped && business && (handoff || !text)) {
      handoff = false
      text = businessWelcomeText(business)
    }

    // Nor is a plain greeting ("hi", "hello"): greet back and ask how we
    // can help, rather than pulling a human in for small talk.
    if (
      !tapped &&
      (handoff || !text) &&
      isGreeting(latestUserMessage(messages))
    ) {
      handoff = false
      text = business ? businessGreetingText(business) : GENERIC_GREETING_TEXT
    }

    console.info('[ai auto-reply] decision', {
      conversationId,
      business: business?.name ?? null,
      tapped: !!tapped,
      switched,
      handoff: handoff || !text,
    })

    // The reply carried no lead marker (weaker models often drop it, above
    // all when handing off): check the chat for buying intent separately,
    // once per chat — not when it already has an open deal.
    if (
      leadCaptureOn &&
      !capturedLead &&
      !isGreeting(latestUserMessage(messages)) &&
      !(await hasOpenDeal(db, accountId, conversationId))
    ) {
      capturedLead = await checkForLead(accountId, config, business, messages, logUsage)
    }

    // A business can send its leads to its own pipeline.
    const leadTarget =
      business?.leadPipelineId && business.leadStageId
        ? { pipelineId: business.leadPipelineId, stageId: business.leadStageId }
        : config.leadPipelineId && config.leadStageId
          ? { pipelineId: config.leadPipelineId, stageId: config.leadStageId }
          : null
    if (capturedLead && leadTarget) {
      const outcome = await saveLeadDeal(db, {
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        pipelineId: leadTarget.pipelineId,
        stageId: leadTarget.stageId,
        lead: capturedLead,
        businessName: businesses.length > 1 ? (business?.name ?? null) : null,
        assignTo: config.handoffAgentId,
      })
      console.info('[ai auto-reply] lead', { conversationId, outcome })
    }

    if (handoff || !text) {
      // The model can't (or shouldn't) answer — hand it to a human.
      await handOff()
      return
    }

    if (
      inboundMessageId &&
      (await hasNewerInbound(db, conversationId, inboundMessageId))
    ) {
      return
    }

    if (!(await claimReplySlot(db, conversationId, config))) return

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
      aiGenerated: true,
    })

    /** Retrieve knowledge for `forBusiness` and generate one reply. */
    async function answerFor(
      forBusiness: AiBusiness | null,
      note: string | null = null,
    ): Promise<GenerateResult & { knowledgeUsed: boolean }> {
      const extraNote =
        [note, leadCaptureOn ? LEAD_CAPTURE_NOTE : null].filter(Boolean).join('\n\n') ||
        null
      // Ground the reply in the knowledge base (best-effort): that
      // business's documents plus the shared ones.
      const knowledge = await retrieveKnowledge(
        db,
        accountId,
        config!,
        latestUserMessage(messages),
        5,
        forBusiness?.id ?? null,
      )

      const systemPrompt = buildSystemPrompt({
        userPrompt: forBusiness
          ? combineInstructions(
              config!.systemPrompt,
              [
                buildBusinessInstructions(forBusiness, businesses),
                tapped?.id === forBusiness.id
                  ? businessChosenNote(forBusiness)
                  : null,
                extraNote,
              ]
                .filter(Boolean)
                .join('\n\n'),
            )
          : combineInstructions(config!.systemPrompt, extraNote),
        mode: 'auto_reply',
        knowledge,
      })

      const generated = await generateWithImageFallback(
        accountId,
        config!,
        systemPrompt,
        messages,
      )
      logUsage(generated.usage, generated.usedModel)
      // The lead marker is for us, never for the customer.
      const { text: cleaned, lead } = extractLead(generated.text)
      if (lead) capturedLead = lead
      return { ...generated, text: cleaned, knowledgeUsed: knowledge.length > 0 }
    }
  } catch (err) {
    if (err instanceof AllModelsBusyError) {
      console.warn(
        `[ai auto-reply] every AI model is busy; conversation ${conversationId} waits until ${err.retryAt.toISOString()}`,
      )
      return err.retryAt
    }
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}

/**
 * Atomically claim a reply slot: the cap check + increment happen in one
 * UPDATE, so concurrent inbounds can never overshoot the cap. If another
 * inbound just took the last slot, the claim fails and we skip the send.
 * (We consume a slot slightly before the send lands — fail-safe:
 * under-reply rather than over-reply.)
 */
async function claimReplySlot(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  config: AiConfig,
): Promise<boolean> {
  const { data: claimed, error: claimErr } = await db.rpc(
    'claim_ai_reply_slot',
    {
      conversation_id: conversationId,
      max_replies: config.autoReplyMaxPerConversation,
    },
  )
  if (claimErr) {
    // A real error here (vs. losing the cap race) is almost always a
    // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
    // service role, or the migration not applied. Log it loudly: a
    // silent return makes "auto-reply never fires" undiagnosable.
    console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
    return false
  }
  return claimed === true
}

async function saveBusiness(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  businessId: string,
): Promise<void> {
  const { error } = await db
    .from('conversations')
    .update({ ai_business_id: businessId })
    .eq('id', conversationId)
  if (error) console.error('[ai auto-reply] saving the business failed:', error)
}

/**
 * Ask the model which business the conversation is about. Null when it
 * can't tell, or when the call fails (we then ask the customer).
 */
async function classifyBusiness(
  accountId: string,
  config: AiConfig,
  businesses: AiBusiness[],
  messages: ChatMessage[],
  logUsage: (
    usage: GenerateResult['usage'],
    used?: GenerateResult['usedModel'],
  ) => void,
): Promise<AiBusiness | null> {
  try {
    const result = await generateWithImageFallback(
      accountId,
      config,
      buildClassifierPrompt(businesses),
      classifierMessages(messages),
    )
    logUsage(result.usage, result.usedModel)
    return parseClassification(result.text, businesses)
  } catch (err) {
    console.warn('[ai auto-reply] business classification failed:', err)
    return null
  }
}

/**
 * Ask the model whether the chat shows real buying intent. Null when it
 * doesn't, or when the call fails (lead capture is best-effort).
 */
async function checkForLead(
  accountId: string,
  config: AiConfig,
  business: AiBusiness | null,
  messages: ChatMessage[],
  logUsage: (
    usage: GenerateResult['usage'],
    used?: GenerateResult['usedModel'],
  ) => void,
): Promise<CapturedLead | null> {
  try {
    const result = await generateWithFallback({
      accountId,
      config,
      systemPrompt: buildLeadCheckPrompt(business),
      messages: classifierMessages(messages).map(({ role, content }) => ({ role, content })),
      maxWaitMs: 0,
    })
    logUsage(result.usage, result.usedModel)
    return parseLeadCheck(result.text)
  } catch (err) {
    console.warn('[ai auto-reply] lead check failed:', err)
    return null
  }
}

/**
 * Generate, and if a call that carries an image fails (a model without
 * vision, an image the provider refuses), try once more without it.
 */
async function generateWithImageFallback(
  accountId: string,
  config: AiConfig,
  systemPrompt: string,
  messages: ChatMessage[],
): Promise<GenerateResult> {
  try {
    return await generateWithFallback({ accountId, config, systemPrompt, messages })
  } catch (err) {
    if (!messages.some((m) => m.images && m.images.length > 0)) throw err
    // Busy / out-of-quota models aren't about the image.
    if (err instanceof AllModelsBusyError || failoverKind(err)) throw err
    console.warn('[ai auto-reply] call with image failed, retrying without it:', err)
    return generateWithFallback({
      accountId,
      config,
      systemPrompt,
      messages: messages.map(({ role, content }) => ({ role, content })),
    })
  }
}

/** Download the customer's image from Meta for the model. Null (and a
 *  warning) on any failure, or when it is too big or not an image. */
async function loadInboundImage(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  mediaId: string,
): Promise<ChatImage | null> {
  try {
    const { accessToken } = await loadAccountMetaCredentials(db, accountId)
    const info = await getMediaUrl({ mediaId, accessToken })
    if (info.fileSize !== null && info.fileSize > MAX_IMAGE_BYTES) return null
    const { buffer, contentType } = await downloadMedia({
      downloadUrl: info.url,
      accessToken,
    })
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) return null
    const mimeType = (info.mimeType || contentType).split(';')[0].trim()
    if (!mimeType.startsWith('image/')) return null
    return { mimeType, base64: buffer.toString('base64') }
  } catch (err) {
    console.warn('[ai auto-reply] could not load the inbound image:', err)
    return null
  }
}

function attachImageToLastUserTurn(messages: ChatMessage[], image: ChatImage): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      messages[i] = { ...messages[i], images: [image] }
      return
    }
  }
  messages.push({ role: 'user', content: '[Image]', images: [image] })
}

/** Silence after which a returning customer counts as a new enquiry
 *  (matches WhatsApp's 24-hour customer-service window). */
const BUSINESS_RESET_AFTER_MS = 24 * 60 * 60 * 1000

/** True when the customer's previous message (before the one being
 *  answered) is older than the reset window. */
async function returnedAfterSilence(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id, created_at')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(2)
  if (error || !data || data.length < 2) return false
  const previous = Date.parse((data[1] as { created_at: string }).created_at)
  return Number.isFinite(previous) && Date.now() - previous > BUSINESS_RESET_AFTER_MS
}

/**
 * Is the customer's latest message their first one since the broadcast
 * (i.e. a reply to it)?
 */
async function isReplyToBroadcast(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  sentAt: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .gt('created_at', sentAt)
    .limit(2)
  if (error || !Array.isArray(data)) return false
  return data.length === 1
}

async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
  if (error || !data || data.length === 0) return false
  return data[0].message_id !== inboundMessageId
}

/**
 * Business still unclear: send the welcome question, unless we just did
 * (then answer in general instead, so we never ask the same thing twice
 * in a row). A greeting gets the welcome unless it was our last message;
 * other unclear messages get it at the start of an enquiry.
 */
function shouldWelcome(
  messages: ChatMessage[],
  businesses: AiBusiness[],
  freshStart: boolean,
): boolean {
  const lastBot = [...messages].reverse().find((m) => m.role === 'assistant')
  const welcomedLast =
    !!lastBot &&
    (lastBot.content.startsWith(AI_BUSINESS_WELCOME_ASK_PREFIX) ||
      lastBot.content.startsWith(AI_BUSINESS_PICKER_TEXT) ||
      lastBot.content === businessWelcomeAskText(businesses))
  if (welcomedLast) return false
  if (isGreeting(latestUserMessage(messages))) return true
  return freshStart || !lastBot
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string,
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId,
    )
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err)
  }
}
