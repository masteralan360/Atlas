BEGIN;

ALTER TABLE public.postal_branches
  ADD COLUMN track_internal_delivery_expenses boolean NOT NULL DEFAULT false;

CREATE TABLE public.postal_internal_delivery_expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  shipment_id uuid NOT NULL UNIQUE,
  branch_id uuid NOT NULL,
  payee text NOT NULL CHECK (char_length(btrim(payee)) BETWEEN 1 AND 120),
  amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 999999999999),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, shipment_id) REFERENCES public.postal_shipments(workspace_id, id),
  FOREIGN KEY (workspace_id, branch_id) REFERENCES public.postal_branches(workspace_id, id)
);

CREATE INDEX postal_internal_delivery_expenses_branch_page
  ON public.postal_internal_delivery_expenses(workspace_id, branch_id, created_at DESC, id DESC);
CREATE INDEX postal_internal_delivery_expense_payments
  ON public.payment_transactions(workspace_id, source_subrecord_id)
  WHERE source_module = 'postal_service' AND source_type = 'postal_internal_delivery_expense';

ALTER TABLE public.postal_internal_delivery_expenses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.postal_internal_delivery_expenses FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.postal_internal_delivery_expenses TO authenticated;
CREATE POLICY postal_internal_expenses_read ON public.postal_internal_delivery_expenses
  FOR SELECT TO authenticated
  USING (workspace_id = (SELECT public.current_workspace_id())
    AND (SELECT postal_private.access_role(public.current_workspace_id())) IN ('admin', 'office'));

CREATE POLICY postal_internal_expense_payment_read ON public.payment_transactions
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (source_module <> 'postal_service' OR source_type <> 'postal_internal_delivery_expense'
    OR (workspace_id = (SELECT public.current_workspace_id())
      AND (SELECT postal_private.access_role(public.current_workspace_id())) IN ('admin', 'office')));

-- Preserve the branch save workflow, including primary-branch locking and
-- request replay, while adding the setting to its audited write.
DO $$
DECLARE
  original text := pg_get_functiondef('public.postal_save_branch(jsonb,uuid)'::regprocedure);
  revised text;
BEGIN
  revised := replace(original, 'address, active, is_primary', 'address, active, is_primary, track_internal_delivery_expenses');
  IF revised = original THEN RAISE EXCEPTION 'Could not extend postal branch insert columns'; END IF;
  original := revised;
  revised := replace(original, '      branch_is_primary' || chr(10) || '    ) RETURNING',
    '      branch_is_primary, COALESCE((p_payload->>''track_internal_delivery_expenses'')::boolean, false)' || chr(10) || '    ) RETURNING');
  IF revised = original THEN RAISE EXCEPTION 'Could not extend postal branch insert values'; END IF;
  original := revised;
  revised := replace(original, 'is_primary = branch_is_primary,',
    'is_primary = branch_is_primary,' || chr(10) ||
    '        track_internal_delivery_expenses = COALESCE((p_payload->>''track_internal_delivery_expenses'')::boolean, target.track_internal_delivery_expenses),');
  IF revised = original THEN RAISE EXCEPTION 'Could not extend postal branch update'; END IF;
  EXECUTE revised;
END $$;

