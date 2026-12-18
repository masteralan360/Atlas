-- Include workspace identity metadata without exporting authentication secrets.
ALTER FUNCTION atlas_export.registry() RENAME TO registry_base;
CREATE FUNCTION atlas_export.registry()
RETURNS TABLE(entity_type text, source_schema text, source_table text)
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT * FROM atlas_export.registry_base()
  UNION ALL SELECT * FROM (VALUES ('users','auth','users'), ('profiles','public','profiles'),
    ('workspace_permissions','public','workspace_permissions')) AS r(entity_type,source_schema,source_table);
$$;
REVOKE ALL ON FUNCTION atlas_export.registry() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.registry() TO authenticated;
ALTER FUNCTION atlas_export.supported(text,text,text) RENAME TO supported_base;
CREATE FUNCTION atlas_export.supported(p_type text,p_schema text,p_table text)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT CASE WHEN p_type IN ('users','profiles','workspace_permissions') THEN true
    ELSE atlas_export.supported_base(p_type,p_schema,p_table) END;
$$;
REVOKE ALL ON FUNCTION atlas_export.supported(text,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.supported(text,text,text) TO authenticated;

-- auth.users is restricted. Return only the fields needed by the local user model.
CREATE FUNCTION atlas_export.workspace_users(p_workspace uuid)
RETURNS TABLE(entity_id text,payload jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p.id::text, jsonb_build_object('id',p.id,'workspace_id',p.workspace_id,
    'email',u.email,'name',p.name,'role',p.role,'profile_url',p.profile_url,
    'created_at',p.created_at,'updated_at',p.created_at,'version',1,'is_deleted',false)
  FROM public.profiles p JOIN auth.users u ON u.id=p.id
  WHERE atlas_export.allowed(p_workspace) AND p.workspace_id=p_workspace;
$$;
REVOKE ALL ON FUNCTION atlas_export.workspace_users(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION atlas_export.workspace_users(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION atlas_export.collect(p_workspace uuid)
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
    ELSIF r.entity_type = 'users' THEN
      RETURN QUERY SELECT 'users'::text, u.entity_id, atlas_export.scrub(u.payload)
        FROM atlas_export.workspace_users(p_workspace) u;
    ELSIF r.entity_type = 'profiles' THEN
      RETURN QUERY SELECT 'profiles'::text, p.id::text, jsonb_build_object(
        'id', p.id, 'workspace_id', p.workspace_id, 'current_workspace', p.current_workspace,
        'name', p.name, 'role', p.role, 'profile_url', p.profile_url,
        'created_at', p.created_at, 'monthly_target', p.monthly_target)
        FROM public.profiles p WHERE p.workspace_id = p_workspace;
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

CREATE OR REPLACE FUNCTION atlas_export.normalize_payload(
  p_type text, p_payload jsonb, p_workspace uuid, p_snapshot_at timestamptz
) RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE result jsonb;
BEGIN
  SELECT coalesce(jsonb_object_agg(atlas_export.camel_key(key), value), '{}'::jsonb)
    INTO result FROM jsonb_each(p_payload);
  IF p_type <> 'workspaces' THEN
    result := result || jsonb_build_object('workspaceId', p_workspace);
  END IF;
  IF p_type = 'profiles' THEN
    result := (result - 'currentWorkspace') || jsonb_build_object(
      'currentWorkspaceId', coalesce(nullif(result->'currentWorkspace', 'null'::jsonb), to_jsonb(p_workspace)));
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
