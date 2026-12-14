import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({ generateReply: vi.fn() }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('./admin-client', () => ({ supabaseAdmin: () => null }))

import {
  AllModelsBusyError,
  cooldownMs,
  failoverKind,
  generateWithFallback,
  QUOTA_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
} from './model-chain'
import { parseRetryAfter } from './providers/shared'
import { AiError, type AiConfig } from './types'

type Row = { slot: string; cooldown_until: string; streak: number }

/** In-memory ai_model_cooldowns. */
function fakeDb(rows: Row[] = []) {
  const table = new Map(rows.map((r) => [r.slot, { ...r }]))
  const db = {
    table,
    from: () => ({
      select: () => ({
        eq: () => Promise.resolve({ data: [...table.values()], error: null }),
      }),
      upsert: (row: Row) => {
        table.set(row.slot, row)
        return Promise.resolve({ error: null })
      },
      delete: () => ({
        eq: () => ({
          eq: (_c: string, slot: string) => {
            table.delete(slot)
            return Promise.resolve({ error: null })
          },
        }),
      }),
    }),
  }
  return db
}

const CONFIG: AiConfig = {
  provider: 'openai_compatible',
  model: 'main-model',
  baseUrl: 'https://example.com/v1',
  apiKey: 'k0',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: true,
  autoReplyMaxPerConversation: 3,
  handoffAgentId: null,
  embeddingsApiKey: null,
  backupModels: [
    { slot: 'b1', provider: 'openai', model: 'backup-1', baseUrl: null, apiKey: 'k1' },
    { slot: 'b2', provider: 'anthropic', model: 'backup-2', baseUrl: null, apiKey: 'k2' },
  ],
}

const quota = (retryAfterMs: number | null = null) =>
  new AiError('rate limit reached', { code: 'rate_limited', providerStatus: 429, retryAfterMs })

const ok = (text = 'hello') => ({ text, handoff: false, usage: null })

function run(db: ReturnType<typeof fakeDb>, extra: Record<string, unknown> = {}) {
  return generateWithFallback({
    accountId: 'acct',
    config: CONFIG,
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    db: db as unknown as SupabaseClient,
    sleep: vi.fn(async () => {}),
    ...extra,
  })
}

beforeEach(() => vi.resetAllMocks())

describe('generateWithFallback', () => {
  it('uses the main model when it works', async () => {
    h.generateReply.mockResolvedValueOnce(ok())
    const db = fakeDb()
    const res = await run(db)
    expect(res.usedModel).toEqual({ provider: 'openai_compatible', model: 'main-model' })
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })

  it('moves to the next model when one is out of quota, and cools it down', async () => {
    h.generateReply.mockRejectedValueOnce(quota(40_000)).mockResolvedValueOnce(ok('from backup'))
    const db = fakeDb()
    const res = await run(db)
    expect(res.text).toBe('from backup')
    expect(res.usedModel?.model).toBe('backup-1')
    expect(h.generateReply.mock.calls[1][0].config.apiKey).toBe('k1')
    const until = Date.parse(db.table.get('primary')!.cooldown_until)
    expect(until - Date.now()).toBeGreaterThan(39_000)
    expect(until - Date.now()).toBeLessThan(42_000)
  })

  it('skips a model that is still cooling down without calling it', async () => {
    const db = fakeDb([
      { slot: 'primary', cooldown_until: new Date(Date.now() + 60_000).toISOString(), streak: 1 },
    ])
    h.generateReply.mockResolvedValueOnce(ok())
    const res = await run(db)
    expect(res.usedModel?.model).toBe('backup-1')
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })

  it('goes back to the main model once its cooldown is over, and clears it', async () => {
    const db = fakeDb([
      { slot: 'primary', cooldown_until: new Date(Date.now() - 1000).toISOString(), streak: 2 },
    ])
    h.generateReply.mockResolvedValueOnce(ok())
    const res = await run(db)
    expect(res.usedModel?.model).toBe('main-model')
    expect(db.table.has('primary')).toBe(false)
  })

  it('waits for the first model to come back when that is soon', async () => {
    const soon = Date.now() + 5_000
    const db = fakeDb(
      ['primary', 'b1', 'b2'].map((slot, i) => ({
        slot,
        cooldown_until: new Date(soon + i * 10_000).toISOString(),
        streak: 1,
      })),
    )
    vi.useFakeTimers({ toFake: ['Date'] })
    const sleep = vi.fn(async (ms: number) => {
      vi.setSystemTime(Date.now() + ms)
    })
    h.generateReply.mockResolvedValueOnce(ok())
    try {
      const res = await run(db, { sleep, maxWaitMs: 25_000 })
      expect(sleep).toHaveBeenCalledTimes(1)
      expect(res.usedModel?.model).toBe('main-model')
    } finally {
      vi.useRealTimers()
    }
  })

  it('throws AllModelsBusyError when every model is busy for longer', async () => {
    h.generateReply.mockRejectedValue(quota(10 * 60_000))
    const db = fakeDb()
    const err = await run(db, { maxWaitMs: 25_000 }).catch((e) => e)
    expect(err).toBeInstanceOf(AllModelsBusyError)
    expect(h.generateReply).toHaveBeenCalledTimes(3)
    expect(err.retryAt.getTime() - Date.now()).toBeGreaterThan(9 * 60_000)
  })

  it('does not move on for errors the next model would hit too', async () => {
    h.generateReply.mockRejectedValueOnce(
      new AiError('bad request', { code: 'provider_error', providerStatus: 400 }),
    )
    await expect(run(fakeDb())).rejects.toThrow('bad request')
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })
})

describe('failoverKind / cooldownMs', () => {
  it('classifies provider errors', () => {
    expect(failoverKind(quota())).toBe('quota')
    expect(failoverKind(new AiError('x', { code: 'timeout' }))).toBe('outage')
    expect(failoverKind(new AiError('x', { code: 'invalid_key' }))).toBe('config')
    expect(
      failoverKind(new AiError('x', { code: 'provider_error', providerStatus: 503 })),
    ).toBe('outage')
    expect(
      failoverKind(new AiError('Resource has been exhausted (e.g. check quota).', {
        code: 'provider_error',
        providerStatus: 400,
      })),
    ).toBe('quota')
    expect(failoverKind(new Error('x'))).toBeNull()
  })

  it('doubles the default wait per failure in a row, up to a cap', () => {
    expect(cooldownMs('quota', 1, null)).toBe(QUOTA_COOLDOWN_MS)
    expect(cooldownMs('quota', 3, null)).toBe(QUOTA_COOLDOWN_MS * 4)
    expect(cooldownMs('quota', 20, null)).toBe(MAX_COOLDOWN_MS)
    expect(cooldownMs('quota', 5, 12_000)).toBe(13_000)
  })
})

describe('parseRetryAfter', () => {
  it('reads the Retry-After header and body hints', () => {
    expect(parseRetryAfter('30', '')).toBe(30_000)
    expect(parseRetryAfter(null, '{"retryDelay": "37s"}')).toBe(37_000)
    expect(parseRetryAfter(null, 'Please retry in 12.5s.')).toBe(12_500)
    expect(parseRetryAfter(null, 'try again after 2 minutes')).toBeNull()
    expect(parseRetryAfter(null, 'please retry after 2 minutes')).toBe(120_000)
    expect(parseRetryAfter(null, 'nothing here')).toBeNull()
  })
})
