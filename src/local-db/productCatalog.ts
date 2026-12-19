import { queryClient } from '@/query/queryClient'
import { catalogDefaults, catalogScope, readSqliteCatalog, readSqliteProductAutocomplete, type CatalogScope } from './productCatalogSqlite'
import { localProductQueryOptions, localProductWorkspace, productRowsById, useLocalProductQuery } from './productSqlite'
import { localOrderWorkspace, scanLocalOrders } from './orderSqlite'
import { useOrderReadState } from './useOrderReadState'
import { getCurrentStorageAccess } from './storagePermissions'
import Dexie from 'dexie'
import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useMemo, useState } from 'react'

import { getSupabaseClientForTable } from '@/lib/supabaseSchema'
import { toCamelCase } from '@/lib/utils'
import { runSupabaseAction, normalizeSupabaseActionError } from '@/lib/supabaseRequest'
import { generateId } from '@/lib/utils'
import { isOnline } from '@/lib/network'
import { isService, SERVICES_VIRTUAL_STORAGE_ID } from '@/lib/catalogItem'
import { getOrderLineInventoryQuantity } from '@/lib/orderLineItems'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'
import { isCrudDebuggerEnabled, runCrudOperation, type CrudTraceHandle } from '@/dev/crud-debugger/trace'
import { fetchAccessibleServiceIds, useServiceAccessIds } from './serviceAccess'
import {
  completeWorkspaceDataHydration,
  failWorkspaceDataHydration,
  recordWorkspaceDataFetch,
  startWorkspaceDataHydration,
  updateWorkspaceDataHydrationProgress
} from '@/workspace/workspaceDataFreshness'

import { db } from './database'
import { ensureHybridProductCacheHydrated } from './hybridProductCache'
import { getProductStorageAssignments } from './productStorageAssignments'
import { attachProductCategoryIds, fetchProductCategoryAssignments, getProductCategoryAssignments, getProductCategoryIds } from './productCategories'
import type { Category, CurrencyCode, Inventory, Product, ProductStorageAssignment } from './models'

export interface ServicesCatalogPageQuery {
  workspaceId?: string
  search: string
  page: number
  pageSize: number
  enabled?: boolean
  /** Changes when a mutation requires a fresh remote page. */
  refreshKey?: number
}

export interface ServicesCatalogPage {
  services: Product[]
  totalCount: number
  pageCount: number
}

const EMPTY_SERVICES_PAGE: ServicesCatalogPage = {
  services: [],
  totalCount: 0,
  pageCount: 1
}

export type ProductAutocompleteSuggestion = Product

const PRODUCT_AUTOCOMPLETE_STORAGE_SCAN_SIZE = 64

async function filterLocalAutocompleteProductsByStorage(
  products: readonly Product[],
  workspaceId: string,
  storageId: string,
  requirePositiveStock: boolean,
): Promise<Product[]> {
  if (storageId === SERVICES_VIRTUAL_STORAGE_ID) return products.filter(isService)

  const physicalProducts = products.filter((product) => !isService(product))
  if (physicalProducts.length === 0) return []

  const inventoryRows = await db.inventory
    .where('[workspaceId+storageId+productId]')
    .anyOf(physicalProducts.map((product) => [workspaceId, storageId, product.id]))
    .and((row) => !row.isDeleted && (!requirePositiveStock || Number(row.quantity) > 0))
    .toArray()
  const stockedProductIds = new Set(inventoryRows.map((row) => row.productId))
  const assignments = await getProductStorageAssignments(workspaceId, physicalProducts.map((product) => product.id))
  const assignedProductIds = new Set(
    assignments.filter((row) => row.storageId === storageId).map((row) => row.productId)
  )

  return physicalProducts.filter((product) => (
    stockedProductIds.has(product.id)
    || (!requirePositiveStock && (
      assignedProductIds.has(product.id)
      || product.storageScope === 'workspace'
      || product.storageId === storageId
    ))
  ))
}

async function readLocalStorageScopedMatches(
  loadPage: (offset: number, pageSize: number) => Promise<Product[]>,
  matchesSearch: (product: Product) => boolean,
  workspaceId: string,
  storageId: string,
  limit: number,
  requirePositiveStock: boolean,
): Promise<Product[]> {
  const matches = new Map<string, Product>()
  for (let offset = 0; matches.size < limit; offset += PRODUCT_AUTOCOMPLETE_STORAGE_SCAN_SIZE) {
    const page = await loadPage(offset, PRODUCT_AUTOCOMPLETE_STORAGE_SCAN_SIZE)
    if (page.length === 0) break

    if (storageId === SERVICES_VIRTUAL_STORAGE_ID) {
      for (const product of page) {
        if (matchesSearch(product) && isService(product)) matches.set(product.id, product)
      }
    } else {
      const candidates = page.filter((product) => matchesSearch(product) && !isService(product))
      const scopedCandidates = await filterLocalAutocompleteProductsByStorage(
        candidates,
        workspaceId,
        storageId,
        requirePositiveStock,
      )
      for (const product of scopedCandidates) matches.set(product.id, product)
    }

    if (page.length < PRODUCT_AUTOCOMPLETE_STORAGE_SCAN_SIZE) break
  }

  return [...matches.values()].sort((left, right) => (
    left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
  )).slice(0, limit)
}

export type ProductCatalogSort =
  | 'name_asc'
  | 'name_desc'
  | 'sku_asc'
  | 'sku_desc'
  | 'price_asc'
  | 'price_desc'
  | 'stock_asc'
  | 'stock_desc'
  | 'date_asc'
  | 'date_desc'

export interface ProductCatalogPageQuery {
  workspaceId?: string
  search: string
  catalogType: 'all' | 'products' | 'services'
  localScope?: CatalogScope
  categoryIds: string[]
  storageIds: string[]
  stockStorageIds: string[]
  currencies: CurrencyCode[]
  minPrice: string
  maxPrice: string
  minStock: string
  maxStock: string
  reservationStatus?: 'all' | 'reserved' | 'unreserved'
  sort: ProductCatalogSort
  page: number
  pageSize: number
  enabled?: boolean
  /** Changes when a mutation requires the current remote page to be reloaded. */
  refreshKey?: number
}

