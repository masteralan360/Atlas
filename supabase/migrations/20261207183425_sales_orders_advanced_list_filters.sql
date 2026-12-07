-- Keep the existing optimized order-list RPC stable for purchase orders and
-- older callers while exposing the same permission-safe projection with
-- server-side Sales Orders filters and sorting.
DO $sales_order_filter_rpc$
DECLARE
  v_signature constant regprocedure :=
    'crm.get_orders_list_page_optimized(uuid, text, timestamptz, timestamptz, timestamptz, timestamptz, text, text, text, text, text, boolean, integer, integer, boolean)'::regprocedure;
  v_definition text;
  v_original text;
  v_argument_marker constant text := 'p_include_product_commission_preview boolean';
  v_search_marker constant text := $marker$      AND (
        normalized.search_term = ''$marker$;
  v_search_filter text := $filters$
      AND (
        NULLIF(p_advanced_filters ->> 'customerId', '') IS NULL
        OR (
          enriched_orders.order_type = 'sales'
          AND (
            enriched_orders.counterparty_id::text = p_advanced_filters ->> 'customerId'
            OR enriched_orders.business_partner_id::text = p_advanced_filters ->> 'customerId'
          )
        )
      )
      AND (
        NULLIF(p_advanced_filters ->> 'productId', '') IS NULL
        OR (
          enriched_orders.order_type = 'sales'
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(enriched_orders.visible_items) AS filtered_item(value)
            WHERE LOWER(COALESCE(
              filtered_item.value ->> 'productId',
              filtered_item.value ->> 'product_id',
              ''
            )) = LOWER(p_advanced_filters ->> 'productId')
          )
        )
      )
      AND (
        NULLIF(p_advanced_filters ->> 'sourceStorageId', '') IS NULL
        OR (
          enriched_orders.order_type = 'sales'
          AND enriched_orders.fallback_storage_id::text = p_advanced_filters ->> 'sourceStorageId'
          AND public.current_user_can_access_storage(
            enriched_orders.workspace_id,
            enriched_orders.fallback_storage_id
          )
        )
      )
      AND (
        NULLIF(p_advanced_filters ->> 'approvalStatus', '') IS NULL
        OR (
          enriched_orders.order_type = 'sales'
          AND CASE p_advanced_filters ->> 'approvalStatus'
            WHEN 'none' THEN NULLIF(enriched_orders.order_json ->> 'approval_status', '') IS NULL
            ELSE enriched_orders.order_json ->> 'approval_status' = p_advanced_filters ->> 'approvalStatus'
          END
        )
      )
      AND (
        NULLIF(p_advanced_filters ->> 'returnStatus', '') IS NULL
        OR (
          enriched_orders.order_type = 'sales'
          AND CASE
            WHEN enriched_orders.status = 'returned' THEN 'full'
            ELSE COALESCE(NULLIF(enriched_orders.return_status, ''), 'none')
          END = p_advanced_filters ->> 'returnStatus'
        )
      )
      AND (
        NULLIF(p_advanced_filters ->> 'paymentMethod', '') IS NULL
        OR (
          enriched_orders.order_type = 'sales'
          AND enriched_orders.order_json ->> 'payment_method' = p_advanced_filters ->> 'paymentMethod'
        )
      )
      AND (
        COALESCE(jsonb_typeof(p_advanced_filters -> 'currencies'), 'null') <> 'array'
        OR jsonb_array_length(p_advanced_filters -> 'currencies') = 0
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(p_advanced_filters -> 'currencies') AS selected_currency(value)
          WHERE LOWER(selected_currency.value) = LOWER(enriched_orders.currency)
        )
      )
      AND (
        NULLIF(p_advanced_filters ->> 'minTotal', '') IS NULL
        OR enriched_orders.visible_total >= NULLIF(p_advanced_filters ->> 'minTotal', '')::numeric
      )
      AND (
        NULLIF(p_advanced_filters ->> 'maxTotal', '') IS NULL
        OR enriched_orders.visible_total <= NULLIF(p_advanced_filters ->> 'maxTotal', '')::numeric
      )
      AND (
        NULLIF(p_advanced_filters ->> 'minBalance', '') IS NULL
        OR enriched_orders.visible_balance_amount >= NULLIF(p_advanced_filters ->> 'minBalance', '')::numeric
      )
      AND (
        NULLIF(p_advanced_filters ->> 'maxBalance', '') IS NULL
        OR enriched_orders.visible_balance_amount <= NULLIF(p_advanced_filters ->> 'maxBalance', '')::numeric
      )
      AND (
        COALESCE(p_advanced_filters ->> 'installmentFilter', 'all') = 'all'
        OR (
          enriched_orders.order_type = 'sales'
          AND (
            (p_advanced_filters ->> 'installmentFilter' = 'installments'
              AND COALESCE(enriched_orders.order_json ->> 'is_installment_based', 'false') = 'true')
            OR (p_advanced_filters ->> 'installmentFilter' = 'nonInstallments'
              AND COALESCE(enriched_orders.order_json ->> 'is_installment_based', 'false') <> 'true')
          )
        )
      )
