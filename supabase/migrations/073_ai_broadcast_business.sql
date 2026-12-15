-- ============================================================
-- 073: AI and broadcasts / per-business lead pipelines.
--
-- broadcasts.ai_business_id — the business a campaign is about. When a
-- recipient replies, the auto-reply bot answers for that business
-- straight away (no "which business?" question) and sees the
-- broadcast's text as context.
--
-- ai_businesses.lead_pipeline_id / lead_stage_id — where the bot puts
-- deals for leads of that business. Both NULL = the account default
-- (ai_configs.lead_pipeline_id / lead_stage_id).
-- ============================================================

ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS ai_business_id uuid
    REFERENCES public.ai_businesses(id) ON DELETE SET NULL;

ALTER TABLE public.ai_businesses
  ADD COLUMN IF NOT EXISTS lead_pipeline_id uuid
    REFERENCES public.pipelines(id) ON DELETE SET NULL;
ALTER TABLE public.ai_businesses
  ADD COLUMN IF NOT EXISTS lead_stage_id uuid
    REFERENCES public.pipeline_stages(id) ON DELETE SET NULL;

-- The bot looks up a contact's latest broadcast on every reply.
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_contact_sent
  ON public.broadcast_recipients (contact_id, sent_at DESC);