export interface ProductCatalogPage {
  products: Product[]
  inventoryRows: Inventory[]
  assignmentRows: ProductStorageAssignment[]
  matchedProductIds: string[]
  availableCurrencies: CurrencyCode[]
  hasMultiStorageStock: boolean
  totalCount: number
  familyCount: number
  pageCount: number
}

const EMPTY_PAGE: ProductCatalogPage = {
  products: [],
  inventoryRows: [],
  assignmentRows: [],
  matchedProductIds: [],
  availableCurrencies: [],
  hasMultiStorageStock: false,
  totalCount: 0,
  familyCount: 0,
  pageCount: 1
}

const pendingProductCatalogPageRequests = new Map<string, Promise<ProductCatalogPage>>()

const PRODUCT_CURRENCY_CODES: CurrencyCode[] = ['usd', 'eur', 'iqd', 'try']

function normalizeCatalogCurrencies(value: unknown): CurrencyCode[] {
  if (!Array.isArray(value)) return []

  const supportedCurrencies = new Set(PRODUCT_CURRENCY_CODES)
  const currencies = new Set<CurrencyCode>()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const currency = entry.trim().toLowerCase() as CurrencyCode
    if (supportedCurrencies.has(currency)) currencies.add(currency)
  }
  return Array.from(currencies)
}

