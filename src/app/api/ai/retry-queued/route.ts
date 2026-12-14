import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { retryDueAiReplies } from '@/lib/ai/auto-reply'

// A queued reply may wait briefly for a model to come back.
export const maxDuration = 300

/**
 * GET /api/ai/retry-queued — send AI auto-replies that were queued
 * because every model was out of quota, once a model is free again.
 *
 * The WhatsApp webhook already does this on every incoming event; this
 * endpoint lets a scheduler (any external pinger) do it too, so a queued
 * reply goes out even when no new WhatsApp event arrives. Requires the
 * `x-cron-secret` header to match `AUTOMATION_CRON_SECRET`, like the
 * automation and flow cron endpoints.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = Buffer.from(request.headers.get('x-cron-secret') ?? '')
  const wanted = Buffer.from(expected)
  if (supplied.length !== wanted.length || !timingSafeEqual(supplied, wanted)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const sent = await retryDueAiReplies({ limit: 20 })
  return NextResponse.json({ retried: sent })
}
