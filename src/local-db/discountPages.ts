import { catalogScope, productCatalogSource } from './productCatalogSqlite'
import { sqlitePage } from './productStockSqlite'
import { localProductWorkspace, ProductSql, productPayload, productRowsById, sqliteProductRows } from './productSqlite'
import { useEffect, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { useAuth } from '@/auth'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { getSupabaseClientForTable } from '@/lib/supabaseSchema'
import { normalizeSupabaseActionError, runSupabaseAction } from '@/lib/supabaseRequest'
import { toCamelCase } from '@/lib/utils'
import { queryKeys } from '@/query/queryKeys'
import { queryClient as sharedQueryClient } from '@/query/queryClient'
import { cancelWorkspaceDataHydration, completeWorkspaceDataHydration, failWorkspaceDataHydration,
  recordWorkspaceDataFetch, startWorkspaceDataHydration, updateWorkspaceDataHydrationProgress } from '@/workspace/workspaceDataFreshness'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'
import { canAccessStorage, filterProductsByStorageAccess, type StorageAccess } from './storagePermissions'
import { getProductStorageAssignments } from './productStorageAssignments'
import { useServiceAccessIds } from './serviceAccess'

import { db } from './database'
import { useStorageAccess } from './storagePermissions'
import type { Category, CategoryDiscount, Inventory, Product, ProductCategoryAssignment, ProductDiscount } from './models'

export type DiscountListKind = 'products' | 'categories'
export type DiscountListRecord = ProductDiscount | CategoryDiscount

export interface DiscountPageQuery {
  workspaceId: string
  kind: DiscountListKind
  page: number
  pageSize: number
  search: string
}

export interface DiscountPageItem {
  discount: DiscountListRecord
  product?: Product
  category?: Category
  stockTotal: number
  categoryProductCount: number
  hasEligibleStock: boolean
}

export interface DiscountPage {
  items: DiscountPageItem[]
  totalCount: number
  coveredProductCount: number
}

const DISCOUNT_PAGE_TABLES = ['product_discounts', 'category_discounts', 'products', 'categories', 'product_categories', 'inventory'] as const
const TARGET_SCAN_BATCH_SIZE = 200

function chunk<T>(values: T[], size = TARGET_SCAN_BATCH_SIZE) {
  const result: T[][] = []
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size))
  return result
}

async function findLocalSearchTargets(workspaceId: string, kind: DiscountListKind, search: string) {
  const normalized = search.trim().toLocaleLowerCase()
  const productIds = new Set<string>()
  const categoryIds = new Set<string>()
  if (!normalized) return { productIds, categoryIds }

  if (kind === 'products') {
    await db.products.where('workspaceId').equals(workspaceId).each((product) => {
      if (product.isDeleted) return
      if ([product.name, product.sku].some((value) => value?.toLocaleLowerCase().includes(normalized))) productIds.add(product.id)
    })
  }

  await db.categories.where('workspaceId').equals(workspaceId).each((category) => {
    if (!category.isDeleted && category.name.toLocaleLowerCase().includes(normalized)) categoryIds.add(category.id)
  })

  if (kind === 'products' && categoryIds.size) {
    const categoryKeys = [...categoryIds].map((categoryId) => [workspaceId, categoryId])
    for (const ids of chunk(categoryKeys)) {
      await db.product_categories.where('[workspaceId+categoryId]').anyOf(ids).each((assignment) => {
        if (!assignment.isDeleted) productIds.add(assignment.productId)
      })
    }
  }

  return { productIds, categoryIds }
}

async function findVisibleLocalProductIds(
  workspaceId: string,
  productIds: readonly string[],
  storageAccess: StorageAccess,
  allowedServiceIds: ReadonlySet<string> | null,
) {
  const visibleProductIds = new Set<string>()
  for (const ids of chunk([...new Set(productIds)])) {
    const products = (await db.products.bulkGet(ids)).filter((product): product is Product => (
      !!product && product.workspaceId === workspaceId && !product.isDeleted
    ))
    if (storageAccess.isAdmin) {
      for (const product of products) visibleProductIds.add(product.id)
      continue
    }
    const keys = products.map((product) => [workspaceId, product.id])
    const [inventoryRows, storageAssignments] = await Promise.all([
      keys.length
        ? db.inventory.where('[workspaceId+productId]').anyOf(keys).and((row) => !row.isDeleted).toArray()
        : Promise.resolve([] as Inventory[]),
      getProductStorageAssignments(workspaceId, products.map((product) => product.id)),
    ])
    const storageVisibleProducts = filterProductsByStorageAccess(products, inventoryRows, storageAccess, storageAssignments)
    for (const product of storageVisibleProducts) {
      if (product.isService && allowedServiceIds !== null && !allowedServiceIds.has(product.id)) continue
      visibleProductIds.add(product.id)
    }
  }
  return visibleProductIds
}

