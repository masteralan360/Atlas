BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET LOCAL search_path = public, extensions;
SELECT no_plan();

SELECT ok(NOT has_function_privilege('anon', 'public.claim_storefront_mobile_push_events(integer)', 'EXECUTE'),
  'Anonymous clients cannot claim push events');
SELECT ok(NOT has_function_privilege('authenticated', 'public.finish_storefront_mobile_push_event(uuid,uuid,text,text)', 'EXECUTE'),
  'Authenticated clients cannot finish push events');
SELECT ok(has_function_privilege('service_role', 'public.claim_storefront_mobile_push_events(integer)', 'EXECUTE'),
  'The dispatcher can claim push events');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.storefront_mobile_push_events'::regclass),
  'Push events have row security enabled');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'storefront_mobile_inventory_write' AND NOT tgisinternal),
  'Inventory writes enqueue public product listings');

INSERT INTO public.storefront_mobile_push_events (site_key, event_type, entity_id, created_at)
VALUES ('test-mobile-push', 'new_product', '00000000-0000-0000-0000-000000000123', '1900-01-01');
CREATE TEMP TABLE push_claim AS SELECT * FROM public.claim_storefront_mobile_push_events(1);
SELECT is((SELECT site_key FROM push_claim), 'test-mobile-push', 'The oldest event is claimed');
SELECT is((SELECT visible FROM push_claim), false, 'Unknown storefront products cannot be broadcast');
DO $$ BEGIN PERFORM public.finish_storefront_mobile_push_event(id, lease_id, 'pending', 'temporary failure') FROM push_claim; END $$;
SELECT ok((SELECT status = 'pending' AND attempts = 1 AND next_attempt_at > now()
  FROM public.storefront_mobile_push_events WHERE site_key = 'test-mobile-push'), 'Failures are retried with backoff');
DO $$ BEGIN PERFORM public.finish_storefront_mobile_push_event(id, lease_id, 'sent') FROM push_claim; END $$;
SELECT is((SELECT status FROM public.storefront_mobile_push_events WHERE site_key = 'test-mobile-push'),
  'pending', 'An expired lease cannot complete an event');
SELECT * FROM finish();
ROLLBACK;
