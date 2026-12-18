-- Private, short-lived snapshots for explicitly requested Hybrid exports.
-- Source reads run as the requesting user, so table RLS remains in force.
CREATE SCHEMA IF NOT EXISTS atlas_export;
REVOKE ALL ON SCHEMA atlas_export FROM PUBLIC;
GRANT USAGE ON SCHEMA atlas_export TO authenticated;

CREATE TABLE atlas_export.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  authorization_stamp text NOT NULL,
  snapshot_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour',
  manifest jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE TABLE atlas_export.rows (
  job_id uuid NOT NULL REFERENCES atlas_export.jobs(id) ON DELETE CASCADE,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (job_id, entity_type, entity_id)
);
CREATE INDEX export_jobs_expiry_idx ON atlas_export.jobs(expires_at);
CREATE TABLE atlas_export.audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  event text NOT NULL CHECK (event IN ('created', 'downloaded', 'released', 'expired')),
  occurred_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE atlas_export.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE atlas_export.rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE atlas_export.audit ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION atlas_export.allowed(p_workspace uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT auth.uid() IS NOT NULL
    AND p_workspace = public.current_workspace_id()
    AND public.current_user_role() = 'admin'
    AND EXISTS (SELECT 1 FROM public.workspaces w
      WHERE w.id = p_workspace AND w.data_mode::text = 'hybrid');
$$;
REVOKE ALL ON FUNCTION atlas_export.allowed(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.allowed(uuid) TO authenticated;
-- Revoke access to an existing snapshot if workspace configuration or the
-- requesting administrator's permission assignments change.
CREATE FUNCTION atlas_export.authorization_stamp(p_workspace uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE WHEN auth.uid() IS NOT NULL AND p_workspace = public.current_workspace_id()
    AND public.current_user_role() = 'admin' THEN
    md5(coalesce((SELECT to_jsonb(w)::text FROM public.workspaces w WHERE w.id = p_workspace), '')
      || coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id)::text
        FROM public.workspace_permissions p WHERE p.workspace_id = p_workspace AND p.user_uuid = auth.uid()), ''))
    END;
