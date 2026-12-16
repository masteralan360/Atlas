-- Product cache pagination uses a stable UUID cursor. Offset pagination can
-- skip a visible product when rows are deleted or lose visibility between
-- page requests. The count accompanies every page so the client can discard
-- and retry a generation if the visible catalog changes during the read.
CREATE OR REPLACE FUNCTION public.get_visible_product_cache_page_after(
  p_workspace_id uuid,
  p_after_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 1000
)
RETURNS TABLE(total_count bigint, products jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH visible_products AS MATERIALIZED (
    SELECT
      product.*,
      COALESCE(stock.visible_quantity, 0) AS visible_quantity
    FROM public.products AS product
    LEFT JOIN LATERAL (
      SELECT SUM(COALESCE(inventory_row.quantity, 0)) AS visible_quantity
      FROM public.inventory AS inventory_row
      WHERE inventory_row.workspace_id = product.workspace_id
        AND inventory_row.product_id = product.id
        AND COALESCE(inventory_row.is_deleted, false) = false
        AND (
          public.current_user_role() = 'admin'
          OR public.current_user_can_access_storage(product.workspace_id, inventory_row.storage_id)
        )
    ) AS stock ON true
    WHERE p_workspace_id = public.current_workspace_id()
      AND product.workspace_id = p_workspace_id
      AND COALESCE(product.is_deleted, false) = false
      AND (
        NOT COALESCE(product.is_service, false)
        OR public.services_module_allowed(product.workspace_id)
      )
      AND (
        COALESCE(product.is_service, false)
        OR private.current_user_can_access_any_product_storage(
          product.workspace_id,
          product.id,
          product.storage_id
        )
      )
  ),
  page AS (
    SELECT
      visible_products.id,
      (TO_JSONB(visible_products) - 'visible_quantity' - 'quantity' - 'storage_id')
        || JSONB_BUILD_OBJECT(
          'quantity', CASE
            WHEN public.current_user_role() = 'admin' THEN visible_products.quantity
            ELSE visible_products.visible_quantity
          END,
          'storage_id', CASE
            WHEN visible_products.storage_id IS NULL
              OR public.current_user_can_access_storage(p_workspace_id, visible_products.storage_id)
            THEN visible_products.storage_id
            ELSE NULL
          END,
          'storage_name', NULL
        ) AS product
    FROM visible_products
    WHERE p_after_id IS NULL OR visible_products.id > p_after_id
    ORDER BY visible_products.id
    LIMIT GREATEST(LEAST(COALESCE(p_limit, 1000), 1000), 1)
  )
  SELECT
    (SELECT COUNT(*) FROM visible_products),
    COALESCE(
      JSONB_AGG(JSONB_BUILD_OBJECT('id', page.id, 'product', page.product) ORDER BY page.id),
      '[]'::jsonb
    )
  FROM page;
$function$;

REVOKE ALL ON FUNCTION public.get_visible_product_cache_page_after(uuid, uuid, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_visible_product_cache_page_after(uuid, uuid, integer)
  TO authenticated;
