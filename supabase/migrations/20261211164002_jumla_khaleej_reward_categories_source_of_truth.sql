-- The storefront's five reward tiers are native product categories. Maintain
-- the compact rarity key from those category assignments for existing spin
-- selectors and database validations.
CREATE OR REPLACE FUNCTION private.jumla_khaleej_reward_rarity_from_categories(
  p_workspace_id uuid,
  p_product_id uuid
)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH mapped_categories AS (
    SELECT CASE lower(trim(category.name))
      WHEN 'common 50%' THEN 'common'
      WHEN 'uncommon 30%' THEN 'uncommon'
      WHEN 'rare 15%' THEN 'rare'
      WHEN 'epic 4%' THEN 'epic'
      WHEN 'legendary 1%' THEN 'legendary'
      ELSE NULL
    END AS rarity
    FROM public.product_categories AS assignment
    JOIN public.categories AS category
      ON category.id = assignment.category_id
      AND category.workspace_id = assignment.workspace_id
    WHERE assignment.workspace_id = p_workspace_id
      AND assignment.product_id = p_product_id
      AND NOT COALESCE(assignment.is_deleted, false)
      AND NOT COALESCE(category.is_deleted, false)
  )
  SELECT CASE
    WHEN COUNT(DISTINCT rarity) = 1 THEN MIN(rarity)
    ELSE NULL
  END
  FROM mapped_categories
  WHERE rarity IS NOT NULL;
$function$;

REVOKE ALL ON FUNCTION private.jumla_khaleej_reward_rarity_from_categories(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.jumla_khaleej_reward_rarity_from_categories(uuid, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION private.refresh_jumla_khaleej_reward_rarity(
  p_workspace_id uuid,
  p_product_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_rarity text;
BEGIN
  v_rarity := private.jumla_khaleej_reward_rarity_from_categories(
    p_workspace_id,
    p_product_id
  );

  UPDATE public.products AS product
  SET storefront_reward_rarity = v_rarity
  WHERE product.workspace_id = p_workspace_id
    AND product.id = p_product_id
    AND product.storefront_reward_rarity IS DISTINCT FROM v_rarity;
END;
$function$;

REVOKE ALL ON FUNCTION private.refresh_jumla_khaleej_reward_rarity(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.refresh_jumla_khaleej_reward_rarity(uuid, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION private.derive_jumla_khaleej_reward_rarity_on_product_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  NEW.storefront_reward_rarity := private.jumla_khaleej_reward_rarity_from_categories(
    NEW.workspace_id,
    NEW.id
  );
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.derive_jumla_khaleej_reward_rarity_on_product_write()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.derive_jumla_khaleej_reward_rarity_on_product_write()
  TO service_role;

DROP TRIGGER IF EXISTS derive_jumla_khaleej_reward_rarity_on_product_write
  ON public.products;
CREATE TRIGGER derive_jumla_khaleej_reward_rarity_on_product_write
BEFORE INSERT OR UPDATE OF storefront_reward_rarity ON public.products
FOR EACH ROW
EXECUTE FUNCTION private.derive_jumla_khaleej_reward_rarity_on_product_write();

CREATE OR REPLACE FUNCTION private.sync_jumla_khaleej_reward_rarity_from_assignment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM private.refresh_jumla_khaleej_reward_rarity(OLD.workspace_id, OLD.product_id);
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE'
     AND (OLD.workspace_id IS DISTINCT FROM NEW.workspace_id
       OR OLD.product_id IS DISTINCT FROM NEW.product_id) THEN
    PERFORM private.refresh_jumla_khaleej_reward_rarity(OLD.workspace_id, OLD.product_id);
  END IF;

  PERFORM private.refresh_jumla_khaleej_reward_rarity(NEW.workspace_id, NEW.product_id);
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.sync_jumla_khaleej_reward_rarity_from_assignment()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.sync_jumla_khaleej_reward_rarity_from_assignment()
  TO service_role;

DROP TRIGGER IF EXISTS sync_jumla_khaleej_reward_rarity_from_assignment
  ON public.product_categories;
CREATE TRIGGER sync_jumla_khaleej_reward_rarity_from_assignment
AFTER INSERT OR UPDATE OR DELETE ON public.product_categories
FOR EACH ROW
EXECUTE FUNCTION private.sync_jumla_khaleej_reward_rarity_from_assignment();

CREATE OR REPLACE FUNCTION private.sync_jumla_khaleej_reward_rarity_from_category()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_assignment record;
BEGIN
  FOR v_assignment IN
    SELECT DISTINCT assignment.workspace_id, assignment.product_id
    FROM public.product_categories AS assignment
    WHERE assignment.workspace_id = NEW.workspace_id
      AND assignment.category_id = NEW.id
  LOOP
    PERFORM private.refresh_jumla_khaleej_reward_rarity(
      v_assignment.workspace_id,
      v_assignment.product_id
    );
  END LOOP;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.sync_jumla_khaleej_reward_rarity_from_category()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.sync_jumla_khaleej_reward_rarity_from_category()
  TO service_role;

DROP TRIGGER IF EXISTS sync_jumla_khaleej_reward_rarity_from_category
  ON public.categories;
CREATE TRIGGER sync_jumla_khaleej_reward_rarity_from_category
AFTER UPDATE OF name, is_deleted ON public.categories
FOR EACH ROW
EXECUTE FUNCTION private.sync_jumla_khaleej_reward_rarity_from_category();

-- Backfill products already assigned to a reward category. A product assigned
-- to more than one distinct reward tier intentionally resolves to NULL and is
-- excluded from every tier until its category assignments are corrected.
UPDATE public.products AS product
SET storefront_reward_rarity = private.jumla_khaleej_reward_rarity_from_categories(
  product.workspace_id,
  product.id
)
WHERE product.storefront_reward_rarity IS DISTINCT FROM
  private.jumla_khaleej_reward_rarity_from_categories(product.workspace_id, product.id);

COMMENT ON COLUMN public.products.storefront_reward_rarity IS
  'Server-maintained projection of the five Jumla Khaleej product category names; category assignments are the source of truth.';
