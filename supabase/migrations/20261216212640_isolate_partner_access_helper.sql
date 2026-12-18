-- Keep the policy's privileged lookup outside the API-exposed CRM schema.
CREATE SCHEMA crm_private;
REVOKE ALL ON SCHEMA crm_private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA crm_private TO authenticated;
ALTER FUNCTION crm.can_read_merge_candidate_partner(uuid,uuid) SET SCHEMA crm_private;
