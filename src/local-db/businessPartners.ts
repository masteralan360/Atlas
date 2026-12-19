import { localProductWorkspace, productRow, productRowsById, useProductReadState, productRows, ProductSql, productSource, selectProductSql, productPayload } from '@/local-db/productSqlite'
import { localOrderWorkspace, scanLocalOrders } from './orderSqlite'
import { readSqlitePartnerSearch } from './autocompleteSqlite'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import i18n from '@/i18n/config'
import { convertCurrencyAmountWithAvailableSnapshot, convertCurrencyAmountWithSnapshot } from '@/lib/orderCurrency'
import { isOnline } from '@/lib/network'
import { getPartnerSyncWriteRpc, getSupabaseClientForTable, getWorkspaceScopedPartnerReadRpc } from '@/lib/supabaseSchema'
import { supabase } from '@/auth/supabase'
import { runSupabaseAction } from '@/lib/supabaseRequest'
import {
  canSelectProductForExcludedCategories,
  filterSelectableProducts,
  getAgentExcludedCategoryIds
} from '@/lib/agentProductSelection'
import { roundOrderValue } from '@/lib/orderPrecision'
import { generateId, toCamelCase } from '@/lib/utils'
import { getWorkspaceDataMode, isLocalWorkspaceMode } from '@/workspace/workspaceMode'
import { isCrudDebuggerEnabled, runCrudOperation, type CrudTraceHandle } from '@/dev/crud-debugger/trace'
import { queryKeys } from '@/query/queryKeys'
import { queryClient as appQueryClient } from '@/query/queryClient'
import { assignNewBusinessPartnerToCreatorGroups, readBusinessPartnerGroupVisibility, useBusinessPartnerGroupVisibility } from './businessPartnerGroups'
import { getVisibleBusinessPartnerIdsByGroup, type BusinessPartnerGroupPrivacyViewer } from '@/lib/businessPartnerGroupPrivacy'
import { useAuth } from '@/auth/AuthContext'
import { useWorkspace } from '@/workspace/WorkspaceContext'
import { getActiveBusinessUserId, getActiveBusinessUserRole, getActiveBusinessWorkspaceId, hasBusinessPartnerGroupPrivacyAccess } from '@/lib/network'
import { getSchemaMismatchError, getSyncIntegrityError } from '@/sync/syncErrors'

import { db } from './database'
import { PartnerLocalWrites, type PartnerReadTable } from './partnerLocalWrites'
import { serializePartnerSummaryRefresh } from './partnerSummaryRefresh'
import { invalidatePartnerSummaries, stripPartnerSummaryFields } from './partnerSummaryState'
import { toLiveCollection, useLiveCollection } from './liveCollection'
import { acquireTableHydrationFromSupabase, fetchTableFromSupabase } from './hooks'
import { addToOfflineMutations } from './offlineMutations'
import { toast } from '@/ui/components/use-toast'
import { getOrderBalanceAmount } from './orderInstallments'
import { isDirectTransactionPartnerAccountEffect } from './payments'
import { endActiveFleetAssignmentsForAgent, ensureDriverFleetAssignment } from './fleet'
import { filterProductsByStorageAccess, useStorageAccess } from './storagePermissions'
import { getProductStorageAssignments } from './productStorageAssignments'
import { useServiceAccessIds } from './serviceAccess'
import { isService } from '@/lib/catalogItem'
import type {
  Agent,
  AgentMode,
  AgentExcludedCategory,
  AgentFacetInput,
  CustomAgentType,
  BusinessPartner,
  BusinessPartnerRole,
  CurrencyCode,
  Customer,
  Inventory,
  Loan,
  InstallmentSale,
  PaymentTransaction,
  Product,
  PurchaseOrder,
  SalesOrder,
  Supplier,
  User
} from './models'
import { supportsSalesAgentWorkflows, isRealEstateBusinessPartnerRole } from './models'

type PartnerTableName = 'business_partners' | 'customers' | 'suppliers' | 'agents' | 'agent_types' | 'agent_excluded_categories'
type PartnerEntity = { id: string; workspaceId: string; version: number }

async function putPartnerRow<T extends PartnerEntity>(table: PartnerReadTable<T>, row: NoInfer<T>, writes?: PartnerLocalWrites) {
  if (writes) writes.put(table, row)
  else await db.table<T, string>(table.name).put(row)
}

function readPartnerRow<T extends PartnerEntity>(table: PartnerReadTable<T>, id: string, workspaceId: string, writes?: PartnerLocalWrites) {
  return writes ? writes.get(table, id) : productRow(table, id, workspaceId)
}
type PartnerFacetType = 'customer' | 'supplier'
type SyncEntity = { id: string; version: number } & Record<string, unknown>
type PartnerFilterOptions = {
  roles?: BusinessPartnerRole[]
  includeMerged?: boolean
  includeRealEstateRoles?: boolean
  includeAgentRoles?: boolean
}
type BusinessPartnerAutocompleteSearchConstraints = {
  allowedPartnerIds?: readonly string[]
  excludedPartnerIds?: readonly string[]
  eligibleAgentPartnerIds?: readonly string[]
}

export type BusinessPartnerDirectorySummary = {
  partnerCount: number
  totalSalesOrders: number
  totalPurchaseOrders: number
  suppliersWithPurchases: number
  customersWithOutstanding: number
  receivableTotals: Array<{ currency: CurrencyCode; amount: number }>
  payableTotals: Array<{ currency: CurrencyCode; amount: number }>
}

export type BusinessPartnerDirectoryPageOptions = PartnerFilterOptions & {
  page: number
  pageSize: number
  search?: string
  includeEcommerce?: boolean
  enabled?: boolean
}

export type BusinessPartnerDirectoryPage = {
  items: BusinessPartner[]
  totalCount: number
  summary: BusinessPartnerDirectorySummary
}
type BusinessPartnerRoleAccessOptions = {
  allowRealEstateRoles?: boolean
  allowAgentRole?: boolean
}
export type BusinessPartnerCreateInput = Omit<
  BusinessPartner,
  | 'id'
  | 'workspaceId'
  | 'createdAt'
  | 'updatedAt'
  | 'syncStatus'
  | 'lastSyncedAt'
  | 'version'
  | 'isDeleted'
  | 'customerFacetId'
  | 'supplierFacetId'
  | 'agentFacetId'
  | 'totalSalesOrders'
  | 'totalSalesValue'
  | 'receivableBalance'
  | 'totalPurchaseOrders'
  | 'totalPurchaseValue'
  | 'payableBalance'
  | 'totalLoanCount'
  | 'loanOutstandingBalance'
  | 'netExposure'
  | 'mergedIntoBusinessPartnerId'
  | 'receivableCreditLimit'
  | 'payableCreditLimit'
> & {
  agent?: AgentFacetInput
  receivableCreditLimit?: number | null
  payableCreditLimit?: number | null
}
export type BusinessPartnerUpdateInput = Partial<BusinessPartner> & {
  agent?: Partial<AgentFacetInput>
}

export type CustomAgentTypeInput = {
  name: string
  mode: AgentMode
}

type BaseEntityPayload = {
  id: string
  workspaceId: string
  createdAt: string
  updatedAt: string
  syncStatus: 'pending' | 'synced' | 'conflict'
  lastSyncedAt: string | null
  version: number
  isDeleted: boolean
}

function shouldUseCloudBusinessData(workspaceId?: string | null) {
  return !!workspaceId && !isLocalWorkspaceMode(workspaceId)
}

function invalidateBusinessPartnerDirectory(workspaceId?: string | null) {
  if (!workspaceId) return
  // Local SQLite commits notify the shared query cache after the transaction.
  if (localProductWorkspace(workspaceId)) return
  void appQueryClient.invalidateQueries({
    queryKey: queryKeys.businessPartners.all(workspaceId),
  })
}

async function runMutation<T>(label: string, promiseFactory: () => PromiseLike<T>): Promise<T> {
  return runSupabaseAction(label, promiseFactory)
}

function getSyncMetadata(workspaceId: string, timestamp: string) {
  if (!shouldUseCloudBusinessData(workspaceId)) {
    return {
      syncStatus: 'synced' as const,
      lastSyncedAt: timestamp
    }
  }

  return {
    syncStatus: 'pending' as const,
    lastSyncedAt: null
  }
}

function normalizeRequiredPartnerName(value: unknown) {
  const partnerName = typeof value === 'string' ? value.trim() : ''
  if (!partnerName) {
    throw new Error('Partner name is required')
  }
  return partnerName
}

/**
 * A partially migrated cache row must never make the directory unusable.
 * Do not revive the retired `name` or `contactName` fields here: migrations
 * own that one-time conversion. This is only a safe display fallback while a
 * stale local or remote cache catches up.
 */
function normalizeRuntimePartnerName(partner: BusinessPartner): BusinessPartner {
  const {
    email: _email,
    country: _country,
    staffVisibility: _staffVisibility,
    ownerUserId: _ownerUserId,
    staff_visibility: _staff_visibility,
    owner_user_id: _owner_user_id,
    ...activePartner
  } = partner as BusinessPartner & {
    email?: unknown
    country?: unknown
    staffVisibility?: unknown
    ownerUserId?: unknown
    staff_visibility?: unknown
    owner_user_id?: unknown
  }
  const partnerName = typeof partner.partnerName === 'string' ? partner.partnerName.trim() : ''
  return partnerName === partner.partnerName
    ? activePartner
    : { ...activePartner, partnerName: partnerName || 'Unnamed partner' }
}

function matchesPartnerRoleFilter(partner: BusinessPartner, roles?: BusinessPartnerRole[]) {
  return (
    !roles?.length ||
    roles.some(
      (role) => partner.role === role || (partner.role === 'both' && (role === 'customer' || role === 'supplier'))
    )
  )
}

function roundAmount(amount: number, _currency: CurrencyCode) {
  return roundOrderValue(amount)
}

async function removeOfflineMutationsForEntityIds(tableName: PartnerTableName, entityIds: string[]) {
  if (entityIds.length === 0) {
    return
  }

  const rows = await db.offline_mutations
    .where('entityId')
    .anyOf(entityIds)
    .and((item) => item.entityType === tableName)
    .toArray()

  if (rows.length > 0) {
    await db.offline_mutations.bulkDelete(rows.map((row) => row.id))
  }
}

function sanitizeSyncPayload(tableName: PartnerTableName, entity: Record<string, unknown>) {
  const payload = { ...entity }
  delete payload.syncStatus
  delete payload.lastSyncedAt

  // These fields are retained in local storage solely for historical
  // recovery. The active business-partner contract is `partnerName`.
  if (tableName === 'business_partners' || tableName === 'customers' || tableName === 'suppliers') {
    delete payload.name
    delete payload.contactName
    delete payload.email
    delete payload.country
  }

  if (tableName === 'business_partners') {
    delete payload.staffVisibility
    delete payload.ownerUserId
    delete payload.staff_visibility
    delete payload.owner_user_id
  }

  // Agent images are owned by the linked user profile, not by crm.agents.
  // Strip this legacy field so an older local cache cannot reintroduce it.
  if (tableName === 'agents') {
    delete payload.imageUrl
  }

  return stripPartnerSummaryFields(tableName, Object.fromEntries(
    Object.entries(payload).map(([key, value]) => [
      key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
      value
    ])
  ))
}

async function markEntitiesSynced(tableName: PartnerTableName, ids: string[]) {
  const uniqueIds = [...new Set(ids)]
  if (uniqueIds.length === 0) return

  const syncedAt = new Date().toISOString()
  const table = (
    db as unknown as Record<
      string,
      {
        bulkUpdate: (updates: Array<{ key: string; changes: Record<string, unknown> }>) => Promise<number>
      }
    >
  )[tableName]
  await table.bulkUpdate(uniqueIds.map((id) => ({
    key: id,
    changes: { syncStatus: 'synced', lastSyncedAt: syncedAt }
  })))
}

async function queueOfflineUpserts(tableName: PartnerTableName, entities: SyncEntity[], workspaceId: string) {
  await Promise.all(
    entities.map((entity) =>
      addToOfflineMutations(tableName, entity.id, entity.version > 1 ? 'update' : 'create', entity, workspaceId)
    )
  )
}

async function markRejectedPartnerUpsertsFailed(
  tableName: PartnerTableName,
  entities: SyncEntity[],
  error: unknown
) {
  const syncError = getSchemaMismatchError(tableName, error) ?? getSyncIntegrityError(tableName, error)
  if (!syncError) return

  const queuedMutations = await Promise.all(entities.map((entity) => db.offline_mutations
    .where('[entityType+entityId+status]')
    .equals([tableName, entity.id, 'pending'])
    .first()))
  await db.offline_mutations.bulkUpdate(queuedMutations
    .filter((mutation): mutation is NonNullable<typeof mutation> => Boolean(mutation))
    .map((mutation) => ({
      key: mutation.id,
      changes: { status: 'failed' as const, error: syncError }
    })))

  const table = (db as unknown as Record<string, { update: (id: string, changes: Record<string, unknown>) => Promise<number> }>)[tableName]
  await Promise.all(entities.map((entity) => table.update(entity.id, { syncStatus: 'conflict' })))
}

async function requestPartnerUpsert(tableName: PartnerTableName, entities: SyncEntity[], workspaceId: string) {
  const client = getSupabaseClientForTable(tableName)
  const payload = entities.map((entity) => sanitizeSyncPayload(tableName, entity))
  const partnerSyncWriteRpc = getPartnerSyncWriteRpc(tableName)

  if (partnerSyncWriteRpc) {
    for (const entity of payload) {
      const { error } = await runMutation(`${tableName}.sync`, () =>
        client.rpc(partnerSyncWriteRpc, {
          p_operation: 'upsert',
          p_entity_id: entity.id,
          p_workspace_id: workspaceId,
          p_payload: entity
        })
      )
      if (error) throw error
    }
    return
  }

  const { error } = await runMutation(`${tableName}.sync`, () => client.from(tableName).upsert(payload))
  if (error) throw error
}

async function syncUpsertEntities(
  tableName: PartnerTableName,
  entities: SyncEntity[],
  workspaceId: string,
  trace?: CrudTraceHandle
): Promise<boolean> {
  if (!entities.length || !shouldUseCloudBusinessData(workspaceId)) {
    return true
  }

  if (!isOnline(workspaceId)) {
    await queueOfflineUpserts(tableName, entities, workspaceId)
    trace?.addPendingStage('crudDebugger.stages.remoteSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
    return false
  }

  try {
    if (trace) {
      await trace.measure('crudDebugger.stages.businessPartnerRemote', 'network', () => requestPartnerUpsert(tableName, entities, workspaceId), 'crudDebugger.details.businessPartnerSupabaseRoundTrip')
      await trace.measure('crudDebugger.stages.businessPartnerResponse', 'response', () => markEntitiesSynced(
        tableName,
        entities.map((entity) => entity.id)
      ), 'crudDebugger.details.businessPartnerSyncAcknowledgement')
    } else {
      await requestPartnerUpsert(tableName, entities, workspaceId)
      await markEntitiesSynced(
        tableName,
        entities.map((entity) => entity.id)
      )
    }
    return true
  } catch (error) {
    console.error(`[BusinessPartners] Failed to sync ${tableName}:`, error)
    await queueOfflineUpserts(tableName, entities, workspaceId)
    await markRejectedPartnerUpsertsFailed(tableName, entities, error)
    trace?.addPendingStage('crudDebugger.stages.remoteSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
    return false
  }
}

function notifyPriceBookAssignmentSyncFailure() {
  // Let the form's local-save toast appear first, then put the cloud-sync issue
  // on top so a queued assignment is not mistaken for a completed remote save.
  setTimeout(() => {
    toast({
      title: i18n.t('priceBooks.partnerSyncFailedTitle', {
        defaultValue: 'Price Book assignment not synced'
      }),
      description: i18n.t('priceBooks.partnerSyncFailedDescription', {
        defaultValue: 'The business partner is saved on this device, but the Price Book assignment could not be confirmed in the cloud. Review Sync Status before relying on it in other devices.'
      }),
      variant: 'destructive'
    })
  }, 0)
}

async function syncSoftDelete(
  tableName: PartnerTableName,
  entityId: string,
  workspaceId: string,
  payload: Record<string, unknown> = {},
  trace?: CrudTraceHandle
) {
  if (!shouldUseCloudBusinessData(workspaceId)) {
    return
  }

  if (!isOnline(workspaceId)) {
    await addToOfflineMutations(tableName, entityId, 'delete', { ...payload, id: entityId }, workspaceId)
    trace?.addPendingStage('crudDebugger.stages.remoteSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
    return
  }

  try {
    const client = getSupabaseClientForTable(tableName)
    const partnerSyncWriteRpc = getPartnerSyncWriteRpc(tableName)
    const executeDeleteRequest = () => runMutation(`${tableName}.delete`, () =>
      partnerSyncWriteRpc
        ? client.rpc(partnerSyncWriteRpc, {
            p_operation: 'soft_delete',
            p_entity_id: entityId,
            p_workspace_id: workspaceId,
            p_payload: { id: entityId }
          })
        : client.from(tableName).update({ is_deleted: true, updated_at: new Date().toISOString() }).eq('id', entityId)
    )
    const { error } = trace
      ? await trace.measure('crudDebugger.stages.businessPartnerRemote', 'network', executeDeleteRequest, 'crudDebugger.details.businessPartnerSupabaseRoundTrip')
      : await executeDeleteRequest()
    if (error) {
      throw error
    }

    if (trace) {
      await trace.measure('crudDebugger.stages.businessPartnerResponse', 'response', () => markEntitiesSynced(tableName, [entityId]), 'crudDebugger.details.businessPartnerSyncAcknowledgement')
    } else {
      await markEntitiesSynced(tableName, [entityId])
    }
  } catch (error) {
    console.error(`[BusinessPartners] Failed to delete ${tableName}:`, error)
    await addToOfflineMutations(tableName, entityId, 'delete', { ...payload, id: entityId }, workspaceId)
    trace?.addPendingStage('crudDebugger.stages.remoteSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
  }
}

async function retireSupplierFacet(partner: BusinessPartner, timestamp: string, trace?: CrudTraceHandle, writes?: PartnerLocalWrites) {
  const supplierId = partner.supplierFacetId
  if (!supplierId) return

  const supplier = await productRow(db.suppliers, supplierId, partner.workspaceId)
  if (supplier && !supplier.isDeleted) {
    const retiredSupplier = {
      ...supplier,
      isDeleted: true,
      updatedAt: timestamp,
      version: supplier.version + 1,
      ...getSyncMetadata(partner.workspaceId, timestamp)
    }
    if (writes) {
      await putPartnerRow(db.suppliers, retiredSupplier, writes)
    } else if (trace) {
      await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.suppliers.put(retiredSupplier), 'crudDebugger.details.dexiePersistence')
    } else {
      await db.suppliers.put(retiredSupplier)
    }
  }

  // A failed update from an older client must not replay after the supplier
  // facet is retired. Replacing it with a tombstone also repairs stale role
  // changes that have already reached the server.
  if (localProductWorkspace(partner.workspaceId)) return
  await removeOfflineMutationsForEntityIds('suppliers', [supplierId])
  await syncSoftDelete('suppliers', supplierId, partner.workspaceId, {
    businessPartnerId: partner.id
  }, trace)
}

async function syncHardDelete(tableName: PartnerTableName, entityId: string, workspaceId: string) {
  if (!shouldUseCloudBusinessData(workspaceId)) {
    return
  }

  if (!isOnline(workspaceId)) {
    await addToOfflineMutations(tableName, entityId, 'delete', { id: entityId, hardDelete: true }, workspaceId)
    return
  }

  try {
    const client = getSupabaseClientForTable(tableName)
    const { error } = await runMutation(`${tableName}.hardDelete`, () =>
      client.from(tableName).delete().eq('id', entityId)
    )
    if (error) {
      throw error
    }

    // A prior offline edit could otherwise replay after this successful
    // deletion and recreate the exclusion remotely.
    await removeOfflineMutationsForEntityIds(tableName, [entityId])
  } catch (error) {
    console.error(`[BusinessPartners] Failed to hard delete ${tableName}:`, error)
    await addToOfflineMutations(tableName, entityId, 'delete', { id: entityId, hardDelete: true }, workspaceId)
  }
}

function buildBaseEntity<T extends Record<string, unknown>>(workspaceId: string, data: T): T & BaseEntityPayload {
  const now = new Date().toISOString()

  return {
    ...data,
    id: generateId(),
    workspaceId,
    createdAt: now,
    updatedAt: now,
    version: 1,
    isDeleted: false,
    ...getSyncMetadata(workspaceId, now)
  }
}

function roleIncludesCustomer(role: BusinessPartnerRole) {
  return role === 'customer' || role === 'both'
}

function roleIncludesSupplier(role: BusinessPartnerRole) {
  return role === 'supplier' || role === 'both'
}

function roleIncludesAgent(role: BusinessPartnerRole) {
  return role === 'agent'
}

function nextRoleWithFacet(role: BusinessPartnerRole, facetType: PartnerFacetType): BusinessPartnerRole {
  if (facetType === 'customer') {
    return role === 'supplier' ? 'both' : role
  }

  return role === 'customer' ? 'both' : role
}

function partnerToCustomer(partner: BusinessPartner): Customer {
  return {
    id: partner.id,
    workspaceId: partner.workspaceId,
    businessPartnerId: partner.id,
    partnerName: partner.partnerName,
    phone: partner.phone,
    address: partner.address,
    city: partner.city,
    defaultCurrency: partner.defaultCurrency,
    notes: partner.notes,
    totalOrders: partner.totalSalesOrders,
    totalSpent: partner.totalSalesValue,
    outstandingBalance: partner.receivableBalance,
    creditLimit: partner.receivableCreditLimit ?? partner.creditLimit ?? 0,
    isEcommerce: partner.isEcommerce ?? false,
    createdAt: partner.createdAt,
    updatedAt: partner.updatedAt,
    syncStatus: partner.syncStatus,
    lastSyncedAt: partner.lastSyncedAt,
    version: partner.version,
    isDeleted: partner.isDeleted
  }
}

function partnerToSupplier(partner: BusinessPartner): Supplier {
  return {
    id: partner.id,
    workspaceId: partner.workspaceId,
    businessPartnerId: partner.id,
    partnerName: partner.partnerName,
    phone: partner.phone,
    address: partner.address,
    city: partner.city,
    defaultCurrency: partner.defaultCurrency,
    notes: partner.notes,
    totalPurchases: partner.totalPurchaseOrders,
    totalSpent: partner.totalPurchaseValue,
    creditLimit: partner.payableCreditLimit ?? partner.creditLimit ?? 0,
    isEcommerce: partner.isEcommerce ?? false,
    createdAt: partner.createdAt,
    updatedAt: partner.updatedAt,
    syncStatus: partner.syncStatus,
    lastSyncedAt: partner.lastSyncedAt,
    version: partner.version,
    isDeleted: partner.isDeleted
  }
}

async function getPartnerByAnyId(id: string, requestedWorkspaceId?: string) {
  const normalizePartner = (partner: BusinessPartner | undefined) => {
    if (!partner) return undefined
    return normalizeRuntimePartnerName(partner)
  }

  // The cache may provide a workspace hint before the active workspace is set.
  // Once Local is known, resolve every identity and facet from SQLite.
  const activeWorkspaceId = requestedWorkspaceId ?? getActiveBusinessWorkspaceId()
  const hint = activeWorkspaceId ? undefined
    : (await db.business_partners.get(id))?.workspaceId
      ?? (await db.customers.get(id))?.workspaceId
      ?? (await db.suppliers.get(id))?.workspaceId
      ?? (await db.agents.get(id))?.workspaceId
  const workspaceId = activeWorkspaceId ?? hint
  if (workspaceId && localProductWorkspace(workspaceId)) {
    const direct = await productRow(db.business_partners, id, workspaceId)
    if (direct && !direct.isDeleted) return normalizePartner(direct)
    const facets = await Promise.all([
      productRow(db.customers, id, workspaceId),
      productRow(db.suppliers, id, workspaceId),
      productRow(db.agents, id, workspaceId),
    ])
    for (const facet of facets) {
      if (!facet?.businessPartnerId || facet.isDeleted) continue
      const partner = await productRow(db.business_partners, facet.businessPartnerId, workspaceId)
      if (partner && !partner.isDeleted) return normalizePartner(partner)
    }
    return undefined
  }
  const direct = await db.business_partners.get(id)
  if (direct && !direct.isDeleted) {
    return normalizePartner(direct)
  }

  const customerFacet = await db.customers.get(id)
  if (customerFacet?.businessPartnerId) {
    const customerPartner = await db.business_partners.get(customerFacet.businessPartnerId)
    if (customerPartner && !customerPartner.isDeleted) {
      return normalizePartner(customerPartner)
    }
  }

  const supplierFacet = await db.suppliers.get(id)
  if (supplierFacet?.businessPartnerId) {
    const supplierPartner = await db.business_partners.get(supplierFacet.businessPartnerId)
    if (supplierPartner && !supplierPartner.isDeleted) {
      return normalizePartner(supplierPartner)
    }
  }

  const agentFacet = await db.agents.get(id)
  if (agentFacet?.businessPartnerId) {
    const agentPartner = await db.business_partners.get(agentFacet.businessPartnerId)
    if (agentPartner && !agentPartner.isDeleted) {
      return normalizePartner(agentPartner)
    }
  }

  return undefined
}

export async function getBusinessPartnerByAnyId(id: string, workspaceId?: string) {
  const partner = await getPartnerByAnyId(id, workspaceId)
  if (!partner || !hasBusinessPartnerGroupPrivacyAccess(partner.workspaceId)) return partner
  const viewer: BusinessPartnerGroupPrivacyViewer = {
    userId: getActiveBusinessUserId(),
    role: getActiveBusinessUserRole(partner.workspaceId),
    featureEnabled: true,
  }
  return await canViewPartnerForGroupPrivacy(partner, viewer) ? partner : undefined
}

async function syncCustomerFacet(customer: Customer, trace?: CrudTraceHandle, writes?: PartnerLocalWrites) {
  if (writes) {
    await putPartnerRow(db.customers, customer, writes)
  } else if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.customers.put(customer), 'crudDebugger.details.dexiePersistence')
  } else {
    await db.customers.put(customer)
  }
  await syncUpsertEntities('customers', [customer as unknown as SyncEntity], customer.workspaceId, trace)
}

async function syncSupplierFacet(supplier: Supplier, trace?: CrudTraceHandle, writes?: PartnerLocalWrites) {
  if (writes) {
    await putPartnerRow(db.suppliers, supplier, writes)
  } else if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.suppliers.put(supplier), 'crudDebugger.details.dexiePersistence')
  } else {
    await db.suppliers.put(supplier)
  }
  await syncUpsertEntities('suppliers', [supplier as unknown as SyncEntity], supplier.workspaceId, trace)
}

