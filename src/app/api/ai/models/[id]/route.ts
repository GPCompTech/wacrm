import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { encrypt, decrypt } from '@/lib/whatsapp/encryption'
import { parseBackupModelInput, resolveBaseUrl } from '@/lib/ai/backup-model-input'
import { checkBackupModel } from '@/lib/ai/check-backup-model'
import { canReuseStoredAiKey } from '@/lib/ai/stored-key'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

type Params = { params: Promise<{ id: string }> }

const COLUMNS = 'id, provider, model, base_url, sort_order, is_active, updated_at'

/**
 * PATCH /api/ai/models/[id] (admin+) — edit a backup model. When the
 * provider, model, base URL or key change, the model is checked with
 * the provider first; an omitted key keeps the saved one.
 */
export async function PATCH(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-models:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const { id } = await params
    const parsed = parseBackupModelInput(await request.json().catch(() => null), true)
    if (!parsed.ok) {
      return NextResponse.json({ error: t(`ai.models.${parsed.error}`) }, { status: 400 })
    }
    const v = parsed.value
    if (Object.keys(v).length === 0) {
      return NextResponse.json({ error: t('ai.models.nothingToUpdate') }, { status: 400 })
    }

    const { data: existing, error: loadErr } = await supabase
      .from('ai_backup_models')
      .select('provider, model, base_url, api_key')
      .eq('account_id', accountId)
      .eq('id', id)
      .maybeSingle()
    if (loadErr) {
      console.error('[ai/models PATCH] load error:', loadErr)
      return NextResponse.json({ error: t('ai.models.saveFailed') }, { status: 500 })
    }
    if (!existing) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })

    const update: Record<string, unknown> = {}
    if (v.is_active !== undefined) update.is_active = v.is_active
    if (v.sort_order !== undefined) update.sort_order = v.sort_order

    const credsTouched =
      v.provider !== undefined ||
      v.model !== undefined ||
      v.base_url !== undefined ||
      v.api_key !== undefined
    if (credsTouched) {
      const provider = v.provider ?? existing.provider
      const model = v.model ?? existing.model
      const base = resolveBaseUrl(
        provider,
        v.base_url !== undefined ? v.base_url : existing.base_url,
      )
      if (!base.ok) {
        return NextResponse.json(
          { error: base.message ?? t(`ai.models.${base.error}`) },
          { status: 400 },
        )
      }
      let apiKey = v.api_key
      if (!apiKey) {
        if (!canReuseStoredAiKey(existing, provider, base.baseUrl)) {
          return NextResponse.json({ error: t('ai.models.apiKeyRequired') }, { status: 400 })
        }
        try {
          apiKey = decrypt(existing.api_key)
        } catch {
          return NextResponse.json({ error: t('ai.models.storedKeyReenter') }, { status: 400 })
        }
      }
      const changed =
        !!v.api_key ||
        provider !== existing.provider ||
        model !== existing.model ||
        base.baseUrl !== (existing.base_url ?? null)
      if (changed) {
        const check = await checkBackupModel({ provider, model, baseUrl: base.baseUrl, apiKey })
        if (!check.ok) {
          return NextResponse.json(
            { error: t('ai.models.checkFailed', { message: check.message }), code: check.code },
            { status: 400 },
          )
        }
      }
      update.provider = provider
      update.model = model
      update.base_url = base.baseUrl
      if (v.api_key) update.api_key = encrypt(v.api_key)
    }

    const { data, error } = await supabase
      .from('ai_backup_models')
      .update(update)
      .eq('account_id', accountId)
      .eq('id', id)
      .select(COLUMNS)
      .maybeSingle()
    if (error) {
      console.error('[ai/models PATCH] error:', error)
      return NextResponse.json({ error: t('ai.models.saveFailed') }, { status: 500 })
    }
    if (!data) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })
    return NextResponse.json({ model: data })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** DELETE /api/ai/models/[id] (admin+). */
export async function DELETE(_request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-models:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const { id } = await params
    const { data, error } = await supabase
      .from('ai_backup_models')
      .delete()
      .eq('account_id', accountId)
      .eq('id', id)
      .select('id')
      .maybeSingle()
    if (error) {
      console.error('[ai/models DELETE] error:', error)
      return NextResponse.json({ error: t('ai.models.deleteFailed') }, { status: 500 })
    }
    if (!data) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
