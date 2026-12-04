-- Category membership is now represented only by product_categories. Remove
-- every active database path that reads or mirrors the old scalar first.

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
  SET updated_at = v_now
  WHERE id = p_product_id AND workspace_id = v_workspace_id;

  RETURN v_category_ids;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_product_category_assignments(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_product_category_assignments(uuid, uuid[]) TO authenticated, service_role;

-- Earlier search RPCs retained extra indentation around their exclusion
-- clause, so rewrite the current definitions with whitespace-insensitive
-- matching before dropping the column.
DO $rewrite_product_category_autocomplete$
DECLARE
  v_function record;
  v_definition text;
  v_pattern constant text := 'OR[[:space:]]+product\.category_id[[:space:]]+IS[[:space:]]+NULL[[:space:]]+OR[[:space:]]+NOT[[:space:]]+\(product\.category_id[[:space:]]*=[[:space:]]*ANY\(normalized\.excluded_categories\)\)';
  v_replacement constant text := $replacement$
OR NOT EXISTS (
            SELECT 1 FROM public.product_categories AS assignment
            WHERE assignment.workspace_id = product.workspace_id
              AND assignment.product_id = product.id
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
        'search_products_for_autocomplete',
        'search_products_for_autocomplete_in_storage'
      )
      AND proc.prosrc LIKE '%product.category_id%'
  LOOP
    v_definition := pg_catalog.pg_get_functiondef(v_function.oid);
    v_definition := pg_catalog.regexp_replace(v_definition, v_pattern, v_replacement, 'g');
    IF v_definition LIKE '%product.category_id%' THEN
      RAISE EXCEPTION 'Autocomplete function % still reads products.category_id', v_function.oid::regprocedure;
    END IF;
    IF v_definition NOT LIKE '%public.product_categories AS assignment%' THEN
      RAISE EXCEPTION 'Autocomplete function % was not rewritten to use product_categories', v_function.oid::regprocedure;
    END IF;
    EXECUTE v_definition;
  END LOOP;
END;
$rewrite_product_category_autocomplete$;

DROP TRIGGER IF EXISTS products_legacy_category_assignment ON public.products;
DROP FUNCTION IF EXISTS public.mirror_legacy_product_category_assignment();
DROP TRIGGER IF EXISTS product_categories_legacy_mirror ON public.product_categories;
DROP FUNCTION IF EXISTS public.refresh_legacy_product_category_mirror();

DO $assert_no_product_category_scalar$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS proc
    INNER JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = proc.pronamespace
    WHERE namespace.nspname = 'public'
      AND proc.prosrc LIKE '%product.category_id%'
  ) THEN
    RAISE EXCEPTION 'A public database function still reads products.category_id';
  END IF;
END;
$assert_no_product_category_scalar$;

ALTER TABLE public.products DROP COLUMN IF EXISTS category_id;

NOTIFY pgrst, 'reload schema';
