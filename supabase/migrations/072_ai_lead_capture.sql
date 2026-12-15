-- ============================================================
-- 072: AI lead capture — the auto-reply bot creates a deal when a
-- customer shows real buying intent.
--
-- Both NULL = off. The stage must belong to the pipeline (checked by
-- the API; the deals trigger from 068 also refuses a mismatch).
-- ============================================================

ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS lead_pipeline_id uuid
    REFERENCES public.pipelines(id) ON DELETE SET NULL;
ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS lead_stage_id uuid
    REFERENCES public.pipeline_stages(id) ON DELETE SET NULL;