function parseOptionalNumber(value: string) {
  if (!value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeRemoteProduct(value: unknown, workspaceId: string, syncedAt: string): Product {
  const product = toCamelCase(value as Record<string, unknown>) as unknown as Product
  product.workspaceId = workspaceId
  product.syncStatus = 'synced'
  product.lastSyncedAt = syncedAt
  product.isDeleted = false
  product.isService = product.isService === true
  product.sku = product.sku ?? ''
  product.unit = product.unit ?? ''
  product.quantity = Number(product.quantity ?? 0)
  product.minStockLevel = Number(product.minStockLevel ?? 0)
  product.price = Number(product.price ?? 0)
  product.costPrice = product.costPrice == null ? null : Number(product.costPrice)
  product.barcodes = Array.isArray(product.barcodes)
    ? product.barcodes.filter((barcode): barcode is string => typeof barcode === 'string')
    : []
  delete (product as Product & { autocompleteIsSupport?: boolean }).autocompleteIsSupport
  return product
}

function normalizeServicesPageQuery(query: ServicesCatalogPageQuery) {
  return {
    ...query,
    search: query.search.trim(),
    page: Math.max(1, Math.floor(query.page) || 1),
    pageSize: Math.min(100, Math.max(1, Math.floor(query.pageSize) || 20))
  }
}

async function readLocalServicesPage(
  query: ServicesCatalogPageQuery,
  categoryNameById: ReadonlyMap<string, string>,
  accessibleServiceIds: ReadonlySet<string> | null
): Promise<ServicesCatalogPage> {
  const workspaceId = query.workspaceId
  if (!workspaceId) return EMPTY_SERVICES_PAGE

  const normalized = normalizeServicesPageQuery(query)
  const search = normalized.search.toLocaleLowerCase()
  const matchingCategoryIds = search
    ? [...categoryNameById].filter(([, name]) => name.toLocaleLowerCase().includes(search)).map(([id]) => id)
    : []
  const matchingCategoryAssignments = matchingCategoryIds.length
    ? await db.product_categories
      .where('[workspaceId+categoryId]')
      .anyOf(matchingCategoryIds.map((categoryId) => [workspaceId, categoryId]))
      .and((row) => !row.isDeleted)
      .toArray()
    : []
  const categorySearchProductIds = new Set(matchingCategoryAssignments.map((row) => row.productId))
  const matches = (product: Product) => {
    if (product.isDeleted || !isService(product)) return false
    if (accessibleServiceIds !== null && !accessibleServiceIds.has(product.id)) return false
    if (!search) return true

    return String(product.name ?? '').toLocaleLowerCase().includes(search)
      || String(product.sku ?? '').toLocaleLowerCase().includes(search)
      || String(product.description ?? '').toLocaleLowerCase().includes(search)
      || categorySearchProductIds.has(product.id)
      || getProductCategoryIds(product).some((categoryId) =>
        String(categoryNameById.get(categoryId) ?? '').toLocaleLowerCase().includes(search)
      )
  }
  const orderedMatches = db.products
    .where('[workspaceId+name+id]')
    .between(
      [workspaceId, Dexie.minKey, Dexie.minKey],
      [workspaceId, Dexie.maxKey, Dexie.maxKey]
    )
    .filter(matches)
  const offset = (normalized.page - 1) * normalized.pageSize
  const [totalCount, pageServices] = await Promise.all([
    orderedMatches.count(),
    orderedMatches.offset(offset).limit(normalized.pageSize).toArray()
  ])
  const assignments = await getProductCategoryAssignments(workspaceId, pageServices.map((service) => service.id))
  const services = attachProductCategoryIds(pageServices, assignments)

  return {
    services,
    totalCount,
    pageCount: Math.max(1, Math.ceil(totalCount / normalized.pageSize))
  }
}

async function fetchRemoteServicesPage(query: ServicesCatalogPageQuery): Promise<ServicesCatalogPage> {
  const workspaceId = query.workspaceId
  if (!workspaceId) return EMPTY_SERVICES_PAGE

  const normalized = normalizeServicesPageQuery(query)
  const fetchStartedAt = new Date().toISOString()
  const operationId = generateId()
  startWorkspaceDataHydration(workspaceId, 'supabase', 'products', operationId)
  try {
    const response = await runSupabaseAction('products.servicesPage', () =>
      getSupabaseClientForTable('products').rpc('get_services_catalog_page', {
        p_search: normalized.search,
        p_page: normalized.page,
        p_page_size: normalized.pageSize
      })
    )
    if (response.error) throw normalizeSupabaseActionError(response.error)

    const result = response.data as {
      services?: unknown[]
      total_count?: number | string
      page_count?: number | string
    } | null
    if (!result || !Array.isArray(result.services)) {
      throw new Error('The services catalog page response was invalid.')
    }

    const syncedAt = new Date().toISOString()
    const pageServices = result.services.map((row) => normalizeRemoteProduct(row, workspaceId, syncedAt))
    const assignments = await fetchProductCategoryAssignments(workspaceId, pageServices.map((service) => service.id))
    const services = attachProductCategoryIds(pageServices, assignments)
    if (services.some((service) => service.workspaceId !== workspaceId || !service.id || !isService(service))) {
      throw new Error('The services catalog page returned an invalid service.')
    }

    if (services.length > 0) {
      const existingRows = await db.products.bulkGet(services.map((service) => service.id))
      const rowsToCache = services.filter((service, index) => {
        const existing = existingRows[index]
        if (!existing || existing.syncStatus !== 'synced') return !existing

        const localUpdatedAt = Date.parse(existing.updatedAt || '')
        const remoteUpdatedAt = Date.parse(service.updatedAt || '')
        const localChangedDuringFetch = Number.isFinite(localUpdatedAt)
          && localUpdatedAt > Date.parse(fetchStartedAt)
        const localIsNewer = Number.isFinite(localUpdatedAt)
          && Number.isFinite(remoteUpdatedAt)
          && localUpdatedAt > remoteUpdatedAt
        return !localChangedDuringFetch && !localIsNewer
      })
      if (rowsToCache.length > 0) await db.products.bulkPut(rowsToCache)
    }

    const totalCount = Number(result.total_count) || 0
    const pageCount = Math.max(1, Number(result.page_count) || 1)
    updateWorkspaceDataHydrationProgress(workspaceId, 'supabase', 'products', services.length, operationId)
    const completedAt = new Date().toISOString()
    recordWorkspaceDataFetch(workspaceId, 'supabase', completedAt, 'products')
    completeWorkspaceDataHydration(workspaceId, 'supabase', 'products', completedAt, operationId)
    return { services, totalCount, pageCount }
  } catch (error) {
    failWorkspaceDataHydration(workspaceId, 'supabase', 'products', undefined, operationId)
    throw error
  }
}

function normalizeAutocompleteInventory(value: unknown, workspaceId: string, syncedAt: string): Inventory {
  const inventory = toCamelCase(value as Record<string, unknown>) as unknown as Inventory
  inventory.workspaceId = workspaceId
  inventory.syncStatus = 'synced'
  inventory.lastSyncedAt = syncedAt
  inventory.isDeleted = false
  inventory.quantity = Number(inventory.quantity ?? 0)
  return inventory
}

async function readLocalProductAutocompleteSuggestions(
  workspaceId: string,
  normalizedSearch: string,
  excludedCategoryIds: readonly string[],
  limit: number,
  pendingOnly = false,
  storageId?: string,
  requirePositiveStock = false,
): Promise<ProductAutocompleteSuggestion[]> {
  const excludedCategories = new Set(excludedCategoryIds)
  const excludedAssignmentRows = excludedCategories.size
    ? await db.product_categories
      .where('[workspaceId+categoryId]')
      .anyOf([...excludedCategories].map((categoryId) => [workspaceId, categoryId]))
      .and((row) => !row.isDeleted)
      .toArray()
    : []
  const excludedProductIds = new Set(excludedAssignmentRows.map((row) => row.productId))
  const matchesSearch = (product: Product) => !product.isDeleted
    && (!pendingOnly || product.syncStatus === 'pending' || product.syncStatus === 'conflict')
    && !excludedProductIds.has(product.id)
    && !getProductCategoryIds(product).some((categoryId) => excludedCategories.has(categoryId))
  const loadPage = (field: 'name' | 'sku') => (offset: number, pageSize: number) => pendingOnly
    ? db.products
      .where('syncStatus')
      .anyOf(['pending', 'conflict'])
      .offset(offset)
      .limit(pageSize)
      .toArray()
    : db.products
      .where(field === 'name' ? '[workspaceId+name+id]' : '[workspaceId+sku+id]')
      .between([workspaceId, '', ''], [workspaceId, '\uffff', '\uffff'])
      .offset(offset)
      .limit(pageSize)
      .toArray()
  const matchesName = (product: Product) => product.workspaceId === workspaceId
    && matchesSearch(product)
    && String(product.name ?? '').toLocaleLowerCase().includes(normalizedSearch)
  const matchesSku = (product: Product) => product.workspaceId === workspaceId
    && matchesSearch(product)
    && String(product.sku ?? '').toLocaleLowerCase().includes(normalizedSearch)
  const nameMatchesPromise = storageId
    ? readLocalStorageScopedMatches(loadPage('name'), matchesName, workspaceId, storageId, limit, requirePositiveStock)
    : pendingOnly
      ? db.products
        .where('syncStatus')
        .anyOf(['pending', 'conflict'])
        .filter(matchesName)
        .limit(limit)
        .toArray()
      : db.products
        .where('[workspaceId+name+id]')
        .between([workspaceId, '', ''], [workspaceId, '\uffff', '\uffff'])
        .filter(matchesName)
        .limit(limit)
        .toArray()
  const skuMatchesPromise = storageId
    ? readLocalStorageScopedMatches(loadPage('sku'), matchesSku, workspaceId, storageId, limit, requirePositiveStock)
    : pendingOnly
      ? db.products
        .where('syncStatus')
        .anyOf(['pending', 'conflict'])
        .filter(matchesSku)
        .limit(limit)
        .toArray()
      : db.products
        .where('[workspaceId+sku+id]')
        .between([workspaceId, '', ''], [workspaceId, '\uffff', '\uffff'])
        .filter(matchesSku)
        .limit(limit)
        .toArray()
  const [nameMatches, skuMatches] = await Promise.all([nameMatchesPromise, skuMatchesPromise])
  const productsById = new Map([...nameMatches, ...skuMatches].map((product) => [product.id, product]))
  const products = [...productsById.values()]
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
    .slice(0, limit)
  const familyIds = [...new Set(products.map((product) => product.parentProductId || product.id))]
  const [rawParentRows, rawFamilyChildren] = await Promise.all([
    familyIds.length ? db.products.bulkGet(familyIds) : Promise.resolve([]),
    familyIds.length
      ? db.products
        .where('[workspaceId+parentProductId]')
        .anyOf(familyIds.map((familyId) => [workspaceId, familyId]))
        .filter((product) => product.workspaceId === workspaceId
          && !product.isDeleted
          && !excludedProductIds.has(product.id)
          && !getProductCategoryIds(product).some((categoryId) => excludedCategories.has(categoryId)))
        .limit(limit * 8)
        .toArray()
      : Promise.resolve([]),
  ])
  const parentCandidates: Product[] = rawParentRows.flatMap((product) => product ? [product] : [])
  const familyChildCandidates: Product[] = rawFamilyChildren.flatMap((product) => product ? [product] : [])
  const [parentRows, familyChildren] = storageId
    ? await Promise.all([
      filterLocalAutocompleteProductsByStorage(parentCandidates, workspaceId, storageId, requirePositiveStock),
      filterLocalAutocompleteProductsByStorage(familyChildCandidates, workspaceId, storageId, requirePositiveStock),
    ])
    : [parentCandidates, familyChildCandidates]
  const parentById = new Map<string, Product>()
  for (const product of parentRows) {
    if (!product
      || product.workspaceId !== workspaceId
      || product.isDeleted
      || excludedProductIds.has(product.id)
      || getProductCategoryIds(product).some((categoryId) => excludedCategories.has(categoryId))) continue
    parentById.set(product.id, product)
  }
  const childrenByFamilyId = new Map<string, Product[]>()
  for (const child of familyChildren) {
    if (!child.parentProductId) continue
    const current = childrenByFamilyId.get(child.parentProductId) ?? []
    current.push(child)
    childrenByFamilyId.set(child.parentProductId, current)
  }
  const suggestions: ProductAutocompleteSuggestion[] = []
  const addedIds = new Set<string>()
  for (const familyId of familyIds) {
    const parent = parentById.get(familyId)
    if (parent && !addedIds.has(parent.id)) {
      suggestions.push(parent)
      addedIds.add(parent.id)
    }

    const familyMatches = products
      .filter((product) => (product.parentProductId || product.id) === familyId)
      .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
    for (const product of familyMatches) {
      if (addedIds.has(product.id)) continue
      suggestions.push(product)
      addedIds.add(product.id)
    }

    const siblings = childrenByFamilyId.get(familyId) ?? []
    for (const sibling of siblings.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))) {
      if (addedIds.has(sibling.id)) continue
      suggestions.push(sibling)
      addedIds.add(sibling.id)
    }
    if (suggestions.length >= limit) break
  }
  return suggestions.slice(0, limit)
}

