-- Public storefront notifications. Existing listings are recorded without sending.
CREATE EXTENSION IF NOT EXISTS pg_net;
CREATE EXTENSION IF NOT EXISTS pg_cron;

CREATE TABLE public.storefront_mobile_push_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_key text NOT NULL,
  event_type text NOT NULL,
  entity_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'skipped')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (site_key, event_type, entity_id)
);
ALTER TABLE public.storefront_mobile_push_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.storefront_mobile_push_events FROM PUBLIC, anon, authenticated;
CREATE INDEX storefront_mobile_push_events_ready_idx
  ON public.storefront_mobile_push_events (next_attempt_at, created_at)
  WHERE status IN ('pending', 'processing');

-- Match the storage and product visibility rules of loadVisibleModeProducts.
CREATE FUNCTION public.storefront_mobile_product_visible(p_site_key text, p_product_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.website_storefront_configs c
    JOIN public.workspaces w ON w.id = c.workspace_id
    JOIN public.products p ON p.workspace_id = c.workspace_id AND p.id = p_product_id
    JOIN public.inventory i ON i.workspace_id = c.workspace_id AND i.product_id = p.id AND NOT i.is_deleted
    JOIN public.storages s ON s.id = i.storage_id AND s.workspace_id = c.workspace_id AND NOT s.is_deleted
    WHERE c.site_key = p_site_key AND c.is_enabled
      AND w.visibility IN ('public', 'link_only') AND w.deleted_at IS NULL
      AND NOT p.is_deleted AND NOT p.is_service
      AND CASE WHEN cardinality(c.featured_storage_ids) > 0 THEN s.id = ANY(c.featured_storage_ids)
        ELSE s.id = (
          SELECT selected.id FROM public.storages selected
          WHERE selected.workspace_id = c.workspace_id AND NOT selected.is_deleted
          ORDER BY selected.is_marketplace DESC, selected.is_primary DESC, selected.is_system DESC,
            selected.is_protected DESC, selected.created_at NULLS LAST, selected.id
          LIMIT 1
        ) END
  );
$function$;

INSERT INTO public.storefront_mobile_push_events (site_key, event_type, entity_id, status, completed_at)
SELECT DISTINCT c.site_key, 'new_product', i.product_id, 'skipped', now()
FROM public.website_storefront_configs c
JOIN public.inventory i ON i.workspace_id = c.workspace_id AND NOT i.is_deleted
WHERE c.site_key = 'jumla-khaleej'
  AND public.storefront_mobile_product_visible(c.site_key, i.product_id)
ON CONFLICT DO NOTHING;

-- pg_net sends after commit. The scheduled invocation also recovers failed requests.
CREATE FUNCTION public.request_storefront_mobile_push_dispatch()
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $function$
DECLARE v_url text; v_secret text; v_request bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.storefront_mobile_push_events
    WHERE (status = 'pending' AND next_attempt_at <= now())
       OR (status = 'processing' AND lease_until <= now())) THEN RETURN NULL; END IF;
  SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'project_url';
  SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name = 'notification_cron_secret';
  IF coalesce(v_url, '') = '' OR coalesce(v_secret, '') = '' THEN
    RAISE EXCEPTION 'Mobile push dispatch requires project_url and notification_cron_secret in Vault';
  END IF;
  SELECT net.http_post(
    url := rtrim(v_url, '/') || '/functions/v1/dispatch-storefront-mobile-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Cron-Secret', v_secret),
    body := '{}'::jsonb
  ) INTO v_request;
  RETURN v_request;
END;
$function$;

