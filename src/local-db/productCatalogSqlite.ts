import { SERVICES_VIRTUAL_STORAGE_ID } from '@/lib/catalogItem'
import { db } from './database'
import type { CurrencyCode, Product } from './models'
import type { ProductCatalogPage, ProductCatalogPageQuery } from './productCatalog'
import { attachProductCategoryIds } from './productCategories'
import { ProductSql, productPayload, productSource, selectProductSql, sqliteProductRows } from './productSqlite'
import { filterProductsByStorageAccess, type StorageAccess } from './storagePermissions'

export type CatalogScope = {
  isAdmin: boolean
  excludedStorageIds: string[]
  serviceIds: string[] | null
  excludedCategoryIds?: readonly string[]
  storageId?: string
  requirePositiveStock?: boolean
  mode?: 'autocomplete' | 'services'
}

export function catalogScope(access: StorageAccess, ids: ReadonlySet<string> | null): CatalogScope {
  return { isAdmin: access.isAdmin, excludedStorageIds: [...access.excludedStorageIds].sort(),
    serviceIds: ids ? [...ids].sort() : null }
}

export function catalogDefaults(workspaceId: string): ProductCatalogPageQuery {
  return {
    workspaceId, search: '', catalogType: 'all', sort: 'name_asc', page: 1, pageSize: 8,
    categoryIds: [], storageIds: [], stockStorageIds: [], currencies: [],
    minPrice: '', maxPrice: '', minStock: '', maxStock: '',
  }
}

export async function readSqliteProductParentLabels(workspaceId: string, ids: string[], scope: CatalogScope) {
  if (!ids.length) return []
  const sql = new ProductSql()
  const { source } = productCatalogSource(workspaceId, scope, sql)
  const rows = await selectProductSql<{ id: string; payload: string }>(workspaceId,
    `WITH ${source} SELECT id,payload FROM permitted WHERE id IN ${sql.list(ids)}`, sql.values)
  return rows.map(row => {
    const product = productPayload<Product>(row.payload, workspaceId, row.id)
    return { id: product.id, name: product.name }
  })
}

type CatalogRow = {
  entity_id: string | null
  payload: string | null
  matched: number
  total: number
  families: number
  currencies: string
  multi: number
}

/** Search products first, then check related rows only for matching candidates. */
export async function readSqliteProductAutocomplete(workspaceId: string, search: string, scope: CatalogScope) {
  const sql = new ProductSql()
  const active = (table: string) => `(SELECT entity_id,payload FROM ${productSource(table, workspaceId, sql)}
    WHERE json_extract(payload,'$.workspaceId')=${sql.bind(workspaceId)}
    AND coalesce(json_extract(payload,'$.isDeleted'),0)=0)`
  const products = active('products')
  const inventory = active('inventory')
  const assignments = active('product_storage_assignments')
  const categories = active('product_categories')
  const excluded = sql.list(scope.isAdmin ? [] : scope.excludedStorageIds)
  const visible = (field: string) => `(${field} IS NULL OR ${field} NOT IN ${excluded})`
  const field = (alias: string, key: string) => `json_extract(${alias}.payload,'$.${key}')`
  const related = (source: string, alias: string, extra = '1') =>
    `EXISTS (SELECT 1 FROM ${source} ${alias} WHERE ${field(alias, 'productId')}=p.entity_id AND ${extra})`
  const storage = (alias: string) => field(alias, 'storageId')
  const primary = field('p', 'storageId')
  const storageScope = field('p', 'storageScope')
  const service = `coalesce(${field('p', 'isService')},0)=1`
  const needle = sql.bind(search.toLowerCase())
  const where: string[] = []
  if (!scope.isAdmin) {
    const hasVisible = `(${related(inventory, 'i', visible(storage('i')))} OR ${related(assignments, 'a', visible(storage('a')))})`
    const noLocations = `(NOT ${related(inventory, 'i')} AND NOT ${related(assignments, 'a')})`
    where.push(`(${service} OR CASE ${storageScope}
      WHEN 'unresolved' THEN 0
      WHEN 'storage' THEN (${hasVisible} OR (${noLocations} AND coalesce(${primary},'')<>'' AND ${visible(primary)}))
      ELSE (${visible(primary)} AND NOT ${related(inventory, 'i', `NOT ${visible(storage('i'))}`)}) END)`)
  }
  if (scope.serviceIds !== null) where.push(`(NOT (${service}) OR p.entity_id IN ${sql.list(scope.serviceIds)})`)
  if (scope.excludedCategoryIds?.length) {
    const ids = sql.list(scope.excludedCategoryIds)
    where.push(`(NOT ${related(categories, 'c', `${field('c', 'categoryId')} IN ${ids}`)} AND
      (${related(categories, 'c')} OR NOT EXISTS (SELECT 1 FROM json_each(p.payload,'$.categoryIds') j WHERE j.value IN ${ids})))`)
  }
  if (scope.storageId === SERVICES_VIRTUAL_STORAGE_ID) where.push(service)
  else if (scope.storageId) {
    const location = sql.bind(scope.storageId)
    const match = scope.requirePositiveStock
      ? related(inventory, 'i', `${storage('i')}=${location} AND ${field('i', 'quantity')}>0`)
      : `(${storageScope}='workspace' OR ${primary}=${location} OR
          ${related(inventory, 'i', `${storage('i')}=${location}`)} OR ${related(assignments, 'a', `${storage('a')}=${location}`)})`
    where.push(`NOT (${service}) AND ${visible(location)} AND ${match}`)
  }
  const rows = await selectProductSql<{ entity_id: string; payload: string }>(workspaceId, `
    WITH candidates AS MATERIALIZED (SELECT * FROM ${products} p WHERE
      instr(lower(coalesce(${field('p', 'name')},'')),${needle})>0 OR
      instr(lower(coalesce(${field('p', 'sku')},'')),${needle})>0)
    SELECT p.entity_id,p.payload FROM candidates p WHERE ${where.join(' AND ') || '1'}
    ORDER BY ${field('p', 'name')} COLLATE NOCASE,p.entity_id LIMIT ${sql.bind(16)}`, sql.values)
  const matches = rows.map(row => productPayload<Product>(row.payload, workspaceId, row.entity_id))
  if (!matches.length) return []
  const filter = { productId: matches.map(row => row.id), isDeleted: false }
  const [positions, locations, categoryRows] = await Promise.all([
    sqliteProductRows(workspaceId, db.inventory, filter),
    sqliteProductRows(workspaceId, db.product_storage_assignments, filter),
    sqliteProductRows(workspaceId, db.product_categories, filter),
  ])
  const access: StorageAccess = { isAdmin: scope.isAdmin, excludedStorageIds: new Set(scope.excludedStorageIds) }
  return attachProductCategoryIds(filterProductsByStorageAccess(matches, positions, access, locations), categoryRows)
}

