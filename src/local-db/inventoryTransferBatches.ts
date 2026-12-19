import { firstProductRow, productRow, productRows } from '@/local-db/productSqlite'
import { currentStockOperation, setStockOperationRpc, usesLocalStockExecution } from './offlineStockContext'
import { assertLocalStockDemands } from './stockReservationData'
import { hasPendingOfflineStockOperations, runOfflineStockOperation } from './offlineStockOperations'
import Dexie from 'dexie'
import { getActiveBusinessUserId, isOnline } from '@/lib/network'
import { queryClient } from '@/query/queryClient'
import { queryKeys } from '@/query/queryKeys'
import { QUANTITY_EPSILON, isPositiveQuantity, roundQuantity } from '@/lib/quantity'
import { getSupabaseClientForTable } from '@/lib/supabaseSchema'
import { isRetriableWebRequestError, runSupabaseAction } from '@/lib/supabaseRequest'
import { generateId, toCamelCase, toSnakeCase } from '@/lib/utils'
import { isDemoWorkspaceMode, isHybridWorkspaceMode, isLocalWorkspaceMode } from '@/workspace/workspaceMode'
import i18n from '@/i18n/config'
import { getLocalModeSqliteConnection } from './localModeSqlite'
import { runCrudOperation, type CrudTraceHandle } from '@/dev/crud-debugger/trace'

import { db } from './database'
import { ensureProductStorageAssignment, removeProductStorageAssignment } from './productStorageAssignments'
import {
  assertCurrentUserCanAccessStorage,
} from './storagePermissions'
import {
  assertInventoryMutationConnectivity,
  fetchInventoryStorageSnapshotFromSupabase,
  hydrateInventoryProductStoragesFromSupabase,
  syncProductStockSnapshot,
} from './inventory'
import { buildInventoryMovementTransactionId } from './inventoryTransactions'
import {
  planStockBatchTransfer,
  cacheRemoteStockBatches,
  fetchStockBatchesForPositionsFromSupabase,
  type StockBatchTransferSelection,
} from './stockBatches'
import type {
  Inventory,
  InventoryTransaction,
  InventoryTransferBatch,
  InventoryTransferBatchAllocation,
  InventoryTransferTransaction,
  InventoryTransferTransactionType,
  Product,
  StockBatchAllocation,
  StockBatch,
} from './models'

export interface InventoryTransferBatchItemInput {
  productId: string
  quantity: number
  batchSelections?: StockBatchTransferSelection[]
}

export interface CreateInventoryTransferBatchInput {
  workspaceId: string
  batchId?: string
  sourceStorageId: string
  destinationStorageId: string
  items: InventoryTransferBatchItemInput[]
  sourceWorkspaceId?: string
  destinationWorkspaceId?: string
  sourceWorkspaceName?: string | null
  destinationWorkspaceName?: string | null
  transferType?: InventoryTransferTransactionType
  reorderRuleId?: string | null
  referenceType?: string | null
  notes?: string | null
  createdBy?: string | null
  transferredAt?: string
}

export interface InventoryTransferBatchItemResult {
  productId: string
  quantity: number
  batchAllocations: InventoryTransferBatchAllocation[]
  reverseBatchSelections: StockBatchTransferSelection[]
}

export type InventoryTransferProgressStage =
  | 'validatingAccess'
  | 'refreshingProductAssignments'
  | 'checkingStock'
  | 'preparing'
  | 'committing'
  | 'updatingCache'
  | 'evaluatingReorderRules'

export interface InventoryTransferBatchResult {
  batch: InventoryTransferBatch
  items: InventoryTransferBatchItemResult[]
  movedCount: number
  inventory?: Inventory[]
  stockBatches?: StockBatch[]
}

export interface InventoryTransferBatchHistoryItem {
  batch: InventoryTransferBatch
  productCount: number
  performedByName: string | null
  sourceIsBranch: boolean
  destinationIsBranch: boolean
}

export interface InventoryTransferBatchProductLine {
  transactionId: string
  productId: string
  productName: string
  sku: string
  quantity: number
  unit: string
  batchAllocations: InventoryTransferBatchAllocation[]
}

export interface InventoryTransferBatchDetails extends InventoryTransferBatchHistoryItem {
  products: InventoryTransferBatchProductLine[]
}

export interface InventoryTransferBatchHistoryQuery {
  workspaceId: string
  search?: string
  from?: string | null
  to?: string | null
  page: number
  pageSize: number
}

export interface InventoryTransferBatchHistoryPage {
  rows: InventoryTransferBatchHistoryItem[]
  totalCount: number
}

type LocalPayloadRow = { payload: string; product_count?: number | string }

function measureTransferStage<T>(
  trace: CrudTraceHandle | undefined,
  labelKey: string,
  layer: 'interaction' | 'application' | 'data' | 'network' | 'persistence' | 'response' | 'unknown',
  work: () => Promise<T> | T,
  detailsKey?: string,
) {
  return trace ? trace.measure(labelKey, layer, work, detailsKey) : work()
}

function parseLocalPayload<T>(value: string | null | undefined): T | null {
  if (!value) return null
  try {
    return JSON.parse(value) as T
  } catch {
    return null
  }
}

function historyBounds(query: InventoryTransferBatchHistoryQuery) {
  const offset = (Math.max(1, Math.trunc(query.page)) - 1) * Math.min(100, Math.max(1, Math.trunc(query.pageSize)))
  const limit = Math.min(100, Math.max(1, Math.trunc(query.pageSize)))
  return { offset, limit }
}

function localSqliteSearch(query: InventoryTransferBatchHistoryQuery) {
  const predicates = [
    "b.entity_type = 'inventory_transfer_batches'",
    'b.workspace_id = $1',
    "COALESCE(json_extract(b.payload, '$.isDeleted'), 0) = 0",
  ]
  const params: unknown[] = [query.workspaceId]
  if (query.from) {
    params.push(query.from)
    predicates.push(`json_extract(b.payload, '$.transferredAt') >= $${params.length}`)
  }
  if (query.to) {
    params.push(query.to)
    predicates.push(`json_extract(b.payload, '$.transferredAt') < $${params.length}`)
  }
  const search = query.search?.trim()
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`)
    const searchParameter = `$${params.length}`
    predicates.push(`(
      json_extract(b.payload, '$.transferNumber') LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
      OR json_extract(b.payload, '$.sourceWorkspaceName') LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
      OR json_extract(b.payload, '$.sourceStorageName') LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
      OR json_extract(b.payload, '$.destinationWorkspaceName') LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
      OR json_extract(b.payload, '$.destinationStorageName') LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
      OR EXISTS (
        SELECT 1 FROM local_entities actor
        WHERE actor.entity_type IN ('profiles', 'users')
          AND actor.entity_id = json_extract(b.payload, '$.performedBy')
          AND json_extract(actor.payload, '$.name') LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
      )
      OR EXISTS (
        SELECT 1
        FROM local_entities tx
        JOIN local_entities product
          ON product.entity_type = 'products'
          AND product.entity_id = json_extract(tx.payload, '$.productId')
        WHERE tx.entity_type = 'inventory_transactions'
          AND json_extract(tx.payload, '$.transferBatchId') = b.entity_id
          AND COALESCE(json_extract(tx.payload, '$.isDeleted'), 0) = 0
          AND (
            json_extract(product.payload, '$.name') LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
            OR json_extract(product.payload, '$.sku') LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
            OR
            json_extract(product.payload, '$.barcode') LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
            OR EXISTS (
              SELECT 1 FROM json_each(product.payload, '$.barcodes') AS product_barcode
              WHERE CAST(product_barcode.value AS TEXT) LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
            )
            OR EXISTS (
              SELECT 1 FROM local_entities barcode
              WHERE barcode.entity_type = 'product_barcodes'
                AND json_extract(barcode.payload, '$.productId') = json_extract(tx.payload, '$.productId')
                AND json_extract(barcode.payload, '$.barcode') LIKE ${searchParameter} ESCAPE '\\' COLLATE NOCASE
            )
          )
      )
    )`)
  }
  return { where: predicates.join(' AND '), params }
}

async function queryTransferBatchesFromSqlite(query: InventoryTransferBatchHistoryQuery): Promise<InventoryTransferBatchHistoryPage> {
  const connection = await getLocalModeSqliteConnection()
  if (!connection) throw new Error('Local transfer history is unavailable.')

  await connection.execute(`CREATE INDEX IF NOT EXISTS idx_local_transfer_batches_history
    ON local_entities (entity_type, workspace_id, json_extract(payload, '$.transferredAt'))`)
  await connection.execute(`CREATE INDEX IF NOT EXISTS idx_local_transfer_transactions_batch_product
    ON local_entities (entity_type, json_extract(payload, '$.transferBatchId'), json_extract(payload, '$.productId'))`)

  const { where, params } = localSqliteSearch(query)
  const [countRow] = await connection.select<Array<{ total_count: number }>>(
    `SELECT COUNT(*) AS total_count FROM local_entities b WHERE ${where}`,
    params,
  )
  const { offset, limit } = historyBounds(query)
  const rows = await connection.select<Array<LocalPayloadRow & { performed_by_name?: string | null }>>(
        `SELECT b.payload,
          (SELECT COUNT(DISTINCT json_extract(tx.payload, '$.productId'))
            FROM local_entities tx
            WHERE tx.entity_type = 'inventory_transactions'
              AND json_extract(tx.payload, '$.transferBatchId') = b.entity_id
              AND COALESCE(json_extract(tx.payload, '$.isDeleted'), 0) = 0
              AND json_extract(tx.payload, '$.transactionType') IN ('transfer_in', 'transfer_out')) AS product_count,
          (SELECT json_extract(actor.payload, '$.name')
            FROM local_entities actor
            WHERE actor.entity_type IN ('profiles', 'users')
              AND actor.entity_id = json_extract(b.payload, '$.performedBy')
            ORDER BY CASE actor.entity_type WHEN 'profiles' THEN 0 ELSE 1 END LIMIT 1) AS performed_by_name
        FROM local_entities b
        WHERE ${where}
        ORDER BY json_extract(b.payload, '$.transferredAt') DESC, b.entity_id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
  )

  return {
    totalCount: Number(countRow?.total_count) || 0,
    rows: rows.flatMap((row) => {
      const batch = parseLocalPayload<InventoryTransferBatch>(row.payload)
      if (!batch) return []
      return [{
        batch,
        productCount: Number(row.product_count) || 0,
        performedByName: row.performed_by_name ?? null,
        sourceIsBranch: false,
        destinationIsBranch: false,
      }]
    }),
  }
}

