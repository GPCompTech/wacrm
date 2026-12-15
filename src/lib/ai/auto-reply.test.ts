import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  engineSendInteractiveButtons: vi.fn(),
  engineSendInteractiveList: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
  loadRecentBroadcast: vi.fn(),
  state: {
    rateOk: true as boolean,
    automationTriggerTypes: [] as string[][],
    sinceBroadcast: [] as { id: string }[],
    businesses: [] as Record<string, unknown>[],
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    updatePayload: null as Record<string, unknown> | null,
    updates: [] as { payload: Record<string, unknown>; isNull: string[] }[],
    rpcCalls: [] as { name: string; args: unknown }[],
    latestInbound: [] as { message_id: string }[],
    pendingUpserts: [] as Record<string, unknown>[],
    pendingDeletes: 0,
    dealInserts: [] as Record<string, unknown>[],
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./broadcast-context', () => ({
  loadRecentBroadcast: h.loadRecentBroadcast,
  broadcastTranscriptText: (text: string) => `[Broadcast] ${text}`,
}))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
// The per-account throttle is in-memory and shared by every test here;
// it is not what these tests are about.
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () =>
    h.state.rateOk
      ? { success: true }
      : { success: false, reset: Date.now() + 10 * 60_000 },
  RATE_LIMITS: { aiAutoReplyAccount: { limit: 30, windowMs: 60_000 } },
}))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  engineSendInteractiveButtons: h.engineSendInteractiveButtons,
  engineSendInteractiveList: h.engineSendInteractiveList,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
  getMediaUrl: h.getMediaUrl,
  downloadMedia: h.downloadMedia,
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        // .select().eq().eq().in().limit() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: (_col: string, types: string[]) => {
            h.state.automationTriggerTypes.push(types)
            return chain
          },
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      if (table === 'ai_businesses') {
        // .select().eq().eq().order().order() → active businesses
        const result = Promise.resolve({ data: h.state.businesses, error: null })
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => Object.assign(result, { order: () => result }),
        }
        return chain
      }
      if (table === 'ai_model_cooldowns') {
        return {
          select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }),
          upsert: () => Promise.resolve({ error: null }),
          delete: () => ({ eq: () => ({ eq: () => Promise.resolve({ error: null }) }) }),
        }
      }
      if (table === 'deals') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          limit: () => Promise.resolve({ data: [], error: null }),
          insert: (row: Record<string, unknown>) => {
            h.state.dealInserts.push(row)
            return Promise.resolve({ error: null })
          },
        }
        return chain
      }
      if (table === 'accounts') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({ data: { default_currency: 'INR' }, error: null }),
            }),
          }),
        }
      }
      if (table === 'ai_pending_replies') {
        return {
          upsert: (row: Record<string, unknown>) => {
            h.state.pendingUpserts.push(row)
            return Promise.resolve({ error: null })
          },
          delete: () => ({
            eq: () => {
              h.state.pendingDeletes++
              return Promise.resolve({ error: null })
            },
          }),
        }
      }
      if (table === 'messages') {
        let sinceBroadcast = false
        const chain = {
          select: () => chain,
          eq: () => chain,
          gt: () => {
            sinceBroadcast = true
            return chain
          },
          order: () => chain,
          limit: () =>
            Promise.resolve({
              data: sinceBroadcast ? h.state.sinceBroadcast : h.state.latestInbound,
              error: null,
            }),
        }
        return chain
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = { ...h.state.updatePayload, ...payload }
          const record = { payload, isNull: [] as string[] }
          h.state.updates.push(record)
          const result = Promise.resolve({ error: null })
          const filter = Object.assign(result, {
            is: (column: string) => {
              record.isNull.push(column)
              return result
            },
          })
          return { eq: () => filter }
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: h.state.claim, error: null })
    },
  }),
}))

