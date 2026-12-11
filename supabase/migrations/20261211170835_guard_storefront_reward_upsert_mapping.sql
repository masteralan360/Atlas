-- The reward conversion is only needed when the marketplace order is first
-- materialized as a sales order. Atlas syncs order updates with PostgREST
-- upserts, which also run this BEFORE INSERT trigger for the conflict row.
-- Skip conversion when the sales order already exists so summary updates and
-- returns do not try to remap the original reward line from an incomplete
-- update payload (for example, one that deliberately omits immutable items).
CREATE OR REPLACE FUNCTION private.map_storefront_spin_reward_to_free_bonus()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_marketplace_items jsonb;
  v_source_item jsonb;
  v_sales_order_item jsonb;
  v_sales_item_index integer := 0;
  v_sales_item_count integer;
  v_requested_quantity integer;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM crm.sales_orders AS existing_order
    WHERE existing_order.id = NEW.id
      AND existing_order.workspace_id = NEW.workspace_id
  ) THEN
    RETURN NEW;
  END IF;

  IF NEW.source_channel IS DISTINCT FROM 'marketplace'
     OR NEW.marketplace_order_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT marketplace_order.items
  INTO v_marketplace_items
  FROM public.marketplace_orders AS marketplace_order
  WHERE marketplace_order.id = NEW.marketplace_order_id
    AND marketplace_order.workspace_id = NEW.workspace_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'marketplace_order_for_sales_order_missing';
  END IF;

  IF jsonb_typeof(COALESCE(v_marketplace_items, '[]'::jsonb)) IS DISTINCT FROM 'array'
     OR jsonb_typeof(COALESCE(NEW.items, '[]'::jsonb)) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'marketplace_sales_order_items_must_be_arrays';
  END IF;

  v_sales_item_count := jsonb_array_length(COALESCE(NEW.items, '[]'::jsonb));

  FOR v_source_item IN
    SELECT source_line.value
    FROM jsonb_array_elements(COALESCE(v_marketplace_items, '[]'::jsonb))
      WITH ORDINALITY AS source_line(value, ordinality)
    ORDER BY source_line.ordinality
  LOOP
    v_requested_quantity := COALESCE(
      NULLIF(v_source_item->>'quantity', '')::integer,
      0
    );

    IF v_requested_quantity <= 0 THEN
      CONTINUE;
    END IF;

    v_sales_item_index := v_sales_item_index + 1;

    IF COALESCE(v_source_item->>'is_storefront_reward', 'false') <> 'true' THEN
      CONTINUE;
    END IF;

    IF v_sales_item_index > v_sales_item_count THEN
      RAISE EXCEPTION USING
        ERRCODE = '23514',
        MESSAGE = 'storefront_reward_sales_order_line_missing';
    END IF;

    v_sales_order_item := NEW.items -> (v_sales_item_index - 1);

    IF v_sales_order_item->>'productId' IS DISTINCT FROM v_source_item->>'product_id'
       OR v_sales_order_item->>'storageId' IS DISTINCT FROM v_source_item->>'storage_id' THEN
      RAISE EXCEPTION USING
        ERRCODE = '23514',
        MESSAGE = 'storefront_reward_sales_order_line_mismatch';
    END IF;

    IF COALESCE(NULLIF(v_source_item->>'unit_price', '')::numeric, 0) <> 0
       OR COALESCE(NULLIF(v_source_item->>'line_total', '')::numeric, 0) <> 0 THEN
      RAISE EXCEPTION USING
        ERRCODE = '23514',
        MESSAGE = 'storefront_reward_must_be_zero_price';
    END IF;

    v_sales_order_item := v_sales_order_item || jsonb_build_object(
      'quantity', 0,
      'freeBonusQuantity', v_requested_quantity,
      'inventoryQuantity', 0,
      'freeBonusInventoryQuantity', v_requested_quantity,
      'lineTotal', 0,
      'originalUnitPrice', 0,
      'convertedUnitPrice', 0,
      'reservedQuantity', v_requested_quantity,
      'fulfilledQuantity', v_requested_quantity
    );

    NEW.items := jsonb_set(
      COALESCE(NEW.items, '[]'::jsonb),
      ARRAY[(v_sales_item_index - 1)::text],
      v_sales_order_item,
      false
    );
  END LOOP;

  RETURN NEW;
END;
$function$;
