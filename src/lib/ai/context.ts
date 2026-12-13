import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import { aiContextMessageLimit } from './defaults'

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot'
  content_type?: string | null
  content_text: string | null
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
 * the one it is answering). Other message types (video, documents,
 * templates, interactive) are excluded.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
): Promise<ChatMessage[]> {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, content_type, content_text')
    .eq('conversation_id', conversationId)
    .in('content_type', ['text', 'image'])
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error

  const rows = ((data ?? []) as DbMessage[]).reverse()
  return rows
    .map((m) => ({
      role: m.sender_type === 'customer' ? ('user' as const) : ('assistant' as const),
      content: messageText(m),
    }))
    .filter((m) => m.content)
}