import { dispatchInboundToAiReply, AI_HANDOFF_MESSAGE } from './auto-reply'
import { AiError } from './types'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  h.state.rateOk = true
  h.state.automationTriggerTypes = []
  h.state.sinceBroadcast = []
  h.loadRecentBroadcast.mockResolvedValue(null)
  h.state.pendingUpserts = []
  h.state.pendingDeletes = 0
  h.state.dealInserts = []
  h.state.businesses = []
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.claim = true
  h.state.updatePayload = null
  h.state.updates = []
  h.state.rpcCalls = []
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.engineSendInteractiveButtons.mockResolvedValue({ whatsapp_message_id: 'm2' })
  h.engineSendInteractiveList.mockResolvedValue({ whatsapp_message_id: 'm3' })
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
})

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    // It still attempts the claim, but the send is skipped.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the slot claim is refused after a human takeover', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('leaves the reply to the newer run when another inbound arrived', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('replies when the triggering inbound is still the latest', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('hands off instead of going quiet when the reply limit is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: AI_HANDOFF_MESSAGE }),
    )
  })

  it('gives a customer returning after a day a fresh reply budget', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    h.state.latestInbound = [
      { message_id: 'wamid.inbound-1', created_at: new Date().toISOString() },
      {
        message_id: 'wamid.old',
        created_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      },
    ] as never
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updates[0].payload).toEqual({ ai_reply_count: 0 })
    expect(h.state.updatePayload ?? {}).not.toHaveProperty('ai_autoreply_disabled')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' }),
    )
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — typing indicator (#527)', () => {
  it('shows "typing…" on the inbound wamid before calling the LLM', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
    )
    expect(h.sendTypingIndicator).toHaveBeenCalledTimes(1)
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: 'wamid.inbound-1',
    })
    // Ordering: the indicator goes out while the customer waits on the
    // model, not after the reply is already generated.
    const typingOrder = h.sendTypingIndicator.mock.invocationCallOrder[0]
    const llmOrder = h.generateReply.mock.invocationCallOrder[0]
    expect(typingOrder).toBeLessThan(llmOrder)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('still sends the reply when the indicator request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.sendTypingIndicator.mockRejectedValue(new Error('Meta API error: 400'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('typing indicator failed'),
      expect.any(Error),
    )
    warn.mockRestore()
  })

  it('still sends the reply when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account'),
    )
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('skips the indicator when no inbound wamid is supplied', async () => {
    const { inboundMessageId: _omit, ...legacyArgs } = ARGS
    void _omit
    await dispatchInboundToAiReply(legacyArgs)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('does not fire when a gate short-circuits before the LLM', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and tells the customer on handoff', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Can I get a refund?' },
    ])
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    // Only the fixed handoff notice goes out — never model text.
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: AI_HANDOFF_MESSAGE, aiGenerated: true }),
    )
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off',
    )
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id')
  })

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Can I get a refund?' },
    ])
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    })
  })

  it('assigns the handoff agent only while the thread is still unassigned', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Can I get a refund?' },
    ])
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    const pause = h.state.updates.find((u) => 'ai_autoreply_disabled' in u.payload)
    const assign = h.state.updates.find((u) => 'assigned_agent_id' in u.payload)
    expect(pause?.payload).not.toHaveProperty('assigned_agent_id')
    expect(pause?.isNull).toEqual([])
    expect(assign?.payload).toEqual({ assigned_agent_id: 'agent-7' })
    expect(assign?.isNull).toEqual(['assigned_agent_id'])
  })
})

const CBSE = {
  id: 'biz-cbse',
  name: 'CBSEMadeEasy',
  button_label: 'CBSEMadeEasy',
  description: 'CBSE study material',
  instructions: 'Class 10 bundle is Rs 499.',
}
const GPC = {
  id: 'biz-gpc',
  name: 'GPCompTech',
  button_label: 'GPCompTech',
  description: 'IT services',
  instructions: 'We build websites.',
}