/** Fetches a small typed-search result set without hydrating the product catalog. */
export function searchProductAutocompleteSuggestions(
  workspaceId: string,
  search: string,
  excludedCategoryIds: readonly string[],
  excludedStorageIds: readonly string[],
  publishPartialResults?: (items: ProductAutocompleteSuggestion[], complete?: boolean) => void,
  waitForInventoryCache = false,
  storageScope?: { storageId: string; requirePositiveStock?: boolean },
): Promise<ProductAutocompleteSuggestion[]> {
  const read = (trace?: CrudTraceHandle) => readProductAutocompleteSuggestions(
    workspaceId, search, excludedCategoryIds, excludedStorageIds, publishPartialResults,
    waitForInventoryCache, storageScope, trace,
  )
  return isCrudDebuggerEnabled() && workspaceId && search.trim().length >= 2
    ? runCrudOperation({ action: 'read', entityKey: 'product', workspaceId }, read)
    : read()
}

async function readProductAutocompleteSuggestions(
  workspaceId: string,
  search: string,
  excludedCategoryIds: readonly string[],
  excludedStorageIds: readonly string[],
  publishPartialResults?: (items: ProductAutocompleteSuggestion[], complete?: boolean) => void,
  waitForInventoryCache = false,
  storageScope?: { storageId: string; requirePositiveStock?: boolean },
  trace?: CrudTraceHandle,
): Promise<ProductAutocompleteSuggestion[]> {
  const normalizedSearch = search.trim().toLocaleLowerCase()
  const storageId = storageScope?.storageId.trim()
  const requirePositiveStock = storageScope?.requirePositiveStock === true
  if (!workspaceId || normalizedSearch.length < 2) return []
  if (localProductWorkspace(workspaceId)) {
    const readLocal = async () => {
      const readPermissions = () => Promise.all([getCurrentStorageAccess(workspaceId), fetchAccessibleServiceIds(workspaceId)])
      const [access, services] = trace
        ? await trace.measure('crudDebugger.stages.productAutocompletePermissions', 'application', readPermissions)
        : await readPermissions()
      if (access.isReady === false) return []
      const scope: CatalogScope = {
        ...catalogScope(access, services), mode: 'autocomplete', storageId, requirePositiveStock, excludedCategoryIds,
        excludedStorageIds: [...new Set([...access.excludedStorageIds, ...excludedStorageIds])].sort(),
        isAdmin: access.isAdmin && !excludedStorageIds.length,
      }
      return queryClient.fetchQuery(localProductQueryOptions(workspaceId, 'autocomplete-search', { normalizedSearch, scope },
        async id => {
          const readSql = () => readSqliteProductAutocomplete(id, normalizedSearch, scope)
          return trace ? trace.measure('crudDebugger.stages.productAutocompleteSql', 'data', readSql) : readSql()
        }))
    }
    return trace ? trace.measure('crudDebugger.stages.productAutocompleteLocal', 'data', readLocal) : readLocal()
  }

  if (isOnline(workspaceId) && !isLocalWorkspaceMode(workspaceId)) {
    const supabase = getSupabaseClientForTable('products')
    const fetchRemote = () => runSupabaseAction('products.autocompleteSearch', () => storageId
      ? supabase.rpc('search_products_for_autocomplete_in_storage', {
        p_workspace_id: workspaceId,
        p_search: search.trim(),
        p_storage_id: storageId,
        p_require_positive_stock: requirePositiveStock,
        p_excluded_category_ids: [...excludedCategoryIds],
        p_excluded_storage_ids: [...excludedStorageIds],
        p_limit: 8,
      })
      : supabase.rpc('search_products_for_autocomplete', {
        p_workspace_id: workspaceId,
        p_search: search.trim(),
        p_excluded_category_ids: [...excludedCategoryIds],
        p_excluded_storage_ids: [...excludedStorageIds],
        p_limit: 8,
      }))
    const response = trace
      ? await trace.measure('crudDebugger.stages.productAutocompleteRemote', 'network', fetchRemote)
      : await fetchRemote()
    const normalizeResponse = async () => {
      if (response.error) throw normalizeSupabaseActionError(response.error)
      const result = response.data as { products?: unknown[]; inventory?: unknown[] } | null
      if (!result || !Array.isArray(result.products)) {
        throw new Error('The product autocomplete response was invalid.')
      }

      const syncedAt = new Date().toISOString()
      const productRows = result.products as Array<Record<string, unknown>>
      const familySupportIds = new Set(productRows.flatMap((row) => (
        row.autocomplete_is_support === true && typeof row.id === 'string' ? [row.id] : []
      )))
      const rawProducts = productRows.map((value) => normalizeRemoteProduct(value, workspaceId, syncedAt))
      const categoryAssignments = await fetchProductCategoryAssignments(workspaceId, rawProducts.map((product) => product.id))
      const products = attachProductCategoryIds(rawProducts, categoryAssignments)
      const inventoryRows = (Array.isArray(result.inventory) ? result.inventory : [])
        .map((value) => normalizeAutocompleteInventory(value, workspaceId, syncedAt))

      if (products.some((product) => product.workspaceId !== workspaceId || !product.id)
        || inventoryRows.some((row) => row.workspaceId !== workspaceId || !row.id)) {
        throw new Error('The product autocomplete returned a record outside the active workspace.')
      }
      return { products, inventoryRows, familySupportIds }
    }
    const { products, inventoryRows, familySupportIds } = trace
      ? await trace.measure('crudDebugger.stages.productResponse', 'response', normalizeResponse)
      : await normalizeResponse()

    const inventoryCacheFailure: { current: { error: unknown } | null } = { current: null }
    const cacheInventoryPromise = (async () => {
      if (!inventoryRows.length) return
      const cachedInventory = await db.inventory.bulkGet(inventoryRows.map((row) => row.id))
      const inventoryToCache = inventoryRows.filter((_, index) => {
        const cached = cachedInventory[index]
        return cached?.syncStatus !== 'pending' && cached?.syncStatus !== 'conflict'
      })
      if (inventoryToCache.length) await db.inventory.bulkPut(inventoryToCache)
    })().catch((error: unknown) => {
      inventoryCacheFailure.current = { error }
      console.error('[Products] Failed to cache autocomplete inventory:', error)
    })
    const localPendingProductsPromise = readLocalProductAutocompleteSuggestions(
      workspaceId,
      normalizedSearch,
      excludedCategoryIds,
      8,
      true,
      storageId,
      requirePositiveStock,
    ).then((suggestions) => suggestions.filter((product) => !isService(product)))
    const remoteProducts = products.filter((product) => (
      familySupportIds.has(product.id)
      || String(product.name ?? '').toLocaleLowerCase().includes(normalizedSearch)
      || String(product.sku ?? '').toLocaleLowerCase().includes(normalizedSearch)
    ))
    // Cloud results are already authorized and usable. Let the picker render
    // them while Dexie cache reads and writes run in the background; restricted
    // members still wait for inventory to be cached before access filtering.
    if (!waitForInventoryCache && remoteProducts.length > 0) {
      publishPartialResults?.(remoteProducts, true)
    }

    const cachedProducts = await db.products.bulkGet(products.map((product) => product.id))
    const productsToCache = products.filter((_, index) => {
      const cached = cachedProducts[index]
      return cached?.syncStatus !== 'pending' && cached?.syncStatus !== 'conflict'
    })
    const cacheProductsPromise = productsToCache.length
      ? db.products.bulkPut(productsToCache)
      : Promise.resolve()
    const cacheProductsHandledPromise = cacheProductsPromise.catch((error: unknown) => {
      console.error('[Products] Failed to cache autocomplete products:', error)
    })
    const normalizedProducts = products.map((product, index) => {
      const cached = cachedProducts[index]
      const candidate = cached?.syncStatus === 'pending' || cached?.syncStatus === 'conflict'
        ? cached
        : product
      const stillMatches = familySupportIds.has(candidate.id)
        || String(candidate.name ?? '').toLocaleLowerCase().includes(normalizedSearch)
        || String(candidate.sku ?? '').toLocaleLowerCase().includes(normalizedSearch)
      return stillMatches ? candidate : null
    }).filter((product): product is ProductAutocompleteSuggestion => product !== null)

    if (waitForInventoryCache) {
      await cacheInventoryPromise
      if (inventoryCacheFailure.current) throw inventoryCacheFailure.current.error
    }
    if (normalizedProducts.length > 0) {
      publishPartialResults?.(normalizedProducts, true)
    }
    void cacheProductsHandledPromise

    const localPendingProducts = await localPendingProductsPromise

    const mergedProducts = [...localPendingProducts]
    const mergedIndexes = new Map(mergedProducts.map((product, index) => [product.id, index]))
    for (const product of normalizedProducts) {
      const existingIndex = mergedIndexes.get(product.id)
      if (existingIndex === undefined) {
        mergedIndexes.set(product.id, mergedProducts.length)
        mergedProducts.push(product)
      } else {
        mergedProducts[existingIndex] = product
      }
    }
    return mergedProducts.slice(0, 16)
  }

  const readCache = async () => {
    if (!isOnline(workspaceId)) {
      await ensureHybridProductCacheHydrated(workspaceId).catch((error) => {
        console.error('[Products] Could not load the last verified Hybrid product cache:', error)
      })
    }
    const suggestions = await readLocalProductAutocompleteSuggestions(
      workspaceId,
      normalizedSearch,
      excludedCategoryIds,
      8,
      false,
      storageId,
      requirePositiveStock,
    )
    const accessibleServiceIds = await fetchAccessibleServiceIds(workspaceId)
    return accessibleServiceIds === null
      ? suggestions
      : suggestions.filter((product) => !isService(product) || accessibleServiceIds.has(product.id))
  }
  return trace ? trace.measure('crudDebugger.stages.productAutocompleteCache', 'data', readCache) : readCache()
}

