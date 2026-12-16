import Dexie from 'dexie'
import { getSupabaseClientForTable } from '@/lib/supabaseSchema'
import { toCamelCase } from '@/lib/utils'
import { getActiveBusinessUserId, getActiveBusinessUserRole, isOnline } from '@/lib/network'
import { isHybridWorkspaceMode } from '@/workspace/workspaceMode'
import {
  isOfflineProductCacheEnabled,
  OFFLINE_PRODUCT_CACHE_SETTING_CHANGED_EVENT,
} from '@/workspace/offlineProductCacheSettings'
import { db } from './database'
import {
  readHybridProductCacheRecord,
  updateHybridProductCacheRecord,
  type HybridProductCacheRecord,
  type HybridProductCacheSnapshot,
  type HybridProductCacheSyncState,
} from './localModeSqlite'
import { normalizeProductSku } from './productSku'
import { collectStableKeysetPages } from './hybridProductCachePagination'

/**
 * Tables used by product selection and selling workflows. The set is kept
 * together so a cache generation is accepted only when every related source
 * has been read successfully.
 */
export const HYBRID_PRODUCT_CACHE_TABLES = [
  'products',
  'product_barcodes',
  'product_storage_assignments',
  'product_categories',
  'product_uoms',
  'categories',
  'units',
  'unit_relationships',
  'product_unit_conversions',
  'price_books',
  'price_book_items',
  'price_book_unit_prices',
  'inventory',
  'stock_batches',
  'storages',
  'storage_member_exclusions',
  'product_discounts',
  'category_discounts',
  'service_access_categories',
  'service_access_category_members',
  'service_access_category_services',
  'product_commission_rules',
  'product_commission_rule_agents',
  'agents',
  'agent_types',
  'agent_excluded_categories',
  'agent_commission_plans',
  'agent_commission_memberships',
] as const

type ProductCacheTable = (typeof HYBRID_PRODUCT_CACHE_TABLES)[number]
type ProductCacheStatus = HybridProductCacheSyncState | 'disabled' | 'not_synchronized' | 'offline'

const COMPOSITE_KEY_TABLES: Partial<Record<ProductCacheTable, {
  orderColumns: readonly string[]
  makeId: (row: Record<string, unknown>) => string | null
}>> = {
  service_access_category_members: {
    orderColumns: ['category_id', 'user_id'],
    makeId: (row) => typeof row.categoryId === 'string' && typeof row.userId === 'string'
      ? `${row.categoryId}:${row.userId}`
      : null,
  },
  service_access_category_services: {
    orderColumns: ['category_id', 'service_id'],
    makeId: (row) => typeof row.categoryId === 'string' && typeof row.serviceId === 'string'
      ? `${row.categoryId}:${row.serviceId}`
      : null,
  },
}

export interface HybridProductCacheStatus {
  state: ProductCacheStatus
  lastSyncedAt: string | null
  progressPercent?: number
}

export const HYBRID_PRODUCT_CACHE_STATUS_CHANGED_EVENT = 'atlas:hybrid-product-cache-status-changed'
const PRODUCT_CACHE_POLL_INTERVAL_MS = 60_000
const PRODUCT_CACHE_DEXIE_CHANGE_DEBOUNCE_MS = 500
const SUPABASE_PAGE_SIZE = 1_000

function toCamelColumn(column: string) {
  return column.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())
}

interface ActiveConsumerState {
  consumers: number
  onlineConsumers: number
  timer: ReturnType<typeof setInterval> | null
  task: Promise<void> | null
  abortController: AbortController | null
  forceSupabaseSyncRequested: boolean
  lastStatus: HybridProductCacheStatus | null
}

const activeConsumers = new Map<string, ActiveConsumerState>()
const runtimeStatus = new Map<string, HybridProductCacheStatus>()
const recordReads = new Map<string, Promise<HybridProductCacheRecord | null>>()
const hydrationTasks = new Map<string, Promise<boolean>>()
const initialSupabaseSyncWorkspaces = new Set<string>()
const pendingDexieSyncWorkspaces = new Set<string>()
const dexieSyncTimers = new Map<string, ReturnType<typeof setTimeout>>()
let suppressDexieMutationCapture = 0

if (typeof window !== 'undefined') {
  window.addEventListener(OFFLINE_PRODUCT_CACHE_SETTING_CHANGED_EVENT, (event) => {
    const detail = (event as CustomEvent<{ workspaceId?: string; enabled?: boolean }>).detail
    if (detail?.workspaceId && detail.enabled === false) initialSupabaseSyncWorkspaces.delete(detail.workspaceId)
  })
  window.addEventListener('storage', (event) => {
    if (!event.key?.startsWith('atlas_offline_product_cache:') || event.newValue !== 'false') return
    initialSupabaseSyncWorkspaces.delete(event.key.slice('atlas_offline_product_cache:'.length))
  })
}

function publishStatus(workspaceId: string, status: HybridProductCacheStatus) {
  runtimeStatus.set(workspaceId, status)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(HYBRID_PRODUCT_CACHE_STATUS_CHANGED_EVENT, {
      detail: { workspaceId, status },
    }))
  }
}

function getActiveState(workspaceId: string) {
  let state = activeConsumers.get(workspaceId)
  if (!state) {
    state = {
      consumers: 0,
      onlineConsumers: 0,
      timer: null,
      task: null,
      abortController: null,
      forceSupabaseSyncRequested: false,
      lastStatus: null,
    }
    activeConsumers.set(workspaceId, state)
  }
  return state
}

