import { AiError, type AiUsage, type ChatMessage } from '../types'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

// ============================================================
// Bits shared by the OpenAI + Anthropic adapters.
// ============================================================

export interface ProviderArgs {
  apiKey: string
  model: string
  systemPrompt: string
  messages: ChatMessage[]
  timeoutMs: number
  /** Custom OpenAI-compatible base URL; omitted for native providers. */
  baseUrl?: string | null
}

/**
 * Coerce a provider's usage block into our normalized `AiUsage`, tolerant
 * of missing/partial fields (providers differ and older API versions may
 * omit counts). Returns null when there's nothing usable, so logging can
 * distinguish "no usage reported" from "zero tokens". `total` falls back
 * to prompt + completion when the provider doesn't send it (Anthropic).
 */
export function normalizeUsage(raw: {
  prompt?: unknown
  completion?: unknown
  total?: unknown
}): AiUsage | null {
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
  const promptTokens = num(raw.prompt)
  const completionTokens = num(raw.completion)
  const total = num(raw.total)
  const totalTokens = total > 0 ? total : promptTokens + completionTokens
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
    return null
  }
  return { promptTokens, completionTokens, totalTokens }
}

/** Map a fetch rejection (timeout / DNS / offline) to a typed AiError. */
export function toNetworkError(err: unknown): AiError {
  if (err instanceof DOMException && err.name === 'TimeoutError') {
    return new AiError(t('ai.timeout'), {
      code: 'timeout',
      status: 504,
    })
  }
  const msg = err instanceof Error ? err.message : String(err)
  return new AiError(t('ai.unreachable', { message: msg }), {
    code: 'network_error',
    status: 502,
  })
}

/** Build a typed AiError from a non-2xx provider response, pulling the
 *  provider's own error message out of the JSON body when present, and
 *  how long it asked us to wait (for quota / rate-limit errors). */
export async function providerHttpError(
  provider: string,
  res: Response,
): Promise<AiError> {
  let detail = ''
  let raw = ''
  try {
    // (Test doubles may only implement json().)
    let parsed: unknown
    if (typeof res.text === 'function') {
      raw = await res.text()
      parsed = JSON.parse(raw)
    } else {
      parsed = await res.json()
      raw = JSON.stringify(parsed)
    }
    // Gemini's OpenAI-compatible endpoint wraps the error in an array.
    const body = (Array.isArray(parsed) ? parsed[0] : parsed) as
      | { error?: { message?: string } | string }
      | undefined
    detail =
      typeof body?.error === 'string'
        ? body.error
        : (body?.error?.message ?? '')
  } catch {
    // Non-JSON error body — fall back to the status line.
  }

  const { status } = res
  const code =
    status === 401 || status === 403
      ? 'invalid_key'
      : status === 429
        ? 'rate_limited'
        : 'provider_error'
  const base =
    code === 'invalid_key'
      ? t('ai.invalidKey', { provider })
      : code === 'rate_limited'
        ? t('ai.rateLimited', { provider })
        : t('ai.apiError', { provider, status: String(status) })

  return new AiError(detail ? `${base}: ${detail}` : base, {
    code,
    // Surface an auth failure as 401 so the settings "Test key" button
    // can show "invalid key"; everything else is an upstream 502.
    status: code === 'invalid_key' ? 401 : 502,
    providerStatus: status,
    retryAfterMs: parseRetryAfter(res.headers?.get('retry-after') ?? null, raw),
  })
}

/** Longest wait we accept from a provider hint (a daily quota can say
 *  "retry tomorrow"; we still look again within the hour). */
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000

/**
 * How long a provider asked us to wait: the Retry-After header (seconds
 * or an HTTP date), else a hint in the body such as Google's
 * `"retryDelay": "37s"` or "Please retry in 12.5s". Null when it didn't say.
 */
export function parseRetryAfter(
  header: string | null,
  body: string,
  now: number = Date.now(),
): number | null {
  const clamp = (ms: number) =>
    Number.isFinite(ms) && ms > 0 ? Math.min(Math.ceil(ms), MAX_RETRY_AFTER_MS) : null
  if (header) {
    const secs = Number(header.trim())
    if (Number.isFinite(secs)) return clamp(secs * 1000)
    const at = Date.parse(header)
    if (!Number.isNaN(at)) return clamp(at - now)
  }
  const delay = body.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i)
  if (delay) return clamp(Number(delay[1]) * 1000)
  const hint = body.match(/retry (?:in|after) (\d+(?:\.\d+)?)\s*(ms|s|seconds?|m|minutes?)\b/i)
  if (hint) {
    const n = Number(hint[1])
    const unit = hint[2].toLowerCase()
    const ms = unit === 'ms' ? n : unit.startsWith('m') ? n * 60_000 : n * 1000
    return clamp(ms)
  }
  return null
}

/**
 * Collapse consecutive same-role turns into one (joined with blank
 * lines). Anthropic requires strictly alternating roles; merging is
 * also harmless for OpenAI and keeps the transcript compact.
 */
export function mergeConsecutive(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  for (const m of messages) {
    const last = out[out.length - 1]
    if (last && last.role === m.role) {
      last.content = `${last.content}\n\n${m.content}`
      if (m.images && m.images.length > 0) {
        last.images = [...(last.images ?? []), ...m.images]
      }
    } else {
      const next: ChatMessage = { role: m.role, content: m.content }
      if (m.images && m.images.length > 0) next.images = [...m.images]
      out.push(next)
    }
  }
  return out
}

/**
 * Chat-Completions wire shape for one turn (OpenAI and OpenAI-compatible
 * providers such as Gemini). A turn with images becomes a content-part
 * array; a plain turn stays a string.
 */
export function toOpenAiMessage(m: ChatMessage): {
  role: 'user' | 'assistant'
  content:
    | string
    | (
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string } }
      )[]
} {
  if (!m.images || m.images.length === 0) {
    return { role: m.role, content: m.content }
  }
  return {
    role: m.role,
    content: [
      { type: 'text', text: m.content },
      ...m.images.map((img) => ({
        type: 'image_url' as const,
        image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
      })),
    ],
  }
}

/** Anthropic Messages wire shape for one turn (images before the text). */
export function toAnthropicMessage(m: ChatMessage): {
  role: 'user' | 'assistant'
  content:
    | string
    | (
        | { type: 'text'; text: string }
        | {
            type: 'image'
            source: { type: 'base64'; media_type: string; data: string }
          }
      )[]
} {
  if (!m.images || m.images.length === 0) {
    return { role: m.role, content: m.content }
  }
  return {
    role: m.role,
    content: [
      ...m.images.map((img) => ({
        type: 'image' as const,
        source: {
          type: 'base64' as const,
          media_type: img.mimeType,
          data: img.base64,
        },
      })),
      { type: 'text', text: m.content },
    ],
  }
}
