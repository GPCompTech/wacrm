import { AiError, type AiProvider } from './types'
import { normalizeOpenAiCompatibleBaseUrl } from './providers/openai-compatible'

export interface BackupModelInput {
  provider?: AiProvider
  model?: string
  base_url?: string | null
  api_key?: string
  is_active?: boolean
  sort_order?: number
}

export type BackupModelParse =
  | { ok: true; value: BackupModelInput }
  | { ok: false; error: string; message?: string }

const PROVIDERS: AiProvider[] = ['openai', 'anthropic', 'openai_compatible']

/**
 * Validate a backup-model body. `partial` (PATCH) allows any subset;
 * otherwise provider, model and api_key are required. The provider's
 * base URL is checked here; the key itself is checked with the provider
 * by the route.
 */
export function parseBackupModelInput(body: unknown, partial: boolean): BackupModelParse {
  if (!body || typeof body !== 'object') return { ok: false, error: 'invalidBody' }
  const b = body as Record<string, unknown>
  const value: BackupModelInput = {}

  if ('provider' in b || !partial) {
    if (!PROVIDERS.includes(b.provider as AiProvider)) return { ok: false, error: 'providerInvalid' }
    value.provider = b.provider as AiProvider
  }
  if ('model' in b || !partial) {
    const model = typeof b.model === 'string' ? b.model.trim() : ''
    if (!model || model.length > 200) return { ok: false, error: 'modelRequired' }
    value.model = model
  }
  if ('base_url' in b) {
    const url = typeof b.base_url === 'string' ? b.base_url.trim() : ''
    value.base_url = url || null
  }
  if ('api_key' in b) {
    const key = typeof b.api_key === 'string' ? b.api_key.trim() : ''
    if (key) value.api_key = key
  }
  if (!partial && !value.api_key) return { ok: false, error: 'apiKeyRequired' }
  if ('is_active' in b) {
    if (typeof b.is_active !== 'boolean') return { ok: false, error: 'invalidBody' }
    value.is_active = b.is_active
  }
  if ('sort_order' in b) {
    const n = Number(b.sort_order)
    if (!Number.isInteger(n) || n < 0 || n > 1000) return { ok: false, error: 'invalidBody' }
    value.sort_order = n
  }
  return { ok: true, value }
}

/** The base URL to store for this provider, or an error message key. */
export function resolveBaseUrl(
  provider: AiProvider,
  baseUrl: string | null | undefined,
): { ok: true; baseUrl: string | null } | { ok: false; error: string; message?: string } {
  if (provider !== 'openai_compatible') return { ok: true, baseUrl: null }
  if (!baseUrl) return { ok: false, error: 'baseUrlRequired' }
  try {
    normalizeOpenAiCompatibleBaseUrl(baseUrl)
  } catch (err) {
    return {
      ok: false,
      error: 'baseUrlInvalid',
      message: err instanceof AiError ? err.message : undefined,
    }
  }
  return { ok: true, baseUrl }
}
