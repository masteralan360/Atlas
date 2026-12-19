import Dexie from 'dexie'
import { queryClient } from '@/query/queryClient'
import { queryKeys } from '@/query/queryKeys'
import type { LocalModeSqliteMutation, SqliteConnection } from './localModeSqlite'

const productTables = new Set([
  'products', 'product_categories', 'product_storage_assignments', 'product_barcodes', 'product_uoms',
  'categories', 'units', 'storages', 'storage_member_exclusions', 'inventory', 'sales_orders',
  'agents', 'agent_excluded_categories', 'sales', 'sale_returns', 'purchase_orders', 'order_return_items',
  'service_access_categories', 'service_access_category_services', 'service_access_category_members',
  'price_books', 'price_book_items', 'price_book_unit_prices', 'product_commission_rules',
  'agent_product_commission_entries', 'product_commission_rule_agents', 'product_discounts', 'category_discounts', 'stock_batches',
  'inventory_transactions', 'inventory_transfer_batches', 'inventory_transfer_transactions', 'reorder_transfer_rules',
  'users', 'profiles',
  'business_partner_groups', 'business_partner_group_users', 'business_partner_group_partners',
])

const lookupTables = new Set([
  'business_partners', 'agents', 'agent_types', 'rental_vehicles',
  'business_partner_groups', 'business_partner_group_users', 'business_partner_group_partners',
  'users', 'profiles',
])

const orderReadDependencies = new Set([
  'sales_orders', 'purchase_orders', 'sales_order_agent_assignments', 'business_partners',
  'business_partner_groups', 'business_partner_group_users', 'business_partner_group_partners',
  'customers', 'suppliers', 'storage_member_exclusions', 'service_access_categories',
  'service_access_category_members', 'service_access_category_services', 'agents',
  'users', 'profiles', 'payment_transactions', 'order_returns', 'order_return_items',
])

const partnerSummaryDependencies = new Set([
  'business_partners', 'sales_orders', 'purchase_orders', 'loans', 'loan_payments',
  'loan_installments', 'installment_sales', 'installment_sale_payments', 'payment_transactions',
  'customers', 'suppliers', 'business_partner_groups', 'business_partner_group_users', 'business_partner_group_partners',
])

export async function ensureProductIndexes(connection: SqliteConnection) {
  const indexes = [
    ['products', 'skuKey'], ['products', 'parentProductId'], ['products', 'name'], ['products', 'isService'],
    ['product_barcodes', 'barcode'], ['product_barcodes', 'productId'],
    ['product_categories', 'productId', 'categoryId'], ['product_uoms', 'productId'],
    ['product_storage_assignments', 'productId', 'storageId'], ['price_book_items', 'productId'],
    ['stock_batches', 'productId', 'storageId'], ['inventory_transactions', 'createdAt'],
    ['inventory_transactions', 'productId', 'createdAt'], ['sales_orders', 'status'],
    ['sales_orders', 'createdAt'], ['sales_orders', 'customerId'], ['sales_orders', 'businessPartnerId'],
    ['purchase_orders', 'createdAt'], ['purchase_orders', 'status'], ['purchase_orders', 'supplierId'],
    ['purchase_orders', 'businessPartnerId'],
    ['loans', 'linkedPartyId'], ['installment_sales', 'customerBusinessPartnerId'],
    ['business_partners', 'partnerName'], ['business_partners', 'mergedIntoBusinessPartnerId'], ['agents', 'businessPartnerId'],
    ['rental_vehicles', 'plateNumber'], ['business_partner_group_users', 'userId', 'groupId'],
    ['business_partner_group_partners', 'businessPartnerId', 'groupId'],
    ['inventory', 'productId', 'storageId'],
    ['service_access_category_services', 'serviceId', 'categoryId'],
    ['service_access_category_members', 'userId', 'categoryId'],
  ]
  for (const [table, ...fields] of indexes) {
    const columns = fields.map(field => field === 'skuKey'
      ? "COALESCE(json_extract(payload,'$.skuKey'),lower(trim(json_extract(payload,'$.sku'))))"
      : `json_extract(payload,'$.${field}')`)
    await connection.execute(`CREATE INDEX IF NOT EXISTS idx_local_${table}_${fields.join('_')}
      ON local_entities(workspace_id, ${columns.join(', ')}, entity_id) WHERE entity_type='${table}'`)
  }
  await connection.execute(`CREATE INDEX IF NOT EXISTS idx_local_payment_partner_account
    ON local_entities(workspace_id, json_extract(payload,'$.metadata.businessPartnerId'), entity_id)
    WHERE entity_type='payment_transactions'`)
}

