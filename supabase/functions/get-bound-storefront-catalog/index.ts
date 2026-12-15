import { createAdminClient } from '../_shared/supabase.ts'
import { computeDiscountPrice, type ResolvedWorkspaceDiscountRow } from '../_shared/discounts.ts'
import { getJumlaKhaleejStorefrontDiscount } from '../_shared/jumlaKhaleejStorefrontDiscounts.ts'
import { errorResponse, jsonResponse } from '../_shared/http.ts'
import {
    listMarketplaceAssetUrls,
    resolvePublicAssetUrl
} from '../_shared/marketplace.ts'
import {
    isWebsiteStorefrontGatewayRequest,
    loadRowsInBatches,
    loadStorefrontPageRowsInBatches,
    loadVisibleModeProductPage,
    loadVisibleModeProducts,
    loadWebsiteStorefrontContext,
    parseWebsiteStorefrontMode,
    resolveModePrice
} from '../_shared/websiteStorefront.ts'

type ContactRow = {
    type: string
    value: string
    label: string | null
    is_primary: boolean | null
}

type CategoryRow = {
    id: string
    name: string
}
type BrandShowcaseRow = {
    id: string
    name: string
    brand_color: string
    category_id: string
    priority: number
    is_enabled: boolean
}
type ProductCategoryRow = { product_id: string; category_id: string }

type ProductImageRow = {
    product_id: string
    image_url: string
    position: number
}