$filters$;
BEGIN
  SELECT pg_get_functiondef(v_signature) INTO v_definition;
  v_definition := replace(v_definition, chr(13), '');
  v_original := v_definition;

  v_definition := replace(
    v_definition,
    'FUNCTION crm.get_orders_list_page_optimized(',
    'FUNCTION crm.get_sales_orders_list_page_filtered('
  );
  v_definition := replace(
    v_definition,
    v_argument_marker,
    v_argument_marker || E',\n  p_advanced_filters jsonb'
  );
  v_definition := replace(v_definition, v_search_marker, v_search_filter || v_search_marker);
  v_definition := replace(
    v_definition,
    'ORDER BY created_at DESC NULLS LAST, id DESC',
    $sort$ORDER BY
      CASE WHEN COALESCE(p_advanced_filters ->> 'sort', 'created_desc') = 'created_asc' THEN created_at END ASC NULLS LAST,
      CASE WHEN COALESCE(p_advanced_filters ->> 'sort', 'created_desc') = 'created_desc' THEN created_at END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'total_asc' THEN visible_total END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'total_desc' THEN visible_total END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_asc' THEN COALESCE(actual_delivery_date, NULLIF(order_json ->> 'expected_delivery_date', '')::timestamptz) END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_desc' THEN COALESCE(actual_delivery_date, NULLIF(order_json ->> 'expected_delivery_date', '')::timestamptz) END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'order_number_asc' THEN order_number END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'order_number_desc' THEN order_number END DESC NULLS LAST,
      id DESC$sort$
  );
  v_definition := replace(
    v_definition,
    'ORDER BY page_orders.created_at DESC NULLS LAST, page_orders.id DESC',
    $sort$ORDER BY
      CASE WHEN COALESCE(p_advanced_filters ->> 'sort', 'created_desc') = 'created_asc' THEN page_orders.created_at END ASC NULLS LAST,
      CASE WHEN COALESCE(p_advanced_filters ->> 'sort', 'created_desc') = 'created_desc' THEN page_orders.created_at END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'total_asc' THEN page_orders.visible_total END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'total_desc' THEN page_orders.visible_total END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_asc' THEN COALESCE(page_orders.actual_delivery_date, NULLIF(page_orders.order_json ->> 'expected_delivery_date', '')::timestamptz) END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_desc' THEN COALESCE(page_orders.actual_delivery_date, NULLIF(page_orders.order_json ->> 'expected_delivery_date', '')::timestamptz) END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'order_number_asc' THEN page_orders.order_number END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'order_number_desc' THEN page_orders.order_number END DESC NULLS LAST,
      page_orders.id DESC$sort$
  );

  IF v_definition = v_original
    OR position('get_sales_orders_list_page_filtered' IN v_definition) = 0
    OR position('p_advanced_filters jsonb' IN v_definition) = 0
    OR position('p_advanced_filters ->> ''customerId''' IN v_definition) = 0
    OR position('p_advanced_filters ->> ''sort''' IN v_definition) = 0
    OR position('ORDER BY created_at DESC NULLS LAST, id DESC' IN v_definition) > 0
    OR position('ORDER BY page_orders.created_at DESC NULLS LAST, page_orders.id DESC' IN v_definition) > 0
  THEN
    RAISE EXCEPTION 'Could not safely create the filtered Sales Orders page RPC from %', v_signature;
  END IF;

  EXECUTE v_definition;
END;
$sales_order_filter_rpc$;

REVOKE ALL ON FUNCTION crm.get_sales_orders_list_page_filtered(uuid, text, timestamptz, timestamptz, timestamptz, timestamptz, text, text, text, text, text, boolean, integer, integer, boolean, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.get_sales_orders_list_page_filtered(uuid, text, timestamptz, timestamptz, timestamptz, timestamptz, text, text, text, text, text, boolean, integer, integer, boolean, jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';
