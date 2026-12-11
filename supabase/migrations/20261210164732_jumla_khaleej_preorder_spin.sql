-- Persist a server-selected reward before final order submission. The reward
-- is committed to the order as a zero-price line in the same insert transaction.
CREATE TABLE IF NOT EXISTS public.storefront_spin_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id),
  site_key text NOT NULL,
  checkout_request_id uuid NOT NULL,
  shopping_mode text NOT NULL CHECK (shopping_mode IN ('retail', 'wholesale')),
  cart_fingerprint text NOT NULL,
  qualifying_subtotal numeric(15, 3) NOT NULL CHECK (qualifying_subtotal >= 0),
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  product_name text NOT NULL,
  product_image_url text NULL,
  product_rarity text NOT NULL CHECK (product_rarity IN (
    'common', 'uncommon', 'rare', 'epic', 'legendary'
  )),
  inventory_storage_id uuid NOT NULL REFERENCES public.storages(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared', 'consumed', 'expired')),
  order_id uuid NULL REFERENCES public.marketplace_orders(id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL DEFAULT (timezone('utc', now()) + interval '24 hours'),
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  consumed_at timestamptz NULL,
  UNIQUE (workspace_id, site_key, checkout_request_id),
  UNIQUE (order_id),
  CONSTRAINT storefront_spin_draft_consumption_check CHECK (
    (status = 'consumed' AND order_id IS NOT NULL AND consumed_at IS NOT NULL)
    OR (status <> 'consumed' AND order_id IS NULL AND consumed_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_storefront_spin_drafts_workspace_status
  ON public.storefront_spin_drafts (workspace_id, site_key, status, expires_at);

ALTER TABLE public.storefront_spin_drafts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.storefront_spin_drafts FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.storefront_spin_drafts TO service_role;

COMMENT ON TABLE public.storefront_spin_drafts IS
  'Persistent, server-selected pre-order reward results; drafts are not redeemable until attached to an order.';

ALTER TABLE public.marketplace_orders
  ADD COLUMN IF NOT EXISTS storefront_spin_draft_id uuid NULL;

DO $spin_draft_order_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'marketplace_orders_storefront_spin_draft_id_fkey'
      AND conrelid = 'public.marketplace_orders'::regclass
  ) THEN
    ALTER TABLE public.marketplace_orders
      ADD CONSTRAINT marketplace_orders_storefront_spin_draft_id_fkey
      FOREIGN KEY (storefront_spin_draft_id)
      REFERENCES public.storefront_spin_drafts(id) ON DELETE RESTRICT;
  END IF;
END;
$spin_draft_order_fk$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_marketplace_orders_storefront_spin_draft
  ON public.marketplace_orders (storefront_spin_draft_id)
  WHERE storefront_spin_draft_id IS NOT NULL;

ALTER TABLE public.storefront_spin_entitlements
  ADD COLUMN IF NOT EXISTS spin_draft_id uuid NULL;

DO $spin_entitlement_draft_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'storefront_spin_entitlements_spin_draft_id_fkey'
      AND conrelid = 'public.storefront_spin_entitlements'::regclass
  ) THEN
    ALTER TABLE public.storefront_spin_entitlements
      ADD CONSTRAINT storefront_spin_entitlements_spin_draft_id_fkey
      FOREIGN KEY (spin_draft_id)
      REFERENCES public.storefront_spin_drafts(id) ON DELETE RESTRICT;
  END IF;
END;
$spin_entitlement_draft_fk$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_storefront_spin_entitlements_spin_draft
  ON public.storefront_spin_entitlements (spin_draft_id)
  WHERE spin_draft_id IS NOT NULL;

ALTER TABLE public.storefront_spin_entitlements
  DROP CONSTRAINT IF EXISTS storefront_spin_reward_product_snapshot_check;

ALTER TABLE public.storefront_spin_entitlements
  ADD CONSTRAINT storefront_spin_reward_product_snapshot_check CHECK (
    (status = 'redeemed' AND product_name IS NOT NULL
      AND product_rarity IS NOT NULL AND redeemed_at IS NOT NULL)
    OR status <> 'redeemed'
  );

CREATE OR REPLACE FUNCTION private.sync_jumla_khaleej_spin_entitlement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_qualifying_subtotal numeric(15, 3);
  v_threshold numeric(15, 3);
  v_draft public.storefront_spin_drafts%ROWTYPE;
  v_product public.products%ROWTYPE;
  v_reward_line jsonb;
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

  IF v_qualifying_subtotal <= v_threshold THEN
    IF NEW.storefront_spin_draft_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'spin_order_not_qualifying';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.storefront_spin_draft_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'spin_draft_required';
  END IF;

  SELECT draft.*
  INTO v_draft
  FROM public.storefront_spin_drafts AS draft
  WHERE draft.id = NEW.storefront_spin_draft_id
    AND draft.workspace_id = NEW.workspace_id
    AND draft.site_key = NEW.website_storefront_key
    AND draft.checkout_request_id = NEW.checkout_request_id
    AND draft.shopping_mode = NEW.storefront_mode
    AND draft.qualifying_subtotal = v_qualifying_subtotal
    AND draft.status = 'prepared'
    AND draft.expires_at > timezone('utc', now())
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'spin_draft_unavailable';
  END IF;

  SELECT product.*
  INTO v_product
  FROM public.products AS product
  WHERE product.id = v_draft.product_id
    AND product.workspace_id = NEW.workspace_id
    AND product.storefront_reward_rarity = v_draft.product_rarity
    AND NOT COALESCE(product.is_deleted, false)
    AND NOT COALESCE(product.is_service, false)
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'spin_reward_unavailable';
  END IF;

  SELECT reward_line.item_value
  INTO v_reward_line
  FROM jsonb_array_elements(COALESCE(NEW.items, '[]'::jsonb)) AS reward_line(item_value)
  WHERE reward_line.item_value->>'product_id' = v_draft.product_id::text
    AND reward_line.item_value->>'storage_id' = v_draft.inventory_storage_id::text
    AND COALESCE((reward_line.item_value->>'quantity')::numeric, 0) = 1
    AND COALESCE((reward_line.item_value->>'unit_price')::numeric, -1) = 0
    AND COALESCE((reward_line.item_value->>'line_total')::numeric, -1) = 0
    AND COALESCE((reward_line.item_value->>'is_storefront_reward')::boolean, false);

  IF v_reward_line IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'spin_reward_line_missing';
  END IF;

  UPDATE public.storefront_spin_drafts
  SET status = 'consumed',
      order_id = NEW.id,
      consumed_at = timezone('utc', now()),
      updated_at = timezone('utc', now())
  WHERE id = v_draft.id;

  INSERT INTO public.storefront_spin_entitlements (
    workspace_id,
    site_key,
    order_id,
    shopping_mode,
    qualifying_subtotal,
    status,
    product_id,
    product_name,
    product_image_url,
    product_rarity,
    quantity,
    unit_price,
    line_total,
    inventory_storage_id,
    spin_draft_id,
    redeemed_at
  ) VALUES (
    NEW.workspace_id,
    NEW.website_storefront_key,
    NEW.id,
    NEW.storefront_mode,
    v_qualifying_subtotal,
    'redeemed',
    v_product.id,
    v_product.name,
    v_product.image_url,
    v_draft.product_rarity,
    1,
    0,
    0,
    v_draft.inventory_storage_id,
    v_draft.id,
    timezone('utc', now())
  );

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.sync_jumla_khaleej_spin_entitlement() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.sync_jumla_khaleej_spin_entitlement() TO service_role;
