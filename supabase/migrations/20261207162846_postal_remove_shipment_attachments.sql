BEGIN;

CREATE FUNCTION public.postal_remove_shipment_attachments(
  p_workspace_id uuid,
  p_shipment_id uuid,
  p_object_keys text[]
) RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
DECLARE
  v_workspace_id uuid := public.current_workspace_id();
  v_actor_id uuid := auth.uid();
  v_role text;
  v_shipment public.postal_shipments;
  v_key text;
  v_known_count integer;
BEGIN
  IF v_actor_id IS NULL OR p_workspace_id IS DISTINCT FROM v_workspace_id OR p_shipment_id IS NULL
    OR p_object_keys IS NULL OR cardinality(p_object_keys) < 1 OR cardinality(p_object_keys) > 5
    OR cardinality(p_object_keys) <> cardinality(ARRAY(
      SELECT DISTINCT supplied.object_key FROM unnest(p_object_keys) AS supplied(object_key)
    )) THEN
    RAISE EXCEPTION 'postal_not_authorized' USING ERRCODE = '42501';
  END IF;

  v_role := postal_private.access_role(v_workspace_id);
  IF COALESCE(v_role, '') NOT IN ('admin', 'office', 'merchant') THEN
    RAISE EXCEPTION 'postal_not_authorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_shipment
  FROM public.postal_shipments
  WHERE workspace_id = v_workspace_id AND id = p_shipment_id AND deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND OR NOT postal_private.can_read(v_workspace_id, v_shipment.organization_id) THEN
    RAISE EXCEPTION 'postal_unavailable' USING ERRCODE = '42501';
  END IF;
  IF v_shipment.state <> 'draft'
    AND NOT (v_role = 'admin' AND v_shipment.state <> 'cancelled') THEN
    RAISE EXCEPTION 'postal_attachment_shipment_locked' USING ERRCODE = '42501';
  END IF;

  FOREACH v_key IN ARRAY p_object_keys LOOP
    IF v_key !~ (
      '^' || v_workspace_id::text || '/shipment-attachments/' || p_shipment_id::text ||
      '/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}--atlas-shipment-attachment-v1[.]webp$'
    ) THEN
      RAISE EXCEPTION 'postal_attachment_invalid' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  SELECT count(*) INTO v_known_count
  FROM unnest(p_object_keys) AS requested(object_key)
  WHERE EXISTS (
    SELECT 1 FROM public.postal_shipment_attachments attachment
    WHERE attachment.workspace_id = v_workspace_id
      AND attachment.shipment_id = p_shipment_id
      AND attachment.object_key = requested.object_key
  ) OR EXISTS (
    SELECT 1 FROM public.postal_shipment_attachment_cleanup cleanup
    WHERE cleanup.workspace_id = v_workspace_id
      AND cleanup.shipment_id = p_shipment_id
      AND cleanup.object_key = requested.object_key
  );
  IF v_known_count <> cardinality(p_object_keys) THEN
    RAISE EXCEPTION 'postal_attachment_unavailable' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.postal_shipment_attachment_cleanup(workspace_id, shipment_id, object_key)
  SELECT v_workspace_id, p_shipment_id, attachment.object_key
  FROM public.postal_shipment_attachments attachment
  WHERE attachment.workspace_id = v_workspace_id
    AND attachment.shipment_id = p_shipment_id
    AND attachment.object_key = ANY(p_object_keys)
  ON CONFLICT (workspace_id, object_key) DO NOTHING;

  DELETE FROM public.postal_shipment_attachments attachment
  WHERE attachment.workspace_id = v_workspace_id
    AND attachment.shipment_id = p_shipment_id
    AND attachment.object_key = ANY(p_object_keys);

  RETURN p_object_keys;
END;
$function$;

REVOKE ALL ON FUNCTION public.postal_remove_shipment_attachments(uuid, uuid, text[])
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.postal_remove_shipment_attachments(uuid, uuid, text[])
  TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