function isPartnerFacetInSync(facet: Customer | Supplier, partner: BusinessPartner, creditLimit: number) {
  return facet.syncStatus === 'synced'
    && Boolean(facet.lastSyncedAt)
    && facet.businessPartnerId === partner.id
    && facet.partnerName === partner.partnerName
    && facet.phone === partner.phone
    && facet.address === partner.address
    && facet.city === partner.city
    && facet.defaultCurrency === partner.defaultCurrency
    && facet.notes === partner.notes
    && facet.creditLimit === creditLimit
    && (facet.isEcommerce ?? false) === (partner.isEcommerce ?? facet.isEcommerce ?? false)
    && !facet.isDeleted
}

async function mirrorPartnerToFacets(partner: BusinessPartner, trace?: CrudTraceHandle, writes?: PartnerLocalWrites) {
  const updates: Promise<void>[] = []

  if (partner.customerFacetId) {
    const customer = await readPartnerRow(db.customers, partner.customerFacetId, partner.workspaceId, writes)
    if (customer && !customer.isDeleted) {
      const creditLimit = partner.receivableCreditLimit ?? partner.creditLimit ?? 0
      if (!isPartnerFacetInSync(customer, partner, creditLimit)) {
        const mirroredCustomer: Customer = {
          ...customer,
          businessPartnerId: partner.id,
          partnerName: partner.partnerName,
          phone: partner.phone,
          address: partner.address,
          city: partner.city,
          defaultCurrency: partner.defaultCurrency,
          notes: partner.notes,
          creditLimit,
          isEcommerce: partner.isEcommerce ?? customer.isEcommerce ?? false,
          updatedAt: partner.updatedAt,
          version: Math.max(customer.version + 1, partner.version),
          ...getSyncMetadata(partner.workspaceId, partner.updatedAt)
        }
        updates.push(syncCustomerFacet(mirroredCustomer, trace, writes))
      }
    }
  }

  if (roleIncludesSupplier(partner.role) && partner.supplierFacetId) {
    const supplier = await readPartnerRow(db.suppliers, partner.supplierFacetId, partner.workspaceId, writes)
    if (supplier && !supplier.isDeleted) {
      const creditLimit = partner.payableCreditLimit ?? partner.creditLimit ?? 0
      if (!isPartnerFacetInSync(supplier, partner, creditLimit)) {
        const mirroredSupplier: Supplier = {
          ...supplier,
          businessPartnerId: partner.id,
          partnerName: partner.partnerName,
          phone: partner.phone,
          address: partner.address,
          city: partner.city,
          defaultCurrency: partner.defaultCurrency,
          notes: partner.notes,
          creditLimit,
          isEcommerce: partner.isEcommerce ?? supplier.isEcommerce ?? false,
          updatedAt: partner.updatedAt,
          version: Math.max(supplier.version + 1, partner.version),
          ...getSyncMetadata(partner.workspaceId, partner.updatedAt)
        }
        updates.push(syncSupplierFacet(mirroredSupplier, trace, writes))
      }
    }
  }

  await Promise.all(updates)
}
async function getPartnerSalesOrders(partner: BusinessPartner) {
  if (localOrderWorkspace(partner.workspaceId)) {
    const found = new Map<string, SalesOrder>()
    for (const filter of [
      { field: 'businessPartnerId' as const, value: partner.id },
      ...(partner.customerFacetId ? [{ field: 'customerId' as const, value: partner.customerFacetId }] : [])
    ]) {
      for await (const row of scanLocalOrders('sales_orders', partner.workspaceId, undefined, undefined, filter)) {
        if (!row.isDeleted) found.set(row.id, row as SalesOrder)
      }
    }
    return [...found.values()]
  }
  const rows = await db.sales_orders
    .where('workspaceId')
    .equals(partner.workspaceId)
    .and((item) => {
      if (item.isDeleted) {
        return false
      }

      if (item.businessPartnerId && item.businessPartnerId === partner.id) {
        return true
      }

      return Boolean(partner.customerFacetId && item.customerId === partner.customerFacetId)
    })
    .toArray()

  return rows as SalesOrder[]
}

async function getPartnerPurchaseOrders(partner: BusinessPartner) {
  if (localOrderWorkspace(partner.workspaceId)) {
    const found = new Map<string, PurchaseOrder>()
    for (const filter of [
      { field: 'businessPartnerId' as const, value: partner.id },
      ...(partner.supplierFacetId ? [{ field: 'supplierId' as const, value: partner.supplierFacetId }] : [])
    ]) {
      for await (const row of scanLocalOrders('purchase_orders', partner.workspaceId, undefined, undefined, filter)) {
        if (!row.isDeleted) found.set(row.id, row as PurchaseOrder)
      }
    }
    return [...found.values()]
  }
  const rows = await db.purchase_orders
    .where('workspaceId')
    .equals(partner.workspaceId)
    .and((item) => {
      if (item.isDeleted) {
        return false
      }

      if (item.businessPartnerId && item.businessPartnerId === partner.id) {
        return true
      }

      return Boolean(partner.supplierFacetId && item.supplierId === partner.supplierFacetId)
    })
    .toArray()

  return rows as PurchaseOrder[]
}

async function getPartnerLoans(partner: BusinessPartner) {
  if (localProductWorkspace(partner.workspaceId)) {
    return (await productRows(db.loans, partner.workspaceId, { linkedPartyId: partner.id, isDeleted: false },
      () => Promise.resolve([]))).filter(row => row.linkedPartyType === 'business_partner')
  }
  const rows = await db.loans
    .where('workspaceId')
    .equals(partner.workspaceId)
    .and((item) => {
      if (item.isDeleted) {
        return false
      }

      return item.linkedPartyType === 'business_partner' && item.linkedPartyId === partner.id
    })
    .toArray()

  return rows as Loan[]
}

async function syncAgentFacet(agent: Agent, trace?: CrudTraceHandle, writes?: PartnerLocalWrites) {
  if (writes) {
    await putPartnerRow(db.agents, agent, writes)
  } else if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.agents.put(agent), 'crudDebugger.details.dexiePersistence')
  } else {
    await db.agents.put(agent)
  }
  await syncUpsertEntities('agents', [agent as unknown as SyncEntity], agent.workspaceId, trace)
}

const EMPTY_AGENT_EXCLUSIONS: import('./models').AgentExcludedCategory[] = []

function useAgentExcludedCategoriesState(workspaceId: string | undefined, agentId?: string | null) {
  const online = useNetworkStatus()
  const exclusions =
    useProductReadState(workspaceId, 'agent-exclusions',
      () =>
        workspaceId
          ? productRows(db.agent_excluded_categories, workspaceId, { agentId: agentId || undefined, isDeleted: false },
              () => db.agent_excluded_categories
                .where('workspaceId')
                .equals(workspaceId)
                .and((row) => !row.isDeleted && (!agentId || row.agentId === agentId))
                .toArray())
          : [],
      [agentId, workspaceId]
    )

  useEffect(() => {
    if (!online || !workspaceId || !shouldUseCloudBusinessData(workspaceId)) {
      return
    }

    void fetchTableFromSupabase('agent_excluded_categories', db.agent_excluded_categories, workspaceId).catch(
      (error) => {
        console.error('[Agents] Failed to hydrate excluded categories:', error)
      }
    )
  }, [online, workspaceId])

  return exclusions
}

export function useAgentExcludedCategories(workspaceId: string | undefined, agentId?: string | null) {
  return useAgentExcludedCategoriesState(workspaceId, agentId).data ?? EMPTY_AGENT_EXCLUSIONS
}

export function useProductSelectionAccess(
  workspaceId: string | undefined,
  userId: string | null | undefined,
  options: { storageId?: string | null; candidateProductIds?: string[] } = {}
) {
  const online = useNetworkStatus()
  const storageAccess = useStorageAccess(workspaceId, userId)
  const serviceAccess = useServiceAccessIds(workspaceId)
  const needsStorageRows = storageAccess.isReady !== false && !storageAccess.isAdmin
  const candidateProductIdsKey = options.candidateProductIds === undefined
    ? null
    : [...new Set(options.candidateProductIds.filter(Boolean))].sort().join('|')
  const candidateProductIds = useMemo(
    () => candidateProductIdsKey ? candidateProductIdsKey.split('|') : [],
    [candidateProductIdsKey]
  )
  const agentsState = useProductReadState(workspaceId, 'selection-agents',
    () => workspaceId
      ? productRows(db.agents, workspaceId, { isDeleted: false },
          () => db.agents.where('workspaceId').equals(workspaceId).and(agent => !agent.isDeleted).toArray())
      : [],
    [workspaceId]
  )
  const exclusionsState = useAgentExcludedCategoriesState(workspaceId)
  const agents = agentsState.data
  const exclusions = exclusionsState.data ?? EMPTY_AGENT_EXCLUSIONS
  const local = Boolean(workspaceId && localProductWorkspace(workspaceId))
  const categoryAccessReady = !local || (agentsState.isReady && exclusionsState.isReady)
  const categoryAccessError = local ? agentsState.error ?? exclusionsState.error : null
  const storageId = options.storageId?.trim()
  const inventoryState = useProductReadState<Inventory[]>(workspaceId, 'selection-inventory',
    () => {
      if (!workspaceId || options.storageId === null) return []
      if (!needsStorageRows) return []
      if (candidateProductIdsKey !== null) {
        if (candidateProductIds.length === 0) return []
        return productRows(db.inventory, workspaceId, { productId: candidateProductIds, isDeleted: false },
            () => db.inventory
          .where('[workspaceId+productId]')
          .anyOf(candidateProductIds.map((productId) => [workspaceId, productId]))
          .and((row) => !row.isDeleted)
          .toArray())
      }
      const query = storageId
        ? db.inventory.where('[workspaceId+storageId]').equals([workspaceId, storageId])
        : db.inventory.where('workspaceId').equals(workspaceId)
      return productRows(db.inventory, workspaceId, { storageId: storageId || undefined, isDeleted: false },
        () => query.and((row) => !row.isDeleted).toArray())
    },
    [candidateProductIdsKey, candidateProductIds, needsStorageRows, options.storageId, storageId, workspaceId]
  )
  const assignmentState = useProductReadState(workspaceId, 'selection-assignments',
    () => {
      if (!workspaceId || options.storageId === null || !needsStorageRows) return []
      return getProductStorageAssignments(
        workspaceId,
        candidateProductIdsKey === null ? undefined : candidateProductIds,
      )
    },
    [candidateProductIdsKey, candidateProductIds, needsStorageRows, options.storageId, workspaceId]
  )
  const inventoryRows = inventoryState.data
  const assignmentRows = assignmentState.data
  const selectionReady = !local || (categoryAccessReady && storageAccess.isReady !== false && serviceAccess.isReady
    && (!needsStorageRows || (inventoryState.isReady && assignmentState.isReady)))
  const selectionError = local && (categoryAccessError || storageAccess.unavailable || inventoryState.error || assignmentState.error
    || serviceAccess.status === 'unavailable')
  const serviceAccessKey = useMemo(
    () => serviceAccess.ids === null ? null : [...serviceAccess.ids].sort(),
    [serviceAccess.ids]
  )

  useEffect(() => {
    if (!online || !workspaceId || !shouldUseCloudBusinessData(workspaceId)) {
      return
    }

    void fetchTableFromSupabase('agents', db.agents, workspaceId).catch((error) => {
      console.error('[Agents] Failed to hydrate product selection access:', error)
    })
    void fetchTableFromSupabase(
      'product_storage_assignments',
      db.product_storage_assignments,
      workspaceId,
    ).catch((error) => {
      console.error('[Products] Failed to hydrate storage assignments:', error)
    })
    void fetchTableFromSupabase(
      'product_categories',
      db.product_categories,
      workspaceId,
    ).catch((error) => {
      console.error('[Products] Failed to hydrate product categories:', error)
    })
  }, [online, workspaceId])

  const excludedCategoryIds = useMemo(
    () => getAgentExcludedCategoryIds(agents ?? [], exclusions, userId),
    [agents, exclusions, userId]
  )
  const canSelectProduct = useCallback(
    (product: Product) => selectionReady && (
      (serviceAccess.ids === null || !isService(product) || serviceAccess.ids.has(product.id))
      &&
      canSelectProductForExcludedCategories(product, excludedCategoryIds)
      && filterProductsByStorageAccess([product], inventoryRows ?? [], storageAccess, assignmentRows ?? []).length > 0
    ),
    [assignmentRows, excludedCategoryIds, inventoryRows, serviceAccess.ids, storageAccess, selectionReady]
  )
  const filterProducts = useCallback(
    <T extends Product>(products: readonly T[]) =>
      !selectionReady ? [] : filterProductsByStorageAccess(
        filterSelectableProducts(
          serviceAccess.ids === null
            ? products
            : products.filter((product) => !isService(product) || serviceAccess.ids?.has(product.id) === true),
          excludedCategoryIds
        ),
        inventoryRows ?? [],
        storageAccess,
        assignmentRows ?? []
      ),
    [assignmentRows, excludedCategoryIds, inventoryRows, serviceAccess.ids, storageAccess, selectionReady]
  )
  const canSelectServiceId = useCallback(
    (serviceId: string) => serviceAccess.ids === null || (serviceAccess.isReady && serviceAccess.ids.has(serviceId)),
    [serviceAccess.ids, serviceAccess.isReady]
  )

  const inventoryLoading = needsStorageRows
    && candidateProductIdsKey !== null
    && candidateProductIds.length > 0
    && inventoryRows === undefined
  return useMemo(() => ({
    categoryAccessReady,
    categoryAccessError,
    selectionReady,
    selectionError,
    serviceAccessKey,
    excludedCategoryIds,
    storageAccess,
    canSelectProduct,
    canSelectServiceId,
    serviceAccessReady: serviceAccess.isReady,
    filterProducts,
    inventoryLoading,
  }), [canSelectProduct, canSelectServiceId, categoryAccessReady, categoryAccessError, excludedCategoryIds,
    filterProducts, inventoryLoading, selectionReady, selectionError, serviceAccess.isReady, serviceAccessKey, storageAccess])
}

