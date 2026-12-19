import { createAdminClient } from '../_shared/supabase.ts'
import { computeDiscountPrice, type ResolvedWorkspaceDiscountRow } from '../_shared/discounts.ts'
import { getJumlaKhaleejStorefrontDiscount } from '../_shared/jumlaKhaleejStorefrontDiscounts.ts'
import { errorResponse, jsonResponse, readJson } from '../_shared/http.ts'
import {
    getLocalizedMarketplaceOrderMessage,
    hashMarketplaceValue,
    normalizeMarketplaceLanguage,
    resolvePublicAssetUrl,
    sanitizeMarketplaceText,
    sanitizeNullableMarketplaceText
} from '../_shared/marketplace.ts'
import { getCanonicalProductImagePath } from '../_shared/productImagePath.ts'
import {
    evaluateJumlaKhaleejOrderRewards,
    isJumlaKhaleejRewardEligible,
    type JumlaKhaleejRewardMilestone
} from '../_shared/jumlaKhaleejOrderRewards.ts'
import {
    evaluateStorefrontPromoCode,
    normalizeStorefrontPromoCode,
    roundStorefrontOrderAmount,
    type StorefrontPromoCodeRow,
    type StorefrontPromoStatus
} from '../_shared/storefrontPromoCodes.ts'
import {
    getTrustedStorefrontClientIp,
    isWebsiteStorefrontGatewayRequest,
    JUMLA_KHALEEJ_SITE_KEY,
    JUMLA_KHALEEJ_WHOLESALE_MINIMUM_QUANTITY,
    allocateVisibleProductQuantity,
    loadVisibleRewardProducts,
    loadVisibleModeProducts,
    loadWebsiteStorefrontContext,
    parseWebsiteStorefrontMode,
    resolveModePrice
} from '../_shared/websiteStorefront.ts'
import {
    createJumlaKhaleejDeliveryMetadata,
    getJumlaKhaleejDeliveryCity,
} from '../_shared/jumlaKhaleejDelivery.ts'
import { getJumlaKhaleejVipPackagingFeeIqd } from '../_shared/jumlaKhaleejPackaging.ts'

type PlaceStorefrontOrderRequest = {
    is_new_visitor?: boolean
    action?: 'prepare_spin' | 'place_order' | 'resume_order'
    mode?: string
    customer?: {
        name?: string
        phone?: string
        email?: string
        address?: string
        city?: string
        notes?: string
    }
    items?: Array<{
        product_id?: string
        quantity?: number
    }>
    checkout_request_id?: string
    lang?: string
    promo_code?: string | null
    packaging_type?: string
    packaging_fee?: number
    spin_draft_id?: string | null
}

const spinProbabilities = { common: 50, uncommon: 30, rare: 15, epic: 4, legendary: 1 } as const
const spinRarities = Object.keys(spinProbabilities) as Array<keyof typeof spinProbabilities>

function randomInteger(maxExclusive: number) {
    if (!Number.isInteger(maxExclusive) || maxExclusive < 1) throw new Error('Invalid random selection range')
    const range = 0x1_0000_0000
    const limit = Math.floor(range / maxExclusive) * maxExclusive
    const value = new Uint32Array(1)
    while (true) {
        crypto.getRandomValues(value)
        if (value[0] < limit) break
    }
    return value[0] % maxExclusive
}

async function createSpinCartFingerprint(input: {
    mode: string
    items: Array<[string, number]>
    promoCode: string | null
    subtotal: number
    discountAmount: number
    packagingType: string
    packagingFee: number
}) {
    const canonical = JSON.stringify({
        mode: input.mode,
        items: input.items.slice().sort(([left], [right]) => left.localeCompare(right)),
        promoCode: input.promoCode,
        subtotal: input.subtotal,
        discountAmount: input.discountAmount,
        packagingType: input.packagingType,
        packagingFee: input.packagingFee
    })
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function selectSpinReward(products: Array<{
    id: string
    name: string
    image_url: string | null
    rarity: keyof typeof spinProbabilities
}>) {
    const productsByRarity = new Map(spinRarities.map((rarity) => [
        rarity,
        products.filter((product) => product.rarity === rarity)
    ]))
    const missingRarities = spinRarities.filter((rarity) => (productsByRarity.get(rarity)?.length ?? 0) === 0)
    if (missingRarities.length > 0) return { missingRarities, reward: null }

    const roll = randomInteger(10_000)
    const selectedRarity = roll < 5_000 ? 'common'
        : roll < 8_000 ? 'uncommon'
            : roll < 9_500 ? 'rare'
                : roll < 9_900 ? 'epic'
                    : 'legendary'
    const tierProducts = productsByRarity.get(selectedRarity) ?? []
    return {
        missingRarities: [],
        reward: tierProducts[randomInteger(tierProducts.length)]
    }
}

function countDigits(value: string) {
    return value.replace(/\D/g, '').length
}

function roundQuantity(value: number) {
    const rounded = Math.round(value * 1_000_000) / 1_000_000
    return Object.is(rounded, -0) ? 0 : rounded
}

function isUuid(value: string) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function matchesOrderItemQuantities(orderItems: unknown, requestedItems: Map<string, number>) {
    if (!Array.isArray(orderItems)) return false

    const savedQuantities = new Map<string, number>()
    for (const value of orderItems) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        const item = value as Record<string, unknown>
        if (item.is_storefront_reward === true || typeof item.product_id !== 'string') continue
        const quantity = Number(item.quantity)
        if (!Number.isFinite(quantity) || quantity <= 0) return false
        savedQuantities.set(item.product_id, roundQuantity((savedQuantities.get(item.product_id) ?? 0) + quantity))
    }

    if (savedQuantities.size !== requestedItems.size) return false
    for (const [productId, quantity] of requestedItems) {
        if (Math.abs((savedQuantities.get(productId) ?? -1) - quantity) > 0.000001) return false
    }
    return true
}