function isCurrentConsumerActive(workspaceId: string) {
  const active = activeConsumers.get(workspaceId)
  return Boolean(active
    && active.consumers > 0
    && active.onlineConsumers > 0
    && isOfflineProductCacheEnabled(workspaceId)
    && isHybridWorkspaceMode(workspaceId)
    && isOnline(workspaceId))
}

function normalizeCacheRow(table: ProductCacheTable, value: unknown, workspaceId: string, syncedAt: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`The ${table} response contained an invalid record.`)
  }
  const row = toCamelCase(value as Record<string, unknown>) as Record<string, unknown>
  const id = typeof row.id === 'string' ? row.id : COMPOSITE_KEY_TABLES[table]?.makeId(row)
  if (typeof id !== 'string' || id.length === 0 || row.workspaceId !== workspaceId) {
    throw new Error(`The ${table} response was incomplete or outside the active workspace.`)
  }
  return {
    ...row,
    id,
    workspaceId,
    syncStatus: 'synced',
    lastSyncedAt: syncedAt,
    isDeleted: row.isDeleted === true,
    ...(table === 'products' && typeof row.sku === 'string' ? { skuKey: normalizeProductSku(row.sku) } : {}),
  }
}

async function fetchWorkspaceTable(
  table: ProductCacheTable,
  workspaceId: string,
  signal: AbortSignal,
  syncedAt: string,
) {
  const rows: Record<string, unknown>[] = []
  const seenIds = new Set<string>()

  if (table === 'products') {
    type VisibleProductPageItem = { id: string; product: unknown }
    const visibleProducts = await collectStableKeysetPages<VisibleProductPageItem>({
      pageSize: SUPABASE_PAGE_SIZE,
      getKey: (item) => item.id,
      fetchPage: async (after) => {
        if (signal.aborted) throw new DOMException('Product cache synchronization was cancelled.', 'AbortError')
        const response = await getSupabaseClientForTable(table)
          .rpc('get_visible_product_cache_page_after', {
            p_workspace_id: workspaceId,
            p_after_id: after?.id ?? null,
            p_limit: SUPABASE_PAGE_SIZE,
          })
          .abortSignal(signal)
        if (response.error) throw response.error
        if (!Array.isArray(response.data) || response.data.length !== 1) {
          throw new Error('Could not verify the visible product catalog page.')
        }
        const page = response.data[0] as Record<string, unknown> | null
        if (!page || !Number.isSafeInteger(page.total_count) || !Array.isArray(page.products)) {
          throw new Error('The visible product catalog page was incomplete.')
        }
        return {
          items: page.products as VisibleProductPageItem[],
          totalCount: page.total_count as number,
        }
      },
    })

    for (const responseRow of visibleProducts) {
      const rawRow = responseRow.product
      if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)
        || responseRow.id !== (rawRow as Record<string, unknown>).id) {
        throw new Error('The visible product response was incomplete.')
      }
      rows.push(normalizeCacheRow(table, rawRow, workspaceId, syncedAt))
    }
    return rows
  }

  let after: Record<string, unknown> | null = null
  for (;;) {
    if (signal.aborted) throw new DOMException('Product cache synchronization was cancelled.', 'AbortError')
    const orderColumns = COMPOSITE_KEY_TABLES[table]?.orderColumns ?? ['id']
    let query = getSupabaseClientForTable(table)
      .from(table)
      .select('*')
      .eq('workspace_id', workspaceId)
    for (const column of orderColumns) query = query.order(column, { ascending: true })
    if (after) {
      const values = orderColumns.map((column) => after?.[toCamelColumn(column)])
      if (values.some((value) => typeof value !== 'string')) {
        throw new Error(`The ${table} response did not include a valid pagination cursor.`)
      }
      if (orderColumns.length === 1) {
        query = query.gt(orderColumns[0], values[0] as string)
      } else if (orderColumns.length === 2) {
        const [firstColumn, secondColumn] = orderColumns
        const [firstValue, secondValue] = values as [string, string]
        query = query.or(`${firstColumn}.gt.${firstValue},and(${firstColumn}.eq.${firstValue},${secondColumn}.gt.${secondValue})`)
      } else {
        throw new Error(`The ${table} table has an unsupported pagination key.`)
      }
    }
    const response = await query.limit(SUPABASE_PAGE_SIZE).abortSignal(signal)
    if (response.error) throw response.error
    if (!Array.isArray(response.data)) throw new Error(`Could not verify the ${table} data.`)

    for (const responseRow of response.data) {
      const row = normalizeCacheRow(table, responseRow, workspaceId, syncedAt)
      const id = row.id as string
      if (seenIds.has(id)) throw new Error(`The ${table} response contained duplicate records.`)
      seenIds.add(id)
      rows.push(row)
    }
    if (response.data.length < SUPABASE_PAGE_SIZE) break
    after = normalizeCacheRow(table, response.data[response.data.length - 1], workspaceId, syncedAt)
  }

  return rows
}

