DO $migration$
DECLARE
  function_definition text;
  marker text := $marker$  v_result := pg_catalog.jsonb_build_object(
    'batch', v_result,$marker$;
  replacement text := $replacement$  IF p_payload ? 'transfer_activity_changes' THEN
    IF pg_catalog.jsonb_typeof(p_payload->'transfer_activity_changes') IS DISTINCT FROM 'array'
      OR pg_catalog.jsonb_array_length(p_payload->'transfer_activity_changes') = 0
    THEN
      RAISE EXCEPTION 'Transfer activity rows are invalid'
        USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_array_elements(p_payload->'transfer_activity_changes') AS activity(value)
      WHERE NULLIF(pg_catalog.btrim(activity.value->>'source_workspace_id'), '')::uuid IS DISTINCT FROM v_source_workspace_id
        OR NULLIF(pg_catalog.btrim(activity.value->>'destination_workspace_id'), '')::uuid IS DISTINCT FROM v_destination_workspace_id
        OR NULLIF(pg_catalog.btrim(activity.value->>'source_storage_id'), '')::uuid IS DISTINCT FROM v_source_storage_id
        OR NULLIF(pg_catalog.btrim(activity.value->>'destination_storage_id'), '')::uuid IS DISTINCT FROM v_destination_storage_id
        OR NULLIF(pg_catalog.btrim(activity.value->>'workspace_id'), '')::uuid NOT IN (v_source_workspace_id, v_destination_workspace_id)
        OR (v_jwt_role IS DISTINCT FROM 'service_role'
          AND NULLIF(pg_catalog.btrim(activity.value->>'workspace_id'), '')::uuid IS DISTINCT FROM v_workspace_id)
        OR COALESCE(activity.value->>'transfer_type', '') NOT IN ('manual', 'automation')
        OR COALESCE((activity.value->>'quantity')::numeric, 0) <= 0
        OR NOT EXISTS (
          SELECT 1
          FROM pg_catalog.jsonb_array_elements(p_payload->'inventory_changes') AS change(value)
          WHERE NULLIF(pg_catalog.btrim(change.value->>'workspace_id'), '')::uuid
              IS NOT DISTINCT FROM NULLIF(pg_catalog.btrim(activity.value->>'workspace_id'), '')::uuid
            AND NULLIF(pg_catalog.btrim(change.value->>'product_id'), '')::uuid
              IS NOT DISTINCT FROM NULLIF(pg_catalog.btrim(activity.value->>'product_id'), '')::uuid
            AND NULLIF(pg_catalog.btrim(change.value->>'storage_id'), '')::uuid
              = CASE
                  WHEN NULLIF(pg_catalog.btrim(activity.value->>'workspace_id'), '')::uuid = v_source_workspace_id
                    THEN v_source_storage_id
                  ELSE v_destination_storage_id
                END
            AND pg_catalog.abs(COALESCE((change.value->>'quantity_delta')::numeric, 0))
              = (activity.value->>'quantity')::numeric
        )
    ) THEN
      RAISE EXCEPTION 'Transfer activity rows do not match the transfer'
        USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.inventory_transfer_transactions (
      id,
      workspace_id,
      product_id,
      source_storage_id,
      destination_storage_id,
      quantity,
      transfer_type,
      reorder_rule_id,
      source_workspace_id,
      destination_workspace_id,
      source_workspace_name,
      destination_workspace_name,
      source_storage_name,
      destination_storage_name,
      batch_allocations,
      created_at,
      updated_at,
      version,
      is_deleted
    )
    SELECT
      NULLIF(pg_catalog.btrim(activity.value->>'id'), '')::uuid,
      NULLIF(pg_catalog.btrim(activity.value->>'workspace_id'), '')::uuid,
      NULLIF(pg_catalog.btrim(activity.value->>'product_id'), '')::uuid,
      NULLIF(pg_catalog.btrim(activity.value->>'source_storage_id'), '')::uuid,
      NULLIF(pg_catalog.btrim(activity.value->>'destination_storage_id'), '')::uuid,
      (activity.value->>'quantity')::numeric,
      activity.value->>'transfer_type',
      NULLIF(pg_catalog.btrim(activity.value->>'reorder_rule_id'), '')::uuid,
      v_source_workspace_id,
      v_destination_workspace_id,
      NULLIF(activity.value->>'source_workspace_name', ''),
      NULLIF(activity.value->>'destination_workspace_name', ''),
      NULLIF(activity.value->>'source_storage_name', ''),
      NULLIF(activity.value->>'destination_storage_name', ''),
      CASE
        WHEN pg_catalog.jsonb_typeof(activity.value->'batch_allocations') = 'array'
          THEN activity.value->'batch_allocations'
        ELSE NULL
      END,
      COALESCE(NULLIF(pg_catalog.btrim(activity.value->>'created_at'), '')::timestamptz, v_transferred_at),
      COALESCE(NULLIF(pg_catalog.btrim(activity.value->>'updated_at'), '')::timestamptz, v_transferred_at),
      1,
      false
    FROM pg_catalog.jsonb_array_elements(p_payload->'transfer_activity_changes') AS activity(value);
  END IF;

  v_result := pg_catalog.jsonb_build_object(
    'batch', v_result,$replacement$;
BEGIN
  SELECT pg_catalog.pg_get_functiondef(
    'public.apply_inventory_transfer_batch(uuid,jsonb)'::pg_catalog.regprocedure
  )
  INTO function_definition;

  IF function_definition IS NULL THEN
    RAISE EXCEPTION 'apply_inventory_transfer_batch(uuid, jsonb) was not found';
  END IF;

  IF pg_catalog.strpos(function_definition, 'INSERT INTO public.inventory_transfer_transactions') = 0 THEN
    IF pg_catalog.strpos(function_definition, marker) = 0 THEN
      RAISE EXCEPTION 'Could not locate the transfer result block to extend';
    END IF;

    function_definition := pg_catalog.replace(function_definition, marker, replacement);
    EXECUTE function_definition;
  END IF;
END;
$migration$;
