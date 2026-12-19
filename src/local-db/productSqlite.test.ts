import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useProductSqliteTestDb } from './productSqliteTestDb'
import { clearWorkspaceModeSnapshot, writeWorkspaceModeSnapshot } from '@/workspace/workspaceMode'
import { setActiveBusinessUser, setNetworkStatus } from '@/lib/network'
import { onlineManager } from '@tanstack/react-query'
import { queryClient } from '@/query/queryClient'
import { db } from './database'
import { localProductQueryOptions, productRow, productRowsById } from './productSqlite'
import { catalogDefaults, readSqliteCatalog } from './productCatalogSqlite'
import { sqliteBatchPage, sqliteMovementPage } from './productStockSqlite'
import { getServiceAccessSettings, setServiceAccessCategories } from './serviceAccess'
import { sqliteProductMatches } from './productSelectionSqlite'
import { sqliteReservationDetails } from './productReservationsSqlite'
import type { Product } from './models'

vi.mock('@/lib/supabaseRequest', () => ({}))
vi.mock('@/hooks/useNetworkStatus', () => ({}))
vi.mock('@/auth/supabase', () => ({ supabase: {} }))
vi.mock('@/lib/supabaseSchema', () => ({ getSupabaseClientForTable: vi.fn() }))

const workspaceId = 'local-workspace'
const sql = useProductSqliteTestDb(workspaceId)
const admin = { isAdmin: true, excludedStorageIds: [], serviceIds: null }
const access = { isAdmin: true, excludedStorageIds: new Set<string>() }
const query = { ...catalogDefaults(workspaceId), pageSize: 1 }
const product = (id: string, name = id) => ({ id, workspaceId, name, sku: id, price: 10, currency: 'usd',
  quantity: 2, version: 1, isDeleted: false, createdAt: '2026-01-01', updatedAt: '2026-01-01' } as Product)

async function seed(table: string, row: { id: string; [key: string]: unknown }) {
  await sql().execute('INSERT OR REPLACE INTO local_entities(entity_type,entity_id,workspace_id,payload) VALUES (?,?,?,?)',
    [table, row.id, workspaceId, JSON.stringify({workspaceId, ...row})])
}

beforeEach(async () => {
  await db.delete()
  await db.open()
  setNetworkStatus(true)
  writeWorkspaceModeSnapshot({workspaceId, dataMode:'local'})
})
afterEach(async () => {
  setActiveBusinessUser(null)
  vi.restoreAllMocks()
  clearWorkspaceModeSnapshot(workspaceId)
  await db.delete()
})

it('reads only scoped SQLite rows, even with an online device and a stale mirror', async () => {
  await db.products.put(product('a', 'stale'))
  await seed('products', { ...product('a', 'current') })
  await seed('products', { ...product('other'), workspaceId: 'different' })
  expect(await productRowsById(db.products, ['other','a','a'])).toEqual([undefined,
    expect.objectContaining({name:'current'}), expect.objectContaining({name:'current'})])
  for (const dataMode of ['cloud','hybrid','demo'] as const) {
    writeWorkspaceModeSnapshot({workspaceId, dataMode})
    expect((await productRow(db.products, 'a'))?.name).toBe('stale')
  }
})

it('can fetch the first SQLite page and refresh it while the browser is offline', async () => {
  const online = onlineManager.isOnline()
  onlineManager.setOnline(false)
  try {
    const options = localProductQueryOptions(workspaceId, 'catalog', {query,admin}, () => readSqliteCatalog(query,admin))
    expect((await queryClient.fetchQuery(options)).totalCount).toBe(0)
    await db.products.put(product('offline'))
    expect((await queryClient.fetchQuery(options)).matchedProductIds).toEqual(['offline'])
  } finally {
    onlineManager.setOnline(online)
    queryClient.clear()
  }
})

it('reads staged stock changes and invalidates only after a successful commit', async () => {
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  await expect(db.transaction('rw', db.products, async () => {
    await db.products.put(product('staged'))
    expect((await productRow(db.products,'staged'))?.name).toBe('staged')
    expect(invalidate).not.toHaveBeenCalled()
    throw new Error('rollback')
  })).rejects.toThrow('rollback')
  expect(await productRow(db.products,'staged')).toBeUndefined()
  expect(invalidate).not.toHaveBeenCalled()
  await db.products.put(product('committed'))
  expect(invalidate).toHaveBeenCalled()
})

