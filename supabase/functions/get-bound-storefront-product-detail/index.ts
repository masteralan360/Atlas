import { createAdminClient } from '../_shared/supabase.ts'
import { computeDiscountPrice, type ResolvedWorkspaceDiscountRow } from '../_shared/discounts.ts'
import { getJumlaKhaleejStorefrontDiscount } from '../_shared/jumlaKhaleejStorefrontDiscounts.ts'
import { errorResponse, jsonResponse } from '../_shared/http.ts'
import { listMarketplaceAssetUrls, resolvePublicAssetUrl } from '../_shared/marketplace.ts'
import { withSellableStock } from '../_shared/sellableStock.ts'
import {
    isWebsiteStorefrontGatewayRequest,
    loadRowsInBatches,
    loadStorefrontStorageIds,
    loadWebsiteStorefrontContext,
    parseWebsiteStorefrontMode,
    resolveModePrice,
    type MarketplaceInventoryRow,
    type MarketplaceProductRow,
    type WebsitePriceBookItem
} from '../_shared/websiteStorefront.ts'

type ContactRow = {
    type: string
    value: string
    label: string | null
    is_primary: boolean | null
}

type CategoryRow = { id: string; name: string }
type ProductCategoryRow = { product_id: string; category_id: string }
type ProductImageRow = { product_id: string; image_url: string; position: number }

const PRODUCT_FIELDS = 'id, parent_product_id, storefront_reward_rarity, name, sku, description, price, cost_price, currency, unit, image_url, created_at'
const RECOMMENDATION_CATEGORY_SCAN_LIMIT = 240
// Keep the product detail response focused. Recommendations are secondary to
// the requested product, and loading fewer families avoids fanning stock and
// discount reads out across dozens of unrelated products before first render.
const RECOMMENDATION_ROOT_LIMIT = 12
const DISCOUNT_ID_BATCH_SIZE = 100
const PRODUCT_IMAGE_QUERY_BATCH_SIZE = 50

function privateJsonResponse(payload: unknown, init: ResponseInit = {}) {
    const headers = new Headers(init.headers)
    headers.set('Cache-Control', 'private, no-store')
    return jsonResponse(payload, { ...init, headers })
}

function safeErrorMessage(error: unknown) {
    const message = error instanceof Error
        ? error.message
        : typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
            ? error.message
            : 'Unexpected error'
    return message.replace(/https?:\/\/\S+/g, '[request URL]').slice(0, 500)
}

function unique(values: string[]) {
    return Array.from(new Set(values.filter(Boolean)))
}

async function loadProductRows(
    adminClient: ReturnType<typeof createAdminClient>,
    workspaceId: string,
    productIds: string[]
) {
    return await loadRowsInBatches<MarketplaceProductRow>(productIds, async (batchIds) => {
        const { data, error } = await adminClient
            .from('products')
            .select(PRODUCT_FIELDS)
            .eq('workspace_id', workspaceId)
            .eq('is_deleted', false)
            .eq('is_service', false)
            .in('id', batchIds)
            .order('name', { ascending: true })

        return { data: data as MarketplaceProductRow[] | null, error }
    })
}

async function loadProductFamilies(
    adminClient: ReturnType<typeof createAdminClient>,
    workspaceId: string,
    rootIds: string[]
) {
    return await loadRowsInBatches<MarketplaceProductRow>(rootIds, async (batchIds) => {
        const idFilter = batchIds.join(',')
        const { data, error } = await adminClient
            .from('products')
            .select(PRODUCT_FIELDS)
            .eq('workspace_id', workspaceId)
            .eq('is_deleted', false)
            .eq('is_service', false)
            .or(`id.in.(${idFilter}),parent_product_id.in.(${idFilter})`)
            .order('name', { ascending: true })

        return { data: data as MarketplaceProductRow[] | null, error }
    })
}

