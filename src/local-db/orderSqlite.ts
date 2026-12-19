import Dexie from 'dexie'
import { getActiveBusinessWorkspaceId } from '@/lib/network'
import { isStrictLocalWorkspaceMode } from '@/workspace/workspaceMode'
import { db, getStagedLocalMutations } from './database'
import type { PurchaseOrder, SalesOrder } from './models'
import type { OrdersListPageQuery } from './ordersList'

export type LocalOrderTable = 'sales_orders' | 'purchase_orders'
export type LocalOrder = SalesOrder | PurchaseOrder

function localScope(workspaceId?: string | null) {
  const id = workspaceId ?? getActiveBusinessWorkspaceId()
  return id && isStrictLocalWorkspaceMode(id) ? id : undefined
}

export function runLocalOrderTransaction<T>(workspaceId: string, task: () => Promise<T>) {
  return localScope(workspaceId) && !Dexie.currentTransaction
    ? db.transaction('rw', db.tables, task) : task()
}

export function localOrderWorkspace(workspaceId?: string | null) {
  return localScope(workspaceId)
}

function selectOrders<T>(sql: string, values: unknown[]) {
  const run = async () => {
    const { getLocalModeSqliteConnection } = await import('./localModeSqlite')
    const connection = await getLocalModeSqliteConnection()
    if (!connection) throw new Error('Local order database unavailable')
    return connection.select<T[]>(sql, values)
  }
  return Dexie.currentTransaction ? Dexie.waitFor(run()) : run()
}

export async function pageVisibleLocalOrders(table: LocalOrderTable, workspaceId: string, ids: string[], sort: string, limit: number, offset: number, visibleTotals?: ReadonlyMap<string, number>) {
  if (!isStrictLocalWorkspaceMode(workspaceId)) throw new Error('Invalid Local order workspace')
  const field = (name: string) => `json_extract(payload,'$.${name}')`
  const orders: Record<string, string> = {
    created_desc: `${field('createdAt')} DESC`, created_asc: `${field('createdAt')} ASC`,
    total_desc: `${visibleTotals ? 'CAST(visible.value AS REAL)' : field('total')} DESC`,
    total_asc: `${visibleTotals ? 'CAST(visible.value AS REAL)' : field('total')} ASC`,
    delivery_asc: `coalesce(${field('actualDeliveryDate')},${field('expectedDeliveryDate')}) ASC NULLS LAST`,
    delivery_desc: `coalesce(${field('actualDeliveryDate')},${field('expectedDeliveryDate')}) DESC NULLS LAST`,
    fulfilled_asc: `${field('actualDeliveryDate')} ASC NULLS LAST`,
    fulfilled_desc: `${field('actualDeliveryDate')} DESC NULLS LAST`,
    order_number_asc: `${field('orderNumber')} COLLATE NOCASE ASC`,
    order_number_desc: `${field('orderNumber')} COLLATE NOCASE DESC`,
  }
  const rows = await selectOrders<{ entity_id: string; payload: string }>(
    `SELECT entity_id,payload FROM local_entities ${visibleTotals ? 'JOIN json_each(?3) AS visible ON visible.key=entity_id' : ''}
     WHERE entity_type=?1 AND workspace_id=?2
     ${visibleTotals ? '' : 'AND entity_id IN (SELECT value FROM json_each(?3))'}
     ORDER BY ${orders[sort] || orders.created_desc},entity_id DESC LIMIT ?4 OFFSET ?5`,
    [table, workspaceId, JSON.stringify(visibleTotals ? Object.fromEntries(visibleTotals) : ids), limit, offset]
  )
  return rows.map(row => parseOrder(row.payload, workspaceId, row.entity_id))
}

function parseOrder(payload: string, workspaceId: string, id: string): LocalOrder {
  const row = JSON.parse(payload) as LocalOrder
  if (row.workspaceId !== workspaceId || row.id !== id) throw new Error('Invalid Local order')
  return row
}

/** Read the current transaction's staged writes before the committed SQLite row. */
export function readLocalOrder(table: LocalOrderTable, workspaceId: string, id: string): Promise<LocalOrder | undefined> {
  if (!isStrictLocalWorkspaceMode(workspaceId)) throw new Error('Invalid Local order workspace')
  const staged = getStagedLocalMutations()?.filter(m =>
    m.tableName === table && m.workspaceId === workspaceId && m.row.id === id
  ).at(-1)
  if (staged) return Dexie.Promise.resolve(staged.type === 'delete' ? undefined
    : parseOrder(JSON.stringify(staged.row), workspaceId, id))
  return selectOrders<{ payload: string }>(
    'SELECT payload FROM local_entities WHERE entity_type=?1 AND workspace_id=?2 AND entity_id=?3 LIMIT 1',
    [table, workspaceId, id]
  ).then(rows => rows[0] ? parseOrder(rows[0].payload, workspaceId, id) : undefined)
}