function mapRemoteHistoryRow(value: unknown): InventoryTransferBatchHistoryItem | null {
  const row = toCamelCase(value as Record<string, unknown>) as Record<string, unknown>
  const batchValue = row.batch
  if (!batchValue || typeof batchValue !== 'object') return null
  return {
    batch: toCamelCase(batchValue as Record<string, unknown>) as unknown as InventoryTransferBatch,
    productCount: Number(row.productCount) || 0,
    performedByName: typeof row.performedByName === 'string' ? row.performedByName : null,
    sourceIsBranch: row.sourceIsBranch === true,
    destinationIsBranch: row.destinationIsBranch === true,
  }
}

/** Fetches one indexed history page; Cloud and Hybrid use a server-side query. */
export async function fetchInventoryTransferBatchHistory(query: InventoryTransferBatchHistoryQuery): Promise<InventoryTransferBatchHistoryPage> {
  const workspaceId = query.workspaceId.trim()
  if (!workspaceId) return { rows: [], totalCount: 0 }
  const normalizedQuery = { ...query, workspaceId, ...historyBounds(query) }

  if (isLocalWorkspaceMode(workspaceId) && !isDemoWorkspaceMode(workspaceId)) {
    return queryTransferBatchesFromSqlite(normalizedQuery)
  }
  if (isDemoWorkspaceMode(workspaceId)) {
    return queryTransferBatchesFromDexie(normalizedQuery)
  }

  const client = getSupabaseClientForTable('inventory_transfer_batches')
  const response = await runSupabaseAction('inventoryTransferBatchHistory.page', () =>
    client.rpc('search_inventory_transfer_batches', {
      p_workspace_id: workspaceId,
      p_search: query.search?.trim() || null,
      p_from: query.from || null,
      p_to: query.to || null,
      p_page: Math.max(1, Math.trunc(query.page)),
      p_page_size: normalizedQuery.pageSize,
    }),
  )

  if (response.error) {
    if (isHybridWorkspaceMode(workspaceId) && !isOnline(workspaceId) && isRetriableWebRequestError(response.error)) {
      return queryTransferBatchesFromSqlite(normalizedQuery)
    }
    if (isDemoWorkspaceMode(workspaceId)) {
      return queryTransferBatchesFromDexie(normalizedQuery)
    }
    throw response.error
  }

  const result = response.data as { rows?: unknown[]; total_count?: number; totalCount?: number } | null
  return {
    rows: (result?.rows ?? []).flatMap((row) => {
      const mapped = mapRemoteHistoryRow(row)
      return mapped ? [mapped] : []
    }),
    totalCount: Number(result?.totalCount ?? result?.total_count) || 0,
  }
}

async function queryTransferBatchesFromDexie(query: InventoryTransferBatchHistoryQuery): Promise<InventoryTransferBatchHistoryPage> {
  const needle = query.search?.trim().toLocaleLowerCase()
  const { offset, limit } = historyBounds(query)
  const batchesByDate = db.inventory_transfer_batches
    .where('[workspaceId+transferredAt]')
    .between(
      [query.workspaceId, query.from ?? Dexie.minKey],
      [query.workspaceId, query.to ?? Dexie.maxKey],
      true,
      false,
    )
    .reverse()
    .and((batch) => !batch.isDeleted)

  if (!needle) {
    const totalCount = await batchesByDate.count()
    const pageBatches = await batchesByDate.offset(offset).limit(limit).toArray()
    return {
      rows: await enrichDexieTransferBatchRows(query.workspaceId, pageBatches),
      totalCount,
    }
  }

  // Search spans batch, actor, product, and barcode fields. Read these tables
  // once in batches instead of issuing one IndexedDB request per transfer.
  const batches = await batchesByDate.toArray()
  const enriched = await enrichDexieTransferBatchRows(query.workspaceId, batches, true)
  const filtered = enriched.filter(({ batch, performedByName, productIds, products, productBarcodes }) => {
    const metadata = [batch.transferNumber, batch.sourceWorkspaceName, batch.sourceStorageName,
      batch.destinationWorkspaceName, batch.destinationStorageName, performedByName]
      .filter(Boolean).join(' ').toLocaleLowerCase()
    const productMatch = [...productIds].some((productId) => {
      const product = products.get(productId)
      if (!product) return false
      const barcodes = productBarcodes.get(productId) ?? []
      return [product.name, product.sku, product.barcode, ...(product.barcodes ?? []), ...barcodes]
        .some((value) => value?.toLocaleLowerCase().includes(needle))
    })
    return metadata.includes(needle) || productMatch
  })

  return {
    rows: filtered.slice(offset, offset + limit).map(({ batch, productCount, performedByName }) => ({
      batch,
      productCount,
      performedByName,
      sourceIsBranch: false,
      destinationIsBranch: false,
    })),
    totalCount: filtered.length,
  }
}

