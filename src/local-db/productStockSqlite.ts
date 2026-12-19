import type { InventoryTransaction, StockBatch } from './models'
import type { InventoryTransactionListQuery, InventoryTransactionProductSummary } from './inventoryTransactions'
import type { StockAdjustmentPageQuery } from './stockAdjustments'
import type { StockBatchGroupPageQuery } from './stockBatches'
import type { StorageAccess } from './storagePermissions'
import { ProductSql, productPayload, productSource, selectProductSql } from './productSqlite'

type Page = { page: number; pageSize: number }

export async function sqlitePage<T>(
  workspaceId: string, sql: ProductSql, source: string, order: string, query: Page,
) {
  const size = Math.max(1, Math.trunc(query.pageSize))
  const offset = (Math.max(1, Math.trunc(query.page)) - 1) * size
  // A left join retains the total when the requested page became empty.
  const result = await selectProductSql<T & { total: number; present: number }>(workspaceId, `
    WITH filtered AS (${source}), selected AS (
      SELECT *, row_number() OVER (ORDER BY ${order}) AS present FROM filtered
      ORDER BY ${order} LIMIT ${sql.bind(size)} OFFSET ${sql.bind(offset)}
    )
    SELECT * FROM (SELECT count(*) total FROM filtered) LEFT JOIN selected ON 1 ORDER BY present`, sql.values)
  const totalCount = Number(result[0].total)
  return { rows: result.filter(row => row.present), totalCount, pageCount: Math.max(1, Math.ceil(totalCount / size)) }
}

function movementSource(sql: ProductSql, query: InventoryTransactionListQuery | StockAdjustmentPageQuery,
  access: StorageAccess, reasons: readonly string[]) {
  const workspaceId = query.workspaceId!
  const source = productSource('inventory_transactions', workspaceId, sql)
  const field = (name: string) => `json_extract(m.payload,'$.${name}')`
  const filters = 'filters' in query ? query.filters : query
  const where = [`${field('workspaceId')}=${sql.bind(workspaceId)}`, `coalesce(${field('isDeleted')},0)=0`]
  if (!access.isAdmin) where.push(`${field('storageId')} NOT IN ${sql.list([...access.excludedStorageIds])}`)
  if (query.startAt) where.push(`${field('createdAt')}>=${sql.bind(query.startAt)}`)
  if (query.endBefore) where.push(`${field('createdAt')}<${sql.bind(query.endBefore)}`)
  if (filters.productId) where.push(`${field('productId')}=${sql.bind(filters.productId)}`)
  if (filters.storageId) where.push(`${field('storageId')}=${sql.bind(filters.storageId)}`)
  if ('filters' in query) {
    const { source, direction, snapshot } = query.filters
    where.push(`NOT EXISTS (SELECT 1 FROM local_entities p WHERE p.entity_type='products'
      AND p.workspace_id=${sql.bind(workspaceId)} AND p.entity_id=${field('productId')}
      AND json_extract(p.payload,'$.isService')=1)`)
    if (direction !== 'all') where.push(`${field('quantityDelta')} ${direction === 'incoming' ? '>' : '<'} 0`)
    if (snapshot !== 'all') where.push(`${snapshot === 'recorded' ? '' : 'NOT'}
      (${field('previousQuantity')} IS NOT NULL AND ${field('newQuantity')} IS NOT NULL)`)
    if (source !== 'all') where.push(`CASE ${field('referenceType')}
      WHEN 'pos_sale' THEN 'pos-sale' WHEN 'pos_return' THEN 'pos-return'
      WHEN 'sales_order' THEN 'sales-order' WHEN 'sales_order_return' THEN 'sales-order-return'
      WHEN 'purchase_order' THEN 'purchase-order' WHEN 'purchase_order_repair' THEN 'purchase-order'
      WHEN 'inventory_transfer' THEN 'transfer' WHEN 'inventory_transfer_rollback' THEN 'transfer'
      WHEN 'reorder_transfer' THEN 'transfer' WHEN 'sale_product_exchange' THEN 'sale-product-exchange'
      WHEN 'sale_product_exchange_return' THEN 'sale-product-exchange-return'
      ELSE CASE ${field('transactionType')}
        WHEN 'stock_adjustment' THEN 'stock-adjustment' WHEN 'transfer_in' THEN 'transfer'
        WHEN 'transfer_out' THEN 'transfer' WHEN 'purchase' THEN 'purchase-order'
        WHEN 'initial_stock' THEN 'initial-stock' ELSE 'inventory-change' END END=${sql.bind(source)}`)
  } else {
    where.push(`${field('transactionType')}='stock_adjustment'`)
    if (query.adjustmentType) where.push(`${field('quantityDelta')} ${query.adjustmentType === 'increase' ? '>' : '<'} 0`)
    if (query.reason) where.push(`CASE WHEN ${field('adjustmentReason')} IN ${sql.list(reasons)}
      THEN ${field('adjustmentReason')} ELSE 'correction' END=${sql.bind(query.reason)}`)
  }
  return `SELECT m.entity_id,m.payload,${field('createdAt')} created,${field('productId')} productId,
    ${field('quantityDelta')} delta FROM ${source} m WHERE ${where.join(' AND ')}`
}

