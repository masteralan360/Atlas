ALTER TABLE public.marketplace_orders
  ADD COLUMN IF NOT EXISTS packaging_type text NOT NULL DEFAULT 'normal',
  ADD COLUMN IF NOT EXISTS packaging_fee bigint NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'marketplace_orders_packaging_type_valid'
      AND conrelid = 'public.marketplace_orders'::regclass
  ) THEN
    ALTER TABLE public.marketplace_orders
      ADD CONSTRAINT marketplace_orders_packaging_type_valid
      CHECK (packaging_type IN ('normal', 'vip'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'marketplace_orders_packaging_fee_nonnegative'
      AND conrelid = 'public.marketplace_orders'::regclass
  ) THEN
    ALTER TABLE public.marketplace_orders
      ADD CONSTRAINT marketplace_orders_packaging_fee_nonnegative
      CHECK (packaging_fee >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'marketplace_orders_normal_packaging_free'
      AND conrelid = 'public.marketplace_orders'::regclass
  ) THEN
    ALTER TABLE public.marketplace_orders
      ADD CONSTRAINT marketplace_orders_normal_packaging_free
      CHECK (packaging_type <> 'normal' OR packaging_fee = 0);
  END IF;
END;
$$;

COMMENT ON COLUMN public.marketplace_orders.packaging_type IS
  'Packaging selected for the inquiry; normal is the compatibility default.';
COMMENT ON COLUMN public.marketplace_orders.packaging_fee IS
  'Historical packaging fee snapshot in IQD; excluded from marketplace_orders.total.';
