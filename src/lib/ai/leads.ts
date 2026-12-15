import type { SupabaseClient } from '@supabase/supabase-js'

// ============================================================
// AI lead capture: when a customer shows real buying intent, the
// auto-reply model adds a hidden [[LEAD: {...}]] line to its reply. We
// strip it before sending and turn it into a deal in the configured
// pipeline stage — one open deal per conversation.
// ============================================================

/** Added to the bot's instructions when lead capture is on. */
export const LEAD_CAPTURE_NOTE =
  'LEAD CAPTURE: when the customer shows real buying intent — they want to buy, hire or enrol, they describe what ' +
  'they need together with a budget, quantity or timeline, or they ask how to pay or proceed — add one line at the ' +
  'very end of your reply, exactly in this form:\n' +
  '[[LEAD: {"title": "<what they want, in a few words>", "value": <their budget or the price of what they want, ' +
  'as a plain number, or 0 if not known>, "summary": "<one line: needs, budget, timeline>"}]]\n' +
  'Do not add it for greetings or general questions. The customer never sees this line. Add it even when you hand ' +
  'the conversation to a person.'

export interface CapturedLead {
  title: string
  value: number
  summary: string
}

const LEAD_PATTERN = /\[\[LEAD:\s*([\s\S]*?)\]\]/gi

/** Largest deal value we accept from the model (guards against junk). */
const MAX_VALUE = 1_000_000_000

/**
 * Pull the [[LEAD: …]] marker out of a model reply. Always returns the
 * text with every marker removed (even a malformed one, so it never
 * reaches the customer); `lead` is the last well-formed marker, if any.
 */
export function extractLead(raw: string): { text: string; lead: CapturedLead | null } {
  let lead: CapturedLead | null = null
  for (const match of raw.matchAll(LEAD_PATTERN)) {
    const parsed = parseLead(match[1])
    if (parsed) lead = parsed
  }
  const text = raw.replace(LEAD_PATTERN, '').replace(/\n{3,}/g, '\n\n').trim()
  return { text, lead }
}

function parseLead(json: string): CapturedLead | null {
  let data: unknown
  try {
    data = JSON.parse(json.trim())
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  const title = typeof d.title === 'string' ? d.title.trim().slice(0, 120) : ''
  if (!title) return null
  const rawValue =
    typeof d.value === 'number'
      ? d.value
      : typeof d.value === 'string'
        ? Number(d.value.replace(/[^\d.]/g, ''))
        : 0
  const value =
    Number.isFinite(rawValue) && rawValue > 0 ? Math.min(Math.round(rawValue * 100) / 100, MAX_VALUE) : 0
  const summary = typeof d.summary === 'string' ? d.summary.trim().slice(0, 500) : ''
  return { title, value, summary }
}

export interface SaveLeadArgs {
  accountId: string
  /** Owner of the deal row (the account's WhatsApp config owner). */
  userId: string
  conversationId: string
  contactId: string
  pipelineId: string
  stageId: string
  lead: CapturedLead
  /** Business the chat is about, shown in the deal title. */
  businessName?: string | null
  /** Team member to assign the deal to (the AI hand-off agent). */
  assignTo?: string | null
}

/**
 * Create the deal for a captured lead, or — when this conversation
 * already has an open deal — fill in its value if it was unknown. Never
 * throws: lead capture must not cost the customer their reply.
 * Returns what happened, for logging.
 */
export async function saveLeadDeal(
  db: SupabaseClient,
  args: SaveLeadArgs,
): Promise<'created' | 'updated' | 'exists' | 'failed'> {
  try {
    const { data: existing, error: findErr } = await db
      .from('deals')
      .select('id, value')
      .eq('account_id', args.accountId)
      .eq('conversation_id', args.conversationId)
      .eq('status', 'open')
      .limit(1)
    if (findErr) throw findErr
    const open = (existing ?? [])[0] as { id: string; value: number | string } | undefined
    if (open) {
      if (Number(open.value) > 0 || args.lead.value <= 0) return 'exists'
      const { error } = await db
        .from('deals')
        .update({ value: args.lead.value, updated_at: new Date().toISOString() })
        .eq('id', open.id)
      if (error) throw error
      return 'updated'
    }

    const { data: acct } = await db
      .from('accounts')
      .select('default_currency')
      .eq('id', args.accountId)
      .maybeSingle()

    const title = args.businessName ? `${args.businessName}: ${args.lead.title}` : args.lead.title
    const notes = ['Created by the AI agent from a WhatsApp chat.', args.lead.summary]
      .filter(Boolean)
      .join('\n')
    const { error } = await db.from('deals').insert({
      account_id: args.accountId,
      user_id: args.userId,
      pipeline_id: args.pipelineId,
      stage_id: args.stageId,
      contact_id: args.contactId,
      conversation_id: args.conversationId,
      title: title.slice(0, 200),
      value: args.lead.value,
      currency: (acct as { default_currency?: string } | null)?.default_currency ?? 'USD',
      notes,
      status: 'open',
      assigned_to: args.assignTo ?? null,
    })
    if (error) throw error
    return 'created'
  } catch (err) {
    console.error('[ai leads] saving the lead as a deal failed:', err)
    return 'failed'
  }
}
