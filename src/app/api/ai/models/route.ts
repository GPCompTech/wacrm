import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { encrypt } from '@/lib/whatsapp/encryption'
import { parseBackupModelInput, resolveBaseUrl } from '@/lib/ai/backup-model-input'
import { checkBackupModel } from '@/lib/ai/check-backup-model'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

const COLUMNS = 'id, provider, model, base_url, sort_order, is_active, updated_at'

/**
 * GET /api/ai/models — the backup models (never their keys), each
 * model's cooldown ('primary' = the main model) and how many auto-replies
 * are queued waiting for a free model. Any member.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount()
    const [models, cooldowns, pending] = await Promise.all([
      supabase
        .from('ai_backup_models')
        .select(COLUMNS)
        .eq('account_id', accountId)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true }),
      supabase
        .from('ai_model_cooldowns')
        .select('slot, cooldown_until, last_error')
        .eq('account_id', accountId),
      supabase
        .from('ai_pending_replies')
        .select('conversation_id', { count: 'exact', head: true })
        .eq('account_id', accountId),
    ])
    if (models.error) {
      console.error('[ai/models GET] error:', models.error)
      return NextResponse.json({ error: t('ai.models.loadFailed') }, { status: 500 })
    }
    return NextResponse.json({
      models: models.data ?? [],
      cooldowns: cooldowns.data ?? [],
      pending: pending.count ?? 0,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** POST /api/ai/models (admin+) — add a backup model (key checked first). */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-models:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const parsed = parseBackupModelInput(await request.json().catch(() => null), false)
    if (!parsed.ok) {
      return NextResponse.json({ error: t(`ai.models.${parsed.error}`) }, { status: 400 })
    }
    const v = parsed.value
    const base = resolveBaseUrl(v.provider!, v.base_url)
    if (!base.ok) {
      return NextResponse.json(
        { error: base.message ?? t(`ai.models.${base.error}`) },
        { status: 400 },
      )
    }

    const check = await checkBackupModel({
      provider: v.provider!,
      model: v.model!,
      baseUrl: base.baseUrl,
      apiKey: v.api_key!,
    })
    if (!check.ok) {
      return NextResponse.json(
        { error: t('ai.models.checkFailed', { message: check.message }), code: check.code },
        { status: 400 },
      )
    }

    let sortOrder = v.sort_order
    if (sortOrder === undefined) {
      const { count } = await supabase
        .from('ai_backup_models')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId)
      sortOrder = count ?? 0
    }

    const { data, error } = await supabase
      .from('ai_backup_models')
      .insert({
        account_id: accountId,
        provider: v.provider,
        model: v.model,
        base_url: base.baseUrl,
        api_key: encrypt(v.api_key!),
        is_active: v.is_active ?? true,
        sort_order: sortOrder,
      })
      .select(COLUMNS)
      .single()
    if (error || !data) {
      console.error('[ai/models POST] insert error:', error)
      return NextResponse.json({ error: t('ai.models.saveFailed') }, { status: 500 })
    }
    return NextResponse.json({ model: data })
  } catch (err) {
    return toErrorResponse(err)
  }
}