function getSavedSpinReward(orderItems: unknown) {
    if (!Array.isArray(orderItems)) return null
    const rewards = orderItems.filter((value): value is Record<string, unknown> =>
        Boolean(value && typeof value === 'object' && !Array.isArray(value))
        && (value as Record<string, unknown>).is_storefront_reward === true
        && typeof (value as Record<string, unknown>).product_id === 'string'
        && spinRarities.includes((value as Record<string, unknown>).storefront_reward_rarity as keyof typeof spinProbabilities)
        && Number((value as Record<string, unknown>).quantity) === 1
        && Number((value as Record<string, unknown>).unit_price) === 0
        && Number((value as Record<string, unknown>).line_total) === 0
    )
    if (rewards.length !== 1) return null

    const reward = rewards[0]
    return {
        product_id: String(reward.product_id),
        name: typeof reward.name === 'string' ? reward.name : '',
        image_url: typeof reward.image_url === 'string' ? reward.image_url : null,
        rarity: reward.storefront_reward_rarity as keyof typeof spinProbabilities,
        quantity: 1,
        unit_price: 0,
        line_total: 0
    }
}

function privateJsonResponse(payload: unknown, init: ResponseInit = {}) {
    const headers = new Headers(init.headers)
    headers.set('Cache-Control', 'private, no-store')
    return jsonResponse(payload, { ...init, headers })
}

async function orderHasSpinEntitlement(adminClient: ReturnType<typeof createAdminClient>, orderId: string) {
    const { data, error } = await adminClient
        .from('storefront_spin_entitlements')
        .select('id')
        .eq('order_id', orderId)
        .eq('status', 'available')
        .maybeSingle()
    if (error) {
        console.warn('[place-bound-storefront-order] Spin entitlement lookup failed', error.message)
        return false
    }
    return Boolean(data)
}

function resolveFunctionsBaseUrl() {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
    if (!supabaseUrl) return ''

    try {
        const url = new URL(supabaseUrl)
        if (!url.hostname.endsWith('.supabase.co')) return ''
        return `${url.protocol}//${url.hostname.replace('.supabase.co', '.functions.supabase.co')}`
    } catch {
        return ''
    }
}

async function triggerNotificationDispatch() {
    const cronSecret = Deno.env.get('NOTIFICATION_CRON_SECRET') ?? ''
    const functionsBaseUrl = resolveFunctionsBaseUrl()
    if (!cronSecret || !functionsBaseUrl) return

    try {
        const response = await fetch(`${functionsBaseUrl}/dispatch-notifications`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Cron-Secret': cronSecret
            },
            body: '{}'
        })

        if (!response.ok) {
            console.error('[place-bound-storefront-order] notification dispatch failed', response.status)
        }
    } catch (error) {
        console.error('[place-bound-storefront-order] notification dispatch failed', error)
    }
}

