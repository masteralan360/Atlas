-- Organization account statements include movements only for shipments that
-- are currently delivered. This keeps entries, balances, totals, and printed
-- shipment counts aligned if a movement exists for a shipment in another state.
DO $$
DECLARE
  v_definition text;
  v_updated text;
  v_cod_source text := $find$FROM public.postal_cod_records c
    WHERE c.workspace_id = p_workspace_id AND c.organization_id = p_organization_id$find$;
  v_cod_replacement text := $replace$FROM public.postal_cod_records c
    JOIN public.postal_shipments eligible ON eligible.workspace_id = c.workspace_id
      AND eligible.id = c.shipment_id AND eligible.organization_id = c.organization_id
      AND eligible.state = 'delivered'
    WHERE c.workspace_id = p_workspace_id AND c.organization_id = p_organization_id$replace$;
  v_fee_source text := $find$FROM public.postal_delivery_fee_records f
    WHERE f.workspace_id = p_workspace_id AND f.organization_id = p_organization_id$find$;
  v_fee_replacement text := $replace$FROM public.postal_delivery_fee_records f
    JOIN public.postal_shipments eligible ON eligible.workspace_id = f.workspace_id
      AND eligible.id = f.shipment_id AND eligible.organization_id = f.organization_id
      AND eligible.state = 'delivered'
    WHERE f.workspace_id = p_workspace_id AND f.organization_id = p_organization_id$replace$;
BEGIN
  SELECT pg_get_functiondef(
    'public.postal_organization_statement(uuid,uuid,integer,integer,timestamptz,timestamptz,text,text)'::regprocedure
  ) INTO v_definition;

  IF position(v_cod_source IN v_definition) = 0
    OR position(v_fee_source IN v_definition) = 0 THEN
    RAISE EXCEPTION 'Could not locate the organization statement movement sources';
  END IF;

  v_updated := replace(v_definition, v_cod_source, v_cod_replacement);
  v_updated := replace(v_updated, v_fee_source, v_fee_replacement);

  IF v_updated = v_definition THEN
    RAISE EXCEPTION 'Could not restrict organization statement to delivered shipments';
  END IF;

  EXECUTE v_updated;
END $$;
