-- Add a dedicated actual fulfilled-date sort to the permission-safe Sales Orders RPC.
DO $sales_orders_fulfilled_sort$
DECLARE
  v_signature constant regprocedure :=
    'crm.get_sales_orders_list_page_filtered(uuid, text, timestamptz, timestamptz, timestamptz, timestamptz, text, text, text, text, text, boolean, integer, integer, boolean, jsonb)'::regprocedure;
  v_definition text;
  v_original text;
  v_base_sort_marker constant text := $base_marker$
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_asc' THEN COALESCE(actual_delivery_date, NULLIF(order_json ->> 'expected_delivery_date', '')::timestamptz) END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_desc' THEN COALESCE(actual_delivery_date, NULLIF(order_json ->> 'expected_delivery_date', '')::timestamptz) END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'order_number_asc' THEN order_number END ASC NULLS LAST,
$base_marker$;
  v_base_sort_replacement constant text := $base_replacement$
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_asc' THEN COALESCE(actual_delivery_date, NULLIF(order_json ->> 'expected_delivery_date', '')::timestamptz) END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_desc' THEN COALESCE(actual_delivery_date, NULLIF(order_json ->> 'expected_delivery_date', '')::timestamptz) END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'fulfilled_asc' THEN actual_delivery_date END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'fulfilled_desc' THEN actual_delivery_date END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'order_number_asc' THEN order_number END ASC NULLS LAST,
$base_replacement$;
  v_page_sort_marker constant text := $page_marker$
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_asc' THEN COALESCE(page_orders.actual_delivery_date, NULLIF(page_orders.order_json ->> 'expected_delivery_date', '')::timestamptz) END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_desc' THEN COALESCE(page_orders.actual_delivery_date, NULLIF(page_orders.order_json ->> 'expected_delivery_date', '')::timestamptz) END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'order_number_asc' THEN page_orders.order_number END ASC NULLS LAST,
$page_marker$;
  v_page_sort_replacement constant text := $page_replacement$
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_asc' THEN COALESCE(page_orders.actual_delivery_date, NULLIF(page_orders.order_json ->> 'expected_delivery_date', '')::timestamptz) END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'delivery_desc' THEN COALESCE(page_orders.actual_delivery_date, NULLIF(page_orders.order_json ->> 'expected_delivery_date', '')::timestamptz) END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'fulfilled_asc' THEN page_orders.actual_delivery_date END ASC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'fulfilled_desc' THEN page_orders.actual_delivery_date END DESC NULLS LAST,
      CASE WHEN p_advanced_filters ->> 'sort' = 'order_number_asc' THEN page_orders.order_number END ASC NULLS LAST,
$page_replacement$;
BEGIN
  SELECT pg_get_functiondef(v_signature) INTO v_definition;
  v_definition := replace(v_definition, chr(13), '');
  v_original := v_definition;

  v_definition := replace(v_definition, v_base_sort_marker, v_base_sort_replacement);
  v_definition := replace(v_definition, v_page_sort_marker, v_page_sort_replacement);

  IF v_definition = v_original
    OR position('p_advanced_filters ->> ''sort'' = ''fulfilled_asc'' THEN actual_delivery_date' IN v_definition) = 0
    OR position('p_advanced_filters ->> ''sort'' = ''fulfilled_desc'' THEN actual_delivery_date' IN v_definition) = 0
    OR position('p_advanced_filters ->> ''sort'' = ''fulfilled_asc'' THEN page_orders.actual_delivery_date' IN v_definition) = 0
    OR position('p_advanced_filters ->> ''sort'' = ''fulfilled_desc'' THEN page_orders.actual_delivery_date' IN v_definition) = 0
    OR position(v_base_sort_marker IN v_definition) > 0
    OR position(v_page_sort_marker IN v_definition) > 0
  THEN
    RAISE EXCEPTION 'Could not safely add fulfilled-date sorting to %', v_signature;
  END IF;

  EXECUTE v_definition;
END;
$sales_orders_fulfilled_sort$;