async function readProductCatalogPage(query: ProductCatalogPageQuery, trace?: CrudTraceHandle): Promise<ProductCatalogPage> {
  const workspaceId = query.workspaceId
  if (!workspaceId) return EMPTY_PAGE

  const fetchStartedAt = new Date().toISOString()
  const fetchRemotePage = () => runSupabaseAction('products.catalogPage', () =>
    getSupabaseClientForTable('products').rpc('get_products_catalog_page', {
      p_search: query.search.trim(),
      p_catalog_type: query.catalogType,
      p_category_ids: query.categoryIds,
      p_storage_ids: query.storageIds,
      p_stock_storage_ids: query.stockStorageIds,
      p_currencies: query.currencies.map((currency) => currency.toLowerCase()),
      p_min_price: parseOptionalNumber(query.minPrice),
      p_max_price: parseOptionalNumber(query.maxPrice),
      p_min_stock: parseOptionalNumber(query.minStock),
      p_max_stock: parseOptionalNumber(query.maxStock),
      p_reservation_status: query.reservationStatus ?? 'all',
      p_sort: query.sort,
      p_page: query.page,
      p_page_size: query.pageSize
    })
  )
  const response = trace
    ? await trace.measure('crudDebugger.stages.productRemote', 'network', fetchRemotePage, 'crudDebugger.details.supabaseRoundTrip')
    : await fetchRemotePage()

  const normalizeResponse = () => {
    if (response.error) throw normalizeSupabaseActionError(response.error)
    const result = response.data as {
      products?: unknown[]
      inventory?: unknown[]
      product_storage_assignments?: unknown[]
      matched_product_ids?: unknown[]
      available_currencies?: unknown[]
      has_multi_storage_stock?: unknown
      total_count?: number | string
      family_count?: number | string
      page_count?: number | string
    } | null
    if (!result || !Array.isArray(result.products)) {
      throw new Error('The product catalog page response was invalid.')
    }

    const syncedAt = new Date().toISOString()
    const products = result.products.map((row) => normalizeRemoteProduct(row, workspaceId, syncedAt))
    const inventoryRows = (Array.isArray(result.inventory) ? result.inventory : []).map((value) => {
      const inventory = toCamelCase(value as Record<string, unknown>) as unknown as Inventory
      inventory.workspaceId = workspaceId
      inventory.syncStatus = 'synced'
      inventory.lastSyncedAt = syncedAt
      inventory.isDeleted = false
      inventory.quantity = Number(inventory.quantity ?? 0)
      return inventory
    })
    const assignmentRows = (Array.isArray(result.product_storage_assignments)
      ? result.product_storage_assignments
      : []).map((value) => {
      const assignment = toCamelCase(value as Record<string, unknown>) as unknown as ProductStorageAssignment
      assignment.workspaceId = workspaceId
      assignment.syncStatus = 'synced'
      assignment.lastSyncedAt = syncedAt
      assignment.isDeleted = false
      return assignment
    })
    if (products.some((product) => product.workspaceId !== workspaceId || !product.id)) {
      throw new Error('The product catalog page returned a product outside the active workspace.')
    }
    if (inventoryRows.some((row) => row.workspaceId !== workspaceId || !row.id)) {
      throw new Error('The product catalog page returned inventory outside the active workspace.')
    }
    if (assignmentRows.some((row) => row.workspaceId !== workspaceId || !row.id)) {
      throw new Error('The product catalog page returned storage assignments outside the active workspace.')
    }
    return { result, products, inventoryRows, assignmentRows }
  }
  const normalizedResult = trace
    ? await trace.measure('crudDebugger.stages.productResponse', 'response', normalizeResponse)
    : normalizeResponse()
  const categoryAssignments = await fetchProductCategoryAssignments(
    workspaceId,
    normalizedResult.products.map((product) => product.id),
  )
  const products = attachProductCategoryIds(normalizedResult.products, categoryAssignments)
  const { result, inventoryRows, assignmentRows } = normalizedResult

  // Keep rows that the user has browsed available to detail forms and offline
  // reads without reconciling or deleting the rest of the local catalog.
  const syncDexieCache = async () => {
    if (products.length > 0) {
      const existingRows = await db.products.bulkGet(products.map((product) => product.id))
      const rowsToCache = products.filter((product, index) => {
        const existing = existingRows[index]
        if (!existing || existing.syncStatus !== 'synced') return !existing

        const localUpdatedAt = Date.parse(existing.updatedAt || '')
        const remoteUpdatedAt = Date.parse(product.updatedAt || '')
        const localChangedDuringFetch = Number.isFinite(localUpdatedAt)
          && localUpdatedAt > Date.parse(fetchStartedAt)
        const localIsNewer = Number.isFinite(localUpdatedAt)
          && Number.isFinite(remoteUpdatedAt)
          && localUpdatedAt > remoteUpdatedAt
        return !localChangedDuringFetch && !localIsNewer
      })
      if (rowsToCache.length > 0) await db.products.bulkPut(rowsToCache)
    }
    if (inventoryRows.length > 0) {
      const existingRows = await db.inventory.bulkGet(inventoryRows.map((row) => row.id))
      const rowsToCache = inventoryRows.filter((row, index) => {
        const existing = existingRows[index]
        if (!existing || existing.syncStatus !== 'synced') return !existing

        const localUpdatedAt = Date.parse(existing.updatedAt || '')
        const remoteUpdatedAt = Date.parse(row.updatedAt || '')
        const localChangedDuringFetch = Number.isFinite(localUpdatedAt)
          && localUpdatedAt > Date.parse(fetchStartedAt)
        const localIsNewer = Number.isFinite(localUpdatedAt)
          && Number.isFinite(remoteUpdatedAt)
          && localUpdatedAt > remoteUpdatedAt
        return !localChangedDuringFetch && !localIsNewer
      })
      if (rowsToCache.length > 0) await db.inventory.bulkPut(rowsToCache)
    }
    if (assignmentRows.length > 0) {
      const existingRows = await db.product_storage_assignments.bulkGet(assignmentRows.map((row) => row.id))
      const rowsToCache = assignmentRows.filter((row, index) => {
        const existing = existingRows[index]
        if (!existing || existing.syncStatus !== 'synced') return !existing
        const localUpdatedAt = Date.parse(existing.updatedAt || '')
        const remoteUpdatedAt = Date.parse(row.updatedAt || '')
        const localChangedDuringFetch = Number.isFinite(localUpdatedAt)
          && localUpdatedAt > Date.parse(fetchStartedAt)
        const localIsNewer = Number.isFinite(localUpdatedAt)
          && Number.isFinite(remoteUpdatedAt)
          && localUpdatedAt > remoteUpdatedAt
        return !localChangedDuringFetch && !localIsNewer
      })
      if (rowsToCache.length > 0) await db.product_storage_assignments.bulkPut(rowsToCache)
    }
  }
  if (trace) await trace.measure('crudDebugger.stages.productCacheSync', 'data', syncDexieCache)
  else await syncDexieCache()

  return {
    products,
    inventoryRows,
    assignmentRows,
    matchedProductIds: Array.isArray(result.matched_product_ids)
      ? result.matched_product_ids.filter((id): id is string => typeof id === 'string')
      : [],
    availableCurrencies: normalizeCatalogCurrencies(result.available_currencies),
    hasMultiStorageStock: result.has_multi_storage_stock === true,
    totalCount: Number(result.total_count) || 0,
    familyCount: Number(result.family_count) || 0,
    pageCount: Math.max(1, Number(result.page_count) || 1)
  }
}