export async function replaceAgentExcludedCategories(
  workspaceId: string,
  agentId: string,
  categoryIds: readonly string[]
) {
  const agent = await productRow(db.agents, agentId, workspaceId)
  if (!agent || agent.isDeleted || agent.workspaceId !== workspaceId) {
    throw new Error('Agent not found in this workspace')
  }

  const requestedCategoryIds = [...new Set(categoryIds.filter(Boolean))]
  const categories = await productRows(db.categories, workspaceId, { id: requestedCategoryIds, isDeleted: false },
    () => db.categories.where('workspaceId').equals(workspaceId).toArray())
  const validCategoryIds = new Set(categories.filter((category) => !category.isDeleted).map((category) => category.id))
  const invalidCategoryId = requestedCategoryIds.find((categoryId) => !validCategoryIds.has(categoryId))
  if (invalidCategoryId) {
    throw new Error('Excluded categories must belong to the agent workspace')
  }

  const current = await productRows(db.agent_excluded_categories, workspaceId, { agentId },
    () => db.agent_excluded_categories.where('agentId').equals(agentId).toArray())
  const currentByCategoryId = new Map(current.map((row) => [row.categoryId, row]))
  const requestedIds = new Set(requestedCategoryIds)
  const now = new Date().toISOString()
  const updates: AgentExcludedCategory[] = []

  for (const categoryId of requestedCategoryIds) {
    const existing = currentByCategoryId.get(categoryId)
    if (existing && !existing.isDeleted) {
      continue
    }

    updates.push(
      existing
        ? {
            ...existing,
            isDeleted: false,
            updatedAt: now,
            version: existing.version + 1,
            ...getSyncMetadata(workspaceId, now)
          }
        : (buildBaseEntity(workspaceId, {
            agentId,
            categoryId
          }) as AgentExcludedCategory)
    )
  }

  // Deleting an exclusion must remove it instead of leaving a tombstone.
  // Include old tombstones here so the next save also cleans up rows created
  // by earlier app versions.
  const removed = current.filter((existing) => !requestedIds.has(existing.categoryId))

  if (updates.length === 0 && removed.length === 0) {
    return
  }

  await db.transaction('rw', db.agent_excluded_categories, async () => {
    if (removed.length > 0) {
      if (localProductWorkspace(workspaceId)) await db.agent_excluded_categories.bulkPut(removed)
      await db.agent_excluded_categories.bulkDelete(removed.map((existing) => existing.id))
    }
    if (updates.length > 0) {
      await db.agent_excluded_categories.bulkPut(updates)
    }
  })

  await Promise.all([
    ...(updates.length > 0
      ? [syncUpsertEntities('agent_excluded_categories', updates as unknown as SyncEntity[], workspaceId)]
      : []),
    ...removed.map((existing) => syncHardDelete('agent_excluded_categories', existing.id, workspaceId))
  ])
}

async function normalizeAgentFacetInput(
  workspaceId: string,
  input: Partial<AgentFacetInput> | undefined,
  existing?: Agent
): Promise<AgentFacetInput> {
  const customAgentTypeId = String(input?.customAgentTypeId === undefined
    ? (existing?.customAgentTypeId ?? '')
    : (input.customAgentTypeId ?? '')).trim() || null
  const customAgentType = customAgentTypeId ? await productRow(db.agent_types, customAgentTypeId, workspaceId) : undefined
  if (customAgentTypeId && (
    !customAgentType
    || customAgentType.isDeleted
    || customAgentType.workspaceId !== workspaceId
  )) {
    throw new Error(i18n.t('agents.agentTypes.unavailable', { defaultValue: 'The selected custom agent type is unavailable in this workspace.' }))
  }
  const agentType = customAgentType?.mode ?? input?.agentType ?? existing?.agentType
  const status = input?.status ?? existing?.status ?? 'active'
  const zone = String(input?.zone ?? existing?.zone ?? '').trim()
  const carModel = String(input?.carModel ?? existing?.carModel ?? '').trim() || null
  const plateNumber = String(input?.plateNumber ?? existing?.plateNumber ?? '').trim() || null
  const linkedUserId =
    String(input?.linkedUserId === undefined ? (existing?.linkedUserId ?? '') : (input.linkedUserId ?? '')).trim() ||
    null
  const salesAccountRequested =
    input?.salesAccountEnabled === undefined
      ? (existing?.salesAccountEnabled ?? false)
      : Boolean(input.salesAccountEnabled)

  if (agentType !== 'driver' && agentType !== 'field_agent' && agentType !== 'courier' && agentType !== 'seller') {
    throw new Error('Agent type is required')
  }
  // Sales accounts automatically credit the agent's commission. Commission
  // plans and Supabase integrity rules apply to field agents, so changing an
  // agent to another operational type turns the optional account off.
  const salesAccountEnabled = supportsSalesAgentWorkflows(agentType) && salesAccountRequested
  if (!zone) {
    throw new Error('Agent operational territory is required')
  }
  if (agentType === 'driver' && (!carModel || !plateNumber)) {
    throw new Error('Car model and plate number are required for drivers')
  }
  if (status !== 'active' && status !== 'inactive' && status !== 'blocked') {
    throw new Error('Agent status is invalid')
  }

  return {
    zone,
    agentType,
    customAgentTypeId,
    carModel: agentType === 'driver' ? carModel : null,
    plateNumber: agentType === 'driver' ? plateNumber : null,
    linkedUserId,
    salesAccountEnabled,
    status
  }
}

async function assertAgentLinkedUserAvailable(
  workspaceId: string,
  linkedUserId: string | null | undefined,
  currentAgentId?: string
) {
  if (!linkedUserId) {
    return
  }

  const linkedAgent = localProductWorkspace(workspaceId)
    ? (await productRows(db.agents, workspaceId, { linkedUserId, isDeleted: false }, () => Promise.resolve([])))
      .find(item => item.id !== currentAgentId)
    : await db.agents
    .where('linkedUserId')
    .equals(linkedUserId)
    .and((item) => item.workspaceId === workspaceId && !item.isDeleted && item.id !== currentAgentId)
    .first()

  if (linkedAgent) {
    throw new Error('Workspace user is already linked to another agent')
  }
}

function validateLocalAgentLink(writes: PartnerLocalWrites | undefined, userId?: string | null, agentId?: string) {
  if (!writes || !userId) return
  writes.validate(async connection => {
    const rows = await connection.select<Array<{ entity_id: string }>>(
      `SELECT entity_id FROM local_entities WHERE entity_type='agents' AND workspace_id=?
       AND coalesce(json_extract(payload,'$.isDeleted'),0)=0
       AND json_extract(payload,'$.linkedUserId')=? AND (? IS NULL OR entity_id<>?) LIMIT 1`,
      [writes.workspaceId, userId, agentId ?? null, agentId ?? null]
    )
    if (rows.length) throw new Error('Workspace user is already linked to another agent')
  })
}

async function createOrUpdateAgentFacet(partner: BusinessPartner, input?: Partial<AgentFacetInput>, trace?: CrudTraceHandle, writes?: PartnerLocalWrites) {
  const existing = partner.agentFacetId
    ? await productRow(db.agents, partner.agentFacetId, partner.workspaceId)
    : localProductWorkspace(partner.workspaceId)
      ? (await productRows(db.agents, partner.workspaceId, { businessPartnerId: partner.id }, () => Promise.resolve([])))[0]
      : await db.agents.where('businessPartnerId').equals(partner.id).first()
  const agentData = await normalizeAgentFacetInput(partner.workspaceId, input, existing)
  await assertAgentLinkedUserAvailable(partner.workspaceId, agentData.linkedUserId, existing?.id)

  if (existing) {
    const agentFieldsUnchanged = existing.syncStatus === 'synced'
      && Boolean(existing.lastSyncedAt)
      && !existing.isDeleted
      && existing.businessPartnerId === partner.id
      && existing.zone === agentData.zone
      && existing.agentType === agentData.agentType
      && (existing.customAgentTypeId ?? null) === (agentData.customAgentTypeId ?? null)
      && existing.carModel === agentData.carModel
      && existing.plateNumber === agentData.plateNumber
      && existing.linkedUserId === agentData.linkedUserId
      && existing.salesAccountEnabled === agentData.salesAccountEnabled
      && existing.status === agentData.status

    if (agentFieldsUnchanged) {
      await ensureDriverFleetAssignment(existing, writes)
      return existing
    }

    const now = new Date().toISOString()
    const updated: Agent = {
      ...existing,
      ...agentData,
      businessPartnerId: partner.id,
      isDeleted: false,
      updatedAt: now,
      version: existing.version + 1,
      ...getSyncMetadata(partner.workspaceId, now)
    }
    await syncAgentFacet(updated, trace, writes)
    await ensureDriverFleetAssignment(updated, writes)
    return updated
  }

  const agent = buildBaseEntity(partner.workspaceId, {
    businessPartnerId: partner.id,
    ...agentData
  }) as Agent
  await syncAgentFacet(agent, trace, writes)
  await ensureDriverFleetAssignment(agent, writes)
  return agent
}

async function setAgentFacetInactive(partner: BusinessPartner, trace?: CrudTraceHandle, writes?: PartnerLocalWrites) {
  if (!partner.agentFacetId) {
    return
  }

  const agent = await readPartnerRow(db.agents, partner.agentFacetId, partner.workspaceId, writes)
  if (!agent || agent.isDeleted || agent.status === 'inactive') {
    return
  }

  const now = new Date().toISOString()
  await syncAgentFacet({
    ...agent,
    status: 'inactive',
    updatedAt: now,
    version: agent.version + 1,
    ...getSyncMetadata(agent.workspaceId, now)
  }, trace, writes)
  await endActiveFleetAssignmentsForAgent(agent.id, agent.workspaceId, writes)
}

function assertBusinessPartnerRoleAllowed(
  role: BusinessPartnerRole,
  options?: BusinessPartnerRoleAccessOptions
) {
  if (isRemovedBusinessPartnerRole(role)) {
    throw new Error('Witness is not a supported business partner role')
  }

  if (isRealEstateBusinessPartnerRole(role) && !options?.allowRealEstateRoles) {
    throw new Error('Real Estate partner roles require workspace Real Estate access')
  }

  if (roleIncludesAgent(role) && !options?.allowAgentRole) {
    throw new Error('Agent roles require workspace Agents module access')
  }

}

function isRemovedBusinessPartnerRole(role: unknown) {
  return role === 'witness'
}

function convertLoanAmountForPartner(
  loan: Pick<Loan, 'balanceAmount' | 'settlementCurrency' | 'exchangeRateSnapshot'>,
  currency: CurrencyCode
) {
  const converted = convertCurrencyAmountWithAvailableSnapshot(
    loan.balanceAmount,
    loan.settlementCurrency,
    currency,
    loan.exchangeRateSnapshot
  )

  return converted ?? 0
}

function convertInstallmentSaleAmountForPartner(amount: number, sourceCurrency: CurrencyCode, currency: CurrencyCode) {
  return convertCurrencyAmountWithSnapshot(amount, sourceCurrency, currency, undefined)
}

async function getPartnerInstallmentSales(workspaceId: string, partnerId: string) {
  return db.installment_sales
    .where('workspaceId')
    .equals(workspaceId)
    .and((sale) => !sale.isDeleted && sale.customerBusinessPartnerId === partnerId)
    .toArray()
}

/**
 * Cash-only direct transactions never alter a partner balance. Explicit
 * partner-account movements are included here so the profile and statement
 * use the same treatment.
 */
async function getPartnerDirectAccountEffects(workspaceId: string, partner: BusinessPartner) {
  const transactions = await db.payment_transactions
    .where('workspaceId')
    .equals(workspaceId)
    .and(
      (transaction) =>
        !transaction.isDeleted &&
        transaction.sourceType === 'direct_transaction' &&
        transaction.metadata?.businessPartnerId === partner.id &&
        isDirectTransactionPartnerAccountEffect(transaction.metadata?.partnerAccountEffect)
    )
    .toArray()

  return calculatePartnerDirectAccountEffects(transactions, partner)
}

function calculatePartnerDirectAccountEffects(transactions: PaymentTransaction[], partner: BusinessPartner) {
  let receivable = 0
  let payable = 0

  for (const transaction of transactions) {
    const effect = transaction.metadata?.partnerAccountEffect
    if (!isDirectTransactionPartnerAccountEffect(effect)) continue

    // Reversal rows retain their effect and have a negative amount, so this
    // exact same calculation reverses the partner balance as well.
    const amount = convertCurrencyAmountWithSnapshot(
      Number(transaction.amount || 0),
      transaction.currency,
      partner.defaultCurrency,
      undefined
    )
    switch (effect) {
      case 'increase_receivable':
        receivable += amount
        break
      case 'decrease_receivable':
        receivable -= amount
        break
      case 'increase_payable':
        payable += amount
        break
      case 'decrease_payable':
        payable -= amount
        break
    }
  }

  return { receivable, payable }
}

// Merged partners retain immutable payment and installment references. Resolve
// their IDs for read models without rewriting the financial history.
async function readLocalPartnerAliases(workspaceId: string, ids: string[]) {
  const sql = new ProductSql()
  const source = productSource('business_partners', workspaceId, sql)
  const roots = sql.bind(JSON.stringify(ids))
  const rows = await selectProductSql<{ root: string; id: string }>(workspaceId,
    `WITH RECURSIVE aliases(root,id) AS (
       SELECT value,value FROM json_each(${roots})
       UNION
       SELECT a.root,p.entity_id FROM ${source} p JOIN aliases a
         ON json_extract(p.payload,'$.mergedIntoBusinessPartnerId')=a.id
       WHERE coalesce(json_extract(p.payload,'$.isDeleted'),0)=0
     ) SELECT root,id FROM aliases`, sql.values)
  const aliases = new Map<string, Set<string>>()
  for (const row of rows) {
    if (!aliases.has(row.root)) aliases.set(row.root, new Set())
    aliases.get(row.root)!.add(row.id)
  }
  return aliases
}

/** Read the Local read model in batches without modifying partner records. */
export async function readLocalPartnerSummaries(workspaceId: string, partners: BusinessPartner[]) {
  if (!partners.length) return []
  const aliases = await readLocalPartnerAliases(workspaceId, partners.map(partner => partner.id))
  const partnerIds = [...new Set([...aliases.values()].flatMap(ids => [...ids]))]
  const customerIds = partners.flatMap(partner => partner.customerFacetId ? [partner.customerFacetId] : [])
  const supplierIds = partners.flatMap(partner => partner.supplierFacetId ? [partner.supplierFacetId] : [])
  const read = async <T,>(table: string, fields: Array<[string, string[]]>) => {
    const sql = new ProductSql()
    const source = productSource(table, workspaceId, sql)
    const matches = fields.filter(([, ids]) => ids.length).map(([field, ids]) => {
      if (!/^[A-Za-z]+(?:\.[A-Za-z]+)?$/.test(field)) throw new Error('Invalid summary field')
      return `json_extract(payload,'$.${field}') IN ${sql.list(ids)}`
    })
    if (!matches.length) return [] as T[]
    const result: T[] = []
    let cursor = ''
    for (;;) {
      // Keep the source bindings stable while paging by the unique entity ID.
      const rows = await selectProductSql<{ entity_id: string; payload: string }>(workspaceId,
        `SELECT entity_id,payload FROM ${source} WHERE coalesce(json_extract(payload,'$.isDeleted'),0)=0
         AND (${matches.join(' OR ')}) AND entity_id > ?${sql.values.length + 1} ORDER BY entity_id LIMIT 256`,
        [...sql.values, cursor])
      if (!rows.length) break
      result.push(...rows.map(row => productPayload<T>(row.payload, workspaceId, row.entity_id)))
      if (rows.length < 256) break
      cursor = rows[rows.length - 1].entity_id
    }
    return result
  }
  const [sales, purchases, loans, installments, transactions] = await Promise.all([
    read<SalesOrder>('sales_orders', [['businessPartnerId', partnerIds], ['customerId', customerIds]]),
    read<PurchaseOrder>('purchase_orders', [['businessPartnerId', partnerIds], ['supplierId', supplierIds]]),
    read<Loan>('loans', [['linkedPartyId', partnerIds]]),
    read<InstallmentSale>('installment_sales', [['customerBusinessPartnerId', partnerIds]]),
    read<PaymentTransaction>('payment_transactions', [['metadata.businessPartnerId', partnerIds]]),
  ])
  return partners.map(partner => {
    const ids = aliases.get(partner.id) ?? new Set([partner.id])
    const partnerSales = sales.filter(row => Boolean(row.businessPartnerId && ids.has(row.businessPartnerId)) || Boolean(partner.customerFacetId && row.customerId === partner.customerFacetId))
    const partnerPurchases = purchases.filter(row => Boolean(row.businessPartnerId && ids.has(row.businessPartnerId)) || Boolean(partner.supplierFacetId && row.supplierId === partner.supplierFacetId))
    const partnerLoans = loans.filter(row => row.linkedPartyType === 'business_partner' && Boolean(row.linkedPartyId && ids.has(row.linkedPartyId)))
    const partnerInstallments = installments.filter(row => row.customerBusinessPartnerId && ids.has(row.customerBusinessPartnerId))
      .map(row => ({ ...row, customerBusinessPartnerId: partner.id }))
    const effects = calculatePartnerDirectAccountEffects(transactions.filter(row => row.sourceType === 'direct_transaction' && typeof row.metadata?.businessPartnerId === 'string' && ids.has(row.metadata.businessPartnerId)), partner)
    return { ...partner, summarySource: undefined, summaryDefaultCurrency: undefined,
      receivableCurrencyTotals: undefined, payableCurrencyTotals: undefined,
      ...deriveBusinessPartnerSummary(partner, partnerSales, partnerPurchases, partnerLoans, partnerInstallments, effects) }
  })
}

export function recalculateBusinessPartnerSummary(workspaceId: string, partnerId: string, options?: { ensureSync?: boolean }) {
  if (localProductWorkspace(workspaceId)) return productRow(db.business_partners, partnerId, workspaceId)
  if (shouldUseCloudBusinessData(workspaceId)) {
    invalidatePartnerSummaries(workspaceId)
    return db.business_partners.get(partnerId)
  }
  return serializePartnerSummaryRefresh('business_partners', workspaceId, partnerId, () =>
    calculateBusinessPartnerSummary(workspaceId, partnerId, options)
  )
}

async function calculateBusinessPartnerSummary(workspaceId: string, partnerId: string, options?: { ensureSync?: boolean }) {
  const partner = await db.business_partners.get(partnerId)
  if (options?.ensureSync && (!partner || partner.workspaceId !== workspaceId)) {
    throw new Error('Business partner summary source is not available in this workspace yet')
  }
  if (!partner || partner.isDeleted || partner.workspaceId !== workspaceId) {
    return partner
  }

  const [salesOrders, purchaseOrders, loans, installmentSales, directAccountEffects] =
    await Promise.all([
      getPartnerSalesOrders(partner),
      getPartnerPurchaseOrders(partner),
      getPartnerLoans(partner),
      getPartnerInstallmentSales(workspaceId, partner.id),
      getPartnerDirectAccountEffects(workspaceId, partner)
    ])

  const { totalSalesOrders, totalSalesValue, receivableBalance, totalPurchaseOrders, totalPurchaseValue,
    payableBalance, totalLoanCount, loanOutstandingBalance, netExposure } =
    deriveBusinessPartnerSummary(partner, salesOrders, purchaseOrders, loans, installmentSales, directAccountEffects)

  if (
    partner.totalSalesOrders === totalSalesOrders && partner.totalSalesValue === totalSalesValue &&
    partner.receivableBalance === receivableBalance && partner.totalPurchaseOrders === totalPurchaseOrders &&
    partner.totalPurchaseValue === totalPurchaseValue && partner.payableBalance === payableBalance &&
    partner.totalLoanCount === totalLoanCount && partner.loanOutstandingBalance === loanOutstandingBalance &&
    partner.netExposure === netExposure && partner.summarySource !== 'server'
  ) {
    if (options?.ensureSync) await syncUpsertEntities('business_partners', [partner as unknown as SyncEntity], workspaceId)
    return partner
  }

  const now = new Date().toISOString()
  const updated: BusinessPartner = {
    ...partner, summarySource: undefined, summaryDefaultCurrency: undefined,
    receivableCurrencyTotals: undefined, payableCurrencyTotals: undefined,
    totalSalesOrders, totalSalesValue, receivableBalance, totalPurchaseOrders, totalPurchaseValue,
    payableBalance, totalLoanCount, loanOutstandingBalance, netExposure,
    updatedAt: now, version: partner.version + 1, ...getSyncMetadata(workspaceId, now),
  }
  await db.business_partners.put(updated)
  await syncUpsertEntities('business_partners', [updated as unknown as SyncEntity], workspaceId)
  return updated
}