$$;
REVOKE ALL ON FUNCTION atlas_export.authorization_stamp(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.authorization_stamp(uuid) TO authenticated;
CREATE POLICY export_jobs_read ON atlas_export.jobs FOR SELECT TO authenticated
  USING (requested_by = auth.uid() AND atlas_export.allowed(workspace_id) AND expires_at > now()
    AND authorization_stamp = atlas_export.authorization_stamp(workspace_id));
CREATE POLICY export_jobs_insert ON atlas_export.jobs FOR INSERT TO authenticated
  WITH CHECK (requested_by = auth.uid() AND atlas_export.allowed(workspace_id)
    AND authorization_stamp = atlas_export.authorization_stamp(workspace_id));
CREATE POLICY export_jobs_update ON atlas_export.jobs FOR UPDATE TO authenticated
  USING (requested_by = auth.uid() AND atlas_export.allowed(workspace_id))
  WITH CHECK (requested_by = auth.uid() AND atlas_export.allowed(workspace_id));
CREATE POLICY export_jobs_delete ON atlas_export.jobs FOR DELETE TO authenticated
  USING (requested_by = auth.uid() AND atlas_export.allowed(workspace_id));
CREATE POLICY export_rows_read ON atlas_export.rows FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM atlas_export.jobs j WHERE j.id = job_id));
CREATE POLICY export_rows_insert ON atlas_export.rows FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM atlas_export.jobs j WHERE j.id = job_id));
CREATE POLICY export_audit_insert ON atlas_export.audit FOR INSERT TO authenticated
  WITH CHECK (requested_by = auth.uid() AND atlas_export.allowed(workspace_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON atlas_export.jobs TO authenticated;
GRANT SELECT, INSERT ON atlas_export.rows TO authenticated;
GRANT INSERT ON atlas_export.audit TO authenticated;

-- Fixed registry. Local-only credentials, queues, profiles and device settings
-- are deliberately excluded. A missing table or scope is reported in the manifest.
CREATE FUNCTION atlas_export.registry()
RETURNS TABLE(entity_type text, source_schema text, source_table text)
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT * FROM (VALUES
    ('products','public','products'),
    ('product_storage_assignments','public','product_storage_assignments'),
    ('product_categories','public','product_categories'),
    ('product_uoms','public','product_uoms'),
    ('product_barcodes','public','product_barcodes'),
    ('price_books','public','price_books'),
    ('price_book_items','public','price_book_items'),
    ('categories','public','categories'),
    ('units','public','units'),
    ('unit_relationships','public','unit_relationships'),
    ('product_unit_conversions','public','product_unit_conversions'),
    ('price_book_unit_prices','public','price_book_unit_prices'),
    ('invoices','public','invoices'),
    ('invoice_versions','public','invoice_versions'),
    ('service_access_categories','public','service_access_categories'),
    ('service_access_category_members','public','service_access_category_members'),
    ('service_access_category_services','public','service_access_category_services'),
    ('sales','public','sales'),
    ('sales_exchange','public','sales_exchange'),
    ('sale_items','public','sale_items'),
    ('sale_returns','public','sale_returns'),
    ('sale_return_items','public','sale_return_items'),
    ('sale_product_exchanges','public','sale_product_exchanges'),
    ('order_returns','public','order_returns'),
    ('order_return_items','public','order_return_items'),
    ('workspaces','public','workspaces'),
    ('storages','public','storages'),
    ('storage_member_exclusions','public','storage_member_exclusions'),
    ('inventory','public','inventory'),
    ('inventory_transactions','public','inventory_transactions'),
    ('inventory_transfer_batches','public','inventory_transfer_batches'),
    ('inventory_transfer_sequences','public','inventory_transfer_sequences'),
    ('stock_batches','public','stock_batches'),
    ('product_discounts','public','product_discounts'),
    ('category_discounts','public','category_discounts'),
    ('inventory_transfer_transactions','public','inventory_transfer_transactions'),
    ('reorder_transfer_rules','public','reorder_transfer_rules'),
    ('suppliers','crm','suppliers'),
    ('customers','crm','customers'),
    ('agents','crm','agents'),
    ('agent_types','crm','agent_types'),
    ('agent_excluded_categories','crm','agent_excluded_categories'),
    ('agent_commission_plans','crm','agent_commission_plans'),
    ('agent_commission_memberships','crm','agent_commission_memberships'),
    ('product_commission_rules','crm','product_commission_rules'),
    ('product_commission_rule_agents','crm','product_commission_rule_agents'),
    ('sales_order_agent_assignments','crm','sales_order_agent_assignments'),
    ('agent_commission_entries','crm','agent_commission_entries'),
    ('agent_product_commission_entries','crm','agent_product_commission_entries'),
    ('fleet_vehicles','fleet','fleet_vehicles'),
    ('fleet_vehicle_assignments','fleet','fleet_vehicle_assignments'),
    ('garden_sites','garden','garden_sites'),
    ('garden_construction_projects','garden','garden_construction_projects'),
    ('garden_maintenance_contracts','garden','garden_maintenance_contracts'),
    ('garden_jobs','garden','garden_jobs'),
    ('garden_job_assignments','garden','garden_job_assignments'),
    ('garden_job_activity','garden','garden_job_activity'),
    ('rental_vehicles','car_rental','rental_vehicles'),
    ('rental_requests','car_rental','rental_requests'),
    ('rental_contracts','car_rental','rental_contracts'),
    ('business_partners','crm','business_partners'),
    ('business_partner_groups','crm','business_partner_groups'),
    ('business_partner_merge_candidates','crm','business_partner_merge_candidates'),
    ('business_partner_group_users','crm','business_partner_group_users'),
    ('business_partner_group_partners','crm','business_partner_group_partners'),
    ('customer_profitability_engagements','public','customer_profitability_engagements'),
    ('customer_profitability_attributions','public','customer_profitability_attributions'),
    ('commerce_operations_records','public','commerce_operations_records'),
    ('employees','public','employees'),
    ('budget_settings','budget','budget_settings'),
    ('budget_allocations','budget','budget_allocations'),
    ('expense_categories','budget','expense_categories'),
    ('expense_series','budget','expense_series'),
    ('expense_items','budget','expense_items'),
    ('payroll_statuses','budget','payroll_statuses'),
    ('dividend_statuses','budget','dividend_statuses'),
    ('workspace_contacts','public','workspace_contacts'),
    ('restaurant_table_settings','public','restaurant_table_settings'),
    ('restaurant_pos_tickets','public','restaurant_pos_tickets'),
    ('loans','public','loans'),
    ('loan_installments','public','loan_installments'),
    ('loan_payments','public','loan_payments'),
    ('installment_sales','public','installment_sales'),
    ('installment_sale_installments','public','installment_sale_installments'),
    ('installment_sale_payments','public','installment_sale_payments'),
    ('payment_transactions','public','payment_transactions'),
    ('partner_settlement_operations','public','partner_settlement_operations'),
    ('financial_transaction_voids','public','financial_transaction_voids'),
    ('payment_accounts','payment_accounts','accounts'),
    ('payment_account_member_restrictions','payment_accounts','account_member_restrictions'),
    ('capital_pools','payment_accounts','capital_pools'),
    ('payment_account_balances','payment_accounts','account_balances'),
    ('payment_account_movements','payment_accounts','account_movements'),
    ('payment_account_transfers','payment_accounts','transfers'),
    ('cashier_shifts','payment_accounts','cashier_shifts'),
    ('cashier_shift_currency_counts','payment_accounts','cashier_shift_currency_counts'),
    ('cashier_shift_templates','payment_accounts','cashier_shift_templates'),
    ('cashier_shift_assignments','payment_accounts','cashier_shift_assignments'),
    ('cashier_shift_occurrences','payment_accounts','cashier_shift_occurrences'),
    ('cashier_shift_pause_requests','payment_accounts','cashier_shift_pause_requests'),
    ('cashier_shift_pause_periods','payment_accounts','cashier_shift_pause_periods'),
    ('sales_orders','crm','sales_orders'),
    ('purchase_orders','crm','purchase_orders'),
    ('order_installments','crm','order_installments'),
    ('real_estate_transactions','real_estate','real_estate_transactions'),
    ('real_estate_installments','real_estate','real_estate_installments'),
    ('real_estate_payments','real_estate','real_estate_payments'),
    ('travel_bookings','travel_transportation','travel_bookings'),
    ('travel_passengers','travel_transportation','travel_passengers'),
    ('activity_catalog','activities','activity_catalog'),
    ('activity_transactions','activities','activity_transactions'),
    ('activity_transaction_lines','activities','activity_transaction_lines'),
    ('exchange_pair_prices','fx','exchange_pair_prices'),
    ('exchange_transactions','fx','exchange_transactions'),
    ('exchange_fee_rules','fx','exchange_fee_rules'),
    ('fx_safes','fx','fx_safes'),
    ('fx_safe_balances','fx','fx_safe_balances'),
    ('fx_safe_movements','fx','fx_safe_movements'),
    ('manual_entry_templates','public','manual_entry_templates'),
    ('manual_entries','public','manual_entries'),
    ('clinical_appointments','clinics','clinical_appointments'),
    ('clinical_patients','clinics','clinical_patients'),
    ('clinical_attachments','clinics','clinical_attachments'),
    ('clinical_presets','clinics','clinical_presets')
  ) AS r(entity_type, source_schema, source_table);
$$;
REVOKE ALL ON FUNCTION atlas_export.registry() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.registry() TO authenticated;

CREATE FUNCTION atlas_export.scrub(v jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE result jsonb;
BEGIN
  IF jsonb_typeof(v) = 'object' THEN
    SELECT coalesce(jsonb_object_agg(key, atlas_export.scrub(value)), '{}'::jsonb)
      INTO result FROM jsonb_each(v)
      WHERE key !~* '(password|passwd|secret|token|credential|api.?key|private.?key|access.?key|authorization|service.?role)';
    RETURN result;
  ELSIF jsonb_typeof(v) = 'array' THEN
    SELECT coalesce(jsonb_agg(atlas_export.scrub(value) ORDER BY ordinality), '[]'::jsonb)
      INTO result FROM jsonb_array_elements(v) WITH ORDINALITY;
    RETURN result;
  END IF;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION atlas_export.scrub(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.scrub(jsonb) TO authenticated;

-- STABLE ensures all source reads in the INSERT ... SELECT below share its
-- PostgreSQL statement snapshot, including the scoped reader RPCs.
CREATE FUNCTION atlas_export.collect(p_workspace uuid)
RETURNS TABLE(entity_type text, entity_id text, payload jsonb)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE r record; rel regclass; has_scope boolean;
BEGIN
  IF NOT atlas_export.allowed(p_workspace) THEN
    RAISE EXCEPTION 'Workspace export denied' USING ERRCODE = '42501';
  END IF;
  FOR r IN SELECT * FROM atlas_export.registry() LOOP
    IF NOT atlas_export.supported(r.entity_type, r.source_schema, r.source_table) THEN
      CONTINUE;
    END IF;
    IF r.entity_type = 'workspaces' THEN
      RETURN QUERY SELECT 'workspaces'::text, w.id::text,
        (SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb) FROM jsonb_each(to_jsonb(w))
          WHERE key = ANY (ARRAY['id','name','code','plan','created_at','data_mode',
            'default_currency','pos_convert_to_workspace_currency','iqd_display_preference',
            'max_discount_percent','logo_url','allow_whatsapp','print_lang','print_qr',
            'receipt_template','a4_template','thermal_printing','coordination','upload_limit_mb',
            'sales_agent_commission_sheet_type','sales_agent_commission_mode','ledger_dashboard_config']))
        FROM public.workspaces w WHERE w.id = p_workspace;
    ELSIF r.entity_type = 'products' THEN
      -- The product reader caps each call at 1000 rows.
      DECLARE off integer := 0; n integer;
      BEGIN
        LOOP
          RETURN QUERY SELECT 'products'::text, p.id::text, atlas_export.scrub(p.product)
            FROM public.get_visible_products_for_current_user(p_workspace, NULL, off, 1000) p;
          GET DIAGNOSTICS n = ROW_COUNT;
          EXIT WHEN n < 1000;
          off := off + n;
        END LOOP;
      END;
      -- The catalog reader omits deleted products. Preserve their historical
      -- references where the caller's table privileges and RLS permit it.
      IF to_regclass('public.products') IS NOT NULL
        AND has_table_privilege(current_user, to_regclass('public.products'), 'SELECT') THEN
        RETURN QUERY EXECUTE
          'SELECT $1::text, p.id::text, atlas_export.scrub(to_jsonb(p))
             FROM public.products p WHERE p.workspace_id = $2 AND coalesce(p.is_deleted, false)'
          USING r.entity_type, p_workspace;
      END IF;
    ELSIF r.entity_type IN ('business_partners', 'customers', 'suppliers') THEN
      IF r.entity_type = 'business_partners' THEN
        RETURN QUERY SELECT r.entity_type, p.id::text, atlas_export.scrub(to_jsonb(p))
          FROM crm.list_visible_business_partners(p_workspace) p;
      ELSIF r.entity_type = 'customers' THEN
        RETURN QUERY SELECT r.entity_type, p.id::text, atlas_export.scrub(to_jsonb(p))
          FROM crm.list_visible_customers(p_workspace) p;
      ELSE
        RETURN QUERY SELECT r.entity_type, p.id::text, atlas_export.scrub(to_jsonb(p))
          FROM crm.list_visible_suppliers(p_workspace) p;
      END IF;
    ELSE
      rel := to_regclass(format('%I.%I', r.source_schema, r.source_table));
      IF rel IS NULL OR NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = rel AND c.relkind IN ('r','p'))
        OR NOT has_table_privilege(current_user, rel, 'SELECT') THEN CONTINUE; END IF;
      SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = rel AND attname = 'workspace_id' AND NOT attisdropped)
        AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = rel AND attname = 'id' AND NOT attisdropped)
        INTO has_scope;
      IF has_scope THEN
        RETURN QUERY EXECUTE format(
          'SELECT $1::text, t.id::text, atlas_export.scrub(to_jsonb(t)) FROM %I.%I t WHERE t.workspace_id = $2',
          r.source_schema, r.source_table) USING r.entity_type, p_workspace;
      ELSIF r.entity_type = 'sale_items' AND to_regclass('public.sales') IS NOT NULL THEN
        RETURN QUERY EXECUTE
          'SELECT $1::text, t.id::text, atlas_export.scrub(to_jsonb(t)) FROM public.sale_items t
           JOIN public.sales s ON s.id = t.sale_id WHERE s.workspace_id = $2'
          USING r.entity_type, p_workspace;
      END IF;
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION atlas_export.collect(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.collect(uuid) TO authenticated;

CREATE FUNCTION atlas_export.supported(p_type text, p_schema text, p_table text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE rel regclass;
BEGIN
  IF p_type IN ('workspaces', 'products', 'business_partners', 'customers', 'suppliers') THEN
    RETURN true;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = p_schema
      AND has_schema_privilege(current_user, oid, 'USAGE')) THEN RETURN false; END IF;
  rel := to_regclass(format('%I.%I', p_schema, p_table));
  IF rel IS NULL OR NOT has_schema_privilege(current_user, p_schema, 'USAGE')
    OR NOT has_table_privilege(current_user, rel, 'SELECT')
    OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = rel AND relkind IN ('r','p'))
    OR NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = rel AND attname = 'id' AND NOT attisdropped)
  THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = rel AND attname = 'workspace_id' AND NOT attisdropped)
    OR (p_type = 'sale_items' AND to_regclass('public.sales') IS NOT NULL);
