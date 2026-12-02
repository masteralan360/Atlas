BEGIN;

-- Creating a new live Billing Operations voucher for the currently configured
-- Admin-managed prepaid term should reuse its payment through the audited
-- replacement path. Other approved prepaid payments remain protected by the
-- normal overlap check in admin_activate_workspace_prepaid_term_v2.
DO $migration$
DECLARE
  v_definition text := pg_get_functiondef(
    'public.admin_create_billing_operation(uuid,text,jsonb,text,text)'::regprocedure
  );
  v_old_declare text := '  v_payment_id uuid;';
  v_new_declare text := $replacement$  v_payment_id uuid;
  v_prepaid_replacement_transaction_id uuid;
  v_prepaid_payment_corrected boolean := false;
  v_requested_term_start date;
  v_requested_term_end timestamptz;
  v_requested_term_cycles integer;$replacement$;
  v_old_live text := $old$  SELECT * INTO v_live
  FROM billing.workspace_billing_live_transactions
  WHERE billing_workspace_id = v_owner_id
  FOR UPDATE;

  PERFORM set_config('atlas.admin_billing_operation_write', 'on', true);$old$;
  v_new_live text := $replacement$  SELECT * INTO v_live
  FROM billing.workspace_billing_live_transactions
  WHERE billing_workspace_id = v_owner_id
  FOR UPDATE;

  IF p_billing_mode = 'prepaid_term' THEN
    -- Let the existing snapshot validator report malformed values. Only look
    -- up an existing term here when the requested date range can be parsed.
    BEGIN
      v_requested_term_start := NULLIF(p_snapshot->>'usage_start_date', '')::date;
      v_requested_term_cycles := NULLIF(p_snapshot->>'prepaid_cycles', '')::integer;
      v_requested_term_end := billing.prepaid_term_paid_through(
        v_requested_term_start, v_requested_term_cycles
      );
    EXCEPTION WHEN OTHERS THEN
      v_requested_term_start := NULL;
      v_requested_term_cycles := NULL;
      v_requested_term_end := NULL;
    END;

    IF v_requested_term_start IS NOT NULL
      AND v_requested_term_cycles IS NOT NULL
      AND v_requested_term_end IS NOT NULL THEN
      SELECT configuration.prepaid_term_payment_transaction_id
      INTO v_prepaid_replacement_transaction_id
      FROM billing.workspace_payment_configurations AS configuration
      JOIN billing.admin_billing_revisions AS current_revision
        ON current_revision.id = v_live.current_revision_id
      JOIN billing.payment_transactions AS payment_row
        ON payment_row.id = configuration.prepaid_term_payment_transaction_id
      WHERE configuration.workspace_id = v_owner_id
        AND configuration.billing_interval = 'prepaid_term'
        AND current_revision.billing_mode = 'prepaid_term'
        AND current_revision.payment_transaction_id = configuration.prepaid_term_payment_transaction_id
        AND payment_row.billing_workspace_id = v_owner_id
        AND payment_row.payment_type = 'prepaid_term'
        AND payment_row.status = 'approved'
        AND payment_row.provider = 'manual'
        AND payment_row.reviewed_via = 'admin-console'
        AND payment_row.term_started_at < (v_requested_term_end AT TIME ZONE 'UTC')::date
        AND payment_row.term_paid_through_at > (v_requested_term_start::timestamp AT TIME ZONE 'UTC');

      IF v_prepaid_replacement_transaction_id IS NOT NULL THEN
        SELECT payment_row.amount IS DISTINCT FROM NULLIF(p_snapshot->>'prepaid_amount', '')::numeric
          OR payment_row.monthly_list_price IS DISTINCT FROM NULLIF(p_snapshot->>'subscription_amount', '')::numeric
          OR payment_row.monthly_allowance_gb IS DISTINCT FROM NULLIF(p_snapshot->>'monthly_allowance_gb', '')::numeric
          OR payment_row.prepaid_cycles IS DISTINCT FROM v_requested_term_cycles
          OR payment_row.prepaid_allowance_mode IS DISTINCT FROM COALESCE(
            NULLIF(lower(btrim(p_snapshot->>'prepaid_allowance_mode')), ''), 'term_pool'
          )
          OR payment_row.term_allowance_gb IS DISTINCT FROM
            NULLIF(p_snapshot->>'monthly_allowance_gb', '')::numeric * v_requested_term_cycles
          OR payment_row.term_started_at IS DISTINCT FROM v_requested_term_start
          OR payment_row.term_paid_through_at IS DISTINCT FROM v_requested_term_end
        INTO v_prepaid_payment_corrected
        FROM billing.payment_transactions AS payment_row
        WHERE payment_row.id = v_prepaid_replacement_transaction_id;
      END IF;
    END IF;
  END IF;

  PERFORM set_config('atlas.admin_billing_operation_write', 'on', true);$replacement$;
  v_old_apply text := $old$  v_payment_id := billing.apply_admin_billing_snapshot(
    p_workspace_id, p_billing_mode, p_snapshot,
    COALESCE(NULLIF(btrim(p_actor_label), ''), 'Platform administrator'),
    COALESCE((p_snapshot->>'record_payment')::boolean, false),
    NULL
  );$old$;
  v_new_apply text := $replacement$  v_payment_id := billing.apply_admin_billing_snapshot(
    p_workspace_id, p_billing_mode, p_snapshot,
    COALESCE(NULLIF(btrim(p_actor_label), ''), 'Platform administrator'),
    COALESCE((p_snapshot->>'record_payment')::boolean, false),
    v_prepaid_replacement_transaction_id
  );$replacement$;
  v_old_snapshot text := $old$    'payment_transaction_id', v_payment_id,
    'request_snapshot', p_snapshot$old$;
  v_new_snapshot text := $replacement$    'payment_transaction_id', v_payment_id,
    'payment_corrected', v_prepaid_payment_corrected,
    'request_snapshot', p_snapshot$replacement$;
  v_old_idempotent text := $old$      'payment_transaction_id', CASE
        WHEN COALESCE((v_existing.snapshot->'request_snapshot'->>'record_payment')::boolean, false)
          THEN v_existing.payment_transaction_id ELSE NULL END,
      'idempotent', true$old$;
  v_new_idempotent text := $replacement$      'payment_transaction_id', CASE
        WHEN COALESCE((v_existing.snapshot->'request_snapshot'->>'record_payment')::boolean, false)
          THEN v_existing.payment_transaction_id ELSE NULL END,
      'payment_corrected', COALESCE((v_existing.snapshot->>'payment_corrected')::boolean, false),
      'idempotent', true$replacement$;
  v_old_result text := $old$    'payment_status', CASE WHEN v_payment_id IS NULL THEN 'unpaid' ELSE 'approved' END,
    'idempotent', false$old$;
  v_new_result text := $replacement$    'payment_status', CASE WHEN v_payment_id IS NULL THEN 'unpaid' ELSE 'approved' END,
    'payment_corrected', v_prepaid_payment_corrected,
    'idempotent', false$replacement$;
BEGIN
  v_definition := replace(v_definition, E'\r\n', E'\n');
  IF strpos(v_definition, v_old_declare) = 0
    OR strpos(v_definition, v_old_live) = 0
    OR strpos(v_definition, v_old_apply) = 0
    OR strpos(v_definition, v_old_snapshot) = 0
    OR strpos(v_definition, v_old_idempotent) = 0
    OR strpos(v_definition, v_old_result) = 0 THEN
    RAISE EXCEPTION 'prepaid_billing_create_replacement_definition_changed';
  END IF;

  v_definition := replace(v_definition, v_old_declare, v_new_declare);
  v_definition := replace(v_definition, v_old_live, v_new_live);
  v_definition := replace(v_definition, v_old_apply, v_new_apply);
  v_definition := replace(v_definition, v_old_snapshot, v_new_snapshot);
  v_definition := replace(v_definition, v_old_idempotent, v_new_idempotent);
  v_definition := replace(v_definition, v_old_result, v_new_result);
  EXECUTE v_definition;
END;
$migration$;

NOTIFY pgrst, 'reload schema';
COMMIT;
