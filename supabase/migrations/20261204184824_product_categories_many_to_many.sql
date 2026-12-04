-- Product/category membership is stored as a workspace-scoped relation.
-- The scalar products.category_id/category columns remain temporary mirrors
-- for older clients during the rollout.

CREATE UNIQUE INDEX IF NOT EXISTS products_workspace_id_id_unique
  ON public.products (workspace_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS categories_workspace_id_id_unique
  ON public.categories (workspace_id, id);

CREATE TABLE IF NOT EXISTS public.product_categories (
  id text PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  category_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  is_deleted boolean NOT NULL DEFAULT false,
  CONSTRAINT product_categories_workspace_product_category_key
    UNIQUE (workspace_id, product_id, category_id),
  CONSTRAINT product_categories_id_matches_pair
    CHECK (id = product_id::text || ':' || category_id::text),
  CONSTRAINT product_categories_product_workspace_fkey
    FOREIGN KEY (workspace_id, product_id)
    REFERENCES public.products (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT product_categories_category_workspace_fkey
    FOREIGN KEY (workspace_id, category_id)
    REFERENCES public.categories (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS product_categories_workspace_product_active_idx
  ON public.product_categories (workspace_id, product_id, category_id)
  WHERE is_deleted = false;
CREATE INDEX IF NOT EXISTS product_categories_workspace_category_active_idx
  ON public.product_categories (workspace_id, category_id, product_id)
  WHERE is_deleted = false;

ALTER TABLE public.product_categories ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS product_categories_select_workspace ON public.product_categories;
CREATE POLICY product_categories_select_workspace
  ON public.product_categories FOR SELECT TO authenticated
  USING (workspace_id = public.current_workspace_id());
DROP POLICY IF EXISTS product_categories_insert_workspace ON public.product_categories;
CREATE POLICY product_categories_insert_workspace
  ON public.product_categories FOR INSERT TO authenticated
  WITH CHECK (workspace_id = public.current_workspace_id());
DROP POLICY IF EXISTS product_categories_update_workspace ON public.product_categories;
CREATE POLICY product_categories_update_workspace
  ON public.product_categories FOR UPDATE TO authenticated
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
DROP POLICY IF EXISTS product_categories_delete_workspace ON public.product_categories;
CREATE POLICY product_categories_delete_workspace
  ON public.product_categories FOR DELETE TO authenticated
  USING (workspace_id = public.current_workspace_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON public.product_categories TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.enforce_product_category_assignment_workspace()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_product_workspace_id uuid;
  v_category_workspace_id uuid;
BEGIN
  SELECT product.workspace_id INTO v_product_workspace_id
  FROM public.products AS product
  WHERE product.id = NEW.product_id;
  SELECT category.workspace_id INTO v_category_workspace_id
  FROM public.categories AS category
  WHERE category.id = NEW.category_id;

  IF v_product_workspace_id IS NULL
    OR v_category_workspace_id IS NULL
    OR NEW.workspace_id IS DISTINCT FROM v_product_workspace_id
    OR NEW.workspace_id IS DISTINCT FROM v_category_workspace_id
  THEN
    RAISE EXCEPTION 'Product categories must belong to the same workspace'
      USING ERRCODE = '23514';
  END IF;

  IF NOT NEW.is_deleted AND EXISTS (
    SELECT 1 FROM public.categories AS category
    WHERE category.id = NEW.category_id
      AND COALESCE(category.is_deleted, false) = true
  ) THEN
    RAISE EXCEPTION 'A deleted category cannot be assigned to a product'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS product_categories_workspace_guard ON public.product_categories;
CREATE TRIGGER product_categories_workspace_guard
  BEFORE INSERT OR UPDATE OF workspace_id, product_id, category_id, is_deleted
  ON public.product_categories
  FOR EACH ROW EXECUTE FUNCTION public.enforce_product_category_assignment_workspace();

-- Preserve behavior for pre-rollout clients that still change products.category_id.
CREATE OR REPLACE FUNCTION public.mirror_legacy_product_category_assignment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_category_id uuid;
  v_category_name text;
  v_now timestamptz := timezone('utc', now());
BEGIN
  IF current_setting('atlas.product_categories_internal', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
    AND OLD.category_id IS NOT DISTINCT FROM NEW.category_id
    AND (NEW.category_id IS NOT NULL OR OLD.category IS NOT DISTINCT FROM NEW.category)
  THEN
    RETURN NEW;
  END IF;

  IF NEW.category_id IS NULL AND BTRIM(COALESCE(NEW.category, '')) <> '' THEN
    SELECT category.id, category.name
    INTO v_category_id, v_category_name
    FROM public.categories AS category
    WHERE category.workspace_id = NEW.workspace_id
      AND LOWER(BTRIM(category.name)) = LOWER(BTRIM(NEW.category))
      AND COALESCE(category.is_deleted, false) = false
    ORDER BY category.created_at, category.id
    LIMIT 1;
    IF v_category_id IS NOT NULL THEN
      NEW.category_id := v_category_id;
    END IF;
  END IF;

  UPDATE public.product_categories AS assignment
  SET is_deleted = true,
      updated_at = v_now,
      version = assignment.version + 1
  WHERE assignment.workspace_id = NEW.workspace_id
    AND assignment.product_id = NEW.id
    AND assignment.is_deleted = false
    AND assignment.category_id IS DISTINCT FROM NEW.category_id;

  IF NEW.category_id IS NOT NULL THEN
    SELECT category.name INTO v_category_name
    FROM public.categories AS category
    WHERE category.id = NEW.category_id
      AND category.workspace_id = NEW.workspace_id
      AND COALESCE(category.is_deleted, false) = false;
    IF v_category_name IS NULL THEN
      RAISE EXCEPTION 'The selected product category is unavailable in this workspace'
        USING ERRCODE = '23503';
    END IF;

    INSERT INTO public.product_categories (
      id, workspace_id, product_id, category_id, created_at, updated_at, version, is_deleted
    ) VALUES (
      NEW.id::text || ':' || NEW.category_id::text,
      NEW.workspace_id,
      NEW.id,
      NEW.category_id,
      v_now,
      v_now,
      1,
      false
    )
    ON CONFLICT (workspace_id, product_id, category_id) DO UPDATE
      SET is_deleted = false,
          updated_at = EXCLUDED.updated_at,
          version = product_categories.version + 1;
    NEW.category := v_category_name;
  ELSE
    NEW.category := NULLIF(BTRIM(NEW.category), '');
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS products_legacy_category_assignment ON public.products;
CREATE TRIGGER products_legacy_category_assignment
  BEFORE INSERT OR UPDATE OF category_id, category ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.mirror_legacy_product_category_assignment();

-- Keep the scalar compatibility mirror coherent when an offline assignment
-- mutation arrives or a category is removed. Preserve every other membership.
CREATE OR REPLACE FUNCTION public.refresh_legacy_product_category_mirror()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_current_category_id uuid;
  v_next_category_id uuid;
  v_next_category_name text;
  v_should_refresh boolean := false;
  v_now timestamptz := timezone('utc', now());
BEGIN
  IF current_setting('atlas.product_categories_internal', true) = 'on' THEN
    RETURN NULL;
  END IF;

  SELECT product.category_id INTO v_current_category_id
  FROM public.products AS product
  WHERE product.id = NEW.product_id
    AND product.workspace_id = NEW.workspace_id
    AND COALESCE(product.is_deleted, false) = false;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF NEW.is_deleted AND v_current_category_id = NEW.category_id THEN
    v_should_refresh := true;
  ELSIF NOT NEW.is_deleted AND v_current_category_id IS NULL THEN
    v_should_refresh := true;
  END IF;
  IF NOT v_should_refresh THEN
    RETURN NULL;
  END IF;

  SELECT assignment.category_id, category.name
  INTO v_next_category_id, v_next_category_name
  FROM public.product_categories AS assignment
  INNER JOIN public.categories AS category
    ON category.id = assignment.category_id
   AND category.workspace_id = assignment.workspace_id
   AND COALESCE(category.is_deleted, false) = false
  WHERE assignment.workspace_id = NEW.workspace_id
    AND assignment.product_id = NEW.product_id
    AND assignment.is_deleted = false
  ORDER BY category.created_at, category.id
  LIMIT 1;

  PERFORM set_config('atlas.product_categories_internal', 'on', true);
  UPDATE public.products AS product
  SET category_id = v_next_category_id,
      category = v_next_category_name,
      updated_at = v_now,
      version = product.version + 1
  WHERE product.id = NEW.product_id
    AND product.workspace_id = NEW.workspace_id
    AND product.category_id IS DISTINCT FROM v_next_category_id;
  PERFORM set_config('atlas.product_categories_internal', 'off', true);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('atlas.product_categories_internal', 'off', true);
  RAISE;
END;
$function$;

DROP TRIGGER IF EXISTS product_categories_legacy_mirror ON public.product_categories;
CREATE TRIGGER product_categories_legacy_mirror
  AFTER INSERT OR UPDATE OF is_deleted, category_id
  ON public.product_categories
  FOR EACH ROW EXECUTE FUNCTION public.refresh_legacy_product_category_mirror();

-- Backfill the authoritative scalar ID first. Legacy text is used only when
-- there is no valid category ID; duplicate names resolve to the oldest active
-- workspace category so the migration is deterministic and idempotent.
WITH valid_id_assignments AS (
  SELECT product.workspace_id, product.id AS product_id, category.id AS category_id,
         product.created_at, product.updated_at
  FROM public.products AS product
  INNER JOIN public.categories AS category
    ON category.id = product.category_id
   AND category.workspace_id = product.workspace_id
   AND COALESCE(category.is_deleted, false) = false
  WHERE product.category_id IS NOT NULL
), legacy_names AS (
  SELECT product.workspace_id,
         product.id AS product_id,
         category.id AS category_id,
         product.created_at,
         product.updated_at,
         ROW_NUMBER() OVER (
           PARTITION BY product.workspace_id, product.id
           ORDER BY category.created_at, category.id
         ) AS match_rank
  FROM public.products AS product
  INNER JOIN public.categories AS category
    ON category.workspace_id = product.workspace_id
   AND LOWER(BTRIM(category.name)) = LOWER(BTRIM(product.category))
   AND COALESCE(category.is_deleted, false) = false
  WHERE BTRIM(COALESCE(product.category, '')) <> ''
    AND NOT EXISTS (
      SELECT 1 FROM valid_id_assignments AS valid
      WHERE valid.workspace_id = product.workspace_id AND valid.product_id = product.id
    )
), assignment_candidates AS (
  SELECT * FROM valid_id_assignments
  UNION ALL
  SELECT workspace_id, product_id, category_id, created_at, updated_at
  FROM legacy_names WHERE match_rank = 1
)
INSERT INTO public.product_categories (
  id, workspace_id, product_id, category_id, created_at, updated_at, version, is_deleted
)
SELECT candidate.product_id::text || ':' || candidate.category_id::text,
       candidate.workspace_id,
       candidate.product_id,
       candidate.category_id,
       COALESCE(candidate.created_at, timezone('utc', now())),
       COALESCE(candidate.updated_at, timezone('utc', now())),
       1,
       false
FROM assignment_candidates AS candidate
ON CONFLICT (workspace_id, product_id, category_id) DO NOTHING;

-- Recover non-empty legacy category names that do not yet have a category row.
WITH missing_names AS (
  SELECT DISTINCT ON (product.workspace_id, LOWER(BTRIM(product.category)))
         product.workspace_id,
         BTRIM(product.category) AS name,
         COALESCE(product.created_at, timezone('utc', now())) AS created_at,
         COALESCE(product.updated_at, timezone('utc', now())) AS updated_at
  FROM public.products AS product
  WHERE product.workspace_id IS NOT NULL
    AND BTRIM(COALESCE(product.category, '')) <> ''
    AND NOT EXISTS (
      SELECT 1 FROM public.categories AS category
      WHERE category.workspace_id = product.workspace_id
        AND LOWER(BTRIM(category.name)) = LOWER(BTRIM(product.category))
        AND COALESCE(category.is_deleted, false) = false
    )
  ORDER BY product.workspace_id, LOWER(BTRIM(product.category)), product.created_at, product.id
)
INSERT INTO public.categories (id, workspace_id, name, created_at, updated_at, is_deleted)
SELECT gen_random_uuid(), workspace_id, name, created_at, updated_at, false
FROM missing_names;

WITH legacy_names AS (
  SELECT product.workspace_id,
         product.id AS product_id,
         category.id AS category_id,
         ROW_NUMBER() OVER (
           PARTITION BY product.workspace_id, product.id
           ORDER BY category.created_at, category.id
         ) AS match_rank
  FROM public.products AS product
  INNER JOIN public.categories AS category
    ON category.workspace_id = product.workspace_id
   AND LOWER(BTRIM(category.name)) = LOWER(BTRIM(product.category))
   AND COALESCE(category.is_deleted, false) = false
  WHERE BTRIM(COALESCE(product.category, '')) <> ''
    AND NOT EXISTS (
      SELECT 1 FROM public.product_categories AS assignment
      WHERE assignment.workspace_id = product.workspace_id
        AND assignment.product_id = product.id
        AND assignment.is_deleted = false
    )
)
INSERT INTO public.product_categories (
  id, workspace_id, product_id, category_id, created_at, updated_at, version, is_deleted
)
SELECT legacy.product_id::text || ':' || legacy.category_id::text,
       legacy.workspace_id,
       legacy.product_id,
       legacy.category_id,
       timezone('utc', now()),
       timezone('utc', now()),
       1,
       false
FROM legacy_names AS legacy
WHERE legacy.match_rank = 1
ON CONFLICT (workspace_id, product_id, category_id) DO NOTHING;

-- Normalize the compatibility mirror after assignments are backfilled. Rows
-- with a valid category ID keep it; rows with a missing or deleted ID recover
-- the oldest active category matching their legacy text.
UPDATE public.products AS product
SET category = category.name
FROM public.categories AS category
WHERE category.id = product.category_id
  AND category.workspace_id = product.workspace_id
  AND COALESCE(category.is_deleted, false) = false
  AND product.category IS DISTINCT FROM category.name;

WITH legacy_primary_candidates AS (
  SELECT product.workspace_id,
         product.id AS product_id,
         category.id AS category_id,
         category.name AS category_name,
         ROW_NUMBER() OVER (
           PARTITION BY product.workspace_id, product.id
           ORDER BY category.created_at, category.id
         ) AS match_rank
  FROM public.products AS product
  INNER JOIN public.categories AS category
    ON category.workspace_id = product.workspace_id
   AND LOWER(BTRIM(category.name)) = LOWER(BTRIM(product.category))
   AND COALESCE(category.is_deleted, false) = false
  WHERE BTRIM(COALESCE(product.category, '')) <> ''
    AND NOT EXISTS (
      SELECT 1 FROM public.categories AS current_category
      WHERE current_category.workspace_id = product.workspace_id
        AND current_category.id = product.category_id
        AND COALESCE(current_category.is_deleted, false) = false
    )
)
UPDATE public.products AS product
SET category_id = legacy.category_id,
    category = legacy.category_name
FROM legacy_primary_candidates AS legacy
WHERE legacy.match_rank = 1
  AND legacy.workspace_id = product.workspace_id
  AND legacy.product_id = product.id;

CREATE OR REPLACE FUNCTION public.set_product_category_assignments(
  p_product_id uuid,
  p_category_ids uuid[]
)
RETURNS uuid[]
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_workspace_id uuid := public.current_workspace_id();
  v_category_ids uuid[] := COALESCE(p_category_ids, ARRAY[]::uuid[]);
  v_now timestamptz := timezone('utc', now());
  v_primary_category_id uuid;
  v_primary_category_name text;
BEGIN
  IF v_workspace_id IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'A signed-in workspace is required to assign product categories'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.products AS product
    WHERE product.id = p_product_id
      AND product.workspace_id = v_workspace_id
      AND COALESCE(product.is_deleted, false) = false
  ) THEN
    RAISE EXCEPTION 'Product not found in the active workspace'
      USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(v_category_ids) AS requested(category_id)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.categories AS category
      WHERE category.id = requested.category_id
        AND category.workspace_id = v_workspace_id
        AND COALESCE(category.is_deleted, false) = false
    )
  ) THEN
    RAISE EXCEPTION 'One or more selected categories are unavailable in this workspace'
      USING ERRCODE = '23503';
  END IF;

  SELECT COALESCE(array_agg(deduplicated.category_id ORDER BY deduplicated.ordinal), ARRAY[]::uuid[])
  INTO v_category_ids
  FROM (
    SELECT requested.category_id, MIN(requested.ordinal) AS ordinal
    FROM unnest(v_category_ids) WITH ORDINALITY AS requested(category_id, ordinal)
    GROUP BY requested.category_id
  ) AS deduplicated;
  SELECT requested.category_id, category.name
  INTO v_primary_category_id, v_primary_category_name
  FROM unnest(v_category_ids) WITH ORDINALITY AS requested(category_id, ordinal)
  INNER JOIN public.categories AS category
    ON category.id = requested.category_id AND category.workspace_id = v_workspace_id
  ORDER BY requested.ordinal
  LIMIT 1;

  PERFORM set_config('atlas.product_categories_internal', 'on', true);
  UPDATE public.product_categories AS assignment
  SET is_deleted = true,
      updated_at = v_now,
      version = assignment.version + 1
  WHERE assignment.workspace_id = v_workspace_id
    AND assignment.product_id = p_product_id
    AND assignment.is_deleted = false
    AND NOT (assignment.category_id = ANY(v_category_ids));

  INSERT INTO public.product_categories (
    id, workspace_id, product_id, category_id, created_at, updated_at, version, is_deleted
  )
  SELECT p_product_id::text || ':' || requested.category_id::text,
         v_workspace_id,
         p_product_id,
         requested.category_id,
         v_now,
         v_now,
         1,
         false
  FROM unnest(v_category_ids) AS requested(category_id)
  ON CONFLICT (workspace_id, product_id, category_id) DO UPDATE
    SET is_deleted = false,
        updated_at = EXCLUDED.updated_at,
        version = product_categories.version + 1;

  UPDATE public.products
  SET category_id = v_primary_category_id,
      category = v_primary_category_name,
      updated_at = v_now
  WHERE id = p_product_id AND workspace_id = v_workspace_id;
  PERFORM set_config('atlas.product_categories_internal', 'off', true);
  RETURN v_category_ids;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('atlas.product_categories_internal', 'off', true);
  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_product_category_assignments(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_product_category_assignments(uuid, uuid[]) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.delete_product_category(p_category_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_workspace_id uuid := public.current_workspace_id();
  v_now timestamptz := timezone('utc', now());
BEGIN
  IF v_workspace_id IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'A signed-in workspace is required to delete a product category'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.categories AS category
    WHERE category.id = p_category_id
      AND category.workspace_id = v_workspace_id
      AND COALESCE(category.is_deleted, false) = false
  ) THEN
    RAISE EXCEPTION 'Category not found in the active workspace'
      USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.product_categories AS assignment
  SET is_deleted = true,
      updated_at = v_now,
      version = assignment.version + 1
  WHERE assignment.workspace_id = v_workspace_id
    AND assignment.category_id = p_category_id
    AND assignment.is_deleted = false;

  UPDATE public.categories
  SET is_deleted = true,
      updated_at = v_now
  WHERE id = p_category_id
    AND workspace_id = v_workspace_id;
  RETURN p_category_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_product_category(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_product_category(uuid) TO authenticated, service_role;

-- Update all source-paged product/service queries and autocomplete exclusions
-- in place while retaining their current signatures and stock/storage rules.
DO $rewrite_category_read_paths$
DECLARE
  v_function record;
  v_definition text;
  v_old_filter constant text := 'product.category_id = ANY(p_category_ids)';
  v_new_filter constant text := $replacement$
EXISTS (
  SELECT 1
  FROM public.product_categories AS assignment
  WHERE assignment.workspace_id = product.workspace_id
    AND assignment.product_id = product.id
    AND assignment.is_deleted = false
    AND assignment.category_id = ANY(p_category_ids)
)$replacement$;
  v_old_search constant text := 'WHERE category.id = product.category_id';
  v_new_search constant text := $replacement$
WHERE EXISTS (
            SELECT 1 FROM public.product_categories AS assignment
            WHERE assignment.workspace_id = product.workspace_id
              AND assignment.product_id = product.id
              AND assignment.category_id = category.id
              AND assignment.is_deleted = false
          )$replacement$;
  v_old_exclusion constant text := E'OR product.category_id IS NULL\n        OR NOT (product.category_id = ANY(normalized.excluded_categories))';
  v_new_exclusion constant text := $replacement$
OR NOT EXISTS (
          SELECT 1 FROM public.product_categories AS assignment
          WHERE assignment.workspace_id = product.workspace_id
            AND assignment.product_id = product.id
            AND assignment.is_deleted = false
            AND assignment.category_id = ANY(normalized.excluded_categories)
        )$replacement$;
  v_old_candidate_exclusion constant text := E'OR search_candidates.category_id IS NULL\n        OR NOT (search_candidates.category_id = ANY(normalized.excluded_categories))';
  v_new_candidate_exclusion constant text := $replacement$
OR NOT EXISTS (
          SELECT 1 FROM public.product_categories AS assignment
          WHERE assignment.workspace_id = search_candidates.workspace_id
            AND assignment.product_id = search_candidates.id
            AND assignment.is_deleted = false
            AND assignment.category_id = ANY(normalized.excluded_categories)
        )$replacement$;
BEGIN
  FOR v_function IN
    SELECT proc.oid
    FROM pg_catalog.pg_proc AS proc
    INNER JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = proc.pronamespace
    WHERE namespace.nspname = 'public'
      AND proc.proname IN (
        'get_products_catalog_page',
        'get_services_catalog_page',
        'search_products_for_autocomplete',
        'search_products_for_autocomplete_in_storage'
      )
      AND (
        proc.prosrc LIKE '%' || v_old_filter || '%'
        OR proc.prosrc LIKE '%' || v_old_search || '%'
        OR proc.prosrc LIKE '%' || v_old_exclusion || '%'
        OR proc.prosrc LIKE '%' || v_old_candidate_exclusion || '%'
      )
  LOOP
    v_definition := pg_catalog.pg_get_functiondef(v_function.oid);
    IF pg_catalog.strpos(v_definition, v_old_filter) > 0 THEN
      v_definition := pg_catalog.replace(v_definition, v_old_filter, v_new_filter);
    END IF;
    IF pg_catalog.strpos(v_definition, v_old_search) > 0 THEN
      v_definition := pg_catalog.replace(v_definition, v_old_search, v_new_search);
    END IF;
    IF pg_catalog.strpos(v_definition, v_old_exclusion) > 0 THEN
      v_definition := pg_catalog.replace(v_definition, v_old_exclusion, v_new_exclusion);
    END IF;
    IF pg_catalog.strpos(v_definition, v_old_candidate_exclusion) > 0 THEN
      v_definition := pg_catalog.replace(v_definition, v_old_candidate_exclusion, v_new_candidate_exclusion);
    END IF;
    IF pg_catalog.strpos(v_definition, 'public.product_categories AS assignment') = 0 THEN
      RAISE EXCEPTION 'Could not update category membership reads for function %', v_function.oid::regprocedure;
    END IF;
    EXECUTE v_definition;
  END LOOP;
END;
$rewrite_category_read_paths$;

-- Product discount rules remain single-category rules. When a product has
-- several categories, the existing newest-active-rule ranking picks one.
DO $rewrite_category_discount_paths$
DECLARE
  v_function record;
  v_definition text;
  v_old_join constant text := 'p.category_id = cd.category_id';
  v_old_product_join constant text := 'product.category_id = cd.category_id';
  v_new_join constant text := $replacement$
EXISTS (
        SELECT 1 FROM public.product_categories AS assignment
        WHERE assignment.workspace_id = p.workspace_id
          AND assignment.product_id = p.id
          AND assignment.category_id = cd.category_id
          AND assignment.is_deleted = false
      )$replacement$;
  v_new_product_join constant text := $replacement$
EXISTS (
        SELECT 1 FROM public.product_categories AS assignment
        WHERE assignment.workspace_id = product.workspace_id
          AND assignment.product_id = product.id
          AND assignment.category_id = cd.category_id
          AND assignment.is_deleted = false
      )$replacement$;
BEGIN
  FOR v_function IN
    SELECT proc.oid
    FROM pg_catalog.pg_proc AS proc
    INNER JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = proc.pronamespace
    WHERE namespace.nspname = 'public'
      AND (
        proc.prosrc LIKE '%' || v_old_join || '%'
        OR proc.prosrc LIKE '%' || v_old_product_join || '%'
      )
  LOOP
    v_definition := pg_catalog.pg_get_functiondef(v_function.oid);
    v_definition := pg_catalog.replace(v_definition, v_old_join, v_new_join);
    v_definition := pg_catalog.replace(v_definition, v_old_product_join, v_new_product_join);
    IF pg_catalog.strpos(v_definition, 'public.product_categories AS assignment') = 0 THEN
      RAISE EXCEPTION 'Could not update category discount membership for function %', v_function.oid::regprocedure;
    END IF;
    EXECUTE v_definition;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS proc
    INNER JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = proc.pronamespace
    WHERE namespace.nspname = 'public'
      AND (
        proc.prosrc LIKE '%' || v_old_join || '%'
        OR proc.prosrc LIKE '%' || v_old_product_join || '%'
      )
  ) THEN
    RAISE EXCEPTION 'A product category discount query still uses the legacy scalar category';
  END IF;
END;
$rewrite_category_discount_paths$;

CREATE OR REPLACE FUNCTION public.current_user_is_excluded_from_product_category(
  p_workspace_id uuid,
  p_product_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.products AS product
    INNER JOIN crm.agents AS agent
      ON agent.workspace_id = product.workspace_id
     AND agent.linked_user_id = auth.uid()
     AND COALESCE(agent.is_deleted, false) = false
    INNER JOIN crm.agent_excluded_categories AS exclusion
      ON exclusion.agent_id = agent.id
     AND exclusion.workspace_id = product.workspace_id
     AND COALESCE(exclusion.is_deleted, false) = false
    INNER JOIN public.product_categories AS assignment
      ON assignment.workspace_id = product.workspace_id
     AND assignment.product_id = product.id
     AND assignment.category_id = exclusion.category_id
     AND assignment.is_deleted = false
    WHERE product.id = p_product_id
      AND product.workspace_id = p_workspace_id
      AND COALESCE(product.is_deleted, false) = false
  );
$function$;

REVOKE ALL ON FUNCTION public.current_user_is_excluded_from_product_category(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_user_is_excluded_from_product_category(uuid, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