export function productCatalogSource(workspaceId: string, scope: CatalogScope, sql: ProductSql) {
  const ws = sql.bind(workspaceId)
  const active = (type: string) => `entity_type='${type}' AND workspace_id=${ws}
    AND json_extract(payload,'$.workspaceId')=${ws} AND coalesce(json_extract(payload,'$.isDeleted'),0)=0`
  const excluded = sql.list(scope.isAdmin ? [] : scope.excludedStorageIds)
  const visible = (field: string) => `(${field} IS NULL OR ${field} NOT IN ${excluded})`
  const access: StorageAccess = { isAdmin: scope.isAdmin, excludedStorageIds: new Set(scope.excludedStorageIds) }
  const eligibility: string[] = []
  const categoryMatch = (predicate: string) =>
    `EXISTS (SELECT 1 FROM categories c WHERE c.pid=p.id AND ${predicate})`
  if (!scope.isAdmin) {
    eligibility.push(`(p.service OR CASE p.scope
      WHEN 'unresolved' THEN 0
      WHEN 'storage' THEN (p.locations>0 OR (p.allLocations=0 AND p.primaryId IS NOT NULL AND ${visible('p.primaryId')}))
      ELSE ${visible('p.primaryId')} AND p.restricted=0 END)`)
  }
  if (scope.serviceIds !== null) eligibility.push(`(NOT p.service OR p.id IN ${sql.list(scope.serviceIds)})`)
  if (scope.excludedCategoryIds?.length) eligibility.push(`NOT ${categoryMatch('c.cid IN '+sql.list(scope.excludedCategoryIds))}`)
  if (scope.storageId === SERVICES_VIRTUAL_STORAGE_ID) eligibility.push('p.service')
  else if (scope.storageId) {
    const storage = sql.bind(scope.storageId)
    eligibility.push(`NOT p.service AND ${visible(storage)} AND (${scope.requirePositiveStock ? '' :
      `p.scope='workspace' OR p.primaryId=${storage} OR `}
      EXISTS (SELECT 1 FROM locations l WHERE l.pid=p.id AND l.sid=${storage} ${scope.requirePositiveStock ? 'AND l.qty>0' : ''}))`)
  }
  const source = `
    locations AS (
      SELECT json_extract(payload,'$.productId') pid, json_extract(payload,'$.storageId') sid,
        json_extract(payload,'$.quantity') qty FROM local_entities WHERE ${active('inventory')}
      UNION ALL SELECT json_extract(payload,'$.productId'),json_extract(payload,'$.storageId'),NULL
        FROM local_entities WHERE ${active('product_storage_assignments')}
    ), positions AS (
      SELECT pid, count(*) allLocations, count(DISTINCT CASE WHEN ${visible('sid')} THEN sid END) locations,
        sum(CASE WHEN ${visible('sid')} THEN qty END) quantity,
        count(DISTINCT CASE WHEN qty>0 AND ${visible('sid')} THEN sid END) stocked,
        max(CASE WHEN qty IS NOT NULL AND NOT ${visible('sid')} THEN 1 ELSE 0 END) restricted
      FROM locations GROUP BY pid
    ), assigned AS (
      SELECT json_extract(payload,'$.productId') pid, json_extract(payload,'$.categoryId') cid
        FROM local_entities WHERE ${active('product_categories')}
    ), categories AS (
      SELECT * FROM assigned UNION ALL
      SELECT entity_id, j.value FROM local_entities, json_each(payload,'$.categoryIds') j
        WHERE ${active('products')} AND NOT EXISTS (SELECT 1 FROM assigned WHERE pid=entity_id)
    ), items AS (
      SELECT entity_id id, payload, ${scope.mode === 'services' ? 'entity_id' : "coalesce(nullif(json_extract(payload,'$.parentProductId'),''),entity_id)"} family,
        coalesce(json_extract(payload,'$.isService'),0) service, json_extract(payload,'$.storageScope') scope,
        json_extract(payload,'$.storageId') primaryId, json_extract(payload,'$.name') name, json_extract(payload,'$.sku') sku,
        json_extract(payload,'$.currency') currency, json_extract(payload,'$.price') price, json_extract(payload,'$.createdAt') created,
        coalesce(stocked,0) stocked, coalesce(locations,0) locations, coalesce(allLocations,0) allLocations, coalesce(restricted,0) restricted,
        ${scope.isAdmin ? "json_extract(payload,'$.quantity')" : `coalesce(quantity, CASE WHEN json_extract(payload,'$.storageScope')='storage'
          THEN 0 ELSE json_extract(payload,'$.quantity') END)`} stock
      FROM local_entities LEFT JOIN positions ON pid=entity_id WHERE ${active('products')}
    ), permitted AS (
      SELECT * FROM items p WHERE ${eligibility.join(' AND ') || '1'}
    )`
  return { source, active, visible, categoryMatch, access, excluded }
}

