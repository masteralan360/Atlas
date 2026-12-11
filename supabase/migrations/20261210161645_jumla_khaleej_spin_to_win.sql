-- A product can be assigned to one reward tier. NULL keeps it out of the
-- storefront reward pool.
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS storefront_reward_rarity text NULL;

DO $spin_rarity_constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'products_storefront_reward_rarity_check'
      AND conrelid = 'public.products'::regclass
  ) THEN
    ALTER TABLE public.products
      ADD CONSTRAINT products_storefront_reward_rarity_check
      CHECK (storefront_reward_rarity IS NULL OR storefront_reward_rarity IN (
        'common', 'uncommon', 'rare', 'epic', 'legendary'
      ));
  END IF;
END;
$spin_rarity_constraint$;

CREATE INDEX IF NOT EXISTS idx_products_storefront_reward_rarity
  ON public.products (workspace_id, storefront_reward_rarity, id)
  WHERE storefront_reward_rarity IS NOT NULL AND is_deleted = false AND is_service = false;

COMMENT ON COLUMN public.products.storefront_reward_rarity IS
  'Optional, single-tier rarity assignment for the Jumla Khaleej storefront spin-to-win pool.';

CREATE TABLE IF NOT EXISTS public.storefront_spin_entitlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id),
  site_key text NOT NULL,
  order_id uuid NOT NULL REFERENCES public.marketplace_orders(id) ON DELETE RESTRICT,
  shopping_mode text NOT NULL CHECK (shopping_mode IN ('retail', 'wholesale')),
  qualifying_subtotal numeric(15, 3) NOT NULL CHECK (qualifying_subtotal >= 0),
  status text NOT NULL DEFAULT 'available'
    CHECK (status IN ('available', 'redeemed', 'invalidated')),
  product_id uuid NULL,
  product_name text NULL,
  product_image_url text NULL,
  product_rarity text NULL CHECK (product_rarity IS NULL OR product_rarity IN (
    'common', 'uncommon', 'rare', 'epic', 'legendary'
  )),
  quantity numeric(15, 3) NOT NULL DEFAULT 1 CHECK (quantity = 1),
  unit_price numeric(15, 3) NOT NULL DEFAULT 0 CHECK (unit_price = 0),
  line_total numeric(15, 3) NOT NULL DEFAULT 0 CHECK (line_total = 0),
  inventory_storage_id uuid NULL,
  inventory_transaction_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  redeemed_at timestamptz NULL,
  UNIQUE (order_id),
  CONSTRAINT storefront_spin_reward_product_snapshot_check CHECK (
    (status = 'redeemed' AND product_name IS NOT NULL
      AND product_rarity IS NOT NULL AND inventory_transaction_id IS NOT NULL AND redeemed_at IS NOT NULL)
    OR status <> 'redeemed'
  )
);

