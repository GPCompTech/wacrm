import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { parseBusinessInput } from '@/lib/ai/business-input'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

const COLUMNS =
  'id, name, button_label, description, instructions, sort_order, is_active, updated_at'

/**
 * GET /api/ai/businesses — the businesses that share this account's
 * WhatsApp number (any member).
 */
export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount()
    const { data, error } = await supabase
      .from('ai_businesses')
      .select(COLUMNS)
      .eq('account_id', accountId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true })
    if (error) {
      console.error('[ai/businesses GET] error:', error)
      return NextResponse.json({ error: t('ai.businesses.loadFailed') }, { status: 500 })
    }
    return NextResponse.json({ businesses: data ?? [] })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** POST /api/ai/businesses (admin+) — add a business. */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-biz:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const parsed = parseBusinessInput(await request.json().catch(() => null), false)
    if (!parsed.ok) {
      return NextResponse.json({ error: t(`ai.businesses.${parsed.error}`) }, { status: 400 })
    }

    const { data, error } = await supabase
      .from('ai_businesses')
      .insert({ account_id: accountId, ...parsed.value })
      .select(COLUMNS)
      .single()
    if (error || !data) {
      console.error('[ai/businesses POST] insert error:', error)
      return NextResponse.json({ error: t('ai.businesses.saveFailed') }, { status: 500 })
    }
    return NextResponse.json({ business: data })
  } catch (err) {
    return toErrorResponse(err)
  }
}