async function enrichDexieTransferBatchRows(
  workspaceId: string,
  batches: InventoryTransferBatch[],
  includeSearchData = false,
): Promise<Array<InventoryTransferBatchHistoryItem & {
  productIds: Set<string>
  products: Map<string, Product>
  productBarcodes: Map<string, string[]>
}>> {
  if (batches.length === 0) return []

  const batchIds = new Set(batches.map((batch) => batch.id))
  const transactions = batches.length <= 100
    ? await db.inventory_transactions
      .where('[workspaceId+transferBatchId]')
      .anyOf(batches.map((batch) => [workspaceId, batch.id]))
      .and((row) => !row.isDeleted)
      .toArray()
    : await db.inventory_transactions
      .where('workspaceId')
      .equals(workspaceId)
      .and((row) => !row.isDeleted && Boolean(row.transferBatchId && batchIds.has(row.transferBatchId)))
      .toArray()
  const productIdsByBatch = new Map<string, Set<string>>()
  const allProductIds = new Set<string>()
  for (const transaction of transactions) {
    const productIds = productIdsByBatch.get(transaction.transferBatchId!) ?? new Set<string>()
    productIds.add(transaction.productId)
    productIdsByBatch.set(transaction.transferBatchId!, productIds)
    allProductIds.add(transaction.productId)
  }

  const performerIds = [...new Set(batches.flatMap((batch) => batch.performedBy ? [batch.performedBy] : []))]
  const [actors, products, barcodeRows] = await Promise.all([
    db.users.bulkGet(performerIds),
    includeSearchData ? db.products.bulkGet([...allProductIds]) : Promise.resolve([]),
    includeSearchData && allProductIds.size > 0
      ? db.product_barcodes.where('productId').anyOf([...allProductIds]).and((row) => !row.isDeleted).toArray()
      : Promise.resolve([]),
  ])
  const actorById = new Map(actors.flatMap((actor) => actor ? [[actor.id, actor] as const] : []))
  const productById = new Map(products.flatMap((product) => product ? [[product.id, product] as const] : []))
  const barcodeValuesByProductId = new Map<string, string[]>()
  for (const row of barcodeRows) {
    if (row.workspaceId !== workspaceId) continue
    const values = barcodeValuesByProductId.get(row.productId) ?? []
    values.push(row.barcode)
    barcodeValuesByProductId.set(row.productId, values)
  }

  return batches.map((batch) => {
    const productIds = productIdsByBatch.get(batch.id) ?? new Set<string>()
    return {
      batch,
      productCount: productIds.size,
      performedByName: batch.performedBy ? actorById.get(batch.performedBy)?.name ?? null : null,
      sourceIsBranch: false,
      destinationIsBranch: false,
      productIds,
      products: productById,
      productBarcodes: barcodeValuesByProductId,
    }
  })
}

/** Loads the requested batch and its transfer_out (or local-side) transaction lines. */
export async function fetchInventoryTransferBatchDetails(workspaceId: string, batchId: string): Promise<InventoryTransferBatchDetails | null> {
  const normalizedWorkspaceId = workspaceId.trim()
  if (!normalizedWorkspaceId || !batchId.trim()) return null
  if (isLocalWorkspaceMode(normalizedWorkspaceId) && !isDemoWorkspaceMode(normalizedWorkspaceId)) {
    return fetchTransferBatchDetailsFromSqlite(normalizedWorkspaceId, batchId)
  }
  if (isDemoWorkspaceMode(normalizedWorkspaceId)) {
    return fetchTransferBatchDetailsFromDexie(normalizedWorkspaceId, batchId)
  }

  const client = getSupabaseClientForTable('inventory_transfer_batches')
  const response = await runSupabaseAction('inventoryTransferBatchHistory.details', () =>
    client.rpc('get_inventory_transfer_batch_details', {
      p_workspace_id: normalizedWorkspaceId,
      p_batch_id: batchId,
    }),
  )
  if (response.error) {
    if (isHybridWorkspaceMode(normalizedWorkspaceId) && !isOnline(normalizedWorkspaceId) && isRetriableWebRequestError(response.error)) {
      return fetchTransferBatchDetailsFromSqlite(normalizedWorkspaceId, batchId)
    }
    if (isDemoWorkspaceMode(normalizedWorkspaceId)) {
      return fetchTransferBatchDetailsFromDexie(normalizedWorkspaceId, batchId)
    }
    throw response.error
  }

  const result = response.data as Record<string, unknown> | null
  if (!result?.batch) return null
  const mapped = toCamelCase(result) as Record<string, unknown>
  const batch = toCamelCase(mapped.batch as Record<string, unknown>) as unknown as InventoryTransferBatch
  const products = (Array.isArray(mapped.products) ? mapped.products : []).flatMap((value) => {
    if (!value || typeof value !== 'object') return []
    const row = toCamelCase(value as Record<string, unknown>)
    const batchAllocations = Array.isArray(row.batchAllocations)
      ? row.batchAllocations.flatMap((allocation) => allocation && typeof allocation === 'object'
        ? [toCamelCase(allocation as Record<string, unknown>) as unknown as InventoryTransferBatchAllocation]
        : [])
      : []
    return [{
      transactionId: String(row.transactionId ?? ''),
      productId: String(row.productId ?? ''),
      productName: String(row.productName ?? ''),
      sku: String(row.sku ?? ''),
      quantity: Math.abs(Number(row.quantity) || 0),
      unit: String(row.unit ?? ''),
      batchAllocations,
    }]
  })
  return {
    batch,
    productCount: products.length,
    products,
    performedByName: typeof mapped.performedByName === 'string' ? mapped.performedByName : null,
    sourceIsBranch: mapped.sourceIsBranch === true,
    destinationIsBranch: mapped.destinationIsBranch === true,
  }
}

async function fetchTransferBatchDetailsFromSqlite(workspaceId: string, batchId: string): Promise<InventoryTransferBatchDetails | null> {
  const connection = await getLocalModeSqliteConnection()
  if (!connection) throw new Error('Local transfer history is unavailable.')
  const rows = await connection.select<Array<{ payload: string }>>(
    `SELECT payload FROM local_entities WHERE entity_type = 'inventory_transfer_batches'
      AND entity_id = $1 AND workspace_id = $2 LIMIT 1`,
    [batchId, workspaceId],
  )
  const batch = parseLocalPayload<InventoryTransferBatch>(rows[0]?.payload)
  if (!batch || batch.isDeleted) return null
  const result = await connection.select<Array<{ tx_payload: string; product_payload: string | null; activity_payload: string | null }>>(
    `SELECT tx.payload AS tx_payload, product.payload AS product_payload,
      (SELECT activity.payload FROM local_entities activity
        WHERE activity.entity_type = 'inventory_transfer_transactions'
          AND json_extract(activity.payload, '$.workspaceId') = $1
          AND json_extract(activity.payload, '$.productId') = json_extract(tx.payload, '$.productId')
          AND json_extract(activity.payload, '$.createdAt') = json_extract(tx.payload, '$.createdAt')
          AND COALESCE(json_extract(activity.payload, '$.isDeleted'), 0) = 0 LIMIT 1) AS activity_payload
     FROM local_entities tx
     LEFT JOIN local_entities product ON product.entity_type = 'products'
       AND product.entity_id = json_extract(tx.payload, '$.productId')
     WHERE tx.entity_type = 'inventory_transactions'
       AND json_extract(tx.payload, '$.transferBatchId') = $2
       AND COALESCE(json_extract(tx.payload, '$.isDeleted'), 0) = 0
       AND json_extract(tx.payload, '$.transactionType') IN ('transfer_in', 'transfer_out')
     ORDER BY CASE json_extract(tx.payload, '$.transactionType') WHEN 'transfer_out' THEN 0 ELSE 1 END`,
    [workspaceId, batchId],
  )
  const byProduct = new Map<string, InventoryTransferBatchProductLine>()
  for (const row of result) {
    const tx = parseLocalPayload<InventoryTransaction>(row.tx_payload)
    const product = parseLocalPayload<Product>(row.product_payload)
    if (!tx || byProduct.has(tx.productId)) continue
    const activity = parseLocalPayload<InventoryTransferTransaction>(row.activity_payload)
    byProduct.set(tx.productId, {
      transactionId: tx.id,
      productId: tx.productId,
      productName: product?.name ?? '',
      sku: product?.sku ?? '',
      quantity: Math.abs(tx.quantityDelta),
      unit: product?.unit ?? '',
      batchAllocations: activity?.batchAllocations ?? [],
    })
  }
  const actors = batch.performedBy ? await connection.select<Array<{ name: string | null }>>(
    `SELECT json_extract(payload, '$.name') AS name FROM local_entities
      WHERE entity_type IN ('profiles', 'users') AND entity_id = $1
      ORDER BY CASE entity_type WHEN 'profiles' THEN 0 ELSE 1 END LIMIT 1`,
    [batch.performedBy],
  ) : []
  const products = [...byProduct.values()]
  return { batch, productCount: products.length, products, performedByName: actors[0]?.name ?? null,
    sourceIsBranch: false, destinationIsBranch: false }
}

