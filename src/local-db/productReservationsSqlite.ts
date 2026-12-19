import type { Inventory, SalesOrder } from './models'
import { ProductSql, productPayload, productSource, selectProductSql } from './productSqlite'
import { sqlitePage } from './productStockSqlite'
import type { StockPosition } from './stockReservationData'

export async function sqliteInventoryPositions(workspaceId: string, positions: readonly StockPosition[]) {
  if (!positions.length) return []
  const sql = new ProductSql()
  const source = productSource('inventory',workspaceId,sql)
  const rows = await selectProductSql<{ payload: string; entity_id: string }>(workspaceId,`
    SELECT entity_id,payload FROM ${source} WHERE coalesce(json_extract(payload,'$.isDeleted'),0)=0
      AND (json_extract(payload,'$.productId'),json_extract(payload,'$.storageId')) IN
      (SELECT json_extract(value,'$.productId'),json_extract(value,'$.storageId') FROM json_each(${sql.bind(JSON.stringify(positions))}))
      ORDER BY entity_id`,sql.values)
  return rows.map(row => productPayload<Inventory>(row.payload,workspaceId,row.entity_id))
}

function pendingOrders(workspaceId: string, sql: ProductSql, excludeOrderId?: string) {
  return `SELECT entity_id,payload FROM ${productSource('sales_orders',workspaceId,sql)}
    WHERE json_extract(payload,'$.status')='pending' AND coalesce(json_extract(payload,'$.isDeleted'),0)=0
    AND json_extract(payload,'$.workspaceId')=${sql.bind(workspaceId)}
    ${excludeOrderId ? 'AND entity_id<>'+sql.bind(excludeOrderId) : ''}`
}

export async function sqliteProductReservations(
  workspaceId: string, productIds: readonly string[], excludeOrderId?: string,
) {
  if (!productIds.length) return []
  const sql = new ProductSql()
  const rows = await selectProductSql<{ payload: string; entity_id: string }>(workspaceId,`
    ${pendingOrders(workspaceId,sql,excludeOrderId)} AND EXISTS (
      SELECT 1 FROM json_each(payload,'$.items') WHERE json_extract(value,'$.productId') IN ${sql.list(productIds)}
    ) ORDER BY json_extract(payload,'$.createdAt'),entity_id`,sql.values)
  return rows.map(row => productPayload<SalesOrder>(row.payload,workspaceId,row.entity_id))
}

export async function sqliteReservationDetails(
  workspaceId: string, position: StockPosition, page: number, excluded: readonly string[], creator?: string,
) {
  const sql = new ProductSql()
  const orders = pendingOrders(workspaceId,sql)
  const location = "coalesce(nullif(json_extract(line.value,'$.storageId'),''),json_extract(o.payload,'$.sourceStorageId'))"
  const result = await sqlitePage<{id:string; order_number:string; created_at:string; quantity:number}>(
    workspaceId,sql,`SELECT entity_id id,json_extract(o.payload,'$.orderNumber') order_number,
      json_extract(o.payload,'$.createdAt') created_at,
      sum(coalesce(json_extract(line.value,'$.inventoryQuantity'),json_extract(line.value,'$.quantity')*coalesce(json_extract(line.value,'$.unitFactor'),1))
      + coalesce(json_extract(line.value,'$.freeBonusInventoryQuantity'),coalesce(json_extract(line.value,'$.freeBonusQuantity'),json_extract(line.value,'$.freeQuantity'),0)*coalesce(json_extract(line.value,'$.unitFactor'),1))) quantity
      FROM (${orders}) o,json_each(o.payload,'$.items') line
      WHERE json_extract(line.value,'$.productId')=${sql.bind(position.productId)}
        AND (${location} IS NULL OR ${location}=${sql.bind(position.storageId)})
        ${creator ? "AND json_extract(o.payload,'$.createdBy')="+sql.bind(creator) : ''}
        AND NOT EXISTS (SELECT 1 FROM json_each(o.payload,'$.items') line WHERE ${location} IN ${sql.list(excluded)})
      GROUP BY entity_id HAVING quantity>0`, 'created_at,id', {page,pageSize:20})
  return {total:result.totalCount, rows:result.rows}
}
