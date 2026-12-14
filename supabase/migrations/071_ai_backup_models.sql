-- ============================================================
-- 071: AI backup models, cooldowns and queued replies.
--
-- The account's main model lives in ai_configs. Backup models are tried
-- in order when a model is out of quota / rate limited (or the
-- provider is down). A model that fails that way "cools down" until the
-- provider says it may be retried, and is skipped until then. When
-- every model is cooling down, the auto-reply is queued and sent once a
-- model is free again.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.ai_backup_models (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  provider    text NOT NULL CHECK (provider IN ('openai', 'anthropic', 'openai_compatible')),
  model       text NOT NULL CHECK (char_length(btrim(model)) BETWEEN 1 AND 200),
  base_url    text,
  -- AES-256-GCM encrypted, like ai_configs.api_key. Never sent to the browser.
  api_key     text NOT NULL,
  sort_order  integer NOT NULL DEFAULT 0,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_backup_models_base_url_check CHECK (
    provider <> 'openai_compatible'
    OR (base_url IS NOT NULL AND btrim(base_url) <> '')
  )
);

CREATE INDEX IF NOT EXISTS ai_backup_models_account_idx
  ON public.ai_backup_models (account_id, sort_order);

CREATE OR REPLACE FUNCTION public.update_ai_backup_models_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ai_backup_models_updated_at ON public.ai_backup_models;
CREATE TRIGGER ai_backup_models_updated_at
  BEFORE UPDATE ON public.ai_backup_models
  FOR EACH ROW
  EXECUTE FUNCTION public.update_ai_backup_models_updated_at();

ALTER TABLE public.ai_backup_models ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_backup_models_select ON public.ai_backup_models;
CREATE POLICY ai_backup_models_select ON public.ai_backup_models
  FOR SELECT USING (public.is_account_member(account_id));
DROP POLICY IF EXISTS ai_backup_models_insert ON public.ai_backup_models;
CREATE POLICY ai_backup_models_insert ON public.ai_backup_models
  FOR INSERT WITH CHECK (public.is_account_member(account_id, 'admin'::public.account_role_enum));
DROP POLICY IF EXISTS ai_backup_models_update ON public.ai_backup_models;
CREATE POLICY ai_backup_models_update ON public.ai_backup_models
  FOR UPDATE USING (public.is_account_member(account_id, 'admin'::public.account_role_enum))
  WITH CHECK (public.is_account_member(account_id, 'admin'::public.account_role_enum));
DROP POLICY IF EXISTS ai_backup_models_delete ON public.ai_backup_models;
CREATE POLICY ai_backup_models_delete ON public.ai_backup_models
  FOR DELETE USING (public.is_account_member(account_id, 'admin'::public.account_role_enum));

-- One row per model that recently failed. slot = 'primary' (the model in
-- ai_configs) or a backup model's id. Written by the server only.
CREATE TABLE IF NOT EXISTS public.ai_model_cooldowns (
  account_id      uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  slot            text NOT NULL,
  cooldown_until  timestamptz NOT NULL,
  -- Consecutive failures; the default wait doubles with each one.
  streak          integer NOT NULL DEFAULT 1,
  last_error      text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, slot)
);

ALTER TABLE public.ai_model_cooldowns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_model_cooldowns_select ON public.ai_model_cooldowns;
CREATE POLICY ai_model_cooldowns_select ON public.ai_model_cooldowns
  FOR SELECT USING (public.is_account_member(account_id));

-- Auto-replies waiting for a model to be free (one per conversation;
-- a newer customer message replaces the row). Server only.
CREATE TABLE IF NOT EXISTS public.ai_pending_replies (
  conversation_id         uuid PRIMARY KEY REFERENCES public.conversations(id) ON DELETE CASCADE,
  account_id              uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id              uuid NOT NULL,
  config_owner_user_id    uuid NOT NULL,
  inbound_message_id      text,
  interactive_reply_id    text,
  inbound_image_media_id  text,
  retry_at                timestamptz NOT NULL,
  attempts                integer NOT NULL DEFAULT 0,
  created_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_pending_replies_due_idx
  ON public.ai_pending_replies (account_id, retry_at);

ALTER TABLE public.ai_pending_replies ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_pending_replies_select ON public.ai_pending_replies;
CREATE POLICY ai_pending_replies_select ON public.ai_pending_replies
  FOR SELECT USING (public.is_account_member(account_id));

-- redeem_invitation must treat backup models as account data too.
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_businesses WHERE account_id = v_old_account_id
      UNION ALL SELECT 1 FROM ai_backup_models WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
