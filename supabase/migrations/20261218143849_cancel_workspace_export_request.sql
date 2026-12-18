-- Track cancellation independently of the snapshot transaction.
CREATE TABLE atlas_export.cancelled_requests (
  workspace_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  request_id uuid NOT NULL,
  cancelled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, requested_by, request_id)
);
ALTER TABLE atlas_export.cancelled_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON atlas_export.cancelled_requests FROM PUBLIC, anon, authenticated;
ALTER TABLE atlas_export.jobs ADD COLUMN request_id uuid;
CREATE UNIQUE INDEX export_jobs_request_idx ON atlas_export.jobs(workspace_id, requested_by, request_id)
  WHERE request_id IS NOT NULL;

CREATE FUNCTION atlas_export.request_marker(p_user uuid, p_workspace uuid, p_request uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = '' AS $$
  SELECT 'atlas-export:' || md5(p_user::text || ':' || p_workspace::text || ':' || p_request::text);
$$;
REVOKE ALL ON FUNCTION atlas_export.request_marker(uuid,uuid,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.request_marker(uuid,uuid,uuid) TO authenticated;

CREATE FUNCTION atlas_export.request_cancelled(p_workspace uuid, p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM atlas_export.cancelled_requests c
    WHERE c.workspace_id=p_workspace AND c.requested_by=auth.uid() AND c.request_id=p_request);
$$;
REVOKE ALL ON FUNCTION atlas_export.request_cancelled(uuid,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.request_cancelled(uuid,uuid) TO authenticated;

-- Keep source reads under the requesting user's RLS permissions.
CREATE FUNCTION public.create_workspace_sqlite_export_request(p_workspace_id uuid, p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
DECLARE marker text; result jsonb;
BEGIN
  IF p_request_id IS NULL OR NOT coalesce(atlas_export.allowed(p_workspace_id), false) THEN
    RAISE EXCEPTION 'Workspace export denied' USING ERRCODE='42501';
  END IF;
  marker := atlas_export.request_marker(auth.uid(), p_workspace_id, p_request_id);
  PERFORM set_config('application_name', marker, true);
  PERFORM pg_advisory_xact_lock(hashtextextended(marker, 1234));
  IF atlas_export.request_cancelled(p_workspace_id, p_request_id) THEN
    RAISE EXCEPTION 'Export cancelled' USING ERRCODE='57014';
  END IF;
  result := public.create_workspace_sqlite_export(p_workspace_id);
  IF atlas_export.request_cancelled(p_workspace_id, p_request_id) THEN
    RAISE EXCEPTION 'Export cancelled' USING ERRCODE='57014';
  END IF;
  UPDATE atlas_export.jobs SET request_id=p_request_id WHERE id=(result->>'id')::uuid
    AND workspace_id=p_workspace_id AND requested_by=auth.uid();
  RETURN result;
END;
$$;
ALTER FUNCTION public.create_workspace_sqlite_export_request(uuid,uuid) SET statement_timeout = '45s';
REVOKE ALL ON FUNCTION public.create_workspace_sqlite_export_request(uuid,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_workspace_sqlite_export_request(uuid,uuid) TO authenticated;

-- Signal only the matching, authenticated user's export. The request lock
-- coordinates cancellation with a snapshot that is about to commit.
CREATE FUNCTION atlas_export.cancel_request(p_workspace uuid, p_request uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE marker text; target record; signalled boolean := false;
BEGIN
  IF p_request IS NULL OR NOT coalesce(atlas_export.allowed(p_workspace), false) THEN
    RAISE EXCEPTION 'Workspace export denied' USING ERRCODE='42501';
  END IF;
  marker := atlas_export.request_marker(auth.uid(), p_workspace, p_request);
  INSERT INTO atlas_export.cancelled_requests(workspace_id,requested_by,request_id)
    VALUES(p_workspace,auth.uid(),p_request) ON CONFLICT DO NOTHING;
  PERFORM pg_stat_clear_snapshot();
  FOR target IN SELECT pid FROM pg_stat_activity
    WHERE application_name=marker AND state='active' AND pid<>pg_backend_pid()
      AND backend_type='client backend'
  LOOP
    signalled := pg_cancel_backend(target.pid) OR signalled;
  END LOOP;
  BEGIN
    PERFORM set_config('lock_timeout','8s',true);
    PERFORM pg_advisory_xact_lock(hashtextextended(marker, 1234));
    INSERT INTO atlas_export.audit(job_id,workspace_id,requested_by,event)
      SELECT id,workspace_id,requested_by,'released' FROM atlas_export.jobs
      WHERE workspace_id=p_workspace AND requested_by=auth.uid() AND request_id=p_request;
    DELETE FROM atlas_export.jobs WHERE workspace_id=p_workspace
      AND requested_by=auth.uid() AND request_id=p_request;
  EXCEPTION WHEN lock_not_available THEN
    -- The tombstone still prevents a late request from completing.
    NULL;
  END;
  RETURN signalled;
END;
$$;
REVOKE ALL ON FUNCTION atlas_export.cancel_request(uuid,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.cancel_request(uuid,uuid) TO authenticated;
CREATE FUNCTION public.cancel_workspace_sqlite_export_request(p_workspace_id uuid, p_request_id uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  SELECT atlas_export.cancel_request(p_workspace_id,p_request_id);
$$;
REVOKE ALL ON FUNCTION public.cancel_workspace_sqlite_export_request(uuid,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_workspace_sqlite_export_request(uuid,uuid) TO authenticated;

-- Expire cancellation markers and clean any committed job left by a race.
CREATE OR REPLACE FUNCTION atlas_export.cleanup_expired() RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO atlas_export.audit(job_id,workspace_id,requested_by,event)
    SELECT j.id,j.workspace_id,j.requested_by,'released' FROM atlas_export.jobs j
    JOIN atlas_export.cancelled_requests c ON c.workspace_id=j.workspace_id
      AND c.requested_by=j.requested_by AND c.request_id=j.request_id;
  DELETE FROM atlas_export.jobs j USING atlas_export.cancelled_requests c
    WHERE c.workspace_id=j.workspace_id AND c.requested_by=j.requested_by AND c.request_id=j.request_id;
  INSERT INTO atlas_export.audit(job_id,workspace_id,requested_by,event)
    SELECT id,workspace_id,requested_by,'expired' FROM atlas_export.jobs WHERE expires_at<=now();
  DELETE FROM atlas_export.jobs WHERE expires_at<=now();
  DELETE FROM atlas_export.cancelled_requests WHERE cancelled_at < now()-interval '1 hour';
END;
$$;