END $$;
REVOKE ALL ON FUNCTION atlas_export.supported(text,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.supported(text,text,text) TO authenticated;

-- Only expired temporary snapshots are removed. The live workspace is never touched.
CREATE FUNCTION atlas_export.cleanup_expired() RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO atlas_export.audit(job_id, workspace_id, requested_by, event)
    SELECT id, workspace_id, requested_by, 'expired' FROM atlas_export.jobs WHERE expires_at <= now();
  DELETE FROM atlas_export.jobs WHERE expires_at <= now();
END;
$$;
REVOKE ALL ON FUNCTION atlas_export.cleanup_expired() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.cleanup_expired() TO authenticated, service_role;

CREATE FUNCTION public.create_workspace_sqlite_export(p_workspace_id uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
DECLARE job atlas_export.jobs; v_manifest jsonb;
BEGIN
  IF NOT atlas_export.allowed(p_workspace_id) THEN
    RAISE EXCEPTION 'Workspace export denied' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended(p_workspace_id::text, 0)) THEN
    RAISE EXCEPTION 'A workspace snapshot is already being created' USING ERRCODE = '55P03';
  END IF;
  PERFORM atlas_export.cleanup_expired();
  IF (SELECT count(*) FROM atlas_export.jobs WHERE workspace_id = p_workspace_id) >= 3 THEN
    RAISE EXCEPTION 'Too many active workspace exports' USING ERRCODE = '54000';
  END IF;
  INSERT INTO atlas_export.jobs(workspace_id, requested_by, authorization_stamp)
    VALUES (p_workspace_id, auth.uid(), atlas_export.authorization_stamp(p_workspace_id)) RETURNING * INTO job;
  -- A single statement reads all source tables at one MVCC snapshot.
  INSERT INTO atlas_export.rows(job_id, entity_type, entity_id, payload)
    SELECT job.id, c.entity_type, c.entity_id, c.payload
    FROM atlas_export.collect(p_workspace_id) c;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'entityType', r.entity_type,
    'supported', atlas_export.supported(r.entity_type, r.source_schema, r.source_table),
    'availability', CASE
      WHEN atlas_export.supported(r.entity_type, r.source_schema, r.source_table) THEN 'included'
      WHEN NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = r.source_schema AND c.relname = r.source_table) THEN 'not_present'
      ELSE 'unavailable' END,
    'scope', CASE WHEN r.entity_type IN ('business_partners','customers','suppliers')
      THEN 'visible_active' ELSE 'visible' END,
    'count', coalesce(counts.n, 0)
  ) ORDER BY r.entity_type), '[]'::jsonb)
  INTO v_manifest
  FROM atlas_export.registry() r
  LEFT JOIN (SELECT entity_type, count(*) n FROM atlas_export.rows
    WHERE job_id = job.id GROUP BY entity_type) counts USING (entity_type);
  UPDATE atlas_export.jobs SET manifest = v_manifest WHERE id = job.id;
  INSERT INTO atlas_export.audit(job_id, workspace_id, requested_by, event)
    VALUES (job.id, job.workspace_id, job.requested_by, 'created');
  RETURN jsonb_build_object('id', job.id, 'workspaceId', job.workspace_id,
    'snapshotAt', job.snapshot_at, 'expiresAt', job.expires_at, 'manifest', v_manifest);
