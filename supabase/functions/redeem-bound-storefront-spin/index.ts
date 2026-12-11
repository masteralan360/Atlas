import { createAdminClient } from '../_shared/supabase.ts'
import { errorResponse, jsonResponse, readJson } from '../_shared/http.ts'
import { hashMarketplaceValue } from '../_shared/marketplace.ts'
import {
    isWebsiteStorefrontGatewayRequest,
    getTrustedStorefrontClientIp,
    JUMLA_KHALEEJ_SITE_KEY,
    loadWebsiteStorefrontContext
} from '../_shared/websiteStorefront.ts'

type RedemptionRequest = { entitlement_id?: unknown; tracking_code?: unknown }

function privateJsonResponse(payload: unknown, status = 200) {
    return jsonResponse(payload, { status, headers: { 'Cache-Control': 'private, no-store, max-age=0', 'Referrer-Policy': 'no-referrer' } })
}

Deno.serve(async (req) => {
    if (req.method !== 'POST') return errorResponse('Method not allowed', 405)
    if (!isWebsiteStorefrontGatewayRequest(req)) return errorResponse('Unauthorized', 401)

    const body = await readJson<RedemptionRequest>(req)
    if (!body || typeof body.entitlement_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.entitlement_id)
        || typeof body.tracking_code !== 'string' || !/^[1-9][0-9]{8}$/.test(body.tracking_code)) {
        return errorResponse('Invalid spin entitlement', 400)
    }

    try {
        const adminClient = createAdminClient()
        const context = await loadWebsiteStorefrontContext(adminClient, req)
        if ('error' in context) return errorResponse(context.error, context.status)

        const requesterIp = getTrustedStorefrontClientIp(req) ?? `unknown:${JUMLA_KHALEEJ_SITE_KEY}`
        const requesterHash = await hashMarketplaceValue(requesterIp)
        const { data: allowed, error: limitError } = await adminClient.rpc('consume_storefront_tracking_lookups', {
            p_requester_hash: requesterHash,
            p_count: 1
        })
        if (limitError) return errorResponse('Spin redemption is temporarily unavailable.', 503)
        if (!allowed) return errorResponse('Too many spin requests. Try again later.', 429)

        const { data, error } = await adminClient.rpc('redeem_jumla_khaleej_spin', {
            p_entitlement_id: body.entitlement_id,
            p_tracking_code: body.tracking_code,
            p_site_key: JUMLA_KHALEEJ_SITE_KEY,
            p_workspace_id: context.workspace.id
        })
        if (error) {
            const message = typeof error.message === 'string' ? error.message : ''
            if (message.includes('spin_order_not_found') || message.includes('spin_entitlement_not_found')) {
                return privateJsonResponse({ error: 'Spin entitlement not found.' }, 404)
            }
            console.error('[redeem-bound-storefront-spin]', message.slice(0, 300))
            return privateJsonResponse({ error: 'Spin redemption is temporarily unavailable.' }, 503)
        }

        const result = data as { status?: string; entitlement_id?: string; reward?: unknown }
        if (!result || !['redeemed', 'pool_unavailable', 'pool_changed', 'invalidated', 'available'].includes(result.status ?? '')) {
            return privateJsonResponse({ error: 'Spin redemption returned an invalid result.' }, 503)
        }
        const status = result.status === 'pool_unavailable' || result.status === 'pool_changed' ? 409 : 200
        return privateJsonResponse(result, status)
    } catch (error) {
        console.error('[redeem-bound-storefront-spin]', error instanceof Error ? error.message : error)
        return privateJsonResponse({ error: 'Spin redemption is temporarily unavailable.' }, 503)
    }
})