async function loadProductCatalogPage(query: ProductCatalogPageQuery, trace?: CrudTraceHandle): Promise<ProductCatalogPage> {
  if (!query.workspaceId) return EMPTY_PAGE

  const operationId = generateId()
  startWorkspaceDataHydration(query.workspaceId, 'supabase', 'products', operationId)
  try {
    const result = await readProductCatalogPage(query, trace)
    updateWorkspaceDataHydrationProgress(
      query.workspaceId,
      'supabase',
      'products',
      result.products.length,
      operationId
    )
    const completedAt = new Date().toISOString()
    recordWorkspaceDataFetch(query.workspaceId, 'supabase', completedAt, 'products')
    completeWorkspaceDataHydration(query.workspaceId, 'supabase', 'products', completedAt, operationId)
    return result
  } catch (error) {
    failWorkspaceDataHydration(query.workspaceId, 'supabase', 'products', undefined, operationId)
    throw error
  }
}

export function fetchProductCatalogPage(query: ProductCatalogPageQuery): Promise<ProductCatalogPage> {
  if (!query.workspaceId) return loadProductCatalogPage(query)

  if (localProductWorkspace(query.workspaceId)) {
    if (query.localScope) return readSqliteCatalog(query, query.localScope)
    return Promise.all([getCurrentStorageAccess(query.workspaceId), fetchAccessibleServiceIds(query.workspaceId)])
      .then(([access, ids]) => access.isReady === false ? EMPTY_PAGE : readSqliteCatalog(query, catalogScope(access, ids)))
  }

  // StrictMode can replay the catalog effect in development. Share the active
  // request for the same page so the replay does not issue another RPC. Keep
  // refreshKey in the key so an explicit refresh can supersede an older read.
  const requestKey = JSON.stringify({ ...query, enabled: undefined })
  const pendingRequest = pendingProductCatalogPageRequests.get(requestKey)
  if (pendingRequest) return pendingRequest

  const request = isCrudDebuggerEnabled()
    ? runCrudOperation({ action: 'read', entityKey: 'product', workspaceId: query.workspaceId }, (trace) => (
        loadProductCatalogPage(query, trace)
      ))
    : loadProductCatalogPage(query)
  pendingProductCatalogPageRequests.set(requestKey, request)
  void request.then(
    () => {
      if (pendingProductCatalogPageRequests.get(requestKey) === request) {
        pendingProductCatalogPageRequests.delete(requestKey)
      }
    },
    () => {
      if (pendingProductCatalogPageRequests.get(requestKey) === request) {
        pendingProductCatalogPageRequests.delete(requestKey)
      }
    }
  )
  return request
}