export async function readLocalOrdersById(table: LocalOrderTable, workspaceId: string, ids: readonly string[]) {
  if (!isStrictLocalWorkspaceMode(workspaceId)) throw new Error('Invalid Local order workspace')
  if (getStagedLocalMutations()) return Promise.all(ids.map(id => readLocalOrder(table, workspaceId, id)))
  const rows = await selectOrders<{ entity_id: string; payload: string }>(
    'SELECT entity_id,payload FROM local_entities WHERE entity_type=?1 AND workspace_id=?2 AND entity_id IN (SELECT value FROM json_each(?3))',
    [table, workspaceId, JSON.stringify(ids)]
  )
  const byId = new Map(rows.map(row => [row.entity_id, parseOrder(row.payload, workspaceId, row.entity_id)]))
  return ids.map(id => byId.get(id))
}

/** Retain the existing cache adapter for non-Local workspaces. */
export function readOrderForOperation(table: 'sales_orders', id: string, workspaceId?: string): Promise<SalesOrder | undefined>
export function readOrderForOperation(table: 'purchase_orders', id: string, workspaceId?: string): Promise<PurchaseOrder | undefined>
export function readOrderForOperation(table: LocalOrderTable, id: string, workspaceId?: string): Promise<LocalOrder | undefined>
export function readOrderForOperation(table: LocalOrderTable, id: string, workspaceId?: string): Promise<LocalOrder | undefined> {
  const local = localScope(workspaceId)
  if (local) return readLocalOrder(table, local, id)
  return db[table].get(id)
}

/** Bounded SQLite scan for permission-aware list processing. */
export async function* scanLocalOrders(
  table: LocalOrderTable, workspaceId: string, from?: string, to?: string,
  filter?: { field: 'customerId' | 'supplierId' | 'businessPartnerId'; value: string },
  query?: OrdersListPageQuery
): AsyncGenerator<LocalOrder> {
  if (!isStrictLocalWorkspaceMode(workspaceId)) throw new Error('Invalid Local order workspace')
  // Include this transaction's uncommitted writes when a derived summary reads
  // orders before the enclosing SQLite commit.
  const staged = new Map<string, unknown>()
  for (const mutation of getStagedLocalMutations() ?? []) {
    if (mutation.tableName !== table || mutation.workspaceId !== workspaceId || typeof mutation.row.id !== 'string') continue
    staged.set(mutation.row.id, mutation.type === 'delete' ? null : mutation.row)
  }
  let cursor = ''
  for (;;) {
    const values: unknown[] = [table, workspaceId, cursor, from ?? null, to ?? null, filter?.value ?? null]
    const bind = (value: unknown) => { values.push(value); return `?${values.length}` }
    const source = staged.size
      ? `(SELECT entity_id,payload FROM local_entities WHERE entity_type=?1 AND workspace_id=?2
           AND entity_id NOT IN (SELECT key FROM json_each(${bind(JSON.stringify(Object.fromEntries(staged)))}))
          UNION ALL SELECT key,value FROM json_each(?${values.length}) WHERE type='object')`
      : 'local_entities'
    const scope = staged.size ? '1=1' : 'entity_type=?1 AND workspace_id=?2'
    const conditions: string[] = []
    const field = (name: string) => `json_extract(payload,'$.${name}')`
    if (query) {
      conditions.push(`coalesce(${field('isDeleted')},0)=0`, `coalesce(${field('isArchived')},0)=${bind(query.includeArchived ? 1 : 0)}`)
      if (query.status && query.status !== 'all') conditions.push(`${field('status')}=${bind(query.status)}`)
      if (query.fulfilledFrom) conditions.push(`${field('actualDeliveryDate')}>=${bind(query.fulfilledFrom)}`)
      if (query.fulfilledTo) conditions.push(`${field('actualDeliveryDate')}<${bind(query.fulfilledTo)}`)
      if (query.orderType === 'sales') {
        if (query.customerId) {
          const value = bind(query.customerId)
          conditions.push(`(${field('businessPartnerId')}=${value} OR ${field('customerId')}=${value})`)
        }
        if (query.productId) conditions.push(`EXISTS (SELECT 1 FROM json_each(payload,'$.items') item WHERE json_extract(item.value,'$.productId')=${bind(query.productId)})`)
        if (query.sourceStorageId) conditions.push(`${field('sourceStorageId')}=${bind(query.sourceStorageId)}`)
        if (query.approvalStatus) conditions.push(`coalesce(${field('approvalStatus')},'none')=${bind(query.approvalStatus)}`)
        if (query.returnStatus) conditions.push(`coalesce(${field('returnStatus')},CASE WHEN ${field('status')}='returned' THEN 'full' ELSE 'none' END)=${bind(query.returnStatus)}`)
        if (query.paymentMethod) conditions.push(`${field('paymentMethod')}=${bind(query.paymentMethod)}`)
        if (query.currencies?.length) conditions.push(`${field('currency')} IN (SELECT value FROM json_each(${bind(JSON.stringify(query.currencies))}))`)
        if (query.installmentFilter === 'installments') conditions.push(`coalesce(${field('isInstallmentBased')},0)=1`)
        if (query.installmentFilter === 'nonInstallments') conditions.push(`coalesce(${field('isInstallmentBased')},0)=0`)
        if (query.ecommerceFilter === 'ecommerce') conditions.push(`${field('sourceChannel')}='marketplace'`)
        if (query.ecommerceFilter === 'nonEcommerce') conditions.push(`coalesce(${field('sourceChannel')},'')<>'marketplace'`)
      }
    }
    const rows = await selectOrders<{ entity_id: string; payload: string }>(
      `SELECT entity_id,payload FROM ${source}
       WHERE ${scope} AND entity_id>?3
       AND (?4 IS NULL OR json_extract(payload,'$.createdAt')>=?4)
       AND (?5 IS NULL OR json_extract(payload,'$.createdAt')<?5)
       AND (?6 IS NULL OR json_extract(payload,'$.${filter?.field ?? 'customerId'}')=?6)
       ${conditions.map(condition => 'AND ' + condition).join(' ')}
       ORDER BY entity_id LIMIT 250`,
      values
    )
    for (const row of rows) yield parseOrder(row.payload, workspaceId, row.entity_id)
    if (rows.length < 250) return
    cursor = rows[rows.length - 1].entity_id
  }
}

