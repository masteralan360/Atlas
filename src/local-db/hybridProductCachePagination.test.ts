import { describe, expect, it } from 'vitest'
import { collectStableKeysetPages } from './hybridProductCachePagination'

describe('collectStableKeysetPages', () => {
  it('restarts when a product disappears between pages', async () => {
    const pageSize = 1_000
    type CatalogProduct = { id: string }
    let catalog: CatalogProduct[] = Array.from({ length: 1_002 }, (_, index) => ({
      id: String(index + 1).padStart(4, '0'),
    }))
    let removedProduct = false

    const result = await collectStableKeysetPages<CatalogProduct>({
      pageSize,
      getKey: (product) => product.id,
      fetchPage: async (after) => {
        const totalCount = catalog.length
        const start = after
          ? catalog.findIndex((product) => product.id > after.id)
          : 0
        const pageStart = start < 0 ? catalog.length : start
        const items = catalog.slice(pageStart, pageStart + pageSize)

        if (!removedProduct && after === null) {
          catalog = catalog.slice(1)
          removedProduct = true
        }

        return { items, totalCount }
      },
    })

    const ids = result.map((product) => product.id)
    expect(ids).toHaveLength(1_001)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).not.toContain('0001')
    expect(ids).toContain('1001')
    expect(ids).toContain('1002')
  })
})