async function fetchAllProductCatalogData(
  query: Omit<ProductCatalogPageQuery, 'page' | 'pageSize' | 'enabled'>,
  includeInventory: boolean
) {
  const pageSize = 100
  const firstPage = await fetchProductCatalogPage({ ...query, page: 1, pageSize })
  const productsById = new Map<string, Product>()
  const inventoryById = new Map<string, Inventory>()
  const collectMatches = (result: ProductCatalogPage) => {
    const matchedIds = new Set(result.matchedProductIds)
    for (const product of result.products) {
      if (matchedIds.has(product.id)) productsById.set(product.id, product)
    }
    if (includeInventory) {
      for (const row of result.inventoryRows) {
        if (matchedIds.has(row.productId)) inventoryById.set(row.id, row)
      }
    }
  }

  collectMatches(firstPage)
  for (let page = 2; page <= firstPage.pageCount; page += 1) {
    collectMatches(await fetchProductCatalogPage({ ...query, page, pageSize }))
  }

  return {
    products: Array.from(productsById.values()),
    inventoryRows: Array.from(inventoryById.values())
  }
}

export async function fetchAllProductCatalogMatches(
  query: Omit<ProductCatalogPageQuery, 'page' | 'pageSize' | 'enabled'>
) {
  return (await fetchAllProductCatalogData(query, false)).products
}

export async function fetchAllProductCatalogMatchesWithInventory(
  query: Omit<ProductCatalogPageQuery, 'page' | 'pageSize' | 'enabled'>
) {
  return fetchAllProductCatalogData(query, true)
}

export function useProductCatalogPage(query: ProductCatalogPageQuery) {
  const local = localProductWorkspace(query.workspaceId)
  const { enabled, refreshKey: _refreshKey, ...criteria } = query
  const sqlitePage = useLocalProductQuery(query.workspaceId, 'catalog', criteria,
    () => fetchProductCatalogPage(query), !!enabled)
  const [page, setPage] = useState<ProductCatalogPage>(EMPTY_PAGE)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [loadedQueryKey, setLoadedQueryKey] = useState('')
  const queryKey = useMemo(() => JSON.stringify(query), [query])
  const request = useMemo(() => JSON.parse(queryKey) as ProductCatalogPageQuery, [queryKey])

  useEffect(() => {
    if (local || !request.enabled || !request.workspaceId) {
      setIsLoading(false)
      setError(null)
      return
    }

    let cancelled = false
    setIsLoading(true)
    setError(null)
    void fetchProductCatalogPage(request)
      .then((result) => {
        if (!cancelled) {
          setPage(result)
          setLoadedQueryKey(queryKey)
        }
      })
      .catch((loadError) => {
        if (!cancelled) setError(loadError)
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })

    return () => {
      cancelled = true
    }
    // request is stable across renders with the same serialized query.
  }, [queryKey, request, local])

  if (local) return {
    ...(sqlitePage.data ?? EMPTY_PAGE), error: sqlitePage.error, isLoading: !!enabled && sqlitePage.isPending,
    isReady: sqlitePage.isSuccess,
  }
  return { ...page, isLoading, error, isReady: loadedQueryKey === queryKey }
}