async function reconcileSnapshotIntoDexie(snapshot: HybridProductCacheSnapshot) {
  const tableNames = HYBRID_PRODUCT_CACHE_TABLES as readonly string[]
  const tables = tableNames.map((tableName) => db.table(tableName))
  suppressDexieMutationCapture += 1
  try {
    await db.transaction('rw', tables, async () => {
      for (const tableName of tableNames) {
        const table = db.table(tableName)
        const incoming = snapshot.tables[tableName] ?? []
        const incomingIds = new Set(incoming.map((row) => row.id).filter((id): id is string => typeof id === 'string'))
        const currentRows = await table.where('workspaceId').equals(snapshot.workspaceId).toArray() as Array<Record<string, unknown>>
        const currentById = new Map(currentRows.map((row) => [row.id, row]))
        const staleIds = currentRows
          .filter((row) => row.syncStatus === 'synced' && typeof row.id === 'string' && !incomingIds.has(row.id))
          .map((row) => row.id as string)
        if (staleIds.length) await table.bulkDelete(staleIds)
        const accepted = incoming.filter((row) => {
          const current = currentById.get(row.id)
          return current?.syncStatus !== 'pending' && current?.syncStatus !== 'conflict'
        })
        if (accepted.length) await table.bulkPut(accepted)
      }
    })
  } finally {
    suppressDexieMutationCapture = Math.max(0, suppressDexieMutationCapture - 1)
  }
}

async function readDexieProductCacheTables(
  workspaceId: string,
  previous: HybridProductCacheSnapshot,
  syncedAt: string,
  onTableRead: (index: number) => void,
) {
  const tableNames = HYBRID_PRODUCT_CACHE_TABLES as readonly string[]
  const dexieTables = tableNames.map((tableName) => db.table(tableName))
  const tables: Record<string, Record<string, unknown>[]> = {}

  await db.transaction('r', dexieTables, async () => {
    for (const [index, tableName] of tableNames.entries()) {
      const currentRows = await db.table(tableName)
        .where('workspaceId')
        .equals(workspaceId)
        .toArray() as Array<Record<string, unknown>>
      const currentById = new Map(currentRows
        .filter((row) => typeof row.id === 'string')
        .map((row) => [row.id, row]))
      const previousRows = previous.tables[tableName] ?? []
      const includedIds = new Set<string>()
      const nextRows: Record<string, unknown>[] = []

      for (const previousRow of previousRows) {
        if (typeof previousRow.id !== 'string') continue
        const current = currentById.get(previousRow.id)
        if (!current) continue
        includedIds.add(previousRow.id)
        if (current.syncStatus !== 'synced') {
          // Pending/conflicting Dexie rows are not server accepted. Retain the
          // last server snapshot version until the existing sync path resolves them.
          nextRows.push(previousRow)
          continue
        }
        nextRows.push(normalizeDexieCacheRow(tableName as ProductCacheTable, current, workspaceId, syncedAt))
      }

      for (const current of currentRows) {
        if (typeof current.id !== 'string' || includedIds.has(current.id) || current.syncStatus !== 'synced') continue
        nextRows.push(normalizeDexieCacheRow(tableName as ProductCacheTable, current, workspaceId, syncedAt))
      }

      tables[tableName] = nextRows
      onTableRead(index)
    }
  })

  return tables
}

function normalizeDexieCacheRow(
  table: ProductCacheTable,
  value: Record<string, unknown>,
  workspaceId: string,
  syncedAt: string,
) {
  if (typeof value.id !== 'string' || value.id.length === 0 || value.workspaceId !== workspaceId) {
    throw new Error(`The Dexie ${table} data was incomplete or outside the active workspace.`)
  }
  return {
    ...value,
    workspaceId,
    syncStatus: 'synced',
    lastSyncedAt: syncedAt,
    isDeleted: value.isDeleted === true,
    ...(table === 'products' && typeof value.sku === 'string' ? { skuKey: normalizeProductSku(value.sku) } : {}),
  }
}