// Each relation is scoped before joining. Project only the identifiers and
// sort values needed to page families, then load payloads for those families.
export async function readSqliteCatalog(
  query: ProductCatalogPageQuery, scope: CatalogScope,
): Promise<ProductCatalogPage> {
  const workspaceId = query.workspaceId!
  const sql = new ProductSql()
  const { source, active, visible, categoryMatch, access, excluded } = productCatalogSource(workspaceId, scope, sql)
  const conditions: string[] = []
  if (query.catalogType !== 'all') conditions.push(query.catalogType === 'services' ? 'p.service' : 'NOT p.service')
  if (query.categoryIds.length) conditions.push(categoryMatch('c.cid IN '+sql.list(query.categoryIds)))
  if (query.storageIds.length) {
    const ids = sql.list(query.storageIds)
    conditions.push(`((p.primaryId IN ${ids} AND ${visible('p.primaryId')}) OR
      EXISTS (SELECT 1 FROM locations l WHERE l.pid=p.id AND l.sid IN ${ids} AND ${visible('l.sid')}))`)
  }
  if (query.stockStorageIds.length) conditions.push(`EXISTS (SELECT 1 FROM locations l WHERE
    l.pid=p.id AND l.qty>0 AND l.sid IN ${sql.list(query.stockStorageIds)} AND ${visible('l.sid')})`)
  if (query.currencies.length) conditions.push(`p.currency IN ${sql.list(query.currencies)}`)
  for (const [filter, value] of [['p.price >=', query.minPrice], ['p.price <=', query.maxPrice],
    ['p.stock >=', query.minStock], ['p.stock <=', query.maxStock]]) {
    if (value && Number.isFinite(Number(value))) conditions.push(filter + ' ' + sql.bind(Number(value)))
  }
  if (query.reservationStatus && query.reservationStatus !== 'all') {
    conditions.push(`p.id ${query.reservationStatus === 'reserved' ? 'IN' : 'NOT IN'} (
      SELECT json_extract(line.value,'$.productId') FROM (SELECT payload FROM local_entities WHERE ${active('sales_orders')}
        AND json_extract(payload,'$.status')='pending') o, json_each(o.payload,'$.items') line
      WHERE json_extract(line.value,'$.productId') IS NOT NULL AND
      coalesce(json_extract(line.value,'$.storageId'),json_extract(o.payload,'$.sourceStorageId')) NOT IN ${excluded}
      AND coalesce(json_extract(line.value,'$.inventoryQuantity'),json_extract(line.value,'$.quantity'),0)
        + coalesce(json_extract(line.value,'$.freeBonusInventoryQuantity'),json_extract(line.value,'$.freeBonusQuantity'),json_extract(line.value,'$.freeQuantity'),0)>0)`)
  }
  if (query.search.trim()) {
    const needle = sql.bind(query.search.trim().toLowerCase())
    const search = (column: string) => `instr(lower(${column}),${needle})>0`
    const tests = [search('p.name'), search('p.sku')]
    if (scope.mode === 'services') tests.push(search("json_extract(p.payload,'$.description')"))
    if (scope.mode !== 'autocomplete') tests.push(categoryMatch(`c.cid IN (SELECT entity_id FROM local_entities
      WHERE ${active('categories')} AND ${search("json_extract(payload,'$.name')")})`))
    if (!scope.mode) tests.push(
      `p.id IN (SELECT entity_id FROM local_entities WHERE ${active('products')} AND
        (${search("json_extract(payload,'$.barcode')")} OR EXISTS (SELECT 1 FROM json_each(payload,'$.barcodes') b WHERE ${search('b.value')})))`,
      `p.id IN (SELECT json_extract(payload,'$.productId') FROM local_entities WHERE ${active('product_barcodes')}
        AND ${search("json_extract(payload,'$.barcode')")})`,
      `EXISTS (SELECT 1 FROM local_entities WHERE ${active('storages')} AND ${visible('entity_id')}
        AND ${search("json_extract(payload,'$.name')")} AND (entity_id=p.primaryId OR entity_id IN
          (SELECT sid FROM locations WHERE pid=p.id)))`)
    conditions.push('('+tests.join(' OR ')+')')
  }
  const sort = { name: 'p.name COLLATE NOCASE', sku: 'p.sku COLLATE NOCASE', price: 'p.price', stock: 'p.stock', date: 'p.created' }
  const column = sort[query.sort.split('_')[0] as keyof typeof sort] ?? sort.name
  const order = column + (query.sort.endsWith('_desc') ? ' DESC' : ' ASC') + ', p.id'
  const pageSize = Math.max(1, Math.floor(query.pageSize))
  const offset = (Math.max(1, Math.floor(query.page)) - 1) * pageSize
  const rows = await selectProductSql<CatalogRow>(workspaceId, `
    WITH ${source}, matches AS (
      SELECT p.id,p.family,row_number() OVER (ORDER BY ${order}) rank FROM permitted p
      WHERE ${conditions.join(' AND ') || '1'}
    ), page AS (
      SELECT ${scope.mode === 'autocomplete' ? 'id' : 'family'} family,min(rank) firstRank FROM matches
        GROUP BY ${scope.mode === 'autocomplete' ? 'id' : 'family'} ORDER BY firstRank,family
        LIMIT ${sql.bind(pageSize)} OFFSET ${sql.bind(offset)}
    ), totals AS (
      SELECT count(*) total,count(DISTINCT ${scope.mode === 'autocomplete' ? 'id' : 'family'}) families,
        (SELECT json_group_array(DISTINCT currency) FROM permitted) currencies,
        (SELECT coalesce(max(stocked>1),0) FROM permitted p JOIN matches m ON p.id=m.id) multi FROM matches
    )
    SELECT totals.*, p.id entity_id,p.payload,m.id IS NOT NULL matched FROM totals
      LEFT JOIN page ON 1 LEFT JOIN permitted p ON page.family=p.${scope.mode === 'autocomplete' ? 'id' : 'family'} LEFT JOIN matches m ON m.id=p.id
      ORDER BY page.firstRank, p.id<>p.family, m.rank, p.id`, sql.values)
  const products = rows.flatMap(row => row.payload && row.entity_id
    ? [productPayload<Product>(row.payload, workspaceId, row.entity_id)] : [])
  const ids = products.map(p => p.id)
  const filter = { productId: ids, isDeleted: false }
  const [inventory, assignments, categories] = ids.length ? await Promise.all([
    sqliteProductRows(workspaceId, db.inventory, filter),
    sqliteProductRows(workspaceId, db.product_storage_assignments, filter),
    sqliteProductRows(workspaceId, db.product_categories, filter),
  ]) : [[], [], []]
  const permitted = (row: {storageId: string}) => scope.isAdmin || !access.excludedStorageIds.has(row.storageId)
  const summary = rows[0]
  return {
    products: attachProductCategoryIds(filterProductsByStorageAccess(products, inventory, access, assignments), categories),
    inventoryRows: inventory.filter(permitted), assignmentRows: assignments.filter(permitted),
    matchedProductIds: rows.flatMap(row => row.matched && row.entity_id ? [row.entity_id] : []),
    availableCurrencies: (JSON.parse(summary.currencies) as CurrencyCode[]).filter(Boolean),
    hasMultiStorageStock: !!summary.multi, totalCount: summary.total, familyCount: summary.families,
    pageCount: Math.max(1, Math.ceil(summary.families / pageSize)),
  }
}
