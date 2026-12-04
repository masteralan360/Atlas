-- Keep reservation filtering inside the source-paged catalog query so row
-- totals and page boundaries stay consistent when the filter is active.
DO $catalog_reservation_filter$
DECLARE
  v_definition text;
  v_signature_end integer;
  v_filter_marker constant text := 'AND (p_min_price IS NULL OR product.price >= p_min_price)';
  v_support_filter_marker constant text := E'AND NOT EXISTS (\n        SELECT 1\n        FROM page_match_ids';
  v_filter_replacement constant text := $replacement$
AND (
  COALESCE(p_reservation_status, 'all') = 'all'
  OR (
    (p_reservation_status = 'reserved'
      AND COALESCE(product.is_service, false) = false
      AND EXISTS (
        SELECT 1
        FROM private.sales_order_stock_reservations AS reservation
        WHERE reservation.workspace_id = product.workspace_id
          AND reservation.product_id = product.id
          AND reservation.quantity > 0
          AND public.current_user_can_access_storage(product.workspace_id, reservation.storage_id)
      ))
    OR (p_reservation_status = 'unreserved'
      AND (COALESCE(product.is_service, false) = true OR NOT EXISTS (
        SELECT 1
        FROM private.sales_order_stock_reservations AS reservation
        WHERE reservation.workspace_id = product.workspace_id
          AND reservation.product_id = product.id
          AND reservation.quantity > 0
          AND public.current_user_can_access_storage(product.workspace_id, reservation.storage_id)
      )))
  )
)
AND (p_min_price IS NULL OR product.price >= p_min_price)$replacement$;
  v_support_filter_replacement constant text := $support_filter$
AND (
  COALESCE(p_reservation_status, 'all') = 'all'
  OR (
    (p_reservation_status = 'reserved'
      AND COALESCE(family_product.is_service, false) = false
      AND EXISTS (
        SELECT 1
        FROM private.sales_order_stock_reservations AS reservation
        WHERE reservation.workspace_id = family_product.workspace_id
          AND reservation.product_id = family_product.id
          AND reservation.quantity > 0
          AND public.current_user_can_access_storage(family_product.workspace_id, reservation.storage_id)
      ))
    OR (p_reservation_status = 'unreserved'
      AND (COALESCE(family_product.is_service, false) = true OR NOT EXISTS (
        SELECT 1
        FROM private.sales_order_stock_reservations AS reservation
        WHERE reservation.workspace_id = family_product.workspace_id
          AND reservation.product_id = family_product.id
          AND reservation.quantity > 0
          AND public.current_user_can_access_storage(family_product.workspace_id, reservation.storage_id)
      )))
  )
)
AND NOT EXISTS (
        SELECT 1
        FROM page_match_ids$support_filter$;
BEGIN
  SELECT pg_catalog.pg_get_functiondef(
    'public.get_products_catalog_page(text,text,uuid[],uuid[],uuid[],text[],numeric,numeric,numeric,numeric,text,integer,integer)'::regprocedure
  ) INTO v_definition;

  IF v_definition IS NULL
    OR pg_catalog.strpos(v_definition, 'SECURITY DEFINER') = 0
    OR pg_catalog.strpos(v_definition, 'private.current_user_can_access_any_product_storage') = 0
    OR pg_catalog.strpos(v_definition, 'private.sales_order_stock_source_reservations') > 0 THEN
    RAISE EXCEPTION 'The product catalog page function no longer matches the expected safe definition';
  END IF;

  v_signature_end := pg_catalog.strpos(v_definition, ')');
  IF v_signature_end = 0
    OR pg_catalog.strpos(pg_catalog.substr(v_definition, 1, v_signature_end - 1), 'p_page_size integer') = 0 THEN
    RAISE EXCEPTION 'The product catalog page signature could not be extended safely';
  END IF;

  v_definition := pg_catalog.substr(v_definition, 1, v_signature_end - 1)
    || E',\n  p_reservation_status text'
    || pg_catalog.substr(v_definition, v_signature_end);

  IF pg_catalog.strpos(v_definition, v_filter_marker) = 0 THEN
    RAISE EXCEPTION 'The product catalog page filter boundary could not be found';
  END IF;

  v_definition := pg_catalog.replace(v_definition, v_filter_marker, v_filter_replacement);

  IF pg_catalog.strpos(v_definition, v_support_filter_marker) = 0
    OR pg_catalog.strpos(v_definition, 'COALESCE(family_product.parent_product_id, family_product.id)') = 0 THEN
    RAISE EXCEPTION 'The product family support filter boundary could not be found';
  END IF;
  v_definition := pg_catalog.replace(v_definition, v_support_filter_marker, v_support_filter_replacement);

  IF pg_catalog.strpos(v_definition, 'p_reservation_status') = 0
    OR pg_catalog.strpos(v_definition, 'private.sales_order_stock_reservations AS reservation') = 0 THEN
    RAISE EXCEPTION 'The product catalog reservation filter rewrite was incomplete';
  END IF;

  EXECUTE v_definition;
END;
$catalog_reservation_filter$;

REVOKE ALL ON FUNCTION public.get_products_catalog_page(text,text,uuid[],uuid[],uuid[],text[],numeric,numeric,numeric,numeric,text,integer,integer,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_products_catalog_page(text,text,uuid[],uuid[],uuid[],text[],numeric,numeric,numeric,numeric,text,integer,integer,text) TO authenticated;