CREATE INDEX IF NOT EXISTS idx_storefront_spin_entitlements_workspace_status
  ON public.storefront_spin_entitlements (workspace_id, site_key, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_storefront_spin_entitlements_order
  ON public.storefront_spin_entitlements (workspace_id, order_id, status);

ALTER TABLE public.storefront_spin_entitlements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.storefront_spin_entitlements FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.storefront_spin_entitlements TO authenticated;
GRANT ALL ON TABLE public.storefront_spin_entitlements TO service_role;

DROP POLICY IF EXISTS storefront_spin_entitlements_workspace_select
  ON public.storefront_spin_entitlements;
CREATE POLICY storefront_spin_entitlements_workspace_select
  ON public.storefront_spin_entitlements
  FOR SELECT TO authenticated
  USING (workspace_id = public.current_workspace_id());

COMMENT ON TABLE public.storefront_spin_entitlements IS
  'Durable, one-per-qualifying-order spin entitlements and zero-price reward snapshots for the bound storefront.';

CREATE OR REPLACE FUNCTION private.sync_jumla_khaleej_spin_entitlement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_qualifying_subtotal numeric(15, 3);
  v_threshold numeric(15, 3);
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status = 'cancelled' OR COALESCE(NEW.is_deleted, false) THEN
      UPDATE public.storefront_spin_entitlements AS entitlement
      SET status = 'invalidated', updated_at = timezone('utc', now())
      WHERE entitlement.workspace_id = NEW.workspace_id
        AND entitlement.order_id = NEW.id
        AND entitlement.site_key = NEW.website_storefront_key
        AND entitlement.status = 'available';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.website_storefront_key IS DISTINCT FROM 'jumla-khaleej'
     OR COALESCE(NEW.storefront_mode, '') NOT IN ('retail', 'wholesale')
     OR NEW.status = 'cancelled'
     OR COALESCE(NEW.is_deleted, false) THEN
    RETURN NEW;
  END IF;

  v_qualifying_subtotal := GREATEST(
    COALESCE(NEW.subtotal, 0) - COALESCE(NEW.discount_amount, 0),
    0
  );
  v_threshold := CASE NEW.storefront_mode
    WHEN 'retail' THEN 60000
    ELSE 40000
  END;

  -- Thresholds are strict: retail must be above 60,000 IQD and wholesale
  -- above 40,000 IQD. Delivery and zero-price spin rewards never enter subtotal.
  IF v_qualifying_subtotal > v_threshold THEN
    INSERT INTO public.storefront_spin_entitlements (
      workspace_id,
      site_key,
      order_id,
      shopping_mode,
      qualifying_subtotal
    ) VALUES (
      NEW.workspace_id,
      NEW.website_storefront_key,
      NEW.id,
      NEW.storefront_mode,
      v_qualifying_subtotal
    )
    ON CONFLICT (order_id) DO NOTHING;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.sync_jumla_khaleej_spin_entitlement() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.sync_jumla_khaleej_spin_entitlement() TO service_role;

DROP TRIGGER IF EXISTS grant_jumla_khaleej_spin_entitlement_on_order
  ON public.marketplace_orders;
CREATE TRIGGER grant_jumla_khaleej_spin_entitlement_on_order
AFTER INSERT ON public.marketplace_orders
FOR EACH ROW
EXECUTE FUNCTION private.sync_jumla_khaleej_spin_entitlement();

DROP TRIGGER IF EXISTS invalidate_jumla_khaleej_spin_entitlement_on_cancel
  ON public.marketplace_orders;
CREATE TRIGGER invalidate_jumla_khaleej_spin_entitlement_on_cancel
AFTER UPDATE OF status, is_deleted ON public.marketplace_orders
FOR EACH ROW
WHEN (NEW.status = 'cancelled' OR COALESCE(NEW.is_deleted, false))
EXECUTE FUNCTION private.sync_jumla_khaleej_spin_entitlement();

CREATE OR REPLACE FUNCTION public.redeem_jumla_khaleej_spin(
  p_entitlement_id uuid,
  p_tracking_code text,
  p_site_key text,
  p_workspace_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
  v_order public.marketplace_orders%ROWTYPE;
  v_entitlement public.storefront_spin_entitlements%ROWTYPE;
  v_storage_ids uuid[];
  v_marketplace_storage_id uuid;
  v_common_ids uuid[];
  v_uncommon_ids uuid[];
  v_rare_ids uuid[];
  v_epic_ids uuid[];
  v_legendary_ids uuid[];
  v_products_for_tier uuid[];
  v_selected_product_id uuid;
  v_selected_rarity text;
  v_roll integer;
  v_product public.products%ROWTYPE;
  v_inventory_id uuid;
  v_storage_id uuid;
  v_previous_quantity numeric;
  v_new_quantity numeric;
  v_inventory_transaction_id uuid;
BEGIN
  -- Lock the order first. Cancellation also locks the order before its trigger
  -- touches an entitlement, so both paths use the same lock order.
  SELECT order_row.*
  INTO v_order
  FROM public.marketplace_orders AS order_row
  WHERE order_row.workspace_id = p_workspace_id
    AND order_row.website_storefront_key = p_site_key
    AND order_row.tracking_code = p_tracking_code
    AND NOT COALESCE(order_row.is_deleted, false)
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'spin_order_not_found';
  END IF;

  SELECT entitlement.*
  INTO v_entitlement
  FROM public.storefront_spin_entitlements AS entitlement
  WHERE entitlement.id = p_entitlement_id
    AND entitlement.workspace_id = p_workspace_id
    AND entitlement.site_key = p_site_key
    AND entitlement.order_id = v_order.id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'spin_entitlement_not_found';
  END IF;

  IF v_entitlement.status = 'redeemed' THEN
    RETURN jsonb_build_object(
      'status', 'redeemed',
      'entitlement_id', v_entitlement.id,
      'order_id', v_entitlement.order_id,
      'reward', jsonb_build_object(
        'product_id', v_entitlement.product_id,
        'name', v_entitlement.product_name,
        'image_url', v_entitlement.product_image_url,
        'rarity', v_entitlement.product_rarity,
        'quantity', v_entitlement.quantity,
        'unit_price', v_entitlement.unit_price,
        'line_total', v_entitlement.line_total
      )
    );
  END IF;

  IF v_order.status = 'cancelled' THEN
    UPDATE public.storefront_spin_entitlements
    SET status = 'invalidated', updated_at = timezone('utc', now())
    WHERE id = v_entitlement.id AND status = 'available';
    RETURN jsonb_build_object('status', 'invalidated', 'entitlement_id', v_entitlement.id);
  END IF;

  IF v_entitlement.status <> 'available' THEN
    RETURN jsonb_build_object('status', v_entitlement.status, 'entitlement_id', v_entitlement.id);
  END IF;

  SELECT config.featured_storage_ids
  INTO v_storage_ids
  FROM public.website_storefront_configs AS config
  WHERE config.site_key = p_site_key
    AND config.workspace_id = p_workspace_id
    AND config.is_enabled;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'spin_storefront_unavailable';
  END IF;

  IF COALESCE(array_length(v_storage_ids, 1), 0) = 0 THEN
    SELECT public.ensure_marketplace_storage(p_workspace_id)
    INTO v_marketplace_storage_id;
    IF v_marketplace_storage_id IS NULL THEN
      RETURN jsonb_build_object('status', 'pool_unavailable', 'entitlement_id', v_entitlement.id);
    END IF;
    v_storage_ids := ARRAY[v_marketplace_storage_id];
  END IF;

  -- Build one product list per tier from current, sellable stock. The stock
  -- helper is called per product so its 200-product request guard is preserved.
  WITH candidates AS (
    SELECT DISTINCT product.id AS product_id, product.storefront_reward_rarity AS rarity
    FROM public.products AS product
    JOIN public.inventory AS inventory
      ON inventory.workspace_id = product.workspace_id
      AND inventory.product_id = product.id
      AND inventory.storage_id = ANY(v_storage_ids)
      AND NOT COALESCE(inventory.is_deleted, false)
    JOIN public.storages AS storage
      ON storage.id = inventory.storage_id
      AND storage.workspace_id = p_workspace_id
      AND NOT COALESCE(storage.is_deleted, false)
    CROSS JOIN LATERAL public.get_storefront_sellable_quantities(
      p_workspace_id,
      ARRAY[product.id],
      ARRAY[inventory.storage_id]
    ) AS sellable
    WHERE product.workspace_id = p_workspace_id
      AND product.storefront_reward_rarity IN ('common', 'uncommon', 'rare', 'epic', 'legendary')
      AND NOT COALESCE(product.is_deleted, false)
      AND NOT COALESCE(product.is_service, false)
      AND sellable.quantity >= 1
  )
  SELECT
    array_agg(product_id) FILTER (WHERE rarity = 'common'),
    array_agg(product_id) FILTER (WHERE rarity = 'uncommon'),
    array_agg(product_id) FILTER (WHERE rarity = 'rare'),
    array_agg(product_id) FILTER (WHERE rarity = 'epic'),
    array_agg(product_id) FILTER (WHERE rarity = 'legendary')
  INTO v_common_ids, v_uncommon_ids, v_rare_ids, v_epic_ids, v_legendary_ids
  FROM candidates;

  IF COALESCE(cardinality(v_common_ids), 0) = 0
     OR COALESCE(cardinality(v_uncommon_ids), 0) = 0
     OR COALESCE(cardinality(v_rare_ids), 0) = 0
     OR COALESCE(cardinality(v_epic_ids), 0) = 0
     OR COALESCE(cardinality(v_legendary_ids), 0) = 0 THEN
    RETURN jsonb_build_object('status', 'pool_unavailable', 'entitlement_id', v_entitlement.id);
  END IF;

  -- Draw in basis points: category probability is independent of its product count.
  v_roll := floor(random() * 10000)::integer;
  IF v_roll < 5000 THEN
    v_selected_rarity := 'common';
    v_products_for_tier := v_common_ids;
  ELSIF v_roll < 8000 THEN
    v_selected_rarity := 'uncommon';
    v_products_for_tier := v_uncommon_ids;
  ELSIF v_roll < 9500 THEN
    v_selected_rarity := 'rare';
    v_products_for_tier := v_rare_ids;
  ELSIF v_roll < 9900 THEN
    v_selected_rarity := 'epic';
    v_products_for_tier := v_epic_ids;
  ELSE
    v_selected_rarity := 'legendary';
    v_products_for_tier := v_legendary_ids;
  END IF;

  v_selected_product_id := v_products_for_tier[
    1 + floor(random() * cardinality(v_products_for_tier))::integer
  ];

  SELECT product.*
  INTO v_product
  FROM public.products AS product
  WHERE product.id = v_selected_product_id
    AND product.workspace_id = p_workspace_id
    AND product.storefront_reward_rarity = v_selected_rarity
    AND NOT COALESCE(product.is_deleted, false)
    AND NOT COALESCE(product.is_service, false)
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'pool_changed', 'entitlement_id', v_entitlement.id);
  END IF;

  SELECT inventory.id, inventory.storage_id, inventory.quantity
  INTO v_inventory_id, v_storage_id, v_previous_quantity
  FROM public.inventory AS inventory
  JOIN public.storages AS storage
    ON storage.id = inventory.storage_id
    AND storage.workspace_id = p_workspace_id
    AND NOT COALESCE(storage.is_deleted, false)
  CROSS JOIN LATERAL public.get_storefront_sellable_quantities(
    p_workspace_id,
    ARRAY[v_selected_product_id],
    ARRAY[inventory.storage_id]
  ) AS sellable
  WHERE inventory.workspace_id = p_workspace_id
    AND inventory.product_id = v_selected_product_id
    AND inventory.storage_id = ANY(v_storage_ids)
    AND NOT COALESCE(inventory.is_deleted, false)
    AND inventory.quantity >= 1
    AND sellable.quantity >= 1
  ORDER BY inventory.storage_id
  LIMIT 1
  FOR UPDATE OF inventory SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'pool_changed', 'entitlement_id', v_entitlement.id);
  END IF;

  UPDATE public.inventory
  SET quantity = quantity - 1,
      updated_at = timezone('utc', now()),
      version = version + 1
  WHERE id = v_inventory_id
    AND workspace_id = p_workspace_id
    AND quantity >= 1
  RETURNING quantity INTO v_new_quantity;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'pool_changed', 'entitlement_id', v_entitlement.id);
  END IF;

  INSERT INTO public.inventory_transactions (
    workspace_id,
    product_id,
    storage_id,
    transaction_type,
    quantity_delta,
    previous_quantity,
    new_quantity,
    reference_id,
    reference_type,
    notes
  ) VALUES (
    p_workspace_id,
    v_selected_product_id,
    v_storage_id,
    'stock_adjustment',
    -1,
    v_previous_quantity,
    v_new_quantity,
    v_entitlement.id::text,
    'storefront_spin_reward',
    'Free product awarded by Khaleej Cosmetic spin-to-win'
  )
  RETURNING id INTO v_inventory_transaction_id;

  UPDATE public.storefront_spin_entitlements
  SET status = 'redeemed',
      product_id = v_product.id,
      product_name = v_product.name,
      product_image_url = v_product.image_url,
      product_rarity = v_selected_rarity,
      quantity = 1,
      unit_price = 0,
      line_total = 0,
      inventory_storage_id = v_storage_id,
      inventory_transaction_id = v_inventory_transaction_id,
      redeemed_at = timezone('utc', now()),
      updated_at = timezone('utc', now())
  WHERE id = v_entitlement.id
  RETURNING * INTO v_entitlement;

  RETURN jsonb_build_object(
    'status', 'redeemed',
    'entitlement_id', v_entitlement.id,
    'order_id', v_entitlement.order_id,
    'reward', jsonb_build_object(
      'product_id', v_entitlement.product_id,
      'name', v_entitlement.product_name,
      'image_url', v_entitlement.product_image_url,
      'rarity', v_entitlement.product_rarity,
      'quantity', v_entitlement.quantity,
      'unit_price', v_entitlement.unit_price,
      'line_total', v_entitlement.line_total
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.redeem_jumla_khaleej_spin(uuid, text, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_jumla_khaleej_spin(uuid, text, text, uuid)
  TO service_role;
