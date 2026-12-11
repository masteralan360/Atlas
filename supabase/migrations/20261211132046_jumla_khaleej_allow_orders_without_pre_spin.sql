-- TEMPORARY COMPATIBILITY: the currently published storefront spins after
-- order placement. Continue granting its normal available entitlement until
-- the pre-order spin UI is deployed; orders must not be blocked in the meantime.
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

  -- Keep the published storefront usable while the new pre-order animation
  -- is not deployed. This post-order spin is durable and remains free.
  IF NEW.storefront_spin_draft_id IS NULL THEN
    INSERT INTO public.storefront_spin_entitlements (
      workspace_id,
      site_key,
      order_id,
      shopping_mode,
      qualifying_subtotal,
      status
    ) VALUES (
      NEW.workspace_id,
      NEW.website_storefront_key,
      NEW.id,
      NEW.storefront_mode,
      v_qualifying_subtotal,
      'available'
    )
    ON CONFLICT (order_id) DO NOTHING;
    RETURN NEW;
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
