BEGIN;

-- Keep transfer authorization and its required destination expense in one RPC transaction.
CREATE FUNCTION postal_private.authorize_transfer_with_internal_expense(
  p_payload jsonb, p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  w uuid := public.current_workspace_id();
  actor uuid := auth.uid();
  destination public.postal_branches%ROWTYPE;
  expense jsonb := p_payload->'internal_delivery_expense';
  saved public.postal_internal_delivery_expenses%ROWTYPE;
  amount_value bigint;
  replay boolean;
  result jsonb;
BEGIN
  IF actor IS NULL OR p_request_id IS NULL
    OR COALESCE(postal_private.access_role(w), '') <> 'admin'
    OR (p_payload->>'workspace_id')::uuid IS DISTINCT FROM w THEN
    RAISE EXCEPTION 'postal_not_authorized' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(w::text || actor::text || p_request_id::text, 0));
  SELECT EXISTS (
    SELECT 1 FROM postal_private.requests
    WHERE workspace_id = w AND actor_id = actor AND request_id = p_request_id
  ) INTO replay;
  IF replay THEN
    RETURN postal_private.command('authorize_transfer', p_payload, p_request_id);
  END IF;

  IF COALESCE(p_payload->>'branch_id', '') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'postal_branch_unavailable' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO destination
  FROM public.postal_branches
  WHERE workspace_id = w AND id = (p_payload->>'branch_id')::uuid AND active
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'postal_branch_unavailable' USING ERRCODE = '42501';
  END IF;

  IF destination.track_internal_delivery_expenses THEN
    IF jsonb_typeof(expense) IS DISTINCT FROM 'object'
      OR COALESCE(expense->>'amount', '') = '' THEN
      RAISE EXCEPTION 'postal_internal_expense_required' USING ERRCODE = '22023';
    END IF;
    IF COALESCE(expense->>'amount', '') !~ '^[1-9][0-9]{0,11}$' THEN
      RAISE EXCEPTION 'postal_invalid_internal_expense' USING ERRCODE = '22023';
    END IF;
    amount_value := (expense->>'amount')::bigint;
  ELSIF p_payload ? 'internal_delivery_expense' THEN
    RAISE EXCEPTION 'postal_internal_expense_branch_unavailable' USING ERRCODE = '22023';
  END IF;

  -- If expense validation or insertion fails, PostgreSQL rolls back this transfer too.
  result := postal_private.command('authorize_transfer', p_payload, p_request_id);
  IF NOT destination.track_internal_delivery_expenses THEN
    RETURN result;
  END IF;

  SELECT * INTO saved
  FROM public.postal_internal_delivery_expenses
  WHERE workspace_id = w AND shipment_id = (p_payload->>'id')::uuid
  FOR UPDATE;
  IF saved.id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.payment_transactions
    WHERE workspace_id = w AND source_module = 'postal_service'
      AND source_type = 'postal_internal_delivery_expense' AND source_subrecord_id = saved.id
  ) THEN
    IF saved.branch_id IS DISTINCT FROM destination.id OR saved.amount IS DISTINCT FROM amount_value THEN
      RAISE EXCEPTION 'postal_internal_expense_paid' USING ERRCODE = '22023';
    END IF;
    RETURN result;
  END IF;

  INSERT INTO public.postal_internal_delivery_expenses(
    workspace_id, shipment_id, branch_id, payee, amount, created_by
  ) VALUES (
    w, (p_payload->>'id')::uuid, destination.id, destination.name, amount_value, actor
  )
  ON CONFLICT (shipment_id) DO UPDATE
    SET branch_id = EXCLUDED.branch_id,
        payee = EXCLUDED.payee,
        amount = EXCLUDED.amount,
        updated_at = now();

  RETURN result;
END $$;

REVOKE ALL ON FUNCTION postal_private.authorize_transfer_with_internal_expense(jsonb,uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION postal_private.authorize_transfer_with_internal_expense(jsonb,uuid)
  TO authenticated, service_role;

DO $$
DECLARE
  original text := pg_get_functiondef('public.postal_command(text,jsonb,uuid)'::regprocedure);
  revised text;
BEGIN
  revised := replace(original,
    $find$  IF p_command = 'internal_delivery_expense_payment' THEN$find$,
    $dispatch$  IF p_command = 'authorize_transfer' THEN
    RETURN postal_private.authorize_transfer_with_internal_expense(p_payload, p_request_id);
  END IF;
  IF p_command = 'internal_delivery_expense_payment' THEN$dispatch$);
  IF revised = original THEN
    RAISE EXCEPTION 'Could not add internal expense transfer routing';
  END IF;
  EXECUTE revised;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
