BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET LOCAL search_path = public, extensions;
SELECT no_plan();

SELECT ok(
  NOT has_function_privilege('anon', 'public.create_workspace_sqlite_export(uuid)', 'EXECUTE'),
  'Anonymous users cannot create workspace exports'
);
SELECT ok(
  has_function_privilege('authenticated', 'public.create_workspace_sqlite_export(uuid)', 'EXECUTE'),
  'Authenticated users can request an export subject to the workspace guard'
);
SELECT ok(
  (SELECT bool_and(relrowsecurity) FROM pg_class
    WHERE oid IN ('atlas_export.jobs'::regclass, 'atlas_export.rows'::regclass, 'atlas_export.audit'::regclass)),
  'Export storage has row security enabled'
);
SELECT ok(
  NOT has_schema_privilege('anon', 'atlas_export', 'USAGE'),
  'Anonymous users cannot access private export storage'
);
SELECT is(
  atlas_export.scrub('{"api_token":"secret","nested":{"password":"secret","name":"visible"}}'::jsonb),
  '{"nested":{"name":"visible"}}'::jsonb,
  'Secret fields are removed recursively'
);
SELECT ok(
  position('123456789012345.123456' IN atlas_export.normalize_payload(
    'payment_transactions', '{"id":"p","amount":123456789012345.123456,"source_record_id":"r"}'::jsonb,
    '22222222-2222-4222-8222-222222222222', now()
  )) > 0,
  'Export preserves PostgreSQL decimal precision'
);
SELECT is(
  (atlas_export.normalize_payload('products', '{"id":"p","sku":" ABC ","is_service":true}'::jsonb,
    '22222222-2222-4222-8222-222222222222', now())::jsonb)->>'skuKey',
  'abc',
  'Product payload uses Atlas field names and SKU normalization'
);
SELECT * FROM finish();
ROLLBACK;
