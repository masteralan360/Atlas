import type { createAdminClient } from './supabase.ts'

const PRODUCT_ID_BATCH_SIZE = 200
const PRODUCT_ID_BATCH_CONCURRENCY = 4

/** Keep public catalogs and order allocation on the same unreserved quantities. */
export async function withSellableStock<T extends { product_id: string; storage_id: string; quantity: number | string | null }>(
  client: ReturnType<typeof createAdminClient>, workspaceId: string, inventory: T[],
): Promise<T[]> {
  const productIds = [...new Set(inventory.map(row => row.product_id))]
  const storageIds = [...new Set(inventory.map(row => row.storage_id))]
  const quantities = new Map<string, number>()

  const batches: string[][] = []
  for (let offset = 0; offset < productIds.length; offset += PRODUCT_ID_BATCH_SIZE) {
    batches.push(productIds.slice(offset, offset + PRODUCT_ID_BATCH_SIZE))
  }

  // These independent RPCs used to run one after another. Keep concurrency
  // bounded to reduce catalog latency without flooding PostgREST on large stores.
  for (let offset = 0; offset < batches.length; offset += PRODUCT_ID_BATCH_CONCURRENCY) {
    const results = await Promise.all(batches
      .slice(offset, offset + PRODUCT_ID_BATCH_CONCURRENCY)
      .map(productBatch => client.rpc('get_storefront_sellable_quantities', {
        p_workspace_id: workspaceId,
        p_product_ids: productBatch,
        p_storage_ids: storageIds,
      })))

    for (const { data, error } of results) {
      if (error) throw error
      for (const row of data ?? []) quantities.set(`${row.product_id}:${row.storage_id}`, Number(row.quantity))
    }
  }

  return inventory.map(row => ({ ...row, quantity: quantities.get(`${row.product_id}:${row.storage_id}`) ?? 0 }))
}