function validateSnapshotRelations(tables: Record<string, Record<string, unknown>[]>, workspaceId: string) {
  const rows = (name: ProductCacheTable) => tables[name] ?? []
  const products = new Set(rows('products').map((row) => row.id))
  const categories = new Set(rows('categories').map((row) => row.id))
  const units = new Set(rows('units').map((row) => row.id))
  const unitRelationships = new Set(rows('unit_relationships').map((row) => row.id))
  const priceBooks = new Set(rows('price_books').map((row) => row.id))
  const productUoms = new Set(rows('product_uoms').map((row) => row.id))
  const commissionRules = new Set(rows('product_commission_rules').map((row) => row.id))
  const storages = new Set(rows('storages').map((row) => row.id))
  const serviceAccessCategories = new Set(rows('service_access_categories').map((row) => row.id))
  const agents = new Set(rows('agents').map((row) => row.id))
  const agentPlans = new Set(rows('agent_commission_plans').map((row) => row.id))
  const productLinkedTables: ProductCacheTable[] = [
    'product_barcodes', 'product_storage_assignments', 'product_categories', 'product_uoms',
    'product_unit_conversions', 'price_book_items', 'price_book_unit_prices', 'inventory',
    'stock_batches', 'product_discounts', 'service_access_category_services', 'product_commission_rules',
  ]

  for (const table of productLinkedTables) {
    for (const row of rows(table)) {
      const productId = table === 'service_access_category_services' ? row.serviceId : row.productId
      if (typeof productId !== 'string' || !products.has(productId)) {
        throw new Error(`The ${table} data has a missing product relationship.`)
      }
    }
  }
  for (const row of rows('product_categories')) {
    if (typeof row.categoryId !== 'string' || !categories.has(row.categoryId)) {
      throw new Error('Product category data is incomplete.')
    }
  }
  for (const row of rows('category_discounts')) {
    if (typeof row.categoryId !== 'string' || !categories.has(row.categoryId)) {
      throw new Error('Category discount data is incomplete.')
    }
  }
  for (const row of rows('product_barcodes')) {
    if (row.productUomId != null && (typeof row.productUomId !== 'string' || !productUoms.has(row.productUomId))) {
      throw new Error('Product barcode unit data is incomplete.')
    }
  }
  for (const row of rows('product_unit_conversions')) {
    if (typeof row.relationshipId !== 'string' || !unitRelationships.has(row.relationshipId)) {
      throw new Error('Product unit conversion data is incomplete.')
    }
  }
  for (const row of rows('product_storage_assignments')) {
    if (typeof row.storageId !== 'string' || !storages.has(row.storageId)) {
      throw new Error('Product storage data is incomplete.')
    }
  }
  for (const row of rows('product_uoms')) {
    const unitRef = typeof row.unitRef === 'string' ? row.unitRef : ''
    if (!unitRef) throw new Error('Product unit data is incomplete.')
    if (unitRef.startsWith('custom:') && !units.has(unitRef.slice('custom:'.length))) {
      throw new Error('Product unit data is incomplete.')
    }
  }
  for (const row of rows('unit_relationships')) {
    for (const reference of [row.parentUnitRef, row.childUnitRef]) {
      if (typeof reference !== 'string') throw new Error('Unit relationship data is incomplete.')
      if (reference.startsWith('custom:') && !units.has(reference.slice('custom:'.length))) {
        throw new Error('Unit relationship data is incomplete.')
      }
    }
  }
  for (const row of rows('price_book_items')) {
    if (typeof row.priceBookId !== 'string' || !priceBooks.has(row.priceBookId)) {
      throw new Error('Price book data is incomplete.')
    }
  }
  for (const row of rows('price_book_unit_prices')) {
    if (typeof row.priceBookId !== 'string' || !priceBooks.has(row.priceBookId)) {
      throw new Error('Price book unit data is incomplete.')
    }
  }
  for (const row of rows('stock_batches')) {
    if (typeof row.storageId !== 'string' || !storages.has(row.storageId)) {
      throw new Error('Stock batch storage data is incomplete.')
    }
  }
  for (const row of rows('storage_member_exclusions')) {
    if (typeof row.storageId !== 'string' || !storages.has(row.storageId)) {
      throw new Error('Storage access data is incomplete.')
    }
  }
  for (const row of rows('service_access_category_members')) {
    if (typeof row.categoryId !== 'string' || !serviceAccessCategories.has(row.categoryId)) {
      throw new Error('Service access data is incomplete.')
    }
  }
  for (const row of rows('service_access_category_services')) {
    if (typeof row.categoryId !== 'string' || !serviceAccessCategories.has(row.categoryId)) {
      throw new Error('Service access data is incomplete.')
    }
  }
  for (const row of rows('product_commission_rule_agents')) {
    if (typeof row.agentId !== 'string' || !agents.has(row.agentId)
      || typeof row.ruleId !== 'string' || !commissionRules.has(row.ruleId)) {
      throw new Error('Product commission data is incomplete.')
    }
  }
  for (const row of rows('product_commission_rules')) {
    if (row.priceBookId != null && (typeof row.priceBookId !== 'string' || !priceBooks.has(row.priceBookId))) {
      throw new Error('Product commission price book data is incomplete.')
    }
  }
  for (const row of rows('agent_commission_memberships')) {
    if (typeof row.agentId !== 'string' || !agents.has(row.agentId)
      || typeof row.planId !== 'string' || !agentPlans.has(row.planId)) {
      throw new Error('Agent commission data is incomplete.')
    }
  }
  for (const row of rows('products')) {
    if (row.parentProductId != null && (typeof row.parentProductId !== 'string' || !products.has(row.parentProductId))) {
      throw new Error('Product variant data is incomplete.')
    }
  }

  for (const table of HYBRID_PRODUCT_CACHE_TABLES) {
    for (const row of rows(table)) {
      if (row.workspaceId !== workspaceId) throw new Error(`The ${table} data crossed workspace boundaries.`)
    }
  }
}

async function readPreviousCacheRecord(workspaceId: string) {
  const existing = recordReads.get(workspaceId)
  if (existing) return existing
  const request = readHybridProductCacheRecord(workspaceId).finally(() => {
    if (recordReads.get(workspaceId) === request) recordReads.delete(workspaceId)
  })
  recordReads.set(workspaceId, request)
  return request
}

