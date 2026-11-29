BEGIN;

-- Bulk advancement is an admin-only entry point. Each call still delegates to
-- postal_command so its existing shipment locks, validations, events, and
-- transition side effects remain authoritative.
CREATE OR REPLACE FUNCTION public.postal_bulk_advance_step(
  p_command text,
  p_payload jsonb,
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = '' AS $$
BEGIN
  IF postal_private.access_role(public.current_workspace_id()) IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'postal_bulk_admin_required' USING ERRCODE = '42501';
  END IF;

  IF p_command IS NULL OR p_command NOT IN (
    'receive',
    'authorize_transfer',
    'dispatch',
    'arrive',
    'out_for_delivery',
    'postpone_delivery',
    'deliver'
  ) THEN
    RAISE EXCEPTION 'postal_invalid_transition' USING ERRCODE = '23514';
  END IF;

  RETURN public.postal_command(p_command, p_payload, p_request_id);
END;
$$;

REVOKE ALL ON FUNCTION public.postal_bulk_advance_step(text, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.postal_bulk_advance_step(text, jsonb, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