async function fetchTransferBatchDetailsFromDexie(workspaceId: string, batchId: string): Promise<InventoryTransferBatchDetails | null> {
  const batch = await productRow(db.inventory_transfer_batches, batchId, workspaceId)
  if (!batch || batch.workspaceId !== workspaceId || batch.isDeleted) return null
  const transactions = await productRows(db.inventory_transactions, workspaceId, { transferBatchId: batchId, isDeleted: false },
      () => db.inventory_transactions.where('[workspaceId+transferBatchId]')
    .equals([workspaceId, batchId]).and((row) => !row.isDeleted).toArray())
  const byProduct = new Map<string, InventoryTransferBatchProductLine>()
  for (const tx of transactions.sort((left, right) => left.transactionType === 'transfer_out' ? -1 : right.transactionType === 'transfer_out' ? 1 : 0)) {
    if (byProduct.has(tx.productId)) continue
    const product = await productRow(db.products, tx.productId, workspaceId)
    const activity = await firstProductRow(db.inventory_transfer_transactions, workspaceId, { productId: tx.productId, isDeleted: false, createdAt: tx.createdAt },
        () => db.inventory_transfer_transactions.where('[workspaceId+productId]')
      .equals([workspaceId, tx.productId]).and((row) => row.createdAt === tx.createdAt && !row.isDeleted).first())
    byProduct.set(tx.productId, { transactionId: tx.id, productId: tx.productId,
      productName: product?.name ?? '', sku: product?.sku ?? '', quantity: Math.abs(tx.quantityDelta),
      unit: product?.unit ?? '', batchAllocations: activity?.batchAllocations ?? [] })
  }
  const actor = batch.performedBy ? await db.users.get(batch.performedBy) : undefined
  const products = [...byProduct.values()]
  return { batch, productCount: products.length, products, performedByName: actor?.name ?? null,
    sourceIsBranch: false, destinationIsBranch: false }
}

interface PlannedItem extends InventoryTransferBatchItemInput {
  quantity: number
  sourcePreviousQuantity: number
  destinationPreviousQuantity: number
  sourceInventoryRow: Inventory | null
  destinationInventoryRow: Inventory | null
  batchAllocations: StockBatchAllocation[]
  unbatchedQuantity: number
  transferBatchAllocations: InventoryTransferBatchAllocation[]
}

interface StockBatchChange {
  expectedVersion: number
  row: StockBatch
}

interface TransferAuthoritativeStockSnapshot {
  inventory: Inventory[]
  stockBatches: StockBatch[]
}

function getPositionRow(rows: Inventory[], workspaceId: string) {
  return rows.find((row) => row.workspaceId === workspaceId && !row.isDeleted)
    ?? rows.find((row) => row.workspaceId === workspaceId)
    ?? null
}

async function getInventoryPosition(workspaceId: string, productId: string, storageId: string) {
  const rows = await productRows(db.inventory, workspaceId, { productId, storageId },
      () => db.inventory
    .where('[productId+storageId]')
    .equals([productId, storageId])
    .toArray())
  return getPositionRow(rows, workspaceId)
}

function normalizeItems(items: InventoryTransferBatchItemInput[]) {
  const byProductId = new Map<string, InventoryTransferBatchItemInput>()

  for (const item of items) {
    const productId = item.productId.trim()
    const quantity = Number(item.quantity)
    if (!productId || !isPositiveQuantity(quantity)) {
      throw new Error('Each transfer product must have a valid quantity')
    }

    const existing = byProductId.get(productId)
    if (!existing) {
      byProductId.set(productId, {
        productId,
        quantity: roundQuantity(quantity),
        ...(item.batchSelections !== undefined
          ? { batchSelections: item.batchSelections.map((selection) => ({ ...selection })) }
          : {}),
      })
      continue
    }

    byProductId.set(productId, {
      productId,
      quantity: roundQuantity(existing.quantity + quantity),
      ...(existing.batchSelections !== undefined && item.batchSelections !== undefined
        ? { batchSelections: [...existing.batchSelections, ...item.batchSelections] }
        : {}),
    })
  }

  if (byProductId.size === 0) {
    throw new Error('At least one product must be selected')
  }
  return Array.from(byProductId.values())
}

function isBatchCompatible(batch: StockBatch, allocation: StockBatchAllocation) {
  return batch.price === Number(allocation.price ?? batch.price)
    && batch.costPrice === Number(allocation.costPrice ?? batch.costPrice)
    && batch.currency === (allocation.currency ?? batch.currency)
    && (batch.expiryDate ?? null) === (allocation.expiryDate ?? null)
    && (batch.manufacturingDate ?? null) === (allocation.manufacturingDate ?? null)
}

async function prepareStockBatchChanges(
  workspaceId: string,
  sourceStorageId: string,
  destinationStorageId: string,
  items: PlannedItem[],
  timestamp: string,
  authoritativeStockBatches?: StockBatch[],
) {
  const changesByBatchId = new Map<string, StockBatchChange>()
  const destinationBatchByKey = new Map<string, StockBatch>()

  for (const item of items) {
    const sourceBatches = authoritativeStockBatches
      ? authoritativeStockBatches.filter((batch) => batch.productId === item.productId && batch.storageId === sourceStorageId && !batch.isDeleted)
      : await productRows(db.stock_batches, workspaceId, { productId: item.productId, storageId: sourceStorageId, isDeleted: false },
          () => db.stock_batches
        .where('[productId+storageId]')
        .equals([item.productId, sourceStorageId])
        .and((batch) => batch.workspaceId === workspaceId && !batch.isDeleted)
        .toArray())
    const destinationBatches = authoritativeStockBatches
      ? authoritativeStockBatches.filter((batch) => batch.productId === item.productId && batch.storageId === destinationStorageId)
      : await productRows(db.stock_batches, workspaceId, { productId: item.productId, storageId: destinationStorageId },
          () => db.stock_batches
        .where('[productId+storageId]')
        .equals([item.productId, destinationStorageId])
        .and((batch) => batch.workspaceId === workspaceId)
        .toArray())

    for (const batch of destinationBatches) {
      const key = `${item.productId}:${batch.batchNumber.trim().toLocaleLowerCase()}`
      const existing = destinationBatchByKey.get(key)
      if (!existing || (existing.isDeleted && !batch.isDeleted)) {
        destinationBatchByKey.set(key, batch)
      }
    }

    const sourceById = new Map(sourceBatches.map((batch) => [batch.id, batch] as const))
    const transferAllocations: InventoryTransferBatchAllocation[] = []
    for (const allocation of item.batchAllocations) {
      const sourceBatch = sourceById.get(allocation.batchId)
      if (!sourceBatch || sourceBatch.quantity - allocation.quantity < -QUANTITY_EPSILON) {
        throw new Error(`Batch ${allocation.batchNumber} does not have enough stock`)
      }

      const sourceChange = changesByBatchId.get(sourceBatch.id)
      const sourceBase = sourceChange?.row ?? sourceBatch
      const sourceNextQuantity = roundQuantity(sourceBase.quantity - allocation.quantity)
      changesByBatchId.set(sourceBatch.id, {
        expectedVersion: sourceChange?.expectedVersion ?? sourceBatch.version,
        row: {
          ...sourceBase,
          quantity: Math.max(0, sourceNextQuantity),
          isDeleted: sourceNextQuantity <= QUANTITY_EPSILON,
          updatedAt: timestamp,
          version: (sourceChange?.expectedVersion ?? sourceBatch.version) + 1,
        },
      })

      const batchKey = `${item.productId}:${allocation.batchNumber.trim().toLocaleLowerCase()}`
      const targetExisting = destinationBatchByKey.get(batchKey)
      if (targetExisting && !isBatchCompatible(targetExisting, allocation)) {
        throw new Error(`Destination batch ${allocation.batchNumber} has different pricing or dates`)
      }

      const targetChange = targetExisting ? changesByBatchId.get(targetExisting.id) : undefined
      const targetBase = targetChange?.row ?? targetExisting
      const targetId = targetBase?.id ?? generateId()
      const targetNextQuantity = roundQuantity((targetBase?.quantity ?? 0) + allocation.quantity)
      const expectedVersion = targetChange?.expectedVersion ?? targetBase?.version ?? 0
      const targetRow: StockBatch = targetBase
        ? {
            ...targetBase,
            quantity: targetNextQuantity,
            isDeleted: false,
            updatedAt: timestamp,
            version: expectedVersion + 1,
          }
        : {
            id: targetId,
            workspaceId,
            productId: item.productId,
            storageId: destinationStorageId,
            batchNumber: allocation.batchNumber,
            quantity: targetNextQuantity,
            price: Number(allocation.price ?? 0),
            costPrice: Number(allocation.costPrice ?? 0),
            currency: allocation.currency ?? 'usd',
            expiryDate: allocation.expiryDate ?? null,
            manufacturingDate: allocation.manufacturingDate ?? null,
            notes: sourceBatch.notes ?? null,
            sourcePurchaseOrderId: null,
            sourcePurchaseOrderItemId: null,
            createdAt: timestamp,
            updatedAt: timestamp,
            version: 1,
            isDeleted: false,
            syncStatus: 'synced',
            lastSyncedAt: timestamp,
          }
      changesByBatchId.set(targetId, { expectedVersion, row: targetRow })
      destinationBatchByKey.set(batchKey, targetRow)
      transferAllocations.push({
        sourceBatchId: sourceBatch.id,
        destinationBatchId: targetId,
        batchNumber: allocation.batchNumber,
        quantity: allocation.quantity,
        price: allocation.price ?? null,
        costPrice: allocation.costPrice ?? null,
        currency: allocation.currency ?? null,
        expiryDate: allocation.expiryDate ?? null,
        manufacturingDate: allocation.manufacturingDate ?? null,
      })
    }
    item.transferBatchAllocations = transferAllocations
  }

  return Array.from(changesByBatchId.values())
}