async function synchronizeWorkspaceProductCache(
  workspaceId: string,
  state: ActiveConsumerState,
  requestedSource: 'supabase' | 'dexie' = 'supabase',
) {
  if (state.task) return state.task
  let taskController: AbortController | null = null
  let retrySupabaseAfterDexieCheck = false
  const run = async () => {
    const startedAt = new Date().toISOString()
    const controller = new AbortController()
    taskController = controller
    state.abortController = controller
    const previous = await readPreviousCacheRecord(workspaceId).catch(() => null)
    const source = requestedSource === 'dexie' && previous?.snapshot ? 'dexie' : 'supabase'
    const status: HybridProductCacheStatus = {
      state: 'synchronizing',
      lastSyncedAt: previous?.syncedAt ?? null,
      progressPercent: 0,
    }
    state.lastStatus = status
    publishStatus(workspaceId, status)

    try {
      if (source === 'supabase') {
        await updateHybridProductCacheRecord({ workspaceId, state: 'synchronizing', lastAttemptAt: startedAt })
      }
      const syncedAt = new Date().toISOString()
      const publishTableProgress = (index: number) => {
        const progress: HybridProductCacheStatus = {
          state: 'synchronizing',
          lastSyncedAt: previous?.syncedAt ?? null,
          progressPercent: Math.floor(((index + 1) / HYBRID_PRODUCT_CACHE_TABLES.length) * 95),
        }
        state.lastStatus = progress
        publishStatus(workspaceId, progress)
      }

      let tables: Record<string, Record<string, unknown>[]>
      if (source === 'supabase') {
        const tableRows: Array<readonly [ProductCacheTable, Record<string, unknown>[]]> = []
        for (const [index, table] of HYBRID_PRODUCT_CACHE_TABLES.entries()) {
          tableRows.push([table, await fetchWorkspaceTable(table, workspaceId, controller.signal, syncedAt)])
          publishTableProgress(index)
        }
        tables = Object.fromEntries(tableRows) as Record<string, Record<string, unknown>[]>
        const visibleProductIds = new Set(tables.products.map((product) => product.id))
        const productLinkedTables: ProductCacheTable[] = [
          'product_barcodes', 'product_storage_assignments', 'product_categories', 'product_uoms',
          'product_unit_conversions', 'price_book_items', 'price_book_unit_prices', 'inventory',
          'stock_batches', 'product_discounts', 'product_commission_rules',
        ]
        for (const table of productLinkedTables) {
          tables[table] = tables[table].filter((row) => (
            typeof row.productId === 'string' && visibleProductIds.has(row.productId)
          ))
        }
        tables.service_access_category_services = tables.service_access_category_services.filter((row) => (
          typeof row.serviceId === 'string' && visibleProductIds.has(row.serviceId)
        ))

        // Offline selling screens also need the server's aggregate reservation
        // totals. Those include orders hidden by RLS and cannot be rebuilt from
        // the locally visible sales-order rows. Prime the existing offline
        // stock cache from the same authoritative sync before accepting this
        // product-cache generation.
        const rows = (table: ProductCacheTable) => tables[table] ?? []
        const activeUserId = getActiveBusinessUserId()
        if (!activeUserId) throw new Error('The active workspace user was unavailable while preparing offline stock data.')
        const isAdmin = getActiveBusinessUserRole(workspaceId) === 'admin'
        const excludedStorageIds = new Set(isAdmin ? [] : rows('storage_member_exclusions')
          .filter(row => row.isDeleted !== true && row.userId === activeUserId)
          .map(row => row.storageId)
          .filter((storageId): storageId is string => typeof storageId === 'string'))
        const canAccessStorage = (storageId: unknown) => typeof storageId === 'string'
          && (isAdmin || !excludedStorageIds.has(storageId))
        const products = rows('products').filter(row => row.isDeleted !== true)
        const productsById = new Map(products.map(row => [row.id, row]))
        const inventoryByProduct = new Map<string, Record<string, unknown>[]>()
        const assignmentsByProduct = new Map<string, Record<string, unknown>[]>()
        for (const row of rows('inventory')) {
          if (row.isDeleted === true || typeof row.productId !== 'string') continue
          inventoryByProduct.set(row.productId, [...(inventoryByProduct.get(row.productId) ?? []), row])
        }
        for (const row of rows('product_storage_assignments')) {
          if (row.isDeleted === true || typeof row.productId !== 'string') continue
          assignmentsByProduct.set(row.productId, [...(assignmentsByProduct.get(row.productId) ?? []), row])
        }
        const canAccessProduct = (productId: string) => {
          const product = productsById.get(productId)
          if (!product || product.isService === true || product.storageScope === 'unresolved') return false
          if (isAdmin) return true
          const productInventory = inventoryByProduct.get(productId) ?? []
          const accessibleInventory = productInventory.some(row => canAccessStorage(row.storageId))
          const productAssignments = assignmentsByProduct.get(productId) ?? []
          const accessibleAssignments = productAssignments.some(row => canAccessStorage(row.storageId))
          if (product.storageScope === 'workspace') {
            return accessibleInventory || (productInventory.length === 0
              && (product.storageId == null || canAccessStorage(product.storageId)))
          }
          if (product.storageScope === 'storage' && productAssignments.length > 0) {
            return accessibleAssignments || accessibleInventory
          }
          if (product.storageScope === 'storage') {
            return accessibleInventory || (productInventory.length === 0
              && product.storageId != null && canAccessStorage(product.storageId))
          }
          return canAccessStorage(product.storageId) || accessibleInventory
        }
        const stockPositions = new Map<string, { productId: string; storageId: string }>()
        const addStockPosition = (productId: unknown, storageId: unknown) => {
          if (typeof productId !== 'string' || typeof storageId !== 'string'
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId)
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(storageId)
            || !canAccessStorage(storageId) || !canAccessProduct(productId)) return
          stockPositions.set(`${productId}:${storageId}`, { productId, storageId })
        }
        for (const row of rows('inventory')) {
          if (row.isDeleted !== true) addStockPosition(row.productId, row.storageId)
        }
        for (const row of rows('product_storage_assignments')) {
          if (row.isDeleted !== true) addStockPosition(row.productId, row.storageId)
        }
        for (const row of rows('products')) {
          if (row.isDeleted !== true) addStockPosition(row.id, row.storageId)
        }
        if (stockPositions.size) {
          const stockProgress: HybridProductCacheStatus = {
            state: 'synchronizing',
            lastSyncedAt: previous?.syncedAt ?? null,
            progressPercent: 96,
          }
          state.lastStatus = stockProgress
          publishStatus(workspaceId, stockProgress)
          const { fetchStockBatchSourceAvailability } = await import('./stockBatches')
          await fetchStockBatchSourceAvailability(workspaceId, [...stockPositions.values()], undefined, controller.signal)
        }
      } else {
        try {
          tables = await readDexieProductCacheTables(
            workspaceId,
            previous!.snapshot!,
            syncedAt,
            publishTableProgress,
          )
        } catch (error) {
          // A partial/stale Dexie mirror must not replace the last verified
          // SQLite generation. Recover from Supabase while this selling flow
          // is online, then return to Dexie-based checks for later intervals.
          retrySupabaseAfterDexieCheck = true
          throw error
        }
      }
      if (controller.signal.aborted || !isCurrentConsumerActive(workspaceId)) return

      try {
        validateSnapshotRelations(tables, workspaceId)
      } catch (error) {
        if (source === 'dexie') retrySupabaseAfterDexieCheck = true
        throw error
      }
      const productsById = new Map(tables.products.map((product) => [product.id, product]))
      const activeCategoryIds = new Set(tables.categories
        .filter((category) => category.isDeleted !== true)
        .map((category) => category.id))
      const categoryIdsByProduct = new Map<string, string[]>()
      for (const row of tables.product_categories) {
        const product = productsById.get(row.productId)
        if (!product || row.isDeleted === true || typeof row.categoryId !== 'string'
          || !activeCategoryIds.has(row.categoryId)) continue
        const categoryIds = categoryIdsByProduct.get(row.productId as string) ?? []
        categoryIds.push(row.categoryId)
        categoryIdsByProduct.set(row.productId as string, categoryIds)
      }
      tables.products = tables.products.map((product) => ({
        ...product,
        categoryIds: categoryIdsByProduct.get(product.id as string) ?? [],
      }))

      const validating: HybridProductCacheStatus = {
        state: 'synchronizing',
        lastSyncedAt: previous?.syncedAt ?? null,
        progressPercent: 98,
      }
      state.lastStatus = validating
      publishStatus(workspaceId, validating)

      const snapshot: HybridProductCacheSnapshot = { version: 1, workspaceId, syncedAt, tables }
      const comparableTables = (value: Record<string, Record<string, unknown>[]>) => Object.fromEntries(
        Object.entries(value).map(([table, records]) => [table, records.map(({ lastSyncedAt: _ignored, ...record }) => record)]),
      )
      const changed = previous?.snapshot
        ? JSON.stringify(comparableTables(previous.snapshot.tables)) !== JSON.stringify(comparableTables(snapshot.tables))
        : false
      if (changed && previous?.snapshot) {
        const outOfDate: HybridProductCacheStatus = { state: 'out_of_date', lastSyncedAt: previous?.syncedAt ?? null }
        state.lastStatus = outOfDate
        publishStatus(workspaceId, outOfDate)
        await updateHybridProductCacheRecord({ workspaceId, state: 'out_of_date', lastAttemptAt: startedAt })
      }
      if (controller.signal.aborted || !isCurrentConsumerActive(workspaceId)) return

      const committing: HybridProductCacheStatus = {
        state: 'synchronizing',
        lastSyncedAt: previous?.syncedAt ?? null,
        progressPercent: 99,
      }
      state.lastStatus = committing
      publishStatus(workspaceId, committing)

      if (source === 'dexie' && !changed) {
        const upToDate: HybridProductCacheStatus = {
          state: 'up_to_date',
          lastSyncedAt: previous?.syncedAt ?? snapshot.syncedAt,
        }
        state.lastStatus = upToDate
        publishStatus(workspaceId, upToDate)
        return
      }

      if (source === 'supabase') {
        // Persist the complete verified generation before mirroring it into
        // Dexie. If the mirror fails, offline hydration can still recover the
        // prior SQLite generation or this fully validated snapshot.
        await updateHybridProductCacheRecord({ workspaceId, state: 'synchronizing', lastAttemptAt: startedAt, snapshot })
        await reconcileSnapshotIntoDexie(snapshot)
        await updateHybridProductCacheRecord({ workspaceId, state: 'up_to_date', lastAttemptAt: startedAt })
      } else {
        await updateHybridProductCacheRecord({ workspaceId, state: 'up_to_date', lastAttemptAt: startedAt, snapshot })
      }
      const upToDate: HybridProductCacheStatus = { state: 'up_to_date', lastSyncedAt: syncedAt }
      state.lastStatus = upToDate
      publishStatus(workspaceId, upToDate)
      if (source === 'supabase') initialSupabaseSyncWorkspaces.add(workspaceId)
    } catch (error) {
      if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
      if (retrySupabaseAfterDexieCheck && isCurrentConsumerActive(workspaceId)) {
        console.warn('[HybridProductCache] Dexie product data failed integrity validation. Refreshing the cache from Supabase.', error)
        initialSupabaseSyncWorkspaces.delete(workspaceId)
        const outOfDate: HybridProductCacheStatus = {
          state: 'out_of_date',
          lastSyncedAt: state.lastStatus?.lastSyncedAt ?? previous?.syncedAt ?? null,
        }
        state.lastStatus = outOfDate
        try {
          await updateHybridProductCacheRecord({ workspaceId, state: 'out_of_date', lastAttemptAt: startedAt })
        } catch (persistError) {
          console.error('[HybridProductCache] Failed to record the stale cache status:', persistError)
        }
        publishStatus(workspaceId, outOfDate)
        return
      }
      console.error('[HybridProductCache] Product cache synchronization failed:', { source, error })
      const failed: HybridProductCacheStatus = {
        state: 'failed',
        lastSyncedAt: state.lastStatus?.lastSyncedAt ?? null,
      }
      state.lastStatus = failed
      try {
        await updateHybridProductCacheRecord({ workspaceId, state: 'failed', lastAttemptAt: startedAt })
      } catch (persistError) {
        console.error('[HybridProductCache] Failed to record cache synchronization status:', persistError)
      }
      publishStatus(workspaceId, failed)
    } finally {
      if (state.abortController === controller) state.abortController = null
    }
  }

  state.task = run().finally(() => {
    const wasAborted = taskController?.signal.aborted ?? false
    state.task = null
    if (state.consumers === 0) {
      pendingDexieSyncWorkspaces.delete(workspaceId)
      const timer = dexieSyncTimers.get(workspaceId)
      if (timer) clearTimeout(timer)
      dexieSyncTimers.delete(workspaceId)
      activeConsumers.delete(workspaceId)
    } else if (wasAborted) {
      // React StrictMode and fast route changes can release a consumer while
      // SQLite or Supabase is still initializing. If another selling screen
      // has already registered, restart immediately instead of waiting for
      // the periodic refresh interval.
      queueMicrotask(() => {
        if (isCurrentConsumerActive(workspaceId) && !state.task) {
          void synchronizeForActiveConsumer(workspaceId, state)
        }
      })
    } else if (retrySupabaseAfterDexieCheck) {
      queueMicrotask(() => {
        if (isCurrentConsumerActive(workspaceId) && !state.task) {
          void synchronizeForActiveConsumer(workspaceId, state)
        }
      })
    } else if (pendingDexieSyncWorkspaces.has(workspaceId)) {
      pendingDexieSyncWorkspaces.delete(workspaceId)
      if (state.lastStatus?.state !== 'failed') {
        queueMicrotask(() => {
          if (isCurrentConsumerActive(workspaceId) && !state.task) {
            void synchronizeForActiveConsumer(workspaceId, state)
          }
        })
      }
    }
  })
  return state.task
}

