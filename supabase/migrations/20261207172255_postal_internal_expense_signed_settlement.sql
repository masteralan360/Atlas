BEGIN;

-- Each expense settles against its shipment's delivery fee. Payments in either
-- direction reduce the signed amount still due.
CREATE OR REPLACE VIEW public.postal_internal_expense_details WITH (security_invoker = true) AS
SELECT e.*, b.name AS branch_name, s.shipment_number, s.created_at AS shipment_created_at,
  s.governorate, s.area, o.name AS organization_name,
  COALESCE(settlement.paid, 0)::bigint AS paid,
  s.delivery_fee::bigint AS delivery_fee,
  COALESCE(settlement.received, 0)::bigint AS received,
  (COALESCE(s.delivery_fee, 0)::bigint - e.amount
    - COALESCE(settlement.paid, 0)::bigint + COALESCE(settlement.received, 0)::bigint)::bigint AS amount_due,
  GREATEST(COALESCE(s.delivery_fee, 0)::bigint - e.amount
    - COALESCE(settlement.paid, 0)::bigint + COALESCE(settlement.received, 0)::bigint, 0)::bigint AS payable_due,
  GREATEST(e.amount + COALESCE(settlement.paid, 0)::bigint
    - COALESCE(s.delivery_fee, 0)::bigint - COALESCE(settlement.received, 0)::bigint, 0)::bigint AS receivable_due
FROM public.postal_internal_delivery_expenses e
JOIN public.postal_branches b ON b.workspace_id = e.workspace_id AND b.id = e.branch_id
JOIN public.postal_shipments s ON s.workspace_id = e.workspace_id AND s.id = e.shipment_id
JOIN public.postal_organizations o ON o.workspace_id = s.workspace_id AND o.id = s.organization_id
LEFT JOIN LATERAL (
  SELECT
    sum(p.amount) FILTER (WHERE p.direction = 'outgoing') AS paid,
    sum(p.amount) FILTER (WHERE p.direction = 'incoming') AS received
  FROM public.payment_transactions p
  WHERE p.workspace_id = e.workspace_id AND p.source_module = 'postal_service'
    AND p.source_type = 'postal_internal_delivery_expense' AND p.source_subrecord_id = e.id
) settlement ON true
WHERE s.deleted_at IS NULL;

CREATE OR REPLACE FUNCTION postal_private.post_internal_expense_payment(p_payload jsonb, p_request_id uuid)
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
  received bigint;
  amount_due bigint;
  method text := p_payload->>'payment_method';
  direction text := p_payload->>'direction';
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
    OR direction IS NULL OR direction NOT IN ('incoming', 'outgoing')
    OR char_length(COALESCE(p_payload->>'notes', '')) > 2000 THEN
    RAISE EXCEPTION 'postal_invalid_payment' USING ERRCODE = '22023';
  END IF;
  value := (p_payload->>'signed_amount')::bigint;
  SELECT
    COALESCE(sum(amount) FILTER (WHERE payment_transactions.direction = 'outgoing'), 0),
    COALESCE(sum(amount) FILTER (WHERE payment_transactions.direction = 'incoming'), 0)
  INTO paid, received
  FROM public.payment_transactions
  WHERE workspace_id = w AND source_module = 'postal_service'
    AND source_type = 'postal_internal_delivery_expense' AND source_subrecord_id = expense.id;
  amount_due := COALESCE(s.delivery_fee, 0)::bigint - expense.amount - paid + received;
  IF (direction = 'outgoing' AND (amount_due <= 0 OR value > amount_due))
    OR (direction = 'incoming' AND (amount_due >= 0 OR value > -amount_due)) THEN
    RAISE EXCEPTION 'postal_invalid_payment' USING ERRCODE = '22023';
  END IF;

  reference := 'PS-' || to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY') || '-'
    || lpad(s.shipment_number::text, greatest(6, length(s.shipment_number::text)), '0');
  INSERT INTO public.payment_transactions AS payment(
    id, workspace_id, source_module, source_type, source_record_id, source_subrecord_id,
    direction, amount, currency, payment_method, paid_at, counterparty_name, reference_label,
    note, created_by, account_id, account_name_snapshot, metadata
  ) VALUES (
    gen_random_uuid(), w, 'postal_service', 'postal_internal_delivery_expense', s.id, expense.id,
    direction, value, 'iqd', method, now(), expense.payee, reference,
    NULLIF(btrim(p_payload->>'notes'), ''), actor, NULLIF(p_payload->>'account_id', '')::uuid,
    p_payload->>'account_name_snapshot', jsonb_build_object('shipmentReference', reference)
  ) RETURNING to_jsonb(payment) INTO payment_data;
  UPDATE public.postal_internal_delivery_expenses SET updated_at = clock_timestamp() WHERE id = expense.id;
  result := jsonb_build_object('payment_transaction', payment_data);
  INSERT INTO postal_private.requests(workspace_id, actor_id, request_id, command, payload, response)
  VALUES (w, actor, p_request_id, 'internal_delivery_expense_payment', p_payload, result);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION public.postal_internal_expense_statement(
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
    'delivery_fee', COALESCE(sum(delivery_fee), 0)::text,
    'paid', COALESCE(sum(paid), 0)::text,
    'received', COALESCE(sum(received), 0)::text,
    'payable_due', COALESCE(sum(payable_due), 0)::text,
    'receivable_due', COALESCE(sum(receivable_due), 0)::text
  ) INTO result FROM filtered;
  RETURN result;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