async function readSqliteDiscountPage(
  query: DiscountPageQuery, storageAccess: StorageAccess, allowedServiceIds: ReadonlySet<string> | null,
): Promise<DiscountPage> {
  const { workspaceId, kind } = query
  const sql = new ProductSql()
  const { source, active } = productCatalogSource(workspaceId, catalogScope(storageAccess, allowedServiceIds), sql)
  const product = kind === 'products'
  const target = product ? 'productId' : 'categoryId'
  const search = sql.bind(query.search.trim().toLowerCase())
  const relation = product ? 'permitted' : `(SELECT entity_id id,json_extract(payload,'$.name') name
    FROM local_entities WHERE ${active('categories')})`
  const page = await sqlitePage<{payload: string; entity_id: string; targetId: string}>(workspaceId, sql,
    `WITH ${source}, discounts AS (
        SELECT entity_id,payload,json_extract(payload,'$.${target}') targetId,json_extract(payload,'$.updatedAt') updated
        FROM local_entities WHERE ${active(product ? 'product_discounts' : 'category_discounts')}
      )
      SELECT d.* FROM discounts d ${product ? 'JOIN' : 'LEFT JOIN'} ${relation} t ON t.id=d.targetId
      WHERE ${search}='' OR instr(lower(t.name),${search}) OR instr(lower(json_extract(d.payload,'$.discountType')),${search})
        ${product ? `OR instr(lower(t.sku),${search}) OR t.id IN (
          SELECT pid FROM categories WHERE cid IN (SELECT entity_id FROM local_entities
            WHERE ${active('categories')} AND instr(lower(json_extract(payload,'$.name')),${search})))` : ''}`,
    'updated DESC,entity_id DESC',query)
  const ids = page.rows.map(row => row.targetId)
  const products = product ? await productRowsById(db.products, ids, workspaceId) : []
  const categories = product ? [] : await productRowsById(db.categories, ids, workspaceId)
  const related = product ? [] : await sqliteProductRows(workspaceId, db.product_categories, { categoryId: ids, isDeleted: false })
  const productIds = product ? ids : [...new Set(related.map(row => row.productId))]
  const [inventory, assignments, candidates] = await Promise.all([
    sqliteProductRows(workspaceId, db.inventory, { productId: productIds, isDeleted: false }),
    getProductStorageAssignments(workspaceId, productIds),
    product ? products : await productRowsById(db.products, productIds, workspaceId),
  ])
  const visible = new Map(filterProductsByStorageAccess(
    candidates.filter((row): row is Product => !!row && !row.isDeleted
      && (!row.isService || allowedServiceIds === null || allowedServiceIds.has(row.id))),
    inventory,storageAccess,assignments).map(row => [row.id,row]))
  const totals = new Map<string,number>()
  for (const row of inventory) if (canAccessStorage(row.storageId,storageAccess)) {
    totals.set(row.productId,(totals.get(row.productId) ?? 0) + Number(row.quantity))
  }
  const items = page.rows.map(({payload,entity_id,targetId},index) => {
    const discount = productPayload<DiscountListRecord>(payload,workspaceId,entity_id)
    const categoryIds = related.filter(r => r.categoryId === targetId && visible.has(r.productId)).map(r => r.productId)
    const threshold = (discount as CategoryDiscount).minStockThreshold
    return { discount, product: product ? visible.get(targetId) : undefined, category: categories[index],
      stockTotal: product ? totals.get(targetId) ?? 0 : 0, categoryProductCount: categoryIds.length,
      hasEligibleStock: product || threshold == null || categoryIds.some(id => (totals.get(id) ?? 0) >= threshold) }
  })
  return { items, totalCount:page.totalCount, coveredProductCount: product ? 0 : visible.size }
}