describe('dispatchInboundToAiReply — several businesses', () => {
  beforeEach(() => {
    h.state.businesses = [CBSE, GPC]
    h.state.conv = { ...h.state.conv, ai_business_id: null }
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'What is the price?' },
    ])
  })

  const WELCOME =
    'Hello! Welcome to CBSEMadeEasy. How can I help you today? Please let me know what you are looking for!'

  it('welcomes a greeting and asks what they need, without calling the model', async () => {
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toHaveLength(1) // the welcome uses a reply slot
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: WELCOME }),
    )
    expect(h.engineSendInteractiveButtons).not.toHaveBeenCalled()
  })

  it('welcomes and asks when the first message does not say which business', async () => {
    h.generateReply.mockResolvedValueOnce({ text: '0', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1) // the classifier only
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: WELCOME }),
    )
  })

  it('after the welcome, answers an unclear message in general and may ask which business', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: WELCOME },
      { role: 'user', content: 'What is the price?' },
    ])
    h.generateReply
      .mockResolvedValueOnce({ text: '0', handoff: false })
      .mockResolvedValueOnce({
        text: 'Happy to help! Is this about CBSE study material or our digital services?',
        handoff: false,
      })
    await dispatchInboundToAiReply(ARGS)
    const prompt = h.generateReply.mock.calls[1][0].systemPrompt as string
    expect(prompt).toContain('not yet clear which business')
    expect(prompt).toContain('CBSEMadeEasy')
    expect(h.retrieveKnowledge).toHaveBeenCalledWith(
      expect.anything(), 'acct-1', expect.anything(), 'What is the price?', 5, null,
    )
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Happy to help! Is this about CBSE study material or our digital services?',
      }),
    )
  })

  it('after the welcome, recognises the business from the reply', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: WELCOME },
      { role: 'user', content: 'I need a website' },
    ])
    h.generateReply
      .mockResolvedValueOnce({ text: '2', handoff: false })
      .mockResolvedValueOnce({ text: 'We build websites!', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({ ai_business_id: 'biz-gpc' })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'We build websites!' }),
    )
  })

  it('answers for the business the classifier recognised, and remembers it', async () => {
    h.generateReply
      .mockResolvedValueOnce({ text: '1', handoff: false })
      .mockResolvedValueOnce({ text: 'Class 10 is Rs 499.', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({ ai_business_id: 'biz-cbse' })
    expect(h.retrieveKnowledge).toHaveBeenCalledWith(
      expect.anything(), 'acct-1', expect.anything(), 'What is the price?', 5, 'biz-cbse',
    )
    const systemPrompt = h.generateReply.mock.calls[1][0].systemPrompt as string
    expect(systemPrompt).toContain('Class 10 bundle is Rs 499.')
    expect(systemPrompt).not.toContain('We build websites.')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Class 10 is Rs 499.' }),
    )
  })

  it('skips the classifier once the conversation has a business', async () => {
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-gpc' }
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('We build websites.')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' }),
    )
  })

  it('takes a business-button tap as the choice', async () => {
    await dispatchInboundToAiReply({
      ...ARGS,
      interactiveReplyId: 'ai_business:biz-gpc',
    })
    expect(h.state.updatePayload).toMatchObject({ ai_business_id: 'biz-gpc' })
    expect(h.generateReply).toHaveBeenCalledTimes(1) // no classifier
    const call = h.generateReply.mock.calls[0][0]
    expect(call.systemPrompt).toContain('We build websites.')
    expect(call.messages.at(-1)).toEqual({
      role: 'user',
      content: "I'd like to know about GPCompTech.",
    })
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('ignores taps on buttons that are not ours', async () => {
    await dispatchInboundToAiReply({ ...ARGS, interactiveReplyId: 'flow:yes' })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('switches business when the model asks to, then answers for the new one', async () => {
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-cbse' }
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'do you also build websites?' },
    ])
    h.generateReply
      .mockResolvedValueOnce({ text: '[[SWITCH:2]]', handoff: false })
      .mockResolvedValueOnce({ text: 'We build websites!', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({ ai_business_id: 'biz-gpc' })
    expect(h.generateReply).toHaveBeenCalledTimes(2)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'We build websites!' }),
    )
  })

  it('answers a switched-to business from the new message alone', async () => {
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-gpc' }
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Can you create a website for us?' },
      { role: 'assistant', content: 'Yes! What is your budget?' },
      { role: 'user', content: 'Need cbse material' },
    ])
    h.generateReply
      .mockResolvedValueOnce({ text: '[[SWITCH:1]]', handoff: false })
      .mockResolvedValueOnce({ text: 'Which class do you need?', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({ ai_business_id: 'biz-cbse' })
    expect(h.generateReply.mock.calls[1][0].messages).toEqual([
      { role: 'user', content: 'Need cbse material' },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Which class do you need?' }),
    )
  })

  it('uses the only business without asking', async () => {
    h.state.businesses = [CBSE]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendInteractiveButtons).not.toHaveBeenCalled()
    expect(h.state.updatePayload).toMatchObject({ ai_business_id: 'biz-cbse' })
  })

  it('shows the inbound image to the model, and retries without it on failure', async () => {
    h.getMediaUrl.mockResolvedValue({
      url: 'https://cdn.example/img',
      mimeType: 'image/jpeg',
      fileSize: 10,
    })
    h.downloadMedia.mockResolvedValue({
      buffer: Buffer.from('jpeg-bytes'),
      contentType: 'image/jpeg',
    })
    h.generateReply
      .mockRejectedValueOnce(new Error('model has no vision'))
      .mockResolvedValueOnce({ text: '1', handoff: false })
      .mockResolvedValueOnce({ text: 'That is our Class 10 bundle.', handoff: false })
    await dispatchInboundToAiReply({ ...ARGS, inboundImageMediaId: 'media-1' })
    const first = h.generateReply.mock.calls[0][0]
    expect(first.messages.at(-1).images).toEqual([
      { mimeType: 'image/jpeg', base64: Buffer.from('jpeg-bytes').toString('base64') },
    ])
    const retry = h.generateReply.mock.calls[1][0]
    expect(retry.messages.at(-1).images).toBeUndefined()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'That is our Class 10 bundle.' }),
    )
  })

  it('welcomes and asks after a tap instead of handing off', async () => {
    h.generateReply.mockResolvedValueOnce({ text: '', handoff: true })
    await dispatchInboundToAiReply({
      ...ARGS,
      interactiveReplyId: 'ai_business:biz-gpc',
    })
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('just chosen GPCompTech')
    expect(h.state.updatePayload).not.toHaveProperty('ai_autoreply_disabled')
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Great! What would you like to know about GPCompTech? Please type your question.',
      }),
    )
  })

  it('greets back instead of handing off on a bare greeting', async () => {
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-gpc' }
    h.generateReply.mockResolvedValueOnce({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload ?? {}).not.toHaveProperty('ai_autoreply_disabled')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Hello! 👋 Welcome to GPCompTech. How can I help you today?',
      }),
    )
  })

  it('still hands off when a real question is beyond the model', async () => {
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-gpc' }
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'what are the java course fees?' },
    ])
    h.generateReply
      .mockResolvedValueOnce({ text: '', handoff: true })
      .mockResolvedValueOnce({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: AI_HANDOFF_MESSAGE }),
    )
  })

  it('leaves our own hand-off notices out of the model context', async () => {
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-gpc' }
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: AI_HANDOFF_MESSAGE },
      { role: 'user', content: 'hi' },
    ])
    await dispatchInboundToAiReply(ARGS)
    const sent = h.generateReply.mock.calls[0][0].messages
    expect(sent).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'user', content: 'hi' },
    ])
  })

  it('does not switch business on a bare greeting', async () => {
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-gpc' }
    h.generateReply.mockResolvedValueOnce({ text: '[[SWITCH:1]]', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.state.updatePayload ?? {}).not.toHaveProperty('ai_business_id')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Hello! 👋 Welcome to GPCompTech. How can I help you today?',
      }),
    )
  })

  it('asks again when the customer returns after a day of silence', async () => {
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-gpc' }
    h.state.latestInbound = [
      { message_id: 'wamid.inbound-1', created_at: new Date().toISOString() },
      {
        message_id: 'wamid.old',
        created_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      },
    ] as never
    h.generateReply.mockResolvedValueOnce({ text: '0', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Please let me know what you are looking for') }),
    )
  })

  it('keeps the business when the customer wrote recently', async () => {
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-gpc' }
    h.state.latestInbound = [
      { message_id: 'wamid.inbound-1', created_at: new Date().toISOString() },
      { message_id: 'wamid.prev', created_at: new Date(Date.now() - 60_000).toISOString() },
    ] as never
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendInteractiveButtons).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: 'Hello!' }))
  })

  it('takes a second look before handing off a question the business details answer', async () => {
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-gpc' }
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'what is this gpcomptech' },
    ])
    h.generateReply
      .mockResolvedValueOnce({ text: '', handoff: true })
      .mockResolvedValueOnce({ text: 'GPCompTech builds websites.', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(2)
    const second = h.generateReply.mock.calls[1][0].systemPrompt as string
    expect(second).toContain('Check before handing off')
    expect(h.state.updatePayload ?? {}).not.toHaveProperty('ai_autoreply_disabled')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'GPCompTech builds websites.' }),
    )
  })
})

