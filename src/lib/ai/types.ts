// ============================================================
// Shared types for the AI reply assistant (bring-your-own-key).
//
// One small provider-agnostic surface so the inbox draft route and the
// inbound auto-reply bot both talk to `generateReply` without caring
// whether the account is on OpenAI or Anthropic.
// ============================================================

export type AiProvider = 'openai' | 'anthropic' | 'openai_compatible'

/**
 * Account AI setup, decrypted and ready to use. Produced by
 * `loadAiConfig` — `apiKey` is the plaintext BYO provider key
 * (stored AES-256-GCM-encrypted at rest).
 */
export interface AiConfig {
  provider: AiProvider
  model: string
  /** Base URL for OpenAI-compatible providers; null for native providers. */
  baseUrl: string | null
  apiKey: string
  systemPrompt: string | null
  isActive: boolean
  autoReplyEnabled: boolean
  autoReplyMaxPerConversation: number
  /** Where auto-reply hands a conversation off when the model bails: an
   *  agent's `auth.users.id`, or null to leave it unassigned (drop into
   *  the shared queue). */
  handoffAgentId: string | null
  /** Where the bot creates a deal when a customer shows real buying
   *  intent. Both null / absent = lead capture off. */
  leadPipelineId?: string | null
  leadStageId?: string | null
  /** Optional OpenAI-compatible key for embeddings. When set, the
   *  knowledge base is embedded and semantic retrieval turns on; when
   *  null, retrieval falls back to lexical full-text search. */
  embeddingsApiKey: string | null
  /** Backup models, tried in order when the main one is out of quota or
   *  down. Empty when none are set up. */
  backupModels?: AiModelSlot[]
}

/** One model the bot may use: the main one ('primary') or a backup. */
export interface AiModelSlot {
  /** 'primary' or the backup model's id. */
  slot: string
  provider: AiProvider
  model: string
  baseUrl: string | null
  apiKey: string
}

/** An image attached to a conversation turn (sent to vision models). */
export interface ChatImage {
  /** e.g. `image/jpeg`. */
  mimeType: string
  /** Raw bytes, base64-encoded (no `data:` prefix). */
  base64: string
}

/** A single conversation turn in the shape both providers accept. */
export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  /** Images the customer sent in this turn. Only ever set on `user`
   *  turns, and only by the auto-reply bot for the message it is
   *  answering. */
  images?: ChatImage[]
}

/**
 * Token counts for one provider call, normalized across OpenAI
 * (`prompt`/`completion`) and Anthropic (`input`/`output`). Null when
 * the provider didn't return usage. Logged to `ai_usage_log`.
 */
export interface AiUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

/** Raw text + usage a provider adapter returns before handoff parsing. */
export interface ProviderResult {
  text: string
  usage: AiUsage | null
}

/** Outcome of a generation call. */
export interface GenerateResult {
  /** The reply text, with any handoff sentinel stripped. */
  text: string
  /** True when the model asked to hand off to a human (auto-reply mode). */
  handoff: boolean
  /** Provider token usage for this call, or null when unavailable. */
  usage: AiUsage | null
  /** The model that produced it, when a backup model may have been used. */
  usedModel?: { provider: AiProvider; model: string }
}

/**
 * Typed error for every AI failure mode. `status` maps cleanly to an
 * HTTP response in the draft route; `code` lets the UI/tests branch
 * (invalid_key vs rate_limited vs timeout, etc.).
 */
export class AiError extends Error {
  readonly code: string
  readonly status: number
  /** HTTP status the provider answered with, when there was one. */
  readonly providerStatus: number | null
  /** How long the provider asked us to wait before retrying (from a
   *  Retry-After header or a "retry in 37s" hint), when it said. */
  readonly retryAfterMs: number | null
  constructor(
    message: string,
    opts: {
      code?: string
      status?: number
      providerStatus?: number | null
      retryAfterMs?: number | null
    } = {},
  ) {
    super(message)
    this.name = 'AiError'
    this.code = opts.code ?? 'ai_error'
    this.status = opts.status ?? 502
    this.providerStatus = opts.providerStatus ?? null
    this.retryAfterMs = opts.retryAfterMs ?? null
  }
}