async function readLocalDiscountPage(
  query: DiscountPageQuery,
  storageAccess: StorageAccess,
  allowedServiceIds: ReadonlySet<string> | null,
): Promise<DiscountPage> {
  const table = query.kind === 'products' ? db.product_discounts : db.category_discounts
  const targetField = query.kind === 'products' ? 'productId' : 'categoryId'
  const search = query.search.trim().toLocaleLowerCase()
  const targets = await findLocalSearchTargets(query.workspaceId, query.kind, search)
  const offset = (Math.max(1, query.page) - 1) * query.pageSize
  const source: any = table.where('[workspaceId+updatedAt+id]')
    .between([query.workspaceId, '', ''], [query.workspaceId, '\uffff', '\uffff'])
  const matchesSearch = (record: DiscountListRecord) => {
    const isPendingRemoval = record.isDeleted && record.syncStatus !== 'synced'
    if (record.isDeleted && !isPendingRemoval) return false
    if (search) {
      const targetMatches = query.kind === 'products'
        ? targets.productIds.has((record as ProductDiscount).productId)
        : targets.categoryIds.has((record as CategoryDiscount).categoryId)
      if (!targetMatches && !record.discountType.toLocaleLowerCase().includes(search)) return false
    }
    return true
  }
  let visibleProductIds: Set<string> | undefined
  if (query.kind === 'products') {
    const candidateProductIds = new Set<string>()
    await source.filter(matchesSearch).each((record: DiscountListRecord) => candidateProductIds.add((record as ProductDiscount).productId))
    visibleProductIds = await findVisibleLocalProductIds(
      query.workspaceId,
      [...candidateProductIds],
      storageAccess,
      allowedServiceIds,
    )
  }
  const matches = (record: DiscountListRecord) => matchesSearch(record)
    && (query.kind !== 'products' || visibleProductIds?.has((record as ProductDiscount).productId) === true)
  const totalCount = await source.filter(matches).count()
  const discounts = await source.filter(matches).reverse().offset(offset).limit(query.pageSize).toArray() as DiscountListRecord[]
  const pageTargetIds = [...new Set(discounts.map((record) => String((record as unknown as Record<string, unknown>)[targetField] ?? '')).filter(Boolean))]
  const productsById = new Map<string, Product>()
  const categoriesById = new Map<string, Category>()
  const assignmentsByCategory = new Map<string, ProductCategoryAssignment[]>()
  const inventoryTotals = new Map<string, number>()

  if (query.kind === 'products') {
    const products = await db.products.bulkGet(pageTargetIds)
    for (const product of products) {
      if (product?.workspaceId === query.workspaceId && !product.isDeleted) productsById.set(product.id, product)
    }
  } else {
    const categories = await db.categories.bulkGet(pageTargetIds)
    for (const category of categories) {
      if (category?.workspaceId === query.workspaceId && !category.isDeleted) categoriesById.set(category.id, category)
    }
    const categoryKeys = pageTargetIds.map((categoryId) => [query.workspaceId, categoryId])
    for (const ids of chunk(categoryKeys)) {
      await db.product_categories.where('[workspaceId+categoryId]').anyOf(ids).each((assignment) => {
        if (!assignment.isDeleted) {
          const values = assignmentsByCategory.get(assignment.categoryId) ?? []
          values.push(assignment)
          assignmentsByCategory.set(assignment.categoryId, values)
        }
      })
    }
    const relatedProductIds = [...new Set([...assignmentsByCategory.values()].flat().map((assignment) => assignment.productId))]
    for (const ids of chunk(relatedProductIds)) {
      const relatedProducts = await db.products.bulkGet(ids)
      for (const product of relatedProducts) {
        if (product?.workspaceId === query.workspaceId && !product.isDeleted) productsById.set(product.id, product)
      }
    }
    const visibleRelatedProductIds = await findVisibleLocalProductIds(
      query.workspaceId,
      relatedProductIds,
      storageAccess,
      allowedServiceIds,
    )
    for (const productId of [...productsById.keys()]) {
      if (!visibleRelatedProductIds.has(productId)) productsById.delete(productId)
    }
  }

  const inventoryProductIds = query.kind === 'products'
    ? pageTargetIds
    : [...productsById.keys()]
  const inventoryKeys = inventoryProductIds.map((productId) => [query.workspaceId, productId])
  for (const keys of chunk(inventoryKeys)) {
    await db.inventory.where('[workspaceId+productId]').anyOf(keys).each((inventory: Inventory) => {
      if (!inventory.isDeleted && canAccessStorage(inventory.storageId, storageAccess)) {
        inventoryTotals.set(inventory.productId, (inventoryTotals.get(inventory.productId) ?? 0) + (Number(inventory.quantity) || 0))
      }
    })
  }

  const items = discounts.map((discount): DiscountPageItem => {
    if (query.kind === 'products') {
      const productDiscount = discount as ProductDiscount
      return {
        discount: productDiscount,
        product: productsById.get(productDiscount.productId),
        stockTotal: inventoryTotals.get(productDiscount.productId) ?? 0,
        categoryProductCount: 0,
        hasEligibleStock: true,
      }
    }
    const categoryDiscount = discount as CategoryDiscount
    const relatedProductIds = new Set((assignmentsByCategory.get(categoryDiscount.categoryId) ?? [])
      .map((assignment) => assignment.productId))
    const relatedProducts = [...relatedProductIds]
      .map((productId) => productsById.get(productId))
      .filter((product): product is Product => !!product)
    const threshold = categoryDiscount.minStockThreshold
    return {
      discount: categoryDiscount,
      category: categoriesById.get(categoryDiscount.categoryId),
      stockTotal: 0,
      categoryProductCount: relatedProducts.length,
      hasEligibleStock: threshold == null || relatedProducts.some((product) => (inventoryTotals.get(product.id) ?? 0) >= threshold),
    }
  })

  const coveredProductIds = new Set<string>()
  if (query.kind === 'categories') {
    for (const assignments of assignmentsByCategory.values()) {
      for (const assignment of assignments) {
        if (productsById.has(assignment.productId)) coveredProductIds.add(assignment.productId)
      }
    }
  }

  return { items, totalCount, coveredProductCount: coveredProductIds.size }
}