CREATE FUNCTION public.queue_storefront_mobile_new_product(p_workspace_id uuid, p_product_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $function$
DECLARE v_inserted integer;
BEGIN
  INSERT INTO public.storefront_mobile_push_events (site_key, event_type, entity_id)
  SELECT c.site_key, 'new_product', p_product_id FROM public.website_storefront_configs c
  WHERE c.workspace_id = p_workspace_id AND c.site_key = 'jumla-khaleej'
    AND public.storefront_mobile_product_visible(c.site_key, p_product_id)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted > 0 AND coalesce(current_setting('app.mobile_push_requested', true), '') <> '1' THEN
    BEGIN
      PERFORM public.request_storefront_mobile_push_dispatch();
      PERFORM set_config('app.mobile_push_requested', '1', true);
    EXCEPTION WHEN OTHERS THEN
      -- A missing Vault secret or dispatch outage must not block a product save.
      RAISE WARNING 'Mobile push dispatch request failed: %', SQLERRM;
    END;
  END IF;
END;
$function$;

CREATE FUNCTION public.on_storefront_mobile_product_write()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $function$
BEGIN
  IF TG_TABLE_NAME = 'inventory' THEN
    IF TG_OP = 'UPDATE' AND NOT OLD.is_deleted
      AND OLD.product_id = NEW.product_id AND OLD.storage_id = NEW.storage_id
      AND OLD.workspace_id = NEW.workspace_id THEN RETURN NEW; END IF;
    IF NOT NEW.is_deleted THEN
      PERFORM public.queue_storefront_mobile_new_product(NEW.workspace_id, NEW.product_id);
    END IF;
  ELSE
    IF NOT NEW.is_deleted AND NOT NEW.is_service AND NEW.workspace_id IS NOT NULL THEN
      PERFORM public.queue_storefront_mobile_new_product(NEW.workspace_id, NEW.id);
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER storefront_mobile_inventory_write
AFTER INSERT OR UPDATE OF is_deleted, product_id, storage_id, workspace_id ON public.inventory
FOR EACH ROW EXECUTE FUNCTION public.on_storefront_mobile_product_write();
CREATE TRIGGER storefront_mobile_product_insert
AFTER INSERT ON public.products
FOR EACH ROW EXECUTE FUNCTION public.on_storefront_mobile_product_write();

CREATE FUNCTION public.claim_storefront_mobile_push_events(p_limit integer DEFAULT 50)
RETURNS TABLE(id uuid, site_key text, event_type text, entity_id uuid, lease_id uuid, product_name text, visible boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_catalog AS $function$
  WITH ready AS (
    SELECT e.id FROM public.storefront_mobile_push_events e
    WHERE (e.status = 'pending' AND e.next_attempt_at <= now())
       OR (e.status = 'processing' AND e.lease_until <= now())
    ORDER BY e.created_at, e.id
    LIMIT least(greatest(coalesce(p_limit, 50), 1), 100)
    FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE public.storefront_mobile_push_events e
    SET status = 'processing', attempts = e.attempts + 1,
      lease_id = gen_random_uuid(), lease_until = now() + interval '5 minutes'
    FROM ready WHERE e.id = ready.id RETURNING e.*
  )
  SELECT e.id, e.site_key, e.event_type, e.entity_id, e.lease_id, p.name::text,
    CASE WHEN e.event_type = 'new_product' THEN public.storefront_mobile_product_visible(e.site_key, e.entity_id) ELSE true END
  FROM claimed e LEFT JOIN public.website_storefront_configs c ON c.site_key = e.site_key
  LEFT JOIN public.products p ON p.id = e.entity_id AND p.workspace_id = c.workspace_id;
$function$;

CREATE FUNCTION public.finish_storefront_mobile_push_event(p_id uuid, p_lease_id uuid, p_status text, p_error text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $function$
BEGIN
  IF p_status NOT IN ('sent', 'skipped', 'pending') THEN RAISE EXCEPTION 'Invalid status'; END IF;
  UPDATE public.storefront_mobile_push_events e SET status = p_status,
    last_error = left(p_error, 1000), lease_id = NULL, lease_until = NULL,
    completed_at = CASE WHEN p_status <> 'pending' THEN now() ELSE NULL END,
    next_attempt_at = CASE WHEN p_status = 'pending'
      THEN now() + make_interval(secs => least(3600, 30 * power(2, least(e.attempts - 1, 7)))::integer)
      ELSE now() END
  WHERE e.id = p_id AND e.lease_id = p_lease_id AND e.status = 'processing';
END;
$function$;

REVOKE ALL ON FUNCTION public.storefront_mobile_product_visible(text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.request_storefront_mobile_push_dispatch() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.queue_storefront_mobile_new_product(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.on_storefront_mobile_product_write() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_storefront_mobile_push_events(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_storefront_mobile_push_event(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_storefront_mobile_push_dispatch() TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_storefront_mobile_push_events(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_storefront_mobile_push_event(uuid, uuid, text, text) TO service_role;

SELECT cron.schedule('dispatch-storefront-mobile-push', '* * * * *',
  $$SELECT public.request_storefront_mobile_push_dispatch();$$);
