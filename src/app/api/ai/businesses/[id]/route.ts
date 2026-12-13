import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { parseBusinessInput } from '@/lib/ai/business-input'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

type Params = { params: Promise<{ id: string }> }

const COLUMNS =
  'id, name, button_label, description, instructions, sort_order, is_active, updated_at'

/** PATCH /api/ai/businesses/[id] (admin+) — edit a business. */
export async function PATCH(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-biz:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const { id } = await params
    const parsed = parseBusinessInput(await request.json().catch(() => null), true)
    if (!parsed.ok) {
      return NextResponse.json({ error: t(`ai.businesses.${parsed.error}`) }, { status: 400 })
    }

    const { data, error } = await supabase
      .from('ai_businesses')
      .update(parsed.value)
      .eq('account_id', accountId)
      .eq('id', id)
      .select(COLUMNS)
      .maybeSingle()
    if (error) {
      console.error('[ai/businesses PATCH] error:', error)
      return NextResponse.json({ error: t('ai.businesses.saveFailed') }, { status: 500 })
    }
    if (!data) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })
    return NextResponse.json({ business: data })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * DELETE /api/ai/businesses/[id] (admin+). Its knowledge documents stay
 * and become shared; conversations about it go back to "not yet known".
 */
export async function DELETE(_request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-biz:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const { id } = await params
    const { data, error } = await supabase
      .from('ai_businesses')
      .delete()
      .eq('account_id', accountId)
      .eq('id', id)
      .select('id')
      .maybeSingle()
    if (error) {
      console.error('[ai/businesses DELETE] error:', error)
      return NextResponse.json({ error: t('ai.businesses.deleteFailed') }, { status: 500 })
    }
    if (!data) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