async function prepareItems(
  workspaceId: string,
  sourceStorageId: string,
  destinationStorageId: string,
  items: InventoryTransferBatchItemInput[],
  timestamp: string,
  authoritativeSnapshot?: TransferAuthoritativeStockSnapshot,
) {
  const plannedItems: PlannedItem[] = []
  for (const input of items) {
    const [sourceInventoryRow, destinationInventoryRow] = authoritativeSnapshot
      ? [
          getPositionRow(authoritativeSnapshot.inventory.filter((row) => row.productId === input.productId && row.storageId === sourceStorageId), workspaceId),
          getPositionRow(authoritativeSnapshot.inventory.filter((row) => row.productId === input.productId && row.storageId === destinationStorageId), workspaceId),
        ] as const
      : await Promise.all([
          getInventoryPosition(workspaceId, input.productId, sourceStorageId),
          getInventoryPosition(workspaceId, input.productId, destinationStorageId),
        ])
    const sourcePreviousQuantity = sourceInventoryRow && !sourceInventoryRow.isDeleted
      ? roundQuantity(sourceInventoryRow.quantity)
      : 0
    const destinationPreviousQuantity = destinationInventoryRow && !destinationInventoryRow.isDeleted
      ? roundQuantity(destinationInventoryRow.quantity)
      : 0
    const batches = authoritativeSnapshot
      ? authoritativeSnapshot.stockBatches.filter((batch) => batch.productId === input.productId && batch.storageId === sourceStorageId && !batch.isDeleted)
      : await productRows(db.stock_batches, workspaceId, { productId: input.productId, storageId: sourceStorageId, isDeleted: false },
          () => db.stock_batches
        .where('[productId+storageId]')
        .equals([input.productId, sourceStorageId])
        .and((batch) => batch.workspaceId === workspaceId && !batch.isDeleted)
        .toArray())
    const plan = planStockBatchTransfer({
      inventoryQuantity: sourcePreviousQuantity,
      batches,
      requestedQuantity: input.quantity,
      selectedBatchAllocations: input.batchSelections,
    })
    plannedItems.push({
      ...input,
      quantity: roundQuantity(input.quantity),
      sourcePreviousQuantity,
      destinationPreviousQuantity,
      sourceInventoryRow,
      destinationInventoryRow,
      batchAllocations: plan.batchAllocations,
      unbatchedQuantity: plan.unbatchedQuantity,
      transferBatchAllocations: [],
    })
  }

  const stockBatchChanges = await prepareStockBatchChanges(
    workspaceId,
    sourceStorageId,
    destinationStorageId,
    plannedItems,
    timestamp,
    authoritativeSnapshot?.stockBatches,
  )
  return { plannedItems, stockBatchChanges }
}

function buildTransferActivityRows(input: {
  workspaceId: string
  sourceStorageId: string
  destinationStorageId: string
  batch: InventoryTransferBatch
  transferType: InventoryTransferTransactionType
  reorderRuleId?: string | null
  items: PlannedItem[]
}) {
  const queuedOffline = !!currentStockOperation(input.workspaceId)
  return input.items.map((item): InventoryTransferTransaction => ({
    id: generateId(),
    workspaceId: input.workspaceId,
    productId: item.productId,
    sourceStorageId: input.sourceStorageId,
    destinationStorageId: input.destinationStorageId,
    quantity: item.quantity,
    batchAllocations: item.transferBatchAllocations,
    transferType: input.transferType,
    reorderRuleId: input.reorderRuleId ?? null,
    sourceWorkspaceId: input.batch.sourceWorkspaceId,
    destinationWorkspaceId: input.batch.destinationWorkspaceId,
    sourceWorkspaceName: input.batch.sourceWorkspaceName ?? null,
    destinationWorkspaceName: input.batch.destinationWorkspaceName ?? null,
    sourceStorageName: input.batch.sourceStorageName ?? null,
    destinationStorageName: input.batch.destinationStorageName ?? null,
    createdAt: input.batch.transferredAt,
    updatedAt: input.batch.transferredAt,
    version: 1,
    isDeleted: false,
    syncStatus: queuedOffline ? 'pending' : 'synced',
    lastSyncedAt: queuedOffline ? null : input.batch.lastSyncedAt,
  }))
}