async function readAndRecordLocalDiscountPage(
  query: DiscountPageQuery,
  storageAccess: StorageAccess,
  allowedServiceIds: ReadonlySet<string> | null,
) {
  const operationId = crypto.randomUUID()
  for (const table of DISCOUNT_PAGE_TABLES) startWorkspaceDataHydration(query.workspaceId, 'local', table, operationId)
  try {
    const page = localProductWorkspace(query.workspaceId)
      ? await readSqliteDiscountPage(query, storageAccess, allowedServiceIds)
      : await readLocalDiscountPage(query, storageAccess, allowedServiceIds)
    const fetchedAt = new Date().toISOString()
    for (const table of DISCOUNT_PAGE_TABLES) {
      updateWorkspaceDataHydrationProgress(query.workspaceId, 'local', table, page.items.length, operationId)
      recordWorkspaceDataFetch(query.workspaceId, 'local', fetchedAt, table)
      completeWorkspaceDataHydration(query.workspaceId, 'local', table, undefined, operationId)
    }
    return page
  } catch (error) {
    for (const table of DISCOUNT_PAGE_TABLES) {
      failWorkspaceDataHydration(query.workspaceId, 'local', table, undefined, operationId)
    }
    throw error
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid discount page response')
  return value as Record<string, unknown>
}

function normalizePage(rawValue: unknown, query: DiscountPageQuery): DiscountPage {
  const raw = toCamelCase(asRecord(rawValue))
  const totalCount = Number(raw.totalCount)
  const coveredProductCount = Number(raw.coveredProductCount)
  if (
    !Array.isArray(raw.items)
    || !Number.isSafeInteger(totalCount)
    || totalCount < 0
    || !Number.isSafeInteger(coveredProductCount)
    || coveredProductCount < 0
    || raw.items.length > query.pageSize
  ) throw new Error('Invalid discount page response')
  const seenIds = new Set<string>()
  const items = raw.items.map((entryValue): DiscountPageItem => {
    const entry = toCamelCase(asRecord(entryValue))
    const discount = toCamelCase(asRecord(entry.discount)) as unknown as DiscountListRecord
    if (
      !discount.id
      || seenIds.has(discount.id)
      || discount.workspaceId !== query.workspaceId
      || discount.isDeleted
      || !Number.isSafeInteger(discount.version)
      || !discount.updatedAt
    ) throw new Error('Invalid discount row')
    seenIds.add(discount.id)
    if (query.kind === 'products' && !('productId' in discount)) throw new Error('Invalid product discount row')
    if (query.kind === 'categories' && !('categoryId' in discount)) throw new Error('Invalid category discount row')
    const product = entry.product ? toCamelCase(asRecord(entry.product)) as unknown as Product : undefined
    const category = entry.category ? toCamelCase(asRecord(entry.category)) as unknown as Category : undefined
    const categoryProductCount = Number(entry.categoryProductCount)
    const stockTotal = Number(entry.stockTotal)
    if (
      (query.kind === 'products'
        && (!product || product.id !== (discount as ProductDiscount).productId || product.workspaceId !== query.workspaceId))
      || (query.kind === 'categories'
        && (!category || category.id !== (discount as CategoryDiscount).categoryId || category.workspaceId !== query.workspaceId))
      || !Number.isSafeInteger(categoryProductCount)
      || categoryProductCount < 0
      || !Number.isFinite(stockTotal)
      || stockTotal < 0
      || typeof entry.hasEligibleStock !== 'boolean'
    ) throw new Error('Invalid discount page item')
    return {
      discount,
      product,
      category,
      stockTotal,
      categoryProductCount,
      hasEligibleStock: entry.hasEligibleStock,
    }
  })
  return { items, totalCount, coveredProductCount }
}

async function cacheRemotePage(query: DiscountPageQuery, page: DiscountPage, fetchedAt: string) {
  await db.transaction('rw', db.product_discounts, db.category_discounts, db.products, db.categories, async () => {
    for (const item of page.items) {
      const discount = item.discount as DiscountListRecord
      const discountTable = query.kind === 'products' ? db.product_discounts : db.category_discounts
      const current = await discountTable.get(discount.id)
      if (current && (current.syncStatus === 'pending' || current.syncStatus === 'conflict' || current.version > discount.version)) continue
      await discountTable.put({ ...discount, syncStatus: 'synced', lastSyncedAt: fetchedAt } as never)
      if (item.product) {
        const cachedProduct = await db.products.get(item.product.id)
        if (!cachedProduct || (cachedProduct.syncStatus === 'synced' && cachedProduct.version <= item.product.version)) {
          await db.products.put({ ...item.product, syncStatus: 'synced', lastSyncedAt: fetchedAt })
        }
      }
      if (item.category) {
        const cachedCategory = await db.categories.get(item.category.id)
        if (!cachedCategory || (cachedCategory.syncStatus === 'synced' && cachedCategory.version <= item.category.version)) {
          await db.categories.put({ ...item.category, syncStatus: 'synced', lastSyncedAt: fetchedAt })
        }
      }
    }
  })
}

async function fetchRemoteDiscountPage(query: DiscountPageQuery, signal?: AbortSignal): Promise<DiscountPage> {
  const operationId = crypto.randomUUID()
  const primaryTable = query.kind === 'products' ? 'product_discounts' : 'category_discounts'
  const tables = [...new Set([primaryTable, 'products', 'categories', 'product_categories', 'inventory'])]
  for (const table of tables) startWorkspaceDataHydration(query.workspaceId, 'supabase', table, operationId)
  try {
    const client = getSupabaseClientForTable(primaryTable) as any
    const { data, error } = await runSupabaseAction('discounts.page', () => client.rpc('list_discount_page', {
      p_workspace_id: query.workspaceId,
      p_discount_kind: query.kind,
      p_search: query.search.trim() || null,
      p_page: Math.max(1, query.page),
      p_page_size: Math.max(1, Math.min(100, query.pageSize)),
    }), { signal })
    if (error) throw normalizeSupabaseActionError(error)
    signal?.throwIfAborted()
    const page = normalizePage(data, query)
    const fetchedAt = new Date().toISOString()
    await cacheRemotePage(query, page, fetchedAt)
    signal?.throwIfAborted()
    for (const table of tables) {
      updateWorkspaceDataHydrationProgress(query.workspaceId, 'supabase', table, page.items.length, operationId)
      recordWorkspaceDataFetch(query.workspaceId, 'supabase', fetchedAt, table)
      completeWorkspaceDataHydration(query.workspaceId, 'supabase', table, undefined, operationId)
    }
    return page
  } catch (error) {
    for (const table of tables) {
      if (signal?.aborted) cancelWorkspaceDataHydration(query.workspaceId, 'supabase', table, operationId)
      else failWorkspaceDataHydration(query.workspaceId, 'supabase', table, undefined, operationId)
    }
    throw error
  }
}

export function invalidateDiscountPages(workspaceId: string) {
  void sharedQueryClient.invalidateQueries({ queryKey: queryKeys.discounts.all(workspaceId) })
}

export function useDiscountPage(query: DiscountPageQuery) {
  const { user } = useAuth()
  const online = useNetworkStatus()
  const queryClient = useQueryClient()
  const storageAccess = useStorageAccess(query.workspaceId, user?.id)
  const serviceAccess = useServiceAccessIds(query.workspaceId)
  const [retry, setRetry] = useState(0)
  const localInputKey = JSON.stringify(query)
  const sqlite = !!localProductWorkspace(query.workspaceId)
  const pendingCount = useLiveQuery(async () => {
    if (!query.workspaceId || sqlite) return 0
    const [products, categories] = await Promise.all([
      db.product_discounts.where('workspaceId').equals(query.workspaceId).filter((row) => row.syncStatus === 'pending' || row.syncStatus === 'conflict').count(),
      db.category_discounts.where('workspaceId').equals(query.workspaceId).filter((row) => row.syncStatus === 'pending' || row.syncStatus === 'conflict').count(),
    ])
    return products + categories
  }, [query.workspaceId])
  const isLocalWorkspace = Boolean(query.workspaceId && isLocalWorkspaceMode(query.workspaceId))
  const pendingIsKnown = sqlite || pendingCount !== undefined
  const source = isLocalWorkspace || !online || pendingCount !== 0 ? 'local' : 'remote'
  const scopeReady = storageAccess.isReady !== false
  const serviceScope = serviceAccess.ids === null ? 'admin' : [...serviceAccess.ids].sort().join('|')
  const permissionScope = `${storageAccess.signature};services:${serviceScope}`
  const active = Boolean(
    query.workspaceId
    && user?.workspaceId === query.workspaceId
    && scopeReady
  )
  const queryKey = queryKeys.discounts.page(query, user?.id, user?.role, source, permissionScope)
  const useQuerySource = sqlite || source === 'remote'
  const remote = useQuery({
    ...(sqlite ? { networkMode: 'always' as const } : {}),
    queryKey,
    queryFn: ({ signal }) => sqlite ? readAndRecordLocalDiscountPage(query,storageAccess,serviceAccess.ids) : fetchRemoteDiscountPage(query, signal),
    enabled: active && useQuerySource && pendingIsKnown,
  })
  const localKey = JSON.stringify([localInputKey, source, permissionScope, retry])
  const local = useLiveQuery(async () => {
    if (sqlite || !active || source !== 'local') return undefined
    try {
      return {
        key: localKey,
        data: await readAndRecordLocalDiscountPage(query, storageAccess, serviceAccess.ids),
        error: null as unknown,
      }
    } catch (error) {
      return { key: localKey, data: undefined, error }
    }
  }, [active, localKey, serviceAccess.ids, source, storageAccess, sqlite])

  useEffect(() => {
    if (pendingCount === undefined || pendingCount > 0 || source !== 'remote') return
    void queryClient.invalidateQueries({ queryKey: queryKeys.discounts.all(query.workspaceId) })
  }, [pendingCount, query.workspaceId, queryClient, source])

  const data = useQuerySource ? remote.data : local?.key === localKey ? local.data : undefined
  const error = useQuerySource ? remote.error : local?.key === localKey ? local.error : null
  return {
    data: active ? data : undefined,
    isLoading: Boolean(query.workspaceId && user?.workspaceId === query.workspaceId)
      && (!scopeReady || !pendingIsKnown || (active && (useQuerySource ? remote.isFetching : !local || local.key !== localKey))),
    error,
    source,
    isStale: !isLocalWorkspace && source === 'local',
    refetch: () => useQuerySource ? remote.refetch() : setRetry((value) => value + 1),
  }
}