function synchronizeForActiveConsumer(workspaceId: string, state: ActiveConsumerState) {
  if (state.forceSupabaseSyncRequested) {
    state.forceSupabaseSyncRequested = false
    return synchronizeWorkspaceProductCache(workspaceId, state, 'supabase')
  }
  const source = initialSupabaseSyncWorkspaces.has(workspaceId) ? 'dexie' : 'supabase'
  return synchronizeWorkspaceProductCache(workspaceId, state, source)
}

function scheduleDexieCacheRefresh(workspaceId: string, state: ActiveConsumerState) {
  if (!isCurrentConsumerActive(workspaceId)) return
  pendingDexieSyncWorkspaces.add(workspaceId)
  if (state.task) return

  const existingTimer = dexieSyncTimers.get(workspaceId)
  if (existingTimer) clearTimeout(existingTimer)
  const timer = setTimeout(() => {
    dexieSyncTimers.delete(workspaceId)
    if (!pendingDexieSyncWorkspaces.has(workspaceId)) return
    if (!isCurrentConsumerActive(workspaceId)) {
      pendingDexieSyncWorkspaces.delete(workspaceId)
      return
    }
    if (state.task) return
    pendingDexieSyncWorkspaces.delete(workspaceId)
    void synchronizeForActiveConsumer(workspaceId, state)
  }, PRODUCT_CACHE_DEXIE_CHANGE_DEBOUNCE_MS)
  dexieSyncTimers.set(workspaceId, timer)
}