CREATE FUNCTION postal_private.save_shipment_with_internal_expense(
  p_command text, p_payload jsonb, p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  w uuid := public.current_workspace_id();
  actor uuid := auth.uid();
  expense jsonb := p_payload->'internal_delivery_expense';
  saved public.postal_internal_delivery_expenses%ROWTYPE;
  selected_branch uuid;
  payee_name text;
  value bigint;
  replay boolean;
  result jsonb;
BEGIN
  IF actor IS NULL OR p_request_id IS NULL
    OR COALESCE(postal_private.access_role(w), '') NOT IN ('admin', 'office')
    OR (p_payload->>'workspace_id')::uuid IS DISTINCT FROM w
    OR p_command NOT IN ('create_shipment', 'edit_shipment') THEN
    RAISE EXCEPTION 'postal_not_authorized' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(w::text || actor::text || p_request_id::text, 0));
  SELECT EXISTS (
    SELECT 1 FROM postal_private.requests WHERE workspace_id = w AND actor_id = actor AND request_id = p_request_id
  ) INTO replay;
  -- The existing command validates the revision and replay payload and locks the
  -- shipment until this transaction commits. The response contains shipment data only.
  result := postal_private.command(p_command, p_payload, p_request_id);
  IF replay THEN RETURN result; END IF;

  payee_name := btrim(COALESCE(expense->>'payee', ''));
  IF jsonb_typeof(expense) IS DISTINCT FROM 'object'
    OR char_length(payee_name) NOT BETWEEN 1 AND 120
    OR COALESCE(expense->>'amount', '') !~ '^[1-9][0-9]{0,11}$'
    OR COALESCE(expense->>'branch_id', '') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'postal_invalid_internal_expense' USING ERRCODE = '22023';
  END IF;
  selected_branch := (expense->>'branch_id')::uuid;
  value := (expense->>'amount')::bigint;

  SELECT * INTO saved FROM public.postal_internal_delivery_expenses
  WHERE workspace_id = w AND shipment_id = (result->>'id')::uuid;
  IF selected_branch IS DISTINCT FROM saved.branch_id THEN
    PERFORM 1 FROM public.postal_branches
    WHERE workspace_id = w AND id = selected_branch AND active AND track_internal_delivery_expenses
    FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'postal_internal_expense_branch_unavailable'; END IF;
  END IF;
  IF saved.id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.payment_transactions
    WHERE workspace_id = w AND source_module = 'postal_service'
      AND source_type = 'postal_internal_delivery_expense' AND source_subrecord_id = saved.id
  ) THEN
    RAISE EXCEPTION 'postal_internal_expense_paid';
  END IF;

  INSERT INTO public.postal_internal_delivery_expenses(workspace_id, shipment_id, branch_id, payee, amount, created_by)
  VALUES (w, (result->>'id')::uuid, selected_branch, payee_name, value, actor)
  ON CONFLICT (shipment_id) DO UPDATE
    SET branch_id = EXCLUDED.branch_id, payee = EXCLUDED.payee, amount = EXCLUDED.amount, updated_at = now();
  RETURN result;
END $$;