function deriveBusinessPartnerSummary(
  partner: BusinessPartner, salesOrders: SalesOrder[], purchaseOrders: PurchaseOrder[], loans: Loan[],
  installmentSales: Awaited<ReturnType<typeof getPartnerInstallmentSales>>,
  directAccountEffects: { receivable: number; payable: number },
) {

  const activeSalesOrders = salesOrders.filter((order) => order.status !== 'cancelled')
  const activePurchaseOrders = purchaseOrders.filter((order) => order.status !== 'cancelled')
  const activeLentLoans = loans.filter(
    (loan) => loan.balanceAmount > 0 && loan.status !== 'completed' && (loan.direction ?? 'lent') !== 'borrowed'
  )
  const activeBorrowedLoans = loans.filter(
    (loan) => loan.balanceAmount > 0 && loan.status !== 'completed' && loan.direction === 'borrowed'
  )
  const activeCustomerInstallmentSales = installmentSales.filter(
    (sale) =>
      sale.customerBusinessPartnerId === partner.id && sale.customerBalanceAmount > 0 && sale.status !== 'cancelled'
  )

  const totalSalesOrders = activeSalesOrders.length
  const totalSalesValue = roundAmount(
    activeSalesOrders
      .filter((order) => order.status === 'completed')
      .reduce(
        (sum, order) =>
          sum +
          convertCurrencyAmountWithSnapshot(order.total, order.currency, partner.defaultCurrency, order.exchangeRates),
        0
      ),
    partner.defaultCurrency
  )
  const baseReceivableBalance = roundAmount(
    activeSalesOrders
      .filter(
        (order) =>
          (order.status === 'pending' || order.status === 'completed') &&
          getOrderBalanceAmount(order) > 0 &&
          !order.linkedLoanId
      )
      .reduce(
        (sum, order) =>
          sum +
          convertCurrencyAmountWithSnapshot(
            getOrderBalanceAmount(order),
            order.currency,
            partner.defaultCurrency,
            order.exchangeRates
          ),
        0
      ) +
      activeLentLoans.reduce((sum, loan) => sum + convertLoanAmountForPartner(loan, partner.defaultCurrency), 0) +
      activeCustomerInstallmentSales.reduce(
        (sum, sale) =>
          sum +
          convertInstallmentSaleAmountForPartner(sale.customerBalanceAmount, sale.currency, partner.defaultCurrency),
        0
      ),
    partner.defaultCurrency
  )

  const purchaseOrderValue = activePurchaseOrders
    .filter((order) => order.status === 'received' || order.status === 'completed')
    .reduce(
      (sum, order) =>
        sum +
        convertCurrencyAmountWithSnapshot(order.total, order.currency, partner.defaultCurrency, order.exchangeRates),
      0
    )
  const totalPurchaseOrders = activePurchaseOrders.length
  const totalPurchaseValue = roundAmount(purchaseOrderValue, partner.defaultCurrency)
  const basePayableBalance = roundAmount(
    activePurchaseOrders
      .filter(
        (order) =>
          (order.status === 'ordered' || order.status === 'received' || order.status === 'completed') &&
          getOrderBalanceAmount(order) > 0 &&
          !order.linkedLoanId
      )
      .reduce(
        (sum, order) =>
          sum +
          convertCurrencyAmountWithSnapshot(
            getOrderBalanceAmount(order),
            order.currency,
            partner.defaultCurrency,
            order.exchangeRates
          ),
        0
      ) +
      activeBorrowedLoans.reduce((sum, loan) => sum + convertLoanAmountForPartner(loan, partner.defaultCurrency), 0),
    partner.defaultCurrency
  )

  const receivableBalance = roundAmount(
    Math.max(0, baseReceivableBalance + directAccountEffects.receivable),
    partner.defaultCurrency
  )
  const payableBalance = roundAmount(
    Math.max(0, basePayableBalance + directAccountEffects.payable),
    partner.defaultCurrency
  )

  const totalLoanCount = loans.length
  const loanOutstandingBalance = roundAmount(
    activeLentLoans.reduce((sum, loan) => sum + convertLoanAmountForPartner(loan, partner.defaultCurrency), 0),
    partner.defaultCurrency
  )
  const netExposure = roundAmount(receivableBalance - payableBalance, partner.defaultCurrency)
  return { totalSalesOrders, totalSalesValue, receivableBalance, totalPurchaseOrders, totalPurchaseValue,
    payableBalance, totalLoanCount, loanOutstandingBalance, netExposure }
}

export async function recalculateAllBusinessPartnerSummaries(workspaceId: string) {
  if (localProductWorkspace(workspaceId)) return
  if (shouldUseCloudBusinessData(workspaceId)) {
    invalidatePartnerSummaries(workspaceId)
    return
  }
  const partners = await db.business_partners
    .where('workspaceId')
    .equals(workspaceId)
    .and((item) => !item.isDeleted && !item.mergedIntoBusinessPartnerId)
    .toArray()
  await Promise.all(partners.map((partner) => recalculateBusinessPartnerSummary(workspaceId, partner.id)))
}

async function countSupplierHistory(partner: BusinessPartner) {
  const purchaseOrders = await getPartnerPurchaseOrders(partner)
  return purchaseOrders.length
}

async function countCustomerHistory(partner: BusinessPartner) {
  const [salesOrders, loans] = await Promise.all([getPartnerSalesOrders(partner), getPartnerLoans(partner)])

  return salesOrders.length + loans.length
}

async function assertRoleRemovalAllowed(partner: BusinessPartner, nextRole: BusinessPartnerRole) {
  if (roleIncludesCustomer(partner.role) && !roleIncludesCustomer(nextRole)) {
    const customerHistory = await countCustomerHistory(partner)
    if (customerHistory > 0) {
      throw new Error('Cannot remove customer role while sales orders or loans exist')
    }
  }

  if (roleIncludesSupplier(partner.role) && !roleIncludesSupplier(nextRole)) {
    const supplierHistory = await countSupplierHistory(partner)
    if (supplierHistory > 0) {
      throw new Error('Cannot remove supplier role while purchase transactions exist')
    }
  }
}

async function assertLocalHistoryAtCommit(
  connection: import('./localModeSqlite').SqliteConnection,
  partner: BusinessPartner,
  scope: 'all' | 'customer' | 'supplier',
) {
  const checks: Array<[string, string, unknown[]]> = []
  if (scope !== 'supplier') {
    checks.push(['sales_orders', "(json_extract(payload,'$.businessPartnerId') IN (SELECT id FROM ids) OR json_extract(payload,'$.customerId')=?)",
      [partner.customerFacetId ?? null]])
    checks.push(['loans', "json_extract(payload,'$.linkedPartyId') IN (SELECT id FROM ids) AND json_extract(payload,'$.linkedPartyType')='business_partner'", []])
  }
  if (scope !== 'customer') {
    checks.push(['purchase_orders', "(json_extract(payload,'$.businessPartnerId') IN (SELECT id FROM ids) OR json_extract(payload,'$.supplierId')=?)",
      [partner.supplierFacetId ?? null]])
  }
  if (scope === 'all') {
    checks.push(['installment_sales', "json_extract(payload,'$.customerBusinessPartnerId') IN (SELECT id FROM ids)", []])
    checks.push(['payment_transactions', "json_extract(payload,'$.metadata.businessPartnerId') IN (SELECT id FROM ids)", []])
  }
  for (const [table, condition, values] of checks) {
    const rows = await connection.select<Array<{ found: number }>>(
      `WITH RECURSIVE ids(id) AS (
         SELECT ? UNION SELECT p.entity_id FROM local_entities p JOIN ids
           ON json_extract(p.payload,'$.mergedIntoBusinessPartnerId')=ids.id
         WHERE p.entity_type='business_partners' AND p.workspace_id=? AND coalesce(json_extract(p.payload,'$.isDeleted'),0)=0
       ) SELECT 1 AS found FROM local_entities WHERE entity_type=? AND workspace_id=?
       AND coalesce(json_extract(payload,'$.isDeleted'),0)=0 AND (${condition}) LIMIT 1`,
      [partner.id, partner.workspaceId, table, partner.workspaceId, ...values]
    )
    if (rows.length) throw new Error(scope === 'all' ? 'Business partner with transaction history cannot be deleted'
      : `Cannot remove ${scope} role while transactions exist`)
  }
}

async function createFacetFromPartner(partner: BusinessPartner, facetType: PartnerFacetType, trace?: CrudTraceHandle, writes?: PartnerLocalWrites) {
  const base = buildBaseEntity(partner.workspaceId, {
    businessPartnerId: partner.id,
    partnerName: partner.partnerName,
    phone: partner.phone,
    address: partner.address,
    city: partner.city,
    defaultCurrency: partner.defaultCurrency,
    notes: partner.notes,
    creditLimit:
      facetType === 'customer'
        ? (partner.receivableCreditLimit ?? partner.creditLimit ?? 0)
        : (partner.payableCreditLimit ?? partner.creditLimit ?? 0),
    isEcommerce: partner.isEcommerce ?? false
  })

  if (facetType === 'customer') {
    const customer: Customer = {
      ...base,
      totalOrders: 0,
      totalSpent: 0,
      outstandingBalance: 0
    }
    await syncCustomerFacet(customer, trace, writes)
    return customer
  }

  const supplier: Supplier = {
    ...base,
    totalPurchases: 0,
    totalSpent: 0
  }
  await syncSupplierFacet(supplier, trace, writes)
  return supplier
}
async function ensurePartnerFacetInternal(partnerId: string, facetType: PartnerFacetType, writes?: PartnerLocalWrites) {
  const partner = await getPartnerByAnyId(partnerId)
  if (!partner || partner.isDeleted || partner.mergedIntoBusinessPartnerId) {
    throw new Error('Business partner not found')
  }

  if (facetType === 'customer' && partner.customerFacetId) {
    const existing = await productRow(db.customers, partner.customerFacetId, partner.workspaceId)
    if (existing && !existing.isDeleted) {
      return existing
    }
  }

  if (facetType === 'supplier' && partner.supplierFacetId) {
    const existing = await productRow(db.suppliers, partner.supplierFacetId, partner.workspaceId)
    if (existing && !existing.isDeleted) {
      return existing
    }
  }

  const facet = await createFacetFromPartner(partner, facetType, undefined, writes)
  const now = new Date().toISOString()
  const updatedPartner: BusinessPartner = {
    ...partner,
    role: nextRoleWithFacet(partner.role, facetType),
    customerFacetId: facetType === 'customer' ? facet.id : partner.customerFacetId,
    supplierFacetId: facetType === 'supplier' ? facet.id : partner.supplierFacetId,
    updatedAt: now,
    version: partner.version + 1,
    ...getSyncMetadata(partner.workspaceId, now)
  }

  await putPartnerRow(db.business_partners, updatedPartner, writes)
  await syncUpsertEntities('business_partners', [updatedPartner as unknown as SyncEntity], partner.workspaceId)
  invalidateBusinessPartnerDirectory(partner.workspaceId)
  return facet
}

// The existing Dexie adapter collects writes and commits them in one SQLite
// transaction. Include the dependent role and fleet tables in the same scope.
async function runLocalPartnerTransaction<T>(workspaceId: string, operation: (writes?: PartnerLocalWrites) => Promise<T>, trace?: CrudTraceHandle) {
  if (!localProductWorkspace(workspaceId)) return operation()
  const writes = new PartnerLocalWrites(workspaceId)
  const result = await operation(writes)
  if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => writes.commit(), 'crudDebugger.details.dexiePersistence')
  } else await writes.commit()
  return result
}

async function runPartnerMutation<T>(id: string, operation: (writes?: PartnerLocalWrites) => Promise<T>) {
  const partner = await getPartnerByAnyId(id)
  return partner ? runLocalPartnerTransaction(partner.workspaceId, writes => {
    if (writes) validateLocalPartnerVisibility(writes, partner.id)
    return operation(writes)
  }) : operation()
}

function validateLocalPartnerVisibility(writes: PartnerLocalWrites, partnerId: string) {
  if (!hasBusinessPartnerGroupPrivacyAccess(writes.workspaceId)) return
  const userId = getActiveBusinessUserId()
  const role = getActiveBusinessUserRole(writes.workspaceId)
  writes.validate(async connection => {
    if (userId !== getActiveBusinessUserId() || role !== getActiveBusinessUserRole(writes.workspaceId)) {
      throw new Error('Business partner access changed')
    }
    const read = async <T,>(table: string): Promise<T[]> => {
      const rows = await connection.select<Array<{ payload: string }>>(
        'SELECT payload FROM local_entities WHERE entity_type=? AND workspace_id=?', [table, writes.workspaceId])
      return rows.map(row => JSON.parse(row.payload) as T)
    }
    const [groups, users, partners] = await Promise.all([
      read<import('./models').BusinessPartnerGroup>('business_partner_groups'),
      read<import('./models').BusinessPartnerGroupUser>('business_partner_group_users'),
      read<import('./models').BusinessPartnerGroupPartner>('business_partner_group_partners'),
    ])
    const ids = getVisibleBusinessPartnerIdsByGroup(groups, users, partners, { userId, role, featureEnabled: true })
    if (ids && !ids.has(partnerId)) throw new Error('Business partner not found')
  })
}

export function ensurePartnerFacet(partnerId: string, facetType: PartnerFacetType) {
  return runPartnerMutation(partnerId, writes => ensurePartnerFacetInternal(partnerId, facetType, writes))
}

async function readBusinessPartners(
  workspaceId: string | undefined,
  filters?: PartnerFilterOptions,
  viewer?: BusinessPartnerGroupPrivacyViewer,
) {
  if (!workspaceId) return []
  const rows = await db.business_partners
      .where('workspaceId')
      .equals(workspaceId)
      .and((item) => {
        if (item.isDeleted) {
          return false
        }

        if (!filters?.includeMerged && item.mergedIntoBusinessPartnerId) {
          return false
        }

        if (isRemovedBusinessPartnerRole(item.role)) {
          return false
        }

        if (!filters?.includeRealEstateRoles && isRealEstateBusinessPartnerRole(item.role)) {
          return false
        }

        if (!filters?.includeAgentRoles && roleIncludesAgent(item.role)) {
          return false
        }

        return true
      })
      .toArray()
  let visibleRows = rows
  if (viewer?.featureEnabled && viewer.role !== 'admin') {
    const [groups, groupUsers, groupPartners] = await Promise.all([
      db.business_partner_groups.where('workspaceId').equals(workspaceId).toArray(),
      db.business_partner_group_users.where('workspaceId').equals(workspaceId).toArray(),
      db.business_partner_group_partners.where('workspaceId').equals(workspaceId).toArray(),
    ])
    const visiblePartnerIds = getVisibleBusinessPartnerIdsByGroup(groups, groupUsers, groupPartners, viewer) ?? new Set<string>()
    visibleRows = rows.filter((partner) => visiblePartnerIds.has(partner.id))
  }

  return visibleRows
    .map(normalizeRuntimePartnerName)
    .filter((partner) => matchesPartnerRoleFilter(partner, filters?.roles))
    .sort((a, b) => a.partnerName.localeCompare(b.partnerName))
}

const EMPTY_BUSINESS_PARTNER_DIRECTORY_SUMMARY: BusinessPartnerDirectorySummary = {
  partnerCount: 0,
  totalSalesOrders: 0,
  totalPurchaseOrders: 0,
  suppliersWithPurchases: 0,
  customersWithOutstanding: 0,
  receivableTotals: [],
  payableTotals: [],
}

function normalizeDirectorySummary(value: unknown): BusinessPartnerDirectorySummary {
  const summary = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const normalizeTotals = (totals: unknown) => Array.isArray(totals)
    ? totals.flatMap((item) => {
        if (!item || typeof item !== 'object') return []
        const row = item as Record<string, unknown>
        if (typeof row.currency !== 'string') return []
        return [{ currency: row.currency as CurrencyCode, amount: Number(row.amount ?? 0) }]
      })
    : []
  return {
    partnerCount: Number(summary.partnerCount ?? 0),
    totalSalesOrders: Number(summary.totalSalesOrders ?? 0),
    totalPurchaseOrders: Number(summary.totalPurchaseOrders ?? 0),
    suppliersWithPurchases: Number(summary.suppliersWithPurchases ?? 0),
    customersWithOutstanding: Number(summary.customersWithOutstanding ?? 0),
    receivableTotals: normalizeTotals(summary.receivableTotals),
    payableTotals: normalizeTotals(summary.payableTotals),
  }
}

function directoryPartnerMatches(
  partner: BusinessPartner,
  options: BusinessPartnerDirectoryPageOptions,
) {
  if (partner.isDeleted || (!options.includeMerged && partner.mergedIntoBusinessPartnerId)) return false
  if (isRemovedBusinessPartnerRole(partner.role)) return false
  if (!options.includeRealEstateRoles && isRealEstateBusinessPartnerRole(partner.role)) return false
  if (!options.includeAgentRoles && roleIncludesAgent(partner.role)) return false
  if (!matchesPartnerRoleFilter(partner, options.roles)) return false
  if (options.includeEcommerce === false && partner.isEcommerce) return false
  return true
}

export async function readLocalBusinessPartnerDirectoryPage(
  workspaceId: string | undefined,
  options: BusinessPartnerDirectoryPageOptions,
  viewer: BusinessPartnerGroupPrivacyViewer,
  collectAll = false,
  includeSummaries = true,
  summaryOnly = false,
): Promise<BusinessPartnerDirectoryPage> {
  if (!workspaceId) return { items: [], totalCount: 0, summary: { ...EMPTY_BUSINESS_PARTNER_DIRECTORY_SUMMARY } }

  if (localProductWorkspace(workspaceId) && !collectAll && !summaryOnly) {
    const page = await readSqlitePartnerSearch(workspaceId, {
      search: options.search ?? '', viewer, options, page: options.page, pageSize: options.pageSize,
    })
    const partners = page.items.map(item => normalizeRuntimePartnerName(item.partner))
    const items = includeSummaries ? await readLocalPartnerSummaries(workspaceId, partners) : partners
    // The dashboard totals cover the role/visibility scope before text search.
    // Cache this aggregate independently of page and search navigation.
    const { page: _page, pageSize: _size, search: _search, ...scope } = options
    const summary = includeSummaries
      ? await appQueryClient.fetchQuery({
          queryKey: [...queryKeys.businessPartners.all(workspaceId), 'sqlite-directory-totals', scope, viewer],
          queryFn: async () => (await readLocalBusinessPartnerDirectoryPage(workspaceId,
            { ...scope, page: 1, pageSize: 100 }, viewer, true, true, true)).summary,
          networkMode: 'always',
        })
      : { ...EMPTY_BUSINESS_PARTNER_DIRECTORY_SUMMARY }
    return { items, totalCount: page.totalCount, summary }
  }

  const page = Math.max(1, Math.floor(options.page) || 1)
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize) || 20))
  const offset = (page - 1) * pageSize
  const search = options.search?.trim().toLocaleLowerCase() ?? ''
  const summary: BusinessPartnerDirectorySummary = {
    ...EMPTY_BUSINESS_PARTNER_DIRECTORY_SUMMARY,
    receivableTotals: [],
    payableTotals: [],
  }
  const receivableByCurrency = new Map<CurrencyCode, number>()
  const payableByCurrency = new Map<CurrencyCode, number>()
  const items: BusinessPartner[] = []
  let totalCount = 0

  let visiblePartnerIds: Set<string> | null = null
  if (viewer.featureEnabled && viewer.role !== 'admin') {
    if (localProductWorkspace(workspaceId)) {
      visiblePartnerIds = await readBusinessPartnerGroupVisibility(workspaceId, viewer)
    } else {
      const [groups, groupUsers, groupPartners] = await Promise.all([
        db.business_partner_groups.where('workspaceId').equals(workspaceId).toArray(),
        db.business_partner_group_users.where('workspaceId').equals(workspaceId).toArray(),
        db.business_partner_group_partners.where('workspaceId').equals(workspaceId).toArray(),
      ])
      visiblePartnerIds = getVisibleBusinessPartnerIdsByGroup(groups, groupUsers, groupPartners, viewer)
    }
  }

  // The compound index keeps the read workspace-scoped and in stable name/id
  // order. Filtering and counting happen as records pass through the cursor;
  // only the requested page is retained for the UI.
  const partners = db.business_partners
    .where('[workspaceId+partnerName+id]')
    .between([workspaceId, '', ''], [workspaceId, '\uffff', '\uffff'])

  const processCandidate = async (candidate: BusinessPartner) => {
    if (!directoryPartnerMatches(candidate, options)) return
    if (visiblePartnerIds && !visiblePartnerIds.has(candidate.id)) return

    const partner = normalizeRuntimePartnerName(candidate)
    const currency = partner.defaultCurrency
    summary.partnerCount += 1
    summary.totalSalesOrders += Number(partner.totalSalesOrders || 0)
    summary.totalPurchaseOrders += Number(partner.totalPurchaseOrders || 0)
    if (Number(partner.totalPurchaseValue || 0) > 0) summary.suppliersWithPurchases += 1
    if (Number(partner.receivableBalance || 0) > 0) summary.customersWithOutstanding += 1
    receivableByCurrency.set(currency, (receivableByCurrency.get(currency) ?? 0) + Number(partner.receivableBalance || 0))
    payableByCurrency.set(currency, (payableByCurrency.get(currency) ?? 0) + Number(partner.payableBalance || 0))

    if (summaryOnly) return

    let matchesSearch = true
    if (search) {
      const partnerFields = [partner.partnerName, partner.phone, partner.city]
      matchesSearch = partnerFields.some((value) => typeof value === 'string' && value.toLocaleLowerCase().includes(search))
      if (!matchesSearch && partner.role === 'agent' && partner.agentFacetId) {
        const agent = await productRow(db.agents, partner.agentFacetId, workspaceId)
        matchesSearch = Boolean(agent && !agent.isDeleted && [agent.zone, agent.agentType, agent.status]
          .some((value) => typeof value === 'string' && value.toLocaleLowerCase().includes(search)))
      }
    }
    if (!matchesSearch) return

    totalCount += 1
    if (collectAll || (totalCount > offset && items.length < pageSize)) items.push(partner)
  }

  if (localProductWorkspace(workspaceId)) {
    const sql = new ProductSql()
    const source = productSource('business_partners', workspaceId, sql)
    let lastName = ''
    let lastId = ''
    for (;;) {
      const rows = await selectProductSql<{ entity_id: string; payload: string; name: string }>(workspaceId,
        `SELECT entity_id,payload,coalesce(json_extract(payload,'$.partnerName'),'') name FROM ${source}
         WHERE (coalesce(json_extract(payload,'$.partnerName'),'') > ?${sql.values.length + 1}
           OR (coalesce(json_extract(payload,'$.partnerName'),'') = ?${sql.values.length + 1} AND entity_id > ?${sql.values.length + 2}))
         ORDER BY name,entity_id LIMIT 100`, [...sql.values, lastName, lastId])
      if (!rows.length) break
      const candidates = rows.map(row => productPayload<BusinessPartner>(row.payload, workspaceId, row.entity_id))
        .filter(candidate => directoryPartnerMatches(candidate, options) && (!visiblePartnerIds || visiblePartnerIds.has(candidate.id)))
      const rowsWithSummaries = includeSummaries ? await readLocalPartnerSummaries(workspaceId, candidates) : candidates
      for (const partner of rowsWithSummaries) await processCandidate(partner)
      if (rows.length < 100) break
      lastName = rows[rows.length - 1].name
      lastId = rows[rows.length - 1].entity_id
    }
  } else {
    await partners.each(processCandidate)
  }

  summary.receivableTotals = [...receivableByCurrency.entries()]
    .map(([totalCurrency, amount]) => ({ currency: totalCurrency, amount }))
    .sort((left, right) => left.currency.localeCompare(right.currency))
  summary.payableTotals = [...payableByCurrency.entries()]
    .map(([totalCurrency, amount]) => ({ currency: totalCurrency, amount }))
    .sort((left, right) => left.currency.localeCompare(right.currency))

  return { items, totalCount, summary }
}