describe('when AI models are out of quota', () => {
  const quota = (retryAfterMs: number) =>
    new AiError('rate limit reached', {
      code: 'rate_limited',
      providerStatus: 429,
      retryAfterMs,
    })

  beforeEach(() => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({
        backupModels: [
          { slot: 'b1', provider: 'anthropic', model: 'claude-x', baseUrl: null, apiKey: 'k1' },
        ],
      }),
    )
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'What are your prices?' },
    ])
  })

  it('answers with a backup model when the main one is out of quota', async () => {
    h.generateReply
      .mockRejectedValueOnce(quota(60_000))
      .mockResolvedValueOnce({ text: 'Our prices…', handoff: false, usage: null })
    await dispatchInboundToAiReply({ ...ARGS, accountId: 'acct-quota' })
    expect(h.generateReply.mock.calls[1][0].config.model).toBe('claude-x')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Our prices…' }),
    )
    expect(h.state.pendingUpserts).toEqual([])
  })

  it('stays silent and queues the reply when every model is out of quota', async () => {
    h.generateReply.mockRejectedValue(quota(10 * 60_000))
    await dispatchInboundToAiReply({ ...ARGS, accountId: 'acct-quota' })
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updates.some((u) => 'ai_autoreply_disabled' in u.payload)).toBe(false)
    expect(h.state.pendingUpserts).toHaveLength(1)
    const row = h.state.pendingUpserts[0]
    expect(row).toMatchObject({
      conversation_id: 'conv-1',
      inbound_message_id: 'wamid.inbound-1',
      attempts: 0,
    })
    const wait = Date.parse(row.retry_at as string) - Date.now()
    expect(wait).toBeGreaterThan(9 * 60_000)
    h.generateReply.mockReset()
  })
})

