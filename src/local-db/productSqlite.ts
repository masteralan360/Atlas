import { useLiveQuery } from 'dexie-react-hooks'
import Dexie, { type Table } from 'dexie'
import { useQuery } from '@tanstack/react-query'
import { getActiveBusinessUserId, getActiveBusinessUserRole, getActiveBusinessWorkspaceId } from '@/lib/network'
import { queryClient } from '@/query/queryClient'
import { queryKeys } from '@/query/queryKeys'
import { isStrictLocalWorkspaceMode } from '@/workspace/workspaceMode'
import { getStagedLocalMutations } from './database'
import { normalizeProductSku } from './productSku'

type ProductTable<T> = Pick<Table<T, string>, 'name' | 'get' | 'bulkGet'>

export function localProductWorkspace(workspaceId = getActiveBusinessWorkspaceId()) {
  return workspaceId && isStrictLocalWorkspaceMode(workspaceId) ? workspaceId : undefined
}

function localProductKey(workspaceId: string | undefined, feature: string, input: unknown) {
  return queryKeys.localProducts.read(workspaceId, feature, input, {
    userId: getActiveBusinessUserId(), role: getActiveBusinessUserRole(workspaceId),
  })
}

// SQLite remains available when TanStack Query's online manager is offline.
export function localProductQueryOptions<T>(
  workspaceId: string | undefined, feature: string, input: unknown, read: (workspaceId: string) => Promise<T>,
) {
  return {
    queryKey: workspaceId ? localProductKey(workspaceId, feature, input) : queryKeys.localProducts.all(),
    queryFn: () => read(workspaceId!),
    networkMode: 'always' as const,
  }
}

export function useLocalProductQuery<T>(
  workspaceId: string | undefined, feature: string, input: unknown, read: (workspaceId: string) => Promise<T>,
  enabled = true,
) {
  const local = workspaceId && localProductWorkspace(workspaceId)
  return useQuery({
    ...localProductQueryOptions(local, feature, input, read),
    enabled: !!workspaceId && !!local && enabled,
    placeholderData: undefined,
  }, queryClient)
}

// Keep the original live-query dependencies for cache-backed modes. SQLite
// reads subscribe to the shared Query cache and post-commit invalidations.
export function useProductRead<T>(
  workspaceId: string | undefined, feature: string, read: () => T | Promise<T>, deps: readonly unknown[],
) {
  return useProductReadState(workspaceId, feature, read, deps).data
}

export function useProductReadState<T>(
  workspaceId: string | undefined, feature: string, read: () => T | Promise<T>, deps: readonly unknown[],
) {
  const local = localProductWorkspace(workspaceId)
  const input = deps.filter(value => typeof value !== 'function')
    .map(value => value instanceof Set ? [...value].sort() : value)
  const result = useLocalProductQuery(local, feature, input, async () => ({ value: await read() }))
  const cached = useLiveQuery(() => local ? undefined : read(), [local, ...deps])
  return local
    ? { data: result.data?.value, isReady: result.isSuccess && !result.isFetching, error: result.error }
    : { data: cached, isReady: cached !== undefined, error: null }
}

export class ProductSql {
  readonly values: unknown[] = []
  bind(value: unknown) {
    this.values.push(value)
    return `?${this.values.length}`
  }
  list(values: readonly unknown[]) {
    return `(SELECT value FROM json_each(${this.bind(JSON.stringify(values))}))`
  }
}

export function selectProductSql<T>(workspaceId: string, sql: string, values: unknown[]) {
  const run = async () => {
    if (!localProductWorkspace(workspaceId)) throw new Error('Invalid Local product workspace')
    const { getLocalModeSqliteConnection } = await import('./localModeSqlite')
    const connection = await getLocalModeSqliteConnection()
    if (!connection) throw new Error('Local product database unavailable')
    return connection.select<T[]>(sql, values)
  }
  // Native and OPFS reads are external promises. Keep the mutation adapter alive.
  return Dexie.currentTransaction ? Dexie.waitFor(run()) : run()
}

export function productPayload<T>(payload: string, workspaceId: string, id?: string): T {
  const row = JSON.parse(payload) as Record<string, unknown>
  if (!row || row.workspaceId !== workspaceId || (id !== undefined && row.id !== id)) {
    throw new Error('Invalid Local product record')
  }
  if (typeof row.sku === 'string' && !row.skuKey) row.skuKey = normalizeProductSku(row.sku)
  return row as T
}

const fields = new Set([
  'businessPartnerId', 'linkedUserId', 'linkedPartyId', 'groupId',
  'id', 'nameKey', 'returnId', 'productId', 'storageId', 'categoryId', 'parentProductId', 'skuKey', 'barcode', 'unit',
  'isService', 'isDeleted', 'isActive', 'status', 'priceBookId', 'ruleId', 'priceBookItemId',
  'transferBatchId', 'referenceId', 'purchaseOrderId', 'batchNumber', 'unitId', 'userId', 'serviceId',
  'agentId', 'createdAt', 'sourcePurchaseOrderId', 'sourcePurchaseOrderItemId', 'unitRef', 'transactionType', 'effectiveTo', 'isBase', 'productUomId', 'unitCode', 'orderId', 'sourceStorageId',
])
type Filters = Record<string, string | number | boolean | readonly string[] | undefined | null>

