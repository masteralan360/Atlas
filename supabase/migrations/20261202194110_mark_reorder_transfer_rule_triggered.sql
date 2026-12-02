CREATE OR REPLACE FUNCTION public.mark_reorder_transfer_rule_triggered(
  p_workspace_id uuid,
  p_rule_id uuid,
  p_triggered_at timestamp with time zone
)
RETURNS SETOF public.reorder_transfer_rules
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  UPDATE public.reorder_transfer_rules AS rule
  SET last_triggered_at = p_triggered_at,
      updated_at = pg_catalog.now(),
      version = rule.version + 1
  WHERE rule.id = p_rule_id
    AND rule.workspace_id = p_workspace_id
    AND p_workspace_id = public.current_workspace_id()
    AND rule.is_deleted = false
    AND p_triggered_at IS NOT NULL
  RETURNING rule.*;
$function$;

REVOKE ALL ON FUNCTION public.mark_reorder_transfer_rule_triggered(uuid, uuid, timestamp with time zone)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_reorder_transfer_rule_triggered(uuid, uuid, timestamp with time zone)
  TO authenticated;

COMMENT ON FUNCTION public.mark_reorder_transfer_rule_triggered(uuid, uuid, timestamp with time zone) IS
  'Atomically updates only reorder trigger metadata so a stale automatic evaluation cannot overwrite rule settings.';