describe('lead capture', () => {
  beforeEach(() => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ leadPipelineId: 'pipe-1', leadStageId: 'stage-1' }),
    )
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'I need an e-commerce site, budget 5k, in 1 week' },
    ])
  })

  it('creates a deal for a lead and never shows the marker to the customer', async () => {
    h.generateReply.mockResolvedValueOnce({
      text: 'We can do that!\n[[LEAD: {"title": "E-commerce site", "value": 5000, "summary": "5k, 1 week"}]]',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply.mock.calls[0][0].systemPrompt).toContain('LEAD CAPTURE')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'We can do that!' }),
    )
    expect(h.state.dealInserts).toHaveLength(1)
    expect(h.state.dealInserts[0]).toMatchObject({
      pipeline_id: 'pipe-1',
      stage_id: 'stage-1',
      conversation_id: 'conv-1',
      contact_id: 'contact-1',
      title: 'E-commerce site',
      value: 5000,
      currency: 'INR',
    })
  })

  it('still records the lead when the chat is handed to a person', async () => {
    h.generateReply.mockResolvedValue({
      text: '[[LEAD: {"title": "E-commerce site", "value": 5000}]]',
      handoff: true,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.dealInserts).toHaveLength(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: AI_HANDOFF_MESSAGE }),
    )
  })

  it('checks the chat for a lead separately when the reply had no marker', async () => {
    h.generateReply
      .mockResolvedValueOnce({ text: '', handoff: true }) // the reply: hand off
      .mockResolvedValueOnce({
        text: '{"title": "Bakery e-commerce site", "value": 15000, "summary": "Rs 15k, 2 weeks"}',
        handoff: false,
      })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(2)
    expect(h.generateReply.mock.calls[1][0].systemPrompt).toContain('check WhatsApp sales chats for leads')
    expect(h.state.dealInserts).toHaveLength(1)
    expect(h.state.dealInserts[0]).toMatchObject({ title: 'Bakery e-commerce site', value: 15000 })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: AI_HANDOFF_MESSAGE }),
    )
  })

  it('creates no deal when the lead check finds no buying intent', async () => {
    h.generateReply
      .mockResolvedValueOnce({ text: 'We build websites!', handoff: false })
      .mockResolvedValueOnce({ text: 'NONE', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.dealInserts).toHaveLength(0)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'We build websites!' }),
    )
  })

  it('does not ask for leads when lead capture is off', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig())
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply.mock.calls[0][0].systemPrompt).not.toContain('LEAD CAPTURE')
    expect(h.state.dealInserts).toHaveLength(0)
  })
})


