-- ============================================================
-- 070: AI businesses — one WhatsApp number, several businesses.
--
-- An account can describe more than one business (brand / website)
-- that shares its WhatsApp number. Each business has its own
-- instructions and its own knowledge documents. The auto-reply bot
-- works out which business a conversation is about (from the
-- customer's text or image), or asks the customer with buttons, and
-- remembers the answer on the conversation.
--
-- With no business rows, behaviour is exactly as before.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.ai_businesses (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  -- Label of the WhatsApp choice button (Meta caps button titles at 20).
  button_label  text NOT NULL CHECK (char_length(btrim(button_label)) BETWEEN 1 AND 20),
  -- What the business is / sells: used to recognise which business a
  -- customer means. Shown to the model, never to the customer.
  description   text NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  -- Business-specific instructions, added to the account's AI prompt.
  instructions  text NOT NULL DEFAULT '' CHECK (char_length(instructions) <= 8000),
  sort_order    integer NOT NULL DEFAULT 0,
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, account_id)
);

CREATE INDEX IF NOT EXISTS ai_businesses_account_idx
  ON public.ai_businesses (account_id, sort_order);

CREATE OR REPLACE FUNCTION public.update_ai_businesses_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ai_businesses_updated_at ON public.ai_businesses;
CREATE TRIGGER ai_businesses_updated_at
  BEFORE UPDATE ON public.ai_businesses
  FOR EACH ROW
  EXECUTE FUNCTION public.update_ai_businesses_updated_at();

ALTER TABLE public.ai_businesses ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_businesses_select ON public.ai_businesses;
CREATE POLICY ai_businesses_select ON public.ai_businesses
  FOR SELECT USING (public.is_account_member(account_id));
DROP POLICY IF EXISTS ai_businesses_insert ON public.ai_businesses;
CREATE POLICY ai_businesses_insert ON public.ai_businesses
  FOR INSERT WITH CHECK (public.is_account_member(account_id, 'admin'::public.account_role_enum));
DROP POLICY IF EXISTS ai_businesses_update ON public.ai_businesses;
CREATE POLICY ai_businesses_update ON public.ai_businesses
  FOR UPDATE USING (public.is_account_member(account_id, 'admin'::public.account_role_enum))
  WITH CHECK (public.is_account_member(account_id, 'admin'::public.account_role_enum));
DROP POLICY IF EXISTS ai_businesses_delete ON public.ai_businesses;
CREATE POLICY ai_businesses_delete ON public.ai_businesses
  FOR DELETE USING (public.is_account_member(account_id, 'admin'::public.account_role_enum));

-- Knowledge documents may belong to one business; NULL = shared by all.
-- The composite key keeps a document from pointing at another account's
-- business; deleting the business makes its documents shared again.
ALTER TABLE public.ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS business_id uuid;
ALTER TABLE public.ai_knowledge_documents
  DROP CONSTRAINT IF EXISTS ai_knowledge_documents_business_fk;
ALTER TABLE public.ai_knowledge_documents
  ADD CONSTRAINT ai_knowledge_documents_business_fk
  FOREIGN KEY (business_id, account_id)
  REFERENCES public.ai_businesses (id, account_id)
  ON DELETE SET NULL (business_id);
CREATE INDEX IF NOT EXISTS ai_knowledge_documents_business_idx
  ON public.ai_knowledge_documents (business_id);

-- The business a conversation is about, once known.
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS ai_business_id uuid;
ALTER TABLE public.conversations
  DROP CONSTRAINT IF EXISTS conversations_ai_business_fk;
ALTER TABLE public.conversations
  ADD CONSTRAINT conversations_ai_business_fk
  FOREIGN KEY (ai_business_id, account_id)
  REFERENCES public.ai_businesses (id, account_id)
  ON DELETE SET NULL (ai_business_id);
CREATE INDEX IF NOT EXISTS conversations_ai_business_idx
  ON public.conversations (ai_business_id);

-- Retrieval, optionally scoped to one business: its own documents plus
-- the shared ones. A NULL p_business_id searches everything (as before).
DROP FUNCTION IF EXISTS public.match_ai_knowledge_fts(uuid, text, integer);
CREATE OR REPLACE FUNCTION public.match_ai_knowledge_fts(
  p_account_id uuid,
  p_query text,
  p_match_count integer,
  p_business_id uuid DEFAULT NULL
)
RETURNS TABLE(id uuid, content text, rank real)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  WITH any_term AS (
    SELECT string_agg(
             '''' || replace(replace(lexeme, '\', '\\'), '''', '''''') || '''',
             ' | '
           )::tsquery AS query
    FROM unnest(tsvector_to_array(to_tsvector('simple', coalesce(p_query, '')))) AS lexeme
  )
  SELECT c.id,
         c.content,
         ts_rank(c.fts, any_term.query) AS rank
  FROM ai_knowledge_chunks c
  JOIN ai_knowledge_documents d ON d.id = c.document_id
  CROSS JOIN any_term
  WHERE any_term.query IS NOT NULL
    AND c.account_id = p_account_id
    AND (p_business_id IS NULL OR d.business_id IS NULL OR d.business_id = p_business_id)
    AND c.fts @@ any_term.query
  ORDER BY rank DESC
  LIMIT GREATEST(p_match_count, 0);
$$;

DROP FUNCTION IF EXISTS public.match_ai_knowledge_semantic(uuid, text, integer);
CREATE OR REPLACE FUNCTION public.match_ai_knowledge_semantic(
  p_account_id uuid,
  p_query_embedding text,
  p_match_count integer,
  p_business_id uuid DEFAULT NULL
)
RETURNS TABLE(id uuid, content text, distance real)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT c.id,
         c.content,
         (c.embedding <=> p_query_embedding::vector(1536)) AS distance
  FROM ai_knowledge_chunks c
  JOIN ai_knowledge_documents d ON d.id = c.document_id
  WHERE c.account_id = p_account_id
    AND c.embedding IS NOT NULL
    AND (p_business_id IS NULL OR d.business_id IS NULL OR d.business_id = p_business_id)
  ORDER BY c.embedding <=> p_query_embedding::vector(1536)
  LIMIT GREATEST(p_match_count, 0);
$$;

REVOKE ALL ON FUNCTION public.match_ai_knowledge_fts(uuid, text, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_ai_knowledge_fts(uuid, text, integer, uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.match_ai_knowledge_semantic(uuid, text, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_ai_knowledge_semantic(uuid, text, integer, uuid) TO authenticated, service_role;

-- redeem_invitation must treat businesses as account data too (an
-- account that has them is not deleted when its owner joins another).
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
