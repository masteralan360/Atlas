CREATE TABLE IF NOT EXISTS public.storefront_brand_showcases (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  id text NOT NULL,
  name text NOT NULL,
  brand_color text NOT NULL,
  category_id uuid NOT NULL,
  priority integer NOT NULL,
  is_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  CONSTRAINT storefront_brand_showcases_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT storefront_brand_showcases_workspace_priority_key UNIQUE (workspace_id, priority),
  CONSTRAINT storefront_brand_showcases_workspace_category_fkey
    FOREIGN KEY (workspace_id, category_id)
    REFERENCES public.categories (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT storefront_brand_showcases_id_check
    CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  CONSTRAINT storefront_brand_showcases_name_check
    CHECK (length(btrim(name)) > 0),
  CONSTRAINT storefront_brand_showcases_color_check
    CHECK (brand_color ~ '^#[0-9A-Fa-f]{6}$'),
  CONSTRAINT storefront_brand_showcases_priority_check
    CHECK (priority > 0)
);

CREATE INDEX IF NOT EXISTS storefront_brand_showcases_workspace_enabled_priority_idx
  ON public.storefront_brand_showcases (workspace_id, priority)
  WHERE is_enabled = true;

CREATE OR REPLACE FUNCTION public.validate_storefront_brand_showcase()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'Brand showcase identifiers are stable and cannot be changed';
  END IF;

  NEW.id := lower(btrim(NEW.id));
  NEW.name := btrim(NEW.name);
  NEW.brand_color := upper(btrim(NEW.brand_color));

  IF NEW.id !~ '^[a-z0-9][a-z0-9-]{0,62}$' THEN
    RAISE EXCEPTION 'Brand showcase identifier must use lowercase letters, numbers, and hyphens';
  END IF;
  IF length(NEW.name) = 0 THEN
    RAISE EXCEPTION 'Brand showcase name is required';
  END IF;
  IF NEW.brand_color !~ '^#[0-9A-F]{6}$' THEN
    RAISE EXCEPTION 'Brand showcase color must be a six-digit hexadecimal color';
  END IF;
  IF NEW.priority IS NULL OR NEW.priority < 1 THEN
    RAISE EXCEPTION 'Brand showcase priority must be a positive integer';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.storefront_brand_showcases AS existing
    WHERE existing.workspace_id = NEW.workspace_id
      AND existing.priority = NEW.priority
      AND (TG_OP = 'INSERT' OR existing.id <> NEW.id)
  ) THEN
    RAISE EXCEPTION 'Requested brand showcase priority % is already occupied in this workspace.', NEW.priority
      USING ERRCODE = '23505',
            CONSTRAINT = 'storefront_brand_showcases_workspace_priority_key';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS validate_storefront_brand_showcase_on_write ON public.storefront_brand_showcases;
CREATE TRIGGER validate_storefront_brand_showcase_on_write
BEFORE INSERT OR UPDATE ON public.storefront_brand_showcases
FOR EACH ROW
EXECUTE FUNCTION public.validate_storefront_brand_showcase();

DROP TRIGGER IF EXISTS update_storefront_brand_showcases_updated_at ON public.storefront_brand_showcases;
CREATE TRIGGER update_storefront_brand_showcases_updated_at
BEFORE UPDATE ON public.storefront_brand_showcases
FOR EACH ROW
EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.storefront_brand_showcases ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS storefront_brand_showcases_select ON public.storefront_brand_showcases;
CREATE POLICY storefront_brand_showcases_select
  ON public.storefront_brand_showcases FOR SELECT TO authenticated
  USING (
    workspace_id = public.current_workspace_id()
    AND public.current_user_role() IN ('admin', 'staff')
  );

DROP POLICY IF EXISTS storefront_brand_showcases_insert ON public.storefront_brand_showcases;
CREATE POLICY storefront_brand_showcases_insert
  ON public.storefront_brand_showcases FOR INSERT TO authenticated
  WITH CHECK (
    workspace_id = public.current_workspace_id()
    AND public.current_user_role() = 'admin'
  );

DROP POLICY IF EXISTS storefront_brand_showcases_update ON public.storefront_brand_showcases;
CREATE POLICY storefront_brand_showcases_update
  ON public.storefront_brand_showcases FOR UPDATE TO authenticated
  USING (
    workspace_id = public.current_workspace_id()
    AND public.current_user_role() = 'admin'
  )
  WITH CHECK (
    workspace_id = public.current_workspace_id()
    AND public.current_user_role() = 'admin'
  );

DROP POLICY IF EXISTS storefront_brand_showcases_delete ON public.storefront_brand_showcases;
CREATE POLICY storefront_brand_showcases_delete
  ON public.storefront_brand_showcases FOR DELETE TO authenticated
  USING (
    workspace_id = public.current_workspace_id()
    AND public.current_user_role() = 'admin'
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON public.storefront_brand_showcases TO authenticated, service_role;

INSERT INTO public.storefront_brand_showcases (
  workspace_id,
  id,
  name,
  brand_color,
  category_id,
  priority,
  is_enabled
)
SELECT
  config.workspace_id,
  'sheglam',
  'SHEGLAM',
  '#D94F7B',
  category.id,
  1,
  true
FROM public.website_storefront_configs AS config
JOIN LATERAL (
  SELECT category.id
  FROM public.categories AS category
  WHERE category.workspace_id = config.workspace_id
    AND lower(btrim(category.name)) = 'sheglam'
    AND COALESCE(category.is_deleted, false) = false
  ORDER BY category.created_at, category.id
  LIMIT 1
) AS category ON true
WHERE config.site_key = 'jumla-khaleej'
ON CONFLICT (workspace_id, id) DO UPDATE SET
  name = EXCLUDED.name,
  brand_color = EXCLUDED.brand_color,
  category_id = EXCLUDED.category_id,
  priority = EXCLUDED.priority,
  is_enabled = EXCLUDED.is_enabled;