async function loadFamilyImages(
    adminClient: ReturnType<typeof createAdminClient>,
    workspaceId: string,
    productIds: string[]
) {
    const imagesByProductId = new Map<string, string[]>()
    for (let offset = 0; offset < productIds.length; offset += PRODUCT_IMAGE_QUERY_BATCH_SIZE) {
        const batchIds = productIds.slice(offset, offset + PRODUCT_IMAGE_QUERY_BATCH_SIZE)
        try {
            const { data, error } = await adminClient
                .from('product_images')
                .select('product_id, image_url, position')
                .eq('workspace_id', workspaceId)
                .in('product_id', batchIds)
                .order('product_id', { ascending: true })
                .order('position', { ascending: true })

            if (error) {
                console.warn('[get-bound-storefront-product-detail] Additional images unavailable', {
                    productCount: batchIds.length,
                    error: safeErrorMessage(error)
                })
                continue
            }

            for (const image of (data ?? []) as ProductImageRow[]) {
                const imageUrl = resolvePublicAssetUrl(image.image_url)
                if (!imageUrl) continue
                const productImages = imagesByProductId.get(image.product_id) ?? []
                productImages.push(imageUrl)
                imagesByProductId.set(image.product_id, productImages)
            }
        } catch (error) {
            console.warn('[get-bound-storefront-product-detail] Additional images unavailable', {
                productCount: batchIds.length,
                error: safeErrorMessage(error)
            })
        }
    }
    return imagesByProductId
}

async function loadScopedDiscounts(
    adminClient: ReturnType<typeof createAdminClient>,
    workspaceId: string,
    storageIds: string[],
    productIds: string[],
    priceBookId: string | null
) {
    const productIdBatches: string[][] = []
    for (let offset = 0; offset < productIds.length; offset += DISCOUNT_ID_BATCH_SIZE) {
        productIdBatches.push(productIds.slice(offset, offset + DISCOUNT_ID_BATCH_SIZE))
    }

    return await Promise.all(storageIds.flatMap((storageId) => productIdBatches.map((batchIds) =>
        adminClient.rpc('get_active_discounts_for_storefront_products', {
            p_workspace_id: workspaceId,
            p_storage_id: storageId,
            p_price_book_id: priceBookId,
            p_product_ids: batchIds
        })
    )))
}

