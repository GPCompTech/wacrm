import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * GET /api/ai/leads — where the AI creates deals for leads (null = off),
 * plus the account's pipelines and their stages to choose from.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount()
    const [config, pipelines, businesses] = await Promise.all([
      supabase
        .from('ai_configs')
        .select('lead_pipeline_id, lead_stage_id')
        .eq('account_id', accountId)
        .maybeSingle(),
      supabase
        .from('pipelines')
        .select('id, name, pipeline_stages(id, name, position)')
        .eq('account_id', accountId)
        .order('created_at', { ascending: true }),
      supabase
        .from('ai_businesses')
        .select('id, name, lead_pipeline_id, lead_stage_id')
        .eq('account_id', accountId)
        .eq('is_active', true)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true }),
    ])
    if (config.error || pipelines.error || businesses.error) {
      console.error('[ai/leads GET] error:', config.error ?? pipelines.error ?? businesses.error)
      return NextResponse.json({ error: t('ai.leads.loadFailed') }, { status: 500 })
    }
    type Row = {
      id: string
      name: string
      pipeline_stages: { id: string; name: string; position: number }[] | null
    }
    return NextResponse.json({
      configured: !!config.data,
      pipeline_id: config.data?.lead_pipeline_id ?? null,
      stage_id: config.data?.lead_stage_id ?? null,
      pipelines: ((pipelines.data ?? []) as Row[]).map((p) => ({
        id: p.id,
        name: p.name,
        stages: [...(p.pipeline_stages ?? [])].sort((a, b) => a.position - b.position),
      })),
      // Per-business destination (both null = the account default above).
      businesses: (
        (businesses.data ?? []) as {
          id: string
          name: string
          lead_pipeline_id: string | null
          lead_stage_id: string | null
        }[]
      ).map((b) => ({
        id: b.id,
        name: b.name,
        pipeline_id: b.lead_pipeline_id,
        stage_id: b.lead_stage_id,
      })),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** Is the stage in that pipeline, and the pipeline this account's? */
async function stageBelongs(
  supabase: Awaited<ReturnType<typeof requireRole>>['supabase'],
  accountId: string,
  pipelineId: string,
  stageId: string,
): Promise<boolean> {
  const { data } = await supabase
    .from('pipeline_stages')
    .select('id, pipelines!inner(id, account_id)')
    .eq('id', stageId)
    .eq('pipeline_id', pipelineId)
    .eq('pipelines.account_id', accountId)
    .maybeSingle()
  return !!data
}

/**
 * PUT /api/ai/leads (admin+) — { pipeline_id, stage_id } to turn lead
 * capture on, or both null to turn it off. Optional `businesses`:
 * [{ id, pipeline_id, stage_id }] sends a business's leads to its own
 * pipeline (both null = the account default).
 */
export async function PUT(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-leads:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = (await request.json().catch(() => null)) as {
      pipeline_id?: unknown
      stage_id?: unknown
      businesses?: unknown
    } | null
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: t('common.invalidRequestBody') }, { status: 400 })
    }
    const pipelineId = typeof body.pipeline_id === 'string' && body.pipeline_id ? body.pipeline_id : null
    const stageId = typeof body.stage_id === 'string' && body.stage_id ? body.stage_id : null
    if (!!pipelineId !== !!stageId) {
      return NextResponse.json({ error: t('ai.leads.chooseStage') }, { status: 400 })
    }

    if (pipelineId && stageId && !(await stageBelongs(supabase, accountId, pipelineId, stageId))) {
      return NextResponse.json({ error: t('ai.leads.stageNotFound') }, { status: 400 })
    }

    // Per-business destinations, all checked before anything is saved.
    const perBusiness: { id: string; pipelineId: string | null; stageId: string | null }[] = []
    if (Array.isArray(body.businesses)) {
      for (const raw of body.businesses as unknown[]) {
        if (!raw || typeof raw !== 'object') continue
        const b = raw as Record<string, unknown>
        if (typeof b.id !== 'string' || !b.id) continue
        const bp = typeof b.pipeline_id === 'string' && b.pipeline_id ? b.pipeline_id : null
        const bs = typeof b.stage_id === 'string' && b.stage_id ? b.stage_id : null
        if (!!bp !== !!bs) {
          return NextResponse.json({ error: t('ai.leads.chooseStage') }, { status: 400 })
        }
        if (bp && bs && !(await stageBelongs(supabase, accountId, bp, bs))) {
          return NextResponse.json({ error: t('ai.leads.stageNotFound') }, { status: 400 })
        }
        perBusiness.push({ id: b.id, pipelineId: bp, stageId: bs })
      }
    }

    const { data, error } = await supabase
      .from('ai_configs')
      .update({ lead_pipeline_id: pipelineId, lead_stage_id: stageId })
      .eq('account_id', accountId)
      .select('account_id')
      .maybeSingle()
    if (error) {
      console.error('[ai/leads PUT] error:', error)
      return NextResponse.json({ error: t('ai.leads.saveFailed') }, { status: 500 })
    }
    if (!data) {
      return NextResponse.json({ error: t('ai.leads.setUpAiFirst') }, { status: 400 })
    }
    for (const b of perBusiness) {
      const { error: bizErr } = await supabase
        .from('ai_businesses')
        .update({ lead_pipeline_id: b.pipelineId, lead_stage_id: b.stageId })
        .eq('id', b.id)
        .eq('account_id', accountId)
      if (bizErr) {
        console.error('[ai/leads PUT] business error:', bizErr)
        return NextResponse.json({ error: t('ai.leads.saveFailed') }, { status: 500 })
      }
    }
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
