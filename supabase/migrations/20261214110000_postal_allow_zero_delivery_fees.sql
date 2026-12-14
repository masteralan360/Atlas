BEGIN;

-- A shipment may have an explicitly assigned zero fee. Keep NULL as the
-- marker for a fee that has not yet been assigned.
ALTER TABLE public.postal_shipments
  DROP CONSTRAINT postal_shipment_delivery_fee_check,
  ADD CONSTRAINT postal_shipment_delivery_fee_check
    CHECK (delivery_fee IS NULL OR delivery_fee >= 0);

DO $$
DECLARE
  v_definition text;
  v_updated text;
  v_addon_condition text := 'IF v_addon <= 0 THEN';
  v_total_condition text := 'IF v_total <= 0 OR v_total > 999999999999 THEN';
BEGIN
  SELECT pg_get_functiondef(
    'postal_private.apply_intake_tariff()'::regprocedure
  ) INTO v_definition;

  IF position(v_addon_condition IN v_definition) = 0
    OR (
      length(v_definition) - length(replace(v_definition, v_total_condition, ''))
    ) / length(v_total_condition) <> 2 THEN
    RAISE EXCEPTION 'Could not locate the postal delivery fee validation rules';
  END IF;

  -- A zero manual fee is valid when it was submitted explicitly or is already
  -- assigned to the shipment. An omitted fee on a shipment without an
  -- assignment still requires a tariff or manual fee.
  v_updated := replace(
    v_definition,
    v_addon_condition,
    'IF v_addon < 0 OR (v_addon = 0 AND v_addon_text IS NULL AND OLD.delivery_fee IS NULL) THEN'
  );
  v_updated := replace(
    v_updated,
    v_total_condition,
    'IF v_total < 0 OR v_total > 999999999999 THEN'
  );

  EXECUTE v_updated;
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