// A transaction may update stock more than once before SQLite commits. Overlay
// only this transaction's pending writes, never the contents of the mirror.
export function productSource(table: string, workspaceId: string, sql: ProductSql) {
  if (!/^[a-z_]+$/.test(table)) throw new Error('Invalid product table')
  const scope = sql.bind(workspaceId)
  const base = `SELECT entity_id, payload FROM local_entities WHERE entity_type='${table}' AND workspace_id=${scope}`
  const staged = new Map<string, unknown>()
  for (const mutation of getStagedLocalMutations() ?? []) {
    if (mutation.tableName !== table || mutation.workspaceId !== workspaceId) continue
    const id = String(mutation.row.id ?? mutation.workspaceId)
    staged.set(id, mutation.type === 'delete' ? null : mutation.row)
  }
  if (!staged.size) return `(${base})`
  const overlay = sql.bind(JSON.stringify(Object.fromEntries(staged)))
  return `(${base} AND entity_id NOT IN (SELECT key FROM json_each(${overlay}))
    UNION ALL SELECT key, value FROM json_each(${overlay}) WHERE type='object')`
}

function productSelection<T>(workspaceId: string, table: ProductTable<T>, filters: Filters) {
  const sql = new ProductSql()
  const source = productSource(table.name, workspaceId, sql)
  const where = ["json_extract(payload,'$.workspaceId')=" + sql.bind(workspaceId)]
  for (const [field, value] of Object.entries(filters)) {
    if (value === undefined) continue
    const special: Record<string, string> = {
      lowStock: "coalesce(json_extract(payload,'$.isService'),0)=0 AND json_extract(payload,'$.quantity')<=json_extract(payload,'$.minStockLevel')",
      positive: "json_extract(payload,'$.quantity')>0",
      excludeId: 'entity_id <> ?',
      batch: "lower(trim(json_extract(payload,'$.batchNumber'))) = lower(trim(?))",
      normalizedName: "lower(trim(json_extract(payload,'$.name'))) = ?",
      normalizedPlate: "upper(trim(json_extract(payload,'$.plateNumber'))) = ?",
    }
    if (Object.prototype.hasOwnProperty.call(special, field)) {
      where.push(special[field].replace('?', () => sql.bind(value)))
      continue
    }
    if (!fields.has(field)) throw new Error('Invalid product field')
    let column = field === 'id' ? 'entity_id' : `json_extract(payload,'$.${field}')`
    if (field === 'skuKey') column = `COALESCE(${column},lower(trim(json_extract(payload,'$.sku'))))`
    if (field === 'isDeleted' || field === 'isService') column = `COALESCE(${column},0)`
    where.push(Array.isArray(value) ? `${column} IN ${sql.list(value)}`
      : `${column} IS ${sql.bind(typeof value === 'boolean' ? Number(value) : value)}`)
  }
  return { sql, selection: `FROM ${source} WHERE ${where.join(' AND ')}` }
}

export async function sqliteProductRows<T>(
  workspaceId: string, table: ProductTable<T>, filters: Filters = {}, limit?: number,
): Promise<T[]> {
  if (Object.values(filters).some(value => Array.isArray(value) && !value.length)) return []
  const { sql, selection } = productSelection(workspaceId, table, filters)
  const result: T[] = []
  const batch = Math.min(limit ?? 256, 256)
  const cursorIndex = sql.values.length
  const cursor = sql.bind('')
  const statement = `SELECT entity_id,payload ${selection}
    AND entity_id > ${cursor} ORDER BY entity_id LIMIT ${sql.bind(batch)}`
  for (;;) {
    const rows = await selectProductSql<{entity_id: string; payload: string}>(workspaceId, statement, [...sql.values])
    for (const row of rows) {
      result.push(productPayload<T>(row.payload, workspaceId, table.name === 'inventory_transfer_sequences' ? undefined : row.entity_id))
      if (result.length === limit) return result
    }
    if (rows.length < batch) return result
    sql.values[cursorIndex] = rows[rows.length - 1].entity_id
  }
}

export function productRow<T>(table: ProductTable<T>, id: string, workspaceId?: string) {
  const local = localProductWorkspace(workspaceId)
  return local ? sqliteProductRows(local, table, { id }, 1).then(rows => rows[0] as T | undefined) : table.get(id)
}

export function productRowsById<T extends { id: string }>(table: ProductTable<T>, ids: string[], workspaceId?: string) {
  const local = localProductWorkspace(workspaceId)
  if (!local) return table.bulkGet(ids)
  if (!ids.length) return Promise.resolve([])
  return sqliteProductRows(local, table, { id: ids }).then(rows => {
    const byId = new Map(rows.map(row => [row.id, row]))
    return ids.map(id => byId.get(id))
  })
}

export function productRows<T>(
  table: ProductTable<T>, workspaceId: string | undefined, filters: Filters,
  cached: () => Promise<T[]>,
) {
  const local = localProductWorkspace(workspaceId)
  return local ? sqliteProductRows(local, table, filters) : cached()
}

export function firstProductRow<T>(
  table: ProductTable<T>, workspaceId: string | undefined, filters: Filters,
  cached: () => Promise<T | undefined>,
) {
  const local = localProductWorkspace(workspaceId)
  return local ? sqliteProductRows(local, table, filters, 1).then(rows => rows[0] as T | undefined) : cached()
}

export function countProductRows<T>(
  table: ProductTable<T>, workspaceId: string | undefined, filters: Filters,
  cached: () => Promise<number>,
) {
  const local = localProductWorkspace(workspaceId)
  if (!local) return cached()
  const { sql, selection } = productSelection(local, table, filters)
  return selectProductSql<{total:number}>(local, `SELECT count(*) AS total ${selection}`, sql.values)
    .then(rows => Number(rows[0].total))
}