Deno.serve(async (req) => {
    if (req.method !== 'GET') {
        return errorResponse('Method not allowed', 405)
    }

    if (!isWebsiteStorefrontGatewayRequest(req)) {
        return errorResponse('Unauthorized', 401)
    }

    try {
        const url = new URL(req.url)
        const mode = parseWebsiteStorefrontMode(url.searchParams.get('mode'))
        const productId = url.searchParams.get('product_id')?.trim() ?? ''
        if (!mode) return errorResponse('A valid storefront mode is required')
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId)) {
            return errorResponse('A valid product ID is required')
        }

        const adminClient = createAdminClient()
        const context = await loadWebsiteStorefrontContext(adminClient, req)
        if ('error' in context) {
            return errorResponse(context.error, context.status)
        }

        const [requestedResult, storageIds, contactsResult, resolvedLogoUrl] = await Promise.all([
            adminClient
                .from('products')
                .select(PRODUCT_FIELDS)
                .eq('workspace_id', context.workspace.id)
                .eq('is_deleted', false)
                .eq('is_service', false)
                .eq('id', productId)
                .maybeSingle(),
            loadStorefrontStorageIds(adminClient, context),
            adminClient
                .from('workspace_contacts')
                .select('type, value, label, is_primary')
                .eq('workspace_id', context.workspace.id)
                .order('is_primary', { ascending: false })
                .order('created_at', { ascending: true }),
            (async () => resolvePublicAssetUrl(context.workspace.logo_url)
                ?? (await listMarketplaceAssetUrls([
                    `${context.workspace.id}/workspace-logos/`,
                    `${context.workspace.id}/workspaces/`
                ], 1))[0]
                ?? null)()
        ])

        if (requestedResult.error) return errorResponse(requestedResult.error.message, 500)
        if (!requestedResult.data) return errorResponse('Product not found', 404)
        if (contactsResult.error) return errorResponse(contactsResult.error.message, 500)
        if (storageIds.length === 0) return errorResponse('Product not found', 404)

        const requestedProduct = requestedResult.data as MarketplaceProductRow
        const rootProductId = requestedProduct.parent_product_id ?? requestedProduct.id
        const familyRows = await loadProductFamilies(adminClient, context.workspace.id, [rootProductId])
        if (!familyRows.some((product) => product.id === requestedProduct.id)) {
            return errorResponse('Product not found', 404)
        }

        const familyProductIds = familyRows.map((product) => product.id)
        const familyCategoryRows = await loadRowsInBatches<ProductCategoryRow>(familyProductIds, async (batchIds) => {
            const { data, error } = await adminClient
                .from('product_categories')
                .select('product_id, category_id')
                .eq('workspace_id', context.workspace.id)
                .eq('is_deleted', false)
                .in('product_id', batchIds)
            return { data: data as ProductCategoryRow[] | null, error }
        })
        const categoryIdsByProductId = new Map<string, string[]>()
        for (const assignment of familyCategoryRows) {
            const ids = categoryIdsByProductId.get(assignment.product_id) ?? []
            ids.push(assignment.category_id)
            categoryIdsByProductId.set(assignment.product_id, ids)
        }
        for (const productId of familyProductIds) {
            categoryIdsByProductId.set(productId, unique(categoryIdsByProductId.get(productId) ?? []))
        }

        const recommendationCategoryIds = categoryIdsByProductId.get(rootProductId) ?? []
        let recommendationAssignments: ProductCategoryRow[] = []
        let candidateRootIds: string[] = []
        if (recommendationCategoryIds.length > 0) {
            const { data, error } = await adminClient
                .from('product_categories')
                .select('product_id, category_id')
                .eq('workspace_id', context.workspace.id)
                .eq('is_deleted', false)
                .in('category_id', recommendationCategoryIds)
                .order('product_id', { ascending: true })
                .limit(RECOMMENDATION_CATEGORY_SCAN_LIMIT)

            if (error) return errorResponse(error.message, 500)
            recommendationAssignments = (data ?? []) as ProductCategoryRow[]
            const assignedIds = unique(recommendationAssignments.map((assignment) => assignment.product_id)
                .filter((assignedId) => !familyProductIds.includes(assignedId)))
            const assignedProducts = await loadProductRows(adminClient, context.workspace.id, assignedIds)
            candidateRootIds = unique(assignedProducts.map((product) => product.parent_product_id ?? product.id))
                .filter((candidateId) => !familyProductIds.includes(candidateId))
                .slice(0, RECOMMENDATION_ROOT_LIMIT)
        } else {
            const { data, error } = await adminClient
                .from('products')
                .select(PRODUCT_FIELDS)
                .eq('workspace_id', context.workspace.id)
                .eq('is_deleted', false)
                .eq('is_service', false)
                .is('parent_product_id', null)
                .neq('id', rootProductId)
                .order('created_at', { ascending: false })
                .limit(RECOMMENDATION_ROOT_LIMIT)

            if (error) return errorResponse(error.message, 500)
            candidateRootIds = (data ?? []).map((product) => (product as MarketplaceProductRow).id)
        }

        const candidateFamilyRows = candidateRootIds.length > 0
            ? await loadProductFamilies(adminClient, context.workspace.id, candidateRootIds)
            : []
        const allProductRowsById = new Map<string, MarketplaceProductRow>()
        for (const product of [...familyRows, ...candidateFamilyRows]) allProductRowsById.set(product.id, product)
        const allProductRows = Array.from(allProductRowsById.values())
        const allProductIds = allProductRows.map((product) => product.id)

        const [inventoryRows, priceBookRows] = await Promise.all([
            loadRowsInBatches<MarketplaceInventoryRow>(allProductIds, async (batchIds) => {
                const { data, error } = await adminClient
                    .from('inventory')
                    .select('product_id, storage_id, quantity, created_at')
                    .eq('workspace_id', context.workspace.id)
                    .in('storage_id', storageIds)
                    .eq('is_deleted', false)
                    .in('product_id', batchIds)
                return { data: data as MarketplaceInventoryRow[] | null, error }
            }),
            mode === 'wholesale'
                ? loadRowsInBatches<WebsitePriceBookItem>(allProductIds, async (batchIds) => {
                    const { data, error } = await adminClient
                        .from('price_book_items')
                        .select('product_id, price, cost_price, currency')
                        .eq('workspace_id', context.workspace.id)
                        .eq('price_book_id', context.config.wholesale_price_book_id)
                        .eq('is_deleted', false)
                        .in('product_id', batchIds)
                    return { data: data as WebsitePriceBookItem[] | null, error }
                })
                : Promise.resolve([] as WebsitePriceBookItem[])
        ])

        const resolvedInventoryRows = await withSellableStock(adminClient, context.workspace.id, inventoryRows)
        const inventoryProductIds = new Set(resolvedInventoryRows.map((row) => row.product_id))
        const priceBookItemsByProductId = new Map<string, WebsitePriceBookItem>(priceBookRows.map((item) => [item.product_id, {
            product_id: item.product_id,
            price: Number(item.price ?? 0),
            cost_price: item.cost_price == null ? null : Number(item.cost_price),
            currency: item.currency
        }]))
        const isVisibleProduct = (product: MarketplaceProductRow) => inventoryProductIds.has(product.id)
            && (mode !== 'wholesale' || priceBookItemsByProductId.has(product.id))

        const visibleFamilyRows = familyRows.filter(isVisibleProduct)
        const visibleCandidateRows = candidateFamilyRows.filter(isVisibleProduct)
        const addVariantParents = (visibleRows: MarketplaceProductRow[], sourceRows: MarketplaceProductRow[]) => {
            const visibleIds = new Set(visibleRows.map((product) => product.id))
            const missingParentIds = unique(visibleRows
                .map((product) => product.parent_product_id)
                .filter((parentId): parentId is string => Boolean(parentId && !visibleIds.has(parentId))))
            const parentRows = missingParentIds
                .map((parentId) => sourceRows.find((product) => product.id === parentId))
                .filter((product): product is MarketplaceProductRow => Boolean(product))
            return [...visibleRows, ...parentRows]
        }
        const familyDisplayRows = addVariantParents(visibleFamilyRows, familyRows)
        if (!familyDisplayRows.some((product) => product.id === requestedProduct.id)) {
            return errorResponse('Product not found', 404)
        }
        const candidateDisplayRows = addVariantParents(visibleCandidateRows, candidateFamilyRows)
        const displayRows = Array.from(new Map([...familyDisplayRows, ...candidateDisplayRows]
            .map((product) => [product.id, product])).values())
        const discountProductIds = unique(displayRows.map((product) => product.id))

        const [discountResults, familyImages, categories] = await Promise.all([
            loadScopedDiscounts(
                adminClient,
                context.workspace.id,
                storageIds,
                discountProductIds,
                mode === 'wholesale' ? context.config.wholesale_price_book_id : null
            ),
            loadFamilyImages(adminClient, context.workspace.id, familyProductIds),
            (async () => {
                const categoryIds = unique(familyCategoryRows.map((assignment) => assignment.category_id))
                if (categoryIds.length === 0) return [] as CategoryRow[]
                return await loadRowsInBatches<CategoryRow>(categoryIds, async (batchIds) => {
                    const { data, error } = await adminClient
                        .from('categories')
                        .select('id, name')
                        .eq('workspace_id', context.workspace.id)
                        .eq('is_deleted', false)
                        .in('id', batchIds)
                        .order('name', { ascending: true })
                    return { data: data as CategoryRow[] | null, error }
                })
            })()
        ])
        for (const result of discountResults) {
            if (result.error) return errorResponse(result.error.message, 500)
        }

        const discountByProductId = new Map<string, ResolvedWorkspaceDiscountRow>()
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

        const categoryNameById = new Map(categories.map((category) => [category.id, category.name]))
        const quantityByProductId = new Map<string, number>()
        const marketplaceAddedAtByProductId = new Map<string, string | null>()
        for (const inventory of resolvedInventoryRows) {
            quantityByProductId.set(inventory.product_id,
                (quantityByProductId.get(inventory.product_id) ?? 0) + Number(inventory.quantity ?? 0))
            const currentAddedAt = marketplaceAddedAtByProductId.get(inventory.product_id)
            if (!currentAddedAt || (inventory.created_at && inventory.created_at < currentAddedAt)) {
                marketplaceAddedAtByProductId.set(inventory.product_id, inventory.created_at)
            }
        }

        const recommendationCategoryIdsByProductId = new Map<string, string[]>()
        for (const assignment of recommendationAssignments) {
            const ids = recommendationCategoryIdsByProductId.get(assignment.product_id) ?? []
            ids.push(assignment.category_id)
            recommendationCategoryIdsByProductId.set(assignment.product_id, ids)
        }

        return privateJsonResponse({
            mode,
            store: {
                name: context.workspace.name,
                slug: 'jumla-khaleej',
                description: context.workspace.store_description,
                logo_url: resolvedLogoUrl,
                currency: context.workspace.default_currency ?? 'iqd',
                contacts: ((contactsResult.data ?? []) as ContactRow[]).map((contact) => ({
                    type: contact.type,
                    value: contact.value,
                    label: contact.label,
                    is_primary: Boolean(contact.is_primary)
                }))
            },
            categories: categories.map((category) => ({ id: category.id, name: category.name })),
            products: displayRows
                .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
                .map((product) => {
                    const resolvedPrice = resolveModePrice(product, mode, priceBookItemsByProductId)
                    const discount = getJumlaKhaleejStorefrontDiscount(product, discountByProductId)
                    const familyProduct = familyProductIds.includes(product.id)
                    const productCategoryIds = familyProduct
                        ? categoryIdsByProductId.get(product.id) ?? []
                        : recommendationCategoryIdsByProductId.get(product.id) ?? []
                    const productCategoryNames = productCategoryIds
                        .map((categoryId) => categoryNameById.get(categoryId))
                        .filter((name): name is string => Boolean(name))

                    return {
                        id: product.id,
                        parent_product_id: product.parent_product_id,
                        name: product.name,
                        sku: product.sku ?? '',
                        description: product.description ?? '',
                        quantity: quantityByProductId.get(product.id) ?? 0,
                        price: resolvedPrice.price,
                        currency: resolvedPrice.currency ?? context.workspace.default_currency ?? 'iqd',
                        unit: product.unit ?? 'pcs',
                        category_ids: productCategoryIds,
                        category_names: productCategoryNames,
                        category_id: productCategoryIds[0] ?? null,
                        category_name: productCategoryNames[0] ?? null,
                        image_url: resolvePublicAssetUrl(product.image_url) ?? resolvedLogoUrl,
                        additional_image_urls: familyImages.get(product.id) ?? [],
                        discount_price: discount
                            ? computeDiscountPrice(resolvedPrice.price, discount.discount_type, discount.discount_value)
                            : null,
                        discount_type: discount?.discount_type ?? null,
                        discount_value: discount?.discount_value ?? null,
                        discount_ends_at: discount?.ends_at ?? null,
                        marketplace_added_at: marketplaceAddedAtByProductId.get(product.id) ?? product.created_at ?? null
                    }
                })
        })
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unexpected error'
        console.error('[get-bound-storefront-product-detail]', error)
        return errorResponse(message, 500)
    }
})