Dexie.on.storagemutated.subscribe((parts) => {
  if (suppressDexieMutationCapture > 0) return
  const prefixes = HYBRID_PRODUCT_CACHE_TABLES.map((table) => `idb://${db.name}/${table}/`)
  const hasProductDataChange = Object.keys(parts).some((part) => prefixes.some((prefix) => part.startsWith(prefix)))
  if (!hasProductDataChange) return
  for (const [workspaceId, state] of activeConsumers) {
    scheduleDexieCacheRefresh(workspaceId, state)
  }
})

async function loadPersistedStatus(workspaceId: string): Promise<HybridProductCacheStatus> {
  const record = await readPreviousCacheRecord(workspaceId)
  if (!record) return { state: 'not_synchronized', lastSyncedAt: null }
  const state = record.state === 'synchronizing'
    ? record.syncedAt ? 'out_of_date' : 'not_synchronized'
    : record.state
  return { state, lastSyncedAt: record.syncedAt }
}

export async function getHybridProductCacheStatus(workspaceId: string, options: { enabled: boolean; online: boolean }): Promise<HybridProductCacheStatus> {
  if (!options.enabled || !isOfflineProductCacheEnabled(workspaceId) || !isHybridWorkspaceMode(workspaceId)) {
    return { state: 'disabled', lastSyncedAt: null }
  }
  if (!options.online) {
    const status = runtimeStatus.get(workspaceId) ?? await loadPersistedStatus(workspaceId)
    return { state: 'offline', lastSyncedAt: status.lastSyncedAt }
  }
  const activeStatus = runtimeStatus.get(workspaceId)
  const consumer = activeConsumers.get(workspaceId)
  if (activeStatus && consumer?.consumers && consumer.onlineConsumers > 0) return activeStatus
  return loadPersistedStatus(workspaceId)
}