END $$;
-- PostgREST hoists this setting to the request transaction. Other RPCs keep
-- their normal timeouts. Hosted gateway limits still apply.
ALTER FUNCTION public.create_workspace_sqlite_export(uuid) SET statement_timeout = '45s';

CREATE FUNCTION public.get_workspace_sqlite_export(p_job_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object('id', id, 'workspaceId', workspace_id, 'snapshotAt', snapshot_at,
    'expiresAt', expires_at, 'manifest', manifest) FROM atlas_export.jobs WHERE id = p_job_id;
$$;

CREATE FUNCTION atlas_export.camel_key(p_key text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE result text := p_key; match text[];
BEGIN
  LOOP
    match := regexp_match(result, '_([a-z])');
    EXIT WHEN match IS NULL;
    result := regexp_replace(result, '_[a-z]', upper(match[1]));
  END LOOP;
  RETURN result;
END $$;
CREATE FUNCTION atlas_export.normalize_payload(
  p_type text, p_payload jsonb, p_workspace uuid, p_snapshot_at timestamptz
) RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE result jsonb;
BEGIN
  SELECT coalesce(jsonb_object_agg(atlas_export.camel_key(key), value), '{}'::jsonb)
    INTO result FROM jsonb_each(p_payload);
  IF p_type <> 'workspaces' THEN
    result := result || jsonb_build_object('workspaceId', p_workspace);
  END IF;
  IF p_type = 'products' THEN
    result := result || jsonb_build_object(
      'isService', coalesce(nullif(result->'isService', 'null'::jsonb), 'false'::jsonb),
      'sku', coalesce(nullif(result->'sku', 'null'::jsonb), '""'::jsonb),
      'unit', coalesce(nullif(result->'unit', 'null'::jsonb), '""'::jsonb),
      'quantity', coalesce(nullif(result->'quantity', 'null'::jsonb), '0'::jsonb),
      'minStockLevel', coalesce(nullif(result->'minStockLevel', 'null'::jsonb), '0'::jsonb),
      'skuKey', lower(btrim(coalesce(result->>'sku', ''))));
  END IF;
  -- Return JSON as text so JavaScript never rounds PostgreSQL numeric values.
  RETURN (result || jsonb_build_object('syncStatus', 'synced', 'lastSyncedAt', p_snapshot_at))::text;
END $$;
REVOKE ALL ON FUNCTION atlas_export.camel_key(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION atlas_export.normalize_payload(text,jsonb,uuid,timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.camel_key(text) TO authenticated;
GRANT EXECUTE ON FUNCTION atlas_export.normalize_payload(text,jsonb,uuid,timestamptz) TO authenticated;

CREATE FUNCTION public.read_workspace_sqlite_export_page(
  p_job_id uuid, p_after_type text DEFAULT NULL, p_after_id text DEFAULT NULL, p_limit integer DEFAULT 500
) RETURNS TABLE(entity_type text, entity_id text, payload_text text)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM atlas_export.jobs WHERE id = p_job_id) THEN
    RAISE EXCEPTION 'Workspace export unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT r.entity_type, r.entity_id,
    atlas_export.normalize_payload(r.entity_type, r.payload, j.workspace_id, j.snapshot_at)
    FROM atlas_export.rows r JOIN atlas_export.jobs j ON j.id = r.job_id
    WHERE r.job_id = p_job_id AND (p_after_type IS NULL OR
      (r.entity_type, r.entity_id) > (p_after_type, coalesce(p_after_id, '')))
    ORDER BY r.entity_type, r.entity_id LIMIT greatest(1, least(coalesce(p_limit, 500), 500));
END $$;

CREATE FUNCTION public.finish_workspace_sqlite_export(p_job_id uuid, p_downloaded boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  INSERT INTO atlas_export.audit(job_id, workspace_id, requested_by, event)
    SELECT id, workspace_id, requested_by, CASE WHEN p_downloaded THEN 'downloaded' ELSE 'released' END
    FROM atlas_export.jobs WHERE id = p_job_id;
  DELETE FROM atlas_export.jobs WHERE id = p_job_id;
END;
$$;
REVOKE ALL ON FUNCTION public.create_workspace_sqlite_export(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_workspace_sqlite_export(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.read_workspace_sqlite_export_page(uuid,text,text,integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.finish_workspace_sqlite_export(uuid,boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_workspace_sqlite_export(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_workspace_sqlite_export(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.read_workspace_sqlite_export_page(uuid,text,text,integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.finish_workspace_sqlite_export(uuid,boolean) TO authenticated;

-- Existing Atlas deployments already enable pg_cron in earlier migrations.
DO $$
BEGIN
  IF to_regnamespace('cron') IS NOT NULL THEN
    PERFORM cron.schedule('atlas-expired-workspace-exports', '*/15 * * * *',
      'SELECT atlas_export.cleanup_expired()');
  END IF;
END $$;
