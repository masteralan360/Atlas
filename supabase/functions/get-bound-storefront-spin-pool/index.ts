import { createAdminClient } from '../_shared/supabase.ts'
import { errorResponse, jsonResponse } from '../_shared/http.ts'
import { resolvePublicAssetUrl } from '../_shared/marketplace.ts'
import {
    isWebsiteStorefrontGatewayRequest,
    loadVisibleRewardProducts,
    loadVisibleModeProducts,
    loadWebsiteStorefrontContext
} from '../_shared/websiteStorefront.ts'

const probabilities = { common: 50, uncommon: 30, rare: 15, epic: 4, legendary: 1 } as const
const rarities = Object.keys(probabilities) as Array<keyof typeof probabilities>

function privateJsonResponse(payload: unknown) {
    return jsonResponse(payload, { headers: { 'Cache-Control': 'private, no-store, max-age=0' } })
}

Deno.serve(async (req) => {
    if (req.method !== 'GET') return errorResponse('Method not allowed', 405)
    if (!isWebsiteStorefrontGatewayRequest(req)) return errorResponse('Unauthorized', 401)

    try {
        const adminClient = createAdminClient()
        const context = await loadWebsiteStorefrontContext(adminClient, req)
        if ('error' in context) return errorResponse(context.error, context.status)

        const visible = await loadVisibleModeProducts(adminClient, context, 'retail')
        const rewardProducts = await loadVisibleRewardProducts(adminClient, context, visible)
        const products = rewardProducts
            .filter((product) => product.storefront_reward_rarity && rarities.includes(product.storefront_reward_rarity)
                && (visible.inventoryQuantityByProductId.get(product.id) ?? 0) >= 1)
            .map((product) => ({
                id: product.id,
                name: product.name,
                image_url: resolvePublicAssetUrl(product.image_url),
                rarity: product.storefront_reward_rarity!
            }))
        const present = new Set(products.map((product) => product.rarity))
        const missingRarities = rarities.filter((rarity) => !present.has(rarity))

        return privateJsonResponse({
            enabled: missingRarities.length === 0,
            missing_rarities: missingRarities,
            probabilities,
            products: missingRarities.length === 0 ? products : []
        })
    } catch (error) {
        console.error('[get-bound-storefront-spin-pool]', error instanceof Error ? error.message : error)
        return errorResponse('Reward pool is temporarily unavailable', 503)
    }
})
