import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearWorkspaceModeSnapshot, writeWorkspaceModeSnapshot } from '@/workspace/workspaceMode'
import { setActiveBusinessWorkspace } from '@/lib/network'
import { queryClient } from '@/query/queryClient'
import { queryKeys } from '@/query/queryKeys'
import { db } from './database'
import { useProductSqliteTestDb } from './productSqliteTestDb'
import { allocateLocalOrderNumber, pageVisibleLocalOrders, readLocalOrder, readOrderForOperation, scanLocalOrders } from './orderSqlite'
import type { PurchaseOrder, SalesOrder } from './models'

vi.mock('@/lib/supabaseSchema', () => ({ getSupabaseClientForTable: vi.fn() }))
vi.mock('@/lib/supabaseRequest', () => ({
  isRetriableWebRequestError: vi.fn(), normalizeSupabaseActionError: vi.fn(), runSupabaseAction: vi.fn(),
}))

const workspaceId = 'order-sqlite-test'
const sql = useProductSqliteTestDb(workspaceId)
const order = (id: string, version = 1) => ({
  id, workspaceId, version, orderNumber: 'SO-2026-00001', status: 'draft',
  createdAt: '2026-01-01', updatedAt: '2026-01-01', isDeleted: false,
  currency: 'usd', total: 10, items: []
}) as unknown as SalesOrder

async function seed(row: SalesOrder | PurchaseOrder, table = 'sales_orders') {
  await sql().execute('INSERT OR REPLACE INTO local_entities(entity_type,entity_id,workspace_id,payload) VALUES (?,?,?,?)',
    [table, row.id, row.workspaceId, JSON.stringify(row)])
}

beforeEach(async () => {
  await db.delete()
  await db.open()
  writeWorkspaceModeSnapshot({ workspaceId, dataMode: 'local' })
})
afterEach(async () => {
  clearWorkspaceModeSnapshot(workspaceId)
  queryClient.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await db.delete()
})

it('reads and pages SQLite even when the mirror disagrees', async () => {
  await db.sales_orders.put(order('a'))
  await seed({ ...order('a', 2), status: 'pending', total: 50 })
  await seed({ ...order('b'), total: 20 })
  await seed({ ...order('foreign'), workspaceId: 'other' })
  expect(await readLocalOrder('sales_orders', workspaceId, 'a')).toMatchObject({ status: 'pending', version: 2 })
  expect(await readLocalOrder('sales_orders', workspaceId, 'foreign')).toBeUndefined()
  expect(await pageVisibleLocalOrders('sales_orders', workspaceId, ['a', 'b'], 'total_desc', 1, 0))
    .toMatchObject([{ id: 'a', total: 50 }])
  expect(await pageVisibleLocalOrders('sales_orders', workspaceId, ['a', 'b'], 'total_desc', 1, 0,
    new Map([['a', 5], ['b', 20]]))).toMatchObject([{ id: 'b' }])
  const rows = []
  for await (const row of scanLocalOrders('sales_orders', workspaceId)) rows.push(row.id)
  expect(rows).toEqual(['a', 'b'])
})

it('rejects a stale write and invalidates only after a successful commit', async () => {
  await db.sales_orders.put(order('a'))
  await seed({ ...order('a', 3), status: 'completed' })
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  await expect(db.sales_orders.put({ ...order('a', 2), status: 'cancelled' })).rejects.toThrow('version conflict')
  await expect(db.sales_orders.delete('a')).rejects.toThrow('version conflict')
  expect(invalidate).not.toHaveBeenCalled()
  expect(await readLocalOrder('sales_orders', workspaceId, 'a')).toMatchObject({ version: 3, status: 'completed' })
  await db.sales_orders.put({ ...order('a', 4), status: 'cancelled' })
  expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.orders.all(workspaceId, 'sales') })
})

it('reads staged writes only inside the transaction and rolls them back', async () => {
  await expect(db.transaction('rw', db.sales_orders, async () => {
    await db.sales_orders.put(order('staged'))
    expect(await readOrderForOperation('sales_orders', 'staged', workspaceId)).toMatchObject({ id: 'staged' })
    const ids = []
    for await (const row of scanLocalOrders('sales_orders', workspaceId)) ids.push(row.id)
    expect(ids).toEqual(['staged'])
    throw new Error('rollback')
  })).rejects.toThrow('rollback')
  expect(await readLocalOrder('sales_orders', workspaceId, 'staged')).toBeUndefined()
})

it('allocates separate persistent numbers for each order type', async () => {
  setActiveBusinessWorkspace(workspaceId)
  const first = await allocateLocalOrderNumber('sales_orders', workspaceId)
  const second = await allocateLocalOrderNumber('sales_orders', workspaceId)
  const purchase = await allocateLocalOrderNumber('purchase_orders', workspaceId)
  expect(first.endsWith('00001')).toBe(true)
  expect(second.endsWith('00002')).toBe(true)
  expect(purchase.endsWith('00001')).toBe(true)
})

it('archives the SQLite version and preserves its contents', async () => {
  const { setOrderArchived } = await import('./orderArchiving')
  setActiveBusinessWorkspace(workspaceId)
  await db.sales_orders.put(order('archive'))
  await seed({ ...order('archive', 2), status: 'cancelled', total: 75 })
  await setOrderArchived('archive', 'sales', true)
  expect(await readLocalOrder('sales_orders', workspaceId, 'archive'))
    .toMatchObject({ version: 3, status: 'cancelled', total: 75, isArchived: true })
})

it('filters purchase orders in SQLite and rejects stale purchase writes', async () => {
  const purchase = { ...order('purchase'), status: 'cancelled' } as unknown as PurchaseOrder
  await db.purchase_orders.put(purchase)
  await seed({ ...purchase, version: 3 }, 'purchase_orders')
  await seed({ ...purchase, id: 'other-purchase', status: 'draft' }, 'purchase_orders')
  const rows = []
  for await (const row of scanLocalOrders('purchase_orders', workspaceId, undefined, undefined, undefined, {
    workspaceId, orderType: 'purchase', status: 'cancelled', page: 1, pageSize: 25
  })) rows.push(row.id)
  expect(rows).toEqual(['purchase'])
  await expect(db.purchase_orders.put({ ...purchase, version: 2 })).rejects.toThrow('version conflict')
})
