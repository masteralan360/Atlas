-- Partner rows are intentionally not directly SELECT-granted to authenticated.
-- Resolve both sides through the existing permission-checked reader so that
-- reading merge candidates does not require a direct table grant.
ALTER POLICY crm_business_partner_merge_candidates_select
  ON crm.business_partner_merge_candidates
  USING (
    workspace_id = public.current_workspace_id()
    AND (
      SELECT count(*)
      FROM crm.read_business_partner_summaries(
        business_partner_merge_candidates.workspace_id,
        ARRAY[primary_partner_id, secondary_partner_id]
      ) AS partner(value)
      WHERE crm.can_access_business_partner(
        business_partner_merge_candidates.workspace_id, (partner.value->>'id')::uuid,
        CASE WHEN partner.value->>'role' = 'supplier' THEN 'supplier' ELSE 'customer' END
      )
      AND (
        partner.value->>'role' IS DISTINCT FROM 'agent'
        OR public.workspace_module_allowed(
          business_partner_merge_candidates.workspace_id,
          (SELECT w.plan::text FROM public.workspaces w
           WHERE w.id = business_partner_merge_candidates.workspace_id), 'agents'
        )
      )
    ) = CASE WHEN primary_partner_id = secondary_partner_id THEN 1 ELSE 2 END
  );