export function localOrderRows(table: 'sales_orders', workspaceId: string, from?: string, to?: string): Promise<SalesOrder[]>
export function localOrderRows(table: 'purchase_orders', workspaceId: string, from?: string, to?: string): Promise<PurchaseOrder[]>
export async function localOrderRows(table: LocalOrderTable, workspaceId: string, from?: string, to?: string) {
  const rows: LocalOrder[] = []
  for await (const row of scanLocalOrders(table, workspaceId, from, to)) rows.push(row)
  return rows
}

/** Reserve a number under the SQLite write lock. Gaps after failed saves are safe. */
export async function allocateLocalOrderNumber(table: LocalOrderTable, workspaceId: string) {
  if (!isStrictLocalWorkspaceMode(workspaceId)) throw new Error('Invalid Local order workspace')
  const allocate = async () => {
    const { runLocalModeSqliteTransaction } = await import('./localModeSqlite')
    const year = new Date().getFullYear()
    const prefix = `${table === 'sales_orders' ? 'SO' : 'PO'}-${year}-`
    return runLocalModeSqliteTransaction(async connection => {
      await connection.execute(`CREATE TABLE IF NOT EXISTS local_order_number_counters (
        workspace_id TEXT NOT NULL, order_type TEXT NOT NULL, year INTEGER NOT NULL,
        last_number INTEGER NOT NULL, PRIMARY KEY(workspace_id,order_type,year))`)
      const rows = await connection.select<Array<{ last_number: number }>>(
        `SELECT COALESCE(MAX(CAST(substr(json_extract(payload,'$.orderNumber'), ?3) AS INTEGER)),0) last_number
         FROM local_entities WHERE entity_type=?1 AND workspace_id=?2
         AND substr(json_extract(payload,'$.orderNumber'),1,?4)=?5
         AND substr(json_extract(payload,'$.orderNumber'),?3) NOT GLOB '*[^0-9]*'`,
        [table, workspaceId, prefix.length + 1, prefix.length, prefix]
      )
      const next = Number(rows[0]?.last_number || 0) + 1
      const allocated = await connection.select<Array<{ last_number: number }>>(
        `INSERT INTO local_order_number_counters(workspace_id,order_type,year,last_number) VALUES (?1,?2,?3,?4)
         ON CONFLICT(workspace_id,order_type,year) DO UPDATE SET last_number=MAX(last_number+1,excluded.last_number)
         RETURNING last_number`, [workspaceId, table, year, next]
      )
      const number = Number(allocated[0]?.last_number)
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('Could not allocate order number')
      return prefix + String(number).padStart(5, '0')
    })
  }
  return Dexie.currentTransaction ? Dexie.waitFor(allocate()) : allocate()
}