it('pages families with stable totals, category, barcode, stock and access filters', async () => {
  await db.products.bulkPut([product('a','alpha'),{ ...product('b','beta'), parentProductId:'a' },product('c','gamma')])
  await seed('product_categories',{id:'b:cat',productId:'b',categoryId:'cat'})
  await seed('inventory',{id:'i',productId:'b',storageId:'s',quantity:2})
  await seed('product_barcodes',{id:'code',productId:'b',barcode:"x'%_"})
  const first = await readSqliteCatalog(query,admin)
  expect(first).toMatchObject({totalCount:3,familyCount:2,pageCount:2,matchedProductIds:['a','b']})
  const filtered = await readSqliteCatalog({...query,categoryIds:['cat'],stockStorageIds:['s'],search:"x'%_"},admin)
  expect(filtered).toMatchObject({totalCount:1,matchedProductIds:['b']})
  expect(filtered.products.map(p => p.id)).toEqual(['a','b'])
  expect((await readSqliteCatalog({...query,page:3},admin))).toMatchObject({products:[],totalCount:3})
  expect((await readSqliteCatalog(query,{ ...admin, isAdmin:false,excludedStorageIds:['s'] })).totalCount).toBe(2)
})

it('filters adjustment totals and batch groups at the source', async () => {
  await seed('inventory_transactions',{id:'a',transactionType:'stock_adjustment',quantityDelta:4,productId:'p',storageId:'s'})
  await seed('inventory_transactions',{id:'b',transactionType:'sale',quantityDelta:-3,productId:'p',storageId:'s'})
  expect(await sqliteMovementPage({...query,adjustmentType:'increase'},access)).toMatchObject({totalCount:1,rows:[{id:'a'}]})
  for (const id of ['1','2']) await seed('stock_batches',{id,batchNumber:'lot'+id,quantity:3,productId:'p',storageId:'s'})
  expect(await sqliteBatchPage({...query,search:'lot',searchProductIds:[],searchStorageIds:[]},access))
    .toMatchObject({totalCount:1,rows:[{batchQuantity:6}]})
})

it('reads and clears a SQLite-only service grant without a mirror entry', async () => {
  setActiveBusinessUser('admin', 'admin', workspaceId)
  await db.users.put({ id:'admin', workspaceId, role:'admin', isDeleted:false } as never)
  await seed('products',{...product('service'),isService:true})
  await seed('service_access_category_services',{id:'category:service',categoryId:'category',serviceId:'service'})
  expect(await getServiceAccessSettings('service')).toEqual({categoryIds:['category']})
  await setServiceAccessCategories('service',[])
  expect(await getServiceAccessSettings('service')).toEqual({categoryIds:[]})
  await expect(getServiceAccessSettings('missing')).rejects.toThrow()
})

it('matches permitted POS positions by category, storage, currency and literal text', async () => {
  await seed('products',{...product('a','Orange'),description:"50%_' off"})
  await seed('products',{...product('b','Apple'),categoryIds:['fruit']})
  await seed('product_categories',{id:'a:cat',productId:'a',categoryId:'assigned'})
  const positions = JSON.stringify([['a','s'],['a','other'],['b','s']])
  const filters = {search:'',storageId:'s',sortByName:true}
  expect(await sqliteProductMatches(workspaceId,positions,filters)).toEqual([2,0])
  expect(await sqliteProductMatches(workspaceId,positions,{...filters,category:'fruit'})).toEqual([2])
  expect(await sqliteProductMatches(workspaceId,positions,{...filters,category:'assigned'})).toEqual([0])
  expect(await sqliteProductMatches(workspaceId,positions,{...filters,category:'none'})).toEqual([])
  expect(await sqliteProductMatches(workspaceId,positions,{...filters,currency:'iqd'})).toEqual([])
  expect(await sqliteProductMatches(workspaceId,positions,{...filters,variantParentId:'a'})).toEqual([2])
  await seed('products',{...product('variant'),parentProductId:'b'})
  expect(await sqliteProductMatches(workspaceId,positions,{...filters,variantParentId:'a'})).toEqual([])
  expect(await sqliteProductMatches(workspaceId,positions,{...filters,search:"50%_'", includeDescription:true})).toEqual([0])
})

it('pages reservation details with creator and storage permissions and bonus units', async () => {
  const position = {productId:'p',storageId:'s'}
  await seed('sales_orders',{id:'sale',status:'pending',createdBy:'owner',sourceStorageId:'s',
    items:[{productId:'p',unitFactor:2,quantity:3,freeBonusQuantity:1}]})
  expect(await sqliteReservationDetails(workspaceId,position,1,[],'owner'))
    .toMatchObject({total:1,rows:[{id:'sale',quantity:8}]})
  expect(await sqliteReservationDetails(workspaceId,position,1,[],'other')).toEqual({total:0,rows:[]})
  expect(await sqliteReservationDetails(workspaceId,position,1,['s'])).toEqual({total:0,rows:[]})
  expect(await sqliteReservationDetails(workspaceId,position,2,[])).toEqual({total:1,rows:[]})
})