async function readLocalBusinessPartnerAutocompleteSuggestions(
  workspaceId: string,
  search: string,
  options: BusinessPartnerDirectoryPageOptions,
  viewer: BusinessPartnerGroupPrivacyViewer,
  limit: number,
  pendingOnly = false,
  allowedPartnerIds?: Set<string> | null,
  candidatePartnerIds?: Set<string> | null,
  excludedPartnerIds?: Set<string>,
  eligibleAgentPartnerIds?: Set<string> | null,
) {
  const normalizedSearch = search.trim().toLocaleLowerCase()
  const visiblePartnerIds = allowedPartnerIds !== undefined
    ? allowedPartnerIds
    : viewer.featureEnabled && viewer.role !== 'admin'
    ? getVisibleBusinessPartnerIdsByGroup(
      await db.business_partner_groups.where('workspaceId').equals(workspaceId).toArray(),
      await db.business_partner_group_users.where('workspaceId').equals(workspaceId).toArray(),
      await db.business_partner_group_partners.where('workspaceId').equals(workspaceId).toArray(),
      viewer,
    )
    : null
  const directMatchesQuery = pendingOnly
    ? db.business_partners
      .where('syncStatus')
      .anyOf(['pending', 'conflict'])
      .filter((candidate) => candidate.workspaceId === workspaceId)
    : db.business_partners
      .where('[workspaceId+partnerName+id]')
      .between([workspaceId, '', ''], [workspaceId, '\uffff', '\uffff'])
  const directMatches = await directMatchesQuery
    .filter((candidate) => {
      if (!directoryPartnerMatches(candidate, options)) return false
      if (pendingOnly && candidate.syncStatus !== 'pending' && candidate.syncStatus !== 'conflict') return false
      if (visiblePartnerIds && !visiblePartnerIds.has(candidate.id)) return false
      if (candidatePartnerIds && !candidatePartnerIds.has(candidate.id)) return false
      if (excludedPartnerIds?.has(candidate.id)) return false
      if (candidate.role === 'agent' && eligibleAgentPartnerIds && !eligibleAgentPartnerIds.has(candidate.id)) return false
      return [candidate.partnerName, candidate.phone, candidate.city]
        .some((value) => typeof value === 'string' && value.toLocaleLowerCase().includes(normalizedSearch))
    })
    .limit(limit)
    .toArray()
  const agentMatchesQuery = pendingOnly
    ? db.agents
      .where('syncStatus')
      .anyOf(['pending', 'conflict'])
      .filter((agent) => agent.workspaceId === workspaceId)
    : db.agents.where('workspaceId').equals(workspaceId)
  const agentMatches = options.includeAgentRoles
    ? await agentMatchesQuery
      .filter((agent) => !agent.isDeleted
        && (!pendingOnly || agent.syncStatus === 'pending' || agent.syncStatus === 'conflict')
        && (!candidatePartnerIds || candidatePartnerIds.has(agent.businessPartnerId) || candidatePartnerIds.has(agent.id))
        && (!excludedPartnerIds?.has(agent.businessPartnerId) && !excludedPartnerIds?.has(agent.id))
        && [agent.zone, agent.agentType, agent.status]
          .some((value) => typeof value === 'string' && value.toLocaleLowerCase().includes(normalizedSearch)))
      .limit(limit)
      .toArray()
    : []
  const agentPartnerIds = agentMatches.flatMap((agent) => [agent.businessPartnerId, agent.id]).filter(Boolean)
  const agentPartners = agentPartnerIds.length
    ? await db.business_partners.where('id').anyOf([...new Set(agentPartnerIds)]).toArray()
    : []
  const scopedAgentPartners = agentPartners.filter((partner) => partner.workspaceId === workspaceId)
  const candidates = new Map([...directMatches, ...scopedAgentPartners].map((partner) => [partner.id, partner]))
  const pendingAgentPartnerIds = new Set(agentMatches.flatMap((agent) => [agent.businessPartnerId, agent.id]).filter(Boolean))

  return [...candidates.values()]
    .filter((candidate) => directoryPartnerMatches(candidate, options)
      && (!pendingOnly || candidate.syncStatus === 'pending' || candidate.syncStatus === 'conflict'
        || pendingAgentPartnerIds.has(candidate.id) || pendingAgentPartnerIds.has(candidate.agentFacetId || ''))
      && (!candidatePartnerIds || candidatePartnerIds.has(candidate.id))
      && !excludedPartnerIds?.has(candidate.id)
      && (candidate.role !== 'agent' || !eligibleAgentPartnerIds || eligibleAgentPartnerIds.has(candidate.id))
      && (!visiblePartnerIds || visiblePartnerIds.has(candidate.id)))
    .map(normalizeRuntimePartnerName)
    .sort((left, right) => left.partnerName.localeCompare(right.partnerName) || left.id.localeCompare(right.id))
    .slice(0, limit)
}

async function fetchRemoteBusinessPartnerDirectoryPage(
  workspaceId: string,
  options: BusinessPartnerDirectoryPageOptions,
  includeMetadata = true,
  cacheResults = true,
  signal?: AbortSignal,
): Promise<BusinessPartnerDirectoryPage> {
  const client = getSupabaseClientForTable('business_partners')
  const result = await runMutation('businessPartners.directory.page', () => {
    const request = client.rpc('list_business_partner_directory_page', {
    p_workspace_id: workspaceId,
    p_roles: options.roles?.length ? options.roles : null,
    p_include_merged: options.includeMerged ?? false,
    p_include_real_estate_roles: options.includeRealEstateRoles ?? false,
    p_include_agent_roles: options.includeAgentRoles ?? false,
    p_include_ecommerce: options.includeEcommerce ?? true,
    p_search: options.search?.trim() || null,
    p_page: Math.max(1, Math.floor(options.page) || 1),
    p_page_size: Math.min(100, Math.max(1, Math.floor(options.pageSize) || 20)),
    p_include_metadata: includeMetadata,
    })
    return signal ? request.abortSignal(signal) : request
  })
  if (result.error) throw result.error
  if (!result.data || typeof result.data !== 'object') {
    throw new Error('Business partner directory returned an invalid page')
  }

  const payload = result.data as Record<string, unknown>
  const rawItems = Array.isArray(payload.items) ? payload.items : []
  const timestamp = new Date().toISOString()
  const mappedItems = rawItems.map((row) => ({
    ...(toCamelCase(row as Record<string, unknown>) as unknown as BusinessPartner),
    summaryDefaultCurrency: (row as { default_currency: CurrencyCode }).default_currency,
    syncStatus: 'synced' as const,
    lastSyncedAt: timestamp,
  }))

  if (cacheResults && mappedItems.length) {
    const cachedItems = await db.business_partners.bulkGet(mappedItems.map((item) => item.id))
    const cacheUpdates = mappedItems.filter((item, index) => {
      const cached = cachedItems[index]
      return cached?.syncStatus !== 'pending'
        && cached?.syncStatus !== 'conflict'
        && (!cached || Number(cached.version ?? 0) <= Number(item.version ?? 0))
    })
    if (cacheUpdates.length) await db.business_partners.bulkPut(cacheUpdates)
  }

  return {
    items: mappedItems.map(normalizeRuntimePartnerName),
    totalCount: includeMetadata ? Number(payload.totalCount ?? 0) : mappedItems.length,
    summary: includeMetadata
      ? normalizeDirectorySummary(payload.summary)
      : { ...EMPTY_BUSINESS_PARTNER_DIRECTORY_SUMMARY },
  }
}

export async function searchBusinessPartnerAutocompleteSuggestions(
  workspaceId: string,
  search: string,
  options: PartnerFilterOptions & { includeEcommerce?: boolean },
  viewer: BusinessPartnerGroupPrivacyViewer,
  constraints: BusinessPartnerAutocompleteSearchConstraints = {},
  publishPartialResults?: (items: BusinessPartner[], complete?: boolean) => void,
) {
  const allowedPartnerIds = constraints.allowedPartnerIds === undefined
    ? null
    : new Set(constraints.allowedPartnerIds.filter(Boolean))
  const excludedPartnerIds = new Set((constraints.excludedPartnerIds ?? []).filter(Boolean))
  const eligibleAgentPartnerIds = constraints.eligibleAgentPartnerIds === undefined
    ? null
    : new Set(constraints.eligibleAgentPartnerIds.filter(Boolean))
  if (allowedPartnerIds?.size === 0) return []
  const hasVisibilityConstraints = viewer.featureEnabled && viewer.role !== 'admin'
  const hasEligibleAgentConstraints = Boolean(eligibleAgentPartnerIds?.size)
  const shouldPageForEligibleMatches = Boolean(
    allowedPartnerIds
    || excludedPartnerIds.size > 0
    || hasEligibleAgentConstraints
    || hasVisibilityConstraints
  )
  const pageSize = shouldPageForEligibleMatches ? 100 : 8
  const request: BusinessPartnerDirectoryPageOptions = {
    ...options,
    search,
    page: 1,
    pageSize,
    includeEcommerce: options.includeEcommerce ?? true,
  }

  if (localProductWorkspace(workspaceId)) {
    const result = await readSqlitePartnerSearch(workspaceId, {
      search, viewer, options: request, pageSize,
      constraints: { allowedPartnerIds: constraints.allowedPartnerIds,
        excludedPartnerIds, eligibleAgentPartnerIds },
    })
    return result.items.map(({ partner }) => normalizeRuntimePartnerName(partner))
  }

  if (isOnline(workspaceId) && shouldUseCloudBusinessData(workspaceId)) {
    const visiblePartnerIds = await readBusinessPartnerGroupVisibility(workspaceId, viewer)
    const remoteItems: BusinessPartner[] = []
    const remoteItemIds = new Set<string>()
    const localPendingItemsPromise = readLocalBusinessPartnerAutocompleteSuggestions(
        workspaceId,
        search,
        request,
        viewer,
        pageSize,
        true,
        visiblePartnerIds,
        allowedPartnerIds,
        excludedPartnerIds,
        eligibleAgentPartnerIds,
      ).then(
        (items) => ({ items, error: null as unknown }),
        (error: unknown) => ({ items: [] as BusinessPartner[], error }),
      )
    const remoteItemsPromise = (async () => {
        for (let page = 1; page <= (shouldPageForEligibleMatches ? 10 : 1); page += 1) {
          const remotePage = await fetchRemoteBusinessPartnerDirectoryPage(
            workspaceId,
            { ...request, page },
            false,
            false,
          )
          for (const partner of remotePage.items) {
            if (remoteItemIds.has(partner.id)
              || (allowedPartnerIds && !allowedPartnerIds.has(partner.id))
              || excludedPartnerIds.has(partner.id)
              || (partner.role === 'agent' && eligibleAgentPartnerIds && !eligibleAgentPartnerIds.has(partner.id))
              || (visiblePartnerIds && !visiblePartnerIds.has(partner.id))) continue
            remoteItemIds.add(partner.id)
            remoteItems.push(partner)
          }
          if (!shouldPageForEligibleMatches
            || remoteItems.length >= 8
            || remotePage.items.length < pageSize) break
        }
        return [...remoteItems]
      })()
    const remoteResults = (await remoteItemsPromise)
      .sort((left, right) => left.partnerName.localeCompare(right.partnerName) || left.id.localeCompare(right.id))
      .slice(0, pageSize)
    publishPartialResults?.(remoteResults, remoteResults.length > 0)

    const localPendingResult = await localPendingItemsPromise
    if (localPendingResult.error && remoteResults.length === 0) throw localPendingResult.error
    if (localPendingResult.error) {
      console.warn('[BusinessPartners] Local pending autocomplete matches could not be loaded:', localPendingResult.error)
    }
    return [...new Map([...remoteItems, ...localPendingResult.items].map((partner) => [partner.id, partner])).values()]
      .sort((left, right) => left.partnerName.localeCompare(right.partnerName) || left.id.localeCompare(right.id))
      .slice(0, pageSize)
  }

  return readLocalBusinessPartnerAutocompleteSuggestions(
    workspaceId,
    search,
    request,
    viewer,
    pageSize,
    false,
    undefined,
    allowedPartnerIds,
    excludedPartnerIds,
    eligibleAgentPartnerIds,
  )
}

export async function cacheBusinessPartnerAutocompleteSelection(partner: BusinessPartner) {
  const existing = await db.business_partners.get(partner.id)
  if (existing?.syncStatus === 'pending' || existing?.syncStatus === 'conflict') return
  const existingUpdatedAt = Date.parse(existing?.updatedAt || '')
  const selectedUpdatedAt = Date.parse(partner.updatedAt || '')
  if (existing && Number.isFinite(existingUpdatedAt) && Number.isFinite(selectedUpdatedAt)
    && existingUpdatedAt > selectedUpdatedAt) return

  await db.business_partners.put({
    ...partner,
    syncStatus: 'synced',
    lastSyncedAt: partner.lastSyncedAt || new Date().toISOString(),
  })
}

export function useBusinessPartnerDirectoryPage(
  workspaceId: string | undefined,
  options: BusinessPartnerDirectoryPageOptions,
) {
  const { user } = useAuth()
  const { hasCapability } = useWorkspace()
  const online = useNetworkStatus()
  const queryClient = useQueryClient()
  const [settledSearch, setSettledSearch] = useState(options.search ?? '')
  const viewer = useMemo<BusinessPartnerGroupPrivacyViewer>(() => ({
    userId: user?.id,
    role: user?.role,
    featureEnabled: hasCapability('businessPartnerGroupPrivacy'),
  }), [hasCapability, user?.id, user?.role])
  const groupVisibility = useBusinessPartnerGroupVisibility(workspaceId, viewer)
  const optionsKey = JSON.stringify(options)
  useEffect(() => {
    const timeout = window.setTimeout(() => setSettledSearch(options.search ?? ''), 250)
    return () => window.clearTimeout(timeout)
  }, [options.search])
  const requestOptions = useMemo(() => ({ ...options, search: settledSearch }), [optionsKey, settledSearch])
  const requestOptionsKey = JSON.stringify(requestOptions)
  const queryKey = JSON.stringify([workspaceId, requestOptionsKey, groupVisibility.scopeKey])
  const enabled = options.enabled !== false
  const useRemote = Boolean(enabled && online && shouldUseCloudBusinessData(workspaceId))
  const remotePageQuery = useQuery({
    queryKey: queryKeys.businessPartners.directoryPage(workspaceId, requestOptions, {
      ...viewer,
      groupVisibilityScope: groupVisibility.scopeKey,
    }),
    queryFn: ({ signal }) => fetchRemoteBusinessPartnerDirectoryPage(workspaceId!, requestOptions, true, true, signal),
    enabled: useRemote && !groupVisibility.isLoading,
  })
  const localSqlite = Boolean(workspaceId && localProductWorkspace(workspaceId))
  const sqlitePageQuery = useQuery({
    queryKey: [...queryKeys.businessPartners.directoryPage(workspaceId, requestOptions, {
      ...viewer, groupVisibilityScope: groupVisibility.scopeKey,
    }), 'sqlite'],
    queryFn: () => readLocalBusinessPartnerDirectoryPage(workspaceId, requestOptions, viewer),
    enabled: enabled && localSqlite && !groupVisibility.isLoading,
    networkMode: 'always',
    placeholderData: undefined,
  })
  const matchingRemotePage = useMemo(() => {
    if (!useRemote || !remotePageQuery.data || groupVisibility.isLoading) return null
    return {
      ...remotePageQuery.data,
      items: remotePageQuery.data.items.filter((partner) => (
        groupVisibility.visiblePartnerIds === null || groupVisibility.visiblePartnerIds.has(partner.id)
      )),
    }
  }, [groupVisibility.isLoading, groupVisibility.visiblePartnerIds, remotePageQuery.data, useRemote])
  const remoteErrorKey = remotePageQuery.isError ? queryKey : null

  const localPageResult = useLiveQuery(async () => {
    if (localSqlite) return undefined
    if (groupVisibility.isLoading) return undefined
    if (!enabled || !workspaceId) return {
      scopeKey: queryKey,
      page: { items: [], totalCount: 0, summary: { ...EMPTY_BUSINESS_PARTNER_DIRECTORY_SUMMARY } },
    }
    if (useRemote) {
      if (matchingRemotePage) {
        const cachedRows = await db.business_partners.bulkGet(matchingRemotePage.items.map((item) => item.id))
        return {
          scopeKey: queryKey,
          page: {
            ...matchingRemotePage,
            items: matchingRemotePage.items.flatMap((remoteItem, index) => {
              const localItem = cachedRows[index]
              if (
                localItem?.syncStatus === 'pending'
                || localItem?.syncStatus === 'conflict'
                || (localItem && Number(localItem.version ?? 0) > Number(remoteItem.version ?? 0))
              ) {
                return localItem.isDeleted ? [] : [normalizeRuntimePartnerName({
                  ...localItem, ...pickPartnerSummary(remoteItem), defaultCurrency: remoteItem.defaultCurrency,
                })]
              }
              return [remoteItem]
            }),
          },
        }
      }
      if (remoteErrorKey !== queryKey) return undefined
    }
    return { scopeKey: queryKey, page: await readLocalBusinessPartnerDirectoryPage(workspaceId, requestOptions, viewer) }
  }, [enabled, groupVisibility.isLoading, requestOptionsKey, queryKey, matchingRemotePage, remoteErrorKey, useRemote, localSqlite, viewer.featureEnabled, viewer.role, viewer.userId, workspaceId])
  const localOrCachedPage = localPageResult?.scopeKey === queryKey ? localPageResult.page : undefined

  const page = localSqlite ? sqlitePageQuery.data : localOrCachedPage ?? matchingRemotePage
  const items = page?.items ?? []
  const pageIdsKey = items.map((item) => item.id).join(',')
  const pageIds = useMemo(() => pageIdsKey ? pageIdsKey.split(',') : [], [pageIdsKey])
  const agents = useLiveQuery(
    () => pageIds.length
      ? db.agents.where('businessPartnerId').anyOf(pageIds).and((agent) => agent.workspaceId === workspaceId && !agent.isDeleted).toArray()
      : [],
    [pageIdsKey, workspaceId]
  )
  const linkedUserIds = useMemo(
    () => [...new Set((agents ?? []).map((agent) => agent.linkedUserId).filter((id): id is string => Boolean(id)))],
    [agents]
  )
  const linkedUserIdsKey = linkedUserIds.join(',')
  const workspaceUsers = useLiveQuery(async () => {
    if (!workspaceId || linkedUserIds.length === 0) return []
    const [users, profiles] = await Promise.all([
      db.users.bulkGet(linkedUserIds),
      db.profiles.bulkGet(linkedUserIds),
    ])
    return linkedUserIds.flatMap((id, index) => {
      const userRecord = users[index]
      const profile = profiles[index] as (typeof profiles)[number] & { profile_url?: string | null; created_at?: string | null } | undefined
      if (!userRecord && !profile) return []
      if (userRecord) {
        return [{ ...userRecord, profileUrl: userRecord.profileUrl || profile?.profile_url || undefined }]
      }
      return [{
        id,
        workspaceId,
        name: profile?.name || '',
        email: '',
        role: profile?.role || 'staff',
        profileUrl: profile?.profile_url || undefined,
        createdAt: profile?.created_at || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        syncStatus: 'synced' as const,
        lastSyncedAt: new Date().toISOString(),
        version: 1,
        isDeleted: false,
      } as User]
    })
  }, [linkedUserIdsKey, workspaceId])

  useEffect(() => {
    if (!workspaceId || !useRemote || pageIds.length === 0) return
    let disposed = false
    void (async () => {
      const client = getSupabaseClientForTable('agents')
      const { data: agentRows, error: agentsError } = await runMutation('businessPartners.directory.agents', () => client
        .from('agents')
        .select('*')
        .eq('workspace_id', workspaceId)
        .eq('is_deleted', false)
        .in('business_partner_id', pageIds))
      if (agentsError || !agentRows || disposed) return
      const syncedAt = new Date().toISOString()
      const pageAgents = agentRows.map((row: Record<string, unknown>) => ({
        ...(toCamelCase(row) as unknown as Agent),
        syncStatus: 'synced' as const,
        lastSyncedAt: syncedAt,
      }))
      if (pageAgents.length) await db.agents.bulkPut(pageAgents)
      const linkedIds = [...new Set(pageAgents.map((agent) => agent.linkedUserId).filter((id): id is string => Boolean(id)))]
      if (!linkedIds.length || disposed) return
      const { data: profileRows, error: profilesError } = await runMutation('businessPartners.directory.profiles', () => supabase
        .from('profiles')
        .select('*')
        .eq('workspace_id', workspaceId)
        .in('id', linkedIds))
      if (profilesError || !profileRows || disposed) return
      const users = profileRows.map((row: Record<string, unknown>) => {
        const profile = toCamelCase(row) as Record<string, unknown>
        return {
          ...profile,
          id: String(profile.id),
          workspaceId: String(profile.workspaceId ?? workspaceId),
          name: String(profile.name ?? ''),
          email: String(profile.email ?? ''),
          profileUrl: typeof profile.profileUrl === 'string' ? profile.profileUrl : undefined,
          createdAt: String(profile.createdAt ?? syncedAt),
          updatedAt: String(profile.updatedAt ?? syncedAt),
          syncStatus: 'synced' as const,
          lastSyncedAt: syncedAt,
          version: Number(profile.version ?? 1),
          isDeleted: false,
        } as User
      })
      if (users.length) await db.users.bulkPut(users)
    })().catch((error) => console.warn('[BusinessPartners] Failed to load page-related agent details:', error))
    return () => { disposed = true }
  }, [pageIdsKey, useRemote, workspaceId])

  const refresh = useCallback(() => {
    if (!workspaceId) return
    void queryClient.invalidateQueries({
      queryKey: queryKeys.businessPartners.all(workspaceId),
    })
  }, [queryClient, workspaceId])
  const isLoading = localSqlite ? enabled && (groupVisibility.isLoading || sqlitePageQuery.isPending) : useRemote
    ? matchingRemotePage
      ? false
      : remotePageQuery.isError
        ? localOrCachedPage === undefined
        : true
    : localOrCachedPage === undefined

  return {
    items,
    totalCount: page?.totalCount ?? 0,
    summary: page?.summary ?? EMPTY_BUSINESS_PARTNER_DIRECTORY_SUMMARY,
    agents: agents ?? [],
    workspaceUsers: workspaceUsers ?? [],
    isLoading,
    isHydrating: useRemote && isLoading,
    hydrationFailed: localSqlite ? sqlitePageQuery.isError : useRemote && remotePageQuery.isError,
    visibilityScopeKey: groupVisibility.scopeKey,
    isVisibilityLoading: groupVisibility.isLoading,
    refresh,
  }
}