export async function ensureHybridProductCacheHydrated(workspaceId: string) {
  if (!workspaceId || !isHybridWorkspaceMode(workspaceId)
    || !isOfflineProductCacheEnabled(workspaceId) || isOnline(workspaceId)) return false
  const existing = hydrationTasks.get(workspaceId)
  if (existing) return existing

  const task = (async () => {
    const record = await readPreviousCacheRecord(workspaceId)
    const snapshot = record?.snapshot
    if (!snapshot || snapshot.workspaceId !== workspaceId || snapshot.version !== 1) return false
    const tableNames = HYBRID_PRODUCT_CACHE_TABLES as readonly string[]
    if (tableNames.some((table) => !Array.isArray(snapshot.tables[table]))) return false
    for (const tableName of tableNames) {
      const ids = new Set<string>()
      for (const row of snapshot.tables[tableName]) {
        if (!row || row.workspaceId !== workspaceId || typeof row.id !== 'string' || ids.has(row.id)) return false
        ids.add(row.id)
      }
    }
    validateSnapshotRelations(snapshot.tables, workspaceId)

    await reconcileSnapshotIntoDexie(snapshot)
    return true
  })().finally(() => {
    if (hydrationTasks.get(workspaceId) === task) hydrationTasks.delete(workspaceId)
  })
  hydrationTasks.set(workspaceId, task)
  return task
}

export function registerHybridProductDataConsumer(workspaceId: string, online: boolean) {
  if (!workspaceId || !isHybridWorkspaceMode(workspaceId) || !isOfflineProductCacheEnabled(workspaceId)) {
    return () => undefined
  }

  const state = getActiveState(workspaceId)
  state.consumers += 1
  if (online) state.onlineConsumers += 1
  if (online) {
    if (!state.task) void synchronizeForActiveConsumer(workspaceId, state)
    if (!state.timer) {
      state.timer = setInterval(() => {
        if (isCurrentConsumerActive(workspaceId) && !state.task) {
          void synchronizeForActiveConsumer(workspaceId, state)
        }
      }, PRODUCT_CACHE_POLL_INTERVAL_MS)
    }
  } else {
    void ensureHybridProductCacheHydrated(workspaceId).catch((error) => {
      console.error('[HybridProductCache] Could not load the last verified product cache:', error)
    })
  }

  let released = false
  return () => {
    if (released) return
    released = true
    releaseProductCacheConsumer(workspaceId, state, online)
  }
}

function releaseProductCacheConsumer(workspaceId: string, state: ActiveConsumerState, online: boolean) {
  state.consumers = Math.max(0, state.consumers - 1)
  if (online) state.onlineConsumers = Math.max(0, state.onlineConsumers - 1)
  if (state.onlineConsumers === 0) {
    if (state.timer) clearInterval(state.timer)
    state.timer = null
    state.abortController?.abort()
  }
  if (state.consumers === 0 && !state.task) {
    pendingDexieSyncWorkspaces.delete(workspaceId)
    const timer = dexieSyncTimers.get(workspaceId)
    if (timer) clearTimeout(timer)
    dexieSyncTimers.delete(workspaceId)
    activeConsumers.delete(workspaceId)
  }
}

/** Force a cache verification from Supabase when the user requests it. */
export async function manuallySynchronizeHybridProductCache(workspaceId: string) {
  if (!workspaceId || !isHybridWorkspaceMode(workspaceId)
    || !isOfflineProductCacheEnabled(workspaceId) || !isOnline(workspaceId)) return false

  const state = getActiveState(workspaceId)
  state.consumers += 1
  state.onlineConsumers += 1
  try {
    // Join any in-flight automatic refresh, then honor the explicit request
    // with a Supabase verification even if the periodic Dexie check ran first.
    if (state.task) {
      state.forceSupabaseSyncRequested = true
      await state.task
    }
    if (!isCurrentConsumerActive(workspaceId)) return false
    if (state.task) {
      await state.task
    } else {
      state.forceSupabaseSyncRequested = false
      await synchronizeWorkspaceProductCache(workspaceId, state, 'supabase')
    }
    return state.lastStatus?.state === 'up_to_date'
  } finally {
    releaseProductCacheConsumer(workspaceId, state, true)
  }
}

export function getHybridProductCacheRuntimeStatus(workspaceId: string) {
  return runtimeStatus.get(workspaceId) ?? null
}
