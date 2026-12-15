import type { SupabaseClient } from '@supabase/supabase-js'
import { renderTemplateBody, resolveTemplateRow } from '@/lib/whatsapp/template-body'

// ============================================================
// The broadcast a customer is replying to.
//
// Broadcast sends are not stored as chat messages, so on its own the
// auto-reply bot cannot see what the customer is answering ("Yes,
// interested"). This finds the contact's latest broadcast, renders the
// text they received, and says which business the campaign was for.
// ============================================================

/** A broadcast older than this is no longer what a reply is about. */
export const BROADCAST_CONTEXT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export interface RecentBroadcast {
  /** When it was sent to this contact (ISO). */
  sentAt: string
  /** The text the customer received (body, with their values). */
  text: string | null
  /** The business the campaign was for, if one was chosen. */
  businessId: string | null
}

interface RecipientRow {
  sent_at: string | null
  template_params: unknown
  broadcast: {
    account_id: string
    template_name: string
    template_language: string | null
    ai_business_id: string | null
  } | null
}

/** The contact's latest broadcast in the last week, or null. Never throws. */
export async function loadRecentBroadcast(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  now: number = Date.now(),
): Promise<RecentBroadcast | null> {
  try {
    const since = new Date(now - BROADCAST_CONTEXT_MAX_AGE_MS).toISOString()
    const { data, error } = await db
      .from('broadcast_recipients')
      .select(
        'sent_at, template_params, broadcast:broadcasts!inner(account_id, template_name, template_language, ai_business_id)',
      )
      .eq('contact_id', contactId)
      .eq('broadcast.account_id', accountId)
      .gte('sent_at', since)
      .order('sent_at', { ascending: false })
      .limit(1)
    if (error || !Array.isArray(data) || data.length === 0) return null
    const row = data[0] as unknown as RecipientRow
    const broadcast = Array.isArray(row.broadcast) ? row.broadcast[0] : row.broadcast
    if (!row.sent_at || !broadcast) return null

    let text: string | null = null
    try {
      const resolved = await resolveTemplateRow(
        db,
        accountId,
        broadcast.template_name,
        broadcast.template_language ?? undefined,
      )
      const body = resolved.row?.body_text
      if (body) {
        const params = Array.isArray(row.template_params)
          ? row.template_params.filter((p): p is string => typeof p === 'string')
          : []
        text = renderTemplateBody(body, params).trim() || null
      }
    } catch {
      // No local copy of the template: the business is still useful.
    }

    return { sentAt: row.sent_at, text, businessId: broadcast.ai_business_id ?? null }
  } catch (err) {
    console.error('[ai auto-reply] loading the recent broadcast failed:', err)
    return null
  }
}

/** How the broadcast appears in the bot's transcript. */
export function broadcastTranscriptText(text: string): string {
  return `[Our broadcast message to the customer]\n${text}`
}