export async function loadAllBusinessPartnerDirectoryRows(
  workspaceId: string,
  options: Omit<BusinessPartnerDirectoryPageOptions, 'page' | 'pageSize' | 'search'>,
  viewer: BusinessPartnerGroupPrivacyViewer,
) {
  const directoryOptions: BusinessPartnerDirectoryPageOptions = {
    ...options,
    page: 1,
    pageSize: 100,
    includeEcommerce: options.includeEcommerce ?? true,
  }
  if (isOnline(workspaceId) && shouldUseCloudBusinessData(workspaceId)) {
    const visiblePartnerIds = await readBusinessPartnerGroupVisibility(workspaceId, viewer)
    const rows: BusinessPartner[] = []
    let page = 1
    while (true) {
      const result = await fetchRemoteBusinessPartnerDirectoryPage(workspaceId, { ...directoryOptions, page }, false)
      rows.push(...result.items.filter((partner) => visiblePartnerIds === null || visiblePartnerIds.has(partner.id)))
      if (result.items.length < directoryOptions.pageSize) break
      page += 1
    }
    return rows
  }
  return (await readLocalBusinessPartnerDirectoryPage(workspaceId, directoryOptions, viewer, true)).items
}

export function useBusinessPartnersByIds(workspaceId: string | undefined, partnerIds: string[]) {
  const online = useNetworkStatus()
  const { user } = useAuth()
  const { hasCapability } = useWorkspace()
  const viewer = { userId: user?.id, role: user?.role, featureEnabled: hasCapability('businessPartnerGroupPrivacy') }
  const visibility = useBusinessPartnerGroupVisibility(workspaceId, viewer)
  const normalizedIdsKey = [...new Set(partnerIds.filter(Boolean))].sort().join(',')
  const normalizedIds = useMemo(() => normalizedIdsKey ? normalizedIdsKey.split(',') : [], [normalizedIdsKey])
  const local = Boolean(workspaceId && localProductWorkspace(workspaceId))
  const localPartners = useQuery({
    queryKey: [...queryKeys.businessPartners.all(workspaceId), 'sqlite-by-ids', normalizedIds, viewer, visibility.scopeKey],
    queryFn: async () => {
      const rows = (await productRowsById(db.business_partners, normalizedIds, workspaceId))
        .filter((row): row is BusinessPartner => Boolean(row && !row.isDeleted))
      const visible = rows.filter(row => visibility.visiblePartnerIds === null || visibility.visiblePartnerIds.has(row.id))
      const summaries: BusinessPartner[] = []
      for (let i = 0; i < visible.length; i += 100) summaries.push(...await readLocalPartnerSummaries(workspaceId!, visible.slice(i, i + 100)))
      return summaries.map(normalizeRuntimePartnerName)
    },
    enabled: local && !visibility.isLoading && !visibility.error, networkMode: 'always',
  })
  const cachedPartners = useLiveQuery(
    async () => local ? undefined : (await db.business_partners.bulkGet(normalizedIds))
      .filter((partner): partner is BusinessPartner => Boolean(partner && !partner.isDeleted && partner.workspaceId === workspaceId))
      .map(normalizeRuntimePartnerName),
    [local, normalizedIdsKey, workspaceId]
  )
  const partners = local ? localPartners.data : cachedPartners

  useEffect(() => {
    if (!workspaceId || !normalizedIds.length || !online || !shouldUseCloudBusinessData(workspaceId)) return
    let disposed = false
    const readRpc = getWorkspaceScopedPartnerReadRpc('business_partners')
    if (!readRpc) return
    void (async () => {
      const client = getSupabaseClientForTable('business_partners')
      const remoteRows: Record<string, unknown>[] = []
      for (let start = 0; start < normalizedIds.length; start += 100) {
        const ids = normalizedIds.slice(start, start + 100)
        const result = await runMutation('businessPartners.byIds', () => client
          .rpc(readRpc, { p_workspace_id: workspaceId })
          .in('id', ids))
        if (result.error) throw result.error
        if (result.data) remoteRows.push(...result.data as Record<string, unknown>[])
      }
      if (disposed || remoteRows.length === 0) return
      const syncedAt = new Date().toISOString()
      const mapped = remoteRows.map((row) => ({
        ...(toCamelCase(row) as unknown as BusinessPartner),
        syncStatus: 'synced' as const,
        lastSyncedAt: syncedAt,
      }))
      const cached = await db.business_partners.bulkGet(mapped.map((partner) => partner.id))
      const cacheUpdates = mapped.filter((_, index) => cached[index]?.syncStatus !== 'pending' && cached[index]?.syncStatus !== 'conflict')
      if (!disposed && cacheUpdates.length) await db.business_partners.bulkPut(cacheUpdates)
    })().catch((error) => console.warn('[BusinessPartners] Failed to load selected partners:', error))
    return () => { disposed = true }
  }, [normalizedIdsKey, online, workspaceId])

  return partners ?? []
}

export function useBusinessPartners(workspaceId: string | undefined, filters?: PartnerFilterOptions, includeFinancialSummaries = true) {
  const { user } = useAuth()
  const { hasCapability } = useWorkspace()
  const online = useNetworkStatus()
  const [isHydrating, setIsHydrating] = useState(false)
  const [hydrationFailed, setHydrationFailed] = useState(false)
  const filtersKey = JSON.stringify(filters || {})
  const viewer = useMemo<BusinessPartnerGroupPrivacyViewer>(() => ({
    userId: user?.id,
    role: user?.role,
    featureEnabled: hasCapability('businessPartnerGroupPrivacy'),
  }), [hasCapability, user?.id, user?.role])

  const local = Boolean(workspaceId && localProductWorkspace(workspaceId))
  const localPartners = useQuery({
    queryKey: [...queryKeys.businessPartners.all(workspaceId), includeFinancialSummaries ? 'sqlite-collection' : 'sqlite-identities', filtersKey, viewer],
    queryFn: () => readLocalBusinessPartnerDirectoryPage(workspaceId, { ...filters, page: 1, pageSize: 100 }, viewer, true, includeFinancialSummaries),
    enabled: local,
    networkMode: 'always',
  })
  const cachedPartners = useLiveQuery(
    () => local ? undefined : readBusinessPartners(workspaceId, filters, viewer),
    [local, filtersKey, workspaceId, viewer.featureEnabled, viewer.role, viewer.userId]
  )
  const partners = local ? localPartners.data?.items : cachedPartners

  useEffect(() => {
    if (!workspaceId) {
      setIsHydrating(false)
      setHydrationFailed(false)
      return
    }

    let disposed = false
    const shouldHydrate = online && shouldUseCloudBusinessData(workspaceId)
    setIsHydrating(shouldHydrate)
    setHydrationFailed(false)
    const businessPartnersLease = shouldHydrate
      ? acquireTableHydrationFromSupabase('business_partners', db.business_partners, workspaceId)
      : undefined
    const privacyLeases = shouldHydrate && viewer.featureEnabled
      ? [
          acquireTableHydrationFromSupabase('business_partner_groups', db.business_partner_groups, workspaceId),
          acquireTableHydrationFromSupabase('business_partner_group_users', db.business_partner_group_users, workspaceId),
          acquireTableHydrationFromSupabase('business_partner_group_partners', db.business_partner_group_partners, workspaceId),
        ]
      : []
    const partnerListLeases = [
      ...(businessPartnersLease ? [businessPartnersLease] : []),
      ...privacyLeases,
    ]
    const leases = businessPartnersLease
      ? [
          businessPartnersLease,
          ...privacyLeases,
          acquireTableHydrationFromSupabase('customers', db.customers, workspaceId),
          acquireTableHydrationFromSupabase('suppliers', db.suppliers, workspaceId),
          acquireTableHydrationFromSupabase('agents', db.agents, workspaceId),
          acquireTableHydrationFromSupabase('agent_excluded_categories', db.agent_excluded_categories, workspaceId),
        ]
      : []

    const finishPartnerListHydration = async () => {
      if (!partnerListLeases.length) return

      const results = await Promise.all(partnerListLeases.map((lease) => lease.promise))
      if (!disposed) setHydrationFailed(results.some((completed) => !completed))
    }

    const finishHydration = async () => {
      if (!shouldHydrate) {
        if (!localProductWorkspace(workspaceId)) await recalculateAllBusinessPartnerSummaries(workspaceId)
        return
      }

      await Promise.all(leases.map((lease) => lease.promise))
    }

    void finishPartnerListHydration()
      .catch((error) => {
        console.error('[BusinessPartners] Failed to hydrate the visible partner list:', error)
        if (!disposed) setHydrationFailed(shouldHydrate)
      })
      .finally(() => {
        if (!disposed) setIsHydrating(false)
      })

    void finishHydration()
      .catch((error) => {
        console.error('[BusinessPartners] Failed to hydrate partners:', error)
      })

    return () => {
      disposed = true
      leases.forEach((lease) => lease.release())
    }
  }, [online, workspaceId, viewer.featureEnabled])

  return useMemo(
    () => toLiveCollection(partners, Boolean(workspaceId) && partners === undefined, {
      isHydrating,
      hydrationFailed,
    }),
    [hydrationFailed, isHydrating, partners, workspaceId]
  )
}

/** Identity-only collections avoid calculating financial summaries for pickers and name lookups. */
export function useBusinessPartnerIdentities(workspaceId: string | undefined, filters?: PartnerFilterOptions) {
  return useBusinessPartners(workspaceId, filters, false)
}

export function useBusinessPartnersLoading(workspaceId: string | undefined, filters?: PartnerFilterOptions) {
  const { user } = useAuth()
  const { hasCapability } = useWorkspace()
  const filtersKey = JSON.stringify(filters || {})
  const viewer: BusinessPartnerGroupPrivacyViewer = {
    userId: user?.id,
    role: user?.role,
    featureEnabled: hasCapability('businessPartnerGroupPrivacy'),
  }
  const local = Boolean(workspaceId && localProductWorkspace(workspaceId))
  const localResult = useQuery({
    queryKey: [...queryKeys.businessPartners.all(workspaceId), 'sqlite-loading', filtersKey, viewer],
    queryFn: () => readSqlitePartnerSearch(workspaceId!, { search: '', viewer, options: filters ?? {}, pageSize: 1 }),
    enabled: local, networkMode: 'always',
  })
  const partners = useLiveQuery(
    () => local ? undefined : readBusinessPartners(workspaceId, filters, viewer),
    [local, filtersKey, workspaceId, viewer.featureEnabled, viewer.role, viewer.userId]
  )
  return Boolean(workspaceId) && (local ? localResult.isPending : partners === undefined)
}

export function useBusinessPartner(partnerId: string | undefined) {
  const { user } = useAuth()
  const { activeWorkspace, hasCapability } = useWorkspace()
  const online = useNetworkStatus()
  const activeWorkspaceId = activeWorkspace?.id ?? user?.workspaceId
  const viewer: BusinessPartnerGroupPrivacyViewer = {
    userId: user?.id,
    role: user?.role,
    featureEnabled: hasCapability('businessPartnerGroupPrivacy'),
  }
  const local = Boolean(activeWorkspaceId && localProductWorkspace(activeWorkspaceId))
  const cachedPartner = useLiveQuery(async () => {
    if (local) return undefined
    if (!partnerId) return undefined
    const candidate = await getPartnerByAnyId(partnerId)
    if (!candidate || candidate.workspaceId !== activeWorkspaceId || !await canViewPartnerForGroupPrivacy(candidate, viewer)) return undefined
    return candidate
  }, [activeWorkspaceId, local, partnerId, viewer.featureEnabled, viewer.role, viewer.userId])

  const visibility = useBusinessPartnerGroupVisibility(activeWorkspaceId, viewer)
  const localPartner = useQuery({
    queryKey: [...queryKeys.businessPartners.all(activeWorkspaceId), 'sqlite-identity', partnerId,
      viewer, visibility.scopeKey],
    queryFn: async () => {
      const candidate = await getPartnerByAnyId(partnerId!, activeWorkspaceId)
      return candidate && candidate.workspaceId === activeWorkspaceId
        && await canViewPartnerForGroupPrivacy(candidate, viewer) ? candidate : null
    },
    enabled: local && Boolean(partnerId) && !visibility.isLoading,
    networkMode: 'always', placeholderData: undefined,
  })
  const partner = local ? localPartner.data ?? undefined : cachedPartner
  const summary = useQuery({
    queryKey: queryKeys.businessPartners.summary(activeWorkspaceId, partner?.id, {
      ...viewer, groupVisibilityScope: visibility.scopeKey,
    }),
    enabled: Boolean(partner?.id && partner.workspaceId === activeWorkspaceId && activeWorkspaceId && online
      && shouldUseCloudBusinessData(activeWorkspaceId) && !visibility.isLoading),
    queryFn: ({ signal }) => fetchBusinessPartnerSummary(activeWorkspaceId!, partner!.id, signal),
  })
  const localSummary = useQuery({
    queryKey: [...queryKeys.businessPartners.summary(activeWorkspaceId, partner?.id, {
      ...viewer, groupVisibilityScope: visibility.scopeKey,
    }), 'sqlite'],
    queryFn: async () => {
      const current = await productRow(db.business_partners, partner!.id, activeWorkspaceId)
      if (!current || current.isDeleted || current.workspaceId !== activeWorkspaceId) return null
      return (await readLocalPartnerSummaries(activeWorkspaceId!, [current]))[0]
    },
    enabled: Boolean(activeWorkspaceId && localProductWorkspace(activeWorkspaceId) && partner?.id && !visibility.isLoading),
    networkMode: 'always',
    placeholderData: undefined,
  })

  useEffect(() => {
    if (!partnerId || !viewer.featureEnabled || !online || !shouldUseCloudBusinessData(activeWorkspaceId)) return
    const workspaceId = activeWorkspaceId
    if (!workspaceId) return
    const leases = [
      acquireTableHydrationFromSupabase('business_partner_groups', db.business_partner_groups, workspaceId),
      acquireTableHydrationFromSupabase('business_partner_group_users', db.business_partner_group_users, workspaceId),
      acquireTableHydrationFromSupabase('business_partner_group_partners', db.business_partner_group_partners, workspaceId),
    ]
    return () => leases.forEach((lease) => lease.release())
  }, [activeWorkspaceId, online, partnerId, viewer.featureEnabled])

  return useMemo(() => {
    if (partner && partner.workspaceId !== activeWorkspaceId) return undefined
    if (localProductWorkspace(activeWorkspaceId)) return localSummary.data ?? undefined
    if (!partner || !shouldUseCloudBusinessData(activeWorkspaceId)) return partner
    const confirmed = summary.data ?? (partner.summarySource === 'server' ? partner : undefined)
    return confirmed ? { ...partner, ...pickPartnerSummary(confirmed),
      defaultCurrency: confirmed.summaryDefaultCurrency ?? confirmed.defaultCurrency } : partner
  }, [activeWorkspaceId, partner, summary.data, localSummary.data])
}

export function pickPartnerSummary(partner: BusinessPartner): Partial<BusinessPartner> {
  return {
    totalSalesOrders: partner.totalSalesOrders, totalSalesValue: partner.totalSalesValue,
    totalPurchaseOrders: partner.totalPurchaseOrders, totalPurchaseValue: partner.totalPurchaseValue,
    receivableBalance: partner.receivableBalance, payableBalance: partner.payableBalance,
    totalLoanCount: partner.totalLoanCount, loanOutstandingBalance: partner.loanOutstandingBalance,
    netExposure: partner.netExposure, summarySource: partner.summarySource,
    summaryDefaultCurrency: partner.summaryDefaultCurrency ?? partner.defaultCurrency,
    receivableCurrencyTotals: partner.receivableCurrencyTotals, payableCurrencyTotals: partner.payableCurrencyTotals,
  }
}

export async function fetchBusinessPartnerSummary(workspaceId: string, partnerId: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const request = getSupabaseClientForTable('business_partners').rpc('read_business_partner_summaries', {
    p_workspace_id: workspaceId, p_partner_ids: [partnerId],
  })
  const result = await (signal ? request.abortSignal(signal) : request)
  if (result.error) throw result.error
  const raw = Array.isArray(result.data) ? result.data.find((row) => row.id === partnerId) : undefined
  if (!raw || raw.workspace_id !== workspaceId || raw.summary_source !== 'server') {
    throw new Error('Business partner summary is not available in this workspace')
  }
  const partner = toCamelCase(raw) as unknown as BusinessPartner
  partner.summaryDefaultCurrency = partner.defaultCurrency
  for (const value of [partner.receivableBalance, partner.payableBalance, partner.netExposure,
    partner.totalSalesOrders, partner.totalPurchaseOrders, partner.totalSalesValue, partner.totalPurchaseValue,
    partner.totalLoanCount, partner.loanOutstandingBalance]) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid business partner summary')
  }
  for (const totals of [partner.receivableCurrencyTotals, partner.payableCurrencyTotals]) {
    if (!Array.isArray(totals) || totals.some(item => typeof item.currency !== 'string'
      || typeof item.amount !== 'number' || !Number.isFinite(item.amount))) throw new Error('Invalid business partner currency totals')
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  await db.transaction('rw', db.business_partners, async () => {
    const cached = await db.business_partners.get(partnerId)
    signal?.throwIfAborted()
    // Only read-model fields are refreshed on pending/conflicting partners.
    // Their identity, version and unsent business mutations remain intact.
    if (cached && cached.workspaceId !== workspaceId) throw new Error('Business partner cache workspace mismatch')
    if (cached) await db.business_partners.update(partnerId, pickPartnerSummary(partner))
    else await db.business_partners.put({ ...partner, syncStatus: 'synced', lastSyncedAt: new Date().toISOString() })
  })
  return partner
}

