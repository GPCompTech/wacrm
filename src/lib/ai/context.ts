import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import { aiContextMessageLimit } from './defaults'

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot'
  content_type?: string | null
  content_text: string | null
  created_at?: string | null
}

/** A message from outside the chat (e.g. the broadcast the customer is
 *  answering), placed in the transcript by its time. */
export interface ExtraContextMessage {
  at: string
  message: ChatMessage
}

/** Text standing in for an image in the transcript (plus its caption). */
export const IMAGE_PLACEHOLDER = '[Image]'

function messageText(m: DbMessage): string {
  const text = (m.content_text ?? '').trim()
  if (m.content_type === 'image') {
    return text ? `${IMAGE_PLACEHOLDER} ${text}` : IMAGE_PLACEHOLDER
  }
  return text
}

/**
 * Fetch the last N text and image messages of a conversation and map
 * them to the provider-neutral chat shape. Customer messages become
 * `user`; agent and bot messages become `assistant`. An image appears as
 * `[Image]` plus its caption (the auto-reply bot attaches the pixels of
 * the one it is answering). A customer's button / list tap appears as
 * the label they tapped. Other message types (video, documents,
 * templates, our own interactive messages) are excluded.
 *
 * `extra` (optional) is merged in by time, e.g. the broadcast the
 * customer is replying to, which is not stored as a chat message.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
  extra?: ExtraContextMessage | null,
): Promise<ChatMessage[]> {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, content_type, content_text, created_at')
    .eq('conversation_id', conversationId)
    .in('content_type', ['text', 'image', 'interactive'])
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error

  const rows = ((data ?? []) as DbMessage[])
    .reverse()
    .filter((m) => m.content_type !== 'interactive' || m.sender_type === 'customer')
  const out: ChatMessage[] = []
  let extraPlaced = !extra
  for (const m of rows) {
    if (!extraPlaced && extra && m.created_at && Date.parse(m.created_at) > Date.parse(extra.at)) {
      out.push(extra.message)
      extraPlaced = true
    }
    const content = messageText(m)
    if (content) {
      out.push({
        role: m.sender_type === 'customer' ? ('user' as const) : ('assistant' as const),
        content,
      })
    }
  }
  // Newer than everything we loaded: it goes last, unless the transcript
  // is empty (nothing to reply to).
  if (!extraPlaced && extra && out.length > 0) out.push(extra.message)
  return out
}