describe('replies to a broadcast', () => {
  const SENT_AT = '2026-12-15T05:00:00.000Z'
  beforeEach(() => {
    h.state.businesses = [GPC, CBSE]
    // The chat was about GPCompTech before the CBSE campaign.
    h.state.conv = { ...h.state.conv, ai_business_id: 'biz-gpc' }
    h.state.sinceBroadcast = [{ id: 'm-reply' }] // this reply only
    h.buildConversationContext.mockImplementation(
      async (_db: unknown, _id: unknown, _limit: unknown, extra?: { message: unknown }) => [
        { role: 'user', content: 'Old question about websites' },
        { role: 'assistant', content: 'Old answer' },
        ...(extra ? [extra.message] : []),
        { role: 'user', content: 'Yes, interested' },
      ],
    )
  })

  it('answers for the campaign business and sees the broadcast, not the old topic', async () => {
    h.loadRecentBroadcast.mockResolvedValue({
      sentAt: SENT_AT,
      text: 'New Class 10 notes are out!',
      businessId: 'biz-cbse',
    })
    h.generateReply.mockResolvedValueOnce({ text: 'Great! The bundle is Rs 499.', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1) // no classifier, no welcome
    const call = h.generateReply.mock.calls[0][0]
    expect(call.systemPrompt).toContain('Class 10 bundle is Rs 499.')
    expect(call.messages).toEqual([
      { role: 'assistant', content: '[Broadcast] New Class 10 notes are out!' },
      { role: 'user', content: 'Yes, interested' },
    ])
    expect(h.state.updatePayload).toMatchObject({ ai_business_id: 'biz-cbse' })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Great! The bundle is Rs 499.' }),
    )
  })

  it('keeps the chat business on later messages', async () => {
    h.state.sinceBroadcast = [{ id: 'm-reply' }, { id: 'm-later' }]
    h.loadRecentBroadcast.mockResolvedValue({
      sentAt: SENT_AT,
      text: 'New Class 10 notes are out!',
      businessId: 'biz-cbse',
    })
    await dispatchInboundToAiReply(ARGS)
    const call = h.generateReply.mock.calls[0][0]
    expect(call.systemPrompt).toContain('We build websites.')
    expect(h.state.updatePayload?.ai_business_id).toBeUndefined()
  })

  it('works out the business from the broadcast when none was chosen, even for "ok"', async () => {
    h.buildConversationContext.mockImplementation(
      async (_db: unknown, _id: unknown, _limit: unknown, extra?: { message: unknown }) => [
        ...(extra ? [extra.message] : []),
        { role: 'user', content: 'ok' },
      ],
    )
    h.loadRecentBroadcast.mockResolvedValue({
      sentAt: SENT_AT,
      text: 'CBSEMadeEasy: new Class 10 notes are out!',
      businessId: null,
    })
    h.generateReply
      .mockResolvedValueOnce({ text: '2', handoff: false }) // classifier → CBSE
      .mockResolvedValueOnce({ text: 'Here are the details.', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply.mock.calls[0][0].messages[0].content).toContain('CBSEMadeEasy')
    expect(h.state.updatePayload).toMatchObject({ ai_business_id: 'biz-cbse' })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Here are the details.' }),
    )
  })

  it('sends leads to the business pipeline when it has one', async () => {
    h.state.businesses = [GPC, { ...CBSE, lead_pipeline_id: 'pipe-cbse', lead_stage_id: 'stage-cbse' }]
    h.loadAiConfig.mockResolvedValue(aiConfig({ leadPipelineId: 'pipe-1', leadStageId: 'stage-1' }))
    h.loadRecentBroadcast.mockResolvedValue({ sentAt: SENT_AT, text: 'Notes!', businessId: 'biz-cbse' })
    h.generateReply.mockResolvedValueOnce({
      text: 'Sure!\n[[LEAD: {"title": "Class 10 notes", "value": 499}]]',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.dealInserts[0]).toMatchObject({
      pipeline_id: 'pipe-cbse',
      stage_id: 'stage-cbse',
      title: 'CBSEMadeEasy: Class 10 notes',
    })
  })
})

describe('bursts and template buttons', () => {
  it('queues the reply instead of skipping it when over the account rate', async () => {
    h.state.rateOk = false
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'What is the price?' }])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.pendingUpserts).toHaveLength(1)
    expect(h.state.pendingUpserts[0]).toMatchObject({ conversation_id: 'conv-1' })
  })

  it('stands down on a template button tap when a button automation may answer', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply({ ...ARGS, templateButtonTap: true })
    expect(h.state.automationTriggerTypes[0]).toContain('interactive_reply')
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('answers a template button tap otherwise', async () => {
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'Know more' }])
    await dispatchInboundToAiReply({ ...ARGS, templateButtonTap: true })
    expect(h.generateReply.mock.calls[0][0].messages.at(-1)).toEqual({
      role: 'user',
      content: 'Know more',
    })
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: 'Hello!' }))
  })
})