function serializeTransferActivityRow(row: InventoryTransferTransaction) {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    product_id: row.productId,
    source_storage_id: row.sourceStorageId,
    destination_storage_id: row.destinationStorageId,
    quantity: row.quantity,
    batch_allocations: row.batchAllocations,
    transfer_type: row.transferType,
    reorder_rule_id: row.reorderRuleId,
    source_workspace_id: row.sourceWorkspaceId,
    destination_workspace_id: row.destinationWorkspaceId,
    source_workspace_name: row.sourceWorkspaceName,
    destination_workspace_name: row.destinationWorkspaceName,
    source_storage_name: row.sourceStorageName,
    destination_storage_name: row.destinationStorageName,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function getTransferTransactionRows(input: {
  batchId: string
  workspaceId: string
  sourceStorageId: string
  destinationStorageId: string
  createdBy: string | null
  timestamp: string
  referenceType: string
  notes: string | null
  items: PlannedItem[]
  local: boolean
}) {
  const inventoryRows: Inventory[] = []
  const transactions: InventoryTransaction[] = []

  for (const item of input.items) {
    const positions = [
      {
        storageId: input.sourceStorageId,
        oldRow: item.sourceInventoryRow,
        previousQuantity: item.sourcePreviousQuantity,
        quantity: roundQuantity(Math.max(item.sourcePreviousQuantity - item.quantity, 0)),
        transactionType: 'transfer_out' as const,
        delta: -item.quantity,
      },
      {
        storageId: input.destinationStorageId,
        oldRow: item.destinationInventoryRow,
        previousQuantity: item.destinationPreviousQuantity,
        quantity: roundQuantity(item.destinationPreviousQuantity + item.quantity),
        transactionType: 'transfer_in' as const,
        delta: item.quantity,
      },
    ]

    for (const position of positions) {
      const version = (position.oldRow?.version ?? 0) + 1
      const row: Inventory = {
        id: position.oldRow?.id ?? generateId(),
        workspaceId: input.workspaceId,
        productId: item.productId,
        storageId: position.storageId,
        quantity: position.quantity,
        createdAt: position.oldRow?.createdAt ?? input.timestamp,
        updatedAt: input.timestamp,
        version,
        isDeleted: position.quantity <= QUANTITY_EPSILON,
        syncStatus: 'synced',
        lastSyncedAt: input.local ? input.timestamp : null,
      }
      inventoryRows.push(row)
      transactions.push({
        id: buildInventoryMovementTransactionId(input.workspaceId, item.productId, position.storageId, version),
        workspaceId: input.workspaceId,
        productId: item.productId,
        storageId: position.storageId,
        transferBatchId: input.batchId,
        transactionType: position.transactionType,
        quantityDelta: roundQuantity(position.delta),
        previousQuantity: position.previousQuantity,
        newQuantity: position.quantity,
        adjustmentReason: null,
        referenceId: input.batchId,
        referenceType: input.referenceType,
        notes: input.notes,
        createdBy: input.createdBy,
        createdAt: input.timestamp,
        updatedAt: input.timestamp,
        version: 1,
        isDeleted: false,
        syncStatus: 'synced',
        lastSyncedAt: input.local ? input.timestamp : null,
      })
    }
  }

  return { inventoryRows, transactions }
}

async function createLocalTransferBatch(
  input: CreateInventoryTransferBatchInput,
  batchId: string,
  timestamp: string,
  trace?: CrudTraceHandle,
  onProgress?: (stage: InventoryTransferProgressStage) => void,
) {
  const workspaceId = input.workspaceId
  const sourceStorageId = input.sourceStorageId.trim()
  const destinationStorageId = input.destinationStorageId.trim()
  const items = normalizeItems(input.items)
  const createdBy = input.createdBy ?? getActiveBusinessUserId() ?? null

  onProgress?.('committing')
  const committed = await measureTransferStage(trace, 'crudDebugger.stages.inventoryTransferLocalCommit', 'persistence', () => db.transaction(
    'rw',
    [
      db.inventory,
      db.inventory_transactions,
      db.inventory_transfer_batches,
      db.inventory_transfer_sequences,
      db.sales_orders,
      db.inventory_transfer_transactions,
      db.stock_batches,
      db.products,
      db.storages,
      db.workspaces,
    ],
    async () => {
      const { plannedItems, stockBatchChanges } = await prepareItems(
        workspaceId,
        sourceStorageId,
        destinationStorageId,
        items,
        timestamp,
      )
      await assertLocalStockDemands(workspaceId, plannedItems.map(item => ({ productId: item.productId, storageId: sourceStorageId, quantity: item.quantity })))
      const { inventoryRows, transactions } = getTransferTransactionRows({
        batchId,
        workspaceId,
        sourceStorageId,
        destinationStorageId,
        createdBy,
        timestamp,
        referenceType: input.referenceType?.trim() || 'inventory_transfer',
        notes: input.notes?.trim() || null,
        items: plannedItems,
        local: true,
      })

      const existingSequence = await productRow(db.inventory_transfer_sequences, workspaceId, workspaceId)
      const nextSequence = (existingSequence?.lastSequence ?? 0) + 1
      await db.inventory_transfer_sequences.put({
        workspaceId,
        lastSequence: nextSequence,
        updatedAt: timestamp,
      })

      const sourceStorage = await productRow(db.storages, sourceStorageId, workspaceId)
      const destinationStorage = await productRow(db.storages, destinationStorageId, workspaceId)
      const currentWorkspace = await db.workspaces.get(workspaceId)
      const [sourceWorkspace, destinationWorkspace] = await Promise.all([
        input.sourceWorkspaceId && input.sourceWorkspaceId !== workspaceId
          ? db.workspaces.get(input.sourceWorkspaceId)
          : Promise.resolve(currentWorkspace),
        input.destinationWorkspaceId && input.destinationWorkspaceId !== workspaceId
          ? db.workspaces.get(input.destinationWorkspaceId)
          : Promise.resolve(currentWorkspace),
      ])
      const batchRow: InventoryTransferBatch = {
        id: batchId,
        workspaceId,
        transferNumber: currentStockOperation(workspaceId) ? `LOCAL-${batchId}` : `TRF-${String(nextSequence).padStart(5, '0')}`,
        sourceWorkspaceId: input.sourceWorkspaceId || workspaceId,
        sourceWorkspaceName: input.sourceWorkspaceName ?? sourceWorkspace?.name ?? null,
        sourceStorageId,
        sourceStorageName: sourceStorage?.name ?? null,
        destinationWorkspaceId: input.destinationWorkspaceId || workspaceId,
        destinationWorkspaceName: input.destinationWorkspaceName ?? destinationWorkspace?.name ?? null,
        destinationStorageId,
        destinationStorageName: destinationStorage?.name ?? null,
        performedBy: createdBy,
        transferredAt: timestamp,
        status: 'completed',
        notes: input.notes?.trim() || null,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 1,
        isDeleted: false,
        syncStatus: 'synced',
        lastSyncedAt: timestamp,
      }
      const transferActivityRows = buildTransferActivityRows({
        workspaceId,
        sourceStorageId,
        destinationStorageId,
        batch: batchRow,
        transferType: input.transferType ?? 'manual',
        reorderRuleId: input.reorderRuleId,
        items: plannedItems,
      })

      await db.inventory_transfer_batches.add(batchRow)
      const movementByPosition = new Map(transactions.map(row => [`${row.productId}:${row.storageId}`, row]))
      setStockOperationRpc(workspaceId, { name: 'apply_inventory_transfer_batch', args: {
        p_operation_id: batchId,
        p_payload: {
          batch: { ...toSnakeCase({ ...batchRow }), created_by: createdBy },
          inventory_changes: inventoryRows.map(row => {
            const movement = movementByPosition.get(`${row.productId}:${row.storageId}`)
            return { id: row.id, workspace_id: workspaceId, product_id: row.productId, storage_id: row.storageId,
              quantity: row.quantity, expected_version: row.version - 1, transfer_item_id: row.productId,
              transfer_side: row.storageId === sourceStorageId ? 'source' : 'destination', quantity_delta: movement?.quantityDelta,
              audit_transaction_type: movement?.transactionType, audit_reference_id: batchId,
              audit_reference_type: movement?.referenceType, audit_notes: movement?.notes, audit_created_by: createdBy }
          }),
          stock_batch_changes: stockBatchChanges.map(change => ({ expected_version: change.expectedVersion, row: toSnakeCase({ ...change.row }) })),
          transfer_activity_changes: transferActivityRows.map(serializeTransferActivityRow),
        },
      } })
      await db.inventory.bulkPut(inventoryRows)
      await db.inventory_transactions.bulkPut(transactions)
      await db.inventory_transfer_transactions.bulkPut(transferActivityRows)
      if (stockBatchChanges.length > 0) {
        await db.stock_batches.bulkPut(stockBatchChanges.map(({ row }) => ({
          ...row,
          syncStatus: 'synced' as const,
          lastSyncedAt: timestamp,
        })))
      }
      for (const productId of new Set(items.map((item) => item.productId))) {
        await syncProductStockSnapshot(productId, timestamp, 'local')
      }
      return { batch: batchRow, plannedItems }
    },
  ), 'crudDebugger.details.localModePersistence')

  onProgress?.('updatingCache')
  await measureTransferStage(trace, 'crudDebugger.stages.inventoryTransferAssignmentCache', 'persistence', () => Promise.all(committed.plannedItems.flatMap((item) => [
    ensureProductStorageAssignment(workspaceId, item.productId, sourceStorageId, { remoteHydration: true }),
    ensureProductStorageAssignment(workspaceId, item.productId, destinationStorageId, { remoteHydration: true }),
  ])), 'crudDebugger.details.inventoryTransferLocalCache')
  const emptiedSourceProducts = await Promise.all(committed.plannedItems.map(async (item) => {
    const remaining = await firstProductRow(db.inventory, workspaceId, { storageId: sourceStorageId, productId: item.productId, isDeleted: false, positive: true },
        () => db.inventory
      .where('[workspaceId+storageId+productId]')
      .equals([workspaceId, sourceStorageId, item.productId])
      .and((row) => !row.isDeleted && isPositiveQuantity(row.quantity))
      .first())
    return remaining ? null : item.productId
  }))
  await Promise.all(Array.from(new Set(emptiedSourceProducts.filter((productId): productId is string => !!productId)))
    .map((productId) => removeProductStorageAssignment(workspaceId, productId, sourceStorageId)))

  return {
    batch: committed.batch,
    items: committed.plannedItems.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      batchAllocations: item.transferBatchAllocations,
      reverseBatchSelections: item.transferBatchAllocations.map((allocation) => ({
        batchId: allocation.destinationBatchId,
        quantity: allocation.quantity,
      })),
    })),
    movedCount: committed.plannedItems.length,
  } satisfies InventoryTransferBatchResult
}
async function createRemoteTransferBatch(
  input: CreateInventoryTransferBatchInput,
  batchId: string,
  timestamp: string,
  trace?: CrudTraceHandle,
  onProgress?: (stage: InventoryTransferProgressStage) => void,
) {
  const workspaceId = input.workspaceId
  const sourceStorageId = input.sourceStorageId.trim()
  const destinationStorageId = input.destinationStorageId.trim()
  const items = normalizeItems(input.items)

  onProgress?.('refreshingProductAssignments')
  await measureTransferStage(trace, 'crudDebugger.stages.inventoryTransferProductStorageHydration', 'network', () => Promise.all(items.map((item) => hydrateInventoryProductStoragesFromSupabase(
    workspaceId,
    item.productId,
    [sourceStorageId, destinationStorageId],
    { requireAuthoritative: true },
  ))), 'crudDebugger.details.inventoryTransferSupabaseRoundTrip')
  const productIds = items.map((item) => item.productId)
  const [sourceStorage, destinationStorage, workspace] = await measureTransferStage(trace, 'crudDebugger.stages.inventoryTransferStorageLookup', 'data', () => Promise.all([
    productRow(db.storages, sourceStorageId, workspaceId),
    productRow(db.storages, destinationStorageId, workspaceId),
    db.workspaces.get(workspaceId),
  ]), 'crudDebugger.details.inventoryTransferLocalCache')
  const createdBy = input.createdBy ?? getActiveBusinessUserId() ?? null
  const client = getSupabaseClientForTable('inventory')
  let plannedItems: PlannedItem[] = []
  let transferActivityRows: InventoryTransferTransaction[] = []
  let result: Record<string, unknown> | null = null
  let authoritativeStockBatches: StockBatch[] = []

  // A concurrent stock movement can invalidate the versions read before commit.
  // Refresh and rebuild the requested transfer once so a harmless race does
  // not force the user to start over.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      console.warn('[InventoryTransfer] Stock changed before commit; refreshing and retrying once.', {
        workspaceId,
        sourceStorageId,
        destinationStorageId,
        productIds,
      })
    }

    onProgress?.('checkingStock')
    const stockRead = await measureTransferStage(
      trace,
      'crudDebugger.stages.inventoryTransferAuthoritativeRead',
      'network',
      async () => {
        const [sourceSnapshot, destinationSnapshot, authoritativeStockBatches] = await Promise.all([
          fetchInventoryStorageSnapshotFromSupabase(workspaceId, sourceStorageId, {
            includeDeletedInventoryRows: true,
          }),
          fetchInventoryStorageSnapshotFromSupabase(workspaceId, destinationStorageId, {
            includeDeletedInventoryRows: true,
          }),
          fetchStockBatchesForPositionsFromSupabase(
            workspaceId,
            productIds,
            [sourceStorageId, destinationStorageId],
          ),
        ])
        return { sourceSnapshot, destinationSnapshot, authoritativeStockBatches }
      },
      'crudDebugger.details.inventoryTransferSupabaseRoundTrip',
    )
    const { sourceSnapshot, destinationSnapshot } = stockRead
    authoritativeStockBatches = stockRead.authoritativeStockBatches

    onProgress?.('preparing')
    const prepared = await measureTransferStage(trace, 'crudDebugger.stages.inventoryTransferPreparation', 'application', () => prepareItems(
      workspaceId,
      sourceStorageId,
      destinationStorageId,
      items,
      timestamp,
      {
        inventory: [...sourceSnapshot.inventory, ...destinationSnapshot.inventory],
        stockBatches: authoritativeStockBatches,
      },
    ))
    plannedItems = prepared.plannedItems

    const activityBatch: InventoryTransferBatch = {
      id: batchId,
      workspaceId,
      transferNumber: '',
      sourceWorkspaceId: input.sourceWorkspaceId || workspaceId,
      sourceWorkspaceName: input.sourceWorkspaceName ?? workspace?.name ?? null,
      sourceStorageId,
      sourceStorageName: sourceStorage?.name ?? null,
      destinationWorkspaceId: input.destinationWorkspaceId || workspaceId,
      destinationWorkspaceName: input.destinationWorkspaceName ?? workspace?.name ?? null,
      destinationStorageId,
      destinationStorageName: destinationStorage?.name ?? null,
      performedBy: createdBy,
      transferredAt: timestamp,
      status: 'completed',
      notes: input.notes?.trim() || null,
      createdAt: timestamp,
      updatedAt: timestamp,
      version: 1,
      isDeleted: false,
      syncStatus: 'synced',
      lastSyncedAt: timestamp,
    }
    transferActivityRows = buildTransferActivityRows({
      workspaceId,
      sourceStorageId,
      destinationStorageId,
      batch: activityBatch,
      transferType: input.transferType ?? 'manual',
      reorderRuleId: input.reorderRuleId,
      items: plannedItems,
    })

    const { inventoryRows, transactions } = getTransferTransactionRows({
      batchId,
      workspaceId,
      sourceStorageId,
      destinationStorageId,
      createdBy,
      timestamp,
      referenceType: input.referenceType?.trim() || 'inventory_transfer',
      notes: input.notes?.trim() || null,
      items: plannedItems,
      local: false,
    })
    const transactionByPosition = new Map(transactions.map((transaction) => [
      `${transaction.productId}:${transaction.storageId}`,
      transaction,
    ]))
    const payload = {
      batch: {
        id: batchId,
        workspace_id: workspaceId,
        source_workspace_id: input.sourceWorkspaceId || workspaceId,
        source_workspace_name: input.sourceWorkspaceName ?? workspace?.name ?? null,
        source_storage_id: sourceStorageId,
        source_storage_name: sourceStorage?.name ?? null,
        destination_workspace_id: input.destinationWorkspaceId || workspaceId,
        destination_workspace_name: input.destinationWorkspaceName ?? workspace?.name ?? null,
        destination_storage_id: destinationStorageId,
        destination_storage_name: destinationStorage?.name ?? null,
        transferred_at: timestamp,
        status: 'completed',
        notes: input.notes?.trim() || null,
        created_by: createdBy,
      },
      inventory_changes: inventoryRows.map((row) => {
        const movement = transactionByPosition.get(`${row.productId}:${row.storageId}`)
        return {
          id: row.id,
          workspace_id: row.workspaceId,
          product_id: row.productId,
          storage_id: row.storageId,
          quantity: row.quantity,
          expected_version: row.version - 1,
          transfer_item_id: row.productId,
          transfer_side: row.storageId === sourceStorageId ? 'source' : 'destination',
          quantity_delta: movement?.quantityDelta,
          audit_transaction_type: movement?.transactionType,
          audit_reference_id: batchId,
          audit_reference_type: movement?.referenceType,
          audit_notes: movement?.notes,
          audit_created_by: createdBy,
        }
      }),
      stock_batch_changes: prepared.stockBatchChanges.map((change) => ({
        expected_version: change.expectedVersion,
        row: toSnakeCase({ ...change.row }),
      })),
      transfer_activity_changes: transferActivityRows.map(serializeTransferActivityRow),
    }

    const execute = () => runSupabaseAction(
      'inventory.transfer_batch.commit',
      () => client.rpc('apply_inventory_transfer_batch', {
        p_operation_id: batchId,
        p_payload: payload,
      }),
    )
    onProgress?.('committing')
    const response = await measureTransferStage(trace, 'crudDebugger.stages.inventoryTransferRemoteCommit', 'network', async () => {
      let response = await execute()
      if (response.error && isRetriableWebRequestError(response.error)) {
        response = await execute()
      }
      if (response.error) {
        throw response.error
      }
      return response
    }, 'crudDebugger.details.inventoryTransferSupabaseRoundTrip')

    const transferResult = response.data as {
      conflict?: boolean
      retry_after_ms?: unknown
      [key: string]: unknown
    } | null
    if (transferResult?.conflict) {
      if (attempt === 0) {
        const retryAfterMs = Number(transferResult.retry_after_ms)
        if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, Math.min(5_000, Math.trunc(retryAfterMs)))
          })
        }
        continue
      }
      throw new Error('Inventory changed on another device; refresh and retry')
    }
    result = transferResult
    break
  }

  if (!result?.batch || !Array.isArray(result.inventory) || !Array.isArray(result.inventory_transactions)) {
    throw new Error('The transfer could not be confirmed by the server')
  }

  const syncedAt = new Date().toISOString()
  const batch = {
    ...(toCamelCase(result.batch as Record<string, unknown>) as unknown as InventoryTransferBatch),
    syncStatus: 'synced' as const,
    lastSyncedAt: syncedAt,
  }
  const syncedInventory = (result.inventory as Record<string, unknown>[]).map((row) => ({
    ...(toCamelCase(row) as unknown as Inventory),
    syncStatus: 'synced' as const,
    lastSyncedAt: syncedAt,
  }))
  const syncedTransactions = (result.inventory_transactions as Record<string, unknown>[]).map((row) => ({
    ...(toCamelCase(row) as unknown as InventoryTransaction),
    transferBatchId: batchId,
    syncStatus: 'synced' as const,
    lastSyncedAt: syncedAt,
  }))
  const syncedStockBatches = Array.isArray(result.stock_batches)
    ? (result.stock_batches as Record<string, unknown>[]).map((row) => ({
        ...(toCamelCase(row) as unknown as StockBatch),
        syncStatus: 'synced' as const,
        lastSyncedAt: syncedAt,
      }))
    : []
  const committedStockBatchIds = new Set(syncedStockBatches.map((row) => row.id))
  const committedStockBatchSnapshot = [
    ...authoritativeStockBatches.filter((row) => !committedStockBatchIds.has(row.id)),
    ...syncedStockBatches,
  ]
  const syncedProducts = Array.isArray(result.products)
    ? (result.products as Record<string, unknown>[])
    : []
  const syncedTransferActivityRows = transferActivityRows.map((row) => ({
    ...row,
    syncStatus: 'synced' as const,
    lastSyncedAt: syncedAt,
  }))

  try {
    onProgress?.('updatingCache')
    await measureTransferStage(trace, 'crudDebugger.stages.inventoryTransferCacheWrite', 'persistence', async () => {
      try {
        await cacheRemoteStockBatches(authoritativeStockBatches)
      } catch (cacheError) {
        console.error('[InventoryTransfer] Failed to refresh the local stock-batch cache:', cacheError)
      }
      await db.transaction(
        'rw',
        [
          db.inventory,
          db.inventory_transactions,
          db.inventory_transfer_batches,
          db.inventory_transfer_transactions,
          db.stock_batches,
          db.products,
        ],
        async () => {
          await db.inventory.bulkPut(syncedInventory)
          await db.inventory_transactions.bulkPut(syncedTransactions)
          await db.inventory_transfer_batches.put(batch)
          await db.inventory_transfer_transactions.bulkPut(syncedTransferActivityRows)
          if (syncedStockBatches.length > 0) {
            await db.stock_batches.bulkPut(syncedStockBatches)
          }
          if (syncedProducts.length > 0) {
            await db.products.bulkPut(syncedProducts.map((row) => ({
              ...(toCamelCase(row) as Record<string, unknown>),
              syncStatus: 'synced',
              lastSyncedAt: syncedAt,
            }) as never))
          }
        },
      )
    }, 'crudDebugger.details.inventoryTransferLocalCache')
  } catch (error) {
    // PostgreSQL has committed the complete operation; local rows are only a cache.
    console.error('[InventoryTransfer] Failed to refresh the local transfer cache:', error)
  }

  void queryClient.invalidateQueries({ queryKey: queryKeys.inventoryTransferTransactions.all(workspaceId) })

  const assignmentUpdates = await measureTransferStage(trace, 'crudDebugger.stages.inventoryTransferAssignmentCache', 'persistence', () => Promise.allSettled(plannedItems.flatMap((item) => [
    ensureProductStorageAssignment(workspaceId, item.productId, sourceStorageId, { remoteAlreadyPersisted: true }),
    ensureProductStorageAssignment(workspaceId, item.productId, destinationStorageId, { remoteAlreadyPersisted: true }),
  ])), 'crudDebugger.details.inventoryTransferLocalCache')
  for (const update of assignmentUpdates) {
    if (update.status === 'rejected') {
      console.error('[InventoryTransfer] Transfer succeeded but a local product-storage cache update failed:', update.reason)
    }
  }
  const emptiedSourceProducts = plannedItems
    .filter((item) => {
      const sourceRow = syncedInventory.find((row) => (
        row.productId === item.productId && row.storageId === sourceStorageId
      ))
      return !!sourceRow && (sourceRow.isDeleted || !isPositiveQuantity(sourceRow.quantity))
    })
    .map((item) => item.productId)
  const assignmentRemovals = await Promise.allSettled(Array.from(new Set(emptiedSourceProducts))
    .map((productId) => removeProductStorageAssignment(workspaceId, productId, sourceStorageId)))
  for (const removal of assignmentRemovals) {
    if (removal.status === 'rejected') {
      console.error('[InventoryTransfer] Failed to retire the emptied source assignment:', removal.reason)
    }
  }

  return {
    batch,
    items: plannedItems.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      batchAllocations: item.transferBatchAllocations,
      reverseBatchSelections: item.transferBatchAllocations.map((allocation) => ({
        batchId: allocation.destinationBatchId,
        quantity: allocation.quantity,
      })),
    })),
    movedCount: plannedItems.length,
    inventory: syncedInventory,
    stockBatches: committedStockBatchSnapshot,
  } satisfies InventoryTransferBatchResult
}

