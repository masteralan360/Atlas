export interface StablePage<T> {
  items: T[]
  totalCount: number
}

export class ProductCachePageSetChangedError extends Error {
  constructor() {
    super('The visible product catalog kept changing during cache pagination.')
    this.name = 'ProductCachePageSetChangedError'
  }
}

/**
 * Collect keyset pages and restart if the server-reported catalog size changes
 * while requests are in flight. A stable cursor avoids offset shifts, while
 * the count check prevents committing a mixed generation after visibility or
 * deletion changes between page requests.
 */
export async function collectStableKeysetPages<T>(options: {
  fetchPage: (after: T | null) => Promise<StablePage<T>>
  getKey: (item: T) => string
  pageSize: number
  maxAttempts?: number
}): Promise<T[]> {
  const maxAttempts = options.maxAttempts ?? 3
  if (!Number.isInteger(options.pageSize) || options.pageSize < 1) {
    throw new Error('Keyset pagination requires a positive page size.')
  }

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const items: T[] = []
    const seenKeys = new Set<string>()
    let after: T | null = null
    let expectedCount: number | null = null
    let changedDuringRead = false

    for (;;) {
      const page = await options.fetchPage(after)
      if (!Array.isArray(page.items)
        || !Number.isSafeInteger(page.totalCount)
        || page.totalCount < 0
        || page.items.length > options.pageSize) {
        throw new Error('The paged product response was invalid.')
      }

      if (expectedCount !== null && page.totalCount !== expectedCount) {
        changedDuringRead = true
        break
      }
      expectedCount = page.totalCount

      for (const item of page.items) {
        const key = options.getKey(item)
        if (!key || seenKeys.has(key)) {
          throw new Error('The paged product response contained a missing or duplicate cursor key.')
        }
        seenKeys.add(key)
        items.push(item)
      }

      if (items.length > expectedCount) {
        changedDuringRead = true
        break
      }

      if (page.items.length < options.pageSize) {
        if (items.length === expectedCount) return items
        changedDuringRead = true
        break
      }

      after = page.items[page.items.length - 1]
    }

    if (!changedDuringRead || attempt + 1 === maxAttempts) {
      throw new ProductCachePageSetChangedError()
    }
  }

  throw new ProductCachePageSetChangedError()
}