const PRODUCT_IMAGE_QUERY_BATCH_SIZE = 50
const PRODUCT_IMAGE_QUERY_CONCURRENCY = 4
const MAX_CATALOG_PAGE_SIZE = 48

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
        if (!mode) {
            return errorResponse('A valid storefront mode is required')
        }

        const hasOffset = url.searchParams.has('offset')
        const hasLimit = url.searchParams.has('limit')
        const pageRequest = hasOffset || hasLimit
        const offset = hasOffset ? Number(url.searchParams.get('offset')) : 0
        const limit = hasLimit ? Number(url.searchParams.get('limit')) : MAX_CATALOG_PAGE_SIZE
        if (pageRequest && (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CATALOG_PAGE_SIZE)) {
            return errorResponse(`Catalog pages require an offset >= 0 and a limit between 1 and ${MAX_CATALOG_PAGE_SIZE}.`)
        }

        const adminClient = createAdminClient()
        const context = await loadWebsiteStorefrontContext(adminClient, req)
        if ('error' in context) {
            return errorResponse(context.error, context.status)
        }

        const [{ data: contacts, error: contactsError }, { data: brandShowcases, error: brandShowcasesError }, visibleProducts] = await Promise.all([
            adminClient
                .from('workspace_contacts')
                .select('type, value, label, is_primary')
                .eq('workspace_id', context.workspace.id)
                .order('is_primary', { ascending: false })
                .order('created_at', { ascending: true }),
            adminClient
                .from('storefront_brand_showcases')
                .select('id, name, brand_color, category_id, priority, is_enabled')
                .eq('workspace_id', context.workspace.id)
                .order('priority', { ascending: true }),
            pageRequest
                ? loadVisibleModeProductPage(adminClient, context, mode, { offset, limit })
                : loadVisibleModeProducts(adminClient, context, mode, { includeVariantParents: true })
        ])

        if (contactsError) {
            return errorResponse(contactsError.message, 500)
        }
        if (brandShowcasesError) {
            return errorResponse(brandShowcasesError.message, 500)
        }

        const [discountResults, resolvedLogoUrl] = await Promise.all([
            Promise.all(visibleProducts.marketplaceStorageIds.map((storageId) =>
                adminClient.rpc('get_active_discounts_for_storefront_storage', {
                    p_workspace_id: context.workspace.id,
                    p_storage_id: storageId,
                    p_price_book_id: mode === 'wholesale' ? context.config.wholesale_price_book_id : null
                })
            )),
            (async () => resolvePublicAssetUrl(context.workspace.logo_url)
                ?? (await listMarketplaceAssetUrls([
                    `${context.workspace.id}/workspace-logos/`,
                    `${context.workspace.id}/workspaces/`
                ], 1))[0]
                ?? null)()
        ])

        for (const result of discountResults) {
            if (result.error) return errorResponse(result.error.message, 500)
        }

        const discountByProductId = new Map<string, ResolvedWorkspaceDiscountRow>()
        // Storage order is fulfillment order.  If the same product has an
        // active discount in both sources, maxzan 1's discount wins.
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

        const visibleProductIdsForCategories = visibleProducts.catalogProductIds
            ?? visibleProducts.productRows.map((product) => product.id)
        const loadProductCategoryBatch = async (batchIds: string[]) => {
            const { data, error } = await adminClient
                .from('product_categories')
                .select('product_id, category_id')
                .eq('workspace_id', context.workspace.id)
                .eq('is_deleted', false)
                .in('product_id', batchIds)
            return { data: data as ProductCategoryRow[] | null, error }
        }
        const productCategoryRows = pageRequest
            ? await loadStorefrontPageRowsInBatches<ProductCategoryRow>(visibleProductIdsForCategories, loadProductCategoryBatch)
            : await loadRowsInBatches<ProductCategoryRow>(visibleProductIdsForCategories, loadProductCategoryBatch)
        const categoryIdsByProductId = new Map<string, string[]>()
        for (const assignment of productCategoryRows) {
            const ids = categoryIdsByProductId.get(assignment.product_id) ?? []
            ids.push(assignment.category_id)
            categoryIdsByProductId.set(assignment.product_id, ids)
        }
        for (const product of visibleProducts.productRows) {
            categoryIdsByProductId.set(product.id, Array.from(new Set(categoryIdsByProductId.get(product.id) ?? [])))
        }
        const categoryIds = Array.from(new Set([...categoryIdsByProductId.values()].flat()))
        const catalogRootProductIdSet = new Set(visibleProducts.catalogRootProductIds ?? [])
        const storefrontCategoryIds = pageRequest && visibleProducts.catalogRootProductIds
            ? Array.from(new Set(productCategoryRows
                .filter((assignment) => catalogRootProductIdSet.has(assignment.product_id))
                .map((assignment) => assignment.category_id)))
            : categoryIds
        const categoryNameById = new Map<string, string>()
        if (storefrontCategoryIds.length > 0) {
            const categories = await loadRowsInBatches<CategoryRow>(storefrontCategoryIds, async (batchIds) => {
                const { data, error } = await adminClient
                    .from('categories')
                    .select('id, name')
                    .eq('workspace_id', context.workspace.id)
                    .eq('is_deleted', false)
                    .in('id', batchIds)
                    .order('name', { ascending: true })

                return { data: data as CategoryRow[] | null, error }
            })

            for (const category of categories) {
                categoryNameById.set(category.id, category.name)
            }
        }

        const productIds = visibleProducts.productRows.map((product) => product.id)
        const additionalImageUrlsByProductId = new Map<string, string[]>()
        if (productIds.length > 0 && !pageRequest) {
            const productIdBatches: string[][] = []
            for (let index = 0; index < productIds.length; index += PRODUCT_IMAGE_QUERY_BATCH_SIZE) {
                productIdBatches.push(productIds.slice(index, index + PRODUCT_IMAGE_QUERY_BATCH_SIZE))
            }

            for (let index = 0; index < productIdBatches.length; index += PRODUCT_IMAGE_QUERY_CONCURRENCY) {
                const imageBatches = await Promise.all(productIdBatches
                    .slice(index, index + PRODUCT_IMAGE_QUERY_CONCURRENCY)
                    .map(async (productIdBatch) => {
                        try {
                            const { data, error } = await adminClient
                                .from('product_images')
                                .select('product_id, image_url, position')
                                .eq('workspace_id', context.workspace.id)
                                .in('product_id', productIdBatch)
                                .order('product_id', { ascending: true })
                                .order('position', { ascending: true })

                            if (error) {
                                console.warn('[get-bound-storefront-catalog] Additional product images unavailable', {
                                    productCount: productIdBatch.length,
                                    error: safeErrorMessage(error)
                                })
                                return []
                            }

                            return (data ?? []) as ProductImageRow[]
                        } catch (error) {
                            console.warn('[get-bound-storefront-catalog] Additional product images unavailable', {
                                productCount: productIdBatch.length,
                                error: safeErrorMessage(error)
                            })
                            return []
                        }
                    }))

                for (const image of imageBatches.flat()) {
                    const imageUrl = resolvePublicAssetUrl(image.image_url)
                    if (!imageUrl) continue
                    const productImages = additionalImageUrlsByProductId.get(image.product_id) ?? []
                    productImages.push(imageUrl)
                    additionalImageUrlsByProductId.set(image.product_id, productImages)
                }
            }
        }

        const directImageUrls = visibleProducts.productRows.map((product) => resolvePublicAssetUrl(product.image_url))
        const missingImageCount = directImageUrls.filter((value) => !value).length
        const fallbackImageUrls = missingImageCount > 0
            ? await listMarketplaceAssetUrls([`${context.workspace.id}/product-images/`], missingImageCount)
            : []
        let fallbackImageIndex = 0

        return privateJsonResponse({
            mode,
            store: {
                name: context.workspace.name,
                slug: 'jumla-khaleej',
                description: context.workspace.store_description,
                logo_url: resolvedLogoUrl,
                currency: context.workspace.default_currency ?? 'iqd',
                contacts: ((contacts ?? []) as ContactRow[]).map((contact) => ({
                    type: contact.type,
                    value: contact.value,
                    label: contact.label,
                    is_primary: Boolean(contact.is_primary)
                }))
            },
            categories: storefrontCategoryIds
                .map((categoryId) => ({ id: categoryId, name: categoryNameById.get(categoryId) }))
                .filter((category): category is { id: string; name: string } => Boolean(category.name)),
            brand_showcases: ((brandShowcases ?? []) as BrandShowcaseRow[]).map((brand) => ({
                ...brand,
                priority: Number(brand.priority)
            })),
            products: visibleProducts.productRows.map((product, index) => {
                const resolvedPrice = resolveModePrice(product, mode, visibleProducts.priceBookItemsByProductId)
                const discount = getJumlaKhaleejStorefrontDiscount(product, discountByProductId)
                const productCategoryIds = categoryIdsByProductId.get(product.id) ?? []
                const productCategoryNames = productCategoryIds
                    .map((categoryId) => categoryNameById.get(categoryId))
                    .filter((name): name is string => Boolean(name))
                return {
                    id: product.id,
                    parent_product_id: product.parent_product_id,
                    name: product.name,
                    sku: product.sku,
                    description: product.description ?? '',
                    quantity: visibleProducts.inventoryQuantityByProductId.get(product.id) ?? 0,
                    price: resolvedPrice.price,
                    currency: resolvedPrice.currency ?? context.workspace.default_currency ?? 'iqd',
                    unit: product.unit ?? 'pcs',
                    category_ids: productCategoryIds,
                    category_names: productCategoryNames,
                    // Keep older storefront builds working; these values are
                    // projections from product_categories, not product fields.
                    category_id: productCategoryIds[0] ?? null,
                    category_name: productCategoryNames[0] ?? null,
                    image_url: directImageUrls[index]
                        ?? fallbackImageUrls[fallbackImageIndex++]
                        ?? resolvedLogoUrl,
                    additional_image_urls: pageRequest ? [] : additionalImageUrlsByProductId.get(product.id) ?? [],
                    discount_price: discount
                        ? computeDiscountPrice(resolvedPrice.price, discount.discount_type, discount.discount_value)
                        : null,
                    discount_type: discount?.discount_type ?? null,
                    discount_value: discount?.discount_value ?? null,
                    discount_ends_at: discount?.ends_at ?? null,
                    created_at: product.created_at,
                    marketplace_added_at: visibleProducts.marketplaceAddedAtByProductId.get(product.id) ?? product.created_at ?? null
                }
            }),
            ...(pageRequest ? {
                page_info: {
                    offset,
                    limit,
                    total: visibleProducts.totalProductFamilies ?? 0,
                    has_more: offset + limit < (visibleProducts.totalProductFamilies ?? 0),
                    next_offset: offset + limit
                },
                variant_groups: visibleProducts.variantGroups ?? {}
            } : {})
        })
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unexpected error'
        console.error('[get-bound-storefront-catalog]', error)
        return errorResponse(message, 500)
    }
})