async function canViewPartnerForGroupPrivacy(
  partner: BusinessPartner,
  viewer: BusinessPartnerGroupPrivacyViewer,
) {
  if (!viewer.featureEnabled || viewer.role === 'admin') return true
  if (localProductWorkspace(partner.workspaceId)) {
    const ids = await readBusinessPartnerGroupVisibility(partner.workspaceId, viewer)
    return ids === null || ids.has(partner.id)
  }
  const [groups, groupUsers, groupPartners] = await Promise.all([
    db.business_partner_groups.where('workspaceId').equals(partner.workspaceId).toArray(),
    db.business_partner_group_users.where('workspaceId').equals(partner.workspaceId).toArray(),
    db.business_partner_group_partners.where('workspaceId').equals(partner.workspaceId).toArray(),
  ])
  const visiblePartnerIds = getVisibleBusinessPartnerIdsByGroup(groups, groupUsers, groupPartners, viewer)
  return visiblePartnerIds === null || visiblePartnerIds.has(partner.id)
}

export function useAgents(workspaceId: string | undefined) {
  const result = useProductReadState(workspaceId, 'partner-agents',
    () => workspaceId ? productRows(db.agents, workspaceId, { isDeleted: false },
      () => db.agents.where('workspaceId').equals(workspaceId).and(item => !item.isDeleted).toArray()) : [],
    [workspaceId]
  )
  return useLiveCollection(result.data, Boolean(workspaceId) && !result.isReady)
}

export function useCustomAgentTypes(workspaceId: string | undefined) {
  const online = useNetworkStatus()
  const result = useProductReadState(workspaceId, 'partner-agent-types',
    () => workspaceId ? productRows(db.agent_types, workspaceId, { isDeleted: false },
      () => db.agent_types.where('workspaceId').equals(workspaceId).and(item => !item.isDeleted).toArray()) : [],
    [workspaceId]
  )

  useEffect(() => {
    if (!workspaceId || !online || !shouldUseCloudBusinessData(workspaceId)) return
    void fetchTableFromSupabase('agent_types', db.agent_types, workspaceId).catch((error) => {
      console.error('[Agents] Failed to hydrate custom agent types:', error)
    })
  }, [online, workspaceId])

  return useLiveCollection(result.data, Boolean(workspaceId) && !result.isReady)
}

function normalizeCustomAgentTypeInput(input: CustomAgentTypeInput): CustomAgentTypeInput {
  const name = input.name.trim()
  if (!name) throw new Error(i18n.t('agents.agentTypes.nameRequired', { defaultValue: 'Enter an agent type name.' }))
  if (!['driver', 'courier', 'field_agent', 'seller'].includes(input.mode)) {
    throw new Error(i18n.t('agents.agentTypes.modeRequired', { defaultValue: 'Select a supported agent mode.' }))
  }
  return { name, mode: input.mode }
}

async function assertCustomAgentTypeNameAvailable(workspaceId: string, name: string, excludedId?: string) {
  const normalizedName = name.trim().toLocaleLowerCase()
  const duplicate = await db.agent_types
    .where('workspaceId')
    .equals(workspaceId)
    .and((item) => !item.isDeleted && item.id !== excludedId && item.name.trim().toLocaleLowerCase() === normalizedName)
    .first()
  if (duplicate) {
    throw new Error(i18n.t('agents.agentTypes.duplicateName', { defaultValue: 'An agent type with this name already exists in this workspace.' }))
  }
}

export async function createCustomAgentType(workspaceId: string, input: CustomAgentTypeInput): Promise<CustomAgentType> {
  if (!workspaceId) throw new Error(i18n.t('agents.agentTypes.workspaceRequired', { defaultValue: 'Select a workspace before managing agent types.' }))
  const normalized = normalizeCustomAgentTypeInput(input)
  await assertCustomAgentTypeNameAvailable(workspaceId, normalized.name)
  const agentType = buildBaseEntity(workspaceId, normalized) as CustomAgentType
  await db.agent_types.put(agentType)
  const synced = await syncUpsertEntities('agent_types', [agentType as unknown as SyncEntity], workspaceId)
  if (!synced && shouldUseCloudBusinessData(workspaceId) && isOnline(workspaceId)) {
    throw new Error(i18n.t('agents.agentTypes.saveFailed', { defaultValue: 'The agent type could not be saved to the workspace.' }))
  }
  return agentType
}

export async function updateCustomAgentType(id: string, input: CustomAgentTypeInput): Promise<CustomAgentType> {
  const existing = await db.agent_types.get(id)
  if (!existing || existing.isDeleted) throw new Error(i18n.t('agents.agentTypes.notFound', { defaultValue: 'This agent type is no longer available.' }))
  const normalized = normalizeCustomAgentTypeInput(input)
  await assertCustomAgentTypeNameAvailable(existing.workspaceId, normalized.name, id)
  if (normalized.mode !== existing.mode) {
    const assignedAgent = await db.agents
      .where('customAgentTypeId')
      .equals(id)
      .and((agent) => agent.workspaceId === existing.workspaceId && !agent.isDeleted)
      .first()
    if (assignedAgent) {
      throw new Error(i18n.t('agents.agentTypes.modeLocked', { defaultValue: 'Reassign agents before changing this type’s mode.' }))
    }
  }
  const now = new Date().toISOString()
  const updated: CustomAgentType = {
    ...existing,
    ...normalized,
    updatedAt: now,
    version: existing.version + 1,
    ...getSyncMetadata(existing.workspaceId, now)
  }
  await db.agent_types.put(updated)
  const synced = await syncUpsertEntities('agent_types', [updated as unknown as SyncEntity], existing.workspaceId)
  if (!synced && shouldUseCloudBusinessData(existing.workspaceId) && isOnline(existing.workspaceId)) {
    throw new Error(i18n.t('agents.agentTypes.saveFailed', { defaultValue: 'The agent type could not be saved to the workspace.' }))
  }
  return updated
}

export async function deleteCustomAgentType(id: string): Promise<void> {
  const existing = await db.agent_types.get(id)
  if (!existing || existing.isDeleted) return
  const assignedAgent = await db.agents
    .where('customAgentTypeId')
    .equals(id)
    .and((agent) => agent.workspaceId === existing.workspaceId && !agent.isDeleted)
    .first()
  if (assignedAgent) {
    throw new Error(i18n.t('agents.agentTypes.assignedDeleteBlocked', { defaultValue: 'Reassign agents before deleting this agent type.' }))
  }
  const now = new Date().toISOString()
  const deleted: CustomAgentType = {
    ...existing,
    isDeleted: true,
    updatedAt: now,
    version: existing.version + 1,
    ...getSyncMetadata(existing.workspaceId, now)
  }
  await db.agent_types.put(deleted)
  const synced = await syncUpsertEntities('agent_types', [deleted as unknown as SyncEntity], existing.workspaceId)
  if (!synced && shouldUseCloudBusinessData(existing.workspaceId) && isOnline(existing.workspaceId)) {
    throw new Error(i18n.t('agents.agentTypes.deleteFailed', { defaultValue: 'The agent type could not be deleted from the workspace.' }))
  }
}

export function useAgent(agentId: string | null | undefined) {
  const { activeWorkspace } = useWorkspace()
  const workspaceId = activeWorkspace?.id
  return useProductReadState(workspaceId, 'partner-agent', async () => {
    if (!agentId) return undefined
    const agent = await productRow(db.agents, agentId, workspaceId)
    return agent && !agent.isDeleted ? agent : undefined
  }, [agentId, workspaceId]).data
}

async function createBusinessPartnerInternal(
  workspaceId: string,
  data: BusinessPartnerCreateInput,
  options?: BusinessPartnerRoleAccessOptions,
  trace?: CrudTraceHandle,
  writes?: PartnerLocalWrites
) {
  if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerPreparation', 'application', () => assertBusinessPartnerRoleAllowed(data.role, options))
  } else {
    assertBusinessPartnerRoleAllowed(data.role, options)
  }
  const {
    agent: agentInput,
    email: _email,
    country: _country,
    staffVisibility: _staffVisibility,
    ownerUserId: _ownerUserId,
    staff_visibility: _staff_visibility,
    owner_user_id: _owner_user_id,
    ...partnerData
  } = data as BusinessPartnerCreateInput & {
    email?: unknown
    country?: unknown
    staffVisibility?: unknown
    ownerUserId?: unknown
    staff_visibility?: unknown
    owner_user_id?: unknown
  }
  const partnerName = trace
    ? await trace.measure('crudDebugger.stages.businessPartnerPreparation', 'application', () => normalizeRequiredPartnerName(partnerData.partnerName))
    : normalizeRequiredPartnerName(partnerData.partnerName)
  const normalizedAgentInput = roleIncludesAgent(data.role)
    ? await normalizeAgentFacetInput(workspaceId, agentInput)
    : undefined
  validateLocalAgentLink(writes, normalizedAgentInput?.linkedUserId)
  if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLookup', 'data', () => assertAgentLinkedUserAvailable(workspaceId, normalizedAgentInput?.linkedUserId))
  } else {
    await assertAgentLinkedUserAvailable(workspaceId, normalizedAgentInput?.linkedUserId)
  }
  const legacyLimit = partnerData.creditLimit && partnerData.creditLimit > 0 ? partnerData.creditLimit : null
  const partner = buildBaseEntity(workspaceId, {
    ...partnerData,
    partnerName,
    receivableCreditLimit:
      partnerData.receivableCreditLimit !== undefined
        ? partnerData.receivableCreditLimit
        : roleIncludesCustomer(partnerData.role)
          ? legacyLimit
          : null,
    payableCreditLimit:
      partnerData.payableCreditLimit !== undefined
        ? partnerData.payableCreditLimit
        : roleIncludesSupplier(partnerData.role)
          ? legacyLimit
          : null,
    isEcommerce: partnerData.isEcommerce ?? false,
    customerFacetId: null,
    supplierFacetId: null,
    agentFacetId: null,
    totalSalesOrders: 0,
    totalSalesValue: 0,
    receivableBalance: 0,
    totalPurchaseOrders: 0,
    totalPurchaseValue: 0,
    payableBalance: 0,
    totalLoanCount: 0,
    loanOutstandingBalance: 0,
    netExposure: 0,
    mergedIntoBusinessPartnerId: null,
    latitude: partnerData.latitude ?? null,
    longitude: partnerData.longitude ?? null
  }) as BusinessPartner
  trace?.setEntityId(partner.id)

  if (writes) {
    await putPartnerRow(db.business_partners, partner, writes)
    await assignNewBusinessPartnerToCreatorGroups(workspaceId, partner.id, partner,
      rows => rows.forEach(row => writes.put(db.business_partner_group_partners, row)))
  } else if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.business_partners.put(partner), 'crudDebugger.details.dexiePersistence')
    await trace.measure('crudDebugger.stages.businessPartnerGroupAssignment', 'data', () => assignNewBusinessPartnerToCreatorGroups(workspaceId, partner.id), 'crudDebugger.details.businessPartnerGroupAssignment')
  } else {
    await db.business_partners.put(partner)
    await assignNewBusinessPartnerToCreatorGroups(workspaceId, partner.id)
  }
  let partnerSyncSucceeded = await syncUpsertEntities('business_partners', [partner as unknown as SyncEntity], workspaceId, trace)

  let workingPartner = partner
  if (roleIncludesCustomer(partner.role)) {
    const customer = await createFacetFromPartner(workingPartner, 'customer', trace, writes)
    workingPartner = {
      ...workingPartner,
      customerFacetId: customer.id
    }
  }
  if (roleIncludesSupplier(partner.role)) {
    const supplier = await createFacetFromPartner(workingPartner, 'supplier', trace, writes)
    workingPartner = {
      ...workingPartner,
      supplierFacetId: supplier.id
    }
  }
  if (roleIncludesAgent(partner.role)) {
    const agent = await createOrUpdateAgentFacet(workingPartner, normalizedAgentInput, trace, writes)
    workingPartner = {
      ...workingPartner,
      agentFacetId: agent.id
    }
  }

  if (
    workingPartner.customerFacetId !== partner.customerFacetId ||
    workingPartner.supplierFacetId !== partner.supplierFacetId ||
    workingPartner.agentFacetId !== partner.agentFacetId
  ) {
    const now = new Date().toISOString()
    workingPartner = {
      ...workingPartner,
      updatedAt: now,
      version: workingPartner.version + 1,
      ...getSyncMetadata(workspaceId, now)
    }
    if (writes) {
      await putPartnerRow(db.business_partners, workingPartner, writes)
    } else if (trace) {
      await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.business_partners.put(workingPartner), 'crudDebugger.details.dexiePersistence')
    } else {
      await db.business_partners.put(workingPartner)
    }
    partnerSyncSucceeded = await syncUpsertEntities('business_partners', [workingPartner as unknown as SyncEntity], workspaceId, trace)
  }

  if (partner.priceBookId && shouldUseCloudBusinessData(workspaceId) && isOnline(workspaceId) && !partnerSyncSucceeded) {
    notifyPriceBookAssignmentSyncFailure()
  }

  invalidateBusinessPartnerDirectory(workspaceId)
  return workingPartner
}

export function createBusinessPartner(
  workspaceId: string,
  data: BusinessPartnerCreateInput,
  options?: BusinessPartnerRoleAccessOptions
): Promise<BusinessPartner> {
  if (!isCrudDebuggerEnabled()) {
    return runLocalPartnerTransaction(workspaceId, writes => createBusinessPartnerInternal(workspaceId, data, options, undefined, writes))
  }
  return runCrudOperation({ action: 'create', entityKey: 'businessPartner', workspaceId }, trace =>
    runLocalPartnerTransaction(workspaceId, writes => createBusinessPartnerInternal(workspaceId, data, options, trace, writes), trace))
}

async function updateBusinessPartnerInternal(
  id: string,
  data: BusinessPartnerUpdateInput,
  options?: BusinessPartnerRoleAccessOptions,
  trace?: CrudTraceHandle,
  writes?: PartnerLocalWrites
) {
  const visiblePartner = trace
    ? await trace.measure('crudDebugger.stages.businessPartnerLookup', 'data', () => getPartnerByAnyId(id))
    : await getPartnerByAnyId(id)
  if (!visiblePartner || visiblePartner.isDeleted) {
    throw new Error('Business partner not found')
  }
  trace?.setWorkspaceMode(getWorkspaceDataMode(visiblePartner.workspaceId))
  const existing = visiblePartner

  if (hasBusinessPartnerGroupPrivacyAccess(existing.workspaceId)) {
    const viewer: BusinessPartnerGroupPrivacyViewer = {
      userId: getActiveBusinessUserId(),
      role: getActiveBusinessUserRole(existing.workspaceId),
      featureEnabled: true,
    }
    if (!await canViewPartnerForGroupPrivacy(existing, viewer)) throw new Error('Business partner not found')
  }

  const {
    agent: agentInput,
    email: _email,
    country: _country,
    staffVisibility: _staffVisibility,
    ownerUserId: _ownerUserId,
    staff_visibility: _staff_visibility,
    owner_user_id: _owner_user_id,
    ...partnerChanges
  } = data as BusinessPartnerUpdateInput & {
    email?: unknown
    country?: unknown
    staffVisibility?: unknown
    ownerUserId?: unknown
    staff_visibility?: unknown
    owner_user_id?: unknown
  }
  const priceBookAssignmentChanged = Object.prototype.hasOwnProperty.call(data, 'priceBookId')
    && partnerChanges.priceBookId !== existing.priceBookId
  if (partnerChanges.partnerName !== undefined) {
    partnerChanges.partnerName = normalizeRequiredPartnerName(partnerChanges.partnerName)
  }
  const nextRole = (partnerChanges.role || existing.role) as BusinessPartnerRole
  if (partnerChanges.creditLimit !== undefined) {
    if (partnerChanges.receivableCreditLimit === undefined && roleIncludesCustomer(nextRole)) {
      partnerChanges.receivableCreditLimit = partnerChanges.creditLimit
    }
    if (partnerChanges.payableCreditLimit === undefined && roleIncludesSupplier(nextRole)) {
      partnerChanges.payableCreditLimit = partnerChanges.creditLimit
    }
  }
  if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerPreparation', 'application', () => assertBusinessPartnerRoleAllowed(nextRole, options))
    await trace.measure('crudDebugger.stages.businessPartnerLookup', 'data', () => assertRoleRemovalAllowed(existing, nextRole))
  } else {
    assertBusinessPartnerRoleAllowed(nextRole, options)
    await assertRoleRemovalAllowed(existing, nextRole)
  }
  if (writes && roleIncludesCustomer(existing.role) && !roleIncludesCustomer(nextRole)) {
    writes.validate(connection => assertLocalHistoryAtCommit(connection, existing, 'customer'))
  }
  if (writes && roleIncludesSupplier(existing.role) && !roleIncludesSupplier(nextRole)) {
    writes.validate(connection => assertLocalHistoryAtCommit(connection, existing, 'supplier'))
  }
  const existingAgent = existing.agentFacetId
    ? await productRow(db.agents, existing.agentFacetId, existing.workspaceId)
    : localProductWorkspace(existing.workspaceId)
      ? (await productRows(db.agents, existing.workspaceId, { businessPartnerId: existing.id }, () => Promise.resolve([])))[0]
      : await db.agents.where('businessPartnerId').equals(existing.id).first()
  const normalizedAgentInput = roleIncludesAgent(nextRole)
    ? await normalizeAgentFacetInput(existing.workspaceId, agentInput, existingAgent)
    : undefined
  validateLocalAgentLink(writes, normalizedAgentInput?.linkedUserId, existingAgent?.id)
  if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLookup', 'data', () => assertAgentLinkedUserAvailable(existing.workspaceId, normalizedAgentInput?.linkedUserId, existingAgent?.id))
  } else {
    await assertAgentLinkedUserAvailable(existing.workspaceId, normalizedAgentInput?.linkedUserId, existingAgent?.id)
  }

  const now = new Date().toISOString()
  const {
    email: _existingEmail,
    country: _existingCountry,
    ...activeExisting
  } = existing as BusinessPartner & {
    email?: unknown
    country?: unknown
  }
  let updated: BusinessPartner = {
    ...activeExisting,
    ...partnerChanges,
    role: nextRole,
    supplierFacetId: roleIncludesSupplier(nextRole)
      ? (partnerChanges.supplierFacetId ?? existing.supplierFacetId)
      : null,
    receivableCreditLimit:
      partnerChanges.receivableCreditLimit !== undefined
        ? partnerChanges.receivableCreditLimit
        : (existing.receivableCreditLimit ??
          (roleIncludesCustomer(nextRole) && existing.creditLimit ? existing.creditLimit : null)),
    payableCreditLimit:
      partnerChanges.payableCreditLimit !== undefined
        ? partnerChanges.payableCreditLimit
        : (existing.payableCreditLimit ??
          (roleIncludesSupplier(nextRole) && existing.creditLimit ? existing.creditLimit : null)),
    updatedAt: now,
    version: existing.version + 1,
    ...getSyncMetadata(existing.workspaceId, now)
  }

  if (!roleIncludesSupplier(nextRole) && existing.supplierFacetId) {
    await retireSupplierFacet(existing, now, trace, writes)
  }

  if (writes) {
    await putPartnerRow(db.business_partners, updated, writes)
  } else if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.business_partners.put(updated), 'crudDebugger.details.dexiePersistence')
  } else {
    await db.business_partners.put(updated)
  }
  let partnerSyncSucceeded = await syncUpsertEntities('business_partners', [updated as unknown as SyncEntity], existing.workspaceId, trace)

  if (roleIncludesCustomer(nextRole) && !updated.customerFacetId) {
    const customer = await createFacetFromPartner(updated, 'customer', trace, writes)
    updated = {
      ...updated,
      customerFacetId: customer.id,
      role: nextRoleWithFacet(updated.role, 'customer')
    }
  }

  if (roleIncludesSupplier(nextRole) && !updated.supplierFacetId) {
    const supplier = await createFacetFromPartner(updated, 'supplier', trace, writes)
    updated = {
      ...updated,
      supplierFacetId: supplier.id,
      role: nextRoleWithFacet(updated.role, 'supplier')
    }
  }
  if (roleIncludesAgent(nextRole)) {
    const agent = await createOrUpdateAgentFacet(updated, normalizedAgentInput, trace, writes)
    updated = {
      ...updated,
      agentFacetId: agent.id
    }
  } else if (roleIncludesAgent(existing.role)) {
    await setAgentFacetInactive(existing, trace, writes)
  }

  if (
    updated.customerFacetId !== existing.customerFacetId ||
    updated.supplierFacetId !== existing.supplierFacetId ||
    updated.agentFacetId !== existing.agentFacetId
  ) {
    const timestamp = new Date().toISOString()
    updated = {
      ...updated,
      updatedAt: timestamp,
      version: updated.version + 1,
      ...getSyncMetadata(existing.workspaceId, timestamp)
    }
    if (writes) {
      await putPartnerRow(db.business_partners, updated, writes)
    } else if (trace) {
      await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.business_partners.put(updated), 'crudDebugger.details.dexiePersistence')
    } else {
      await db.business_partners.put(updated)
    }
    partnerSyncSucceeded = await syncUpsertEntities('business_partners', [updated as unknown as SyncEntity], existing.workspaceId, trace)
  }

  await mirrorPartnerToFacets(updated, trace, writes)
  // Contact details, limits and Price Book assignments do not change ledger
  // totals. Transaction mutations already refresh their affected summaries.
  const summaryInputsChanged = updated.defaultCurrency !== existing.defaultCurrency
    || updated.role !== existing.role
    || updated.customerFacetId !== existing.customerFacetId
    || updated.supplierFacetId !== existing.supplierFacetId
    || updated.agentFacetId !== existing.agentFacetId
  if (summaryInputsChanged && !localProductWorkspace(existing.workspaceId)) {
    if (trace) {
      await trace.measure('crudDebugger.stages.businessPartnerSummary', 'unknown', () => recalculateBusinessPartnerSummary(existing.workspaceId, updated.id), 'crudDebugger.details.businessPartnerSummaryBoundary')
    } else {
      await recalculateBusinessPartnerSummary(existing.workspaceId, updated.id)
    }
  }
  invalidateBusinessPartnerDirectory(existing.workspaceId)
  if (priceBookAssignmentChanged && shouldUseCloudBusinessData(existing.workspaceId) && isOnline(existing.workspaceId) && !partnerSyncSucceeded) {
    // Keep the edit dialog open and let its submit handler surface the failure.
    // The generic sync helper queues failed online writes, so returning here
    // would make the UI report a successful edit even though Supabase rejected it.
    throw new Error(i18n.t('priceBooks.partnerSyncFailedDescription', {
      defaultValue: 'The business partner is saved on this device, but the Price Book assignment could not be confirmed in the cloud. Review Sync Status before relying on it in other devices.'
    }))
  }
  return updated
}

