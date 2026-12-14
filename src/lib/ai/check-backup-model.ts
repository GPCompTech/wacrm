import { validateAiCredentials } from './validate'
import { AiError, type AiProvider } from './types'

/**
 * Check a model's key and name with one tiny call before saving it.
 * "Out of quota / rate limited" counts as fine: the key works, and being
 * out of quota right now is exactly when a backup model gets skipped.
 */
export async function checkBackupModel(args: {
  provider: AiProvider
  model: string
  baseUrl: string | null
  apiKey: string
}): Promise<{ ok: true } | { ok: false; message: string; code: string }> {
  try {
    await validateAiCredentials({
      ...args,
      systemPrompt: null,
      isActive: true,
      autoReplyEnabled: false,
      autoReplyMaxPerConversation: 1,
      handoffAgentId: null,
      embeddingsApiKey: null,
    })
    return { ok: true }
  } catch (err) {
    if (err instanceof AiError) {
      if (err.code === 'rate_limited') return { ok: true }
      return { ok: false, message: err.message, code: err.code }
    }
    console.error('[ai models] checking a backup model failed:', err)
    return { ok: false, message: String(err), code: 'ai_error' }
  }
}
