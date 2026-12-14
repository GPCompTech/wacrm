import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from './admin-client'
import { generateReply } from './generate'
import { getT } from '@/lib/i18n/translate'
import {
  AiError,
  type AiConfig,
  type AiModelSlot,
  type ChatMessage,
  type GenerateResult,
} from './types'

const t = getT('LibErrors')

// ============================================================
// Model chain: the main model, then backup models, in order.
//
// A model that is out of quota / rate limited (or whose provider is
// down) "cools down": it is skipped until the time the provider gave,
// or a default that doubles with each failure in a row. Cooldowns live
// in `ai_model_cooldowns`, so every server instance sees them and we
// never waste a call on a model that will just fail again.
// ============================================================

/** Default cooldown after a quota / rate-limit error with no retry hint. */
export const QUOTA_COOLDOWN_MS = 60_000
/** Cooldown after a timeout, network error or provider 5xx. */
export const OUTAGE_COOLDOWN_MS = 30_000
/** Cooldown after a rejected key or unknown model (needs fixing in settings). */
export const CONFIG_COOLDOWN_MS = 10 * 60_000
/** Longest default cooldown, however many failures in a row. */
export const MAX_COOLDOWN_MS = 30 * 60_000
/** After this long without failing, a model's failure streak starts over. */
const STREAK_RESET_MS = 60 * 60_000
/** How long we may wait for a model to come back before giving up. */
export const DEFAULT_MAX_WAIT_MS = 25_000

export type FailoverKind = 'quota' | 'outage' | 'config'

interface Cooldown {
  until: number
  streak: number
}

/** Every model the bot may use, main one first. */
export function modelSlots(config: AiConfig): AiModelSlot[] {
  return [
    {
      slot: 'primary',
      provider: config.provider,
      model: config.model,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
    },
    ...(config.backupModels ?? []),
  ]
}

/**
 * Should this error move us on to the next model? Null for errors the
 * next model would hit too (e.g. a malformed request) — those are thrown.
 */
export function failoverKind(err: unknown): FailoverKind | null {
  if (!(err instanceof AiError)) return null
  switch (err.code) {
    case 'rate_limited':
      return 'quota'
    case 'timeout':
    case 'network_error':
      return 'outage'
    case 'invalid_key':
      return 'config'
    case 'provider_error': {
      const s = err.providerStatus ?? 0
      if (s >= 500) return 'outage'
      if (s === 404) return 'config' // unknown model id
      // Some providers report an exhausted quota as 400/403 text.
      if (/quota|exhaust|rate.?limit|too many requests/i.test(err.message)) return 'quota'
      return null
    }
    default:
      return null
  }
}

/** How long a model that just failed should be skipped. */
export function cooldownMs(
  kind: FailoverKind,
  streak: number,
  retryAfterMs: number | null,
): number {
  if (kind === 'quota' && retryAfterMs && retryAfterMs > 0) {
    return retryAfterMs + 1000
  }
  if (kind === 'config') return CONFIG_COOLDOWN_MS
  const base = kind === 'quota' ? QUOTA_COOLDOWN_MS : OUTAGE_COOLDOWN_MS
  return Math.min(base * 2 ** Math.max(0, streak - 1), MAX_COOLDOWN_MS)
}

/** Every model is cooling down for longer than we may wait. */
export class AllModelsBusyError extends AiError {
  /** When the first model should be free again. */
  readonly retryAt: Date
  constructor(retryAt: Date, cause?: unknown) {
    super(
      t('ai.allModelsBusy'),
      { code: 'all_models_busy', status: 503 },
    )
    this.retryAt = retryAt
    if (cause instanceof Error) this.cause = cause
  }
}

export interface ChainArgs {
  accountId: string
  config: AiConfig
  systemPrompt: string
  messages: ChatMessage[]
  /** Longest we may wait for a cooling-down model (0 = don't wait). */
  maxWaitMs?: number
  /** Injected for tests. */
  db?: SupabaseClient
  sleep?: (ms: number) => Promise<void>
}