CREATE FUNCTION postal_private.post_internal_expense_payment(p_payload jsonb, p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  w uuid := public.current_workspace_id();
  actor uuid := auth.uid();
  s public.postal_shipments%ROWTYPE;
  expense public.postal_internal_delivery_expenses%ROWTYPE;
  cached postal_private.requests%ROWTYPE;
  value bigint;
  paid bigint;
  method text := p_payload->>'payment_method';
  reference text;
  payment_data jsonb;
  result jsonb;
BEGIN
  IF actor IS NULL OR p_request_id IS NULL
    OR COALESCE(postal_private.access_role(w), '') NOT IN ('admin', 'office')
    OR (p_payload->>'workspace_id')::uuid IS DISTINCT FROM w THEN
    RAISE EXCEPTION 'postal_not_authorized' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(w::text || actor::text || p_request_id::text, 0));
  SELECT * INTO cached FROM postal_private.requests
  WHERE workspace_id = w AND actor_id = actor AND request_id = p_request_id;
  IF FOUND THEN
    IF cached.command <> 'internal_delivery_expense_payment' OR cached.payload <> p_payload THEN
      RAISE EXCEPTION 'postal_request_conflict';
    END IF;
    RETURN cached.response;
  END IF;

  SELECT * INTO s FROM public.postal_shipments
  WHERE workspace_id = w AND id = (p_payload->>'id')::uuid AND deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'postal_unavailable' USING ERRCODE = '42501'; END IF;
  SELECT * INTO expense FROM public.postal_internal_delivery_expenses
  WHERE workspace_id = w AND shipment_id = s.id;
  IF NOT FOUND OR expense.id IS DISTINCT FROM (p_payload->>'expense_id')::uuid
    OR expense.updated_at IS DISTINCT FROM (p_payload->>'expense_updated_at')::timestamptz THEN
    RAISE EXCEPTION 'postal_stale_shipment' USING ERRCODE = '40001';
  END IF;
  IF COALESCE(p_payload->>'signed_amount', '') !~ '^[1-9][0-9]{0,11}$'
    OR method IS NULL OR method NOT IN ('cash','fib','qicard','zaincash','fastpay','bank_transfer')
    OR p_payload->>'direction' IS DISTINCT FROM 'outgoing'
    OR char_length(COALESCE(p_payload->>'notes', '')) > 2000 THEN
    RAISE EXCEPTION 'postal_invalid_payment' USING ERRCODE = '22023';
  END IF;
  value := (p_payload->>'signed_amount')::bigint;
  SELECT COALESCE(sum(amount), 0) INTO paid FROM public.payment_transactions
  WHERE workspace_id = w AND source_module = 'postal_service'
    AND source_type = 'postal_internal_delivery_expense' AND source_subrecord_id = expense.id;
  IF value > expense.amount - paid THEN RAISE EXCEPTION 'postal_invalid_payment' USING ERRCODE = '22023'; END IF;

  reference := 'PS-' || to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY') || '-'
    || lpad(s.shipment_number::text, greatest(6, length(s.shipment_number::text)), '0');
  INSERT INTO public.payment_transactions AS payment(
    id, workspace_id, source_module, source_type, source_record_id, source_subrecord_id,
    direction, amount, currency, payment_method, paid_at, counterparty_name, reference_label,
    note, created_by, account_id, account_name_snapshot, metadata
  ) VALUES (
    gen_random_uuid(), w, 'postal_service', 'postal_internal_delivery_expense', s.id, expense.id,
    'outgoing', value, 'iqd', method, now(), expense.payee, reference,
    NULLIF(btrim(p_payload->>'notes'), ''), actor, NULLIF(p_payload->>'account_id', '')::uuid,
    p_payload->>'account_name_snapshot', jsonb_build_object('shipmentReference', reference)
  ) RETURNING to_jsonb(payment) INTO payment_data;
  UPDATE public.postal_internal_delivery_expenses SET updated_at = clock_timestamp() WHERE id = expense.id;
  result := jsonb_build_object('payment_transaction', payment_data);
  INSERT INTO postal_private.requests(workspace_id, actor_id, request_id, command, payload, response)
  VALUES (w, actor, p_request_id, 'internal_delivery_expense_payment', p_payload, result);
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION postal_private.save_shipment_with_internal_expense(text,jsonb,uuid),
  postal_private.post_internal_expense_payment(jsonb,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION postal_private.save_shipment_with_internal_expense(text,jsonb,uuid),
  postal_private.post_internal_expense_payment(jsonb,uuid) TO authenticated, service_role;

DO $$
DECLARE
  original text := pg_get_functiondef('public.postal_command(text,jsonb,uuid)'::regprocedure);
  revised text;
BEGIN
  revised := replace(original, '  RETURN postal_private.command(p_command, p_payload, p_request_id);',
    $dispatch$  IF p_command = 'internal_delivery_expense_payment' THEN
    RETURN postal_private.post_internal_expense_payment(p_payload, p_request_id);
  END IF;
  IF p_payload ? 'internal_delivery_expense' THEN
    RETURN postal_private.save_shipment_with_internal_expense(p_command, p_payload, p_request_id);
  END IF;
  RETURN postal_private.command(p_command, p_payload, p_request_id);$dispatch$);
  IF revised = original THEN RAISE EXCEPTION 'Could not extend postal command dispatch'; END IF;
  EXECUTE revised;
END $$;

CREATE FUNCTION postal_private.protect_paid_internal_expense()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.payment_transactions
    WHERE workspace_id = OLD.workspace_id AND source_module = 'postal_service'
      AND source_type = 'postal_internal_delivery_expense' AND source_record_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'postal_internal_expense_paid';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION postal_private.protect_paid_internal_expense() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER postal_shipment_protect_paid_internal_expense BEFORE UPDATE OF deleted_at ON public.postal_shipments
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION postal_private.protect_paid_internal_expense();

-- Use the same paid calculation for the shipment detail and branch statement.
CREATE VIEW public.postal_internal_expense_details WITH (security_invoker = true) AS
SELECT e.*, b.name AS branch_name, s.shipment_number, s.created_at AS shipment_created_at,
  s.governorate, s.area, o.name AS organization_name,
  COALESCE(paid.amount, 0)::bigint AS paid
FROM public.postal_internal_delivery_expenses e
JOIN public.postal_branches b ON b.workspace_id = e.workspace_id AND b.id = e.branch_id
JOIN public.postal_shipments s ON s.workspace_id = e.workspace_id AND s.id = e.shipment_id
JOIN public.postal_organizations o ON o.workspace_id = s.workspace_id AND o.id = s.organization_id
LEFT JOIN LATERAL (
  SELECT sum(p.amount) AS amount FROM public.payment_transactions p
  WHERE p.workspace_id = e.workspace_id AND p.source_module = 'postal_service'
    AND p.source_type = 'postal_internal_delivery_expense' AND p.source_subrecord_id = e.id
) paid ON true
WHERE s.deleted_at IS NULL;

REVOKE ALL ON public.postal_internal_expense_details FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.postal_internal_expense_details TO authenticated;

CREATE FUNCTION public.postal_internal_expense_statement(
  p_workspace_id uuid, p_branch_id uuid, p_page integer, p_page_size integer,
  p_start timestamptz, p_end timestamptz, p_search text
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  result jsonb;
BEGIN
  IF p_workspace_id IS DISTINCT FROM public.current_workspace_id()
    OR COALESCE(postal_private.access_role(p_workspace_id), '') NOT IN ('admin', 'office') THEN
    RAISE EXCEPTION 'postal_not_authorized' USING ERRCODE = '42501';
  END IF;
  IF p_page IS NULL OR p_page < 1 OR p_page_size IS NULL OR p_page_size NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'postal_invalid_page' USING ERRCODE = '22023';
  END IF;

  WITH filtered AS MATERIALIZED (
    SELECT * FROM public.postal_internal_expense_details e
    WHERE e.workspace_id = p_workspace_id AND e.branch_id = p_branch_id
      AND (p_start IS NULL OR e.created_at >= p_start)
      AND (p_end IS NULL OR e.created_at < p_end)
      AND (COALESCE(p_search, '') = ''
        OR position(lower(p_search) IN lower(e.payee)) > 0
        OR position(lower(p_search) IN lower(e.organization_name)) > 0
        OR position(lower(p_search) IN lower('PS-' || to_char(e.shipment_created_at AT TIME ZONE 'UTC', 'YYYY') || '-'
          || lpad(e.shipment_number::text, greatest(6, length(e.shipment_number::text)), '0'))) > 0)
  ), page AS (
    SELECT * FROM filtered ORDER BY created_at DESC, id DESC
    LIMIT p_page_size OFFSET (p_page::bigint - 1) * p_page_size
  )
  SELECT jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY page.created_at DESC, page.id DESC) FROM page), '[]'::jsonb),
    'total', count(*),
    'amount', COALESCE(sum(amount), 0)::text,
    'paid', COALESCE(sum(paid), 0)::text
  ) INTO result FROM filtered;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION public.postal_internal_expense_statement(uuid,uuid,integer,integer,timestamptz,timestamptz,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.postal_internal_expense_statement(uuid,uuid,integer,integer,timestamptz,timestamptz,text)
  TO authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.postal_internal_delivery_expenses;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