export function updateBusinessPartner(
  id: string,
  data: BusinessPartnerUpdateInput,
  options?: BusinessPartnerRoleAccessOptions
): Promise<BusinessPartner> {
  return runPartnerMutation(id, writes => {
    if (!isCrudDebuggerEnabled()) return updateBusinessPartnerInternal(id, data, options, undefined, writes)
    return runCrudOperation({ action: 'update', entityKey: 'businessPartner', entityId: id }, (trace) => updateBusinessPartnerInternal(id, data, options, trace, writes))
  })
}

async function deleteBusinessPartnerInternal(id: string, trace?: CrudTraceHandle, writes?: PartnerLocalWrites) {
  const partner = trace
    ? await trace.measure('crudDebugger.stages.businessPartnerLookup', 'data', () => getBusinessPartnerByAnyId(id))
    : await getBusinessPartnerByAnyId(id)
  if (!partner || partner.isDeleted) {
    return
  }
  trace?.setWorkspaceMode(getWorkspaceDataMode(partner.workspaceId))

  const loadRelatedHistory = () => Promise.all([
    getPartnerSalesOrders(partner),
    getPartnerPurchaseOrders(partner),
    getPartnerLoans(partner)
  ])
  const [salesOrders, purchaseOrders, loans] = trace
    ? await trace.measure('crudDebugger.stages.businessPartnerLookup', 'data', loadRelatedHistory)
    : await loadRelatedHistory()

  const otherHistory = localProductWorkspace(partner.workspaceId)
    ? await hasLocalPartnerFinancialHistory(partner)
    : false
  if (salesOrders.length > 0 || purchaseOrders.length > 0 || loans.length > 0 || otherHistory) {
    throw new Error('Business partner with transaction history cannot be deleted')
  }
  if (writes) writes.validate(connection => assertLocalHistoryAtCommit(connection, partner, 'all'))

  const now = new Date().toISOString()
  const deletedPartner: BusinessPartner = {
    ...partner,
    isDeleted: true,
    updatedAt: now,
    version: partner.version + 1,
    ...getSyncMetadata(partner.workspaceId, now)
  }
  if (writes) {
    await putPartnerRow(db.business_partners, deletedPartner, writes)
  } else if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.business_partners.put(deletedPartner), 'crudDebugger.details.dexiePersistence')
  } else {
    await db.business_partners.put(deletedPartner)
  }

  if (partner.customerFacetId) {
    const customer = await productRow(db.customers, partner.customerFacetId, partner.workspaceId)
    if (customer && !customer.isDeleted) {
      const deletedCustomer = {
        ...customer,
        isDeleted: true,
        updatedAt: now,
        version: customer.version + 1,
        ...getSyncMetadata(customer.workspaceId, now)
      }
      if (writes) {
        await putPartnerRow(db.customers, deletedCustomer, writes)
      } else if (trace) {
        await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.customers.put(deletedCustomer), 'crudDebugger.details.dexiePersistence')
      } else {
        await db.customers.put(deletedCustomer)
      }
      await syncSoftDelete('customers', customer.id, customer.workspaceId, {}, trace)
    }
  }

  if (partner.supplierFacetId) {
    const supplier = await productRow(db.suppliers, partner.supplierFacetId, partner.workspaceId)
    if (supplier && !supplier.isDeleted) {
      const deletedSupplier = {
        ...supplier,
        isDeleted: true,
        updatedAt: now,
        version: supplier.version + 1,
        ...getSyncMetadata(supplier.workspaceId, now)
      }
      if (writes) {
        await putPartnerRow(db.suppliers, deletedSupplier, writes)
      } else if (trace) {
        await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.suppliers.put(deletedSupplier), 'crudDebugger.details.dexiePersistence')
      } else {
        await db.suppliers.put(deletedSupplier)
      }
      await syncSoftDelete('suppliers', supplier.id, supplier.workspaceId, {}, trace)
    }
  }

  if (partner.agentFacetId) {
    const agent = await productRow(db.agents, partner.agentFacetId, partner.workspaceId)
    if (agent && !agent.isDeleted) {
      const deletedAgent = {
        ...agent,
        isDeleted: true,
        updatedAt: now,
        version: agent.version + 1,
        ...getSyncMetadata(agent.workspaceId, now)
      }
      if (writes) {
        await putPartnerRow(db.agents, deletedAgent, writes)
      } else if (trace) {
        await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.agents.put(deletedAgent), 'crudDebugger.details.dexiePersistence')
      } else {
        await db.agents.put(deletedAgent)
      }
      await syncSoftDelete('agents', agent.id, agent.workspaceId, {
        businessPartnerId: deletedPartner.id
      }, trace)
    }
  }

  // Retire dependent facets before their business partner. This preserves
  // the database relationship while both deletes are queued or uploaded.
  await syncSoftDelete('business_partners', deletedPartner.id, deletedPartner.workspaceId, {}, trace)
  invalidateBusinessPartnerDirectory(deletedPartner.workspaceId)
}

async function hasLocalPartnerFinancialHistory(partner: BusinessPartner) {
  const aliases = await readLocalPartnerAliases(partner.workspaceId, [partner.id])
  for (const [table, field] of [
    ['installment_sales', 'customerBusinessPartnerId'],
    ['payment_transactions', 'metadata.businessPartnerId'],
  ] as const) {
    const sql = new ProductSql()
    const source = productSource(table, partner.workspaceId, sql)
    const ids = sql.list([...(aliases.get(partner.id) ?? [partner.id])])
    const rows = await selectProductSql<{ found: number }>(partner.workspaceId,
      `SELECT 1 AS found FROM ${source} WHERE coalesce(json_extract(payload,'$.isDeleted'),0)=0
        AND json_extract(payload,'$.${field}') IN ${ids} LIMIT 1`, sql.values)
    if (rows.length) return true
  }
  return false
}

export function deleteBusinessPartner(id: string): Promise<void> {
  return runPartnerMutation(id, writes => {
    if (!isCrudDebuggerEnabled()) return deleteBusinessPartnerInternal(id, undefined, writes)
    return runCrudOperation({ action: 'delete', entityKey: 'businessPartner', entityId: id }, (trace) => deleteBusinessPartnerInternal(id, trace, writes))
  })
}

async function mergeBusinessPartnersInternal(primaryPartnerId: string, secondaryPartnerId: string, trace?: CrudTraceHandle, writes?: PartnerLocalWrites) {
  const loadPartners = () => Promise.all([
    getBusinessPartnerByAnyId(primaryPartnerId),
    getBusinessPartnerByAnyId(secondaryPartnerId)
  ])
  const [primary, secondary] = trace
    ? await trace.measure('crudDebugger.stages.businessPartnerLookup', 'data', loadPartners)
    : await loadPartners()
  if (!primary || !secondary || primary.isDeleted || secondary.isDeleted) {
    throw new Error('Business partner not found')
  }
  if (primary.workspaceId !== secondary.workspaceId) {
    throw new Error('Partners must belong to the same workspace')
  }
  if (writes && primary.id === secondary.id) throw new Error('Cannot merge a partner with itself')
  if (writes) validateLocalPartnerVisibility(writes, secondary.id)
  trace?.setWorkspaceMode(getWorkspaceDataMode(primary.workspaceId))
  if (roleIncludesAgent(primary.role) !== roleIncludesAgent(secondary.role)) {
    throw new Error('Agents can only be merged with other agents')
  }
  if (primary.defaultCurrency !== secondary.defaultCurrency) {
    throw new Error('Cannot merge business partners with different default currencies. Align the currencies first.')
  }
  const now = new Date().toISOString()
  const mergedRole: BusinessPartnerRole = primary.role === secondary.role ? primary.role : 'both'
  const mergedPrimary: BusinessPartner = {
    ...primary,
    partnerName: primary.partnerName || secondary.partnerName,
    phone: primary.phone || secondary.phone,
    address: primary.address || secondary.address,
    city: primary.city || secondary.city,
    notes: primary.notes || secondary.notes,
    role: mergedRole,
    creditLimit: Math.max(primary.creditLimit || 0, secondary.creditLimit || 0),
    receivableCreditLimit: Math.max(primary.receivableCreditLimit || 0, secondary.receivableCreditLimit || 0) || null,
    payableCreditLimit: Math.max(primary.payableCreditLimit || 0, secondary.payableCreditLimit || 0) || null,
    customerFacetId: primary.customerFacetId || secondary.customerFacetId || null,
    supplierFacetId: primary.supplierFacetId || secondary.supplierFacetId || null,
    agentFacetId: primary.agentFacetId || secondary.agentFacetId || null,
    isEcommerce: Boolean(primary.isEcommerce || secondary.isEcommerce),
    updatedAt: now,
    version: primary.version + 1,
    ...getSyncMetadata(primary.workspaceId, now)
  }
  const mergedSecondary: BusinessPartner = {
    ...secondary,
    mergedIntoBusinessPartnerId: primary.id,
    updatedAt: now,
    version: secondary.version + 1,
    ...getSyncMetadata(secondary.workspaceId, now)
  }

  if (writes) {
    writes.put(db.business_partners, mergedPrimary)
    writes.put(db.business_partners, mergedSecondary)
  } else if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', () => db.business_partners.bulkPut([mergedPrimary, mergedSecondary]), 'crudDebugger.details.dexiePersistence')
  } else {
    await db.business_partners.bulkPut([mergedPrimary, mergedSecondary])
  }
  await syncUpsertEntities(
    'business_partners',
    [mergedPrimary as unknown as SyncEntity, mergedSecondary as unknown as SyncEntity],
    primary.workspaceId,
    trace
  )

  if (secondary.customerFacetId) {
    const customer = await productRow(db.customers, secondary.customerFacetId, secondary.workspaceId)
    if (customer) {
      await syncCustomerFacet({
        ...customer,
        businessPartnerId: primary.id,
        updatedAt: now,
        version: customer.version + 1,
        ...getSyncMetadata(primary.workspaceId, now)
      }, trace, writes)
    }
  }

  if (secondary.supplierFacetId) {
    const supplier = await productRow(db.suppliers, secondary.supplierFacetId, secondary.workspaceId)
    if (supplier) {
      await syncSupplierFacet({
        ...supplier,
        businessPartnerId: primary.id,
        updatedAt: now,
        version: supplier.version + 1,
        ...getSyncMetadata(primary.workspaceId, now)
      }, trace, writes)
    }
  }

  if (secondary.agentFacetId) {
    const agent = await productRow(db.agents, secondary.agentFacetId, secondary.workspaceId)
    if (agent) {
      await syncAgentFacet({
        ...agent,
        businessPartnerId: mergedPrimary.agentFacetId === agent.id ? primary.id : secondary.id,
        status: mergedPrimary.agentFacetId === agent.id && mergedRole === 'agent' ? agent.status : 'inactive',
        updatedAt: now,
        version: agent.version + 1,
        ...getSyncMetadata(primary.workspaceId, now)
      }, trace, writes)
    }
  }

  if (mergedRole !== 'agent') {
    await setAgentFacetInactive(mergedPrimary, undefined, writes)
  }

  const salesOrders = localOrderWorkspace(primary.workspaceId)
    ? await getPartnerSalesOrders(secondary)
    : await db.sales_orders
    .where('workspaceId')
    .equals(primary.workspaceId)
    .and((item) => !item.isDeleted && item.businessPartnerId === secondary.id)
    .toArray()
  const purchaseOrders = localOrderWorkspace(primary.workspaceId)
    ? await getPartnerPurchaseOrders(secondary)
    : await db.purchase_orders
    .where('workspaceId')
    .equals(primary.workspaceId)
    .and((item) => !item.isDeleted && item.businessPartnerId === secondary.id)
    .toArray()
  const loans = localProductWorkspace(primary.workspaceId)
    ? await getPartnerLoans(secondary)
    : await db.loans
    .where('workspaceId')
    .equals(primary.workspaceId)
    .and((item) => !item.isDeleted && item.linkedPartyId === secondary.id)
    .toArray()

  const remapRelatedRecords = async () => {
    await Promise.all(
      salesOrders.map((order) =>
        localOrderWorkspace(primary.workspaceId)
          ? putPartnerRow(db.sales_orders, { ...order, businessPartnerId: primary.id,
            customerId: mergedPrimary.customerFacetId || order.customerId,
            updatedAt: now, version: order.version + 1 }, writes)
          : db.sales_orders.update(order.id, {
          businessPartnerId: primary.id,
          customerId: mergedPrimary.customerFacetId || order.customerId
        })
      )
    )
    await Promise.all(
      purchaseOrders.map((order) =>
        localOrderWorkspace(primary.workspaceId)
          ? putPartnerRow(db.purchase_orders, { ...order, businessPartnerId: primary.id,
            supplierId: mergedPrimary.supplierFacetId || order.supplierId,
            updatedAt: now, version: order.version + 1 }, writes)
          : db.purchase_orders.update(order.id, {
          businessPartnerId: primary.id,
          supplierId: mergedPrimary.supplierFacetId || order.supplierId
        })
      )
    )
    await Promise.all(
      loans.map((loan) =>
        localProductWorkspace(primary.workspaceId)
          ? putPartnerRow(db.loans, { ...loan, linkedPartyId: primary.id, linkedPartyType: 'business_partner',
            updatedAt: now, version: loan.version + 1 }, writes)
          : db.loans.update(loan.id, {
          linkedPartyId: primary.id,
          linkedPartyType: 'business_partner'
        })
      )
    )
  }
  if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerLocalWrite', 'persistence', remapRelatedRecords, 'crudDebugger.details.dexiePersistence')
  } else {
    await remapRelatedRecords()
  }

  await mirrorPartnerToFacets(mergedPrimary, trace, writes)
  if (trace) {
    await trace.measure('crudDebugger.stages.businessPartnerSummary', 'unknown', () => recalculateBusinessPartnerSummary(primary.workspaceId, primary.id), 'crudDebugger.details.businessPartnerSummaryBoundary')
  } else {
    await recalculateBusinessPartnerSummary(primary.workspaceId, primary.id)
  }
  invalidateBusinessPartnerDirectory(primary.workspaceId)
  return mergedPrimary
}

export function mergeBusinessPartners(primaryPartnerId: string, secondaryPartnerId: string): Promise<BusinessPartner> {
  return runPartnerMutation(primaryPartnerId, writes => {
    if (!isCrudDebuggerEnabled()) return mergeBusinessPartnersInternal(primaryPartnerId, secondaryPartnerId, undefined, writes)
    return runCrudOperation({ action: 'update', entityKey: 'businessPartner', entityId: primaryPartnerId }, (trace) => mergeBusinessPartnersInternal(primaryPartnerId, secondaryPartnerId, trace, writes))
  })
}

export function useCustomers(workspaceId: string | undefined) {
  const partners = useBusinessPartners(workspaceId, { roles: ['customer'] }, true)
  return partners.filter((partner) => roleIncludesCustomer(partner.role)).map(partnerToCustomer)
}

export function useSuppliers(workspaceId: string | undefined) {
  const partners = useBusinessPartners(workspaceId, { roles: ['supplier'] }, true)
  return partners.filter((partner) => roleIncludesSupplier(partner.role)).map(partnerToSupplier)
}

function useLocalPartnerProjection(id: string | undefined) {
  const { activeWorkspace, hasCapability } = useWorkspace()
  const { user } = useAuth()
  const workspaceId = activeWorkspace?.id ?? user?.workspaceId
  const enabled = Boolean(workspaceId && localProductWorkspace(workspaceId))
  const query = useQuery({
    queryKey: [...queryKeys.businessPartners.all(workspaceId), 'sqlite-projection', id,
      user?.id, user?.role, hasCapability('businessPartnerGroupPrivacy')],
    queryFn: async () => {
      const partner = await getBusinessPartnerByAnyId(id!, workspaceId)
      if (!partner || partner.workspaceId !== workspaceId) return null
      const current = await productRow(db.business_partners, partner.id, workspaceId)
      return current && !current.isDeleted ? (await readLocalPartnerSummaries(workspaceId!, [current]))[0] : null
    },
    enabled: enabled && Boolean(id), networkMode: 'always',
  })
  return { enabled, partner: query.data }
}

export function useCustomer(customerId: string | undefined) {
  const local = useLocalPartnerProjection(customerId)
  const cached = useLiveQuery(async () => {
    if (local.enabled) return undefined
    if (!customerId) {
      return undefined
    }

    const partner = await getBusinessPartnerByAnyId(customerId)
    if (!partner || !roleIncludesCustomer(partner.role)) {
      return undefined
    }

    return partnerToCustomer(partner)
  }, [customerId, local.enabled])
  return local.enabled ? local.partner && roleIncludesCustomer(local.partner.role) ? partnerToCustomer(local.partner) : undefined : cached
}

export function useSupplier(supplierId: string | undefined) {
  const local = useLocalPartnerProjection(supplierId)
  const cached = useLiveQuery(async () => {
    if (local.enabled) return undefined
    if (!supplierId) {
      return undefined
    }

    const partner = await getBusinessPartnerByAnyId(supplierId)
    if (!partner || !roleIncludesSupplier(partner.role)) {
      return undefined
    }

    return partnerToSupplier(partner)
  }, [supplierId, local.enabled])
  return local.enabled ? local.partner && roleIncludesSupplier(local.partner.role) ? partnerToSupplier(local.partner) : undefined : cached
}

export async function createCustomer(
  workspaceId: string,
  data: Omit<
    Customer,
    | 'id'
    | 'workspaceId'
    | 'createdAt'
    | 'updatedAt'
    | 'syncStatus'
    | 'lastSyncedAt'
    | 'version'
    | 'isDeleted'
    | 'totalOrders'
    | 'totalSpent'
    | 'outstandingBalance'
  >
) {
  const partner = await createBusinessPartner(workspaceId, {
    partnerName: data.partnerName,
    phone: data.phone,
    address: data.address,
    city: data.city,
    defaultCurrency: data.defaultCurrency,
    notes: data.notes,
    role: 'customer',
    creditLimit: data.creditLimit,
    receivableCreditLimit: data.creditLimit
  })

  return partnerToCustomer(partner)
}

export async function createSupplier(
  workspaceId: string,
  data: Omit<
    Supplier,
    | 'id'
    | 'workspaceId'
    | 'createdAt'
    | 'updatedAt'
    | 'syncStatus'
    | 'lastSyncedAt'
    | 'version'
    | 'isDeleted'
    | 'totalPurchases'
    | 'totalSpent'
  >
) {
  const partner = await createBusinessPartner(workspaceId, {
    partnerName: data.partnerName,
    phone: data.phone,
    address: data.address,
    city: data.city,
    defaultCurrency: data.defaultCurrency,
    notes: data.notes,
    role: 'supplier',
    creditLimit: data.creditLimit,
    payableCreditLimit: data.creditLimit
  })

  return partnerToSupplier(partner)
}

export async function updateCustomer(id: string, data: Partial<Customer>) {
  const partner = await updateBusinessPartner(id, {
    partnerName: data.partnerName,
    phone: data.phone,
    address: data.address,
    city: data.city,
    defaultCurrency: data.defaultCurrency,
    notes: data.notes,
    creditLimit: data.creditLimit,
    receivableCreditLimit: data.creditLimit
  })

  return partnerToCustomer(partner)
}

export async function updateSupplier(id: string, data: Partial<Supplier>) {
  const partner = await updateBusinessPartner(id, {
    partnerName: data.partnerName,
    phone: data.phone,
    address: data.address,
    city: data.city,
    defaultCurrency: data.defaultCurrency,
    notes: data.notes,
    creditLimit: data.creditLimit,
    payableCreditLimit: data.creditLimit
  })

  return partnerToSupplier(partner)
}

export async function deleteCustomer(id: string) {
  await deleteBusinessPartner(id)
}

export async function deleteSupplier(id: string) {
  await deleteBusinessPartner(id)
}
