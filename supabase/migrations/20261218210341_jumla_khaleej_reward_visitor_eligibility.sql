-- Existing milestones remain available to regular orders.
ALTER TABLE public.storefront_order_reward_milestones
  ADD COLUMN is_regular_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN is_new_visitor_enabled boolean NOT NULL DEFAULT false;

-- Keep the existing validation and save operation in the same transaction.
CREATE FUNCTION public.save_jumla_khaleej_reward_eligibility(
  p_workspace_id uuid,
  p_shopping_mode text,
  p_is_enabled boolean,
  p_milestones jsonb,
  p_rule_set_id uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_rule_set_id uuid;
  v_item jsonb;
BEGIN
  IF jsonb_typeof(p_milestones) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Add at least one milestone before saving';
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_milestones)
  LOOP
    IF (v_item ? 'is_regular_enabled' AND jsonb_typeof(v_item -> 'is_regular_enabled') IS DISTINCT FROM 'boolean')
       OR (v_item ? 'is_new_visitor_enabled' AND jsonb_typeof(v_item -> 'is_new_visitor_enabled') IS DISTINCT FROM 'boolean') THEN
      RAISE EXCEPTION 'Choose valid reward eligibility settings';
    END IF;
  END LOOP;

  v_rule_set_id := public.save_jumla_khaleej_order_reward_set(
    p_workspace_id, p_shopping_mode, p_is_enabled, p_milestones, p_rule_set_id
  );

  UPDATE public.storefront_order_reward_milestones AS milestone
  SET is_regular_enabled = COALESCE((item ->> 'is_regular_enabled')::boolean, true),
      is_new_visitor_enabled = COALESCE((item ->> 'is_new_visitor_enabled')::boolean, false)
  FROM jsonb_array_elements(p_milestones) AS items(item)
  WHERE milestone.rule_set_id = v_rule_set_id
    AND milestone.threshold = (item ->> 'threshold')::numeric;

  RETURN v_rule_set_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.save_jumla_khaleej_reward_eligibility(uuid, text, boolean, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_jumla_khaleej_reward_eligibility(uuid, text, boolean, jsonb, uuid) TO service_role;
