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
    const [config, pipelines] = await Promise.all([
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
    ])
    if (config.error || pipelines.error) {
      console.error('[ai/leads GET] error:', config.error ?? pipelines.error)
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
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * PUT /api/ai/leads (admin+) — { pipeline_id, stage_id } to turn lead
 * capture on, or both null to turn it off.
 */
export async function PUT(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-leads:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = (await request.json().catch(() => null)) as {
      pipeline_id?: unknown
      stage_id?: unknown
    } | null
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: t('common.invalidRequestBody') }, { status: 400 })
    }
    const pipelineId = typeof body.pipeline_id === 'string' && body.pipeline_id ? body.pipeline_id : null
    const stageId = typeof body.stage_id === 'string' && body.stage_id ? body.stage_id : null
    if (!!pipelineId !== !!stageId) {
      return NextResponse.json({ error: t('ai.leads.chooseStage') }, { status: 400 })
    }

    if (pipelineId && stageId) {
      // The stage must be in that pipeline, and the pipeline ours (RLS
      // already limits the read to this account's pipelines).
      const { data: stage } = await supabase
        .from('pipeline_stages')
        .select('id, pipelines!inner(id, account_id)')
        .eq('id', stageId)
        .eq('pipeline_id', pipelineId)
        .eq('pipelines.account_id', accountId)
        .maybeSingle()
      if (!stage) {
        return NextResponse.json({ error: t('ai.leads.stageNotFound') }, { status: 400 })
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
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
