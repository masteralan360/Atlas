import { useMemo } from 'react'
import { localProductWorkspace, ProductSql, selectProductSql, useLocalProductQuery } from './productSqlite'

type SelectionFilters = {
  search: string
  category?: string
  currency?: string | null
  storageId?: string
  includeDescription?: boolean
  sortByName?: boolean
  variantParentId?: string
}

type Position = { id: string; storageId?: string | null }

// POS also needs the unfiltered positions for scanning, ticket lines and cart validation.
// Return indices into the permitted positions so that batch and pricing metadata stay intact.
export async function sqliteProductMatches(workspaceId: string, positions: string, filters: SelectionFilters) {
  const sql = new ProductSql()
  const ws = sql.bind(workspaceId)
  const active = (type: string) => `entity_type='${type}' AND workspace_id=${ws}
    AND json_extract(payload,'$.workspaceId')=${ws} AND coalesce(json_extract(payload,'$.isDeleted'),0)=0`
  const field = (name: string) => `json_extract(p.payload,'$.${name}')`
  const where = [active('products')]
  if (filters.variantParentId) {
    where.push(`p.entity_id<>${sql.bind(filters.variantParentId)} AND nullif(${field('parentProductId')},'') IS NULL
      AND NOT EXISTS (SELECT 1 FROM local_entities WHERE ${active('products')}
        AND json_extract(payload,'$.parentProductId')=p.entity_id)`)
  }
  if (filters.storageId !== undefined) where.push(`json_extract(pos.value,'$[1]')=${sql.bind(filters.storageId)}`)
  if (filters.currency) where.push(`lower(coalesce(${field('currency')},'')) IN ('',${sql.bind(filters.currency.toLowerCase())})`)
  if (filters.search.trim()) {
    const term = sql.bind(filters.search.trim().toLowerCase())
    const fields = filters.includeDescription ? ['name','sku','description'] : ['name','sku']
    where.push(filters.variantParentId
      ? `instr(lower(${field('name')}||' '||coalesce(${field('sku')},'')),${term})`
      : '(' + fields.map(name => `instr(lower(${field(name)}),${term})`).join(' OR ') + ')')
  }
  if (filters.category && filters.category !== 'all') {
    const assigned = `SELECT json_extract(payload,'$.categoryId') FROM local_entities
      WHERE ${active('product_categories')} AND json_extract(payload,'$.productId')=p.entity_id`
    const fallback = `SELECT value FROM json_each(p.payload,'$.categoryIds') WHERE NOT EXISTS (${assigned})`
    where.push(filters.category === 'none' ? `NOT EXISTS (${assigned} UNION ALL ${fallback})`
      : `${sql.bind(filters.category)} IN (${assigned} UNION ALL ${fallback})`)
  }
  const order = filters.sortByName ? `${field('name')} COLLATE NOCASE,p.entity_id,pos.key` : 'pos.key'
  const rows = await selectProductSql<{ idx: number }>(workspaceId, `
    SELECT pos.key idx FROM json_each(${sql.bind(positions)}) pos
    JOIN local_entities p ON p.entity_id=json_extract(pos.value,'$[0]')
    WHERE ${where.join(' AND ')} ORDER BY ${order}`,sql.values)
  return rows.map(row => row.idx)
}

export function useLocalProductMatches<T extends Position>(
  workspaceId: string | undefined, products: readonly T[], filters: SelectionFilters, enabled = true,
) {
  const local = enabled && workspaceId && localProductWorkspace(workspaceId)
  const positions = useMemo(() => local ? JSON.stringify(products.map(p => [p.id, p.storageId])) : '',
    [local, products])
  const query = useLocalProductQuery(workspaceId, 'selection', { positions, filters },
    id => sqliteProductMatches(id, positions, filters), !!local && !!products.length)
  return useMemo(() => local ? (query.data ?? []).map(index => products[index]) : undefined,
    [local, products, query.data])
}
