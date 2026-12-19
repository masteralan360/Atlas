import { productRowsById, productRow, productRows, useProductRead } from '@/local-db/productSqlite'

import { getSupabaseClientForTable } from '@/lib/supabaseSchema'
import { normalizeSupabaseActionError, runSupabaseAction } from '@/lib/supabaseRequest'
import { toCamelCase } from '@/lib/utils'
import { isOnline } from '@/lib/network'
import i18n from '@/i18n/config'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'

import { db } from './database'
import { addToOfflineMutations } from './offlineMutations'
import type { Product, ProductCategoryAssignment } from './models'

export function productCategoryAssignmentId(productId: string, categoryId: string) {
  return `${productId}:${categoryId}`
}

export function getProductCategoryIds(product: Pick<Product, 'categoryIds'>) {
  const requestedIds = Array.isArray(product.categoryIds) ? product.categoryIds : []
  return [...new Set(requestedIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
}

export function groupProductCategoryIds(
  products: readonly Pick<Product, 'id' | 'categoryIds'>[],
  assignments: readonly ProductCategoryAssignment[],
) {
  const idsByProduct = new Map<string, Set<string>>()
  for (const assignment of assignments) {
    if (assignment.isDeleted) continue
    const ids = idsByProduct.get(assignment.productId) ?? new Set<string>()
    ids.add(assignment.categoryId)
    idsByProduct.set(assignment.productId, ids)
  }

  const result = new Map<string, string[]>()
  for (const product of products) {
    const assignmentIds = idsByProduct.get(product.id)
    result.set(product.id, assignmentIds
      ? [...assignmentIds].sort((left, right) => left.localeCompare(right))
      : getProductCategoryIds(product))
  }
  return result
}

export function attachProductCategoryIds<T extends Pick<Product, 'id' | 'categoryIds'>>(
  products: readonly T[],
  assignments: readonly ProductCategoryAssignment[],
) {
  const idsByProduct = groupProductCategoryIds(products, assignments)
  return products.map((product) => ({ ...product, categoryIds: idsByProduct.get(product.id) ?? [] }))
}

export async function getProductCategoryAssignments(
  workspaceId: string,
  productIds?: readonly string[],
) {
  if (productIds && productIds.length === 0) return []
  const rows = productIds
    ? await productRows(db.product_categories, workspaceId, { productId: productIds, isDeleted: false },
        () => db.product_categories
      .where('[workspaceId+productId]')
      .anyOf(productIds.map((productId) => [workspaceId, productId]))
      .and((row) => !row.isDeleted)
      .toArray())
    : await productRows(db.product_categories, workspaceId, { isDeleted: false },
        () => db.product_categories
      .where('workspaceId')
      .equals(workspaceId)
      .and((row) => !row.isDeleted)
      .toArray())
  return rows
}

export function useProductCategoryAssignments(workspaceId: string | undefined) {
  const assignments = useProductRead(workspaceId, 'categories-by-product',
    () => workspaceId
      ? productRows(db.product_categories, workspaceId, { isDeleted: false },
          () => db.product_categories
        .where('workspaceId')
        .equals(workspaceId)
        .and((row) => !row.isDeleted)
        .toArray())
      : [],
    [workspaceId],
  )
  return assignments ?? []
}

export async function assertProductCategoryIdsAvailable(
  workspaceId: string,
  requestedCategoryIds: readonly string[],
) {
  const categoryIds = [...new Set(requestedCategoryIds.filter(Boolean))]
  if (categoryIds.length === 0) return
  const categories = await productRowsById(db.categories, categoryIds, workspaceId)
  const activeIds = new Set(categories
    .filter((category) => category?.workspaceId === workspaceId && !category.isDeleted)
    .map((category) => category!.id))
  if (categoryIds.some((categoryId) => !activeIds.has(categoryId))) {
    throw new Error(i18n.t('products.form.categoryUnavailable'))
  }
}

/** Hydrate only the category links for the products on the current page. */
export async function fetchProductCategoryAssignments(
  workspaceId: string,
  productIds: readonly string[],
) {
  if (!workspaceId || productIds.length === 0 || isLocalWorkspaceMode(workspaceId) || !isOnline(workspaceId)) {
    return getProductCategoryAssignments(workspaceId, productIds)
  }

  const fetchStartedAt = new Date().toISOString()
  const client = getSupabaseClientForTable('product_categories')
  const { data, error } = await runSupabaseAction('product-categories.page', () =>
    client.from('product_categories')
      .select('*')
      .eq('workspace_id', workspaceId)
      .in('product_id', [...new Set(productIds)])
      .eq('is_deleted', false)
  )
  if (error) throw normalizeSupabaseActionError(error)

  const syncedAt = new Date().toISOString()
  const remoteRows = ((data ?? []) as Record<string, unknown>[]).map((row) => ({
    ...(toCamelCase(row) as unknown as ProductCategoryAssignment),
    workspaceId,
    syncStatus: 'synced' as const,
    lastSyncedAt: syncedAt,
    isDeleted: false,
  }))
  const requestedProductIds = [...new Set(productIds)]
  const existingRows = await db.product_categories
    .where('[workspaceId+productId]')
    .anyOf(requestedProductIds.map((productId) => [workspaceId, productId]))
    .toArray()
  const remoteIds = new Set(remoteRows.map((row) => row.id))
  const existingById = new Map(existingRows.map((row) => [row.id, row]))
  const rowsToCache = remoteRows.filter((row) => {
    const existing = existingById.get(row.id)
    if (!existing) return true
    if (existing.syncStatus !== 'synced') return false
    const existingUpdatedAt = Date.parse(existing.updatedAt || '')
    const startedAt = Date.parse(fetchStartedAt)
    const remoteUpdatedAt = Date.parse(row.updatedAt || '')
    return !(Number.isFinite(existingUpdatedAt) && existingUpdatedAt > startedAt)
      && !(Number.isFinite(existingUpdatedAt) && Number.isFinite(remoteUpdatedAt) && existingUpdatedAt > remoteUpdatedAt)
  })
  const startedAt = Date.parse(fetchStartedAt)
  const removedRows = existingRows
    .filter((existing) => !existing.isDeleted
      && !remoteIds.has(existing.id)
      && existing.syncStatus === 'synced'
      && (!Number.isFinite(Date.parse(existing.updatedAt || ''))
        || Date.parse(existing.updatedAt || '') <= startedAt))
    .map((existing) => ({
      ...existing,
      isDeleted: true,
      updatedAt: syncedAt,
      lastSyncedAt: syncedAt,
      syncStatus: 'synced' as const,
      version: existing.version + 1,
    }))
  const changedRows = [...rowsToCache, ...removedRows]
  if (changedRows.length) await db.product_categories.bulkPut(changedRows)
  return getProductCategoryAssignments(workspaceId, productIds)
}

/**
 * Replaces a product's category set. Online writes use a database RPC so the
 * relation update and its legacy scalar mirror commit together. Offline writes
 * update Dexie/SQLite and queue each idempotent assignment row for sync.
 */
export async function replaceProductCategoryAssignments(
  workspaceId: string,
  productId: string,
  requestedCategoryIds: readonly string[],
) {
  const product = await productRow(db.products, productId, workspaceId)
  if (!product || product.workspaceId !== workspaceId || product.isDeleted) {
    throw new Error(i18n.t('products.form.productUnavailable'))
  }

  const categoryIds = [...new Set(requestedCategoryIds.filter(Boolean))]
  const now = new Date().toISOString()
  const localOnly = isLocalWorkspaceMode(workspaceId)
  const cloudWorkspace = !localOnly
  const online = cloudWorkspace && isOnline(workspaceId)

  await assertProductCategoryIdsAvailable(workspaceId, categoryIds)

  if (online) {
    const { error } = await runSupabaseAction('product-categories.replace', () =>
      getSupabaseClientForTable('product_categories').rpc('set_product_category_assignments', {
        p_product_id: productId,
        p_category_ids: categoryIds,
      })
    )
    if (error) throw normalizeSupabaseActionError(error)
  }

  const currentRows = await productRows(db.product_categories, workspaceId, { productId },
      () => db.product_categories
    .where('[workspaceId+productId]')
    .equals([workspaceId, productId])
    .toArray())
  const currentByCategoryId = new Map(currentRows.map((row) => [row.categoryId, row]))
  const desiredIds = new Set(categoryIds)
  const updates: ProductCategoryAssignment[] = []
  for (const categoryId of categoryIds) {
    const current = currentByCategoryId.get(categoryId)
    if (current && !current.isDeleted && current.syncStatus === (online || localOnly ? 'synced' : 'pending')) continue
    updates.push({
      id: productCategoryAssignmentId(productId, categoryId),
      workspaceId,
      productId,
      categoryId,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
      version: (current?.version ?? 0) + 1,
      isDeleted: false,
      syncStatus: online || localOnly ? 'synced' : 'pending',
      lastSyncedAt: online || localOnly ? now : current?.lastSyncedAt ?? null,
    })
  }
  for (const current of currentRows) {
    if (desiredIds.has(current.categoryId) || current.isDeleted) continue
    updates.push({
      ...current,
      updatedAt: now,
      version: current.version + 1,
      isDeleted: true,
      syncStatus: online || localOnly ? 'synced' : 'pending',
      lastSyncedAt: online || localOnly ? now : current.lastSyncedAt,
    })
  }

  if (updates.length) {
    await db.transaction('rw', db.product_categories, async () => {
      await db.product_categories.bulkPut(updates)
    })
    if (cloudWorkspace && !online) {
      await Promise.all(updates.map((row) => addToOfflineMutations(
        'product_categories',
        row.id,
        currentByCategoryId.has(row.categoryId) ? 'update' : 'create',
        row as unknown as Record<string, unknown>,
        workspaceId,
      )))
    }
  }

  return categoryIds
}