const EMPTY_RESERVED_PRODUCT_IDS: ReadonlySet<string> = new Set<string>()

/** Reactive local reservation filter, scoped to visible storages and pending orders. */
export function useLocalReservedProductIds(
  workspaceId: string | undefined,
  enabled: boolean,
  isAdmin: boolean,
  excludedStorageIds: ReadonlySet<string>,
) {
  const excludedStorageIdsKey = useMemo(
    () => Array.from(excludedStorageIds).sort().join('\u0000'),
    [excludedStorageIds]
  )
  const excludedStorageIdSet = useMemo(
    () => new Set(excludedStorageIdsKey ? excludedStorageIdsKey.split('\u0000') : []),
    [excludedStorageIdsKey]
  )

  const result = useOrderReadState<ReadonlySet<string>>(workspaceId, 'reserved-product-ids', async () => {
    if (!enabled || !workspaceId) return EMPTY_RESERVED_PRODUCT_IDS

    const candidateProductIds = new Set<string>()
    const collect = (order: import('./models').SalesOrder) => {
        if (order.isDeleted) return
        for (const item of order.items ?? []) {
          const storageId = item.storageId || order.sourceStorageId
          if (!storageId || (!isAdmin && excludedStorageIdSet.has(storageId))) continue
          if (item.productId && getOrderLineInventoryQuantity(item) > 0) candidateProductIds.add(item.productId)
        }
    }
    if (localOrderWorkspace(workspaceId)) {
      for await (const order of scanLocalOrders('sales_orders', workspaceId, undefined, undefined, undefined,
        { workspaceId, orderType: 'sales', status: 'pending', page: 1, pageSize: 250 })) collect(order as import('./models').SalesOrder)
    } else await db.sales_orders.where('[workspaceId+status]').equals([workspaceId, 'pending']).each(collect)
    if (candidateProductIds.size === 0) return EMPTY_RESERVED_PRODUCT_IDS

    const products = await productRowsById(db.products, Array.from(candidateProductIds), workspaceId)
    return new Set(products
      .filter((product) => product?.workspaceId === workspaceId && !product.isDeleted && !isService(product))
      .map((product) => product!.id))
  }, [enabled, excludedStorageIdsKey, isAdmin, workspaceId])
  return result.data ?? EMPTY_RESERVED_PRODUCT_IDS
}

export function useServicesCatalogPage(
  query: ServicesCatalogPageQuery,
  categories: readonly Pick<Category, 'id' | 'name'>[] = []
) {
  const [remotePage, setRemotePage] = useState<ServicesCatalogPage>(EMPTY_SERVICES_PAGE)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [settledQueryKey, setSettledQueryKey] = useState('')
  const queryKey = useMemo(() => JSON.stringify(query), [query])
  const request = useMemo(() => JSON.parse(queryKey) as ServicesCatalogPageQuery, [queryKey])
  const serviceAccess = useServiceAccessIds(request.workspaceId)
  const categoryKey = useMemo(
    () => JSON.stringify(categories.map(({ id, name }) => [id, name])),
    [categories]
  )
  const categoryNameById = useMemo(
    () => new Map<string, string>(JSON.parse(categoryKey) as Array<[string, string]>),
    [categoryKey]
  )

  const local = localProductWorkspace(request.workspaceId)
  const serviceScope: CatalogScope = { mode: 'services', isAdmin: true, excludedStorageIds: [],
    serviceIds: serviceAccess.ids ? [...serviceAccess.ids].sort() : null }
  const sqlitePage = useLocalProductQuery(request.workspaceId, 'services', {
    search: request.search, page: request.page, pageSize: request.pageSize, serviceScope,
  }, id => readSqliteCatalog({ ...catalogDefaults(id), catalogType: 'services',
    search: request.search, page: request.page, pageSize: request.pageSize }, serviceScope), serviceAccess.isReady)
  const localPage = useLiveQuery(
    () => local || request.enabled || !serviceAccess.isReady
      ? undefined
      : readLocalServicesPage(request, categoryNameById, serviceAccess.ids),
    [queryKey, categoryKey, serviceAccess.ids, serviceAccess.isReady]
  )

  useEffect(() => {
    if (local || !request.enabled || !request.workspaceId) {
      setIsLoading(false)
      setError(null)
      return
    }

    let cancelled = false
    setIsLoading(true)
    setError(null)
    void fetchRemoteServicesPage(request)
      .then((result) => {
        if (!cancelled) {
          setRemotePage(result)
          setSettledQueryKey(queryKey)
        }
      })
      .catch((loadError) => {
        if (!cancelled) {
          setError(loadError)
          setSettledQueryKey(queryKey)
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [queryKey, request, local])

  if (local) return {
    services: sqlitePage.data?.products ?? [], totalCount: sqlitePage.data?.totalCount ?? 0,
    pageCount: sqlitePage.data?.pageCount ?? 1, isLoading: sqlitePage.isPending, error: sqlitePage.error,
    isReady: sqlitePage.isSuccess,
  }
  const remoteIsReady = settledQueryKey === queryKey
  if (request.enabled) {
    return {
      services: remoteIsReady && !error ? remotePage.services : [],
      totalCount: remoteIsReady && !error ? remotePage.totalCount : 0,
      pageCount: remoteIsReady && !error ? remotePage.pageCount : 1,
      isLoading: Boolean(request.workspaceId && (isLoading || !remoteIsReady)),
      error: remoteIsReady ? error : null,
      isReady: !request.workspaceId || remoteIsReady
    }
  }

  return {
    services: localPage?.services ?? [],
    totalCount: localPage?.totalCount ?? 0,
    pageCount: localPage?.pageCount ?? 1,
    isLoading: Boolean(request.workspaceId && localPage === undefined),
    error: null,
    isReady: !request.workspaceId || localPage !== undefined
  }
}