// Publish only after the SQLite transaction (including the PWA flush) succeeded.
export function invalidateLocalProductQueries(mutations: readonly LocalModeSqliteMutation[]) {
  const changed = new Map<string, Set<string>>()
  for (const { workspaceId, tableName } of mutations) {
    if (!workspaceId || (!productTables.has(tableName) && !lookupTables.has(tableName) && !orderReadDependencies.has(tableName) && !partnerSummaryDependencies.has(tableName))) continue
    const tables = changed.get(workspaceId) ?? new Set<string>()
    tables.add(tableName)
    changed.set(workspaceId, tables)
  }
  for (const [id, tables] of changed) {
    const affects = (...names: string[]) => names.some(name => tables.has(name))
    const invalidate = (queryKey: readonly unknown[]) => {
      Dexie.ignoreTransaction(() => { void queryClient.invalidateQueries({ queryKey }) })
    }
    if (affects('business_partners', 'business_partner_groups', 'business_partner_group_users', 'business_partner_group_partners')) {
      invalidate(queryKeys.businessPartners.all(id))
    } else if ([...tables].some(table => partnerSummaryDependencies.has(table))) {
      Dexie.ignoreTransaction(() => { void queryClient.invalidateQueries({
        queryKey: queryKeys.businessPartners.all(id),
        predicate: query => !query.queryKey.includes('sqlite-identities'),
      }) })
    }
    if (affects('sales_orders')) invalidate(queryKeys.orders.all(id, 'sales'))
    if (affects('purchase_orders')) invalidate(queryKeys.orders.all(id, 'purchase'))
    if (affects('sales_orders', 'purchase_orders')) invalidate(queryKeys.orders.details(id))
    if (affects('sales_orders', 'purchase_orders')) invalidate(queryKeys.orders.localReads(id))
    if ([...tables].some(table => orderReadDependencies.has(table)
      && table !== 'sales_orders' && table !== 'purchase_orders')) {
      invalidate(queryKeys.orders.all(id, 'sales'))
      invalidate(queryKeys.orders.all(id, 'purchase'))
      invalidate(queryKeys.orders.localReads(id))
      invalidate(queryKeys.orders.details(id))
    }
    if ([...tables].some(table => productTables.has(table))) {
      invalidate(queryKeys.orders.localReads(id))
      invalidate(queryKeys.localProducts.all(id))
      invalidate([...queryKeys.localLookups.all(id), 'products'])
    }
    if ([...tables].some(table => lookupTables.has(table))) {
      invalidate(queryKeys.localProducts.all(id))
      invalidate(queryKeys.localLookups.all(id))
      invalidate(queryKeys.directTransactions.all(id))
    }
    if (affects('products', 'inventory', 'sales_orders', 'stock_batches')) invalidate(queryKeys.stockReservations.all(id))
    if (affects('products', 'inventory_transactions')) invalidate(queryKeys.inventoryTransactions.all(id))
    if (affects('inventory_transactions')) invalidate(queryKeys.stockAdjustments.all(id))
    if (affects('stock_batches', 'products', 'storages')) invalidate(queryKeys.stockBatches.all(id))
    if (affects('inventory_transfer_transactions')) invalidate(queryKeys.inventoryTransferTransactions.all(id))
    if (affects('products', 'categories', 'product_categories', 'inventory', 'product_discounts', 'category_discounts')) {
      invalidate(queryKeys.discounts.all(id))
    }
  }
}
