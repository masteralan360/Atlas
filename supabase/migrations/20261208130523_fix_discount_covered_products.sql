CREATE OR REPLACE FUNCTION public.list_discount_page(
  p_workspace_id uuid,
  p_discount_kind text,
  p_search text,
  p_page integer,
  p_page_size integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_search text := NULLIF(btrim(COALESCE(p_search, '')), '');
  v_page integer := GREATEST(COALESCE(p_page, 1), 1);
  v_page_size integer := LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 100);
  v_result jsonb;
BEGIN
  IF p_discount_kind IS NULL OR p_discount_kind NOT IN ('products', 'categories') THEN
    RAISE EXCEPTION 'Invalid discount kind';
  END IF;

  IF p_workspace_id IS DISTINCT FROM public.current_workspace_id() THEN
    RAISE EXCEPTION 'Workspace access denied' USING ERRCODE = '42501';
  END IF;

  IF p_discount_kind = 'products' THEN
    WITH filtered AS (
      SELECT discount.id, discount.updated_at
      FROM public.product_discounts AS discount
      JOIN public.products AS product
        ON product.id = discount.product_id
       AND product.workspace_id = p_workspace_id
       AND product.is_deleted = false
       AND (
         NOT COALESCE(product.is_service, false)
         OR public.can_access_service(auth.uid(), product.id)
       )
      WHERE discount.workspace_id = p_workspace_id
        AND discount.is_deleted = false
        AND (
          v_search IS NULL
          OR strpos(lower(product.name), lower(v_search)) > 0
          OR strpos(lower(COALESCE(product.sku, '')), lower(v_search)) > 0
          OR strpos(lower(discount.discount_type), lower(v_search)) > 0
          OR EXISTS (
            SELECT 1
            FROM public.product_categories AS assignment
            JOIN public.categories AS category
              ON category.id = assignment.category_id
             AND category.workspace_id = p_workspace_id
             AND category.is_deleted = false
            WHERE assignment.workspace_id = p_workspace_id
              AND assignment.product_id = product.id
              AND assignment.is_deleted = false
              AND strpos(lower(category.name), lower(v_search)) > 0
          )
        )
    ),
    page AS (
      SELECT discount.*
      FROM public.product_discounts AS discount
      JOIN filtered ON filtered.id = discount.id
      ORDER BY filtered.updated_at DESC, filtered.id DESC
      LIMIT v_page_size
      OFFSET (v_page - 1)::bigint * v_page_size
    ),
    product_stock AS (
      SELECT inventory.product_id, COALESCE(SUM(inventory.quantity), 0)::numeric AS quantity
      FROM public.inventory AS inventory
      WHERE inventory.workspace_id = p_workspace_id
        AND inventory.is_deleted = false
        AND inventory.product_id IN (SELECT page.product_id FROM page)
      GROUP BY inventory.product_id
    ),
    items AS (
      SELECT page.updated_at, page.id, jsonb_build_object(
        'discount', to_jsonb(page),
        'product', product_snapshot.product,
        'stock_total', COALESCE(product_stock.quantity, 0),
        'category_product_count', 0,
        'has_eligible_stock', true
      ) AS value
      FROM page
      LEFT JOIN LATERAL (
        SELECT visible_product.product
        FROM public.get_visible_products_for_current_user(
          p_workspace_id,
          ARRAY[page.product_id],
          0,
          1
        ) AS visible_product
      ) AS product_snapshot ON true
      LEFT JOIN product_stock ON product_stock.product_id = page.product_id
    )
    SELECT jsonb_build_object(
      'items', COALESCE((SELECT jsonb_agg(value ORDER BY updated_at DESC, id DESC) FROM items), '[]'::jsonb),
      'total_count', (SELECT COUNT(*) FROM filtered),
      'covered_product_count', 0
    ) INTO v_result;
  ELSE
    WITH filtered AS (
      SELECT discount.id, discount.updated_at
      FROM public.category_discounts AS discount
      JOIN public.categories AS category
        ON category.id = discount.category_id
       AND category.workspace_id = p_workspace_id
       AND category.is_deleted = false
      WHERE discount.workspace_id = p_workspace_id
        AND discount.is_deleted = false
        AND (
          v_search IS NULL
          OR strpos(lower(category.name), lower(v_search)) > 0
          OR strpos(lower(discount.discount_type), lower(v_search)) > 0
        )
    ),
    page AS (
      SELECT discount.*
      FROM public.category_discounts AS discount
      JOIN filtered ON filtered.id = discount.id
      ORDER BY filtered.updated_at DESC, filtered.id DESC
      LIMIT v_page_size
      OFFSET (v_page - 1)::bigint * v_page_size
    ),
    page_products AS (
      SELECT DISTINCT assignment.product_id
      FROM page
      JOIN public.product_categories AS assignment
        ON assignment.workspace_id = p_workspace_id
       AND assignment.category_id = page.category_id
       AND assignment.is_deleted = false
      JOIN public.products AS product
        ON product.id = assignment.product_id
       AND product.workspace_id = p_workspace_id
       AND product.is_deleted = false
       AND (
         NOT COALESCE(product.is_service, false)
         OR public.can_access_service(auth.uid(), product.id)
       )
    ),
    product_stock AS (
      SELECT inventory.product_id, COALESCE(SUM(inventory.quantity), 0)::numeric AS quantity
      FROM public.inventory AS inventory
      WHERE inventory.workspace_id = p_workspace_id
        AND inventory.is_deleted = false
        AND inventory.product_id IN (SELECT page_products.product_id FROM page_products)
      GROUP BY inventory.product_id
    ),
    category_details AS (
      SELECT page.id,
        COUNT(DISTINCT product.id)::integer AS product_count,
        CASE
          WHEN page.min_stock_threshold IS NULL THEN true
          ELSE COALESCE(BOOL_OR(COALESCE(product_stock.quantity, 0) >= page.min_stock_threshold), false)
        END AS has_eligible_stock
      FROM page
      LEFT JOIN public.product_categories AS assignment
        ON assignment.workspace_id = p_workspace_id
       AND assignment.category_id = page.category_id
       AND assignment.is_deleted = false
      LEFT JOIN public.products AS product
        ON product.id = assignment.product_id
       AND product.workspace_id = p_workspace_id
       AND product.is_deleted = false
       AND (
         NOT COALESCE(product.is_service, false)
         OR public.can_access_service(auth.uid(), product.id)
       )
      LEFT JOIN product_stock ON product_stock.product_id = product.id
      GROUP BY page.id, page.min_stock_threshold
    ),
    items AS (
      SELECT page.updated_at, page.id, jsonb_build_object(
        'discount', to_jsonb(page),
        'category', to_jsonb(category),
        'stock_total', 0,
        'category_product_count', COALESCE(category_details.product_count, 0),
        'has_eligible_stock', COALESCE(category_details.has_eligible_stock, page.min_stock_threshold IS NULL)
      ) AS value
      FROM page
      LEFT JOIN public.categories AS category ON category.id = page.category_id
      LEFT JOIN category_details ON category_details.id = page.id
    )
    SELECT jsonb_build_object(
      'items', COALESCE((SELECT jsonb_agg(value ORDER BY updated_at DESC, id DESC) FROM items), '[]'::jsonb),
      'total_count', (SELECT COUNT(*) FROM filtered),
      'covered_product_count', (SELECT COUNT(*) FROM page_products)
    ) INTO v_result;
  END IF;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.list_discount_page(uuid, text, text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_discount_page(uuid, text, text, integer, integer) TO authenticated, service_role;

CREATE INDEX IF NOT EXISTS idx_product_discounts_workspace_updated_id
  ON public.product_discounts (workspace_id, updated_at DESC, id DESC)
  WHERE is_deleted = false;

CREATE INDEX IF NOT EXISTS idx_category_discounts_workspace_updated_id
  ON public.category_discounts (workspace_id, updated_at DESC, id DESC)
  WHERE is_deleted = false;