/**
 * Creates one transfer header and all of its inventory, audit, and stock-batch
 * changes as a single operation in the active workspace data store.
 */
async function createInventoryTransferBatchInternal(
  input: CreateInventoryTransferBatchInput,
  trace?: CrudTraceHandle,
  onProgress?: (stage: InventoryTransferProgressStage) => void,
): Promise<InventoryTransferBatchResult> {
  onProgress?.('validatingAccess')
  const workspaceId = input.workspaceId.trim()
  if (!workspaceId) {
    throw new Error('Workspace and storage are required for a transfer')
  }
  const localExecution = usesLocalStockExecution(workspaceId)
  if (!isLocalWorkspaceMode(workspaceId) && isOnline(workspaceId) && currentStockOperation(workspaceId)) {
    throw new Error(i18n.t('inventory.offline.dependencyPending'))
  }
  if (!localExecution && !isOnline(workspaceId)) {
    const batchId = input.batchId?.trim() || generateId()
    return runOfflineStockOperation(workspaceId, 'transfer', () => createInventoryTransferBatchInternal({ ...input, batchId }, trace, onProgress), { id: batchId })
  }
  if (!localExecution && await hasPendingOfflineStockOperations(workspaceId)) {
    throw new Error(i18n.t('inventory.offline.dependencyPending'))
  }

  const sourceStorageId = input.sourceStorageId.trim()
  const destinationStorageId = input.destinationStorageId.trim()
  if (!workspaceId || !sourceStorageId || !destinationStorageId) {
    throw new Error('Workspace and storage are required for a transfer')
  }
  if (sourceStorageId === destinationStorageId) {
    throw new Error('Source and destination storages must be different')
  }

  const items = normalizeItems(input.items)
  await measureTransferStage(trace, 'crudDebugger.stages.inventoryTransferStorageAccess', 'application', () => Promise.all([
    assertCurrentUserCanAccessStorage(workspaceId, sourceStorageId),
    assertCurrentUserCanAccessStorage(workspaceId, destinationStorageId),
  ]))

  const normalizedInput: CreateInventoryTransferBatchInput = {
    ...input,
    workspaceId,
    sourceStorageId,
    destinationStorageId,
    items,
  }
  const batchId = input.batchId?.trim() || generateId()
  trace?.setEntityId(batchId)
  const timestamp = input.transferredAt || new Date().toISOString()

  if (localExecution) {
    return createLocalTransferBatch(normalizedInput, batchId, timestamp, trace, onProgress)
  }
  assertInventoryMutationConnectivity(workspaceId)
  return createRemoteTransferBatch(normalizedInput, batchId, timestamp, trace, onProgress)
}

export function createInventoryTransferBatch(
  input: CreateInventoryTransferBatchInput,
  trace?: CrudTraceHandle,
  onProgress?: (stage: InventoryTransferProgressStage) => void,
): Promise<InventoryTransferBatchResult> {
  if (trace) return createInventoryTransferBatchInternal(input, trace, onProgress)
  return runCrudOperation(
    { action: 'create', entityKey: 'inventoryTransfer', entityId: input.batchId, workspaceId: input.workspaceId },
    (operationTrace) => createInventoryTransferBatchInternal(input, operationTrace, onProgress),
  )
}