/**
 * Generate a reply with the first model that is free, falling back
 * through the backup models. When every model is cooling down: wait for
 * the first to come back if that is within `maxWaitMs`, else throw
 * `AllModelsBusyError` (with the time to try again).
 */
export async function generateWithFallback(args: ChainArgs): Promise<GenerateResult> {
  const {
    accountId,
    config,
    systemPrompt,
    messages,
    maxWaitMs = DEFAULT_MAX_WAIT_MS,
  } = args
  const db = args.db ?? supabaseAdmin()
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const slots = modelSlots(config)
  const cooldowns = await loadCooldowns(db, accountId)
  let lastError: unknown = null

  for (let round = 0; round < 2; round++) {
    for (const slot of slots) {
      const cd = cooldowns.get(slot.slot)
      if (cd && cd.until > Date.now()) continue
      try {
        const result = await generateReply({
          config: {
            ...config,
            provider: slot.provider,
            model: slot.model,
            baseUrl: slot.baseUrl,
            apiKey: slot.apiKey,
          },
          systemPrompt,
          messages,
        })
        if (cd) await clearCooldown(db, accountId, slot.slot)
        return { ...result, usedModel: { provider: slot.provider, model: slot.model } }
      } catch (err) {
        const kind = failoverKind(err)
        if (!kind) throw err
        lastError = err
        const now = Date.now()
        const streak = cd && now - cd.until < STREAK_RESET_MS ? cd.streak + 1 : 1
        const retryAfter = err instanceof AiError ? err.retryAfterMs : null
        const next = { until: now + cooldownMs(kind, streak, retryAfter), streak }
        cooldowns.set(slot.slot, next)
        await saveCooldown(db, accountId, slot.slot, next, err)
        console.warn(
          `[ai model-chain] ${slot.provider}/${slot.model} failed (${kind}); skipping it until ${new Date(next.until).toISOString()}:`,
          err instanceof Error ? err.message : err,
        )
      }
    }

    // Every model is cooling down. Wait for the first one, if soon enough.
    const soonest = Math.min(
      ...slots.map((s) => cooldowns.get(s.slot)?.until ?? Date.now()),
    )
    const wait = soonest - Date.now()
    if (round === 0 && wait <= maxWaitMs) {
      if (wait > 0) await sleep(wait + 250)
      continue
    }
    throw new AllModelsBusyError(new Date(soonest), lastError)
  }
  // Unreachable: the second round either returns or throws.
  throw new AllModelsBusyError(new Date(Date.now() + QUOTA_COOLDOWN_MS), lastError)
}

async function loadCooldowns(
  db: SupabaseClient,
  accountId: string,
): Promise<Map<string, Cooldown>> {
  const map = new Map<string, Cooldown>()
  const { data, error } = await db
    .from('ai_model_cooldowns')
    .select('slot, cooldown_until, streak')
    .eq('account_id', accountId)
  if (error) {
    // Best-effort: without cooldowns we simply try every model.
    console.error('[ai model-chain] loading cooldowns failed:', error)
    return map
  }
  for (const row of (data ?? []) as {
    slot: string
    cooldown_until: string
    streak: number
  }[]) {
    map.set(row.slot, { until: Date.parse(row.cooldown_until), streak: row.streak })
  }
  return map
}

async function saveCooldown(
  db: SupabaseClient,
  accountId: string,
  slot: string,
  cd: Cooldown,
  err: unknown,
): Promise<void> {
  const { error } = await db.from('ai_model_cooldowns').upsert(
    {
      account_id: accountId,
      slot,
      cooldown_until: new Date(cd.until).toISOString(),
      streak: cd.streak,
      last_error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'account_id,slot' },
  )
  if (error) console.error('[ai model-chain] saving a cooldown failed:', error)
}

async function clearCooldown(
  db: SupabaseClient,
  accountId: string,
  slot: string,
): Promise<void> {
  const { error } = await db
    .from('ai_model_cooldowns')
    .delete()
    .eq('account_id', accountId)
    .eq('slot', slot)
  if (error) console.error('[ai model-chain] clearing a cooldown failed:', error)
}