Deno.serve(async (req) => {
    if (req.method !== 'POST') {
        return errorResponse('Method not allowed', 405)
    }

    if (!isWebsiteStorefrontGatewayRequest(req)) {
        return errorResponse('Unauthorized', 401)
    }

    const body = await readJson<PlaceStorefrontOrderRequest>(req)
    if (!body) {
        return errorResponse('Invalid request body')
    }

    try {
        const isNewVisitor = body.is_new_visitor === true
        const action = body.action ?? 'place_order'
        if (action !== 'prepare_spin' && action !== 'place_order' && action !== 'resume_order') {
            return errorResponse('A valid checkout action is required')
        }
        const mode = parseWebsiteStorefrontMode(body.mode)
        if (!mode) {
            return errorResponse('A valid storefront mode is required')
        }

        const language = normalizeMarketplaceLanguage(body.lang)
        const packagingType = body.packaging_type === undefined ? 'normal' : body.packaging_type
        if (packagingType !== 'normal' && packagingType !== 'vip') {
            return errorResponse('A valid packaging type is required')
        }
        const customerName = sanitizeMarketplaceText(body.customer?.name, 120)
        const customerPhone = sanitizeMarketplaceText(body.customer?.phone, 40)
        const customerEmail = sanitizeNullableMarketplaceText(body.customer?.email, 120)
        const customerAddress = sanitizeNullableMarketplaceText(body.customer?.address, 200)
        const customerCityKey = sanitizeMarketplaceText(body.customer?.city, 80)
        const customerNotes = sanitizeNullableMarketplaceText(body.customer?.notes, 500)
        const checkoutRequestId = sanitizeMarketplaceText(body.checkout_request_id, 64).toLowerCase()

        if (!customerName) return errorResponse('Customer name is required')
        if (!customerPhone || countDigits(customerPhone) < 7) return errorResponse('Customer phone is required')
        const deliveryCity = getJumlaKhaleejDeliveryCity(customerCityKey)
        if (!deliveryCity) return errorResponse('A valid delivery city is required')
        if (!isUuid(checkoutRequestId)) return errorResponse('A valid checkout request id is required')

        const normalizedItems = new Map<string, number>()
        for (const item of body.items ?? []) {
            const productId = sanitizeMarketplaceText(item.product_id, 80)
            const quantity = Number(item.quantity)
            if (!productId || !Number.isFinite(quantity) || quantity <= 0) {
                return errorResponse('Order items are invalid')
            }
            normalizedItems.set(productId, roundQuantity((normalizedItems.get(productId) ?? 0) + quantity))
        }

        if (normalizedItems.size === 0) return errorResponse('At least one order item is required')

        const adminClient = createAdminClient()
        const context = await loadWebsiteStorefrontContext(adminClient, req)
        if ('error' in context) return errorResponse(context.error, context.status)

        const { data: existingOrder, error: existingOrderError } = await adminClient
            .from('marketplace_orders')
            .select('id, order_number, tracking_code, packaging_type, packaging_fee, storefront_mode, customer_phone, items, status, is_deleted')
            .eq('workspace_id', context.workspace.id)
            .eq('checkout_request_id', checkoutRequestId)
            .maybeSingle()

        if (existingOrderError) return errorResponse(existingOrderError.message, 500)
        if (existingOrder) {
            if (action === 'prepare_spin') return errorResponse('This checkout already has a placed order.', 409, {
                code: 'CHECKOUT_ALREADY_PLACED'
            })
            const existingOrderId = (existingOrder as { id: string }).id
            if (action === 'resume_order') {
                const saved = existingOrder as Record<string, unknown>
                if (saved.status === 'cancelled' || saved.is_deleted === true) {
                    return errorResponse('The original order is cancelled and cannot be resumed.', 409, {
                        code: 'CHECKOUT_ORDER_NOT_RESUMABLE'
                    })
                }

                const samePhone = String(saved.customer_phone ?? '').replace(/\D/g, '') === customerPhone.replace(/\D/g, '')
                if (saved.storefront_mode !== mode || !samePhone || !matchesOrderItemQuantities(saved.items, normalizedItems)) {
                    return errorResponse('The saved order does not match this checkout.', 409, {
                        code: 'CHECKOUT_ORDER_MISMATCH'
                    })
                }

                const expectedPackagingFee = packagingType === 'vip' ? getJumlaKhaleejVipPackagingFeeIqd() : 0
                if (saved.packaging_type !== packagingType || Number(saved.packaging_fee ?? 0) !== expectedPackagingFee) {
                    return errorResponse('The saved order packaging details do not match this checkout.', 409, {
                        code: 'CHECKOUT_ORDER_MISMATCH'
                    })
                }

                const spinReward = getSavedSpinReward(saved.items)
                if (!spinReward) {
                    return errorResponse('The original order does not contain its saved spin reward.', 409, {
                        code: 'CHECKOUT_REWARD_NOT_FOUND'
                    })
                }

                return privateJsonResponse({
                    id: existingOrderId,
                    order_number: String(saved.order_number ?? ''),
                    tracking_code: String(saved.tracking_code ?? ''),
                    packaging_type: String(saved.packaging_type ?? 'normal'),
                    packaging_fee: Number(saved.packaging_fee ?? 0),
                    spin_unlocked: false,
                    spin_reward: spinReward,
                    message: getLocalizedMarketplaceOrderMessage(language)
                })
            }
            return privateJsonResponse({
                id: existingOrderId,
                order_number: (existingOrder as { order_number: string }).order_number,
                tracking_code: (existingOrder as { tracking_code: string }).tracking_code,
                packaging_type: (existingOrder as { packaging_type?: string }).packaging_type ?? 'normal',
                packaging_fee: Number((existingOrder as { packaging_fee?: number | string | null }).packaging_fee ?? 0),
                spin_unlocked: await orderHasSpinEntitlement(adminClient, existingOrderId),
                message: getLocalizedMarketplaceOrderMessage(language)
            })
        }

        if (action === 'resume_order') {
            return errorResponse('No placed order exists for this checkout.', 409, {
                code: 'CHECKOUT_ORDER_NOT_FOUND'
            })
        }

        const packagingFee = packagingType === 'vip' ? getJumlaKhaleejVipPackagingFeeIqd() : 0
        if (body.packaging_fee !== undefined && body.packaging_fee !== packagingFee) {
            return errorResponse('The VIP packaging fee changed. Please select packaging again.', 409, {
                code: 'VIP_PACKAGING_FEE_CHANGED',
                packaging_fee_changed: true,
                vip_packaging_fee: getJumlaKhaleejVipPackagingFeeIqd()
            })
        }
        if (packagingType === 'vip' && body.packaging_fee === undefined) {
            return errorResponse('The packaging fee must be confirmed before submitting a VIP packaging order', 409, {
                code: 'VIP_PACKAGING_FEE_CHANGED',
                packaging_fee_changed: true,
                vip_packaging_fee: packagingFee
            })
        }

        const requesterIp = getTrustedStorefrontClientIp(req) ?? `unknown:${context.config.site_key}`
        const requestIpHash = await hashMarketplaceValue(requesterIp)
        const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
        const { count: recentOrderCount, error: rateLimitError } = await adminClient
            .from('marketplace_orders')
            .select('id', { count: 'exact', head: true })
            .eq('request_ip_hash', requestIpHash)
            .gte('created_at', oneHourAgo)

        if (rateLimitError) return errorResponse(rateLimitError.message, 500)
        if ((recentOrderCount ?? 0) >= 5) {
            return errorResponse('Too many orders from this IP address. Please try again later.', 429)
        }

        const visibleProducts = await loadVisibleModeProducts(adminClient, context, mode)
        if (!visibleProducts.marketplaceStorageId) {
            return errorResponse('Marketplace storage is not configured for this store', 409)
        }
        const needsRewardPool = action === 'prepare_spin' || Boolean(body.spin_draft_id)
        const visibleRewardProducts = needsRewardPool
            ? await loadVisibleRewardProducts(adminClient, context, visibleProducts)
            : []

        const productIds = Array.from(normalizedItems.keys())
        const inventoryProductIds = new Set(visibleProducts.inventoryRows.map((row) => row.product_id))
        const productsById = new Map(visibleProducts.productRows.map((product) => [product.id, product] as const))
        const unavailableProductIds = productIds.filter((productId) =>
            !inventoryProductIds.has(productId) || !productsById.has(productId)
        )
        if (unavailableProductIds.length > 0) {
            return errorResponse('Some products could not be found for this store', 400, {
                code: 'STOREFRONT_PRODUCTS_UNAVAILABLE',
                unavailable_product_ids: unavailableProductIds
            })
        }

        // A wholesale MOQ belongs to the parent product, not to each child
        // variant. This lets a customer meet the minimum with a mixed set of
        // variants, for example 1 + 1 + 1 from the same parent product.
        // Resolve the group from the server-side product record so requests
        // cannot forge their own parent grouping.
        if (mode === 'wholesale') {
            const quantitiesByParentProductId = new Map<string, number>()
            for (const productId of productIds) {
                const product = productsById.get(productId)!
                const parentProductId = product.parent_product_id ?? product.id
                const nextQuantity = roundQuantity(
                    (quantitiesByParentProductId.get(parentProductId) ?? 0)
                    + (normalizedItems.get(productId) ?? 0)
                )
                quantitiesByParentProductId.set(parentProductId, nextQuantity)
            }

            const belowMinimum = Array.from(quantitiesByParentProductId.values())
                .some((quantity) => quantity < JUMLA_KHALEEJ_WHOLESALE_MINIMUM_QUANTITY)
            if (belowMinimum) {
                return errorResponse(`Select at least ${JUMLA_KHALEEJ_WHOLESALE_MINIMUM_QUANTITY} items from each product's variants before continuing`, 409)
            }
        }

        const discountResults = await Promise.all(visibleProducts.marketplaceStorageIds.map((storageId) =>
            adminClient.rpc('get_active_discounts_for_storefront_storage', {
                p_workspace_id: context.workspace.id,
                p_storage_id: storageId,
                p_price_book_id: mode === 'wholesale' ? context.config.wholesale_price_book_id : null
            })
        ))
        for (const result of discountResults) {
            if (result.error) return errorResponse(result.error.message, 500)
        }

        const discountByProductId = new Map<string, ResolvedWorkspaceDiscountRow>()
        // Follow the same source priority as fulfillment: maxzan 1 before
        // maxzan 2.  A product therefore has one stable storefront price even
        // if its ordered quantity is fulfilled by both source storages.
        for (const result of discountResults) {
            for (const discount of (result.data ?? []) as ResolvedWorkspaceDiscountRow[]) {
                if (discount.is_stock_ok && !discountByProductId.has(discount.product_id)) {
                    discountByProductId.set(discount.product_id, {
                        ...discount,
                        discount_value: Number(discount.discount_value ?? 0)
                    })
                }
            }
        }

        const currencies = new Set(productIds.map((productId) => {
            const product = productsById.get(productId)!
            return (resolveModePrice(product, mode, visibleProducts.priceBookItemsByProductId).currency
                ?? context.workspace.default_currency
                ?? 'iqd').toLowerCase()
        }))
        if (currencies.size > 1) {
            return errorResponse('Marketplace orders currently require all products in the cart to use the same currency.')
        }

        let subtotal = 0
        const orderItems: Array<Record<string, unknown>> = []
        const allocatedQuantityByProductStorage = new Map<string, number>()
        for (const productId of productIds) {
            const product = productsById.get(productId)!
            const quantity = normalizedItems.get(productId) ?? 0
            const allocation = allocateVisibleProductQuantity(visibleProducts, productId, quantity)
            if (allocation.unallocatedQuantity > 0.000001) {
                return errorResponse(`Insufficient available quantity for ${product.name}`, 409)
            }

            const resolvedPrice = resolveModePrice(product, mode, visibleProducts.priceBookItemsByProductId)
            const discount = getJumlaKhaleejStorefrontDiscount(product, discountByProductId)
            const unitPrice = discount
                ? computeDiscountPrice(resolvedPrice.price, discount.discount_type, discount.discount_value)
                : resolvedPrice.price

            // Store one immutable order-item snapshot per physical allocation.
            // The existing marketplace transition then locks and deducts each
            // exact inventory row and creates sales-order rows with the same
            // storage IDs, without changing generic Marketplace behavior.
            for (const source of allocation.allocations) {
                const allocatedQuantity = roundQuantity(source.quantity)
                if (allocatedQuantity <= 0) continue

                const allocationKey = `${product.id}:${source.storageId}`
                allocatedQuantityByProductStorage.set(
                    allocationKey,
                    (allocatedQuantityByProductStorage.get(allocationKey) ?? 0) + allocatedQuantity
                )

                const lineTotal = unitPrice * allocatedQuantity
                subtotal += lineTotal
                orderItems.push({
                    product_id: product.id,
                    name: product.name,
                    sku: product.sku,
                    unit_price: unitPrice,
                    original_unit_price: resolvedPrice.price,
                    currency: (resolvedPrice.currency ?? context.workspace.default_currency ?? 'iqd').toLowerCase(),
                    quantity: allocatedQuantity,
                    line_total: lineTotal,
                    cost_price: resolvedPrice.costPrice,
                    image_url: getCanonicalProductImagePath(product.image_url),
                    unit: product.unit,
                    storage_id: source.storageId,
                    allocation_group_id: product.id,
                    allocation_group_quantity: quantity,
                    discount_type: discount?.discount_type ?? null,
                    discount_value: discount?.discount_value ?? null,
                    discount_ends_at: discount?.ends_at ?? null,
                    discount_source: discount?.source ?? null,
                    storefront_mode: mode,
                    price_book_id: mode === 'wholesale' ? context.config.wholesale_price_book_id : null
                })
            }
        }

        subtotal = roundStorefrontOrderAmount(subtotal)
        const { data: rewardRuleSet, error: rewardRuleSetError } = await adminClient
            .from('storefront_order_reward_sets')
            .select('id')
            .eq('workspace_id', context.workspace.id)
            .eq('site_key', JUMLA_KHALEEJ_SITE_KEY)
            .eq('shopping_mode', mode)
            .eq('is_enabled', true)
            .maybeSingle()

        if (rewardRuleSetError) return errorResponse(rewardRuleSetError.message, 500)

        let deliveryFee = deliveryCity.fee
        if (rewardRuleSet) {
            const { data: rewardRows, error: rewardRowsError } = await adminClient
                .from('storefront_order_reward_milestones')
                .select('id, threshold, node_type, node_types, is_regular_enabled, is_new_visitor_enabled')
                .eq('rule_set_id', rewardRuleSet.id)
                .order('threshold', { ascending: true })

            if (rewardRowsError) return errorResponse(rewardRowsError.message, 500)
            const milestones: JumlaKhaleejRewardMilestone[] = (rewardRows ?? []).filter((row) => isJumlaKhaleejRewardEligible(row, isNewVisitor)).map((row) => ({
                id: String(row.id),
                threshold: String(row.threshold),
                node_type: row.node_type as JumlaKhaleejRewardMilestone['node_type'],
                node_types: (Array.isArray(row.node_types) ? row.node_types : [row.node_type]) as JumlaKhaleejRewardMilestone['node_types']
            }))
            // Use the product subtotal after product discounts, before promo
            // discounts and delivery, so the threshold cannot be circular.
            const rewards = evaluateJumlaKhaleejOrderRewards(milestones, subtotal)
            if (rewards.deliveryFeeWaived) deliveryFee = 0
        }

        let promoCode: string | null = null
        let discountAmount = 0
        if (body.promo_code !== undefined && body.promo_code !== null) {
            if (typeof body.promo_code !== 'string') return errorResponse('Promo code is invalid', 422, { promo_status: 'invalid' })
            promoCode = normalizeStorefrontPromoCode(body.promo_code)
            if (!promoCode || promoCode.length > 80) {
                return errorResponse('Promo code is invalid', 422, { promo_status: 'invalid' })
            }

            const { data: promoData, error: promoError } = await adminClient
                .from('storefront_promo_codes')
                .select('code, discount_type, discount_value, is_active, expires_at, max_uses, used_count')
                .eq('workspace_id', context.workspace.id)
                .eq('code', promoCode)
                .maybeSingle()
            if (promoError) return errorResponse(promoError.message, 500)
            if (!promoData) return errorResponse('Promo code is invalid', 422, { promo_status: 'invalid' })

            const evaluation = evaluateStorefrontPromoCode(promoData as StorefrontPromoCodeRow, subtotal)
            if (evaluation.status !== 'valid') {
                const messages: Record<Exclude<StorefrontPromoStatus, 'valid'>, string> = {
                    invalid: 'Promo code is invalid',
                    inactive: 'Promo code is inactive',
                    expired: 'Promo code has expired',
                    exhausted: 'Promo code has reached its order limit',
                    ineligible: 'Promo code cannot be applied to this order'
                }
                return errorResponse(messages[evaluation.status], 422, { promo_status: evaluation.status })
            }
            discountAmount = evaluation.discount_amount
        }
        const orderTotal = Math.max(0, roundStorefrontOrderAmount(subtotal - discountAmount))

        const spinThreshold = mode === 'retail' ? 35_000 : 80_000
        const qualifyingSubtotal = Math.max(0, roundStorefrontOrderAmount(subtotal - discountAmount))
        const qualifiesForSpin = qualifyingSubtotal > spinThreshold
        const cartFingerprint = await createSpinCartFingerprint({
            mode,
            items: Array.from(normalizedItems.entries()),
            promoCode,
            subtotal,
            discountAmount,
            packagingType,
            packagingFee
        })

        const rewardProductsById = new Map(visibleRewardProducts.map((product) => [product.id, product] as const))
        const rewardPool = visibleRewardProducts
            .filter((product) => product.storefront_reward_rarity && spinRarities.includes(product.storefront_reward_rarity)
                && (visibleProducts.inventoryQuantityByProductId.get(product.id) ?? 0) >= 1)
            .map((product) => ({
                id: product.id,
                name: product.name,
                image_url: resolvePublicAssetUrl(product.image_url),
                rarity: product.storefront_reward_rarity as keyof typeof spinProbabilities
            }))

        if (action === 'prepare_spin') {
            if (!qualifiesForSpin) return errorResponse('This order does not qualify for a free spin.', 409)
            const { data: previousDraft, error: previousDraftError } = await adminClient
                .from('storefront_spin_drafts')
                .select('id, cart_fingerprint, product_id, product_name, product_image_url, product_rarity, inventory_storage_id, status, expires_at')
                .eq('workspace_id', context.workspace.id)
                .eq('site_key', JUMLA_KHALEEJ_SITE_KEY)
                .eq('checkout_request_id', checkoutRequestId)
                .maybeSingle()
            if (previousDraftError) return errorResponse(previousDraftError.message, 500)

            let preparedDraft = previousDraft as Record<string, unknown> | null
            if (preparedDraft) {
                if (preparedDraft.cart_fingerprint !== cartFingerprint) {
                    return errorResponse('The cart changed after its reward was selected. Restore the original checkout to keep this result.', 409, {
                        code: 'SPIN_CHECKOUT_CHANGED'
                    })
                }
                if (preparedDraft.status !== 'prepared') {
                    return errorResponse('This spin result has already been attached to an order.', 409, {
                        code: 'SPIN_DRAFT_CONSUMED'
                    })
                }
                const storedReward = rewardPool.find((product) => product.id === preparedDraft?.product_id
                    && product.rarity === preparedDraft?.product_rarity)
                const storedStorageAvailable = visibleProducts.inventoryAllocationsByProductId
                    .get(String(preparedDraft.product_id))
                    ?.some((source) => source.storageId === preparedDraft?.inventory_storage_id && Number(source.quantity ?? 0) >= 1)
                if (!storedReward || !storedStorageAvailable) {
                    return errorResponse('Your selected reward is temporarily unavailable. Its result has been kept; please try again later.', 409, {
                        code: 'SPIN_REWARD_UNAVAILABLE'
                    })
                }
                const { data: extendedDraft, error: extendError } = await adminClient
                    .from('storefront_spin_drafts')
                    .update({ expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), updated_at: new Date().toISOString() })
                    .eq('id', String(preparedDraft.id))
                    .eq('status', 'prepared')
                    .select('id, cart_fingerprint, product_id, product_name, product_image_url, product_rarity, inventory_storage_id, status')
                    .single()
                if (extendError || !extendedDraft) return errorResponse(extendError?.message ?? 'Unable to restore the saved spin result.', 503)
                preparedDraft = extendedDraft as unknown as Record<string, unknown>
            } else {
                const selection = selectSpinReward(rewardPool)
                if (selection.missingRarities.length > 0 || !selection.reward) {
                    return errorResponse('Rewards are temporarily unavailable while every rarity tier is restocked.', 409, {
                        code: 'SPIN_POOL_UNAVAILABLE',
                        missing_rarities: selection.missingRarities,
                        probabilities: spinProbabilities
                    })
                }
                const currentReward = selection.reward
                const currentProduct = rewardProductsById.get(currentReward.id)
                const currentStorage = visibleProducts.inventoryAllocationsByProductId.get(currentReward.id)
                    ?.find((source) => Number(source.quantity ?? 0) >= 1)?.storageId
                if (!currentProduct || !currentStorage) {
                    return errorResponse('The selected reward is no longer available. Please try again.', 409, {
                        code: 'SPIN_REWARD_UNAVAILABLE'
                    })
                }

                const { data: insertedDraft, error: insertDraftError } = await adminClient
                    .from('storefront_spin_drafts')
                    .insert({
                        workspace_id: context.workspace.id,
                        site_key: JUMLA_KHALEEJ_SITE_KEY,
                        checkout_request_id: checkoutRequestId,
                        shopping_mode: mode,
                        cart_fingerprint: cartFingerprint,
                        qualifying_subtotal: qualifyingSubtotal,
                        product_id: currentReward.id,
                        product_name: currentReward.name,
                        product_image_url: currentReward.image_url,
                        product_rarity: currentReward.rarity,
                        inventory_storage_id: currentStorage,
                        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
                    })
                    .select('id, cart_fingerprint, product_id, product_name, product_image_url, product_rarity, inventory_storage_id, status')
                    .single()

                if (insertDraftError || !insertedDraft) {
                    if (insertDraftError?.code === '23505') {
                        const { data: concurrentDraft } = await adminClient
                            .from('storefront_spin_drafts')
                            .select('id, cart_fingerprint, product_id, product_name, product_image_url, product_rarity, inventory_storage_id, status')
                            .eq('workspace_id', context.workspace.id)
                            .eq('site_key', JUMLA_KHALEEJ_SITE_KEY)
                            .eq('checkout_request_id', checkoutRequestId)
                            .maybeSingle()
                        if (concurrentDraft?.cart_fingerprint === cartFingerprint && concurrentDraft.status === 'prepared') {
                            preparedDraft = concurrentDraft as unknown as Record<string, unknown>
                        } else {
                            return errorResponse('The spin result could not be saved. Please retry this checkout.', 503)
                        }
                    } else {
                        return errorResponse(insertDraftError?.message ?? 'The spin result could not be saved.', 503)
                    }
                } else {
                    preparedDraft = insertedDraft as unknown as Record<string, unknown>
                }
            }

            const savedReward = rewardPool.find((product) => product.id === preparedDraft?.product_id
                && product.rarity === preparedDraft?.product_rarity)
            if (!preparedDraft || !savedReward) {
                return errorResponse('Your saved reward is temporarily unavailable. Its result has been kept; please try again later.', 409, {
                    code: 'SPIN_REWARD_UNAVAILABLE'
                })
            }

            return privateJsonResponse({
                status: 'prepared',
                spin_draft_id: preparedDraft.id,
                qualifying_subtotal: qualifyingSubtotal,
                probabilities: spinProbabilities,
                products: rewardPool,
                reward: {
                    product_id: savedReward.id,
                    name: String(preparedDraft.product_name),
                    image_url: preparedDraft.product_image_url,
                    rarity: preparedDraft.product_rarity,
                    quantity: 1,
                    unit_price: 0,
                    line_total: 0
                }
            })
        }

        const spinDraftId = typeof body.spin_draft_id === 'string' ? body.spin_draft_id.toLowerCase() : null
        if (qualifiesForSpin && !spinDraftId) {
            return errorResponse('A free spin result is required before placing this order.', 409, {
                code: 'SPIN_REQUIRED'
            })
        }
        if (!qualifiesForSpin && spinDraftId) {
            return errorResponse('This order does not qualify for the attached spin result.', 409, {
                code: 'SPIN_ORDER_NOT_QUALIFYING'
            })
        }
        if (spinDraftId && !isUuid(spinDraftId)) return errorResponse('A valid spin result is required.', 400)

        let spinDraft: Record<string, unknown> | null = null
        if (spinDraftId) {
            const { data: draft, error: draftError } = await adminClient
                .from('storefront_spin_drafts')
                .select('id, cart_fingerprint, qualifying_subtotal, product_id, product_name, product_image_url, product_rarity, inventory_storage_id, status, expires_at')
                .eq('id', spinDraftId)
                .eq('workspace_id', context.workspace.id)
                .eq('site_key', JUMLA_KHALEEJ_SITE_KEY)
                .eq('checkout_request_id', checkoutRequestId)
                .eq('shopping_mode', mode)
                .maybeSingle()
            if (draftError) return errorResponse(draftError.message, 500)
            if (!draft || draft.status !== 'prepared' || new Date(String(draft.expires_at)).getTime() <= Date.now()) {
                return errorResponse('The saved spin result is no longer available. Reopen the spin to recover its result.', 409, {
                    code: 'SPIN_DRAFT_UNAVAILABLE'
                })
            }
            if (draft.cart_fingerprint !== cartFingerprint || Number(draft.qualifying_subtotal) !== qualifyingSubtotal) {
                return errorResponse('The cart no longer matches its saved spin result.', 409, {
                    code: 'SPIN_CHECKOUT_CHANGED'
                })
            }
            spinDraft = draft as unknown as Record<string, unknown>
        }

        if (spinDraft) {
            const rewardProductId = String(spinDraft.product_id)
            const rewardProduct = rewardProductsById.get(rewardProductId)
            const matchingPoolProduct = rewardPool.find((product) => product.id === rewardProductId
                && product.rarity === spinDraft?.product_rarity)
            const storageId = String(spinDraft.inventory_storage_id)
            const availableSource = visibleProducts.inventoryAllocationsByProductId.get(rewardProductId)
                ?.find((source) => source.storageId === storageId)
            const alreadyAllocated = allocatedQuantityByProductStorage.get(`${rewardProductId}:${storageId}`) ?? 0
            if (!rewardProduct || !matchingPoolProduct || !availableSource
                || Number(availableSource.quantity ?? 0) - alreadyAllocated < 1) {
                return errorResponse('Your selected reward is temporarily out of stock. Its result has been kept, but this order cannot be placed until it is available again.', 409, {
                    code: 'SPIN_REWARD_UNAVAILABLE'
                })
            }

            const currency = orderItems[0]?.currency ?? (context.workspace.default_currency ?? 'iqd').toLowerCase()
            orderItems.push({
                product_id: rewardProduct.id,
                name: rewardProduct.name,
                sku: rewardProduct.sku,
                unit_price: 0,
                original_unit_price: 0,
                currency,
                quantity: 1,
                line_total: 0,
                cost_price: rewardProduct.cost_price,
                image_url: getCanonicalProductImagePath(rewardProduct.image_url),
                unit: rewardProduct.unit,
                storage_id: storageId,
                allocation_group_id: `spin-reward-${spinDraft.id}`,
                allocation_group_quantity: 1,
                discount_type: null,
                discount_value: null,
                discount_ends_at: null,
                discount_source: null,
                storefront_mode: mode,
                price_book_id: mode === 'wholesale' ? context.config.wholesale_price_book_id : null,
                is_storefront_reward: true,
                storefront_reward_rarity: spinDraft.product_rarity
            })
        }

        const currency = orderItems[0]?.currency ?? (context.workspace.default_currency ?? 'iqd').toLowerCase()
        // Delivery is immutable display metadata, never an item. Deliberately
        // append it only after subtotal has been calculated from product lines.
        // marketplace_orders.total and every downstream financial flow retain
        // the product-only subtotal value.
        orderItems.push(createJumlaKhaleejDeliveryMetadata(deliveryCity, deliveryFee))
        const { data: insertedOrder, error: insertError } = await adminClient
            .from('marketplace_orders')
            .insert({
                workspace_id: context.workspace.id,
                customer_name: customerName,
                customer_phone: customerPhone,
                customer_email: customerEmail,
                customer_address: customerAddress,
                customer_city: deliveryCity.names[language],
                customer_notes: customerNotes,
                items: orderItems,
                subtotal,
                promo_code: promoCode,
                discount_amount: discountAmount,
                total: orderTotal,
                currency,
                request_ip_hash: requestIpHash,
                website_storefront_key: JUMLA_KHALEEJ_SITE_KEY,
                storefront_mode: mode,
                price_book_id: mode === 'wholesale' ? context.config.wholesale_price_book_id : null,
                source_domain: context.config.primary_domain,
                checkout_request_id: checkoutRequestId,
                storefront_spin_draft_id: spinDraft?.id ?? null,
                packaging_type: packagingType,
                packaging_fee: packagingFee
            })
            .select('id, order_number, tracking_code, packaging_type, packaging_fee')
            .single()

        if (insertError || !insertedOrder) {
            if (insertError?.code === 'P0001' && insertError.message.includes('promo_code_limit_reached')) {
                return errorResponse('Promo code has reached its order limit', 422, { promo_status: 'exhausted' })
            }
            if (insertError?.code === 'P0001' && insertError.message.includes('spin_')) {
                return errorResponse('The spin result could not be attached to this order. Reopen the spin and try again.', 409, {
                    code: 'SPIN_DRAFT_UNAVAILABLE'
                })
            }
            if (insertError?.code === '23505') {
                const { data: duplicateOrder } = await adminClient
                    .from('marketplace_orders')
                    .select('id, order_number, tracking_code, packaging_type, packaging_fee')
                    .eq('workspace_id', context.workspace.id)
                    .eq('checkout_request_id', checkoutRequestId)
                    .maybeSingle()
                if (duplicateOrder) {
                    const duplicateOrderId = (duplicateOrder as { id: string }).id
                    return privateJsonResponse({
                        id: duplicateOrderId,
                        order_number: (duplicateOrder as { order_number: string }).order_number,
                        tracking_code: (duplicateOrder as { tracking_code: string }).tracking_code,
                        packaging_type: (duplicateOrder as { packaging_type?: string }).packaging_type ?? 'normal',
                        packaging_fee: Number((duplicateOrder as { packaging_fee?: number | string | null }).packaging_fee ?? 0),
                        spin_unlocked: await orderHasSpinEntitlement(adminClient, duplicateOrderId),
                        message: getLocalizedMarketplaceOrderMessage(language)
                    })
                }
            }
            return errorResponse(insertError?.message ?? 'Failed to create marketplace order', 500)
        }

        const { error: notificationError } = await adminClient.rpc('queue_marketplace_pending_order_notifications', {
            p_order_id: insertedOrder.id
        })
        if (notificationError) {
            console.error('[place-bound-storefront-order] Failed to queue notification', notificationError)
        } else {
            await triggerNotificationDispatch()
        }

        return privateJsonResponse({
            id: insertedOrder.id,
            order_number: insertedOrder.order_number,
            tracking_code: insertedOrder.tracking_code,
            packaging_type: insertedOrder.packaging_type,
            packaging_fee: Number(insertedOrder.packaging_fee ?? packagingFee),
            spin_unlocked: await orderHasSpinEntitlement(adminClient, insertedOrder.id),
            message: getLocalizedMarketplaceOrderMessage(language)
        }, { status: 201 })
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unexpected error'
        console.error('[place-bound-storefront-order]', error)
        return errorResponse(message, 500)
    }
})
