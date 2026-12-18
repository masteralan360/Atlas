-- Evaluate the same partner access and agent-module rules with indexed lookups.
-- The summary reader also calculates financial totals, which is expensive in RLS.
CREATE FUNCTION crm.can_read_merge_candidate_partner(p_workspace_id uuid, p_partner_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT auth.uid() IS NOT NULL
    AND p_workspace_id = public.current_workspace_id()
    AND EXISTS (
      SELECT 1 FROM crm.business_partners p
      WHERE p.id = p_partner_id AND p.workspace_id = p_workspace_id
        AND crm.can_access_business_partner(p_workspace_id, p.id,
          CASE WHEN p.role = 'supplier' THEN 'supplier' ELSE 'customer' END)
        AND (p.role <> 'agent' OR public.workspace_module_allowed(
          p_workspace_id, (SELECT w.plan::text FROM public.workspaces w WHERE w.id = p_workspace_id), 'agents'))
    );
$$;
REVOKE ALL ON FUNCTION crm.can_read_merge_candidate_partner(uuid,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION crm.can_read_merge_candidate_partner(uuid,uuid) TO authenticated;

ALTER POLICY crm_business_partner_merge_candidates_select ON crm.business_partner_merge_candidates
  USING (
    workspace_id = (SELECT public.current_workspace_id())
    AND crm.can_read_merge_candidate_partner(workspace_id, primary_partner_id)
    AND crm.can_read_merge_candidate_partner(workspace_id, secondary_partner_id)
  );

-- Compute the current workspace authorization stamp once per statement.
ALTER POLICY export_jobs_read ON atlas_export.jobs USING (
  requested_by = (SELECT auth.uid())
  AND workspace_id = (SELECT public.current_workspace_id())
  AND (SELECT atlas_export.allowed(public.current_workspace_id()))
  AND expires_at > now()
  AND authorization_stamp = (SELECT atlas_export.authorization_stamp(public.current_workspace_id()))
);
ALTER POLICY export_jobs_insert ON atlas_export.jobs WITH CHECK (
  requested_by = (SELECT auth.uid())
  AND workspace_id = (SELECT public.current_workspace_id())
  AND (SELECT atlas_export.allowed(public.current_workspace_id()))
  AND authorization_stamp = (SELECT atlas_export.authorization_stamp(public.current_workspace_id()))
);
-- The authorized job set is independent of each individual export row.
ALTER POLICY export_rows_insert ON atlas_export.rows WITH CHECK (
  job_id IN (SELECT j.id FROM atlas_export.jobs j)
);
ALTER POLICY export_rows_read ON atlas_export.rows USING (
  job_id IN (SELECT j.id FROM atlas_export.jobs j)
);