export async function sqliteMovementPage(
  query: InventoryTransactionListQuery | StockAdjustmentPageQuery, access: StorageAccess, reasons: readonly string[] = [],
) {
  const sql = new ProductSql()
  const result = await sqlitePage<{ payload: string; entity_id: string }>(query.workspaceId!, sql,
    movementSource(sql, query, access, reasons), 'created DESC,entity_id DESC', query)
  return { ...result, rows: result.rows.map(row => productPayload<InventoryTransaction>(row.payload, query.workspaceId!, row.entity_id)) }
}

export async function sqliteMovementSummary(query: InventoryTransactionListQuery, access: StorageAccess) {
  const sql = new ProductSql()
  const source = movementSource(sql, query, access, [])
  const result = await sqlitePage<{ productId: string; incoming: number; outgoing: number }>(query.workspaceId!, sql,
    `SELECT productId, sum(max(delta,0)) incoming, sum(max(-delta,0)) outgoing FROM (${source}) GROUP BY productId`, 'productId', query)
  return result
}

export async function sqliteSummaryRows(query: InventoryTransactionListQuery, access: StorageAccess) {
  const result = await sqliteMovementSummary(query, access)
  const sql = new ProductSql()
  const products = await selectProductSql<{ id: string; name: string; sku: string; unit: string }>(query.workspaceId!,
    `SELECT entity_id id,json_extract(payload,'$.name') name,json_extract(payload,'$.sku') sku,json_extract(payload,'$.unit') unit
     FROM local_entities WHERE entity_type='products' AND workspace_id=${sql.bind(query.workspaceId)}
     AND entity_id IN ${sql.list(result.rows.map(r => r.productId))}`, sql.values)
  const byId = new Map(products.map(p => [p.id, p]))
  return { ...result, rows: result.rows.map(({ productId, incoming, outgoing }): InventoryTransactionProductSummary => {
    const product = byId.get(productId)
    return { productId, incoming, outgoing, balance: incoming - outgoing, productName: product?.name ?? null,
      sku: product?.sku ?? null, unit: product?.unit ?? null }
  }) }
}

export async function sqliteBatchPage(query: StockBatchGroupPageQuery, access: StorageAccess) {
  const sql = new ProductSql()
  const workspaceId = query.workspaceId!
  const source = productSource('stock_batches', workspaceId, sql)
  const search = sql.bind(query.search.trim().toLowerCase())
  const ws = sql.bind(workspaceId)
  const matches = `SELECT * FROM (SELECT entity_id,payload,json_extract(payload,'$.productId') productId,
    json_extract(payload,'$.storageId') storageId,json_extract(payload,'$.batchNumber') batchNumber
    FROM ${source} WHERE json_extract(payload,'$.workspaceId')=${ws} AND coalesce(json_extract(payload,'$.isDeleted'),0)=0)
    WHERE storageId NOT IN ${sql.list(access.isAdmin ? [] : [...access.excludedStorageIds])}
    AND (${search}='' OR instr(lower(batchNumber),${search}) OR instr(lower(json_extract(payload,'$.notes')),${search})
      OR productId IN (SELECT entity_id FROM local_entities WHERE entity_type='products' AND workspace_id=${ws}
        AND coalesce(json_extract(payload,'$.isDeleted'),0)=0
        AND instr(lower(json_extract(payload,'$.name')||' '||coalesce(json_extract(payload,'$.sku'),'')),${search}))
      OR storageId IN (SELECT entity_id FROM local_entities WHERE entity_type='storages' AND workspace_id=${ws}
        AND instr(lower(json_extract(payload,'$.name')),${search})))`
  const result = await sqlitePage<{ productId: string; storageId: string; batches: string; batchQuantity: number }>(
    workspaceId, sql, `SELECT productId,storageId,json_group_array(payload) batches,sum(json_extract(payload,'$.quantity')) batchQuantity
      FROM (${matches} ORDER BY batchNumber COLLATE NOCASE,entity_id) GROUP BY productId,storageId`,
    'productId,storageId', query)
  return { ...result, rows: result.rows.map(({ productId, storageId, batchQuantity, batches }) => ({
    productId, storageId, batchQuantity, rows: (JSON.parse(batches) as string[]).map(payload => productPayload<StockBatch>(payload,workspaceId)),
  })) }
}
