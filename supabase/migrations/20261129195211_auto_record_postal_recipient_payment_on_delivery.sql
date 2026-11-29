-- Record the recipient COD movement when a shipment is delivered. This runs
-- from the delivery event so manual and bulk advancement share the same
-- atomic payment and ledger workflow.
BEGIN;

CREATE OR REPLACE FUNCTION postal_private.record_recipient_payment_on_delivery()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = '' AS $$
DECLARE
  v_shipment public.postal_shipments%ROWTYPE;
  v_collected numeric;
  v_signed_amount numeric;
  v_direction text;
  v_payment_id uuid;
  v_record_id uuid;
BEGIN
  IF NEW.event_type <> 'deliver' OR NEW.resulting_state <> 'delivered' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_shipment
  FROM public.postal_shipments
  WHERE workspace_id = NEW.workspace_id AND id = NEW.shipment_id;
  IF NOT FOUND OR v_shipment.state <> 'delivered' THEN
    RAISE EXCEPTION 'postal_delivery_payment_shipment_unavailable';
  END IF;

  IF v_shipment.cod_amount = 0 THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(sum(signed_amount::numeric), 0)
  INTO v_collected
  FROM public.postal_cod_records
  WHERE workspace_id = NEW.workspace_id
    AND shipment_id = NEW.shipment_id
    AND kind = 'collection';

  v_signed_amount := v_shipment.cod_amount::numeric - v_collected;
  IF v_signed_amount = 0 THEN
    RETURN NEW;
  END IF;
  IF abs(v_signed_amount) > 999999999999
    OR sign(v_signed_amount) <> sign(v_shipment.cod_amount::numeric) THEN
    RAISE EXCEPTION 'postal_invalid_payment';
  END IF;

  v_direction := CASE WHEN v_signed_amount > 0 THEN 'incoming' ELSE 'outgoing' END;
  v_payment_id := gen_random_uuid();
  v_record_id := gen_random_uuid();

  INSERT INTO public.payment_transactions(
    id, workspace_id, source_module, source_type, source_record_id,
    source_subrecord_id, direction, amount, currency, payment_method,
    paid_at, counterparty_name, reference_label, note, created_by,
    account_id, account_name_snapshot, metadata
  ) VALUES (
    v_payment_id, NEW.workspace_id, 'postal_service', 'postal_cod',
    NEW.shipment_id, v_record_id, v_direction, abs(v_signed_amount), 'iqd',
    'cash', NEW.created_at, v_shipment.recipient_name, NEW.shipment_id::text,
    NULL, NEW.actor_id, NULL, NULL,
    jsonb_build_object(
      'postalSignedAmount', v_signed_amount,
      'organizationId', v_shipment.organization_id,
      'automaticOnDelivery', true
    )
  );

  INSERT INTO public.postal_cod_records(
    id, workspace_id, shipment_id, organization_id, kind, signed_amount,
    payment_transaction_id, actor_id, notes
  ) VALUES (
    v_record_id, NEW.workspace_id, NEW.shipment_id, v_shipment.organization_id,
    'collection', v_signed_amount::bigint, v_payment_id, NEW.actor_id, NULL
  );

  INSERT INTO public.postal_events(
    workspace_id, shipment_id, event_type, previous_state, resulting_state,
    actor_id, actor_name, notes, metadata
  ) VALUES (
    NEW.workspace_id, NEW.shipment_id, 'cod_recorded', 'delivered', 'delivered',
    NEW.actor_id, NEW.actor_name, NULL,
    jsonb_build_object(
      'signed_amount', v_signed_amount,
      'direction', v_direction,
      'payment_transaction_id', v_payment_id,
      'automatic_on_delivery', true
    )
  );

  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION postal_private.record_recipient_payment_on_delivery()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER postal_record_recipient_payment_on_delivery
  AFTER INSERT ON public.postal_events
  FOR EACH ROW
  WHEN (
    NEW.event_type = 'deliver'
    AND NEW.previous_state = 'out_for_delivery'
    AND NEW.resulting_state = 'delivered'
  )
  EXECUTE FUNCTION postal_private.record_recipient_payment_on_delivery();

COMMIT;
