import { sqliteInventoryPositions, sqliteProductReservations } from './productReservationsSqlite'
import { localProductWorkspace, firstProductRow, productRow, productRows, productRowsById } from '@/local-db/productSqlite'
import { awaitStockDependency } from './offlineStockContext'
import { currentStockOperation, usesLocalStockExecution } from './offlineStockContext'
import { needsOfflineStockOperation, runOfflineStockOperation } from './offlineStockOperations'
import { invalidatePartnerSummaries, stripPartnerSummaryFields } from './partnerSummaryState'
import { useEffect, useRef } from 'react'
import Dexie, { type InsertType, type Table } from 'dexie'
import { normalizeStockReservationError } from '@/lib/stockReservationConflict'
import { useLiveQuery } from 'dexie-react-hooks'
import { v5 as uuidv5 } from 'uuid'

import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import {
    canAccessBusinessPartnerFacetInLocalCache,
    canAccessBusinessPartnerInLocalCache,
    getAccessibleBusinessPartnerFacetIdsInLocalCache,
    getAccessibleBusinessPartnerIdsInLocalCache
} from './businessPartnerAccess'
import { roundOrderValue } from '@/lib/orderPrecision'
import { convertCurrencyAmountWithAvailableSnapshot, convertCurrencyAmountWithSnapshot } from '@/lib/orderCurrency'
import { createOrderAdjustment, normalizeOrderAdjustments, type OrderAdjustmentDraft } from '@/lib/orderAdjustments'
import { getActiveBusinessUserId, getActiveBusinessUserRole, isOnline } from '@/lib/network'
import {
    createRemoteOrderSaveConfirmationError,
    ORDER_SAVE_PROGRESS,
    type OrderSaveProgress,
    type OrderSaveProgressStage
} from '@/lib/orderSaveProgress'
import {
    allocatePurchaseCostToBaseInventory,
    getOrderLineFreeBonusInventoryQuantity,
    getOrderLineInventoryQuantity,
    getOrderLinePaidInventoryQuantity,
    getOrderLineUnitFactor
} from '@/lib/orderLineItems'
import { isPositiveQuantity, quantitiesEqual, roundQuantity } from '@/lib/quantity'
import { canBePurchased, isService } from '@/lib/catalogItem'
import { getPartnerSyncWriteRpc, getSupabaseClientForTable, getSupabaseRemoteTableName } from '@/lib/supabaseSchema'
import { isRetriableWebRequestError, normalizeSupabaseActionError, runSupabaseAction } from '@/lib/supabaseRequest'
import { generateId, toCamelCase, toSnakeCase } from '@/lib/utils'
import { getWorkspaceDataMode } from '@/workspace/workspaceMode'
import { isEditableUnpaidReservedSalesOrder } from '@/lib/orderEditability'
import { isCrudDebuggerEnabled, runCrudOperation, type CrudTraceHandle } from '@/dev/crud-debugger/trace'
import { readWorkspaceCache } from '@/workspace/workspaceCache'
import { supabase } from '@/auth/supabase'
import { useViewOwnRecordScope } from '@/permissions/useViewOwnRecordScope'
import { useOptionalWorkspacePermissions } from '@/permissions/workspacePermissionsState'
import { useWorkspace } from '@/workspace'
import { canReturnSalesOrder, SALES_ORDER_RETURN_NOT_ALLOWED } from '@/permissions/salesOrderReturnPermissions'
import type { WorkspacePermissionKey } from '@/permissions/workspacePermissionDefinitions'
import { hasCachedPermissions, readCachedPermissions } from '@/permissions/workspacePermissionCache'
import {
    isSalesOrderPaymentMethodAllowed,
    isSalesOrderStatusAllowed
} from '@/permissions/salesOrderHidePermissions'
import { SALES_ORDER_PERMISSION_STATUSES } from '@/permissions/workspacePermissionDefinitions'
import i18n from '@/i18n/config'

import { db } from './database'
import { allocateLocalOrderNumber, localOrderWorkspace, localOrderRows, readOrderForOperation, scanLocalOrders } from './orderSqlite'
import { useOrderReadState } from './useOrderReadState'
import { hydrateOrderFinancingFromSupabase } from './orderFinancingHydration'
import { invalidateOrdersList } from '@/query/invalidateOrdersList'
import { useLiveCollection } from './liveCollection'
import { assertStaffMinimumSellingPrices, type MinimumSellingPriceCheckItem } from './minimumSellingPrice'
import { serializePartnerSummaryRefresh } from './partnerSummaryRefresh'
import {
    ORDER_AMOUNT_EPSILON,
    addOrderInstallmentDate,
    getOrderBalanceAmount,
    getOrderPaidAmount,
    rebuildOrderInstallmentsFromPayments,
    roundOrderAmount
} from './orderInstallments'
import {
    ensurePartnerFacet,
    getBusinessPartnerByAnyId,
    recalculateBusinessPartnerSummary
} from './businessPartners'
import {
    adjustInventoryQuantity,
    assertInventoryMutationConnectivity,
    getInventoryQuantityForProductStorage,
    hydrateInventoryProductStoragesFromSupabase,
    InventorySnapshotConflictError,
    putInventoryQuantity,
    syncInventoryRowsBestEffort,
    syncProductStockSnapshot
} from './inventory'
import { addToOfflineMutations, fetchTableFromSupabase } from './hooks'
import { resolveReturnStorageId } from './storageUtils'
import { readOrderCatalogProducts, readOrderReturnStockProductIds } from './orderReturnCatalog'
import {
    canAccessOrderForStorageAccess,
    getCurrentStorageAccess,
    redactPurchaseOrderForStorageAccess,
    redactSalesOrderForStorageAccess,
    useStorageAccess
} from './storagePermissions'
import {
    calculateStockBatchUnitCost,
    commitStockBatchAllocations,
    createStockBatch,
    getStockBatchSalePlansForWorkspace,
    hydrateStockBatchesForPurchaseOrder,
    refreshStockBatchesFromSupabase,
    restoreStockBatchAllocations,
    shouldCreatePurchaseCostBatch,
    syncStockBatchesBestEffort,
    splitStockBatchAllocationsForReturn
} from './stockBatches'
import { assertStockDemands } from './stockReservationData'
import type {
    Customer,
    CurrencyCode,
    InstallmentFrequency,
    Inventory,
    InventoryTransaction,
    Loan,
    LoanInstallment,
    LoanPayment,
    UserRole,
    OrderInstallment,
    OrderAdjustment,
    OrderReturn,
    OrderReturnItem,
    OrderPaymentMethod,
    OrderPaymentStatus,
    OrderType,
    PaymentTransaction,
    PurchaseOrder,
    PurchaseOrderStatus,
    Product,
    SalesOrder,
    SalesOrderItem,
    SalesOrderStatus,
    StockBatch,
    StockBatchAllocation,
    Supplier
} from './models'
import { supportsSalesAgentWorkflows } from './models'
import { buildInventoryMovementTransactionId, createInventoryTransaction, hydrateInventoryTransactionsForReferences } from './inventoryTransactions'
import { appendPaymentTransaction, synchronizeOrderPaymentReferences } from './payments'
import { persistLoanAggregateRpcResult } from './loanTransactions'
import { mirrorPaymentAccountTransactionLocally } from './paymentAccounts'
import { fetchAccessibleServiceIds, useServiceAccessIds } from './serviceAccess'

export function isOrderFinancingMethod(method?: OrderPaymentMethod | null): method is 'loan' | 'installments' {
    return method === 'loan' || method === 'installments'
}

/**
 * A simple order loan is originated for the full order value. Its amount
 * entered in the form is posted when the loan is activated, through the same
 * repayment path as every later collection. Installments retain the separate
 * down-payment model.
 */
function isSimpleOrderLoan(order: Pick<SalesOrder | PurchaseOrder, 'paymentMethod'>) {
    return order.paymentMethod === 'loan'
}

/**
 * A draft simple-loan order may carry a planned initial repayment, but it has
 * not created a loan or posted a payment until the order is activated.
 */
export function isDraftOrderLoanRepaymentPending(order: Pick<SalesOrder | PurchaseOrder, 'status' | 'paymentMethod' | 'initialPaymentAmount' | 'linkedLoanId'>) {
    return order.status === 'draft'
        && order.paymentMethod === 'loan'
        && !order.linkedLoanId
        && Number(order.initialPaymentAmount || 0) > ORDER_AMOUNT_EPSILON
}

function isOrderLoanInitialRepaymentTransaction(payment: PaymentTransaction) {
    return payment.metadata?.isOrderLoanInitialRepayment === true
}

type SimpleEntityTableName = 'customers' | 'suppliers'
type OrderTableName = 'sales_orders' | 'purchase_orders'
type OrderInstallmentTableName = 'order_installments'
type SyncableTableName = SimpleEntityTableName
    | OrderTableName
    | OrderInstallmentTableName
    | 'products'
    | 'payment_transactions'
    | 'loans'
    | 'loan_installments'
    | 'loan_payments'
    | 'order_returns'
    | 'order_return_items'

async function reconcileSalesOrderCommissionBestEffort(
    workspaceId: string,
    orderId: string,
    createdBy?: string | null
) {
    if (!hasCachedSalesAgentCommissionFeature(workspaceId)) return
    try {
        const { reconcileSalesOrderCommission } = await awaitStockDependency(import('./agentCommissions'))
        await reconcileSalesOrderCommission(workspaceId, orderId, createdBy)
    } catch (error) {
        console.error('[Orders] Failed to reconcile optional sales-agent commission:', error)
    }
}

async function reverseSalesOrderCommissionForReturnBestEffort(
    workspaceId: string,
    orderReturnId: string,
    createdBy?: string | null
) {
    if (!hasCachedSalesAgentCommissionFeature(workspaceId)) return
    try {
        const { reverseCommissionForOrderReturn } = await awaitStockDependency(import('./agentCommissions'))
        await reverseCommissionForOrderReturn(workspaceId, orderReturnId, createdBy)
    } catch (error) {
        console.error('[Orders] Failed to reconcile optional returned-order commission:', error)
    }
}

const PURCHASE_BATCH_UUID_NAMESPACE = '82244d4d-29dd-55b5-a907-50f74e8b49bb'
const PURCHASE_RECEIPT_TRANSACTION_UUID_NAMESPACE = '7ca4197b-c139-56f9-9f87-6c476901f09e'
const SALES_ORDER_INVENTORY_OPERATION_UUID_NAMESPACE = '29a34eb1-80c0-5cf9-8bc1-0bbb71fd718b'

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

type CreateOrderInput<TOrder extends SalesOrder | PurchaseOrder> = Omit<
    TOrder,
    'id' | 'workspaceId' | 'createdAt' | 'updatedAt' | 'syncStatus' | 'lastSyncedAt' | 'version' | 'isDeleted' | 'isArchived' | 'orderNumber'
> & {
    /**
     * The timestamp captured when the order form was opened. It is optional
     * so all existing callers continue to default to the save timestamp.
     */
    createdAt?: string
}

export type OrderFormSaveOptions = {
    /** Receives every real persistence stage for the order form progress toast. */
    onProgress?: (progress: OrderSaveProgress) => void
    /** Prevents Cloud and Hybrid forms from treating an offline queue as a successful save. */
    requireRemoteConfirmation?: boolean
    /** @deprecated Cloud/Hybrid saves now always invalidate server summaries after persistence. */
    deferSummaryRefresh?: boolean
    /** Stable client identity makes a retried create an upsert of the same order. */
    orderId?: string
    /** Stable client identity prevents a retry from duplicating the first payment. */
    initialPaymentTransactionId?: string
    /** Stable retry identity for an atomic pending financed order edit. */
    financingOperationId?: string
    /** Current user's role for Local-mode validation; Supabase re-reads it in Cloud/Hybrid. */
    actingUserRole?: UserRole
    /** Optional prices already converted to each product's selling-price currency. */
    minimumPriceValidationItems?: MinimumSellingPriceCheckItem[]
    /** Development-only trace propagated through the shared order persistence path. */
    trace?: CrudTraceHandle
}

async function runSalesOrderCrud<T>(
    action: 'create' | 'read' | 'update' | 'delete',
    execute: (trace: CrudTraceHandle | undefined) => Promise<T>,
    workspaceId?: string,
    entityId?: string,
    parentTrace?: CrudTraceHandle
) {
    const scope = workspaceId ?? (entityId ? (await readOrderForOperation('sales_orders', entityId))?.workspaceId : undefined)
    if (action !== 'read' && scope && await needsOfflineStockOperation(scope)) {
        return runOfflineStockOperation(scope, 'sales_order', () => execute(parentTrace))
    }
    if (parentTrace) return execute(parentTrace)
    if (!isCrudDebuggerEnabled()) return execute(undefined)
    return runCrudOperation({ action, entityKey: 'salesOrder', workspaceId, entityId }, execute)
}

function measureSalesOrderStage<T>(
    trace: CrudTraceHandle | undefined,
    labelKey: string,
    layer: 'interaction' | 'application' | 'data' | 'network' | 'persistence' | 'response' | 'unknown',
    work: () => Promise<T> | T,
    detailsKey?: string
) {
    return trace ? trace.measure(labelKey, layer, work, detailsKey) : work()
}

async function assertSalesOrderMinimumPrices(
    order: Pick<SalesOrder, 'workspaceId' | 'items' | 'exchangeRates'>,
    options?: Pick<OrderFormSaveOptions, 'actingUserRole' | 'minimumPriceValidationItems'>,
    catalog?: ReadonlyMap<string, Product>
) {
    const productIds = Array.from(new Set(order.items.map((item) => item.productId)))
    const products = catalog || options?.minimumPriceValidationItems
        ? []
        : await productRowsById(db.products, productIds, order.workspaceId)
    const productMap = catalog ?? new Map(products.filter((product): product is Product => !!product).map((product) => [product.id, product]))
    const items = options?.minimumPriceValidationItems ?? order.items.map((item) => {
        const product = productMap.get(item.productId)
        if (!product) return null
        const effectiveSellingPrice = item.originalCurrency === product.currency
            ? item.originalUnitPrice
            : convertCurrencyAmountWithAvailableSnapshot(
                item.originalUnitPrice,
                item.originalCurrency,
                product.currency,
                order.exchangeRates
            )
        if (effectiveSellingPrice == null) {
            if (product.minimumSellingPrice != null && options?.actingUserRole === 'staff') {
                throw new Error(i18n.t('products.minimumSellingPrice.currencyUnavailable', {
                    productName: product.name,
                    defaultValue: 'Could not verify the selling currency for {{productName}}. Refresh exchange rates and try again.'
                }))
            }
            return null
        }
        return {
            productId: item.productId,
            effectiveSellingPrice,
            unitFactor: item.unitFactor ?? 1,
            minimumSellingPrice: item.minimumSellingPriceSnapshot ?? null,
            sellingUomId: item.uomId ?? null,
            currency: product.currency
        }
    })
    await assertStaffMinimumSellingPrices({
        workspaceId: order.workspaceId,
        actingUserRole: options?.actingUserRole,
        items: items.filter((item): item is MinimumSellingPriceCheckItem => item !== null)
    })
}

function reportOrderSaveProgress(options: OrderFormSaveOptions | undefined, stage: OrderSaveProgressStage) {
    options?.onProgress?.(ORDER_SAVE_PROGRESS[stage])
}

type OrderWithApproval = Pick<
    SalesOrder | PurchaseOrder,
    'approvalStatus' | 'approvalRequestedAt' | 'approvalRequestedBy' | 'approvalReviewedAt' | 'approvalReviewedBy'
>

function shouldUseCloudBusinessData(workspaceId?: string | null) {
    return !!workspaceId && !usesLocalStockExecution(workspaceId)
}

async function assertNoPendingFinancedOrderCancellation(workspaceId: string, orderId: string) {
    if (!shouldUseCloudBusinessData(workspaceId)) return
    const cancellation = await awaitStockDependency(import('./orderCancellation'))
    await cancellation.assertNoPendingFinancedOrderCancellation(workspaceId, orderId)
}

function roundAmount(amount: number, _currency: CurrencyCode) {
    return roundOrderValue(amount)
}

async function runMutation<T>(label: string, promiseFactory: () => PromiseLike<T>): Promise<T> {
    return runSupabaseAction(label, promiseFactory)
}

type SalesOrderHidePermissionCheck = {
    paymentMethod?: string | null
    status?: string | null
}

async function getActiveSalesOrderHidePermissionKeys(workspaceId: string, actorId: string) {
    if (shouldUseCloudBusinessData(workspaceId)) {
        if (isOnline(workspaceId)) {
            const { data, error } = await runMutation('orders.salesOrderHidePermissions.fetch', () =>
                supabase
                    .from('workspace_permissions')
                    .select('key')
                    .eq('workspace_id', workspaceId)
                    .eq('user_uuid', actorId)
            )
            if (error) {
                throw new Error('sales_order_permissions_unavailable')
            }
            return new Set((data ?? []).map((row) => row.key))
        }

        // An absent cache cannot distinguish a legacy unrestricted member
        // from one whose restrictions have not been synchronized yet.
        if (!hasCachedPermissions(workspaceId, actorId)) {
            throw new Error('sales_order_permissions_unavailable')
        }
    }

    const localRows = await db.workspace_permissions
        .where('[workspaceId+userUuid]')
        .equals([workspaceId, actorId])
        .toArray()
    const cachedKeys = readCachedPermissions(workspaceId, actorId)
    return new Set([
        ...localRows.map((row) => row.key),
        ...cachedKeys
    ])
}

async function assertSalesOrderHidePermissions(
    workspaceId: string,
    requested: SalesOrderHidePermissionCheck
) {
    const actorId = getActiveBusinessUserId()
    if (!actorId || getActiveBusinessUserRole(workspaceId) !== 'staff') return

    const permissionKeys = await getActiveSalesOrderHidePermissionKeys(workspaceId, actorId)
    if (requested.paymentMethod !== undefined
        && !isSalesOrderPaymentMethodAllowed(requested.paymentMethod, permissionKeys)) {
        throw new Error('sales_order_payment_method_not_allowed')
    }
    if (requested.status != null
        && (SALES_ORDER_PERMISSION_STATUSES as readonly string[]).includes(requested.status)
        && !isSalesOrderStatusAllowed(requested.status, permissionKeys)) {
        throw new Error('sales_order_status_advancement_not_allowed')
    }
}

function getSyncMetadata(workspaceId: string, timestamp: string) {
    if (currentStockOperation(workspaceId)) return { syncStatus: 'pending' as const, lastSyncedAt: null }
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

export function sanitizeSyncPayload(
    tableName: SyncableTableName,
    entity: Record<string, unknown>,
    options: { omitFields?: readonly string[] } = {}
) {
    const payload = { ...entity }
    delete payload.syncStatus
    delete payload.lastSyncedAt

    if (tableName === 'sales_orders' || tableName === 'purchase_orders') {
        // A client upgraded from an older release may still have this retired
        // field in IndexedDB. Do not let it recreate the removed column.
        delete payload.partnerBalanceSnapshot
        delete payload.partner_balance_snapshot
    }

    if (tableName === 'sales_orders') {
        // Sales orders use sourceStorageId. destinationStorageId belongs to
        // purchase orders and can survive in stale local rows or queued data.
        delete payload.destinationStorageId
        delete payload.destination_storage_id
        // The remote sales_orders constraint only accepts manual or marketplace.
        // Normalize the short-lived social value from older local clients.
        if (payload.sourceChannel === 'social') payload.sourceChannel = 'manual'
        if (payload.source_channel === 'social') payload.source_channel = 'manual'
    }

    if (tableName === 'purchase_orders') {
        // Purchase orders use destinationStorageId. A stale or accidentally
        // copied sales-order sourceStorageId must never reach the PO table.
        delete payload.sourceStorageId
        delete payload.source_storage_id
    }

    const snakePayload = Object.fromEntries(
        Object.entries(payload).map(([key, value]) => [key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), value])
    )
    stripPartnerSummaryFields(tableName, snakePayload)

    for (const field of options.omitFields ?? []) {
        const snakeField = field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
        delete snakePayload[snakeField]
    }

    if (tableName === 'products') {
        // skuKey is a Dexie-only lookup field used for local duplicate-SKU checks.
        // It must never be sent to the products table.
        delete snakePayload.sku_key
        // Product stock is a derived snapshot of inventory, never an
        // independently synced value.
        delete snakePayload.quantity
        delete snakePayload.storage_id
        delete snakePayload.storage_name
    }

    if (tableName === 'customers' || tableName === 'suppliers') {
        delete snakePayload.is_locked
        // `partner_name` is the canonical identity. These retired fields may
        // survive in a local cache from an older app version, but must never
        // become part of a facet-summary sync.
        delete snakePayload.name
        delete snakePayload.contact_name
        delete snakePayload.email
        delete snakePayload.country
    }

    return snakePayload
}

async function markEntitiesSynced(tableName: SyncableTableName, ids: string[]) {
    const syncedAt = new Date().toISOString()
    const table = (db as unknown as Record<string, { update: (id: string, changes: Record<string, unknown>) => Promise<number> }>)[tableName]
    await Promise.all(ids.map((id) => table.update(id, { syncStatus: 'synced', lastSyncedAt: syncedAt })))
}

async function queueOfflineUpserts(
    tableName: SyncableTableName,
    entities: Array<{ id: string; version: number } & Record<string, unknown>>,
    workspaceId: string,
    options: Pick<SyncUpsertOptions, 'omitFields'> = {}
) {
    const queuedEntities = tableName === 'sales_orders'
        ? entities.map((entity) => entity.sourceChannel === 'social' || entity.source_channel === 'social'
            ? { ...entity, sourceChannel: 'manual', source_channel: 'manual' }
            : entity)
        : entities

    await Promise.all(queuedEntities.map((entity) =>
        addToOfflineMutations(
            tableName,
            entity.id,
            entity.version > 1 ? 'update' : 'create',
            entity,
            workspaceId,
            options
        )
    ))
}

type SyncUpsertOptions = {
    /**
     * Payment settlements must not appear successful when their linked order
     * is rejected by the server. Non-retriable errors are surfaced to the
     * caller so it can reverse the payment instead of silently queueing an
     * impossible order mutation.
     */
    throwOnNonRetriableError?: boolean
    /** Atomic workflows cannot continue after any failed prerequisite write. */
    throwOnError?: boolean
    /** The caller must wait for remote order and payment-reference acknowledgement. */
    requireRemoteConfirmation?: boolean
    /** New drafts with no initial payment have no payment references to repair. Retries must still repair them. */
    skipOrderPaymentReferenceSync?: boolean
    /** Fields intentionally kept server-authoritative during narrow updates. */
    omitFields?: readonly string[]
    /** Avoid returning immutable order lines when the local snapshot is already acknowledged. */
    includeRemoteOrderItems?: boolean
    /** Optional trace propagated only for a user-initiated sales order operation. */
    trace?: CrudTraceHandle
}

async function syncUpsertEntities(
    tableName: SyncableTableName,
    entities: Array<{ id: string; version: number } & Record<string, unknown>>,
    workspaceId: string,
    options: SyncUpsertOptions = {}
) {
    if (!entities.length || !shouldUseCloudBusinessData(workspaceId)) {
        return
    }

    if (!isOnline(workspaceId)) {
        if (options.requireRemoteConfirmation) {
            throw createRemoteOrderSaveConfirmationError()
        }
        await measureSalesOrderStage(
            options.trace,
            'crudDebugger.stages.salesOrderOfflineQueue',
            'data',
            () => queueOfflineUpserts(tableName, entities, workspaceId, options),
            'crudDebugger.details.queuedForSync'
        )
        options.trace?.addPendingStage('crudDebugger.stages.remoteSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
        return
    }

    try {
        const client = getSupabaseClientForTable(tableName)
        const payload = entities.map((entity) => sanitizeSyncPayload(tableName, entity, options))
        const partnerSyncWriteRpc = getPartnerSyncWriteRpc(tableName)

        if (partnerSyncWriteRpc) {
            await measureSalesOrderStage(options.trace, 'crudDebugger.stages.salesOrderRemote', 'network', async () => {
                for (const entity of payload) {
                    const { error } = await runMutation(`${tableName}.sync`, () => client.rpc(partnerSyncWriteRpc, {
                        p_operation: 'upsert',
                        p_entity_id: entity.id,
                        p_workspace_id: workspaceId,
                        p_payload: entity
                    }))
                    if (error) throw error
                }
            }, 'crudDebugger.details.salesOrderRemoteRoundTrip')

            await measureSalesOrderStage(
                options.trace,
                'crudDebugger.stages.salesOrderResponse',
                'response',
                () => markEntitiesSynced(tableName, entities.map((entity) => entity.id))
            )
            return
        }

        const shouldReceiveOrderNumber = tableName === 'sales_orders' || tableName === 'purchase_orders'
        const request = async () => shouldReceiveOrderNumber
            ? runMutation(`${tableName}.sync`, () => client.from(tableName).upsert(payload).select(
                options.includeRemoteOrderItems === false ? 'id, order_number' : 'id, order_number, items'
            ))
            : runMutation(`${tableName}.sync`, () => client.from(tableName).upsert(payload))
        const result = await measureSalesOrderStage(
            options.trace,
            'crudDebugger.stages.salesOrderRemote',
            'network',
            request,
            'crudDebugger.details.salesOrderRemoteRoundTrip'
        )
        const { error } = result
        if (error) {
            throw error
        }

        if (!shouldReceiveOrderNumber) {
            await measureSalesOrderStage(
                options.trace,
                'crudDebugger.stages.salesOrderResponse',
                'response',
                () => markEntitiesSynced(tableName, entities.map((entity) => entity.id))
            )
            return
        }

        const orderNumbers = new Map<string, string>()
        const orderItems = new Map<string, unknown[]>()
        const rows = Array.isArray(result.data) ? result.data : []
        for (const row of rows) {
            if (!row || typeof row !== 'object') continue
            const remoteOrder = row as { id?: unknown; order_number?: unknown; items?: unknown }
            if (typeof remoteOrder.id === 'string' && typeof remoteOrder.order_number === 'string') {
                orderNumbers.set(remoteOrder.id, remoteOrder.order_number)
            }
            if (options.includeRemoteOrderItems !== false && typeof remoteOrder.id === 'string' && Array.isArray(remoteOrder.items)) {
                orderItems.set(remoteOrder.id, remoteOrder.items)
            }
        }

        await measureSalesOrderStage(options.trace, 'crudDebugger.stages.salesOrderResponse', 'response', async () => {
            const syncedAt = new Date().toISOString()
            const table = (db as unknown as Record<OrderTableName, {
                update: (id: string, changes: Record<string, unknown>) => Promise<number>
            }>)[tableName as OrderTableName]
            await Promise.all(entities.map(async (entity) => {
                const orderNumber = orderNumbers.get(entity.id)
                const items = orderItems.get(entity.id)
                if (options.requireRemoteConfirmation && !orderNumber) {
                    throw createRemoteOrderSaveConfirmationError()
                }
                await table.update(entity.id, {
                    ...(orderNumber ? { orderNumber } : {}),
                    // The server response is authoritative even when the update
                    // intentionally omitted this field from the request.
                    ...(items ? { items } : {}),
                    syncStatus: 'synced',
                    lastSyncedAt: syncedAt
                })
            }))
        }, 'crudDebugger.details.salesOrderAtomicResponse')
        if (!options.skipOrderPaymentReferenceSync) {
            await measureSalesOrderStage(options.trace, 'crudDebugger.stages.salesOrderPaymentReferences', 'response', () =>
                Promise.all(entities.map((entity) => synchronizeOrderPaymentReferences(
                    workspaceId,
                    tableName === 'sales_orders' ? 'sales' : 'purchase',
                    entity.id,
                    orderNumbers.get(entity.id),
                    { requireRemoteConfirmation: options.requireRemoteConfirmation }
                )))
            )
        }
    } catch (error) {
        console.error(`[Orders] Failed to sync ${tableName}:`, error)
        const reservationError = normalizeStockReservationError(error)
        if (reservationError) throw reservationError

        if (options.requireRemoteConfirmation) {
            throw createRemoteOrderSaveConfirmationError(error)
        }

        if (options.throwOnError
            || (options.throwOnNonRetriableError && !isRetriableWebRequestError(error))) {
            throw normalizeSupabaseActionError(error)
        }

        await measureSalesOrderStage(
            options.trace,
            'crudDebugger.stages.salesOrderOfflineQueue',
            'data',
            () => queueOfflineUpserts(tableName, entities, workspaceId, options),
            'crudDebugger.details.queuedForSync'
        )
        options.trace?.addPendingStage('crudDebugger.stages.remoteSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
    }
}

async function syncSoftDelete(
    tableName: SimpleEntityTableName | OrderTableName | OrderInstallmentTableName,
    entityId: string,
    workspaceId: string,
    trace?: CrudTraceHandle
) {
    if (!shouldUseCloudBusinessData(workspaceId)) {
        return
    }

    if (!isOnline(workspaceId)) {
        await addToOfflineMutations(tableName, entityId, 'delete', { id: entityId }, workspaceId)
        trace?.addPendingStage('crudDebugger.stages.remoteSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
        return
    }

    try {
        const client = getSupabaseClientForTable(tableName)
        const partnerSyncWriteRpc = getPartnerSyncWriteRpc(tableName)
        const { error } = await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderRemote', 'network', () => runMutation(`${tableName}.delete`, () => partnerSyncWriteRpc
            ? client.rpc(partnerSyncWriteRpc, {
                p_operation: 'soft_delete',
                p_entity_id: entityId,
                p_workspace_id: workspaceId,
                p_payload: { id: entityId }
            })
            : client
                .from(tableName)
                .update({ is_deleted: true, updated_at: new Date().toISOString() })
                .eq('id', entityId)
        ), 'crudDebugger.details.salesOrderRemoteRoundTrip')
        if (error) {
            throw error
        }

        await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderResponse', 'response', () => markEntitiesSynced(tableName, [entityId]))
    } catch (error) {
        console.error(`[Orders] Failed to delete ${tableName}:`, error)
        await addToOfflineMutations(tableName, entityId, 'delete', { id: entityId }, workspaceId)
        trace?.addPendingStage('crudDebugger.stages.remoteSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
    }
}

export { setOrderArchived } from './orderArchiving'

export function isOrderApprovalRequested(order: OrderWithApproval) {
    return order.approvalStatus === 'requested'
}

function buildApprovalReviewPatch<T extends SalesOrder | PurchaseOrder>(
    existing: T,
    reviewedBy?: string | null
): Pick<T, 'approvalStatus' | 'approvalReviewedBy' | 'approvalReviewedAt' | 'updatedAt' | 'version' | 'syncStatus' | 'lastSyncedAt'> {
    const now = new Date().toISOString()
    return {
        approvalStatus: 'approved',
        approvalReviewedBy: reviewedBy ?? null,
        approvalReviewedAt: now,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    } as Pick<T, 'approvalStatus' | 'approvalReviewedBy' | 'approvalReviewedAt' | 'updatedAt' | 'version' | 'syncStatus' | 'lastSyncedAt'>
}

async function generateLocalDocumentNumber(tableName: OrderTableName, workspaceId: string) {
    const prefix = tableName === 'sales_orders' ? 'SO' : 'PO'
    const year = new Date().getFullYear()
    const rows = await (db as unknown as Record<OrderTableName, { where: (index: string) => { equals: (value: string) => { toArray: () => Promise<Array<{ createdAt: string }>> } } }>)[tableName]
        .where('workspaceId')
        .equals(workspaceId)
        .toArray()
    const sequence = rows.filter((row) => row.createdAt.startsWith(`${year}-`)).length + 1
    return `${prefix}-${year}-${String(sequence).padStart(5, '0')}`
}

async function getInitialOrderNumber(tableName: OrderTableName, workspaceId: string) {
    if (!shouldUseCloudBusinessData(workspaceId)) {
        if (localOrderWorkspace(workspaceId)) return allocateLocalOrderNumber(tableName, workspaceId)
        return generateLocalDocumentNumber(tableName, workspaceId)
    }

    const prefix = tableName === 'sales_orders' ? 'SO' : 'PO'
    // The database replaces this on insert with the atomic, workspace-wide
    // number. A non-numeric placeholder prevents offline caches from posing as
    // an authoritative sequence before they can sync.
    return `${prefix}-PENDING-${generateId().toUpperCase()}`
}

export function recalculateCustomerSummary(workspaceId: string, customerId: string, options?: { ensureSync?: boolean }) {
    if (localOrderWorkspace(workspaceId)) return db.customers.get(customerId)
    if (shouldUseCloudBusinessData(workspaceId)) {
        invalidatePartnerSummaries(workspaceId)
        return db.customers.get(customerId)
    }
    return serializePartnerSummaryRefresh('customers', workspaceId, customerId, () =>
        calculateCustomerSummary(workspaceId, customerId, options)
    )
}

async function calculateCustomerSummary(workspaceId: string, customerId: string, options?: { ensureSync?: boolean }) {
    const customer = await db.customers.get(customerId)
    if (options?.ensureSync && (!customer || customer.workspaceId !== workspaceId)) {
        throw new Error('Customer summary source is not available in this workspace yet')
    }
    if (!customer || customer.isDeleted || customer.workspaceId !== workspaceId) {
        return customer
    }

    const orders = localOrderWorkspace(workspaceId)
        ? await (async () => {
            const rows: SalesOrder[] = []
            for await (const row of scanLocalOrders('sales_orders', workspaceId, undefined, undefined, { field: 'customerId', value: customerId })) rows.push(row as SalesOrder)
            return rows.filter(row => !row.isDeleted)
        })()
        : await db.sales_orders
        .where('customerId')
        .equals(customerId)
        .and((item) => !item.isDeleted)
        .toArray()

    const activeOrders = orders.filter((order) => order.status !== 'cancelled')
    const totalOrders = activeOrders.length
    const totalSpent = roundAmount(
        activeOrders
            .filter((order) => order.status === 'completed')
            .reduce(
                (sum, order) => sum + convertCurrencyAmountWithSnapshot(order.total, order.currency, customer.defaultCurrency, order.exchangeRates),
                0
            ),
        customer.defaultCurrency
    )
    const outstandingBalance = roundAmount(
        activeOrders
            .filter((order) =>
                (order.status === 'pending' || order.status === 'completed')
                && getOrderBalanceAmount(order) > 0
            )
            .reduce(
                (sum, order) => sum + convertCurrencyAmountWithSnapshot(
                    getOrderBalanceAmount(order),
                    order.currency,
                    customer.defaultCurrency,
                    order.exchangeRates
                ),
                0
            ),
        customer.defaultCurrency
    )

    if (
        customer.totalOrders === totalOrders
        && customer.totalSpent === totalSpent
        && customer.outstandingBalance === outstandingBalance
    ) {
        if (options?.ensureSync) {
            await syncUpsertEntities('customers', [customer as unknown as Record<string, unknown> & { id: string; version: number }], workspaceId)
        }
        return customer
    }

    const now = new Date().toISOString()
    const updated: Customer = {
        ...customer,
        totalOrders,
        totalSpent,
        outstandingBalance,
        updatedAt: now,
        version: customer.version + 1,
        ...getSyncMetadata(workspaceId, now)
    }

    await db.customers.put(updated)
    await syncUpsertEntities('customers', [updated as unknown as Record<string, unknown> & { id: string; version: number }], workspaceId)
    return updated
}

export async function recalculateSupplierSummary(workspaceId: string, supplierId: string) {
    if (localOrderWorkspace(workspaceId)) return db.suppliers.get(supplierId)
    if (shouldUseCloudBusinessData(workspaceId)) {
        invalidatePartnerSummaries(workspaceId)
        return db.suppliers.get(supplierId)
    }
    const supplier = await db.suppliers.get(supplierId)
    if (!supplier || supplier.isDeleted) {
        return supplier
    }

    const orders = localOrderWorkspace(workspaceId)
        ? await (async () => {
            const rows: PurchaseOrder[] = []
            for await (const row of scanLocalOrders('purchase_orders', workspaceId, undefined, undefined, { field: 'supplierId', value: supplierId })) rows.push(row as PurchaseOrder)
            return rows.filter(row => !row.isDeleted)
        })()
        : await db.purchase_orders
        .where('supplierId')
        .equals(supplierId)
        .and((item) => !item.isDeleted)
        .toArray()

    const activeOrders = orders.filter((order) => order.status !== 'cancelled')
    const purchaseOrderSpent = activeOrders
        .filter((order) => order.status === 'received' || order.status === 'completed')
        .reduce(
            (sum, order) => sum + convertCurrencyAmountWithSnapshot(order.total, order.currency, supplier.defaultCurrency, order.exchangeRates),
            0
        )
    const totalPurchases = activeOrders.length
    const totalSpent = roundAmount(
        purchaseOrderSpent,
        supplier.defaultCurrency
    )

    if (supplier.totalPurchases === totalPurchases && supplier.totalSpent === totalSpent) {
        return supplier
    }

    const now = new Date().toISOString()
    const updated: Supplier = {
        ...supplier,
        totalPurchases,
        totalSpent,
        updatedAt: now,
        version: supplier.version + 1,
        ...getSyncMetadata(workspaceId, now)
    }

    await db.suppliers.put(updated)
    await syncUpsertEntities('suppliers', [updated as unknown as Record<string, unknown> & { id: string; version: number }], workspaceId)
    return updated
}

export async function recalculateAllSupplierSummaries(workspaceId: string) {
    if (localOrderWorkspace(workspaceId)) return
    const suppliers = await db.suppliers
        .where('workspaceId')
        .equals(workspaceId)
        .and((item) => !item.isDeleted)
        .toArray()

    await Promise.all(suppliers.map((supplier) => recalculateSupplierSummary(workspaceId, supplier.id)))
}

async function resolveCustomerBusinessPartner(customerId?: string | null, businessPartnerId?: string | null) {
    const directPartnerId = typeof businessPartnerId === 'string' && businessPartnerId.trim().length > 0
        ? businessPartnerId.trim()
        : typeof customerId === 'string'
            ? customerId.trim()
            : ''
    if (directPartnerId) {
        const partner = await getBusinessPartnerByAnyId(directPartnerId)
        if (partner && !partner.isDeleted && !partner.mergedIntoBusinessPartnerId) {
            return partner
        }
    }

    const facetId = typeof customerId === 'string' ? customerId.trim() : ''
    if (!facetId) {
        return undefined
    }

    const customer = await db.customers.get(facetId)
    if (customer?.businessPartnerId) {
        const partner = await getBusinessPartnerByAnyId(customer.businessPartnerId)
        if (partner && !partner.isDeleted && !partner.mergedIntoBusinessPartnerId) {
            return partner
        }
    }

    return undefined
}

async function resolveSupplierBusinessPartner(supplierId?: string | null, businessPartnerId?: string | null) {
    const directPartnerId = typeof businessPartnerId === 'string' && businessPartnerId.trim().length > 0
        ? businessPartnerId.trim()
        : typeof supplierId === 'string'
            ? supplierId.trim()
            : ''
    if (directPartnerId) {
        const partner = await getBusinessPartnerByAnyId(directPartnerId)
        if (partner && !partner.isDeleted && !partner.mergedIntoBusinessPartnerId) {
            return partner
        }
    }

    const facetId = typeof supplierId === 'string' ? supplierId.trim() : ''
    if (!facetId) {
        return undefined
    }

    const supplier = await db.suppliers.get(facetId)
    if (supplier?.businessPartnerId) {
        const partner = await getBusinessPartnerByAnyId(supplier.businessPartnerId)
        if (partner && !partner.isDeleted && !partner.mergedIntoBusinessPartnerId) {
            return partner
        }
    }

    return undefined
}

async function normalizeSalesOrderCounterparty(
    data: Pick<SalesOrder, 'businessPartnerId' | 'customerId' | 'customerName'>
) {
    const partner = await resolveCustomerBusinessPartner(data.customerId, data.businessPartnerId)
    if (!partner) {
        throw new Error('Customer not found')
    }

    const customerFacet = await ensurePartnerFacet(partner.id, 'customer')
    return {
        businessPartnerId: partner.id,
        customerId: customerFacet.id,
        customerName: data.customerName || partner.partnerName
    }
}

async function normalizePurchaseOrderCounterparty(
    data: Pick<PurchaseOrder, 'businessPartnerId' | 'supplierId' | 'supplierName'>
) {
    const partner = await resolveSupplierBusinessPartner(data.supplierId, data.businessPartnerId)
    if (!partner) {
        throw new Error('Supplier not found')
    }

    const supplierFacet = await ensurePartnerFacet(partner.id, 'supplier')
    return {
        businessPartnerId: partner.id,
        supplierId: supplierFacet.id,
        supplierName: data.supplierName || partner.partnerName
    }
}

async function recalculateCustomerAndPartnerSummaries(workspaceId: string, customerId?: string | null, businessPartnerId?: string | null) {
    if (localOrderWorkspace(workspaceId)) return
    const tasks: Array<Promise<unknown>> = []
    if (customerId) {
        tasks.push(recalculateCustomerSummary(workspaceId, customerId))
    }
    if (businessPartnerId) {
        tasks.push(recalculateBusinessPartnerSummary(workspaceId, businessPartnerId))
    }
    await Promise.all(tasks)
}

async function refreshSavedSalesOrderSummaries(orders: SalesOrder[], _options?: OrderFormSaveOptions) {
    if (orders.every(order => localOrderWorkspace(order.workspaceId))) return
    const counterparties = new Map(orders.map((order) => [
        `${order.workspaceId}:${order.customerId}:${order.businessPartnerId || ''}`,
        order
    ]))
    await Promise.all(Array.from(counterparties.values()).map((order) =>
        recalculateCustomerAndPartnerSummaries(order.workspaceId, order.customerId, order.businessPartnerId)
    ))
}

async function recalculateSupplierAndPartnerSummaries(workspaceId: string, supplierId?: string | null, businessPartnerId?: string | null) {
    if (localOrderWorkspace(workspaceId)) return
    const tasks: Array<Promise<unknown>> = []
    if (supplierId) {
        tasks.push(recalculateSupplierSummary(workspaceId, supplierId))
    }
    if (businessPartnerId) {
        tasks.push(recalculateBusinessPartnerSummary(workspaceId, businessPartnerId))
    }
    await Promise.all(tasks)
}

function buildBaseEntity<T extends Record<string, unknown>>(
    workspaceId: string,
    data: T,
    options?: Pick<OrderFormSaveOptions, 'orderId'>
): T & BaseEntityPayload {
    const now = new Date().toISOString()
    const requestedCreatedAt = typeof data.createdAt === 'string' ? new Date(data.createdAt) : null
    const createdAt = requestedCreatedAt && !Number.isNaN(requestedCreatedAt.valueOf())
        ? requestedCreatedAt.toISOString()
        : now

    return {
        ...data,
        id: options?.orderId ?? generateId(),
        workspaceId,
        createdAt,
        updatedAt: now,
        version: 1,
        isDeleted: false,
        isArchived: false,
        isLocked: false,
        ...getSyncMetadata(workspaceId, now)
    }
}

export function useCustomerSalesOrders(customerId: string | undefined, workspaceId: string | undefined) {
    const online = useNetworkStatus()

    const orders = useLiveQuery(
        async () => {
            if (!customerId) return []
            const partner = await resolveCustomerBusinessPartner(customerId, customerId)
            const rows = await db.sales_orders
                .where('workspaceId')
                .equals(workspaceId || '')
                .and((item) => {
                    if (item.isDeleted) {
                        return false
                    }

                    if (!partner) {
                        return item.customerId === customerId
                    }

                    return item.businessPartnerId === partner.id
                        || item.customerId === customerId
                        || Boolean(partner.customerFacetId && item.customerId === partner.customerFacetId)
                })
                .toArray()
            return rows.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        },
        [customerId, workspaceId]
    )

    useEffect(() => {
        if (online && workspaceId && shouldUseCloudBusinessData(workspaceId)) {
            fetchTableFromSupabase('sales_orders', db.sales_orders, workspaceId)
        }
    }, [online, workspaceId])

    return orders ?? []
}


export function useSupplierPurchaseOrders(supplierId: string | undefined, workspaceId: string | undefined) {
    const online = useNetworkStatus()

    const orders = useLiveQuery(
        async () => {
            if (!supplierId) return []
            const partner = await resolveSupplierBusinessPartner(supplierId, supplierId)
            const rows = await db.purchase_orders
                .where('workspaceId')
                .equals(workspaceId || '')
                .and((item) => {
                    if (item.isDeleted) {
                        return false
                    }

                    if (!partner) {
                        return item.supplierId === supplierId
                    }

                    return item.businessPartnerId === partner.id
                        || item.supplierId === supplierId
                        || Boolean(partner.supplierFacetId && item.supplierId === partner.supplierFacetId)
                })
                .toArray()
            return rows.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        },
        [supplierId, workspaceId]
    )

    useEffect(() => {
        if (online && workspaceId && shouldUseCloudBusinessData(workspaceId)) {
            fetchTableFromSupabase('purchase_orders', db.purchase_orders, workspaceId)
        }
    }, [online, workspaceId])

    return orders ?? []
}


function buildInventoryReservationKey(productId: string, storageId: string) {
    return `${productId}:${storageId}`
}

function resolveSalesOrderItemStorageId(order: SalesOrder, item: SalesOrder['items'][number]) {
    return item.storageId || order.sourceStorageId || null
}

function resolvePurchaseOrderItemStorageId(order: PurchaseOrder, item: PurchaseOrder['items'][number]) {
    return item.storageId || order.destinationStorageId || null
}

/** Applies the same location boundary before a draft can enter local storage. */
async function assertOrderStorageAccess(order: SalesOrder | PurchaseOrder) {
    const access = await getCurrentStorageAccess(order.workspaceId)
    if (!canAccessOrderForStorageAccess(order, access)) {
        throw new Error(i18n.t('storages.permissions.errors.accessDenied'))
    }
}

async function getReservedQuantityMaps(workspaceId: string, products: ReadonlyMap<string, Product>, excludeOrderId?: string) {
    const orders = localProductWorkspace(workspaceId)
        ? await sqliteProductReservations(workspaceId, [...products.keys()], excludeOrderId)
        : await db.sales_orders
        .where('[workspaceId+status]')
        .equals([workspaceId, 'pending'])
        .and((order) => !order.isDeleted && order.id !== excludeOrderId
            && order.items.some((item) => products.has(item.productId)))
        .toArray()

    const reservedByStorage = new Map<string, number>()
    const reservedWithoutStorage = new Map<string, number>()
    const reservationDetails = new Map<string, {
        orderId: string
        orderNumber: string
        productId: string
        storageId: string | null
        quantity: number
        createdAt: string
    }>()
    for (const order of orders) {
        for (const item of order.items) {
            // Only the advancing order's physical products affect its stock.
            // Reuse its validated catalog rows instead of reading a product
            // for every line of every pending order.
            const product = products.get(item.productId)
            if (!product || isService(product)) continue
            const storageId = resolveSalesOrderItemStorageId(order, item)
            const reservedQuantity = getOrderLineInventoryQuantity(item)
            const detailKey = `${order.id}:${item.productId}:${storageId || ''}`
            const existingDetail = reservationDetails.get(detailKey)
            reservationDetails.set(detailKey, {
                orderId: order.id,
                orderNumber: order.orderNumber,
                productId: item.productId,
                storageId,
                quantity: roundQuantity((existingDetail?.quantity ?? 0) + reservedQuantity),
                createdAt: order.createdAt
            })
            if (storageId) {
                const key = buildInventoryReservationKey(item.productId, storageId)
                reservedByStorage.set(key, (reservedByStorage.get(key) || 0) + reservedQuantity)
                continue
            }

            reservedWithoutStorage.set(item.productId, (reservedWithoutStorage.get(item.productId) || 0) + reservedQuantity)
        }
    }

    return {
        reservedByStorage,
        reservedWithoutStorage,
        reservationDetails: Array.from(reservationDetails.values()).sort((left, right) =>
            left.createdAt.localeCompare(right.createdAt)
            || left.orderNumber.localeCompare(right.orderNumber)
        )
    }
}

function getOrderInventoryUnitLabel(item: SalesOrderItem, product: Product) {
    if (item.baseUnitRef?.startsWith('custom:') && item.baseUnitNameSnapshot?.trim()) {
        return item.baseUnitNameSnapshot.trim()
    }

    const unitCode = item.baseUnitCode || product.unit || item.unit || ''
    return unitCode
        ? i18n.t(`products.units.${unitCode}`, { defaultValue: unitCode })
        : ''
}

function formatOrderInventoryQuantity(quantity: number, unitLabel: string) {
    const formattedQuantity = new Intl.NumberFormat(i18n.resolvedLanguage || i18n.language || 'en', {
        maximumFractionDigits: 6
    }).format(roundQuantity(quantity))
    return unitLabel ? `${formattedQuantity} ${unitLabel}` : formattedQuantity
}

async function assertSalesStockAvailable(order: SalesOrder, excludeOrderId?: string, previousOrder?: SalesOrder, catalog?: ReadonlyMap<string, Product>) {
    const productIds = Array.from(new Set([
        ...order.items.map((item) => item.productId),
        ...(previousOrder?.items.map((item) => item.productId) ?? [])
    ]))
    const productMap = catalog ?? new Map((await productRowsById(db.products, productIds, order.workspaceId))
        .filter((product): product is Product => !!product).map((product) => [product.id, product]))
    const previousQuantityByPosition = new Map<string, number>()
    if (previousOrder) {
        for (const item of previousOrder.items) {
            const product = productMap.get(item.productId)
            if (product && isService(product)) continue
            const storageId = resolveSalesOrderItemStorageId(previousOrder, item)
            if (!storageId) continue
            const positionKey = buildInventoryReservationKey(item.productId, storageId)
            previousQuantityByPosition.set(positionKey,
                roundQuantity((previousQuantityByPosition.get(positionKey) ?? 0) + getOrderLineInventoryQuantity(item)))
        }
    }
    const requiredByPosition = new Map<string, {
        productId: string
        storageId: string
        productName: string
        quantity: number
        unitLabel: string
    }>()

    for (const item of order.items) {
        const product = productMap.get(item.productId)
        if (!product || product.isDeleted) {
            throw new Error(`Product not found: ${item.productName}`)
        }
        if (isService(product)) {
            continue
        }

        const storageId = resolveSalesOrderItemStorageId(order, item)
        if (!storageId) {
            throw new Error(`Select a source storage for ${item.productName}`)
        }

        const positionKey = buildInventoryReservationKey(item.productId, storageId)
        const existingRequirement = requiredByPosition.get(positionKey)
        requiredByPosition.set(positionKey, {
            productId: item.productId,
            storageId,
            productName: item.productName,
            quantity: roundQuantity(
                (existingRequirement?.quantity ?? 0) + getOrderLineInventoryQuantity(item)
            ),
            unitLabel: existingRequirement?.unitLabel || getOrderInventoryUnitLabel(item, product)
        })
    }

    if (requiredByPosition.size === 0) return

    const requirementsToValidate = previousOrder
        ? [...requiredByPosition.entries()]
            .filter(([key, requirement]) => requirement.quantity > (previousQuantityByPosition.get(key) ?? 0) + 0.0000005)
            .map(([, requirement]) => requirement)
        : [...requiredByPosition.values()]
    if (requirementsToValidate.length === 0) return

    assertInventoryMutationConnectivity(order.workspaceId)

    // Cloud and Hybrid workspaces use the server-backed availability snapshot
    // while online. The local Dexie/SQLite mirror can lag behind another
    // device, so it must not reject a valid reservation or completion.
    if (shouldUseCloudBusinessData(order.workspaceId)
        && isOnline(order.workspaceId)
        && !currentStockOperation(order.workspaceId)) {
        await assertStockDemands(
            order.workspaceId,
            requirementsToValidate.map(({ productId, storageId, quantity }) => ({
                productId,
                storageId,
                quantity
            })),
            excludeOrderId,
            !!catalog
        )
        return
    }

    const [reservations, inventoryRows] = await Promise.all([
        getReservedQuantityMaps(order.workspaceId, productMap, excludeOrderId),
        localProductWorkspace(order.workspaceId)
            ? sqliteInventoryPositions(order.workspaceId, requirementsToValidate)
            : db.inventory.where('[productId+storageId]')
            .anyOf(requirementsToValidate.map(({ productId, storageId }) => [productId, storageId]))
            .and((row) => row.workspaceId === order.workspaceId && !row.isDeleted)
            .toArray()
    ])
    const { reservedByStorage, reservedWithoutStorage, reservationDetails } = reservations
    const quantityByPosition = new Map<string, number>()
    for (const row of inventoryRows) {
        const key = buildInventoryReservationKey(row.productId, row.storageId)
        if (!quantityByPosition.has(key)) quantityByPosition.set(key, row.quantity)
    }

    for (const requirement of requirementsToValidate) {
        const storageQuantity = quantityByPosition.get(
            buildInventoryReservationKey(requirement.productId, requirement.storageId)
        ) ?? 0
        const storageReserved = reservedByStorage.get(
            buildInventoryReservationKey(requirement.productId, requirement.storageId)
        ) || 0
        const globalReserved = reservedWithoutStorage.get(requirement.productId) || 0
        const available = storageQuantity - storageReserved - globalReserved
        if (available < requirement.quantity) {
            const relevantReservations = reservationDetails.filter((reservation) =>
                reservation.productId === requirement.productId
                && (reservation.storageId === requirement.storageId || reservation.storageId === null)
            )
            if (relevantReservations.length > 0) {
                const reservations = relevantReservations.map((reservation) =>
                    i18n.t('orders.form.errors.stockReservationEntry', {
                        orderNumber: reservation.orderNumber,
                        quantity: formatOrderInventoryQuantity(reservation.quantity, requirement.unitLabel)
                    })
                ).join(', ')
                throw new Error(i18n.t('orders.form.errors.insufficientStockWithReservations', {
                    productName: requirement.productName,
                    onHand: formatOrderInventoryQuantity(storageQuantity, requirement.unitLabel),
                    reserved: formatOrderInventoryQuantity(
                        roundQuantity(storageReserved + globalReserved),
                        requirement.unitLabel
                    ),
                    available: formatOrderInventoryQuantity(
                        Math.max(0, roundQuantity(available)),
                        requirement.unitLabel
                    ),
                    required: formatOrderInventoryQuantity(requirement.quantity, requirement.unitLabel),
                    reservations
                }))
            }
            throw new Error(i18n.t('orders.form.errors.insufficientStock', {
                productName: requirement.productName
            }))
        }
    }
}

async function assertSalesOrderServiceAccess(order: SalesOrder, products?: Array<Product | undefined>) {
    const productRows = products ?? await productRowsById(db.products, Array.from(new Set(order.items.map((item) => item.productId))), order.workspaceId)
    const productMap = new Map(productRows.filter((product): product is Product => !!product).map((product) => [product.id, product]))
    const serviceIds = Array.from(new Set(order.items
        .map((item) => productMap.get(item.productId))
        .filter((product): product is Product => !!product && isService(product))
        .map((product) => product.id)))
    // Online Cloud/Hybrid writes are validated atomically by the database
    // trigger. Local and offline writes must validate against the local policy.
    if (serviceIds.length > 0 && (usesLocalStockExecution(order.workspaceId) || !isOnline(order.workspaceId))) {
        const accessibleServiceIds = await fetchAccessibleServiceIds(order.workspaceId, true)
        if (accessibleServiceIds !== null && serviceIds.some((serviceId) => !accessibleServiceIds.has(serviceId))) {
            throw new Error(i18n.t('services.access.serviceUnavailable'))
        }
    }
}

async function assertSalesOrderProductsAvailable(order: SalesOrder, catalog?: ReadonlyMap<string, Product>) {
    const productIds = Array.from(new Set(order.items.map((item) => item.productId)))
    const products = catalog ? [...catalog.values()] : await productRowsById(db.products, productIds, order.workspaceId)
    const productMap = new Map(products.filter((product): product is Product => !!product).map((product) => [product.id, product]))
    await assertSalesOrderServiceAccess(order, products)

    order.items = order.items.map((item) => {
        const product = productMap.get(item.productId)
        if (!product || product.isDeleted) {
            throw new Error(`Product not found: ${item.productName}`)
        }
        const costPrice = item.costPrice ?? item.uomCostPrice ?? product.costPrice ?? 0
        return {
            ...item,
            costPrice,
            convertedCostPrice: item.convertedCostPrice ?? item.convertedUomCostPrice ?? costPrice
        }
    })
}

async function assertPurchaseOrderItemsAreInventoryProducts(order: PurchaseOrder) {
    const products = await productRows(db.products, order.workspaceId, { id: order.items.map((item) => item.productId) },
        () => db.products.where('id').anyOf(order.items.map((item) => item.productId)).toArray())
    const productMap = new Map(products.map((product) => [product.id, product]))

    for (const item of order.items) {
        const product = productMap.get(item.productId)
        if (!product || product.isDeleted) {
            throw new Error(`Product not found: ${item.productName}`)
        }
        if (!canBePurchased(product)) {
            throw new Error(`${product.name} is a service and cannot be added to a purchase order.`)
        }
    }
}

const SALES_ORDER_INVENTORY_CONFLICT_RETRY_LIMIT = 1

function waitForInventoryConflictRetry(retryAfterMs: number) {
    if (retryAfterMs <= 0) {
        return Promise.resolve()
    }

    return new Promise<void>((resolve) => {
        window.setTimeout(resolve, retryAfterMs)
    })
}

async function deductInventoryForSalesOrder(
    order: SalesOrder,
    conflictRetryCount = 0,
    completionCatalog?: ReadonlyMap<string, Product>,
    persistLocalOrder?: (items: SalesOrder['items']) => Promise<void>
) {
    const now = new Date().toISOString()
    const changedInventoryRows: Inventory[] = []
    const changedBatches: StockBatch[] = []
    const updatedItems = [...order.items]
    const productMap = completionCatalog ?? new Map((await productRows(db.products, order.workspaceId, { id: order.items.map((item) => item.productId) },
        () => db.products.where('id')
        .anyOf(order.items.map((item) => item.productId)).toArray())).map((product) => [product.id, product]))
    const completeRemotely = !!completionCatalog
    const physicalItems = order.items
        .map((item, index) => ({ item, index, product: productMap.get(item.productId) }))
        .filter((entry) => entry.product && !entry.product.isDeleted && !isService(entry.product))
    const inventoryDeductions = new Map<string, {
        productId: string
        storageId: string
        quantity: number
    }>()

    for (const { item } of physicalItems) {
        const storageId = resolveSalesOrderItemStorageId(order, item)
        if (!storageId) {
            throw new Error(`Select a source storage for ${item.productName}`)
        }
        const positionKey = buildInventoryReservationKey(item.productId, storageId)
        const existingDeduction = inventoryDeductions.get(positionKey)
        inventoryDeductions.set(positionKey, {
            productId: item.productId,
            storageId,
            quantity: roundQuantity(
                (existingDeduction?.quantity ?? 0) + getOrderLineInventoryQuantity(item)
            )
        })
    }

    // Permission reads must happen before the inventory transaction below;
    // that transaction intentionally does not include the member mirror stores.
    await assertOrderStorageAccess(order)

    if (!completeRemotely) await refreshStockBatchesFromSupabase(order.workspaceId)
    const authoritativeInventoryRows = (await Promise.all(Array.from(inventoryDeductions.values()).map(({ productId, storageId }) =>
        hydrateInventoryProductStoragesFromSupabase(
            order.workspaceId,
            productId,
            [storageId],
            { requireAuthoritative: true, cache: !completeRemotely }
        )
    ))).flat()
    const authoritativePositions = new Map(authoritativeInventoryRows.map((row) => [
        buildInventoryReservationKey(row.productId, row.storageId), row
    ]))
    const expectedVersions = Array.from(inventoryDeductions.values()).map(({ productId, storageId }) => ({
        productId,
        storageId,
        version: authoritativePositions.get(buildInventoryReservationKey(productId, storageId))?.version ?? 0
    }))
    const salePlans = await getStockBatchSalePlansForWorkspace(order.workspaceId, physicalItems.map(({ item }) => ({
        requestId: item.id,
        productId: item.productId,
        storageId: resolveSalesOrderItemStorageId(order, item) as string,
        quantity: getOrderLineInventoryQuantity(item),
        productName: item.productName,
        unitLabel: item.baseUnitNameSnapshot || item.baseUnitCode || item.unit || undefined,
        selectedBatchAllocations: item.batchAllocations?.map((allocation) => ({
            batchId: allocation.batchId,
            quantity: allocation.quantity
        })) ?? (item.stockSourceType === 'regular' ? [] : item.stockSourceType === 'batch' && item.stockSourceBatchId
            ? [{ batchId: item.stockSourceBatchId, quantity: getOrderLineInventoryQuantity(item) }]
            : undefined)
    })), order.id, completeRemotely)

    for (const [index, { item, index: itemIndex }] of physicalItems.entries()) {
        const plan = salePlans[index]
        const costPrice = calculateStockBatchUnitCost(
            plan.allocations,
            item.costPrice,
            item.originalCurrency,
            (amount, from, to) => convertCurrencyAmountWithSnapshot(amount, from, to, order.exchangeRates),
            plan.requestedQuantity
        )
        const convertedCostPrice = calculateStockBatchUnitCost(
            plan.allocations,
            item.convertedCostPrice,
            order.currency,
            (amount, from, to) => convertCurrencyAmountWithSnapshot(amount, from, to, order.exchangeRates),
            plan.requestedQuantity
        )
        updatedItems[itemIndex] = {
            ...item,
            reservedQuantity: plan.requestedQuantity,
            fulfilledQuantity: plan.requestedQuantity,
            costPrice,
            convertedCostPrice,
            batchAllocations: plan.allocations.length > 0
                ? plan.allocations
                : item.stockSourceType === 'regular' ? [] : null
        }
    }

    if (completeRemotely) {
        for (const [key, deduction] of inventoryDeductions) {
            const current = authoritativePositions.get(key)
            if (!current || current.isDeleted) throw new InventorySnapshotConflictError()
            const quantity = roundQuantity(current.quantity - deduction.quantity)
            changedInventoryRows.push({ ...current, quantity, isDeleted: quantity <= 0 })
        }
    } else await db.transaction(
        'rw',
        [db.inventory, db.inventory_transactions, db.products, db.storages, db.stock_batches,
            ...(persistLocalOrder ? [db.sales_orders] : [])],
        async () => {
            for (const plan of salePlans) {
                const committedBatches = await commitStockBatchAllocations(
                    order.workspaceId,
                    plan.productId,
                    plan.storageId,
                    plan.allocations,
                    { timestamp: now, skipRemoteSync: true, storageAccessPrevalidated: true }
                )
                changedBatches.push(...committedBatches)
            }

            for (const deduction of inventoryDeductions.values()) {
                const currentInventoryQuantity = await getInventoryQuantityForProductStorage(
                    deduction.productId,
                    deduction.storageId
                )
                const changedInventoryRow = await putInventoryQuantity(
                    order.workspaceId,
                    deduction.productId,
                    deduction.storageId,
                    roundQuantity(currentInventoryQuantity - deduction.quantity),
                    now,
                    'local',
                    { storageAccessPrevalidated: true }
                )
                if (changedInventoryRow) {
                    changedInventoryRows.push(changedInventoryRow)
                    if (usesLocalStockExecution(order.workspaceId)) {
                        await createInventoryTransaction(order.workspaceId, {
                            productId: deduction.productId,
                            storageId: deduction.storageId,
                            transactionType: 'sale',
                            quantityDelta: -deduction.quantity,
                            previousQuantity: currentInventoryQuantity,
                            newQuantity: roundQuantity(currentInventoryQuantity - deduction.quantity),
                            referenceId: order.id,
                            referenceType: 'sales_order',
                            notes: order.orderNumber ? `Fulfilled sales order ${order.orderNumber}.` : null,
                            createdBy: order.createdBy ?? null,
                        }, {
                            id: buildInventoryMovementTransactionId(
                                order.workspaceId,
                                deduction.productId,
                                deduction.storageId,
                                changedInventoryRow.version,
                            ),
                            timestamp: now,
                            skipRemoteSync: true,
                        })
                    }
                }
            }

            for (const productId of new Set(
                Array.from(inventoryDeductions.values()).map(({ productId }) => productId)
            )) {
                const updatedProduct = await syncProductStockSnapshot(productId, now)
                if (!updatedProduct) {
                    throw new Error(`Product not found: ${productId}`)
                }
            }
            if (persistLocalOrder) await persistLocalOrder(updatedItems)
        }
    )

    let remotelyCompletedOrder: SalesOrder | null = null
    if (completeRemotely) {
        const batchVersions = [...new Map(salePlans.flatMap((plan) => plan.batchVersions).map((batch) => [batch.id, batch])).values()]
        let result: Awaited<ReturnType<typeof syncInventoryRowsBestEffort>>
        try {
            result = await syncInventoryRowsBestEffort(changedInventoryRows, order.workspaceId, {
                operationId: uuidv5(order.id, SALES_ORDER_INVENTORY_OPERATION_UUID_NAMESPACE),
                operationKind: 'sales_order_completion',
                expectedVersions,
                salesOrderCompletion: {
                    orderId: order.id,
                    expectedOrderVersion: Math.max(0, order.version - 1),
                    items: updatedItems,
                    actualDeliveryDate: order.actualDeliveryDate ?? now,
                    batchVersions
                }
            })
        } catch (error) {
            if (error instanceof InventorySnapshotConflictError && error.conflictReason !== 'sales_order_version'
                && conflictRetryCount < SALES_ORDER_INVENTORY_CONFLICT_RETRY_LIMIT) {
                await waitForInventoryConflictRetry(error.retryAfterMs)
                return deductInventoryForSalesOrder(order, conflictRetryCount + 1, completionCatalog)
            }
            throw error
        }
        if (!result?.order || !result.completionStock) {
            throw new Error(i18n.t('inventory.errors.authoritativeResultMissing'))
        }
        remotelyCompletedOrder = await persistAuthoritativeOrderStock(
            db.sales_orders, order, { order: result.order, ...result.completionStock }
        )
    } else {
        await syncInventoryRowsBestEffort(changedInventoryRows, order.workspaceId, {
            operationId: uuidv5(order.id, SALES_ORDER_INVENTORY_OPERATION_UUID_NAMESPACE),
            operationKind: 'sales_order_completion',
            expectedVersions
        })
        await syncStockBatchesBestEffort(changedBatches, order.workspaceId)
    }

    const evaluateReorderRules = async () => {
        const { evaluateReorderTransferRulesForProduct } = await awaitStockDependency(import('./reorderTransferRules'))
        await Promise.all([...new Set(physicalItems.map(({ item }) => item.productId))]
            .map((productId) => evaluateReorderTransferRulesForProduct(order.workspaceId, productId)))
    }
    if (remotelyCompletedOrder) {
        await evaluateReorderRules().catch((error) => console.error('[Orders] Failed to evaluate reorder rules after completion:', error))
    } else {
        await evaluateReorderRules()
    }

    return {
        updatedItems,
        remotelyCompletedOrder
    }
}

type OrderPaymentInput = {
    total: number
    currency: CurrencyCode
    isPaid?: boolean
    paidAmount?: number
    initialPaymentAmount?: number
    paymentMethod?: OrderPaymentMethod
    paidAt?: string | null
    isInstallmentBased?: boolean
    installmentCount?: number
    installmentFrequency?: InstallmentFrequency | null
    firstDueDate?: string | null
}

function normalizeOrderPaymentState(input: OrderPaymentInput, now: string) {
    const total = roundOrderAmount(Math.max(0, Number(input.total || 0)), input.currency)
    const paymentMethod = input.paymentMethod || 'cash'
    const isFinanced = isOrderFinancingMethod(paymentMethod)
    const requestedPaidAmount = isFinanced
        ? Number(input.initialPaymentAmount ?? input.paidAmount ?? 0)
        : input.isPaid ? total : 0
    const paidAmount = roundOrderAmount(Math.max(0, requestedPaidAmount), input.currency)

    if (paidAmount > total) {
        throw new Error('Initial payment cannot exceed the order total')
    }

    const balanceAmount = roundOrderAmount(Math.max(total - paidAmount, 0), input.currency)
    const paymentStatus: OrderPaymentStatus = balanceAmount <= 0
        ? 'paid'
        : paidAmount > 0
            ? 'partial'
            : 'unpaid'
    if (isFinanced && balanceAmount <= 0) {
        throw new Error('A financed order must have a remaining balance')
    }

    const isInstallmentBased = paymentMethod === 'installments' && balanceAmount > 0
    const firstDueDate = isFinanced ? input.firstDueDate?.slice(0, 10) || null : null
    const installmentCount = isInstallmentBased
        ? Math.max(1, Math.trunc(input.installmentCount || 1))
        : paymentMethod === 'loan' && firstDueDate ? 1 : 0
    const installmentFrequency = isFinanced ? (input.installmentFrequency || 'monthly') : null

    if (isInstallmentBased && !firstDueDate) {
        throw new Error('Select the first installment due date')
    }

    return {
        isPaid: paymentStatus === 'paid',
        paymentStatus,
        paidAmount,
        balanceAmount,
        paidAt: paymentStatus === 'paid' ? (input.paidAt || now) : null,
        paymentMethod: paymentMethod as OrderPaymentMethod,
        initialPaymentAmount: isFinanced ? paidAmount : 0,
        linkedLoanId: null,
        isInstallmentBased,
        installmentCount,
        installmentFrequency,
        firstDueDate,
        nextDueDate: firstDueDate
    }
}

function getActiveOrderPayments(rows: PaymentTransaction[]) {
    const reversalAmounts = new Map<string, number>()
    for (const row of rows) {
        if (row.isDeleted || !row.reversalOfTransactionId) continue
        const current = reversalAmounts.get(row.reversalOfTransactionId) || 0
        reversalAmounts.set(row.reversalOfTransactionId, current + Math.abs(Number(row.amount || 0)))
    }

    return rows
        .filter((row) => !row.isDeleted && !row.reversalOfTransactionId && row.amount > 0)
        .map((row) => ({
            ...row,
            amount: roundOrderAmount(
                Math.max(0, Number(row.amount || 0) - (reversalAmounts.get(row.id) || 0)),
                row.currency
            )
        }))
        .filter((row) => row.amount > ORDER_AMOUNT_EPSILON)
        .sort((left, right) =>
            left.paidAt.localeCompare(right.paidAt)
            || left.createdAt.localeCompare(right.createdAt)
            || left.id.localeCompare(right.id)
        )
}

async function listActiveOrderPayments(workspaceId: string, sourceType: 'sales_order' | 'purchase_order', orderId: string) {
    const rows = await db.payment_transactions
        .where('[workspaceId+sourceType+sourceRecordId]')
        .equals([workspaceId, sourceType, orderId])
        .toArray()
    return getActiveOrderPayments(rows)
}

async function hasLegacyOrderLoanDownPayment(orderType: OrderType, order: SalesOrder | PurchaseOrder) {
    if (!isSimpleOrderLoan(order)) {
        return false
    }
    const sourceType = orderType === 'sales' ? 'sales_order' : 'purchase_order'
    const payments = await listActiveOrderPayments(order.workspaceId, sourceType, order.id)
    return payments.some((payment) => payment.metadata?.isFinancingInitialPayment === true)
}

async function hasOrderLoanInitialRepayment(loanId: string, workspaceId: string) {
    const payments = await db.payment_transactions
        .where('[workspaceId+sourceType+sourceRecordId]')
        .equals([workspaceId, 'simple_loan', loanId])
        .toArray()
    return payments.some(isOrderLoanInitialRepaymentTransaction)
}

async function appendInitialOrderPaymentTransaction(
    orderType: OrderType,
    order: SalesOrder | PurchaseOrder,
    options?: Pick<OrderFormSaveOptions, 'initialPaymentTransactionId' | 'requireRemoteConfirmation'> & {
        initialSalesOrder?: Record<string, unknown>
    }
) {
    if (isSimpleOrderLoan(order)) {
        return
    }

    const sourceType = orderType === 'sales' ? 'sales_order' : 'purchase_order'
    const isFinanced = isOrderFinancingMethod(order.paymentMethod)
    if (orderType === 'sales' && !isFinanced) {
        await assertSalesOrderHidePermissions(order.workspaceId, {
            paymentMethod: order.paymentMethod || 'cash'
        })
    }
    const paymentAmount = isFinanced
        ? roundOrderAmount(Math.max(0, Number(order.initialPaymentAmount || 0)), order.currency)
        : order.paidAmount
    if (paymentAmount <= 0) {
        return
    }

    const activePayments = await listActiveOrderPayments(order.workspaceId, sourceType, order.id)
    if (activePayments.length > 0) {
        return
    }

    const { appendPaymentTransaction } = await awaitStockDependency(import('./payments'))
    await appendPaymentTransaction(order.workspaceId, {
        id: options?.initialPaymentTransactionId ?? (options?.initialSalesOrder ? uuidv5(order.id, uuidv5.URL) : undefined),
        idempotent: Boolean(options?.initialPaymentTransactionId || options?.initialSalesOrder),
        initialSalesOrder: options?.initialSalesOrder,
        requireRemoteConfirmation: options?.requireRemoteConfirmation,
        sourceModule: 'orders',
        sourceType,
        sourceRecordId: order.id,
        sourceSubrecordId: null,
        direction: orderType === 'sales' ? 'incoming' : 'outgoing',
        amount: paymentAmount,
        currency: order.currency,
        paymentMethod: (isFinanced ? 'cash' : (order.paymentMethod || 'unknown')) as PaymentTransaction['paymentMethod'],
        paidAt: order.paidAt || order.updatedAt,
        counterpartyName: orderType === 'sales'
            ? (order as SalesOrder).customerName
            : (order as PurchaseOrder).supplierName,
        referenceLabel: order.orderNumber,
        note: order.notes || null,
        accountId: order.initialPaymentAccountId ?? null,
        accountNameSnapshot: order.initialPaymentAccountNameSnapshot ?? null,
        metadata: {
            orderStatus: order.status,
            ...(orderType === 'sales' ? { sourceChannel: (order as SalesOrder).sourceChannel || 'manual' } : {}),
            isDownPayment: isFinanced,
            isFinancingInitialPayment: isFinanced
        }
    })
}

function isFullOrderPaymentAttempt(
    payment: PaymentTransaction,
    total: number,
    currency: CurrencyCode,
    installmentId?: string | null
) {
    const amount = roundOrderAmount(Number(payment.amount || 0), currency)
    const targetSubrecordId = installmentId ?? null
    if ((payment.sourceSubrecordId ?? null) !== targetSubrecordId || amount <= 0) {
        return false
    }

    if (Math.abs(amount - total) <= ORDER_AMOUNT_EPSILON) {
        return true
    }

    return currency === 'iqd'
        && Math.abs(amount - Math.round(total)) <= ORDER_AMOUNT_EPSILON
        && Math.abs(amount - total) <= 0.5
}

async function repairStaleFullOrderPaymentAttempts(
    workspaceId: string,
    order: SalesOrder | PurchaseOrder,
    activePayments: PaymentTransaction[],
    input: {
        amount: number
        installmentId?: string | null
    }
) {
    const total = roundOrderAmount(Math.max(0, Number(order.total || 0)), order.currency)
    const amount = roundOrderAmount(Number(input.amount || 0), order.currency)
    if (
        activePayments.length === 0
        || getOrderPaidAmount(order) > ORDER_AMOUNT_EPSILON
        || Math.abs(amount - total) > ORDER_AMOUNT_EPSILON
        || activePayments.some((payment) => !isFullOrderPaymentAttempt(payment, total, order.currency, input.installmentId))
    ) {
        return null
    }

    const exactPayment = activePayments.filter((payment) =>
        Math.abs(roundOrderAmount(Number(payment.amount || 0), order.currency) - total) <= ORDER_AMOUNT_EPSILON
    ).at(-1)
    const retainedPayment = exactPayment ?? activePayments.at(-1)
    if (!retainedPayment) {
        return null
    }

    const now = new Date().toISOString()
    const repairedPayments = activePayments.map((payment) => ({
        ...payment,
        amount: payment.id === retainedPayment.id ? total : payment.amount,
        isDeleted: payment.id !== retainedPayment.id,
        updatedAt: now,
        version: payment.version + 1,
        ...getSyncMetadata(workspaceId, now)
    }))

    const {
        assertPaymentAccountTransactionsCanBeAppliedLocally,
        mirrorPaymentAccountTransactionLocally,
    } = await awaitStockDependency(import('./paymentAccounts'))
    await assertPaymentAccountTransactionsCanBeAppliedLocally(repairedPayments)
    await db.payment_transactions.bulkPut(repairedPayments)
    for (const payment of repairedPayments) {
        await mirrorPaymentAccountTransactionLocally(payment)
    }
    await syncUpsertEntities(
        'payment_transactions',
        repairedPayments as unknown as Array<Record<string, unknown> & { id: string; version: number }>,
        workspaceId
    )

    return repairedPayments.find((payment) => payment.id === retainedPayment.id) ?? null
}

export async function mirrorLinkedOrderPaymentState(loan: Loan) {
    if (loan.source !== 'order' || !loan.orderId || !loan.orderType) {
        return
    }

    const orderTable = loan.orderType === 'sales' ? db.sales_orders : db.purchase_orders
    const tableName: OrderTableName = loan.orderType === 'sales' ? 'sales_orders' : 'purchase_orders'
    const order = await readOrderForOperation(tableName, loan.orderId, loan.workspaceId)
    if (!order || order.isDeleted) {
        return
    }

    const initialPaymentAmount = roundOrderAmount(
        Math.max(0, order.initialPaymentAmount ?? Math.max(order.total - loan.principalAmount, 0)),
        order.currency
    )
    const initialPaymentContribution = await hasOrderLoanInitialRepayment(loan.id, order.workspaceId)
        ? 0
        : initialPaymentAmount
    const paidAmount = roundOrderAmount(
        Math.min(order.total, initialPaymentContribution + loan.totalPaidAmount),
        order.currency
    )
    const balanceAmount = roundOrderAmount(Math.max(loan.balanceAmount, 0), order.currency)
    const paymentStatus: OrderPaymentStatus = balanceAmount <= 0
        ? 'paid'
        : paidAmount > 0 ? 'partial' : 'unpaid'
    const latestLoanPayment = paymentStatus === 'paid'
        ? (await db.loan_payments.where('loanId').equals(loan.id).and((item) => !item.isDeleted).toArray())
            .sort((left, right) => right.paidAt.localeCompare(left.paidAt))[0]
        : undefined
    const now = new Date().toISOString()
    const updated = {
        ...order,
        linkedLoanId: loan.id,
        initialPaymentAmount,
        isPaid: paymentStatus === 'paid',
        paymentStatus,
        paidAmount,
        balanceAmount,
        paidAt: paymentStatus === 'paid' ? latestLoanPayment?.paidAt || now : null,
        nextDueDate: loan.nextDueDate || null,
        updatedAt: now,
        version: order.version + 1,
        ...getSyncMetadata(order.workspaceId, now)
    } as SalesOrder | PurchaseOrder

    await orderTable.put(updated as SalesOrder & PurchaseOrder)
    await syncUpsertEntities(
        tableName,
        [updated as unknown as Record<string, unknown> & { id: string; version: number }],
        order.workspaceId
    )

    if (loan.orderType === 'sales') {
        const salesOrder = updated as SalesOrder
        await reconcileSalesOrderCommissionBestEffort(
            order.workspaceId,
            salesOrder.id,
            latestLoanPayment?.createdBy ?? null
        )
        await recalculateCustomerAndPartnerSummaries(order.workspaceId, salesOrder.customerId, salesOrder.businessPartnerId)
    } else {
        const purchaseOrder = updated as PurchaseOrder
        await recalculateSupplierAndPartnerSummaries(order.workspaceId, purchaseOrder.supplierId, purchaseOrder.businessPartnerId)
    }
}

async function softDeleteOrderInstallments(orderId: string, workspaceId: string) {
    const installments = await db.order_installments
        .where('orderId')
        .equals(orderId)
        .and((item) => !item.isDeleted)
        .toArray()
    const now = new Date().toISOString()
    const deleted = installments.map((item) => ({
        ...item,
        isDeleted: true,
        updatedAt: now,
        version: item.version + 1,
        ...getSyncMetadata(workspaceId, now)
    }))

    if (deleted.length > 0) {
        await db.order_installments.bulkPut(deleted)
        await Promise.all(deleted.map((item) => syncSoftDelete('order_installments', item.id, workspaceId)))
    }
}

function getPurchaseOrderReceiptSources(order: PurchaseOrder) {
    const itemIdCounts = order.items.reduce((counts, item) => {
        counts.set(item.id, (counts.get(item.id) ?? 0) + 1)
        return counts
    }, new Map<string, number>())

    return order.items.map((item, itemIndex) => {
        const sourceItemId = (itemIdCounts.get(item.id) ?? 0) > 1
            ? `${item.id}:${itemIndex}`
            : item.id
        return {
            sourceItemId,
            sourceLineKey: `${order.id}:${sourceItemId}`
        }
    })
}

type PurchaseReceiptLinePlan = {
    itemIndex: number
    item: PurchaseOrder['items'][number]
    product: Product
    storageId: string
    receivedQuantity: number
    actualUnitCost: number
    batchSalePrice: number
    shouldCreatePurchaseBatch: boolean
    sourceItemId: string
    sourceLineKey: string
}

async function getPurchaseOrderReceiptLinePlans(order: PurchaseOrder): Promise<PurchaseReceiptLinePlan[]> {
    const receiptSources = getPurchaseOrderReceiptSources(order)

    return Promise.all(order.items.map(async (item, itemIndex) => {
        const product = await productRow(db.products, item.productId, order.workspaceId)
        if (!product || product.isDeleted) {
            throw new Error(`Product not found: ${item.productName}`)
        }

        const receivedQuantity = item.receivedQuantity ?? getOrderLineInventoryQuantity(item)
        const hasPriceBookProvenance = Boolean(item.priceBookId && item.priceBookItemId)
        const selectedUnitCost = roundAmount(
            hasPriceBookProvenance
                ? convertCurrencyAmountWithSnapshot(
                    item.originalUnitPrice,
                    item.originalCurrency,
                    product.currency,
                    order.exchangeRates
                )
                : item.originalUnitPrice,
            product.currency
        )
        const actualUnitCost = roundAmount(
            allocatePurchaseCostToBaseInventory(
                selectedUnitCost,
                Math.max(0, Number(item.quantity || 0)),
                receivedQuantity
            ),
            product.currency
        )
        const productUnitCost = roundAmount(product.costPrice ?? 0, product.currency)
        const hasDifferentPurchaseCost = shouldCreatePurchaseCostBatch(
            actualUnitCost,
            productUnitCost,
            product.currency
        )
        const batchSalePrice = item.batchSalePrice ?? product.price
        const hasDifferentBatchSalePrice = shouldCreatePurchaseCostBatch(
            batchSalePrice,
            product.price,
            product.currency
        )
        const shouldCreatePurchaseBatch = hasDifferentPurchaseCost
            || (hasPriceBookProvenance && hasDifferentBatchSalePrice)
        const storageId = resolvePurchaseOrderItemStorageId(order, item)
        if (!storageId) {
            throw new Error(`Select a target storage for ${item.productName}`)
        }

        if (!isPositiveQuantity(receivedQuantity)) {
            throw new Error(`Received quantity must be greater than zero for ${item.productName}`)
        }
        if (!Number.isFinite(actualUnitCost) || actualUnitCost < 0) {
            throw new Error(`Purchase cost is invalid for ${item.productName}`)
        }

        return {
            itemIndex,
            item,
            product,
            storageId,
            receivedQuantity: roundQuantity(receivedQuantity),
            actualUnitCost,
            batchSalePrice,
            shouldCreatePurchaseBatch,
            ...receiptSources[itemIndex]
        }
    }))
}

async function receiveInventoryForPurchaseOrder(order: PurchaseOrder) {
    const now = new Date().toISOString()
    const changedInventoryRows: Inventory[] = []
    const changedBatches: StockBatch[] = []
    const changedInventoryTransactions: InventoryTransaction[] = []
    const affectedProductIds = new Set<string>()
    const receiptPlans = await getPurchaseOrderReceiptLinePlans(order)
    const existingLedgerRows = await productRows(db.inventory_transactions, order.workspaceId, { referenceId: order.id, isDeleted: false, transactionType: 'purchase' },
        () => db.inventory_transactions
        .where('referenceId')
        .equals(order.id)
        .and((row) => row.transactionType === 'purchase' && !row.isDeleted)
        .toArray())
    if (existingLedgerRows.length > 0) {
        return {
            changedInventoryRows,
            changedBatches,
            changedInventoryTransactions: existingLedgerRows,
            alreadyApplied: true
        }
    }

    const inventoryDeltas = new Map<string, {
        productId: string
        storageId: string
        quantity: number
    }>()

    for (const plan of receiptPlans) {
        const {
            item,
            storageId,
            receivedQuantity,
            shouldCreatePurchaseBatch,
            sourceItemId
        } = plan
        if (shouldCreatePurchaseBatch) {
            const existingReceiptBatch = await firstProductRow(db.stock_batches, order.workspaceId, { sourcePurchaseOrderId: order.id, sourcePurchaseOrderItemId: sourceItemId },
                () => db.stock_batches
                .where('[sourcePurchaseOrderId+sourcePurchaseOrderItemId]')
                .equals([order.id, sourceItemId])
                .first())
            if (existingReceiptBatch) {
                throw new Error(i18n.t('orders.receiptErrors.partialReceipt'))
            }
        }

        const positionKey = buildInventoryReservationKey(item.productId, storageId)
        const existingDelta = inventoryDeltas.get(positionKey)
        inventoryDeltas.set(positionKey, {
            productId: item.productId,
            storageId,
            quantity: roundQuantity((existingDelta?.quantity ?? 0) + receivedQuantity)
        })

        affectedProductIds.add(item.productId)
    }

    for (const delta of Array.from(inventoryDeltas.values()).sort((left, right) =>
        left.productId.localeCompare(right.productId) || left.storageId.localeCompare(right.storageId)
    )) {
        const previousQuantity = await getInventoryQuantityForProductStorage(delta.productId, delta.storageId)
        const newQuantity = roundQuantity(previousQuantity + delta.quantity)
        const changedInventoryRow = await putInventoryQuantity(
            order.workspaceId,
            delta.productId,
            delta.storageId,
            newQuantity,
            now
        )
        if (changedInventoryRow) {
            changedInventoryRows.push(changedInventoryRow)
        }

        const transaction = await createInventoryTransaction(order.workspaceId, {
            productId: delta.productId,
            storageId: delta.storageId,
            transactionType: 'purchase',
            quantityDelta: delta.quantity,
            previousQuantity,
            newQuantity,
            referenceId: order.id,
            referenceType: 'purchase_order',
            notes: `Received from purchase order ${order.orderNumber}.`,
            createdBy: order.createdBy ?? null
        }, {
            id: uuidv5(
                `${order.id}:${delta.productId}:${delta.storageId}`,
                PURCHASE_RECEIPT_TRANSACTION_UUID_NAMESPACE
            ),
            timestamp: now,
            skipRemoteSync: true
        })
        changedInventoryTransactions.push(transaction)
    }

    // Batch validation compares against inventory, so create receipt batches
    // only after all inventory positions have been advanced.
    for (const plan of receiptPlans.filter((candidate) => candidate.shouldCreatePurchaseBatch)) {
        const receiptBatch = await createStockBatch(order.workspaceId, {
            productId: plan.item.productId,
            storageId: plan.storageId,
            batchNumber: plan.item.batchNumber?.trim()
                || `${order.orderNumber}-${String(plan.itemIndex + 1).padStart(2, '0')}`,
            quantity: plan.receivedQuantity,
            price: plan.batchSalePrice,
            costPrice: plan.actualUnitCost,
            currency: plan.product.currency,
            expiryDate: plan.item.batchExpiryDate ?? null,
            manufacturingDate: plan.item.batchManufacturingDate ?? null,
            notes: `Received from purchase order ${order.orderNumber}.`,
            sourcePurchaseOrderId: order.id,
            sourcePurchaseOrderItemId: plan.sourceItemId
        }, {
            id: uuidv5(plan.sourceLineKey, PURCHASE_BATCH_UUID_NAMESPACE),
            timestamp: now,
            skipRemoteSync: true
        })
        changedBatches.push(receiptBatch)
    }

    for (const productId of affectedProductIds) {
        await syncProductStockSnapshot(productId, now)
    }

    return {
        changedInventoryRows,
        changedBatches,
        changedInventoryTransactions,
        alreadyApplied: false
    }
}

async function preparePurchaseOrderReceipt(order: PurchaseOrder) {
    await refreshStockBatchesFromSupabase(order.workspaceId)
    await Promise.all([
        hydrateStockBatchesForPurchaseOrder(order.workspaceId, order.id),
        ...order.items.map(async (item) => {
            const storageId = resolvePurchaseOrderItemStorageId(order, item)
            if (!storageId) {
                throw new Error(`Select a target storage for ${item.productName}`)
            }
            await hydrateInventoryProductStoragesFromSupabase(
                order.workspaceId,
                item.productId,
                [storageId]
            )
        })
    ])
}

type PurchaseReceiptResult = Awaited<ReturnType<typeof receiveInventoryForPurchaseOrder>>

async function syncPurchaseReceiptResult(workspaceId: string, result: PurchaseReceiptResult | null) {
    if (!result) {
        return
    }

    await Promise.all([
        syncInventoryRowsBestEffort(result.changedInventoryRows, workspaceId),
        syncStockBatchesBestEffort(result.changedBatches, workspaceId)
    ])
}

type PurchaseReceiptRpcResult = {
    order: Record<string, unknown>
    inventory: Record<string, unknown>[]
    inventory_transactions: Record<string, unknown>[]
    stock_batches: Record<string, unknown>[]
    already_applied: boolean
}

function asRemotePurchaseReceiptResult(value: unknown): PurchaseReceiptRpcResult {
    if (!value || typeof value !== 'object') {
        throw new Error(i18n.t('orders.receiptErrors.invalidResponse'))
    }
    const result = value as Partial<PurchaseReceiptRpcResult>
    if (!result.order || typeof result.order !== 'object'
        || !Array.isArray(result.inventory)
        || !Array.isArray(result.inventory_transactions)
        || !Array.isArray(result.stock_batches)
    ) {
        throw new Error(i18n.t('orders.receiptErrors.incompleteResponse'))
    }
    return result as PurchaseReceiptRpcResult
}

async function receivePurchaseOrderRemotely(
    order: PurchaseOrder,
    targetStatus: Extract<PurchaseOrderStatus, 'received' | 'completed'>,
    postInventory: boolean
) {
    const receiptPlans = postInventory
        ? await getPurchaseOrderReceiptLinePlans(order)
        : []
    const batchPayloads = receiptPlans
        .filter((plan) => plan.shouldCreatePurchaseBatch)
        .map((plan) => ({
            id: uuidv5(plan.sourceLineKey, PURCHASE_BATCH_UUID_NAMESPACE),
            item_index: plan.itemIndex,
            product_id: plan.item.productId,
            storage_id: plan.storageId,
            quantity: plan.receivedQuantity,
            source_item_id: plan.sourceItemId,
            batch_number: plan.item.batchNumber?.trim()
                || `${order.orderNumber}-${String(plan.itemIndex + 1).padStart(2, '0')}`,
            price: plan.batchSalePrice,
            cost_price: plan.actualUnitCost,
            currency: plan.product.currency,
            expiry_date: plan.item.batchExpiryDate ?? null,
            manufacturing_date: plan.item.batchManufacturingDate ?? null,
            notes: `Received from purchase order ${order.orderNumber}.`
        }))
    const { data, error } = await runMutation('purchase_orders.receive', () =>
        supabase.rpc('receive_purchase_order', {
            p_order_id: order.id,
            p_target_status: targetStatus,
            p_batches: batchPayloads
        })
    )
    if (error) {
        throw normalizeSupabaseActionError(error)
    }

    return persistAuthoritativeOrderStock(db.purchase_orders, order, asRemotePurchaseReceiptResult(data))
}

function canApplyOrderStockRow<T extends { workspaceId: string; version: number; updatedAt: string; syncStatus?: string }>(local: T | undefined, remote: T) {
    return !local || (local.workspaceId === remote.workspaceId && (!local.syncStatus || local.syncStatus === 'synced')
        && (remote.version > local.version || (remote.version === local.version && Date.parse(remote.updatedAt) >= Date.parse(local.updatedAt))))
}

async function persistAuthoritativeOrderStock<T extends SalesOrder | PurchaseOrder>(
    orderTable: Table<T, string, InsertType<T, 'id'>>,
    order: T,
    result: {
        order: Record<string, unknown>
        inventory: Record<string, unknown>[]
        inventory_transactions: Record<string, unknown>[]
        stock_batches: Record<string, unknown>[]
    }
) {
    const syncedAt = new Date().toISOString()
    const remoteOrder = {
        ...(toCamelCase(result.order) as unknown as T),
        syncStatus: 'synced' as const,
        lastSyncedAt: syncedAt
    }
    const remoteInventory = result.inventory.map((row) => ({
        ...(toCamelCase(row) as unknown as Inventory),
        syncStatus: 'synced' as const,
        lastSyncedAt: syncedAt
    }))
    const remoteTransactions = result.inventory_transactions.map((row) => ({
        ...(toCamelCase(row) as unknown as InventoryTransaction),
        syncStatus: 'synced' as const,
        lastSyncedAt: syncedAt
    }))
    const remoteBatches = result.stock_batches.map((row) => ({
        ...(toCamelCase(row) as unknown as StockBatch),
        syncStatus: 'synced' as const,
        lastSyncedAt: syncedAt
    }))
    if (remoteOrder.id !== order.id || [remoteOrder, ...remoteInventory, ...remoteTransactions, ...remoteBatches]
        .some((row) => row.workspaceId !== order.workspaceId || !Number.isSafeInteger(row.version))) {
        throw new Error(i18n.t('inventory.errors.authoritativeResultMissing'))
    }

    await db.transaction(
        'rw',
        [
            orderTable,
            db.products,
            db.inventory,
            db.inventory_transactions,
            db.stock_batches,
            db.storages
        ],
        async () => {
            const changedProducts = new Set<string>()
            for (const remoteRow of remoteInventory) {
                const duplicateRows = await db.inventory
                    .where('[productId+storageId]')
                    .equals([remoteRow.productId, remoteRow.storageId])
                    .and((row) => row.workspaceId === order.workspaceId)
                    .toArray()
                if (duplicateRows.some((row) => !canApplyOrderStockRow(row, remoteRow))) continue
                await Promise.all(duplicateRows
                    .filter((row) => row.id !== remoteRow.id)
                    .map((row) => db.inventory.delete(row.id)))
                await db.inventory.put(remoteRow)
                changedProducts.add(remoteRow.productId)
            }
            const localTransactions = await db.inventory_transactions.bulkGet(remoteTransactions.map((row) => row.id))
            await db.inventory_transactions.bulkPut(remoteTransactions.filter((row, index) => canApplyOrderStockRow(localTransactions[index], row)))
            const localBatches = await db.stock_batches.bulkGet(remoteBatches.map((row) => row.id))
            await db.stock_batches.bulkPut(remoteBatches.filter((row, index) => canApplyOrderStockRow(localBatches[index], row)))
            if (canApplyOrderStockRow(await orderTable.get(order.id), remoteOrder)) await orderTable.put(remoteOrder)

            for (const productId of changedProducts) {
                const product = await db.products.get(productId)
                if (!product?.syncStatus || product.syncStatus === 'synced') await syncProductStockSnapshot(productId, syncedAt, 'remote')
            }
        }
    )

    return remoteOrder
}

export async function getSalesOrderIdsAssignedToLinkedFieldAgent(
    workspaceId: string,
    userId: string | undefined,
    access: 'none' | 'own' | 'assigned' | 'all'
) {
    if (access === 'none' || !userId) return new Set<string>()
    if (access === 'all') {
        const orders = await db.sales_orders
            .where('workspaceId')
            .equals(workspaceId)
            .and((order) => !order.isDeleted)
            .toArray()
        return new Set(orders.map((order) => order.id))
    }
    const linkedAgentIds = access === 'own'
        ? new Set((await db.agents
            .where('workspaceId')
            .equals(workspaceId)
            .and((agent) => (
                !agent.isDeleted
                && supportsSalesAgentWorkflows(agent.agentType)
                && agent.linkedUserId === userId
            ))
            .toArray()).map((agent) => agent.id))
        : null
    if (linkedAgentIds?.size === 0) return new Set<string>()
    const assignments = await db.sales_order_agent_assignments
        .where('workspaceId')
        .equals(workspaceId)
        .and((assignment) => (
            !assignment.isDeleted
            && (!linkedAgentIds || linkedAgentIds.has(assignment.agentId))
        ))
        .toArray()
    const historicalAssignmentIds = new Set(assignments
        .filter((assignment) => Boolean(assignment.unassignedAt))
        .map((assignment) => assignment.id))
    const recognizedHistoricalAssignmentIds = historicalAssignmentIds.size > 0
        ? new Set((await db.agent_commission_entries
            .where('workspaceId')
            .equals(workspaceId)
            .and((entry) => (
                !entry.isDeleted
                && Boolean(entry.assignmentId)
                && historicalAssignmentIds.has(entry.assignmentId as string)
            ))
            .toArray()).map((entry) => entry.assignmentId as string))
        : new Set<string>()
    return new Set(assignments
        .filter((assignment) => !assignment.unassignedAt || recognizedHistoricalAssignmentIds.has(assignment.id))
        .map((assignment) => assignment.orderId))
}

export function getCommissionAssignedOrderAccess(
    workspaceId: string | undefined,
    permissionKeys: readonly string[] | undefined
): 'none' | 'own' | 'assigned' | 'all' {
    if (!hasCachedSalesAgentCommissionFeature(workspaceId)) return 'none'
    const hasAgentsAccess = permissionKeys?.includes('agents.access') ?? false
    const hasSalesOrderAccess = permissionKeys?.includes('orders.saleOrdersAccess') ?? false
    if (permissionKeys?.includes('salesAgentCommissions.assignOrders') && hasSalesOrderAccess) {
        return 'all'
    }
    if (
        (
            permissionKeys?.includes('salesAgentCommissions.viewAll')
            || permissionKeys?.includes('salesAgentCommissions.pay')
        )
        && hasAgentsAccess
        && hasSalesOrderAccess
    ) return 'assigned'
    return permissionKeys?.includes('salesAgentCommissions.viewOwn')
        && hasAgentsAccess
        && hasSalesOrderAccess
        ? 'own'
        : 'none'
}

function hasCachedSalesAgentCommissionFeature(workspaceId: string | undefined) {
    return Boolean(workspaceId && readWorkspaceCache<{
        sales_agent_commissions?: boolean
    }>(workspaceId)?.features.sales_agent_commissions)
}

async function synchronizeSalesAccountCommissionBeneficiaryBestEffort(
    workspaceId: string,
    orderId: string,
    createdBy?: string | null
) {
    if (!hasCachedSalesAgentCommissionFeature(workspaceId)) return
    try {
        const { synchronizeSalesAccountAgentCommissionAssignment } = await awaitStockDependency(import('./agentCommissions'))
        await synchronizeSalesAccountAgentCommissionAssignment(workspaceId, orderId, createdBy)
    } catch (error) {
        console.error('[Orders] Failed to synchronize the sales-account commission beneficiary:', error)
    }
}

function hasCachedAgentSalesAccountsFeature(workspaceId: string | undefined) {
    return Boolean(workspaceId && readWorkspaceCache<{
        agent_sales_accounts?: boolean
    }>(workspaceId)?.features.agent_sales_accounts)
}

export async function getLinkedSalesAccountAgentIdsForOwnOrders(
    workspaceId: string,
    userId: string | undefined,
    featureEnabled = hasCachedAgentSalesAccountsFeature(workspaceId)
) {
    if (!featureEnabled || !userId) return new Set<string>()

    const agents = await db.agents
        .where('workspaceId')
        .equals(workspaceId)
        .and((agent) => (
            !agent.isDeleted
            && supportsSalesAgentWorkflows(agent.agentType)
            && agent.linkedUserId === userId
        ))
        .toArray()

    return new Set(agents.map((agent) => agent.id))
}

async function resolveSalesAccountAgentCounterparty(
    workspaceId: string,
    agentId: string | null | undefined
) {
    const normalizedAgentId = typeof agentId === 'string' ? agentId.trim() : ''
    if (!normalizedAgentId) return null

    if (!hasCachedAgentSalesAccountsFeature(workspaceId)) {
        throw new Error('agent_sales_accounts_not_enabled')
    }

    const agent = await db.agents.get(normalizedAgentId)
    if (
        !agent
        || agent.workspaceId !== workspaceId
        || agent.isDeleted
        || agent.status !== 'active'
        || !agent.salesAccountEnabled
    ) {
        throw new Error('agent_sales_account_unavailable')
    }

    const partner = await getBusinessPartnerByAnyId(agent.businessPartnerId)
    if (!partner || partner.isDeleted || partner.mergedIntoBusinessPartnerId) {
        throw new Error('agent_sales_account_unavailable')
    }

    return { agent, partner }
}

export function useSalesOrders(workspaceId: string | undefined, startDate?: string, endDate?: string, enabled = true) {
    const online = useNetworkStatus()
    const viewOwnScope = useViewOwnRecordScope('orders.view_own', 'sales')
    const permissions = useOptionalWorkspacePermissions()
    const { features, activeWorkspace } = useWorkspace()
    const agentSalesAccountsFeatureEnabled = Boolean(
        activeWorkspace?.id === workspaceId && features.agent_sales_accounts
    )
    const assignedOrderAccess = getCommissionAssignedOrderAccess(
        workspaceId,
        permissions?.permissionKeys
    )
    const storageAccess = useStorageAccess(workspaceId)
    const serviceAccess = useServiceAccessIds(workspaceId, enabled)

    const ordersState = useOrderReadState(
        workspaceId, 'sales-collection',
        async () => {
            if (!workspaceId || !enabled || !serviceAccess.isReady) return []

            const assignedOrderIds = await getSalesOrderIdsAssignedToLinkedFieldAgent(
                workspaceId,
                viewOwnScope.userId,
                viewOwnScope.isRestricted && !viewOwnScope.isCoachOwnOnly ? assignedOrderAccess : 'none'
            )
            const linkedSalesAccountAgentIds = viewOwnScope.isRestricted && !viewOwnScope.isCoachOwnOnly
                ? await getLinkedSalesAccountAgentIdsForOwnOrders(
                    workspaceId,
                    viewOwnScope.userId,
                    agentSalesAccountsFeatureEnabled
                )
                : new Set<string>()
            const query = startDate || endDate
                ? db.sales_orders.where('[workspaceId+createdAt]').between(
                    [workspaceId, startDate || Dexie.minKey],
                    [workspaceId, endDate || Dexie.maxKey],
                    true,
                    true
                )
                : db.sales_orders.where('workspaceId').equals(workspaceId)
            const source = localOrderWorkspace(workspaceId)
                ? await localOrderRows('sales_orders', workspaceId, startDate, endDate)
                : await query.toArray()
            const rows = source.filter((order) => (
                !order.isDeleted
                && (
                    !viewOwnScope.isRestricted
                    || order.createdBy === viewOwnScope.userId
                    || (!viewOwnScope.isCoachOwnOnly && (
                        assignedOrderIds.has(order.id)
                        || Boolean(order.salesAccountAgentId && linkedSalesAccountAgentIds.has(order.salesAccountAgentId))
                    ))
                )
            ))
            const [accessiblePartnerIds, accessibleCustomerIds] = await Promise.all([
                getAccessibleBusinessPartnerIdsInLocalCache(
                    workspaceId,
                    rows.map((order) => order.businessPartnerId),
                    'customer'
                ),
                getAccessibleBusinessPartnerFacetIdsInLocalCache(
                    workspaceId,
                    rows.filter((order) => !order.businessPartnerId).map((order) => order.customerId),
                    'customer'
                )
            ])
            const serviceAuthorizedRows = viewOwnScope.isCoachOwnOnly
                ? rows
                : await filterSalesOrdersByServiceAccess(rows, serviceAccess.ids)
            return serviceAuthorizedRows
                .filter((order) => viewOwnScope.isCoachOwnOnly || (order.businessPartnerId
                    ? accessiblePartnerIds.has(order.businessPartnerId)
                    : !order.customerId || accessibleCustomerIds.has(order.customerId)))
                .map((order) => redactSalesOrderForStorageAccess(order, storageAccess))
                .filter((order): order is SalesOrder => !!order)
                .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        },
        [workspaceId, startDate, endDate, enabled, serviceAccess.ids, serviceAccess.isReady, storageAccess.signature, viewOwnScope.isRestricted, viewOwnScope.isCoachOwnOnly, viewOwnScope.userId, assignedOrderAccess, agentSalesAccountsFeatureEnabled]
    )

    useEffect(() => {
        if (enabled && online && workspaceId && shouldUseCloudBusinessData(workspaceId)) {
            fetchTableFromSupabase('sales_orders', db.sales_orders, workspaceId)
            if (assignedOrderAccess !== 'none') {
                fetchTableFromSupabase('sales_order_agent_assignments', db.sales_order_agent_assignments, workspaceId)
            }
        }
    }, [enabled, online, workspaceId, viewOwnScope.isRestricted, viewOwnScope.isCoachOwnOnly, viewOwnScope.userId, assignedOrderAccess, agentSalesAccountsFeatureEnabled])

    const orders = ordersState.data
    return useLiveCollection(orders, Boolean(workspaceId) && enabled && orders === undefined)
}

export function useArchivedSalesOrders(workspaceId: string | undefined, enabled = true) {
    const viewOwnScope = useViewOwnRecordScope('orders.view_own', 'sales')
    const permissions = useOptionalWorkspacePermissions()
    const { features, activeWorkspace } = useWorkspace()
    const agentSalesAccountsFeatureEnabled = Boolean(
        activeWorkspace?.id === workspaceId && features.agent_sales_accounts
    )
    const assignedOrderAccess = getCommissionAssignedOrderAccess(
        workspaceId,
        permissions?.permissionKeys
    )
    const storageAccess = useStorageAccess(workspaceId)
    const serviceAccess = useServiceAccessIds(workspaceId, enabled)

    const ordersState = useOrderReadState(
        workspaceId, 'archived-sales',
        async () => {
            if (!workspaceId || !enabled || !serviceAccess.isReady) return []

            const assignedOrderIds = await getSalesOrderIdsAssignedToLinkedFieldAgent(
                workspaceId,
                viewOwnScope.userId,
                viewOwnScope.isRestricted && !viewOwnScope.isCoachOwnOnly ? assignedOrderAccess : 'none'
            )
            const linkedSalesAccountAgentIds = viewOwnScope.isRestricted && !viewOwnScope.isCoachOwnOnly
                ? await getLinkedSalesAccountAgentIdsForOwnOrders(
                    workspaceId,
                    viewOwnScope.userId,
                    agentSalesAccountsFeatureEnabled
                )
                : new Set<string>()
            const source = localOrderWorkspace(workspaceId)
                ? await localOrderRows('sales_orders', workspaceId)
                : await db.sales_orders.where('workspaceId').equals(workspaceId).toArray()
            const rows = source.filter((order) => (
                !order.isDeleted
                && order.isArchived === true
                && (
                    !viewOwnScope.isRestricted
                    || order.createdBy === viewOwnScope.userId
                    || (!viewOwnScope.isCoachOwnOnly && (
                        assignedOrderIds.has(order.id)
                        || Boolean(order.salesAccountAgentId && linkedSalesAccountAgentIds.has(order.salesAccountAgentId))
                    ))
                )
            ))
            const [accessiblePartnerIds, accessibleCustomerIds] = await Promise.all([
                getAccessibleBusinessPartnerIdsInLocalCache(
                    workspaceId,
                    rows.map((order) => order.businessPartnerId),
                    'customer'
                ),
                getAccessibleBusinessPartnerFacetIdsInLocalCache(
                    workspaceId,
                    rows.filter((order) => !order.businessPartnerId).map((order) => order.customerId),
                    'customer'
                )
            ])
            const serviceAuthorizedRows = viewOwnScope.isCoachOwnOnly
                ? rows
                : await filterSalesOrdersByServiceAccess(rows, serviceAccess.ids)
            return serviceAuthorizedRows
                .filter((order) => viewOwnScope.isCoachOwnOnly || (order.businessPartnerId
                    ? accessiblePartnerIds.has(order.businessPartnerId)
                    : !order.customerId || accessibleCustomerIds.has(order.customerId)))
                .map((order) => redactSalesOrderForStorageAccess(order, storageAccess))
                .filter((order): order is SalesOrder => !!order)
                .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        },
        [workspaceId, enabled, serviceAccess.ids, serviceAccess.isReady, storageAccess.signature, viewOwnScope.isRestricted, viewOwnScope.isCoachOwnOnly, viewOwnScope.userId, assignedOrderAccess, agentSalesAccountsFeatureEnabled]
    )

    return ordersState.data ?? []
}

export function usePurchaseOrders(workspaceId: string | undefined, startDate?: string, endDate?: string, enabled = true) {
    const online = useNetworkStatus()
    const viewOwnScope = useViewOwnRecordScope('orders.view_own')
    const storageAccess = useStorageAccess(workspaceId)

    const ordersState = useOrderReadState(
        workspaceId, 'purchase-collection',
        async () => {
            if (!workspaceId || !enabled) return []
            const query = startDate || endDate
                ? db.purchase_orders.where('[workspaceId+createdAt]').between(
                    [workspaceId, startDate || Dexie.minKey],
                    [workspaceId, endDate || Dexie.maxKey],
                    true,
                    true
                )
                : db.purchase_orders.where('workspaceId').equals(workspaceId)
            const source = localOrderWorkspace(workspaceId)
                ? await localOrderRows('purchase_orders', workspaceId, startDate, endDate)
                : await query.toArray()
            const rows = source.filter((order) => !order.isDeleted && (
                    !viewOwnScope.isRestricted || order.createdBy === viewOwnScope.userId
                ))
            const [accessiblePartnerIds, accessibleSupplierIds] = await Promise.all([
                getAccessibleBusinessPartnerIdsInLocalCache(
                    workspaceId,
                    rows.map((order) => order.businessPartnerId),
                    'supplier'
                ),
                getAccessibleBusinessPartnerFacetIdsInLocalCache(
                    workspaceId,
                    rows.filter((order) => !order.businessPartnerId).map((order) => order.supplierId),
                    'supplier'
                )
            ])
            return rows
                .filter((order) => order.businessPartnerId
                    ? accessiblePartnerIds.has(order.businessPartnerId)
                    : !order.supplierId || accessibleSupplierIds.has(order.supplierId))
                .map((order) => redactPurchaseOrderForStorageAccess(order, storageAccess))
                .filter((order): order is PurchaseOrder => !!order)
                .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        },
        [workspaceId, startDate, endDate, enabled, storageAccess.signature, viewOwnScope.isRestricted, viewOwnScope.userId]
    )

    useEffect(() => {
        if (enabled && online && workspaceId && shouldUseCloudBusinessData(workspaceId)) {
            fetchTableFromSupabase('purchase_orders', db.purchase_orders, workspaceId)
        }
    }, [enabled, online, workspaceId, viewOwnScope.isRestricted, viewOwnScope.userId])

    const orders = ordersState.data
    return useLiveCollection(orders, Boolean(workspaceId) && enabled && orders === undefined)
}

export function useArchivedPurchaseOrders(workspaceId: string | undefined, enabled = true) {
    const viewOwnScope = useViewOwnRecordScope('orders.view_own')
    const storageAccess = useStorageAccess(workspaceId)

    const ordersState = useOrderReadState(workspaceId, 'archived-purchase', async () => {
        if (!workspaceId || !enabled) return []

        const source = localOrderWorkspace(workspaceId)
            ? await localOrderRows('purchase_orders', workspaceId)
            : await db.purchase_orders.where('workspaceId').equals(workspaceId).toArray()
        const rows = source.filter((order) => (
            !order.isDeleted
            && order.isArchived === true
            && (!viewOwnScope.isRestricted || order.createdBy === viewOwnScope.userId)
        ))
        const [accessiblePartnerIds, accessibleSupplierIds] = await Promise.all([
            getAccessibleBusinessPartnerIdsInLocalCache(
                workspaceId,
                rows.map((order) => order.businessPartnerId),
                'supplier'
            ),
            getAccessibleBusinessPartnerFacetIdsInLocalCache(
                workspaceId,
                rows.filter((order) => !order.businessPartnerId).map((order) => order.supplierId),
                'supplier'
            )
        ])
        return rows
            .filter((order) => order.businessPartnerId
                ? accessiblePartnerIds.has(order.businessPartnerId)
                : !order.supplierId || accessibleSupplierIds.has(order.supplierId))
            .map((order) => redactPurchaseOrderForStorageAccess(order, storageAccess))
            .filter((order): order is PurchaseOrder => !!order)
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    }, [workspaceId, enabled, storageAccess.signature, viewOwnScope.isRestricted, viewOwnScope.userId])

    return ordersState.data ?? []
}

/**
 * Read hooks can redact inaccessible lines, whereas an update would write the
 * full document back to the workspace. This reports whether that full order
 * is safe for the active member to mutate without exposing its hidden lines.
 */
export function useOrderStorageWriteAccess(
    orderId: string | undefined,
    orderType: 'sales' | 'purchase' | undefined,
    workspaceId?: string
) {
    const storageAccess = useStorageAccess(workspaceId)
    const allowedState = useOrderReadState(workspaceId, 'storage-write-access', async () => {
        if (!orderId || !orderType || storageAccess.isReady === false) {
            return false
        }

        const order = orderType === 'sales'
            ? await readOrderForOperation('sales_orders', orderId, workspaceId)
            : await readOrderForOperation('purchase_orders', orderId, workspaceId)
        return !!order
            && !order.isDeleted
            && canAccessOrderForStorageAccess(order, storageAccess)
    }, [orderId, orderType, storageAccess.signature])

    return allowedState.data === true
}

export type OrderRecordLookup<T> =
    | { status: 'loading' }
    | { status: 'found'; order: T }
    | { status: 'not-found' }
    | { status: 'error' }

async function filterSalesOrdersByServiceAccess(
    orders: SalesOrder[],
    accessibleServiceIds: ReadonlySet<string> | null
): Promise<SalesOrder[]> {
    if (orders.length === 0 || accessibleServiceIds === null) return orders

    const productIds = Array.from(new Set(orders.flatMap((order) => order.items.map((item) => item.productId))))
    if (productIds.length === 0) return orders
    const products = await productRowsById(db.products, productIds, orders[0].workspaceId)
    const serviceIds = new Set(
        products
            .filter((product): product is Product => !!product && isService(product))
            .map((product) => product.id)
    )
    return orders.filter((order) => !order.items.some((item) => (
        serviceIds.has(item.productId) && !accessibleServiceIds.has(item.productId)
    )))
}

async function canReadSalesOrderServices(
    order: SalesOrder,
    accessibleServiceIds: ReadonlySet<string> | null
): Promise<boolean> {
    const [filteredOrder] = await filterSalesOrdersByServiceAccess([order], accessibleServiceIds)
    return Boolean(filteredOrder)
}

export function useSalesOrderLookup(orderId: string | undefined, refreshKey = 0): OrderRecordLookup<SalesOrder> {
    const viewOwnScope = useViewOwnRecordScope('orders.view_own', 'sales')
    const permissions = useOptionalWorkspacePermissions()
    const { features, activeWorkspace } = useWorkspace()
    const permissionKeys = permissions?.permissionKeys
    const storageAccess = useStorageAccess(undefined)
    const serviceAccess = useServiceAccessIds(undefined)
    const tracedReadOrderIdRef = useRef<string | undefined>(undefined)
    const lookupState = useOrderReadState(activeWorkspace?.id, 'sales-order-detail', async (): Promise<OrderRecordLookup<SalesOrder>> => {
        if (!serviceAccess.isReady) return { status: 'loading' }
        if (!orderId) return { status: 'not-found' }

        const resolveLookup = async (trace?: CrudTraceHandle): Promise<OrderRecordLookup<SalesOrder>> => {
            const order = await measureSalesOrderStage(
                trace,
                'crudDebugger.stages.salesOrderLocalRead',
                'data',
                () => readOrderForOperation('sales_orders', orderId, activeWorkspace?.id),
                'crudDebugger.details.dexiePersistence'
            )
            if (!order || order.isDeleted) return { status: 'not-found' }
            trace?.setEntityId(order.id)
            trace?.setWorkspaceMode(getWorkspaceDataMode(order.workspaceId))
            if (!viewOwnScope.isCoachOwnOnly && !await canReadSalesOrderServices(order, serviceAccess.ids)) {
                return { status: 'not-found' }
            }

            const visible = viewOwnScope.isCoachOwnOnly || (order.businessPartnerId
                ? await canAccessBusinessPartnerInLocalCache(order.workspaceId, order.businessPartnerId, 'customer')
                : await canAccessBusinessPartnerFacetInLocalCache(order.workspaceId, order.customerId, 'customer'))
            if (!visible) return { status: 'not-found' }

            if (!viewOwnScope.isRestricted || order.createdBy === viewOwnScope.userId) {
                const redactedOrder = redactSalesOrderForStorageAccess(order, storageAccess)
                return redactedOrder ? { status: 'found', order: redactedOrder } : { status: 'not-found' }
            }
            if (viewOwnScope.isCoachOwnOnly) return { status: 'not-found' }

            const linkedSalesAccountAgentIds = await getLinkedSalesAccountAgentIdsForOwnOrders(
                order.workspaceId,
                viewOwnScope.userId,
                activeWorkspace?.id === order.workspaceId && features.agent_sales_accounts
            )
            if (order.salesAccountAgentId && linkedSalesAccountAgentIds.has(order.salesAccountAgentId)) {
                const redactedOrder = redactSalesOrderForStorageAccess(order, storageAccess)
                return redactedOrder ? { status: 'found', order: redactedOrder } : { status: 'not-found' }
            }

            const assignedOrderIds = await getSalesOrderIdsAssignedToLinkedFieldAgent(
                order.workspaceId,
                viewOwnScope.userId,
                getCommissionAssignedOrderAccess(order.workspaceId, permissionKeys)
            )
            const redactedOrder = assignedOrderIds.has(order.id)
                ? redactSalesOrderForStorageAccess(order, storageAccess)
                : undefined
            return redactedOrder ? { status: 'found', order: redactedOrder } : { status: 'not-found' }
        }

        const shouldTraceFirstLookup = isCrudDebuggerEnabled() && tracedReadOrderIdRef.current !== orderId
        if (shouldTraceFirstLookup) tracedReadOrderIdRef.current = orderId
        try {
            return shouldTraceFirstLookup
                ? await runSalesOrderCrud('read', resolveLookup, undefined, orderId)
                : await resolveLookup()
        } catch (error) {
            console.error('[Orders] Failed to resolve sales order from the local cache:', error)
            return { status: 'error' }
        }
    }, [orderId, refreshKey, serviceAccess.ids, serviceAccess.isReady, storageAccess.signature, viewOwnScope.isRestricted, viewOwnScope.isCoachOwnOnly, viewOwnScope.userId, permissionKeys, features.agent_sales_accounts, activeWorkspace?.id])

    return lookupState.error ? { status: 'error' } : lookupState.data ?? { status: 'loading' }
}

export function useSalesOrder(orderId: string | undefined) {
    const lookup = useSalesOrderLookup(orderId)
    return lookup.status === 'found' ? lookup.order : undefined
}

export function useSalesOrderReturns(orderId: string | undefined, workspaceId?: string) {
    const online = useNetworkStatus()
    const serviceAccess = useServiceAccessIds(workspaceId)
    const returns = useOrderReadState<OrderReturn[]>(workspaceId, 'sales-returns', async () => {
        if (!orderId || !serviceAccess.isReady) return []
        const rows = await db.order_returns
            .where('orderId')
            .equals(orderId)
            .and((item) => !item.isDeleted && item.status === 'posted')
            .toArray()
        const order = await readOrderForOperation('sales_orders', orderId, workspaceId)
        if (!order || !(await canReadSalesOrderServices(order, serviceAccess.ids))) return []
        return rows.sort((left, right) => right.returnedAt.localeCompare(left.returnedAt))
    }, [orderId, serviceAccess.ids, serviceAccess.isReady])

    useEffect(() => {
        if (online && workspaceId && shouldUseCloudBusinessData(workspaceId)) {
            void fetchTableFromSupabase('order_returns', db.order_returns, workspaceId, { includeDeleted: true })
            void fetchTableFromSupabase('order_return_items', db.order_return_items, workspaceId, { includeDeleted: true })
        }
    }, [online, workspaceId])

    return returns.data ?? []
}

/** Loads posted returns across a workspace for derived account statements. */
export function useSalesOrderReturnsForWorkspace(workspaceId: string | undefined) {
    const online = useNetworkStatus()
    const serviceAccess = useServiceAccessIds(workspaceId)
    const returns = useOrderReadState<OrderReturn[]>(workspaceId, 'workspace-sales-returns', async () => {
        if (!workspaceId || !serviceAccess.isReady) return []
        const [rows, orders] = await Promise.all([
            db.order_returns.where('workspaceId').equals(workspaceId)
                .and((item) => !item.isDeleted && item.status === 'posted').toArray(),
            localOrderWorkspace(workspaceId) ? localOrderRows('sales_orders', workspaceId)
                : db.sales_orders.where('workspaceId').equals(workspaceId).and((order) => !order.isDeleted).toArray(),
        ])
        const accessibleOrders = await filterSalesOrdersByServiceAccess(orders.filter(order => !order.isDeleted), serviceAccess.ids)
        const accessibleOrderIds = new Set(accessibleOrders.map((order) => order.id))
        return rows.filter((item) => accessibleOrderIds.has(item.orderId))
    }, [workspaceId, serviceAccess.ids, serviceAccess.isReady])

    useEffect(() => {
        if (online && workspaceId && shouldUseCloudBusinessData(workspaceId)) {
            void fetchTableFromSupabase('order_returns', db.order_returns, workspaceId, { includeDeleted: true })
            void fetchTableFromSupabase('order_return_items', db.order_return_items, workspaceId, { includeDeleted: true })
        }
    }, [online, workspaceId])

    return useLiveCollection(returns.data, Boolean(workspaceId) && returns.data === undefined)
}

export function useSalesOrderReturnItems(orderId: string | undefined, workspaceId?: string) {
    const online = useNetworkStatus()
    const serviceAccess = useServiceAccessIds(workspaceId)
    const items = useOrderReadState<OrderReturnItem[]>(workspaceId, 'sales-return-items', async () => {
        if (!orderId || !serviceAccess.isReady) return []
        const [rows, order] = await Promise.all([
            db.order_return_items.where('orderId').equals(orderId).and((item) => !item.isDeleted).toArray(),
            readOrderForOperation('sales_orders', orderId, workspaceId),
        ])
        if (!order || !(await canReadSalesOrderServices(order, serviceAccess.ids))) return []
        return rows
    }, [orderId, serviceAccess.ids, serviceAccess.isReady])

    useEffect(() => {
        if (online && workspaceId && shouldUseCloudBusinessData(workspaceId)) {
            void fetchTableFromSupabase('order_return_items', db.order_return_items, workspaceId, { includeDeleted: true })
        }
    }, [online, workspaceId])

    return items.data ?? []
}

/**
 * Return rows are stored independently from the order so they can be audited.
 * Pages that mirror sales orders need this workspace-level view to project the
 * returned quantity onto each order line.
 */
export function useSalesOrderReturnItemsForWorkspace(workspaceId?: string) {
    const online = useNetworkStatus()
    const serviceAccess = useServiceAccessIds(workspaceId)
    const items = useOrderReadState<OrderReturnItem[]>(workspaceId, 'workspace-sales-return-items', async () => {
        if (!workspaceId || !serviceAccess.isReady) return []
        const [rows, orders] = await Promise.all([
            db.order_return_items.where('workspaceId').equals(workspaceId).and((item) => !item.isDeleted).toArray(),
            localOrderWorkspace(workspaceId) ? localOrderRows('sales_orders', workspaceId)
                : db.sales_orders.where('workspaceId').equals(workspaceId).and((order) => !order.isDeleted).toArray(),
        ])
        const accessibleOrders = await filterSalesOrdersByServiceAccess(orders.filter(order => !order.isDeleted), serviceAccess.ids)
        const accessibleOrderIds = new Set(accessibleOrders.map((order) => order.id))
        return rows.filter((item) => accessibleOrderIds.has(item.orderId))
    }, [workspaceId, serviceAccess.ids, serviceAccess.isReady])

    useEffect(() => {
        if (online && workspaceId && shouldUseCloudBusinessData(workspaceId)) {
            void fetchTableFromSupabase('order_return_items', db.order_return_items, workspaceId, { includeDeleted: true })
        }
    }, [online, workspaceId])

    return useLiveCollection(items.data, Boolean(workspaceId) && items.data === undefined)
}

/** Project immutable return rows onto order line items for sales-history and analytics views. */
export function applySalesOrderReturnQuantities(
    orders: readonly SalesOrder[],
    returnItems: readonly OrderReturnItem[]
): SalesOrder[] {
    const returnedByOrderAndItem = new Map<string, number>()

    for (const returnItem of returnItems) {
        if (returnItem.isDeleted) continue
        const key = `${returnItem.orderId}:${returnItem.orderItemId}`
        const quantity = roundQuantity(Math.max(0, Number(returnItem.quantity || 0)))
        returnedByOrderAndItem.set(key, roundQuantity((returnedByOrderAndItem.get(key) || 0) + quantity))
    }

    return orders.map((order) => {
        const items = order.items.map((item) => {
            const returnedQuantity = returnedByOrderAndItem.get(`${order.id}:${item.id}`)
            if (returnedQuantity === undefined) return item

            return {
                ...item,
                returnedQuantity: Math.min(getOrderLineInventoryQuantity(item), returnedQuantity)
            }
        })

        return { ...order, items }
    })
}

export function usePurchaseOrderLookup(orderId: string | undefined, refreshKey = 0): OrderRecordLookup<PurchaseOrder> {
    const viewOwnScope = useViewOwnRecordScope('orders.view_own')
    const storageAccess = useStorageAccess(undefined)
    const { activeWorkspace } = useWorkspace()
    const lookupState = useOrderReadState(activeWorkspace?.id, 'purchase-order-detail', async (): Promise<OrderRecordLookup<PurchaseOrder>> => {
        try {
            if (!orderId) return { status: 'not-found' }
            const order = await readOrderForOperation('purchase_orders', orderId, activeWorkspace?.id)
            if (!order || order.isDeleted) return { status: 'not-found' }

            const visible = order.businessPartnerId
                ? await canAccessBusinessPartnerInLocalCache(order.workspaceId, order.businessPartnerId, 'supplier')
                : await canAccessBusinessPartnerFacetInLocalCache(order.workspaceId, order.supplierId, 'supplier')
            const redactedOrder = visible && (!viewOwnScope.isRestricted || order.createdBy === viewOwnScope.userId)
                ? redactPurchaseOrderForStorageAccess(order, storageAccess)
                : undefined
            return redactedOrder ? { status: 'found', order: redactedOrder } : { status: 'not-found' }
        } catch (error) {
            console.error('[Orders] Failed to resolve purchase order from the local cache:', error)
            return { status: 'error' }
        }
    }, [orderId, refreshKey, storageAccess.signature, viewOwnScope.isRestricted, viewOwnScope.userId])

    return lookupState.error ? { status: 'error' } : lookupState.data ?? { status: 'loading' }
}

export function usePurchaseOrder(orderId: string | undefined) {
    const lookup = usePurchaseOrderLookup(orderId)
    return lookup.status === 'found' ? lookup.order : undefined
}

export function useOrderInstallments(orderId: string | undefined, workspaceId?: string) {
    const online = useNetworkStatus()
    const installments = useLiveQuery<OrderInstallment[]>(
        () => orderId
            ? db.order_installments
                .where('orderId')
                .equals(orderId)
                .and((item) => !item.isDeleted)
                .sortBy('installmentNo')
            : Promise.resolve([] as OrderInstallment[]),
        [orderId]
    )
    const installmentWorkspaceId = installments?.[0]?.workspaceId

    useEffect(() => {
        const resolvedWorkspaceId = workspaceId || installmentWorkspaceId
        if (online && resolvedWorkspaceId && shouldUseCloudBusinessData(resolvedWorkspaceId)) {
            void fetchTableFromSupabase('order_installments', db.order_installments, resolvedWorkspaceId)
        }
    }, [installmentWorkspaceId, online, workspaceId])

    return installments ?? []
}

export function useWorkspaceOrderInstallments(workspaceId: string | undefined) {
    const online = useNetworkStatus()
    const installments = useLiveQuery<OrderInstallment[]>(
        () => workspaceId
            ? db.order_installments
                .where('workspaceId')
                .equals(workspaceId)
                .and((item) => !item.isDeleted)
                .toArray()
            : Promise.resolve([] as OrderInstallment[]),
        [workspaceId]
    )

    useEffect(() => {
        if (online && workspaceId && shouldUseCloudBusinessData(workspaceId)) {
            void fetchTableFromSupabase('order_installments', db.order_installments, workspaceId)
        }
    }, [online, workspaceId])

    return installments ?? []
}

function hasSameRebuiltOrderInstallmentState(existing: OrderInstallment, rebuilt: OrderInstallment) {
    return existing.orderId === rebuilt.orderId
        && existing.orderType === rebuilt.orderType
        && existing.installmentNo === rebuilt.installmentNo
        && existing.dueDate === rebuilt.dueDate
        && Math.abs(Number(existing.plannedAmount) - Number(rebuilt.plannedAmount)) <= ORDER_AMOUNT_EPSILON
        && Math.abs(Number(existing.paidAmount) - Number(rebuilt.paidAmount)) <= ORDER_AMOUNT_EPSILON
        && Math.abs(Number(existing.balanceAmount) - Number(rebuilt.balanceAmount)) <= ORDER_AMOUNT_EPSILON
        && existing.status === rebuilt.status
        && (existing.paidAt ?? null) === (rebuilt.paidAt ?? null)
}

export async function rebuildOrderPaymentState(
    orderType: OrderType,
    orderId: string,
    options: {
        throwOnOrderSyncError?: boolean
        /** Customer payment state does not affect commission eligibility. */
        skipCommissionReconcile?: boolean
        deferOrderSync?: boolean
        preserveRemoteItemSnapshots?: boolean
        trace?: CrudTraceHandle
    } = {}
) {
    const orderTable = orderType === 'sales' ? db.sales_orders : db.purchase_orders
    const sourceType = orderType === 'sales' ? 'sales_order' : 'purchase_order'
    const order = await measureSalesOrderStage(
        options.trace,
        'crudDebugger.stages.salesOrderLocalRead',
        'data',
        () => readOrderForOperation(orderType === 'sales' ? 'sales_orders' : 'purchase_orders', orderId),
        'crudDebugger.details.dexiePersistence'
    )
    if (!order || order.isDeleted) {
        throw new Error('Order not found')
    }

    const now = new Date().toISOString()
    const activePayments = await measureSalesOrderStage(
        options.trace,
        'crudDebugger.stages.orderPaymentHistory',
        'data',
        () => listActiveOrderPayments(order.workspaceId, sourceType, order.id),
        'crudDebugger.details.orderPaymentHistoryBoundary'
    )
    const paidAmount = roundOrderAmount(
        activePayments.reduce((sum, payment) => sum + payment.amount, 0),
        order.currency
    )
    const total = roundOrderAmount(Math.max(0, Number(order.total || 0)), order.currency)
    if (paidAmount - total > ORDER_AMOUNT_EPSILON) {
        throw new Error('Order payment total exceeds the order balance')
    }

    const normalizedPaidAmount = paidAmount > total ? total : paidAmount
    const balanceAmount = roundOrderAmount(Math.max(total - normalizedPaidAmount, 0), order.currency)
    const paymentStatus: OrderPaymentStatus = balanceAmount <= 0
        ? 'paid'
        : paidAmount > 0
            ? 'partial'
            : 'unpaid'
    const latestPayment = activePayments.at(-1)
    const installmentRows = await measureSalesOrderStage(
        options.trace,
        'crudDebugger.stages.orderPaymentInstallmentRead',
        'data',
        () => db.order_installments
            .where('orderId')
            .equals(order.id)
            .and((item) => !item.isDeleted)
            .sortBy('installmentNo'),
        'crudDebugger.details.dexiePersistence'
    )
    const allocatablePayments = activePayments
        .filter((payment) => payment.metadata?.isDownPayment !== true)
        .map((payment) => ({
            id: payment.id,
            amount: payment.amount,
            paidAt: payment.paidAt,
            targetInstallmentId: payment.sourceSubrecordId || null
        }))
    const rebuiltInstallmentRows = rebuildOrderInstallmentsFromPayments(
        installmentRows,
        allocatablePayments,
        order.currency,
        now
    )
    const existingInstallmentsById = new Map(installmentRows.map((item) => [item.id, item]))
    const installmentsToPersist: OrderInstallment[] = []
    const installmentsToSync: OrderInstallment[] = []
    for (const rebuilt of rebuiltInstallmentRows) {
        const existing = existingInstallmentsById.get(rebuilt.id)
        const hasSameState = existing ? hasSameRebuiltOrderInstallmentState(existing, rebuilt) : false
        if (hasSameState && existing?.syncStatus === 'synced') {
            continue
        }

        const updatedInstallment = {
            ...rebuilt,
            updatedAt: now,
            version: rebuilt.version + 1,
            ...getSyncMetadata(order.workspaceId, now)
        }
        installmentsToPersist.push(updatedInstallment)
        installmentsToSync.push(updatedInstallment)
    }
    const nextDueDate = rebuiltInstallmentRows.find((item) => item.balanceAmount > 0)?.dueDate || null
    const hasRemoteOrderSnapshot = options.preserveRemoteItemSnapshots
        ?? (order.syncStatus === 'synced' || activePayments.some((payment) => payment.syncStatus === 'synced'))
    const preserveRemoteItemSnapshots = order.status !== 'draft' && hasRemoteOrderSnapshot
    let rebuiltPaymentMethod: OrderPaymentMethod | undefined =
        (latestPayment?.paymentMethod as OrderPaymentMethod | undefined) || order.paymentMethod || 'cash'
    if (orderType === 'sales' && rebuiltPaymentMethod !== order.paymentMethod) {
        try {
            await assertSalesOrderHidePermissions(order.workspaceId, { paymentMethod: rebuiltPaymentMethod })
        } catch (error) {
            if (error instanceof Error && error.message === 'sales_order_payment_method_not_allowed') {
                // A reversal or payment rebuild can expose an older historical
                // method. Keep the saved order method stable when that method
                // is now prohibited for this staff member.
                rebuiltPaymentMethod = order.paymentMethod
            } else {
                throw error
            }
        }
    }
    const updated = {
        ...order,
        isPaid: paymentStatus === 'paid',
        paymentStatus,
        paidAmount: normalizedPaidAmount,
        balanceAmount,
        paidAt: paymentStatus === 'paid' ? latestPayment?.paidAt || now : null,
        paymentMethod: rebuiltPaymentMethod,
        nextDueDate,
        updatedAt: now,
        version: order.version + 1,
        ...getSyncMetadata(order.workspaceId, now)
    } as SalesOrder | PurchaseOrder

    await measureSalesOrderStage(options.trace, 'crudDebugger.stages.salesOrderLocalWrite', 'persistence', async () => {
        if (installmentsToPersist.length > 0) {
            await db.transaction('rw', [orderTable, db.order_installments], async () => {
                await orderTable.put(updated as SalesOrder & PurchaseOrder)
                await db.order_installments.bulkPut(installmentsToPersist)
            })
            return
        }

        await orderTable.put(updated as SalesOrder & PurchaseOrder)
    }, 'crudDebugger.details.dexiePersistence')

    const syncTasks: Array<Promise<unknown>> = []
    if (!options.deferOrderSync) {
        syncTasks.push(Promise.resolve(measureSalesOrderStage(
            options.trace,
            'crudDebugger.stages.orderPaymentOrderSync',
            'network',
            () => syncUpsertEntities(
                orderType === 'sales' ? 'sales_orders' : 'purchase_orders',
                [updated as unknown as Record<string, unknown> & { id: string; version: number }],
                order.workspaceId,
                {
                    throwOnNonRetriableError: options.throwOnOrderSyncError,
                    trace: options.trace,
                    // A synced order past Draft has immutable lines. Payment-state
                    // writes keep that server snapshot and only need the assigned number.
                    ...(preserveRemoteItemSnapshots ? { omitFields: ['items'] } : {}),
                    includeRemoteOrderItems: !(preserveRemoteItemSnapshots && order.syncStatus === 'synced')
                }
            ),
            'crudDebugger.details.salesOrderRemoteRoundTrip'
        )))
    }
    syncTasks.push(Promise.resolve(measureSalesOrderStage(
        options.trace,
        'crudDebugger.stages.orderPaymentInstallmentSync',
        'network',
        () => syncUpsertEntities(
            'order_installments',
            installmentsToSync as unknown as Array<Record<string, unknown> & { id: string; version: number }>,
            order.workspaceId,
            { trace: options.trace }
        ),
        'crudDebugger.details.salesOrderRemoteRoundTrip'
    )))
    await Promise.all(syncTasks)

    if (!options.deferOrderSync) invalidateOrdersList(order.workspaceId, orderType)

    if (orderType === 'sales') {
        const salesOrder = updated as SalesOrder
        if (!options.skipCommissionReconcile) {
            await measureSalesOrderStage(
                options.trace,
                'crudDebugger.stages.orderPaymentCommission',
                'data',
                () => reconcileSalesOrderCommissionBestEffort(
                    order.workspaceId,
                    salesOrder.id,
                    latestPayment?.createdBy ?? null
                )
            )
        }
        if (!localOrderWorkspace(order.workspaceId)) await measureSalesOrderStage(
            options.trace,
            'crudDebugger.stages.salesOrderSummary',
            'response',
            () => recalculateCustomerAndPartnerSummaries(
                order.workspaceId,
                salesOrder.customerId,
                salesOrder.businessPartnerId
            ),
            'crudDebugger.details.salesOrderSummaryBoundary'
        )
    } else {
        const purchaseOrder = updated as PurchaseOrder
        if (!localOrderWorkspace(order.workspaceId)) await measureSalesOrderStage(
            options.trace,
            'crudDebugger.stages.salesOrderSummary',
            'response',
            () => recalculateSupplierAndPartnerSummaries(
                order.workspaceId,
                purchaseOrder.supplierId,
                purchaseOrder.businessPartnerId
            ),
            'crudDebugger.details.salesOrderSummaryBoundary'
        )
    }

    return updated
}

async function recordOrderPaymentInternal(
    workspaceId: string,
    input: {
        orderType: OrderType
        orderId: string
        installmentId?: string | null
        amount: number
        paymentMethod: Exclude<OrderPaymentMethod, 'loan' | 'installments'>
        paidAt: string
        idempotencyKey?: string
        note?: string | null
        createdBy?: string | null
        accountId?: string | null
        accountNameSnapshot?: string | null
    },
    trace?: CrudTraceHandle
) {
    const sourceType = input.orderType === 'sales' ? 'sales_order' : 'purchase_order'
    const order = await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderLocalRead',
        'data',
        () => readOrderForOperation(input.orderType === 'sales' ? 'sales_orders' : 'purchase_orders', input.orderId, workspaceId),
        'crudDebugger.details.dexiePersistence'
    )
    if (!order || order.isDeleted || order.workspaceId !== workspaceId) {
        throw new Error('Order not found')
    }
    await measureSalesOrderStage(trace, 'crudDebugger.stages.orderPaymentValidation', 'application', async () => {
        if (input.orderType === 'sales') {
            await assertSalesOrderHidePermissions(workspaceId, { paymentMethod: input.paymentMethod })
        }
        await assertNoPendingFinancedOrderCancellation(workspaceId, order.id)
        if (isOrderFinancingMethod(order.paymentMethod) || order.linkedLoanId) {
            throw new Error('financed_order_payments_managed_in_loan_module')
        }
        if (order.isLocked) {
            throw new Error('locked_order_immutable')
        }
    })

    const activePayments = await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.orderPaymentHistory',
        'data',
        () => listActiveOrderPayments(workspaceId, sourceType, order.id),
        'crudDebugger.details.orderPaymentHistoryBoundary'
    )
    const activePaidAmount = roundOrderAmount(
        activePayments.reduce((sum, payment) => sum + payment.amount, 0),
        order.currency
    )
    const total = roundOrderAmount(Math.max(0, Number(order.total || 0)), order.currency)
    const amount = roundOrderAmount(Number(input.amount || 0), order.currency)
    if (activePaidAmount - total > ORDER_AMOUNT_EPSILON) {
        const repairedPayment = await measureSalesOrderStage(
            trace,
            'crudDebugger.stages.orderPaymentRepair',
            'application',
            async () => {
                const repaired = await repairStaleFullOrderPaymentAttempts(workspaceId, order, activePayments, {
                    amount,
                    installmentId: input.installmentId
                })
                if (!repaired) {
                    throw new Error('Order payment total exceeds the order balance')
                }
                return repaired
            },
            'crudDebugger.details.orderPaymentRepairBoundary'
        )

        const updatedOrder = await measureSalesOrderStage(
            trace,
            'crudDebugger.stages.orderPaymentFinalize',
            'response',
            () => rebuildOrderPaymentState(input.orderType, order.id, {
                skipCommissionReconcile: true,
                trace
            }),
            'crudDebugger.details.orderPaymentFinalizeBoundary'
        )
        return { order: updatedOrder, transaction: repairedPayment }
    }

    const balanceAmount = roundOrderAmount(Math.max(total - activePaidAmount, 0), order.currency)
    await measureSalesOrderStage(trace, 'crudDebugger.stages.orderPaymentBalanceValidation', 'application', () => {
        if (amount <= 0) {
            throw new Error('Invalid payment amount')
        }
        if (balanceAmount > ORDER_AMOUNT_EPSILON && amount - balanceAmount > ORDER_AMOUNT_EPSILON) {
            throw new Error('Payment amount cannot exceed the remaining balance')
        }
    })
    if (balanceAmount <= ORDER_AMOUNT_EPSILON) {
        const { updatedOrder, latestPayment } = await measureSalesOrderStage(
            trace,
            'crudDebugger.stages.orderPaymentFinalize',
            'response',
            async () => {
                const updatedOrder = await rebuildOrderPaymentState(input.orderType, order.id, {
                    skipCommissionReconcile: true,
                    trace
                })
                const latestPayment = activePayments.at(-1)
                if (!latestPayment) {
                    throw new Error('Payment amount cannot exceed the remaining balance')
                }
                return { updatedOrder, latestPayment }
            },
            'crudDebugger.details.orderPaymentFinalizeBoundary'
        )
        return { order: updatedOrder, transaction: latestPayment }
    }
    let installment: OrderInstallment | undefined
    if (input.installmentId) {
        installment = await measureSalesOrderStage(
            trace,
            'crudDebugger.stages.orderPaymentInstallmentRead',
            'data',
            () => db.order_installments.get(input.installmentId!),
            'crudDebugger.details.dexiePersistence'
        )
        if (!installment || installment.isDeleted || installment.orderId !== order.id) {
            throw new Error('Order installment not found')
        }
    }

    const { appendPaymentTransaction } = await awaitStockDependency(import('./payments'))
    const transaction = await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderPayment',
        'unknown',
        () => appendPaymentTransaction(workspaceId, {
            id: input.idempotencyKey || generateId(),
            idempotent: true,
            atomicOrderPayment: true,
            sourceModule: 'orders',
            sourceType,
            sourceRecordId: order.id,
            sourceSubrecordId: installment?.id || null,
            direction: input.orderType === 'sales' ? 'incoming' : 'outgoing',
            amount,
            currency: order.currency,
            paymentMethod: input.paymentMethod,
            paidAt: input.paidAt,
            counterpartyName: input.orderType === 'sales'
                ? (order as SalesOrder).customerName
                : (order as PurchaseOrder).supplierName,
            referenceLabel: order.orderNumber,
            note: input.note || null,
            createdBy: input.createdBy || null,
            accountId: input.accountId ?? null,
            accountNameSnapshot: input.accountNameSnapshot ?? null,
            metadata: {
                orderStatus: order.status,
                orderType: input.orderType,
                installmentNo: installment?.installmentNo || null
            }
        }),
        'crudDebugger.details.salesOrderPaymentBoundary'
    )
    try {
        const updatedOrder = await measureSalesOrderStage(
            trace,
            'crudDebugger.stages.orderPaymentFinalize',
            'response',
            () => rebuildOrderPaymentState(input.orderType, order.id, {
                throwOnOrderSyncError: true,
                preserveRemoteItemSnapshots: transaction.syncStatus === 'synced',
                skipCommissionReconcile: true,
                trace
            }),
            'crudDebugger.details.orderPaymentFinalizeBoundary'
        )
        return { order: updatedOrder, transaction }
    } catch (error) {
        try {
            const { reversePaymentTransaction } = await awaitStockDependency(import('./payments'))
            await measureSalesOrderStage(
                trace,
                'crudDebugger.stages.orderPaymentRollback',
                'unknown',
                () => reversePaymentTransaction(workspaceId, transaction.id, {
                    createdBy: input.createdBy || null,
                    note: 'Automatically reversed because the linked order could not be synced.'
                }),
                'crudDebugger.details.salesOrderPaymentBoundary'
            )
        } catch (reversalError) {
            console.error('[Orders] Failed to reverse payment after order sync failure:', reversalError)
            throw new Error(
                `${error instanceof Error ? error.message : 'The order could not be synced.'} `
                + 'The payment was posted but could not be reversed automatically; reverse it from Payments before retrying.'
            )
        }

        throw error
    }
}

export function recordOrderPayment(
    workspaceId: string,
    input: {
        orderType: OrderType
        orderId: string
        installmentId?: string | null
        amount: number
        paymentMethod: Exclude<OrderPaymentMethod, 'loan' | 'installments'>
        paidAt: string
        idempotencyKey?: string
        note?: string | null
        createdBy?: string | null
        accountId?: string | null
        accountNameSnapshot?: string | null
    },
    parentTrace?: CrudTraceHandle
) {
    const execute = (trace: CrudTraceHandle | undefined) => recordOrderPaymentInternal(workspaceId, input, trace)
    if (parentTrace) return execute(parentTrace)
    if (!isCrudDebuggerEnabled()) return execute(undefined)
    return runCrudOperation({
        action: 'update',
        entityKey: input.orderType === 'sales' ? 'salesOrder' : 'purchaseOrder',
        entityId: input.orderId,
        workspaceId
    }, execute)
}

async function buildSalesOrderEntity(
    workspaceId: string,
    data: CreateOrderInput<SalesOrder>,
    createdBy?: string | null,
    options?: Pick<OrderFormSaveOptions, 'orderId'>
) {
    const now = new Date().toISOString()
    const orderNumber = await getInitialOrderNumber('sales_orders', workspaceId)
    const status = data.status || 'draft'
    const salesAccount = await resolveSalesAccountAgentCounterparty(workspaceId, data.salesAccountAgentId)
    const counterparty = salesAccount
        ? await normalizeSalesOrderCounterparty({
            businessPartnerId: salesAccount.partner.id,
            customerId: salesAccount.partner.id,
            customerName: salesAccount.partner.partnerName
        })
        : await normalizeSalesOrderCounterparty(data)
    const paymentState = normalizeOrderPaymentState(data, now)
    const workspace = await db.workspaces.get(workspaceId)
    // This is a new order, including duplicates. Always snapshot the current
    // workspace setting rather than inheriting a source order's historical lane.
    const commissionEnabled = data.commissionEnabled ?? true
    const commissionMode = commissionEnabled
        ? (workspace?.sales_agent_commission_mode === 'tracked'
            ? 'tracked' as const
            : 'payable' as const)
        : null
    const order = buildBaseEntity(workspaceId, {
        ...data,
        salesAccountAgentId: salesAccount?.agent.id ?? null,
        commissionEnabled,
        commissionMode,
        commissionModeCapturedAt: commissionEnabled ? now : null,
        ...paymentState,
        ...counterparty,
        orderNumber,
        sourceChannel: data.sourceChannel ?? 'manual',
        marketplaceOrderId: data.marketplaceOrderId ?? null,
        status,
        createdBy: createdBy ?? null
    }, options) as SalesOrder
    const confirmedAdjustments = normalizeOrderAdjustments(order.orderAdjustments, order.currency)
    if (confirmedAdjustments.length > 0) order.orderAdjustments = confirmedAdjustments
    else delete order.orderAdjustments
    order.nextDueDate = isOrderFinancingMethod(order.paymentMethod) ? order.firstDueDate || null : null

    await assertOrderStorageAccess(order)

    return order
}

/** Resolve the creator for a selected Coach platform agent against authoritative workspace data. */
export async function resolveSocialOrderAgentCreator(workspaceId: string, agentId: string): Promise<string> {
    const agent = await db.agents.get(agentId)
    const linkedUserId = agent?.linkedUserId?.trim()
    if (
        !agent
        || agent.workspaceId !== workspaceId
        || agent.isDeleted
        || agent.agentType !== 'seller'
        || !linkedUserId
    ) {
        throw new Error('social_order_agent_creator_invalid')
    }

    if (usesLocalStockExecution(workspaceId)) {
        const [linkedUser, linkedProfile] = await Promise.all([
            db.users.get(linkedUserId),
            db.profiles.get(linkedUserId)
        ])
        const isLinkedWorkspaceUser = Boolean(
            (linkedUser && linkedUser.workspaceId === workspaceId && !linkedUser.isDeleted)
            || (linkedProfile && linkedProfile.workspaceId === workspaceId)
        )
        if (!isLinkedWorkspaceUser) throw new Error('social_order_agent_creator_invalid')
        return linkedUserId
    }

    if (!isOnline(workspaceId)) {
        throw new Error('social_order_agent_creator_requires_connection')
    }

    const { data, error } = await runMutation('sales_orders.social_creator.resolve', () => supabase.rpc(
        'resolve_social_order_agent_creator',
        { p_workspace_id: workspaceId, p_agent_id: agentId }
    ))
    if (error) {
        const errorText = [error.message, error.details, error.hint].filter(Boolean).join(' ')
        if (errorText.includes('social_order_agent_creator_invalid')) {
            throw new Error('social_order_agent_creator_invalid')
        }
        throw normalizeSupabaseActionError(error)
    }
    if (typeof data !== 'string' || !data.trim()) {
        throw new Error('social_order_agent_creator_invalid')
    }
    return data.trim()
}

async function createSalesOrderInternal(
    workspaceId: string,
    data: CreateOrderInput<SalesOrder>,
    createdBy?: string | null,
    options?: OrderFormSaveOptions
): Promise<SalesOrder> {
    reportOrderSaveProgress(options, 'preparing')
    if (options?.orderId) options.trace?.setEntityId(options.orderId)
    if (options?.orderId) {
        const saved = await measureSalesOrderStage(
            options.trace,
            'crudDebugger.stages.salesOrderLocalRead',
            'data',
            () => readOrderForOperation('sales_orders', options.orderId!, workspaceId),
            'crudDebugger.details.dexiePersistence'
        )
        if (saved && saved.workspaceId !== workspaceId) throw new Error('Sales order workspace mismatch')
        if (saved && !saved.isDeleted && saved.status === 'draft' && (data.status ?? 'draft') === 'draft') {
            // A retry of creation must not reset a subsequently edited draft or its version.
            if (saved.syncStatus !== 'synced' || options.requireRemoteConfirmation) {
                await syncUpsertEntities('sales_orders', [saved as unknown as Record<string, unknown> & { id: string; version: number }], workspaceId,
                    { requireRemoteConfirmation: options.requireRemoteConfirmation, trace: options.trace })
            }
            const confirmed = (await measureSalesOrderStage(
                options.trace,
                'crudDebugger.stages.salesOrderResponse',
                'response',
                () => readOrderForOperation('sales_orders', saved.id, workspaceId),
                'crudDebugger.details.salesOrderAtomicResponse'
            )) as SalesOrder
            if (!isOrderApprovalRequested(confirmed)) {
                await appendInitialOrderPaymentTransaction('sales', confirmed, {
                    ...options,
                    ...(shouldUseCloudBusinessData(workspaceId) && isOnline(workspaceId)
                        ? { initialSalesOrder: sanitizeSyncPayload('sales_orders', confirmed as unknown as Record<string, unknown>) }
                        : {})
                })
            }
            invalidateOrdersList(workspaceId, 'sales')
            if (!localOrderWorkspace(workspaceId)) await measureSalesOrderStage(
                options.trace,
                'crudDebugger.stages.salesOrderSummary',
                'response',
                () => refreshSavedSalesOrderSummaries([confirmed], options),
                'crudDebugger.details.salesOrderSummaryBoundary'
            )
            reportOrderSaveProgress(options, 'complete')
            return confirmed
        }
    }
    await assertSalesOrderHidePermissions(workspaceId, {
        paymentMethod: data.paymentMethod ?? 'cash',
        status: data.status ?? 'draft'
    })
    const order = await measureSalesOrderStage(
        options?.trace,
        'crudDebugger.stages.salesOrderPreparation',
        'application',
        () => buildSalesOrderEntity(workspaceId, data, createdBy, options)
    )
    options?.trace?.setEntityId(order.id)
    const status = order.status

    await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderMinimumPrices', 'application', () => assertSalesOrderMinimumPrices(order, options))
    // The hosted write checks current products and service access atomically. A confirmed draft save need not wait on a
    // catalog-wide IndexedDB hydration before submitting that same validation.
    // Other paths must validate locally before any financial/inventory effect
    // or before accepting a write for offline replay.
    const usesHostedProductValidationForDraft = status === 'draft'
        && options?.requireRemoteConfirmation
        && shouldUseCloudBusinessData(workspaceId)
        && isOnline(workspaceId)
    if (!usesHostedProductValidationForDraft) {
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderProductAvailability', 'data', () => assertSalesOrderProductsAvailable(order))
    }

    if (status === 'pending' || status === 'completed') {
        if (isOrderFinancingMethod(order.paymentMethod)) {
            throw new Error('Financed orders must be activated from draft')
        }
        if (!order.isPaid) {
            throw new Error('non_financed_order_must_be_paid')
        }
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderStockAvailability', 'data', () => assertSalesStockAvailable(order))
    }

    // The hosted parent and initial payment must commit together: payment
    // guards require the parent, and account rejection must roll back both.
    if (!isOrderApprovalRequested(order)) {
        reportOrderSaveProgress(options, 'payment')
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderPayment', 'unknown', () => appendInitialOrderPaymentTransaction('sales', order, {
            ...options,
            ...(shouldUseCloudBusinessData(workspaceId) && isOnline(workspaceId)
                ? { initialSalesOrder: sanitizeSyncPayload('sales_orders', order as unknown as Record<string, unknown>) }
                : {})
        }), 'crudDebugger.details.salesOrderPaymentBoundary')
    }
    const atomicallySavedOrder = await measureSalesOrderStage(
        options?.trace,
        'crudDebugger.stages.salesOrderLocalRead',
        'data',
        () => readOrderForOperation('sales_orders', order.id, workspaceId),
        'crudDebugger.details.dexiePersistence'
    )
    if (atomicallySavedOrder?.syncStatus === 'synced') Object.assign(order, atomicallySavedOrder)
    await measureSalesOrderStage(
        options?.trace,
        'crudDebugger.stages.salesOrderLocalWrite',
        'persistence',
        () => db.sales_orders.put(order),
        'crudDebugger.details.dexiePersistence'
    )

    if (status === 'completed') {
        let locallyCommittedOrder: SalesOrder | undefined
        const fulfillment = await measureSalesOrderStage(
            options?.trace,
            'crudDebugger.stages.salesOrderInventory',
            'unknown',
            () => deductInventoryForSalesOrder(order, 0, undefined, localOrderWorkspace(workspaceId) ? async (items) => {
                const now = new Date().toISOString()
                locallyCommittedOrder = { ...order, items, actualDeliveryDate: now, updatedAt: now, version: order.version + 1 }
                await db.sales_orders.put(locallyCommittedOrder)
            } : undefined),
            'crudDebugger.details.salesOrderInventoryBoundary'
        )
        if (locallyCommittedOrder) Object.assign(order, locallyCommittedOrder)
        else {
            order.items = fulfillment.updatedItems
            const now = new Date().toISOString()
            order.actualDeliveryDate = now
            order.updatedAt = now
            order.version += 1
            await measureSalesOrderStage(
                options?.trace,
                'crudDebugger.stages.salesOrderLocalWrite',
                'persistence',
                () => db.sales_orders.put(order),
                'crudDebugger.details.dexiePersistence'
            )
        }
    } else if (status === 'pending') {
        order.reservedAt = order.reservedAt || new Date().toISOString()
        order.updatedAt = new Date().toISOString()
        order.version += 1
        await measureSalesOrderStage(
            options?.trace,
            'crudDebugger.stages.salesOrderLocalWrite',
            'persistence',
            () => db.sales_orders.put(order),
            'crudDebugger.details.dexiePersistence'
        )
    }

    reportOrderSaveProgress(options, 'saving')
    if (atomicallySavedOrder?.syncStatus !== 'synced' || status !== 'draft') await syncUpsertEntities(
        'sales_orders',
        [order as unknown as Record<string, unknown> & { id: string; version: number }],
        workspaceId,
        {
            requireRemoteConfirmation: options?.requireRemoteConfirmation,
            // A new unpaid/simple-loan draft has never posted an order
            // payment. Do not join unrelated payment-table hydration just
            // to discover that there are no references to update. The saved
            // draft retry branch above deliberately keeps the repair path.
            skipOrderPaymentReferenceSync: status === 'draft' && (isOrderApprovalRequested(order)
                || isSimpleOrderLoan(order)
                || (isOrderFinancingMethod(order.paymentMethod) ? order.initialPaymentAmount || 0 : order.paidAmount) <= 0),
            trace: options?.trace
        }
    )
    reportOrderSaveProgress(options, 'confirming')
    await synchronizeSalesAccountCommissionBeneficiaryBestEffort(workspaceId, order.id, createdBy)
    const createdOrder = (await measureSalesOrderStage(
        options?.trace,
        'crudDebugger.stages.salesOrderResponse',
        'response',
        () => readOrderForOperation('sales_orders', order.id, workspaceId),
        'crudDebugger.details.salesOrderAtomicResponse'
    )) as SalesOrder

    if (!isOrderApprovalRequested(createdOrder)) {
        await measureSalesOrderStage(
            options?.trace,
            'crudDebugger.stages.salesOrderPayment',
            'unknown',
            () => appendInitialOrderPaymentTransaction('sales', createdOrder, options),
            'crudDebugger.details.salesOrderPaymentBoundary'
        )
    }

    if (createdOrder.status === 'completed') {
        await reconcileSalesOrderCommissionBestEffort(workspaceId, createdOrder.id, createdBy)
    }

    invalidateOrdersList(workspaceId, 'sales')
    if (!localOrderWorkspace(workspaceId)) await measureSalesOrderStage(
        options?.trace,
        'crudDebugger.stages.salesOrderSummary',
        'response',
        () => refreshSavedSalesOrderSummaries([createdOrder], options),
        'crudDebugger.details.salesOrderSummaryBoundary'
    )
    reportOrderSaveProgress(options, 'complete')
    return createdOrder
}

export function createSalesOrder(
    workspaceId: string,
    data: CreateOrderInput<SalesOrder>,
    createdBy?: string | null,
    options?: OrderFormSaveOptions
) {
    return runSalesOrderCrud('create', (trace) => createSalesOrderInternal(
        workspaceId,
        data,
        createdBy,
        { ...options, trace }
    ), workspaceId, options?.orderId, options?.trace)
}

type CompletedQuickSalesOrderRpcResult = {
    order?: Record<string, unknown> | null
    payment?: Record<string, unknown> | null
    inventory?: Array<Record<string, unknown>> | null
    stock_batches?: Array<Record<string, unknown>> | null
}

function normalizeCompletedQuickOrderRpcEntity<T extends { updatedAt?: string }>(
    row: Record<string, unknown>,
    syncedAt: string
) {
    return {
        ...(toCamelCase(row) as unknown as T),
        syncStatus: 'synced' as const,
        lastSyncedAt: syncedAt
    }
}

async function applyCompletedQuickOrderRpcResult(
    workspaceId: string,
    result: CompletedQuickSalesOrderRpcResult
) {
    if (!result.order) {
        throw new Error('Quick Order completion did not return the completed order')
    }

    const syncedAt = new Date().toISOString()
    const order = normalizeCompletedQuickOrderRpcEntity<SalesOrder>(result.order, syncedAt)
    const payment = result.payment
        ? normalizeCompletedQuickOrderRpcEntity<PaymentTransaction>(result.payment, syncedAt)
        : null
    const inventoryRows = (result.inventory ?? []).map((row) =>
        normalizeCompletedQuickOrderRpcEntity<Inventory>(row, syncedAt)
    )
    const batchRows = (result.stock_batches ?? []).map((row) =>
        normalizeCompletedQuickOrderRpcEntity<StockBatch>(row, syncedAt)
    )

    if (order.workspaceId !== workspaceId) {
        throw new Error('Quick Order completion returned a different workspace')
    }

    await db.transaction(
        'rw',
        [db.sales_orders, db.payment_transactions, db.inventory, db.stock_batches],
        async () => {
            await db.sales_orders.put(order)
            if (payment) {
                await db.payment_transactions.put(payment)
            }

            for (const inventoryRow of inventoryRows) {
                const duplicates = await db.inventory
                    .where('[productId+storageId]')
                    .equals([inventoryRow.productId, inventoryRow.storageId])
                    .toArray()
                for (const duplicate of duplicates) {
                    if (duplicate.id !== inventoryRow.id && duplicate.workspaceId === workspaceId) {
                        await db.inventory.delete(duplicate.id)
                    }
                }
                await db.inventory.put(inventoryRow)
            }

            if (batchRows.length > 0) {
                await db.stock_batches.bulkPut(batchRows)
            }
        }
    )

    await Promise.all(Array.from(new Set(inventoryRows.map((row) => row.productId))).map((productId) =>
        syncProductStockSnapshot(productId, syncedAt, 'remote')
    ))
    await hydrateInventoryTransactionsForReferences(workspaceId, [order.id])
    if (payment) {
        await mirrorPaymentAccountTransactionLocally(payment)
    }

    return order
}

async function completePaidQuickSalesOrderAtomically(
    order: SalesOrder,
    options?: {
        onProgress?: (stage: CompletedSalesOrderProgressStage) => void
        trace?: CrudTraceHandle
        creatorAgentId?: string
    }
) {
    await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderPreparation', 'application', () => assertSalesOrderProductsAvailable(order))
    options?.onProgress?.('reserving')
    await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderPreparation', 'application', () => assertSalesStockAvailable(order))
    options?.onProgress?.('completing')

    const payment = order.paidAmount > ORDER_AMOUNT_EPSILON
        ? sanitizeSyncPayload('payment_transactions', {
            id: uuidv5(order.id, uuidv5.URL),
            workspaceId: order.workspaceId,
            sourceRecordId: order.id,
            direction: 'incoming',
            amount: order.paidAmount,
            currency: order.currency,
            accountId: order.initialPaymentAccountId ?? null,
            accountNameSnapshot: order.initialPaymentAccountNameSnapshot ?? null
        })
        : null
    const payload = {
        ...(options?.creatorAgentId ? { creator_agent_id: options.creatorAgentId } : {}),
        order: sanitizeSyncPayload(
            'sales_orders',
            {
                ...order,
                // The Quick Order RPC receives a JSON document. A JavaScript
                // null becomes JSON `null` through `->`, which is a scalar in
                // PostgreSQL rather than a SQL NULL; commission reconciliation
                // correctly expects an exchange-rate array instead.
                exchangeRates: order.exchangeRates ?? []
            } as unknown as Record<string, unknown>
        ),
        payment
    }
    const { data, error } = await measureSalesOrderStage(
        options?.trace,
        'crudDebugger.stages.salesOrderRemote',
        'network',
        () => runMutation('sales_orders.quick_order.complete', () => supabase.rpc('complete_quick_sales_order', { payload })),
        'crudDebugger.details.salesOrderRemoteRoundTrip'
    )
    if (error) {
        const message = error.message
        const stockError = message.match(
            /^Insufficient (?:regular )?stock for (?:(?:Quick Order )?product) ([^\s.]+)(?: in storage [^\s.]+)?\.?$/i
        )
        if (stockError) {
            const productName = order.items.find((item) => item.productId === stockError[1])?.productName
                || i18n.t('pos.quickOrder.unknownProduct', { defaultValue: 'this product' })
            throw new Error(i18n.t('pos.quickOrder.insufficientStock', {
                productName,
                defaultValue: 'Insufficient stock for {{productName}}.'
            }))
        }
        throw normalizeSupabaseActionError(error)
    }

    const completedOrder = await measureSalesOrderStage(
        options?.trace,
        'crudDebugger.stages.salesOrderResponse',
        'response',
        () => applyCompletedQuickOrderRpcResult(order.workspaceId, (data ?? {}) as CompletedQuickSalesOrderRpcResult),
        'crudDebugger.details.salesOrderAtomicResponse'
    )

    // Sales-account attribution is authoritative business data, so retain the
    // existing awaited reconciliation when this uncommon option is selected.
    if (completedOrder.salesAccountAgentId) {
        await synchronizeSalesAccountCommissionBeneficiaryBestEffort(
            order.workspaceId,
            completedOrder.id,
            completedOrder.createdBy
        )
    }

    // The atomic checkout commits the paid order before any optional form
    // assignment callback runs. Reconcile once here so the server can derive
    // a product-only beneficiary from the linked staff user who made the sale.
    await reconcileSalesOrderCommissionBestEffort(
        order.workspaceId,
        completedOrder.id,
        completedOrder.createdBy
    )
    // Invalidate server summaries and refresh local reorder suggestions after
    // checkout. The committed order must not depend on these read models.
    void Promise.all([
        ...(!localOrderWorkspace(order.workspaceId) ? [
          recalculateCustomerSummary(order.workspaceId, completedOrder.customerId),
          (async () => {
            if (!completedOrder.businessPartnerId) return
            await recalculateBusinessPartnerSummary(order.workspaceId, completedOrder.businessPartnerId, { ensureSync: true })
          })(),
        ] : []),
        (async () => {
            const { evaluateReorderTransferRulesForProduct } = await awaitStockDependency(import('./reorderTransferRules'))
            await Promise.all(Array.from(new Set(completedOrder.items.map((item) => item.productId))).map((productId) =>
                evaluateReorderTransferRulesForProduct(order.workspaceId, productId)
            ))
        })()
    ]).catch((projectionError) => {
        console.error('[Orders] Failed to refresh Quick Order projections:', projectionError)
    })

    invalidateOrdersList(order.workspaceId, 'sales')
    return completedOrder
}

export type QuickSalesOrderStatus = Extract<SalesOrderStatus, 'draft' | 'pending' | 'completed'>
export type CompletedSalesOrderProgressStage = 'creating' | 'reserving' | 'completing'

/**
 * Creates a POS Quick Order at its selected sales-order lifecycle stage.
 * Only an immediately-paid online completed order uses the atomic RPC.
 * Every other combination starts as a draft and follows the regular
 * lifecycle so payment, financing, reservations, and fulfillment preserve
 * their established effects.
 */
type QuickSalesOrderOptions = {
    onProgress?: (stage: CompletedSalesOrderProgressStage) => void
    actingUserRole?: UserRole
    minimumPriceValidationItems?: MinimumSellingPriceCheckItem[]
    orderId?: string
    trace?: CrudTraceHandle
    creatorAgentId?: string
}

async function createQuickSalesOrderInternal(
    workspaceId: string,
    data: CreateOrderInput<SalesOrder>,
    createdBy?: string | null,
    options?: QuickSalesOrderOptions
) {
    options?.onProgress?.('creating')
    const targetStatus = data.status as QuickSalesOrderStatus

    if (targetStatus !== 'draft' && targetStatus !== 'pending' && targetStatus !== 'completed') {
        throw new Error('Quick orders must be saved as draft, pending, or completed')
    }
    await assertSalesOrderHidePermissions(workspaceId, {
        paymentMethod: data.paymentMethod ?? 'cash',
        status: targetStatus
    })
    if (targetStatus !== 'draft') {
        assertInventoryMutationConnectivity(workspaceId)
    }
    if (isOrderFinancingMethod(data.paymentMethod) && (data.isPaid || data.paymentStatus === 'paid')) {
        throw new Error('Financed Quick Orders cannot be paid on save')
    }

    const canUseAtomicPaidCheckout = targetStatus === 'completed'
        && shouldUseCloudBusinessData(workspaceId)
        && isOnline(workspaceId)
        && !isOrderFinancingMethod(data.paymentMethod)
        // A free-only Quick Order is settled without collecting money. Keep it
        // on the regular order path so no zero-value payment payload reaches
        // the atomic checkout RPC.
        && Number(data.total ?? 0) > ORDER_AMOUNT_EPSILON
        && data.isPaid === true
        && Math.abs(Number(data.paidAmount ?? 0) - Number(data.total ?? 0)) <= ORDER_AMOUNT_EPSILON
        && Number(data.balanceAmount ?? 0) <= ORDER_AMOUNT_EPSILON

    if (canUseAtomicPaidCheckout) {
        const completedAt = new Date().toISOString()
        const order = await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderPreparation', 'application', () => buildSalesOrderEntity(workspaceId, {
            ...data,
            status: 'completed',
            actualDeliveryDate: completedAt,
            reservedAt: completedAt
        }, createdBy, { orderId: options?.orderId }))
        options?.trace?.setEntityId(order.id)
        options?.trace?.setWorkspaceMode(getWorkspaceDataMode(workspaceId))
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderPreparation', 'application', () => assertSalesOrderMinimumPrices(order, options))
        return completePaidQuickSalesOrderAtomically(order, options)
    }

    const draft = await createSalesOrder(workspaceId, {
        ...data,
        status: 'draft',
        actualDeliveryDate: null,
        reservedAt: null
    }, createdBy, {
        actingUserRole: options?.actingUserRole,
        minimumPriceValidationItems: options?.minimumPriceValidationItems,
        orderId: options?.orderId,
        initialPaymentTransactionId: options?.orderId ? uuidv5(options.orderId, uuidv5.URL) : undefined,
        trace: options?.trace
    })

    if (targetStatus === 'draft') {
        return draft
    }

    options?.onProgress?.('reserving')
    const pending = await updateSalesOrderStatus(draft.id, 'pending', {
        // Quick Orders explicitly allow an unpaid sales order to reserve stock
        // or be completed. The regular Order workflow retains its stricter
        // paid-before-reservation rule.
        allowUnpaidNonFinanced: true,
        actingUserRole: options?.actingUserRole,
        minimumPriceValidationItems: options?.minimumPriceValidationItems,
        trace: options?.trace
    })

    if (targetStatus === 'pending') {
        return pending
    }

    options?.onProgress?.('completing')
    return updateSalesOrderStatus(pending.id, 'completed', {
        actingUserRole: options?.actingUserRole,
        minimumPriceValidationItems: options?.minimumPriceValidationItems,
        trace: options?.trace
    })
}

export function createQuickSalesOrder(
    workspaceId: string,
    data: CreateOrderInput<SalesOrder>,
    createdBy?: string | null,
    options?: QuickSalesOrderOptions
) {
    return runSalesOrderCrud('create', (trace) => createQuickSalesOrderInternal(
        workspaceId,
        data,
        createdBy,
        { ...options, trace }
    ), workspaceId, options?.orderId, options?.trace)
}

/**
 * Backwards-compatible completed Quick Order entrypoint.
 */
export async function createCompletedSalesOrder(
    workspaceId: string,
    data: CreateOrderInput<SalesOrder>,
    createdBy?: string | null,
    options?: {
        onProgress?: (stage: CompletedSalesOrderProgressStage) => void
    }
) {
    return createQuickSalesOrder(workspaceId, {
        ...data,
        status: 'completed'
    }, createdBy, options)
}

type PendingFinancedSalesOrderEdit = {
    order: SalesOrder
    loan: Loan
    installments: LoanInstallment[]
    operationId: string
    rpcPayload: Record<string, unknown>
    remoteCommitEligible: boolean
}

async function preparePendingFinancedSalesOrderEdit(
    existing: SalesOrder,
    requestedOrder: SalesOrder,
    now: string,
    operationId: string
): Promise<PendingFinancedSalesOrderEdit> {
    const loanId = existing.linkedLoanId
    if (!loanId || !isOrderFinancingMethod(existing.paymentMethod)) {
        throw new Error('financed_order_loan_missing')
    }
    const loan = await db.loans.get(loanId)
    if (!loan || loan.isDeleted || loan.workspaceId !== existing.workspaceId
        || loan.source !== 'order' || loan.orderType !== 'sales' || loan.orderId !== existing.id
        || (loan.status !== 'active' && loan.status !== 'overdue')
        || loan.direction !== 'lent'
        || loan.loanCategory !== (existing.paymentMethod === 'loan' ? 'simple' : 'standard')
        || loan.settlementCurrency !== existing.currency) {
        throw new Error('financed_order_loan_missing')
    }

    const [allInstallments, loanPayments, loanTransactions] = await Promise.all([
        db.loan_installments.where('loanId').equals(loanId).toArray(),
        db.loan_payments.where('loanId').equals(loanId).toArray(),
        db.payment_transactions.where('sourceRecordId').equals(loanId).toArray()
    ])
    const installments = allInstallments.filter((item) => !item.isDeleted)
    const orderTransactions = await db.payment_transactions
        .where('[workspaceId+sourceType+sourceRecordId]')
        .equals([existing.workspaceId, 'sales_order', existing.id])
        .toArray()
    const { getRemainingPaymentTransactions } = await awaitStockDependency(import('./payments'))
    const remainingPaymentTransactions = getRemainingPaymentTransactions([
        ...loanTransactions.filter((payment) => payment.sourceModule === 'loans'),
        ...orderTransactions
    ])
    const hasPaymentHistory = loanPayments.some((payment) =>
        !payment.isDeleted
        && Math.max(
            Math.abs(Number(payment.amount || 0)) - Math.abs(Number(payment.reversedAmount || 0)),
            0
        ) > ORDER_AMOUNT_EPSILON
    ) || remainingPaymentTransactions.some((payment) =>
        Math.abs(Number(payment.amount || 0)) > ORDER_AMOUNT_EPSILON
    )
    if (hasPaymentHistory
        || Number(existing.initialPaymentAmount || 0) > ORDER_AMOUNT_EPSILON
        || Number(loan.totalPaidAmount || 0) > ORDER_AMOUNT_EPSILON
        || Math.abs(Number(loan.balanceAmount || 0) - Number(existing.total || 0)) > ORDER_AMOUNT_EPSILON
        || Math.abs(Number(loan.principalAmount || 0) - Number(existing.total || 0)) > ORDER_AMOUNT_EPSILON
        || installments.some((item) => Number(item.paidAmount || 0) > ORDER_AMOUNT_EPSILON
            || Math.abs(Number(item.balanceAmount || 0) - Number(item.plannedAmount || 0)) > ORDER_AMOUNT_EPSILON
            || (item.status !== 'unpaid' && item.status !== 'overdue'))) {
        throw new Error('financed_order_has_payment_history')
    }

    if (requestedOrder.currency !== existing.currency) {
        throw new Error('financed_order_currency_locked')
    }
    const total = roundOrderAmount(Math.max(0, Number(requestedOrder.total || 0)), existing.currency)
    if (total <= ORDER_AMOUNT_EPSILON) throw new Error('financed_order_total_invalid')

    const installmentFrequency = requestedOrder.installmentFrequency || loan.installmentFrequency || 'monthly'
    const firstDueDate = requestedOrder.firstDueDate?.slice(0, 10) || null
    const installmentCount = existing.paymentMethod === 'loan'
        ? 1
        : Math.max(1, Math.trunc(Number(requestedOrder.installmentCount || 1)))
    if (existing.paymentMethod === 'installments' && !firstDueDate) {
        throw new Error('financed_order_schedule_required')
    }

    const order: SalesOrder = {
        ...requestedOrder,
        status: 'pending',
        isPaid: false,
        paymentStatus: 'unpaid',
        paidAmount: 0,
        paidAt: null,
        initialPaymentAmount: 0,
        balanceAmount: total,
        currency: existing.currency,
        paymentMethod: existing.paymentMethod,
        linkedLoanId: loan.id,
        isInstallmentBased: existing.paymentMethod === 'installments',
        installmentCount: existing.paymentMethod === 'loan' && !firstDueDate ? 0 : installmentCount,
        installmentFrequency,
        firstDueDate,
        nextDueDate: firstDueDate,
        initialPaymentAccountId: existing.initialPaymentAccountId ?? null,
        initialPaymentAccountNameSnapshot: existing.initialPaymentAccountNameSnapshot ?? null,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    }

    const baseAmount = roundOrderAmount(total / installmentCount, existing.currency)
    let accumulated = 0
    const nextInstallments: LoanInstallment[] = Array.from({ length: installmentCount }, (_, index): LoanInstallment => {
        const installmentNo = index + 1
        const plannedAmount = installmentNo === installmentCount
            ? roundOrderAmount(total - accumulated, existing.currency)
            : baseAmount
        accumulated = roundOrderAmount(accumulated + plannedAmount, existing.currency)
        const dueDate = firstDueDate
            ? addOrderInstallmentDate(firstDueDate, installmentFrequency, index)
            : null
        // Reuse a soft-deleted row when restoring a schedule position. This
        // keeps a queued offline edit compatible with the still-committed
        // remote installment identity until the coalesced edit is replayed.
        const current = installments.find((item) => item.installmentNo === installmentNo)
            || allInstallments.find((item) => item.installmentNo === installmentNo && item.isDeleted)
        return {
            ...(current ?? {} as LoanInstallment),
            id: current?.id || uuidv5(`${operationId}:loan-installment:${installmentNo}`, uuidv5.URL),
            workspaceId: existing.workspaceId,
            loanId: loan.id,
            installmentNo,
            dueDate,
            plannedAmount,
            paidAmount: 0,
            balanceAmount: plannedAmount,
            status: dueDate && dueDate < now.slice(0, 10) ? 'overdue' : 'unpaid',
            paidAt: null,
            integrityVersion: Math.max(current?.integrityVersion || 0, 1),
            createdAt: current?.createdAt || now,
            updatedAt: now,
            version: (current?.version || 0) + (current ? 1 : 0),
            isDeleted: false,
            ...getSyncMetadata(existing.workspaceId, now)
        }
    })
    const removedInstallments = installments
        .filter((item) => item.installmentNo > installmentCount)
        .map((item) => ({
            ...item,
            isDeleted: true,
            status: 'cancelled' as const,
            updatedAt: now,
            version: item.version + 1,
            ...getSyncMetadata(existing.workspaceId, now)
        }))
    const loanUpdated: Loan = {
        ...loan,
        principalAmount: total,
        totalPaidAmount: 0,
        balanceAmount: total,
        installmentCount,
        installmentFrequency,
        firstDueDate,
        nextDueDate: nextInstallments[0]?.dueDate ?? null,
        status: nextInstallments[0]?.dueDate && nextInstallments[0].dueDate < now.slice(0, 10)
            ? 'overdue'
            : 'active',
        updatedAt: now,
        version: loan.version + 1,
        integrityVersion: Math.max(loan.integrityVersion || 0, 1),
        ...getSyncMetadata(existing.workspaceId, now)
    }
    const allUpdatedInstallments = [...nextInstallments, ...removedInstallments]
    const rpcOrder = toSnakeCase(order as unknown as Record<string, unknown>)
    rpcOrder.order_adjustments = order.orderAdjustments ?? null
    const rpcPayload = {
        p_order_id: order.id,
        p_loan_id: loan.id,
        p_expected_order_version: existing.version,
        p_expected_loan_version: loan.version,
        p_operation_id: operationId,
        p_order: rpcOrder,
        p_installment_ids: nextInstallments.map((item) => item.id)
    }

    return {
        order,
        loan: loanUpdated,
        installments: allUpdatedInstallments,
        operationId,
        rpcPayload,
        remoteCommitEligible: loan.syncStatus === 'synced'
    }
}

async function updateSalesOrderInternal(id: string, data: Partial<SalesOrder>, options?: OrderFormSaveOptions): Promise<SalesOrder> {
    reportOrderSaveProgress(options, 'preparing')
    const existing = await measureSalesOrderStage(
        options?.trace,
        'crudDebugger.stages.salesOrderLocalRead',
        'data',
        () => readOrderForOperation('sales_orders', id),
        'crudDebugger.details.dexiePersistence'
    )
    if (!existing || existing.isDeleted) {
        throw new Error('Sales order not found')
    }
    options?.trace?.setEntityId(existing.id)
    options?.trace?.setWorkspaceMode(getWorkspaceDataMode(existing.workspaceId))

    await assertSalesOrderHidePermissions(existing.workspaceId, {
        paymentMethod: data.paymentMethod
    })

    await assertNoPendingFinancedOrderCancellation(existing.workspaceId, existing.id)

    const isFinancedReservedUnpaidEdit = isEditableUnpaidReservedSalesOrder(existing)
        && isOrderFinancingMethod(existing.paymentMethod)
    if (isFinancedReservedUnpaidEdit
        && shouldUseCloudBusinessData(existing.workspaceId)
        && isOnline(existing.workspaceId)) {
        await hydrateOrderFinancingFromSupabase(existing.workspaceId, existing.id, existing.linkedLoanId!)
    }

    const now = new Date().toISOString()
    const activePayments = await listActiveOrderPayments(existing.workspaceId, 'sales_order', existing.id)
    if (isEditableUnpaidReservedSalesOrder(existing) && activePayments.length > 0) {
        throw new Error('Orders with posted payments cannot be edited')
    }
    const isReservedUnpaidEdit = isEditableUnpaidReservedSalesOrder(existing)
        && activePayments.length === 0
    if (existing.status !== 'draft' && !isReservedUnpaidEdit) {
        throw new Error('Only draft or unpaid reserved sales orders can be edited')
    }
    if (activePayments.some((payment) => payment.metadata?.isDownPayment !== true)) {
        throw new Error('Orders with posted installment payments cannot be edited')
    }
    const activePaidAmount = roundOrderAmount(
        activePayments.reduce((sum, payment) => sum + payment.amount, 0),
        data.currency || existing.currency
    )
    const salesAccountAgentIdWasProvided = !isReservedUnpaidEdit
        && Object.prototype.hasOwnProperty.call(data, 'salesAccountAgentId')
    const salesAccountAgentId = salesAccountAgentIdWasProvided
        ? data.salesAccountAgentId ?? null
        : existing.salesAccountAgentId ?? null
    const counterpartyWasChanged = !isReservedUnpaidEdit
        && (data.businessPartnerId !== undefined || data.customerId !== undefined)
    const salesAccount = salesAccountAgentId && (salesAccountAgentIdWasProvided || counterpartyWasChanged)
        ? await resolveSalesAccountAgentCounterparty(existing.workspaceId, salesAccountAgentId)
        : null
    const counterparty = isReservedUnpaidEdit
        ? await normalizeSalesOrderCounterparty({
            businessPartnerId: existing.businessPartnerId ?? null,
            customerId: existing.businessPartnerId ?? existing.customerId,
            customerName: existing.customerName
        })
        : salesAccount
        ? await normalizeSalesOrderCounterparty({
            businessPartnerId: salesAccount.partner.id,
            customerId: salesAccount.partner.id,
            customerName: salesAccount.partner.partnerName
        })
        : await normalizeSalesOrderCounterparty({
            businessPartnerId: data.businessPartnerId ?? existing.businessPartnerId ?? null,
            customerId: data.customerId ?? existing.businessPartnerId ?? existing.customerId,
            customerName: data.customerName ?? existing.customerName
        })
    const paymentState = normalizeOrderPaymentState({
        total: data.total ?? existing.total,
        currency: data.currency ?? existing.currency,
        paidAmount: activePayments.length > 0 ? activePaidAmount : data.paidAmount ?? getOrderPaidAmount(existing),
        initialPaymentAmount: data.initialPaymentAmount ?? existing.initialPaymentAmount ?? 0,
        paymentMethod: (activePayments.at(-1)?.paymentMethod as OrderPaymentMethod | undefined)
            || data.paymentMethod
            || existing.paymentMethod,
        paidAt: activePayments.at(-1)?.paidAt || data.paidAt || existing.paidAt,
        isInstallmentBased: data.isInstallmentBased ?? existing.isInstallmentBased,
        installmentCount: data.installmentCount ?? existing.installmentCount,
        installmentFrequency: data.installmentFrequency ?? existing.installmentFrequency,
        firstDueDate: data.firstDueDate ?? existing.firstDueDate
    }, now)
    const hasOrderAdjustmentsUpdate = Object.prototype.hasOwnProperty.call(data, 'orderAdjustments')
    const orderCurrency = data.currency ?? existing.currency
    const confirmedAdjustments = normalizeOrderAdjustments(
        hasOrderAdjustmentsUpdate ? data.orderAdjustments : existing.orderAdjustments,
        orderCurrency
    )
    const workspace = await db.workspaces.get(existing.workspaceId)
    const commissionEnabled = data.commissionEnabled ?? existing.commissionEnabled ?? true
    let updated: SalesOrder = {
        ...existing,
        ...data,
        status: existing.status,
        reservedAt: existing.reservedAt ?? null,
        actualDeliveryDate: existing.actualDeliveryDate ?? null,
        ...(isReservedUnpaidEdit ? {
            businessPartnerId: existing.businessPartnerId ?? null,
            customerId: existing.businessPartnerId ?? existing.customerId,
            customerName: existing.customerName,
            shippingAddress: existing.shippingAddress
        } : {}),
        salesAccountAgentId,
        commissionEnabled,
        // A mode exists only while an order has commission attribution. When
        // commission is re-enabled, snapshot the current workspace lane; an
        // existing enabled order otherwise retains its historical lane.
        commissionMode: !commissionEnabled
            ? null
            : existing.commissionEnabled === false || existing.commissionMode == null
                ? (workspace?.sales_agent_commission_mode === 'tracked' ? 'tracked' : 'payable')
                : existing.commissionMode,
        commissionModeCapturedAt: commissionEnabled
            && (existing.commissionEnabled === false || existing.commissionMode == null)
            ? now
            : commissionEnabled
                ? existing.commissionModeCapturedAt ?? existing.createdAt
                : null,
        ...(confirmedAdjustments.length > 0 ? { orderAdjustments: confirmedAdjustments } : {}),
        ...paymentState,
        ...counterparty,
        linkedLoanId: existing.linkedLoanId || null,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    }
    if (confirmedAdjustments.length === 0) delete updated.orderAdjustments

    let financedEdit: PendingFinancedSalesOrderEdit | null = null
    if (isFinancedReservedUnpaidEdit) {
        if (data.paymentMethod !== undefined && data.paymentMethod !== existing.paymentMethod) {
            throw new Error('financed_order_payment_method_locked')
        }
        const queuedEdit = shouldUseCloudBusinessData(existing.workspaceId) && !options?.requireRemoteConfirmation
            ? await db.offline_mutations
                .where('[entityType+entityId+status]')
                .equals(['loan_commands', existing.id, 'pending'])
                .first()
            : undefined
        const queuedPayload = queuedEdit?.payload.payload && typeof queuedEdit.payload.payload === 'object'
            ? queuedEdit.payload.payload as Record<string, unknown>
            : null
        const operationId = options?.financingOperationId
            || (typeof queuedPayload?.p_operation_id === 'string' ? queuedPayload.p_operation_id : generateId())
        financedEdit = await preparePendingFinancedSalesOrderEdit(existing, updated, now, operationId)
        if (queuedPayload) {
            financedEdit.rpcPayload.p_expected_order_version = queuedPayload.p_expected_order_version
            financedEdit.rpcPayload.p_expected_loan_version = queuedPayload.p_expected_loan_version
        }
        updated = financedEdit.order
    }

    updated.nextDueDate = isOrderFinancingMethod(updated.paymentMethod) ? updated.firstDueDate || null : null
    if (updated.paymentMethod !== existing.paymentMethod) {
        await assertSalesOrderHidePermissions(existing.workspaceId, {
            paymentMethod: updated.paymentMethod
        })
    }
    await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderPreparation', 'application', async () => {
        await assertOrderStorageAccess(updated)
        await assertSalesOrderMinimumPrices(updated, options)
        await assertSalesOrderProductsAvailable(updated)
        if (isReservedUnpaidEdit
            && (!shouldUseCloudBusinessData(existing.workspaceId) || !isOnline(existing.workspaceId))) {
            await assertSalesStockAvailable(updated, existing.id, existing)
        }
    })
    reportOrderSaveProgress(options, 'payment')
    reportOrderSaveProgress(options, 'saving')
    if (financedEdit) {
        const canCommitFinancedEditRemotely = shouldUseCloudBusinessData(existing.workspaceId)
            && isOnline(existing.workspaceId)
            && existing.syncStatus === 'synced'
            && financedEdit.remoteCommitEligible
        if (canCommitFinancedEditRemotely) {
            const { data: result, error } = await measureSalesOrderStage(
                options?.trace,
                'crudDebugger.stages.salesOrderRemote',
                'network',
                () => runMutation('orders.updatePendingFinancedSalesOrder', () =>
                    supabase.rpc('update_pending_financed_sales_order', financedEdit!.rpcPayload)
                ),
                'crudDebugger.details.salesOrderRemoteRoundTrip'
            )
            if (error) {
                const reservationError = normalizeStockReservationError(error)
                if (reservationError) throw reservationError
                throw normalizeSupabaseActionError(error)
            }
            const aggregate = await measureSalesOrderStage(
                options?.trace,
                'crudDebugger.stages.salesOrderResponse',
                'response',
                () => persistLoanAggregateRpcResult(result)
            )
            if (!aggregate.linkedOrder || aggregate.linkedOrder.id !== existing.id) {
                throw createRemoteOrderSaveConfirmationError()
            }
            updated = aggregate.linkedOrder as SalesOrder
        } else {
            if (shouldUseCloudBusinessData(existing.workspaceId) && options?.requireRemoteConfirmation) {
                throw createRemoteOrderSaveConfirmationError()
            }
            await measureSalesOrderStage(
                options?.trace,
                'crudDebugger.stages.salesOrderLocalWrite',
                'persistence',
                () => db.transaction('rw', [
                    db.sales_orders,
                    db.loans,
                    db.loan_installments,
                    db.offline_mutations
                ], async () => {
                    await db.sales_orders.put(updated)
                    await db.loans.put(financedEdit!.loan)
                    if (financedEdit!.installments.length > 0) {
                        await db.loan_installments.bulkPut(financedEdit!.installments)
                    }
                    if (shouldUseCloudBusinessData(existing.workspaceId)) {
                        await addToOfflineMutations(
                            'loan_commands',
                            financedEdit!.order.id,
                            'create',
                            { action: 'order_edit', payload: financedEdit!.rpcPayload },
                            existing.workspaceId
                        )
                    }
                }),
                'crudDebugger.details.dexiePersistence'
            )
        }
    } else {
        await measureSalesOrderStage(
            options?.trace,
            'crudDebugger.stages.salesOrderPayment',
            'unknown',
            () => appendInitialOrderPaymentTransaction('sales', updated, options),
            'crudDebugger.details.salesOrderPaymentBoundary'
        )
        await measureSalesOrderStage(
            options?.trace,
            'crudDebugger.stages.salesOrderLocalWrite',
            'persistence',
            () => db.sales_orders.put(updated),
            'crudDebugger.details.dexiePersistence'
        )
        const orderForSync = hasOrderAdjustmentsUpdate && confirmedAdjustments.length === 0
            ? { ...updated, orderAdjustments: null }
            : updated
        await syncUpsertEntities(
            'sales_orders',
            [orderForSync as unknown as Record<string, unknown> & { id: string; version: number }],
            existing.workspaceId,
            { requireRemoteConfirmation: options?.requireRemoteConfirmation, trace: options?.trace }
        )
    }
    invalidateOrdersList(existing.workspaceId, 'sales')
    reportOrderSaveProgress(options, 'confirming')
    await synchronizeSalesAccountCommissionBeneficiaryBestEffort(existing.workspaceId, updated.id, updated.createdBy)

    await reconcileSalesOrderCommissionBestEffort(
        existing.workspaceId,
        updated.id,
        updated.createdBy
    )
    if (!localOrderWorkspace(existing.workspaceId)) await measureSalesOrderStage(
        options?.trace,
        'crudDebugger.stages.salesOrderSummary',
        'response',
        () => refreshSavedSalesOrderSummaries([existing, updated], options),
        'crudDebugger.details.salesOrderSummaryBoundary'
    )
    reportOrderSaveProgress(options, 'complete')
    return updated
}

export function updateSalesOrder(id: string, data: Partial<SalesOrder>, options?: OrderFormSaveOptions) {
    return runSalesOrderCrud('update', (trace) => updateSalesOrderInternal(
        id,
        data,
        { ...options, trace }
    ), undefined, id, options?.trace)
}

async function activateOrderFinancing(
    orderType: OrderType,
    order: SalesOrder | PurchaseOrder,
    options?: { allowUnpaidNonFinanced?: boolean }
) {
    if (!isOrderFinancingMethod(order.paymentMethod)) {
        if (!order.isPaid && !options?.allowUnpaidNonFinanced) {
            throw new Error('non_financed_order_must_be_paid')
        }
        return null
    }
    if (order.linkedLoanId) {
        return order.linkedLoanId
    }
    if (order.balanceAmount <= 0) {
        throw new Error('A financed order must have a remaining balance')
    }

    if (shouldUseCloudBusinessData(order.workspaceId)) {
        if (!isOnline(order.workspaceId)) {
            throw new Error('financed_order_activation_requires_online')
        }

        await syncUpsertEntities(
            orderType === 'sales' ? 'sales_orders' : 'purchase_orders',
            [order as unknown as Record<string, unknown> & { id: string; version: number }],
            order.workspaceId
        )
        const targetStatus = orderType === 'sales' ? 'pending' : 'ordered'
        const { data, error } = await runMutation('orders.activateFinancing', () =>
            supabase.rpc('activate_financed_order', {
                p_order_type: orderType,
                p_order_id: order.id,
                p_target_status: targetStatus
            })
        )
        if (error) throw error
        const loanId = typeof data?.loan_id === 'string' ? data.loan_id : null
        if (!loanId) {
            throw new Error('Linked loan was not created')
        }
        try {
            await hydrateOrderFinancingFromSupabase(order.workspaceId, order.id, loanId)
        } catch (error) {
            // The RPC has already committed the loan, payment and status.
            // A failed cache read must not turn that success into a retry
            // that could repeat a financial operation.
            console.error('[Orders] Activated financing could not be refreshed locally:', error)
        }
        if (isSimpleOrderLoan(order)) {
            const initialRepaymentTransactions = (await db.payment_transactions
                .where('[workspaceId+sourceType+sourceRecordId]')
                .equals([order.workspaceId, 'simple_loan', loanId])
                .toArray())
                .filter((payment) => !payment.isDeleted && !payment.reversalOfTransactionId)
            await Promise.all(initialRepaymentTransactions.map((payment) =>
                mirrorPaymentAccountTransactionLocally(payment)
            ))
        }
        return loanId
    }

    const partner = orderType === 'sales'
        ? await resolveCustomerBusinessPartner((order as SalesOrder).customerId, order.businessPartnerId)
        : await resolveSupplierBusinessPartner((order as PurchaseOrder).supplierId, order.businessPartnerId)
    if (!partner) {
        throw new Error('Business partner not found')
    }
    const initialPaymentIsRepayment = isSimpleOrderLoan(order)
        && !(await hasLegacyOrderLoanDownPayment(orderType, order))
    const { createLoanFromOrder } = await awaitStockDependency(import('./hooks'))
    const result = await createLoanFromOrder(order.workspaceId, {
        id: uuidv5(`offline-order-loan:${orderType}:${order.id}`, uuidv5.URL),
        installmentIds: Array.from({ length: Math.max(1, order.installmentCount || 1) }, (_, index) => uuidv5(`${uuidv5(`offline-order-loan:${orderType}:${order.id}`, uuidv5.URL)}:${index + 1}`, uuidv5.URL)),
        orderId: order.id,
        orderType,
        loanCategory: order.paymentMethod === 'loan' ? 'simple' : 'standard',
        direction: orderType === 'sales' ? 'lent' : 'borrowed',
        linkedPartyType: 'business_partner',
        linkedPartyId: partner.id,
        linkedPartyName: partner.partnerName,
        borrowerName: partner.partnerName,
        borrowerPhone: partner.phone || '',
        borrowerAddress: [partner.address, partner.city].filter(Boolean).join(', '),
        borrowerNationalId: '',
        principalAmount: initialPaymentIsRepayment
            ? order.total
            : order.balanceAmount,
        settlementCurrency: order.currency,
        exchangeRateSnapshot: order.exchangeRates || null,
        installmentCount: order.paymentMethod === 'installments'
            ? Math.max(1, order.installmentCount)
            : 1,
        installmentFrequency: order.installmentFrequency || 'monthly',
        firstDueDate: order.firstDueDate || null,
        notes: `Financing for ${orderType} order ${order.orderNumber}`,
        createdBy: order.createdBy || undefined
    })

    const initialRepaymentAmount = initialPaymentIsRepayment
        ? roundOrderAmount(Math.max(0, Number(order.initialPaymentAmount || 0)), order.currency)
        : 0
    if (initialRepaymentAmount > ORDER_AMOUNT_EPSILON) {
        try {
            const { recordLoanPayment } = await awaitStockDependency(import('./hooks'))
            await recordLoanPayment(order.workspaceId, {
                id: uuidv5(`offline-order-repayment:${orderType}:${order.id}`, uuidv5.URL),
                paymentTransactionId: uuidv5(`offline-order-repayment-ledger:${orderType}:${order.id}`, uuidv5.URL),
                loanId: result.loan.id,
                amount: initialRepaymentAmount,
                paymentMethod: 'cash',
                paidAt: order.updatedAt,
                createdBy: order.createdBy || undefined,
                accountId: order.initialPaymentAccountId ?? null,
                accountNameSnapshot: order.initialPaymentAccountNameSnapshot ?? null,
                isOrderLoanInitialRepayment: true
            })
        } catch (error) {
            try {
                const { cancelOrderLinkedLoan } = await awaitStockDependency(import('./hooks'))
                await cancelOrderLinkedLoan(result.loan.id)
            } catch (cleanupError) {
                console.error('[Orders] Failed to roll back the order loan after its initial repayment failed:', cleanupError)
            }
            throw error
        }
    }
    return result.loan.id
}

function getUnreversedPaymentTransactions(rows: PaymentTransaction[]) {
    const reversedTransactionIds = new Set(
        rows
            .filter((row) => !row.isDeleted && !!row.reversalOfTransactionId)
            .map((row) => row.reversalOfTransactionId as string)
    )

    return rows
        .filter((row) =>
            !row.isDeleted
            && !row.reversalOfTransactionId
            && !reversedTransactionIds.has(row.id)
            && Number(row.amount || 0) > ORDER_AMOUNT_EPSILON
        )
        .sort((left, right) =>
            right.paidAt.localeCompare(left.paidAt)
            || right.createdAt.localeCompare(left.createdAt)
            || right.id.localeCompare(left.id)
        )
}

async function reverseOrderPaymentsForCancellation(orderType: OrderType, order: SalesOrder | PurchaseOrder) {
    const sourceType = orderType === 'sales' ? 'sales_order' : 'purchase_order'
    const payments = await db.payment_transactions
        .where('[workspaceId+sourceType+sourceRecordId]')
        .equals([order.workspaceId, sourceType, order.id])
        .toArray()
    const { reversePaymentTransaction } = await awaitStockDependency(import('./payments'))

    for (const payment of getUnreversedPaymentTransactions(payments)) {
        await reversePaymentTransaction(order.workspaceId, payment.id, {
            note: `Order ${order.orderNumber} cancelled`
        })
    }
}

async function reverseLinkedLoanPaymentsForCancellation(order: SalesOrder | PurchaseOrder) {
    if (!order.linkedLoanId) {
        return
    }

    const loanPaymentSourceTypes = new Set<PaymentTransaction['sourceType']>([
        'loan_payment',
        'simple_loan',
        'loan_installment'
    ])
    const payments = (await db.payment_transactions
        .where('workspaceId')
        .equals(order.workspaceId)
        .toArray()
    ).filter((payment) =>
        payment.sourceRecordId === order.linkedLoanId
        && loanPaymentSourceTypes.has(payment.sourceType)
    )
    const { reversePaymentTransaction } = await awaitStockDependency(import('./payments'))

    for (const payment of getUnreversedPaymentTransactions(payments)) {
        await reversePaymentTransaction(order.workspaceId, payment.id, {
            note: `Order ${order.orderNumber} cancelled`
        })
    }
}

async function cancelOrderFinancialRecords(orderType: OrderType, order: SalesOrder | PurchaseOrder) {
    await reverseOrderPaymentsForCancellation(orderType, order)

    if (order.linkedLoanId) {
        await reverseLinkedLoanPaymentsForCancellation(order)
        const { cancelOrderLinkedLoan } = await awaitStockDependency(import('./hooks'))
        await cancelOrderLinkedLoan(order.linkedLoanId)
    }
}

const salesOrderStatusTransitionsInFlight = new Map<string, {
    status: SalesOrderStatus
    promise: Promise<SalesOrder>
}>()

function assertExpectedCompletionVersion(order: SalesOrder | PurchaseOrder, expectedVersion?: number) {
    if (expectedVersion === undefined) return
    if (order.version !== expectedVersion || (order.syncStatus && order.syncStatus !== 'synced')) {
        throw new InventorySnapshotConflictError(0, 'sales_order_version')
    }
}

export function updateSalesOrderStatus(
    id: string,
    status: SalesOrderStatus,
    options?: {
        allowUnpaidNonFinanced?: boolean
        actingUserRole?: UserRole
        minimumPriceValidationItems?: MinimumSellingPriceCheckItem[]
        expectedVersion?: number
        trace?: CrudTraceHandle
    }
) {
    const existingTransition = salesOrderStatusTransitionsInFlight.get(id)
    if (existingTransition?.status === status) {
        return existingTransition.promise
    }

    const startTransition = () => runSalesOrderCrud(
        'update',
        (trace) => updateSalesOrderStatusOnce(id, status, { ...options, trace }),
        undefined,
        id,
        options?.trace
    )
    const transition = existingTransition
        ? existingTransition.promise.catch(() => undefined).then(startTransition)
        : startTransition()
    salesOrderStatusTransitionsInFlight.set(id, { status, promise: transition })
    void transition.finally(() => {
        if (salesOrderStatusTransitionsInFlight.get(id)?.promise === transition) {
            salesOrderStatusTransitionsInFlight.delete(id)
        }
    }).catch(() => undefined)
    return transition
}

async function updateSalesOrderStatusOnce(
    id: string,
    status: SalesOrderStatus,
    options?: {
        allowUnpaidNonFinanced?: boolean
        actingUserRole?: UserRole
        minimumPriceValidationItems?: MinimumSellingPriceCheckItem[]
        expectedVersion?: number
        trace?: CrudTraceHandle
    }
): Promise<SalesOrder> {
    const existing = await measureSalesOrderStage(
        options?.trace,
        'crudDebugger.stages.salesOrderLocalRead',
        'data',
        () => readOrderForOperation('sales_orders', id),
        'crudDebugger.details.dexiePersistence'
    )
    if (!existing || existing.isDeleted) {
        throw new Error('Sales order not found')
    }
    assertExpectedCompletionVersion(existing, options?.expectedVersion)
    options?.trace?.setEntityId(existing.id)
    options?.trace?.setWorkspaceMode(getWorkspaceDataMode(existing.workspaceId))

    await assertSalesOrderHidePermissions(existing.workspaceId, { status })

    if (status === 'cancelled') {
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderPreparation', 'application', () => assertSalesOrderServiceAccess(existing))
    }

    if (isOrderApprovalRequested(existing)) {
        throw new Error('order_request_requires_approval')
    }

    if (existing.status === 'completed' && status !== 'completed') {
        throw new Error('Completed sales orders are immutable')
    }
    if (status === 'pending' && existing.status !== 'draft') {
        throw new Error('invalid_order_transition')
    }
    if (status === 'completed' && existing.status !== 'pending') {
        throw new Error('invalid_order_transition')
    }

    // Status changes synchronize the entire order document. Check the raw
    // record before making any financial or inventory side effect, because a
    // details view may contain only its permitted lines.
    await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderStorageAccess', 'application', () => assertOrderStorageAccess(existing))

    if (status !== 'cancelled') {
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderCancellationGuard', 'application', () => assertNoPendingFinancedOrderCancellation(existing.workspaceId, existing.id))
    }

    let completionCatalog: ReadonlyMap<string, Product> | undefined
    if (status === 'completed' && shouldUseCloudBusinessData(existing.workspaceId)) {
        assertInventoryMutationConnectivity(existing.workspaceId)
        completionCatalog = await readOrderCatalogProducts(
            existing.workspaceId,
            existing.items.map((item) => item.productId),
            new Map(existing.items.map((item) => [item.productId, item.productName]))
        )
    }
    if (status === 'pending' || status === 'completed') {
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderMinimumPrices', 'application', () => assertSalesOrderMinimumPrices(existing, options, completionCatalog))
    }

    if (status === 'cancelled' && shouldUseCloudBusinessData(existing.workspaceId)
        && (isOrderFinancingMethod(existing.paymentMethod) || existing.linkedLoanId)) {
        const { cancelFinancedOrder } = await awaitStockDependency(import('./orderCancellation'))
        const result = await measureSalesOrderStage(
            options?.trace,
            'crudDebugger.stages.salesOrderPayment',
            'unknown',
            () => cancelFinancedOrder('sales', existing),
            'crudDebugger.details.salesOrderFinanceBoundary'
        )
        invalidateOrdersList(existing.workspaceId, 'sales')
        return result.order as SalesOrder
    }

    let workingOrder = existing
    let linkedLoanId = existing.linkedLoanId || null
    if (status === 'pending') {
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderProductAvailability', 'application', () => assertSalesOrderProductsAvailable(existing))
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderStockAvailability', 'data', () => assertSalesStockAvailable(existing, existing.id))
        linkedLoanId = await measureSalesOrderStage(
            options?.trace,
            'crudDebugger.stages.salesOrderFinancing',
            'unknown',
            () => activateOrderFinancing('sales', existing, options),
            'crudDebugger.details.salesOrderFinanceBoundary'
        )
        if (linkedLoanId && localOrderWorkspace(existing.workspaceId)) {
            const current = await readOrderForOperation('sales_orders', id, existing.workspaceId)
            if (!current || current.isDeleted) throw new Error('Sales order not found')
            workingOrder = current
        }
    }
    if (status === 'cancelled') {
        await cancelOrderFinancialRecords('sales', existing)
        const currentOrder = await readOrderForOperation('sales_orders', id)
        if (!currentOrder || currentOrder.isDeleted) {
            throw new Error('Sales order not found')
        }
        workingOrder = currentOrder
        linkedLoanId = null
    }

    const now = new Date().toISOString()
    const counterparty = completionCatalog ? {} : await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderTransition', 'application', () => normalizeSalesOrderCounterparty({
        businessPartnerId: workingOrder.businessPartnerId ?? null,
        customerId: workingOrder.businessPartnerId ?? workingOrder.customerId,
        customerName: workingOrder.customerName
    }))
    let updated: SalesOrder = {
        ...workingOrder,
        ...counterparty,
        status,
        linkedLoanId,
        updatedAt: now,
        version: workingOrder.version + 1,
        reservedAt: status === 'pending' ? (workingOrder.reservedAt || now) : workingOrder.reservedAt,
        actualDeliveryDate: status === 'completed' ? now : workingOrder.actualDeliveryDate,
        ...(status === 'cancelled' ? {
            isPaid: false,
            paymentStatus: 'unpaid' as const,
            paidAmount: 0,
            balanceAmount: roundOrderAmount(Math.max(0, Number(workingOrder.total || 0)), workingOrder.currency),
            paidAt: null,
            initialPaymentAmount: 0,
            nextDueDate: null
        } : {}),
        ...getSyncMetadata(existing.workspaceId, now)
    }

    let completedRemotely = false
    let committedLocally = false
    if (status === 'completed') {
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderPreparation', 'application', () => assertSalesOrderProductsAvailable(updated, completionCatalog))
        await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderPreparation', 'application', () => assertSalesStockAvailable(updated, workingOrder.id, undefined, completionCatalog))
        const fulfillment = await measureSalesOrderStage(
            options?.trace,
            'crudDebugger.stages.salesOrderInventory',
            'unknown',
            () => deductInventoryForSalesOrder(updated, 0, completionCatalog,
                localOrderWorkspace(existing.workspaceId) ? async (items) => {
                    await db.sales_orders.put({ ...updated, items })
                    committedLocally = true
                } : undefined),
            'crudDebugger.details.salesOrderInventoryBoundary'
        )
        updated.items = fulfillment.updatedItems
        if (fulfillment.remotelyCompletedOrder) {
            updated = fulfillment.remotelyCompletedOrder
            completedRemotely = true
        }
    }

    let reservationConfirmedRemotely = false
    if (status === 'pending' && shouldUseCloudBusinessData(existing.workspaceId)) {
        await syncUpsertEntities('sales_orders', [updated as unknown as Record<string, unknown> & { id: string; version: number }], existing.workspaceId, { trace: options?.trace, throwOnError: true })
        reservationConfirmedRemotely = true
        updated = { ...updated, syncStatus: 'synced', lastSyncedAt: now }
    }
    if (!completedRemotely && !committedLocally) {
        await measureSalesOrderStage(
            options?.trace,
            'crudDebugger.stages.salesOrderLocalWrite',
            'persistence',
            () => db.sales_orders.put(updated),
            'crudDebugger.details.dexiePersistence'
        )
    }

    if (!completedRemotely && !reservationConfirmedRemotely) {
        await syncUpsertEntities('sales_orders', [updated as unknown as Record<string, unknown> & { id: string; version: number }], existing.workspaceId, { trace: options?.trace })
    }
    invalidateOrdersList(existing.workspaceId, 'sales')
    if (!localOrderWorkspace(existing.workspaceId)) await measureSalesOrderStage(options?.trace, 'crudDebugger.stages.salesOrderSummary', 'response', () => Promise.all(
        Array.from(new Set([
            `${workingOrder.customerId}::${workingOrder.businessPartnerId || ''}`,
            `${updated.customerId}::${updated.businessPartnerId || ''}`
        ])).map((key) => {
            const [customerId, businessPartnerId] = key.split('::')
            return recalculateCustomerAndPartnerSummaries(
                existing.workspaceId,
                customerId || null,
                businessPartnerId || null
            )
        })
    ), 'crudDebugger.details.salesOrderSummaryBoundary')
    if (updated.status === 'completed') {
        await reconcileSalesOrderCommissionBestEffort(existing.workspaceId, updated.id, updated.createdBy)
    }
    return updated
}

async function approveSalesOrderRequestInternal(id: string, reviewedBy: string | null | undefined, trace?: CrudTraceHandle): Promise<SalesOrder> {
    const existing = await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderLocalRead', 'data', () => readOrderForOperation('sales_orders', id), 'crudDebugger.details.dexiePersistence')
    if (!existing || existing.isDeleted) {
        throw new Error('Sales order not found')
    }
    trace?.setEntityId(existing.id)
    trace?.setWorkspaceMode(getWorkspaceDataMode(existing.workspaceId))
    if (!isOrderApprovalRequested(existing)) {
        throw new Error('Order request is not pending approval')
    }
    if (existing.status !== 'draft') {
        throw new Error('Only draft sales order requests can be approved')
    }

    const updated: SalesOrder = {
        ...existing,
        ...buildApprovalReviewPatch(existing, reviewedBy)
    }

    await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderPreparation', 'application', () => assertSalesOrderProductsAvailable(updated))
    await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderPayment', 'unknown', () => appendInitialOrderPaymentTransaction('sales', updated), 'crudDebugger.details.salesOrderPaymentBoundary')
    await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderLocalWrite', 'persistence', () => db.sales_orders.put(updated), 'crudDebugger.details.dexiePersistence')
    await syncUpsertEntities('sales_orders', [updated as unknown as Record<string, unknown> & { id: string; version: number }], existing.workspaceId, { trace })
    await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderPayment', 'unknown', () => appendInitialOrderPaymentTransaction('sales', updated), 'crudDebugger.details.salesOrderPaymentBoundary')
    invalidateOrdersList(existing.workspaceId, 'sales')
    return updated
}

export function approveSalesOrderRequest(id: string, reviewedBy?: string | null) {
    return runSalesOrderCrud('update', (trace) => approveSalesOrderRequestInternal(id, reviewedBy, trace), undefined, id)
}

export async function setSalesOrderPaymentStatus(
    id: string,
    input: {
        isPaid: boolean
        paymentMethod?: SalesOrder['paymentMethod']
        paidAt?: string | null
    }
): Promise<SalesOrder> {
    const existing = await readOrderForOperation('sales_orders', id)
    if (!existing || existing.isDeleted) {
        throw new Error('Sales order not found')
    }
    if (input.paymentMethod !== undefined && input.paymentMethod !== existing.paymentMethod) {
        await assertSalesOrderHidePermissions(existing.workspaceId, {
            paymentMethod: input.paymentMethod
        })
    }
    if (isOrderFinancingMethod(existing.paymentMethod) || existing.linkedLoanId) {
        throw new Error('financed_order_payments_managed_in_loan_module')
    }
    if (!input.isPaid && existing.status !== 'draft') {
        throw new Error('non_financed_order_must_be_paid')
    }

    const now = new Date().toISOString()
    const counterparty = await normalizeSalesOrderCounterparty({
        businessPartnerId: existing.businessPartnerId ?? null,
        customerId: existing.businessPartnerId ?? existing.customerId,
        customerName: existing.customerName
    })
    const updated: SalesOrder = {
        ...existing,
        ...counterparty,
        isPaid: input.isPaid,
        paymentStatus: input.isPaid ? 'paid' : 'unpaid',
        paidAmount: input.isPaid ? existing.total : 0,
        balanceAmount: input.isPaid ? 0 : existing.total,
        paymentMethod: input.paymentMethod || existing.paymentMethod || 'cash',
        initialPaymentAmount: 0,
        paidAt: input.isPaid ? (input.paidAt || now) : null,
        nextDueDate: input.isPaid ? null : existing.firstDueDate || null,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    }

    if (existing.isLocked) {
        throw new Error('locked_order_immutable')
    }

    await db.sales_orders.put(updated)
    await syncUpsertEntities('sales_orders', [updated as unknown as Record<string, unknown> & { id: string; version: number }], existing.workspaceId)
    invalidateOrdersList(existing.workspaceId, 'sales')
    await Promise.all(
        Array.from(new Set([
            `${existing.customerId}::${existing.businessPartnerId || ''}`,
            `${updated.customerId}::${updated.businessPartnerId || ''}`
        ])).map((key) => {
            const [customerId, businessPartnerId] = key.split('::')
            return recalculateCustomerAndPartnerSummaries(
                existing.workspaceId,
                customerId || null,
                businessPartnerId || null
            )
        })
    )
    await reconcileSalesOrderCommissionBestEffort(
        existing.workspaceId,
        updated.id,
        updated.createdBy
    )
    return updated
}

async function lockSalesOrderInternal(id: string, trace?: CrudTraceHandle): Promise<SalesOrder> {
    const existing = await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderLocalRead', 'data', () => readOrderForOperation('sales_orders', id), 'crudDebugger.details.dexiePersistence')
    if (!existing || existing.isDeleted) {
        throw new Error('Sales order not found')
    }
    trace?.setEntityId(existing.id)
    trace?.setWorkspaceMode(getWorkspaceDataMode(existing.workspaceId))

    if (!existing.isPaid) {
        throw new Error('only_paid_orders_can_be_locked')
    }

    const now = new Date().toISOString()
    const updated: SalesOrder = {
        ...existing,
        isLocked: true,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    }

    await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderLocalWrite', 'persistence', () => db.sales_orders.put(updated), 'crudDebugger.details.dexiePersistence')
    await syncUpsertEntities('sales_orders', [updated as unknown as Record<string, unknown> & { id: string; version: number }], existing.workspaceId, { trace })
    invalidateOrdersList(existing.workspaceId, 'sales')
    return updated
}

export function lockSalesOrder(id: string) {
    return runSalesOrderCrud('update', (trace) => lockSalesOrderInternal(id, trace), undefined, id)
}

export type SalesOrderReturnLineInput = {
    orderItemId: string
    /** Paid quantity in the order line's original selected selling unit. */
    quantity?: number
    paidQuantity?: number
    /** Free-bonus quantity in the order line's original selected selling unit. */
    freeQuantity?: number
}

export type ReturnSalesOrderInput = {
    orderId: string
    /** Stable identity for retries of one user-confirmed return. */
    idempotencyKey?: string
    items: SalesOrderReturnLineInput[]
    reason: string
    returnedBy?: string | null
    actorRole?: string | null
    permissionKeys?: readonly WorkspacePermissionKey[]
    accountId?: string | null
    accountNameSnapshot?: string | null
}

export type CreatePostReturnOrderAdjustmentInput = {
    orderId: string
    returnId: string
    adjustment: OrderAdjustmentDraft
    notes?: string | null
    createdBy?: string | null
    actorRole?: string | null
}

/**
 * Adds an immutable correction to a posted return. It deliberately does not
 * rewrite the original return, its item rows, or payment reversals; those
 * remain the historical record while adjusted documents project this row.
 */
async function createPostReturnSalesOrderAdjustmentInternal(
    input: CreatePostReturnOrderAdjustmentInput,
    trace?: CrudTraceHandle
) {
    if (input.actorRole !== 'admin') {
        throw new Error('Only admins can add post-return adjustments')
    }

    const order = await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderLocalRead',
        'data',
        () => readOrderForOperation('sales_orders', input.orderId),
        'crudDebugger.details.dexiePersistence'
    )
    if (!order || order.isDeleted) {
        throw new Error('Sales order not found')
    }
    trace?.setEntityId(order.id)
    trace?.setWorkspaceMode(getWorkspaceDataMode(order.workspaceId))
    if (order.status !== 'completed' || order.returnStatus === 'none' || !order.returnStatus) {
        throw new Error('Post-return adjustments require a returned completed sales order')
    }
    if (order.isLocked) {
        throw new Error('locked_order_immutable')
    }

    const linkedReturn = await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderLocalRead',
        'data',
        () => db.order_returns.get(input.returnId),
        'crudDebugger.details.dexiePersistence'
    )
    if (!linkedReturn || linkedReturn.isDeleted || linkedReturn.status !== 'posted' || linkedReturn.orderId !== order.id) {
        throw new Error('Posted order return not found')
    }

    const confirmed = await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderPreparation',
        'application',
        () => createOrderAdjustment(input.adjustment, order.currency, order.exchangeRates)
    )
    if (!confirmed) {
        throw new Error('Invalid post-return adjustment')
    }

    const timestamp = new Date().toISOString()
    const notes = input.notes?.trim() || null
    const adjustment: OrderAdjustment = {
        ...confirmed,
        scope: 'post_return',
        returnId: linkedReturn.id,
        ...(notes ? { notes } : {}),
        createdAt: timestamp,
        createdBy: input.createdBy || null
    }
    const existingAdjustments = normalizeOrderAdjustments(order.orderAdjustments, order.currency)
    const updatedOrder: SalesOrder = {
        ...order,
        orderAdjustments: [...existingAdjustments, adjustment],
        updatedAt: timestamp,
        version: order.version + 1,
        ...getSyncMetadata(order.workspaceId, timestamp)
    }

    await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderLocalWrite',
        'persistence',
        () => db.sales_orders.put(updatedOrder),
        'crudDebugger.details.dexiePersistence'
    )
    await syncUpsertEntities(
        'sales_orders',
        [updatedOrder] as unknown as Array<Record<string, unknown> & { id: string; version: number }>,
        order.workspaceId,
        { trace }
    )
    await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.orderPaymentCommission',
        'response',
        () => reconcileSalesOrderCommissionBestEffort(order.workspaceId, order.id, input.createdBy),
    )

    invalidateOrdersList(order.workspaceId, 'sales')
    return { order: updatedOrder, adjustment }
}

export function createPostReturnSalesOrderAdjustment(input: CreatePostReturnOrderAdjustmentInput) {
    return runSalesOrderCrud('update', (trace) => createPostReturnSalesOrderAdjustmentInternal(input, trace), undefined, input.orderId)
}

type PreparedSalesOrderReturnLine = {
    item: SalesOrderItem
    selectedUnitQuantity: number
    paidSelectedUnitQuantity: number
    freeSelectedUnitQuantity: number
    quantity: number
    paidInventoryQuantity: number
    freeInventoryQuantity: number
    previouslyReturnedQuantity: number
    refundAmount: number
    unitRefundAmount: number
}

type RestoredOrderReturnLine = PreparedSalesOrderReturnLine & {
    restoredStorageId: string | null
    restoredBatchAllocations: StockBatchAllocation[]
}

function getSalesOrderOriginalTotal(order: SalesOrder) {
    const returnedAmount = roundAmount(Math.max(0, Number(order.returnedAmount || 0)), order.currency)
    return roundAmount(
        Math.max(0, Number(order.originalTotalAmount ?? Number(order.total || 0) + returnedAmount)),
        order.currency
    )
}

function getLoanReturnInstallmentStatus(dueDate: string | null, paidAmount: number, balanceAmount: number, today: string) {
    if (balanceAmount <= ORDER_AMOUNT_EPSILON) return 'paid' as const
    if (paidAmount > ORDER_AMOUNT_EPSILON) return 'partial' as const
    return dueDate && dueDate.slice(0, 10) < today ? 'overdue' as const : 'unpaid' as const
}

function getLoanReturnStatus(nextDueDate: string | null, balanceAmount: number, today: string) {
    if (balanceAmount <= ORDER_AMOUNT_EPSILON) return 'completed' as const
    return nextDueDate && nextDueDate.slice(0, 10) < today ? 'overdue' as const : 'active' as const
}

function getPaymentTransactionRemainingAmount(transaction: PaymentTransaction, rows: PaymentTransaction[]) {
    const reversalTotal = rows
        .filter((row) => !row.isDeleted && row.reversalOfTransactionId === transaction.id)
        .reduce((sum, row) => sum + Math.abs(Number(row.amount || 0)), 0)
    return roundOrderAmount(Math.max(0, Number(transaction.amount || 0) - reversalTotal), transaction.currency)
}

async function loadSalesOrderLoanReturnPaymentContext(order: SalesOrder, loan: Loan) {
    const [installments, loanPayments] = await Promise.all([
        db.loan_installments.where('loanId').equals(loan.id).and((item) => !item.isDeleted).sortBy('installmentNo'),
        db.loan_payments.where('loanId').equals(loan.id).and((item) => !item.isDeleted).toArray()
    ])
    const loanPaymentIds = loanPayments.map(payment => payment.id)
    const linkedPaymentTransactionIds = loanPayments.flatMap(payment =>
        [payment.paymentTransactionId, payment.reversalTransactionId].filter((id): id is string => !!id)
    )
    const relevantPaymentSourceIds = [...new Set([order.id, loan.id, ...loanPaymentIds])]
    const [paymentsBySource, paymentsBySubrecord, paymentsById] = await Promise.all([
        db.payment_transactions.where('sourceRecordId').anyOf(relevantPaymentSourceIds).toArray(),
        loanPaymentIds.length
            ? db.payment_transactions.where('sourceSubrecordId').anyOf(loanPaymentIds).toArray()
            : Promise.resolve([] as PaymentTransaction[]),
        linkedPaymentTransactionIds.length
            ? db.payment_transactions.bulkGet(linkedPaymentTransactionIds)
            : Promise.resolve([] as Array<PaymentTransaction | undefined>)
    ])
    const paymentRows = [...new Map([...paymentsBySource, ...paymentsBySubrecord, ...paymentsById.filter(Boolean)]
        .filter((row): row is PaymentTransaction => !!row && row.workspaceId === order.workspaceId)
        .map(row => [row.id, row])).values()]
    const paymentIds = [...new Set(paymentRows.map(row => row.id))]
    const reversals = paymentIds.length
        ? await db.payment_transactions.where('reversalOfTransactionId').anyOf(paymentIds).toArray()
        : []
    const paymentTransactions = [...new Map([...paymentRows, ...reversals]
        .filter(row => row.workspaceId === order.workspaceId)
        .map(row => [row.id, row])).values()]
    return { installments, loanPayments, paymentTransactions }
}

function findLoanPaymentSourceTransaction(payment: LoanPayment, rows: PaymentTransaction[]) {
    if (payment.paymentTransactionId) {
        const linked = rows.find(row => row.id === payment.paymentTransactionId)
        if (linked && !linked.isDeleted && !linked.reversalOfTransactionId) return linked
    }
    return rows
        .filter(row => !row.isDeleted && !row.reversalOfTransactionId)
        .find(row => row.metadata?.loanPaymentId === payment.id
            || (row.sourceSubrecordId === payment.id && row.sourceType !== 'loan_installment'))
}

async function assertSalesOrderLoanReturnPaymentsReversible(order: SalesOrder, returnAmount: number) {
    const loan = order.linkedLoanId ? await db.loans.get(order.linkedLoanId) : null
    if (!loan || loan.isDeleted || loan.source !== 'order' || loan.orderId !== order.id || loan.orderType !== 'sales') {
        throw new Error('The linked order loan was not found')
    }
    const { loanPayments, paymentTransactions } = await loadSalesOrderLoanReturnPaymentContext(order, loan)
    let remainingRefund = roundAmount(Math.max(0, returnAmount - Number(loan.balanceAmount || 0)), loan.settlementCurrency)
    const newestFirst = loanPayments.slice().sort((left, right) =>
        right.paidAt.localeCompare(left.paidAt) || right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
    )
    for (const payment of newestFirst) {
        if (remainingRefund <= ORDER_AMOUNT_EPSILON) break
        const applied = roundAmount(Math.min(Math.max(0, payment.amount), remainingRefund), loan.settlementCurrency)
        if (applied <= ORDER_AMOUNT_EPSILON) continue
        const transaction = findLoanPaymentSourceTransaction(payment, paymentTransactions)
        if (!transaction || transaction.voidId
            || getPaymentTransactionRemainingAmount(transaction, paymentTransactions) + ORDER_AMOUNT_EPSILON < applied) {
            throw new Error(i18n.t('orders.form.errors.loanRepaymentTransactionUnavailable'))
        }
        remainingRefund = roundAmount(Math.max(0, remainingRefund - applied), loan.settlementCurrency)
    }
}

async function appendOrderReturnPaymentReversal(input: {
    id?: string
    transaction: PaymentTransaction
    amount: number
    returnId: string
    reason: string
    paidAt?: string
    returnedBy?: string | null
    accountId?: string | null
    accountNameSnapshot?: string | null
}) {
    if (input.amount <= ORDER_AMOUNT_EPSILON) return null

    return appendPaymentTransaction(input.transaction.workspaceId, {
        id: input.id,
        idempotent: !!input.id,
        sourceModule: input.transaction.sourceModule,
        sourceType: input.transaction.sourceType,
        sourceRecordId: input.transaction.sourceRecordId,
        sourceSubrecordId: input.transaction.sourceSubrecordId ?? null,
        direction: input.transaction.direction,
        amount: -Math.abs(input.amount),
        currency: input.transaction.currency,
        paymentMethod: input.transaction.paymentMethod,
        paidAt: input.paidAt || new Date().toISOString(),
        counterpartyName: input.transaction.counterpartyName || null,
        referenceLabel: input.transaction.referenceLabel || null,
        note: `Order return ${input.returnId}: ${input.reason}`,
        createdBy: input.returnedBy || null,
        reversalOfTransactionId: input.transaction.id,
        accountId: input.accountId ?? input.transaction.accountId ?? null,
        accountNameSnapshot: input.accountNameSnapshot ?? input.transaction.accountNameSnapshot ?? null,
        metadata: {
            ...(input.transaction.metadata || {}),
            orderReturnId: input.returnId,
            returnReason: input.reason,
            partialReversal: true
        }
    })
}

async function restoreInventoryForSalesOrderReturn(
    order: SalesOrder,
    lines: PreparedSalesOrderReturnLine[],
    timestamp: string,
    returnId: string
): Promise<RestoredOrderReturnLine[]> {
    const stockProductIds = await readOrderReturnStockProductIds(
        order.workspaceId,
        lines.map(line => line.item.productId),
        new Map(lines.map(({ item }) => [item.productId, item.productName]))
    )
    const plans = await Promise.all(lines.map(async (line) => {
        if (!stockProductIds.has(line.item.productId)) {
            // Services retain return quantities and refund evidence, but have
            // no physical location, inventory movement or batch restoration.
            return { ...line, restoredStorageId: null, restoredAllocations: [] as StockBatchAllocation[],
                restoredBatchAllocations: [] as StockBatchAllocation[] }
        }
        const restoredStorageId = await resolveReturnStorageId({
            workspaceId: order.workspaceId,
            productId: line.item.productId,
            saleStorageId: line.item.storageId || order.sourceStorageId || null
        })
        if (!restoredStorageId) {
            throw new Error(`No active storage available for returned item ${line.item.productName}`)
        }

        const afterPreviousReturn = splitStockBatchAllocationsForReturn(
            line.item.batchAllocations || [],
            line.previouslyReturnedQuantity
        ).remainingAllocations
        const allocationSplit = splitStockBatchAllocationsForReturn(afterPreviousReturn, line.quantity)

        return {
            ...line,
            restoredStorageId,
            restoredAllocations: allocationSplit.restoredAllocations,
            restoredBatchAllocations: [] as StockBatchAllocation[]
        }
    }))

    const applied: typeof plans = []
    try {
        for (const plan of plans) {
            if (!plan.restoredStorageId) continue
            await adjustInventoryQuantity({
                workspaceId: order.workspaceId,
                productId: plan.item.productId,
                storageId: plan.restoredStorageId,
                quantityDelta: plan.quantity,
                timestamp,
                movement: {
                    productId: plan.item.productId,
                    storageId: plan.restoredStorageId,
                    transactionType: 'return',
                    referenceId: returnId,
                    referenceType: 'sales_order_return'
                }
            })
            if (plan.restoredAllocations.length > 0) {
                plan.restoredBatchAllocations = await restoreStockBatchAllocations(
                    order.workspaceId,
                    plan.item.productId,
                    plan.restoredStorageId,
                    plan.restoredAllocations,
                    { timestamp }
                )
            }
            applied.push(plan)
        }
    } catch (error) {
        for (const plan of [...applied].reverse()) {
            if (!plan.restoredStorageId) continue
            try {
                if (plan.restoredBatchAllocations.length > 0) {
                    await commitStockBatchAllocations(
                        order.workspaceId,
                        plan.item.productId,
                        plan.restoredStorageId,
                        plan.restoredBatchAllocations,
                        { timestamp }
                    )
                }
                await adjustInventoryQuantity({
                    workspaceId: order.workspaceId,
                    productId: plan.item.productId,
                    storageId: plan.restoredStorageId,
                    quantityDelta: -plan.quantity,
                    timestamp,
                    movement: null
                })
            } catch (rollbackError) {
                console.error('[Orders] Failed to roll back order-return inventory:', rollbackError)
            }
        }
        throw error
    }

    return plans.map((plan) => ({
        item: plan.item,
        selectedUnitQuantity: plan.selectedUnitQuantity,
        paidSelectedUnitQuantity: plan.paidSelectedUnitQuantity,
        freeSelectedUnitQuantity: plan.freeSelectedUnitQuantity,
        quantity: plan.quantity,
        paidInventoryQuantity: plan.paidInventoryQuantity,
        freeInventoryQuantity: plan.freeInventoryQuantity,
        previouslyReturnedQuantity: plan.previouslyReturnedQuantity,
        refundAmount: plan.refundAmount,
        unitRefundAmount: plan.unitRefundAmount,
        restoredStorageId: plan.restoredStorageId,
        restoredBatchAllocations: plan.restoredBatchAllocations
    }))
}

async function applySalesOrderReturnToFinancing(input: {
    order: SalesOrder
    returnId: string
    returnAmount: number
    isFullReturn: boolean
    reason: string
    returnedBy?: string | null
    accountId?: string | null
    accountNameSnapshot?: string | null
    timestamp: string
}) {
    const loan = input.order.linkedLoanId ? await db.loans.get(input.order.linkedLoanId) : null
    if (!loan || loan.isDeleted || loan.source !== 'order' || loan.orderId !== input.order.id || loan.orderType !== 'sales') {
        throw new Error('The linked order loan was not found')
    }

    const { installments, loanPayments, paymentTransactions } = await loadSalesOrderLoanReturnPaymentContext(input.order, loan)
    const initialPaymentIsLoanRepayment = paymentTransactions.some((payment) =>
        payment.sourceRecordId === loan.id && isOrderLoanInitialRepaymentTransaction(payment)
    )

    const originalLoanBalance = roundAmount(Math.max(0, Number(loan.balanceAmount || 0)), loan.settlementCurrency)
    let remainingRefund = roundAmount(Math.max(0, input.returnAmount - originalLoanBalance), loan.settlementCurrency)
    const updatedLoanPayments: Array<typeof loanPayments[number]> = []
    const loanPaymentRefunds: Array<{
        transaction: PaymentTransaction
        amount: number
        reversalTransactionId?: string
    }> = []
    let refundedLoanInitialPayment = 0
    const paymentsByNewestFirst = loanPayments
        .slice()
        .sort((left, right) => right.paidAt.localeCompare(left.paidAt) || right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))

    for (const payment of paymentsByNewestFirst) {
        if (remainingRefund <= ORDER_AMOUNT_EPSILON) break
        const applied = roundAmount(Math.min(Math.max(0, payment.amount), remainingRefund), loan.settlementCurrency)
        if (applied <= ORDER_AMOUNT_EPSILON) continue

        const nextAmount = roundAmount(Math.max(0, payment.amount - applied), loan.settlementCurrency)
        const sourceTransaction = findLoanPaymentSourceTransaction(payment, paymentTransactions)
        const isFullyReversed = nextAmount <= ORDER_AMOUNT_EPSILON
        const reversalTransactionId = isFullyReversed && sourceTransaction
            ? payment.reversalTransactionId || generateId()
            : null

        // A return can only reverse a loan repayment through its original
        // payment transaction. Legacy rows without that link must be repaired
        // before any loan balance or refund is changed.
        if (!sourceTransaction || sourceTransaction.voidId
            || getPaymentTransactionRemainingAmount(sourceTransaction, paymentTransactions) + ORDER_AMOUNT_EPSILON < applied) {
            throw new Error(i18n.t('orders.form.errors.loanRepaymentTransactionUnavailable'))
        }
        const updatedPayment = {
            ...payment,
            amount: isFullyReversed ? payment.amount : nextAmount,
            paymentTransactionId: payment.paymentTransactionId || sourceTransaction?.id || null,
            reversedAmount: isFullyReversed ? payment.amount : payment.reversedAmount ?? 0,
            reversalTransactionId: isFullyReversed ? reversalTransactionId : payment.reversalTransactionId ?? null,
            reversedAt: isFullyReversed ? input.timestamp : payment.reversedAt ?? null,
            reversedBy: isFullyReversed ? input.returnedBy || null : payment.reversedBy ?? null,
            isDeleted: isFullyReversed,
            updatedAt: input.timestamp,
            version: payment.version + 1,
            ...getSyncMetadata(input.order.workspaceId, input.timestamp)
        }
        updatedLoanPayments.push(updatedPayment)
        remainingRefund = roundAmount(Math.max(0, remainingRefund - applied), loan.settlementCurrency)

        if (sourceTransaction) {
            loanPaymentRefunds.push({
                transaction: sourceTransaction,
                amount: applied,
                reversalTransactionId: reversalTransactionId || undefined
            })
            if (isOrderLoanInitialRepaymentTransaction(sourceTransaction)) {
                refundedLoanInitialPayment = roundAmount(
                    refundedLoanInitialPayment + applied,
                    input.order.currency
                )
            }
        }
    }

    const activeUpdatedPayments = loanPayments.map((payment) =>
        updatedLoanPayments.find((candidate) => candidate.id === payment.id) || payment
    )
    const newLoanPaidAmount = roundAmount(
        activeUpdatedPayments
            .filter((payment) => !payment.isDeleted)
            .reduce((sum, payment) => sum + Math.max(0, Number(payment.amount || 0)), 0),
        loan.settlementCurrency
    )
    const standardInitialPaymentRefund = initialPaymentIsLoanRepayment
        ? 0
        : roundAmount(Math.max(0, remainingRefund), input.order.currency)
    const initialPaymentRefund = initialPaymentIsLoanRepayment
        ? roundAmount(
            Math.min(Math.max(0, Number(input.order.initialPaymentAmount || 0)), refundedLoanInitialPayment),
            input.order.currency
        )
        : standardInitialPaymentRefund
    const nextInitialPayment = roundAmount(
        Math.max(0, Number(input.order.initialPaymentAmount || 0) - initialPaymentRefund),
        input.order.currency
    )
    // A full order return cancels its loan; it is not a zero-value completed
    // loan. Simple order loans are originated for the full original order
    // total, so restore that principal after earlier partial returns reduced
    // it. Keep the refunded payments and written-off balance at zero. Apart
    // from preserving the financial history, this is required by the v1 loan
    // contract, which deliberately rejects a zero-principal active/completed
    // loan.
    const nextPrincipal = input.isFullReturn
        ? roundAmount(Math.max(
            0,
            input.order.paymentMethod === 'loan'
                ? getSalesOrderOriginalTotal(input.order)
                : Number(loan.principalAmount || 0)
        ), loan.settlementCurrency)
        : roundAmount(
            Math.max(0, Number(loan.principalAmount || 0) - input.returnAmount),
            loan.settlementCurrency
        )
    const nextBalance = input.isFullReturn
        ? 0
        : roundAmount(Math.max(0, nextPrincipal - newLoanPaidAmount), loan.settlementCurrency)

    const paidByInstallment = new Map<string, number>()
    let paymentToAllocate = newLoanPaidAmount
    for (const installment of installments) {
        const paid = roundAmount(Math.min(Math.max(0, Number(installment.plannedAmount || 0)), paymentToAllocate), loan.settlementCurrency)
        paidByInstallment.set(installment.id, paid)
        paymentToAllocate = roundAmount(Math.max(0, paymentToAllocate - paid), loan.settlementCurrency)
    }

    const originalRemaining = installments.reduce((sum, installment) => {
        const paid = paidByInstallment.get(installment.id) || 0
        return sum + Math.max(0, Number(installment.plannedAmount || 0) - paid)
    }, 0)
    let remainingBalanceToAllocate = nextBalance
    const today = input.timestamp.slice(0, 10)
    const updatedInstallments = installments.map((installment, index) => {
        if (input.isFullReturn) {
            return {
                ...installment,
                paidAmount: 0,
                balanceAmount: 0,
                status: 'cancelled' as const,
                paidAt: null,
                updatedAt: input.timestamp,
                version: installment.version + 1,
                ...getSyncMetadata(input.order.workspaceId, input.timestamp)
            }
        }

        const paidAmount = paidByInstallment.get(installment.id) || 0
        const existingRemaining = Math.max(0, Number(installment.plannedAmount || 0) - paidAmount)
        const isLast = index === installments.length - 1
        const balanceAmount = roundAmount(
            isLast
                ? remainingBalanceToAllocate
                : originalRemaining <= ORDER_AMOUNT_EPSILON
                    ? 0
                    : Math.min(remainingBalanceToAllocate, nextBalance * (existingRemaining / originalRemaining)),
            loan.settlementCurrency
        )
        remainingBalanceToAllocate = roundAmount(Math.max(0, remainingBalanceToAllocate - balanceAmount), loan.settlementCurrency)
        const plannedAmount = roundAmount(paidAmount + balanceAmount, loan.settlementCurrency)
        return {
            ...installment,
            plannedAmount,
            paidAmount,
            balanceAmount,
            status: getLoanReturnInstallmentStatus(installment.dueDate, paidAmount, balanceAmount, today),
            paidAt: balanceAmount <= ORDER_AMOUNT_EPSILON && paidAmount > ORDER_AMOUNT_EPSILON ? installment.paidAt || input.timestamp : null,
            updatedAt: input.timestamp,
            version: installment.version + 1,
            ...getSyncMetadata(input.order.workspaceId, input.timestamp)
        }
    })
    const nextDueDate = updatedInstallments.find((installment) => installment.balanceAmount > ORDER_AMOUNT_EPSILON)?.dueDate || null
    const updatedLoan = {
        ...loan,
        principalAmount: nextPrincipal,
        totalPaidAmount: newLoanPaidAmount,
        balanceAmount: nextBalance,
        nextDueDate,
        status: input.isFullReturn
            ? 'cancelled' as const
            : getLoanReturnStatus(nextDueDate, nextBalance, today),
        updatedAt: input.timestamp,
        version: loan.version + 1,
        ...getSyncMetadata(input.order.workspaceId, input.timestamp)
    }

    await db.transaction('rw', [db.loans, db.loan_installments, db.loan_payments], async () => {
        await db.loans.put(updatedLoan)
        if (updatedInstallments.length > 0) await db.loan_installments.bulkPut(updatedInstallments)
        if (updatedLoanPayments.length > 0) await db.loan_payments.bulkPut(updatedLoanPayments)
    })

    await Promise.all(loanPaymentRefunds.map(({ transaction, amount, reversalTransactionId }) =>
        appendOrderReturnPaymentReversal({
            id: reversalTransactionId,
            transaction,
            amount,
            returnId: input.returnId,
            reason: input.reason,
            paidAt: input.timestamp,
            returnedBy: input.returnedBy,
            accountId: input.accountId,
            accountNameSnapshot: input.accountNameSnapshot
        })
    ))
    if (standardInitialPaymentRefund > ORDER_AMOUNT_EPSILON) {
        const initialPayments = paymentTransactions
            .filter((transaction) => !transaction.isDeleted
                && transaction.sourceType === 'sales_order'
                && transaction.sourceRecordId === input.order.id
                && transaction.metadata?.isFinancingInitialPayment === true
            )
            .sort((left, right) => right.paidAt.localeCompare(left.paidAt) || right.createdAt.localeCompare(left.createdAt))
        let remainingInitialRefund = standardInitialPaymentRefund
        for (const transaction of initialPayments) {
            if (remainingInitialRefund <= ORDER_AMOUNT_EPSILON) break
            const available = getPaymentTransactionRemainingAmount(transaction, paymentTransactions)
            const applied = roundAmount(Math.min(available, remainingInitialRefund), input.order.currency)
            if (applied <= ORDER_AMOUNT_EPSILON) continue
            await appendOrderReturnPaymentReversal({
                transaction,
                amount: applied,
                returnId: input.returnId,
                reason: input.reason,
                returnedBy: input.returnedBy,
                accountId: input.accountId,
                accountNameSnapshot: input.accountNameSnapshot
            })
            remainingInitialRefund = roundAmount(Math.max(0, remainingInitialRefund - applied), input.order.currency)
        }
        if (remainingInitialRefund > ORDER_AMOUNT_EPSILON) {
            await appendPaymentTransaction(input.order.workspaceId, {
                sourceModule: 'orders',
                sourceType: 'order_return',
                sourceRecordId: input.returnId,
                direction: 'outgoing',
                amount: remainingInitialRefund,
                currency: input.order.currency,
                paymentMethod: 'cash',
                paidAt: input.timestamp,
                counterpartyName: input.order.customerName,
                referenceLabel: input.order.orderNumber,
                note: `Order return ${input.returnId}: financing down payment refund`,
                createdBy: input.returnedBy || null,
                accountId: input.accountId ?? null,
                accountNameSnapshot: input.accountNameSnapshot ?? null,
                metadata: {
                    orderId: input.order.id,
                    orderReturnId: input.returnId,
                    financingInitialPaymentRefund: true
                }
            })
        }
    }

    await Promise.all([
        syncUpsertEntities('loans', [updatedLoan], input.order.workspaceId),
        syncUpsertEntities('loan_installments', updatedInstallments, input.order.workspaceId),
        syncUpsertEntities(
            'loan_payments',
            updatedLoanPayments as unknown as Array<Record<string, unknown> & { id: string; version: number }>,
            input.order.workspaceId
        )
    ])

    return { loan: updatedLoan, initialPaymentAmount: nextInitialPayment, initialPaymentIsLoanRepayment }
}

type PreparedSalesOrderReturn = {
    quantitiesByItemId: Map<string, number>
    returnedQuantityByItemId: Map<string, number>
    returnedPaidInventoryByItemId: Map<string, number>
    returnedFreeInventoryByItemId: Map<string, number>
    preparedLines: PreparedSalesOrderReturnLine[]
    returnAmount: number
    willBeFullyReturned: boolean
    originalTotal: number
    returnedAmount: number
}

async function prepareSalesOrderReturn(
    order: SalesOrder,
    input: ReturnSalesOrderInput
): Promise<PreparedSalesOrderReturn> {
    const quantitiesByItemId = new Map<string, number>()
    const requestedByItemId = new Map<string, { paidSelected: number; freeSelected: number }>()
    for (const line of input.items) {
        const paidSelected = roundQuantity(Number(line.paidQuantity ?? line.quantity ?? 0))
        const freeSelected = roundQuantity(Number(line.freeQuantity ?? 0))
        if (!isPositiveQuantity(paidSelected + freeSelected) || paidSelected < 0 || freeSelected < 0) {
            throw new Error('Return quantity must be greater than zero')
        }
        if (requestedByItemId.has(line.orderItemId)) {
            throw new Error('Return items must be unique')
        }
        requestedByItemId.set(line.orderItemId, { paidSelected, freeSelected })
    }

    const [existingReturnItems, existingReturns] = await Promise.all([
        db.order_return_items.where('orderId').equals(order.id).and((item) => !item.isDeleted).toArray(),
        db.order_returns.where('orderId').equals(order.id).and((item) => !item.isDeleted && item.status === 'posted').toArray()
    ])
    const returnedQuantityByItemId = new Map<string, number>()
    const returnedPaidInventoryByItemId = new Map<string, number>()
    const returnedFreeInventoryByItemId = new Map<string, number>()
    for (const returnItem of existingReturnItems) {
        const orderItem = order.items.find((item) => item.id === returnItem.orderItemId)
        const totalReturned = returnItem.inventoryQuantity ?? returnItem.quantity
        const legacyPaidReturned = Math.min(totalReturned, orderItem ? getOrderLinePaidInventoryQuantity(orderItem) : totalReturned)
        const paidReturned = returnItem.paidInventoryQuantity ?? legacyPaidReturned
        const freeReturned = returnItem.freeInventoryQuantity ?? Math.max(0, totalReturned - paidReturned)
        returnedQuantityByItemId.set(
            returnItem.orderItemId,
            roundQuantity((returnedQuantityByItemId.get(returnItem.orderItemId) || 0) + totalReturned)
        )
        returnedPaidInventoryByItemId.set(returnItem.orderItemId,
            roundQuantity((returnedPaidInventoryByItemId.get(returnItem.orderItemId) || 0) + paidReturned))
        returnedFreeInventoryByItemId.set(returnItem.orderItemId,
            roundQuantity((returnedFreeInventoryByItemId.get(returnItem.orderItemId) || 0) + freeReturned))
    }
    const returnedAmount = roundAmount(
        existingReturns.reduce((sum, row) => sum + Math.max(0, Number(row.refundAmount || 0)), 0),
        order.currency
    )
    const originalTotal = getSalesOrderOriginalTotal(order)
    const itemValueBase = order.items.reduce((sum, item) => sum + Math.max(0, Number(item.lineTotal || 0)), 0)
    const fallbackItemValueBase = itemValueBase > ORDER_AMOUNT_EPSILON ? itemValueBase : order.items.length

    const preparedLines: PreparedSalesOrderReturnLine[] = []
    for (const [orderItemId, requested] of requestedByItemId) {
        const item = order.items.find((candidate) => candidate.id === orderItemId)
        if (!item) {
            throw new Error('Order item not found')
        }
        const factor = getOrderLineUnitFactor(item)
        const paidInventoryQuantity = roundQuantity(requested.paidSelected * factor)
        const freeInventoryQuantity = roundQuantity(requested.freeSelected * factor)
        const quantity = roundQuantity(paidInventoryQuantity + freeInventoryQuantity)
        quantitiesByItemId.set(orderItemId, quantity)
        const totalQuantity = getOrderLineInventoryQuantity(item)
        const totalPaidQuantity = getOrderLinePaidInventoryQuantity(item)
        const totalFreeQuantity = getOrderLineFreeBonusInventoryQuantity(item)
        const previouslyReturnedQuantity = returnedQuantityByItemId.get(orderItemId) || 0
        const previouslyReturnedPaid = returnedPaidInventoryByItemId.get(orderItemId) || 0
        const previouslyReturnedFree = returnedFreeInventoryByItemId.get(orderItemId) || 0
        if (paidInventoryQuantity - (totalPaidQuantity - previouslyReturnedPaid) > ORDER_AMOUNT_EPSILON
            || freeInventoryQuantity - (totalFreeQuantity - previouslyReturnedFree) > ORDER_AMOUNT_EPSILON
            || quantity - (totalQuantity - previouslyReturnedQuantity) > ORDER_AMOUNT_EPSILON) {
            throw new Error(`Return quantity exceeds the remaining quantity for ${item.productName}`)
        }

        const itemShare = itemValueBase > ORDER_AMOUNT_EPSILON
            ? Math.max(0, Number(item.lineTotal || 0)) / itemValueBase
            : 1 / fallbackItemValueBase
        const cumulativePrevious = totalPaidQuantity > ORDER_AMOUNT_EPSILON
            ? originalTotal * itemShare * (previouslyReturnedPaid / totalPaidQuantity)
            : 0
        const cumulativeCurrent = totalPaidQuantity > ORDER_AMOUNT_EPSILON
            ? originalTotal * itemShare * ((previouslyReturnedPaid + paidInventoryQuantity) / totalPaidQuantity)
            : 0
        const refundAmount = roundAmount(Math.max(0, cumulativeCurrent - cumulativePrevious), order.currency)
        preparedLines.push({
            item,
            selectedUnitQuantity: roundQuantity(requested.paidSelected + requested.freeSelected),
            paidSelectedUnitQuantity: requested.paidSelected,
            freeSelectedUnitQuantity: requested.freeSelected,
            quantity,
            paidInventoryQuantity,
            freeInventoryQuantity,
            previouslyReturnedQuantity,
            refundAmount,
            unitRefundAmount: roundAmount(refundAmount / Math.max(requested.paidSelected, 1), order.currency)
        })
    }

    let returnAmount = roundAmount(preparedLines.reduce((sum, line) => sum + line.refundAmount, 0), order.currency)
    const willBeFullyReturned = order.items.every((item) => {
        const newlyReturned = quantitiesByItemId.get(item.id) || 0
        return (returnedQuantityByItemId.get(item.id) || 0) + newlyReturned >= getOrderLineInventoryQuantity(item) - ORDER_AMOUNT_EPSILON
    })
    if (willBeFullyReturned && preparedLines.length > 0) {
        // The persisted order value is authoritative if legacy data and ledger rows disagree.
        const expectedReturnAmount = roundAmount(Math.max(0, Number(order.total || 0)), order.currency)
        const fullReturnDifference = roundAmount(expectedReturnAmount - returnAmount, order.currency)
        if (Math.abs(fullReturnDifference) > ORDER_AMOUNT_EPSILON) {
            const last = preparedLines[preparedLines.length - 1]
            last.refundAmount = roundAmount(Math.max(0, last.refundAmount + fullReturnDifference), order.currency)
            last.unitRefundAmount = roundAmount(
                last.refundAmount / Math.max(last.paidSelectedUnitQuantity, 1),
                order.currency
            )
            returnAmount = roundAmount(returnAmount + fullReturnDifference, order.currency)
        }
    }
    if (returnAmount - Number(order.total || 0) > ORDER_AMOUNT_EPSILON) {
        throw new Error('Return amount exceeds the remaining order total')
    }

    return {
        quantitiesByItemId,
        returnedQuantityByItemId,
        returnedPaidInventoryByItemId,
        returnedFreeInventoryByItemId,
        preparedLines,
        returnAmount,
        willBeFullyReturned,
        originalTotal,
        returnedAmount
    }
}

async function returnUnpaidSalesOrder(order: SalesOrder, input: ReturnSalesOrderInput) {
    const {
        quantitiesByItemId,
        returnedQuantityByItemId,
        returnedPaidInventoryByItemId,
        returnedFreeInventoryByItemId,
        preparedLines,
        returnAmount,
        willBeFullyReturned,
        originalTotal,
        returnedAmount
    } = await prepareSalesOrderReturn(order, input)

    const returnId = input.idempotencyKey || generateId()
    const timestamp = new Date().toISOString()

    const restoredLines = await restoreInventoryForSalesOrderReturn(order, preparedLines, timestamp, returnId)
    const newReturnedAmount = roundAmount(returnedAmount + returnAmount, order.currency)
    const nextTotal = roundAmount(Math.max(0, Number(order.total || 0) - returnAmount), order.currency)
    const nextBalance = roundAmount(Math.max(0, Number(order.balanceAmount || 0) - returnAmount), order.currency)
    const nextReturnStatus = willBeFullyReturned ? 'full' as const : 'partial' as const
    const scale = nextTotal / Math.max(Number(order.total || 0), 1)
    const updatedOrder: SalesOrder = {
        ...order,
        items: order.items.map((item) => {
            const returnedLine = preparedLines.find((line) => line.item.id === item.id)
            return {
                ...item,
                returnedQuantity: Math.min(
                    getOrderLineInventoryQuantity(item),
                    roundQuantity((returnedQuantityByItemId.get(item.id) || 0) + (quantitiesByItemId.get(item.id) || 0))
                ),
                returnedPaidInventoryQuantity: Math.min(
                    getOrderLinePaidInventoryQuantity(item),
                    roundQuantity((returnedPaidInventoryByItemId.get(item.id) || 0) + (returnedLine?.paidInventoryQuantity || 0))
                ),
                returnedFreeInventoryQuantity: Math.min(
                    getOrderLineFreeBonusInventoryQuantity(item),
                    roundQuantity((returnedFreeInventoryByItemId.get(item.id) || 0) + (returnedLine?.freeInventoryQuantity || 0))
                )
            }
        }),
        originalTotalAmount: order.originalTotalAmount ?? originalTotal,
        returnedAmount: newReturnedAmount,
        returnStatus: nextReturnStatus,
        returnedAt: timestamp,
        returnedBy: input.returnedBy || null,
        total: nextTotal,
        subtotal: roundAmount(Math.max(0, Number(order.subtotal || 0) * scale), order.currency),
        discount: roundAmount(Math.max(0, Number(order.discount || 0) * scale), order.currency),
        tax: roundAmount(Math.max(0, Number(order.tax || 0) * scale), order.currency),
        balanceAmount: willBeFullyReturned ? 0 : nextBalance,
        paymentStatus: 'unpaid',
        paidAmount: order.paidAmount,
        paidAt: order.paidAt,
        updatedAt: timestamp,
        version: order.version + 1,
        ...getSyncMetadata(order.workspaceId, timestamp)
    }
    const orderReturn: OrderReturn = {
        id: returnId,
        workspaceId: order.workspaceId,
        orderId: order.id,
        reason: input.reason,
        status: 'posted',
        refundAmount: returnAmount,
        returnedBy: input.returnedBy || null,
        returnedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 1,
        isDeleted: false,
        ...getSyncMetadata(order.workspaceId, timestamp)
    }
    const orderReturnItems: OrderReturnItem[] = restoredLines.map((line) => ({
        id: generateId(),
        workspaceId: order.workspaceId,
        returnId,
        orderId: order.id,
        orderItemId: line.item.id,
        quantity: line.quantity,
        selectedUnitQuantity: line.selectedUnitQuantity,
        paidSelectedUnitQuantity: line.paidSelectedUnitQuantity,
        freeSelectedUnitQuantity: line.freeSelectedUnitQuantity,
        inventoryQuantity: line.quantity,
        paidInventoryQuantity: line.paidInventoryQuantity,
        freeInventoryQuantity: line.freeInventoryQuantity,
        unitRef: line.item.unitRef ?? null,
        unit: line.item.unit ?? null,
        unitNameSnapshot: line.item.unitNameSnapshot ?? null,
        baseUnitRef: line.item.baseUnitRef ?? null,
        baseUnitCode: line.item.baseUnitCode ?? line.item.unit ?? null,
        baseUnitNameSnapshot: line.item.baseUnitNameSnapshot ?? null,
        unitFactor: getOrderLineUnitFactor(line.item),
        unitRefundAmount: line.unitRefundAmount,
        refundAmount: line.refundAmount,
        restoredStorageId: line.restoredStorageId,
        restoredBatchAllocations: line.restoredBatchAllocations,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 1,
        isDeleted: false,
        ...getSyncMetadata(order.workspaceId, timestamp)
    }))

    await db.transaction('rw', [db.sales_orders, db.order_returns, db.order_return_items], async () => {
        await db.sales_orders.put(updatedOrder)
        await db.order_returns.put(orderReturn)
        await db.order_return_items.bulkPut(orderReturnItems)
    })

    await recalculateCustomerAndPartnerSummaries(order.workspaceId, order.customerId, order.businessPartnerId)

    // Return rows establish the server-authorized audit trail before the
    // sales-order summary is updated. This is required by the RLS policy.
    await syncUpsertEntities(
        'order_returns',
        [orderReturn] as unknown as Array<Record<string, unknown> & { id: string; version: number }>,
        order.workspaceId
    )
    await syncUpsertEntities(
        'order_return_items',
        orderReturnItems as unknown as Array<Record<string, unknown> & { id: string; version: number }>,
        order.workspaceId
    )
    await syncUpsertEntities(
        'sales_orders',
        [updatedOrder] as unknown as Array<Record<string, unknown> & { id: string; version: number }>,
        order.workspaceId,
        // Return item rows are the authoritative audit record. Keep the
        // server's immutable order-line snapshots when updating the summary.
        { omitFields: ['items'] }
    )

    await reverseSalesOrderCommissionForReturnBestEffort(
        order.workspaceId,
        orderReturn.id,
        input.returnedBy
    )

    return { order: updatedOrder, return: orderReturn, items: orderReturnItems, paymentAction: 'none' as const }
}

const salesOrderReturnRequestsInFlight = new Map<string, { fingerprint: string; task: Promise<Awaited<ReturnType<typeof returnSalesOrderOnce>>> }>()

export function returnSalesOrder(input: ReturnSalesOrderInput) {
    const execute = async () => {
        const offlineOrder = await readOrderForOperation('sales_orders', input.orderId)
        const runReturn = () => runCrudOperation(
            { action: 'create', entityKey: 'salesOrderReturn', entityId: input.idempotencyKey || undefined },
            (trace) => returnSalesOrderOnce(input, trace)
        )
        const result = offlineOrder && await needsOfflineStockOperation(offlineOrder.workspaceId)
            ? await runOfflineStockOperation(offlineOrder.workspaceId, 'return', runReturn) : await runReturn()
        invalidateOrdersList(result.order.workspaceId, 'sales')
        return result
    }
    if (!input.idempotencyKey) return execute()
    const key = `${input.orderId}:${input.idempotencyKey}`
    const fingerprint = JSON.stringify({ ...input, items: [...input.items].sort((left, right) => left.orderItemId.localeCompare(right.orderItemId)) })
    const existing = salesOrderReturnRequestsInFlight.get(key)
    if (existing) return existing.fingerprint === fingerprint ? existing.task : Promise.reject(new Error('return_request_identity_mismatch'))
    const task = execute()
    salesOrderReturnRequestsInFlight.set(key, { fingerprint, task })
    void task.finally(() => { if (salesOrderReturnRequestsInFlight.get(key)?.task === task) salesOrderReturnRequestsInFlight.delete(key) }).catch(() => undefined)
    return task
}

type SalesOrderReturnRemoteFilter = { column: string; value: string | string[] }

async function readSalesOrderReturnRemoteRows(
    tableName: string,
    workspaceId: string,
    filters: SalesOrderReturnRemoteFilter[],
    trace?: CrudTraceHandle
) {
    if (filters.some(filter => Array.isArray(filter.value) && filter.value.length === 0)) return []

    const read = async () => {
        const client = getSupabaseClientForTable(tableName)
        const remoteTableName = getSupabaseRemoteTableName(tableName)
        const rows: Array<Record<string, unknown>> = []
        for (let from = 0; ; from += 500) {
            let query: any = client.from(remoteTableName).select('*').eq('workspace_id', workspaceId)
            for (const filter of filters) {
                query = Array.isArray(filter.value)
                    ? query.in(filter.column, filter.value)
                    : query.eq(filter.column, filter.value)
            }
            const result = await runSupabaseAction(`orders.returnContext.${tableName}`, () =>
                query.order('id').range(from, from + 499)
            )
            if (result.error) throw normalizeSupabaseActionError(result.error)
            const page: Record<string, unknown>[] = Array.isArray(result.data) ? result.data : []
            rows.push(...page.map(row => toCamelCase(row) as Record<string, unknown>))
            if (page.length < 500) return rows
        }
    }
    return measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderRemote',
        'network',
        read,
        'crudDebugger.details.salesOrderRemoteRoundTrip'
    )
}

function asFreshRemoteOrderRow<T extends { id: string; workspaceId: string }>(row: Record<string, unknown>, syncedAt: string): T {
    return { ...row, syncStatus: 'synced', lastSyncedAt: syncedAt } as unknown as T
}

async function replaceFreshRemoteOrderRows(
    table: any,
    localRows: Array<{ id: string; workspaceId: string; syncStatus?: string }>,
    remoteRows: Array<{ id: string; workspaceId: string }>,
    workspaceId: string
) {
    const scopedLocalRows = localRows.filter(row => row.workspaceId === workspaceId)
    const remoteIds = new Set(remoteRows.map(row => row.id))
    const unconfirmedLocalRows = scopedLocalRows.filter(row => row.syncStatus && row.syncStatus !== 'synced')
    if (unconfirmedLocalRows.length > 0) throw new Error('return_request_identity_mismatch')

    const staleIds = scopedLocalRows
        .filter(row => !remoteIds.has(row.id) && (!row.syncStatus || row.syncStatus === 'synced'))
        .map(row => row.id)
    if (staleIds.length > 0) await table.bulkDelete(staleIds)
    if (remoteRows.length > 0) await table.bulkPut(remoteRows)
}

async function readFreshSalesOrderFromSupabase(orderId: string, workspaceId: string, trace?: CrudTraceHandle): Promise<SalesOrder> {
    const remoteOrderRows = await readSalesOrderReturnRemoteRows('sales_orders', workspaceId, [
        { column: 'id', value: orderId }
    ], trace)
    const remoteOrderRow = remoteOrderRows[0]
    if (!remoteOrderRow || remoteOrderRow.workspaceId !== workspaceId || remoteOrderRow.isDeleted) {
        throw new Error('Sales order not found')
    }
    return asFreshRemoteOrderRow<SalesOrder>(remoteOrderRow, new Date().toISOString())
}

/** Refresh the single order's return and payment evidence from Cloud/Hybrid source of truth. */
async function refreshSalesOrderReturnContext(orderId: string, workspaceId: string, trace?: CrudTraceHandle): Promise<SalesOrder> {
    const freshOrder = await readFreshSalesOrderFromSupabase(orderId, workspaceId, trace)
    const cachedOrder = await readOrderForOperation('sales_orders', orderId)
    if (cachedOrder && ((cachedOrder.syncStatus && cachedOrder.syncStatus !== 'synced')
        || Number(cachedOrder.version || 0) > Number(freshOrder.version || 0))) {
        throw new Error('return_request_identity_mismatch')
    }

    const [remoteReturnsRaw, remoteReturnItemsRaw, remoteLoansRaw] = await Promise.all([
        readSalesOrderReturnRemoteRows('order_returns', workspaceId, [
            { column: 'order_id', value: orderId }
        ], trace),
        readSalesOrderReturnRemoteRows('order_return_items', workspaceId, [
            { column: 'order_id', value: orderId }
        ], trace),
        freshOrder.linkedLoanId
            ? readSalesOrderReturnRemoteRows('loans', workspaceId, [{ column: 'id', value: freshOrder.linkedLoanId }], trace)
            : Promise.resolve([])
    ])
    const syncedAt = freshOrder.lastSyncedAt || new Date().toISOString()
    const remoteReturns = remoteReturnsRaw.map(row => asFreshRemoteOrderRow<OrderReturn>(row, syncedAt))
    const remoteReturnItems = remoteReturnItemsRaw.map(row => asFreshRemoteOrderRow<OrderReturnItem>(row, syncedAt))
    const remoteLoans = remoteLoansRaw.map(row => asFreshRemoteOrderRow<Loan>(row, syncedAt))
    const loanIds = remoteLoans.map(row => row.id)
    const remoteLoanPaymentsRaw = loanIds.length
        ? await readSalesOrderReturnRemoteRows('loan_payments', workspaceId, [{ column: 'loan_id', value: loanIds }], trace)
        : []
    const remoteLoanInstallmentsRaw = loanIds.length
        ? await readSalesOrderReturnRemoteRows('loan_installments', workspaceId, [{ column: 'loan_id', value: loanIds }], trace)
        : []
    const remoteLoanPayments = remoteLoanPaymentsRaw.map(row => asFreshRemoteOrderRow<LoanPayment>(row, syncedAt))
    const remoteLoanInstallments = remoteLoanInstallmentsRaw.map(row => asFreshRemoteOrderRow<LoanInstallment>(row, syncedAt))
    const sourceRecordIds = [...new Set([orderId, ...loanIds, ...remoteReturns.map(row => row.id)])]
    const linkedPaymentIds = [...new Set(remoteLoanPayments.flatMap(row =>
        [row.paymentTransactionId, row.reversalTransactionId].filter((id): id is string => !!id)
    ))]
    const [paymentsBySource, paymentsById, paymentsBySubrecord] = await Promise.all([
        readSalesOrderReturnRemoteRows('payment_transactions', workspaceId, [{ column: 'source_record_id', value: sourceRecordIds }], trace),
        linkedPaymentIds.length
            ? readSalesOrderReturnRemoteRows('payment_transactions', workspaceId, [{ column: 'id', value: linkedPaymentIds }], trace)
            : Promise.resolve([]),
        remoteLoanPayments.length
            ? readSalesOrderReturnRemoteRows('payment_transactions', workspaceId, [{ column: 'source_subrecord_id', value: remoteLoanPayments.map(row => row.id) }], trace)
            : Promise.resolve([])
    ])
    const originalPaymentIds = [...new Set([...paymentsBySource, ...paymentsById, ...paymentsBySubrecord].map(row => String(row.id)))]
    const remoteReversals = originalPaymentIds.length
        ? await readSalesOrderReturnRemoteRows('payment_transactions', workspaceId, [{ column: 'reversal_of_transaction_id', value: originalPaymentIds }], trace)
        : []
    const remotePayments = [...new Map([...paymentsBySource, ...paymentsById, ...paymentsBySubrecord, ...remoteReversals]
        .map(row => [String(row.id), asFreshRemoteOrderRow<PaymentTransaction>(row, syncedAt)])).values()]
    const localReturnRows = await db.order_returns.where('orderId').equals(orderId).toArray()
    const localReturnItemRows = await db.order_return_items.where('orderId').equals(orderId).toArray()
    const localLoanRows = freshOrder.linkedLoanId ? [await db.loans.get(freshOrder.linkedLoanId)].filter(Boolean) as Loan[] : []
    const localLoanPaymentRows = loanIds.length ? await db.loan_payments.where('loanId').anyOf(loanIds).toArray() : []
    const localLoanInstallmentRows = loanIds.length ? await db.loan_installments.where('loanId').anyOf(loanIds).toArray() : []
    const localPaymentSources = await db.payment_transactions.where('sourceRecordId').anyOf(sourceRecordIds).toArray()
    const localLinkedPayments = linkedPaymentIds.length ? await db.payment_transactions.bulkGet(linkedPaymentIds) : []
    const possibleOriginalIds = [...new Set([
        ...originalPaymentIds,
        ...localPaymentSources.map(row => row.id),
        ...linkedPaymentIds
    ])]
    const localPaymentReversals = possibleOriginalIds.length
        ? await db.payment_transactions.where('reversalOfTransactionId').anyOf(possibleOriginalIds).toArray()
        : []
    const localPaymentRows = [...new Map([...localPaymentSources, ...localLinkedPayments.filter(Boolean), ...localPaymentReversals]
        .map(row => [row!.id, row!])).values()]

    await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderResponse', 'response', () => db.transaction('rw', [
        db.sales_orders, db.order_returns, db.order_return_items, db.loans, db.loan_payments,
        db.loan_installments, db.payment_transactions
    ], async () => {
        await db.sales_orders.put(freshOrder)
        await replaceFreshRemoteOrderRows(db.order_returns, localReturnRows, remoteReturns, workspaceId)
        await replaceFreshRemoteOrderRows(db.order_return_items, localReturnItemRows, remoteReturnItems, workspaceId)
        await replaceFreshRemoteOrderRows(db.loans, localLoanRows, remoteLoans, workspaceId)
        await replaceFreshRemoteOrderRows(db.loan_payments, localLoanPaymentRows, remoteLoanPayments, workspaceId)
        await replaceFreshRemoteOrderRows(db.loan_installments, localLoanInstallmentRows, remoteLoanInstallments, workspaceId)
        await replaceFreshRemoteOrderRows(db.payment_transactions, localPaymentRows, remotePayments, workspaceId)
    }), 'crudDebugger.details.salesOrderAtomicResponse')
    return freshOrder
}

async function returnSalesOrderOnce(input: ReturnSalesOrderInput, trace?: CrudTraceHandle) {
    let order = await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderLocalRead',
        'data',
        () => readOrderForOperation('sales_orders', input.orderId),
        'crudDebugger.details.dexiePersistence'
    )
    if (!order || order.isDeleted) {
        throw new Error('Sales order not found')
    }
    trace?.setWorkspaceMode(getWorkspaceDataMode(order.workspaceId))
    const cloudBacked = shouldUseCloudBusinessData(order.workspaceId) && isOnline(order.workspaceId)
    if (cloudBacked) {
        order = await readFreshSalesOrderFromSupabase(order.id, order.workspaceId, trace)
    }
    await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderPreparation', 'application', async () => {
        await assertSalesOrderServiceAccess(order!)
        if (!canReturnSalesOrder({
            actorRole: input.actorRole,
            actorId: input.returnedBy,
            orderCreatedBy: order!.createdBy,
            permissionKeys: input.permissionKeys
        })) {
            throw new Error(SALES_ORDER_RETURN_NOT_ALLOWED)
        }
    })
    if (input.idempotencyKey) {
        const returnWorkspaceId = order.workspaceId
        let previous = await measureSalesOrderStage(
            trace,
            'crudDebugger.stages.salesOrderLocalRead',
            'data',
            () => db.order_returns.get(input.idempotencyKey!),
            'crudDebugger.details.dexiePersistence'
        )
        // A normal authenticated read recovers retry identity after a cache reset.
        if (!previous && shouldUseCloudBusinessData(returnWorkspaceId) && isOnline(returnWorkspaceId)) {
            const result = await measureSalesOrderStage(
                trace,
                'crudDebugger.stages.salesOrderRemote',
                'network',
                () => runSupabaseAction('orders.returnRetry.read', () => getSupabaseClientForTable('order_returns')
                    .from('order_returns').select('*').eq('workspace_id', returnWorkspaceId).eq('id', input.idempotencyKey!).maybeSingle()),
                'crudDebugger.details.salesOrderRemoteRoundTrip'
            )
            if (result.error) throw normalizeSupabaseActionError(result.error)
            if (result.data) {
                previous = toCamelCase(result.data) as unknown as OrderReturn
                const lines = await measureSalesOrderStage(
                    trace,
                    'crudDebugger.stages.salesOrderRemote',
                    'network',
                    () => runSupabaseAction('orders.returnRetry.readItems', () => getSupabaseClientForTable('order_return_items')
                        .from('order_return_items').select('*').eq('workspace_id', returnWorkspaceId).eq('return_id', previous!.id)),
                    'crudDebugger.details.salesOrderRemoteRoundTrip'
                )
                if (lines.error) throw normalizeSupabaseActionError(lines.error)
                await db.order_returns.put(previous)
                await db.order_return_items.bulkPut((lines.data ?? []).map(row => toCamelCase(row) as unknown as OrderReturnItem))
            }
        }
        if (previous) {
            const items = await db.order_return_items.where('returnId').equals(previous.id).toArray()
            const matches = previous.orderId === input.orderId && previous.workspaceId === order.workspaceId && previous.reason === input.reason.trim()
                && items.length === input.items.length && input.items.every(line => items.some(item =>
                    item.orderItemId === line.orderItemId && quantitiesEqual(item.quantity,
                        (line.quantity ?? ((line.paidQuantity ?? 0) + (line.freeQuantity ?? 0))) * (item.unitFactor ?? 1))
                    && (line.paidQuantity === undefined || quantitiesEqual(item.paidSelectedUnitQuantity ?? 0, line.paidQuantity))
                    && (line.freeQuantity === undefined || quantitiesEqual(item.freeSelectedUnitQuantity ?? 0, line.freeQuantity))))
            if (!matches) throw new Error('return_request_identity_mismatch')
            trace?.setEntityId(previous.id)
            return { order, return: previous, items }
        }
    }
    if (cloudBacked) {
        order = await refreshSalesOrderReturnContext(order.id, order.workspaceId, trace)
    }
    if (order.status !== 'completed') {
        throw new Error('Only completed sales orders can be returned')
    }
    assertInventoryMutationConnectivity(order.workspaceId)

    const reason = input.reason.trim()
    if (!reason) {
        throw new Error('Select a return reason')
    }
    if (input.items.length === 0) {
        throw new Error('Select at least one item to return')
    }

    const preparedReturn = await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderPreparation',
        'application',
        () => prepareSalesOrderReturn(order!, input)
    )
    const {
        quantitiesByItemId,
        returnedQuantityByItemId,
        returnedPaidInventoryByItemId,
        returnedFreeInventoryByItemId,
        preparedLines,
        returnAmount,
        willBeFullyReturned,
        originalTotal,
        returnedAmount
    } = preparedReturn

    const returnId = input.idempotencyKey || generateId()
    trace?.setEntityId(returnId)
    const timestamp = new Date().toISOString()
    const isFinanced = isOrderFinancingMethod(order.paymentMethod) || !!order.linkedLoanId
    const standardPaymentRows = !isFinanced
        ? await db.payment_transactions
            .where('[workspaceId+sourceType+sourceRecordId]')
            .equals([order.workspaceId, 'sales_order', order.id])
            .toArray()
        : []
    if (!isFinanced) {
        const activePaymentAmount = roundAmount(
            getActiveOrderPayments(standardPaymentRows).reduce((sum, payment) => sum + payment.amount, 0),
            order.currency
        )
        if (activePaymentAmount <= ORDER_AMOUNT_EPSILON
            && order.paymentStatus === 'unpaid'
            && !order.isPaid
            && getOrderPaidAmount(order) <= ORDER_AMOUNT_EPSILON) {
            return measureSalesOrderStage(
                trace,
                'crudDebugger.stages.salesOrderTransition',
                'unknown',
                async () => {
                    const result = await returnUnpaidSalesOrder(order, input)
                    trace?.setEntityId(result.return.id)
                    return result
                },
                'crudDebugger.details.salesOrderReturnBoundary'
            )
        }
        if (activePaymentAmount + ORDER_AMOUNT_EPSILON < returnAmount) {
            throw new Error('The order does not have enough posted payments to reverse this return')
        }
    } else {
        await assertSalesOrderLoanReturnPaymentsReversible(order, returnAmount)
    }

    const restoredLines = await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderTransition',
        'unknown',
        () => restoreInventoryForSalesOrderReturn(order, preparedLines, timestamp, returnId),
        'crudDebugger.details.salesOrderReturnBoundary'
    )
    const financingResult = isFinanced
        ? await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderPayment', 'unknown', () => applySalesOrderReturnToFinancing({
            order,
            returnId,
            returnAmount,
            isFullReturn: willBeFullyReturned,
            reason,
            returnedBy: input.returnedBy,
            accountId: input.accountId,
            accountNameSnapshot: input.accountNameSnapshot,
            timestamp
        }), 'crudDebugger.details.salesOrderReturnBoundary')
        : null

    const newReturnedAmount = roundAmount(returnedAmount + returnAmount, order.currency)
    const nextTotal = roundAmount(Math.max(0, Number(order.total || 0) - returnAmount), order.currency)
    const nextReturnStatus = willBeFullyReturned ? 'full' as const : 'partial' as const
    const updatedOrder: SalesOrder = {
        ...order,
        items: order.items.map((item) => {
            const returnedLine = preparedLines.find((line) => line.item.id === item.id)
            return {
                ...item,
                returnedQuantity: Math.min(
                    getOrderLineInventoryQuantity(item),
                    roundQuantity((returnedQuantityByItemId.get(item.id) || 0) + (quantitiesByItemId.get(item.id) || 0))
                ),
                returnedPaidInventoryQuantity: Math.min(
                    getOrderLinePaidInventoryQuantity(item),
                    roundQuantity((returnedPaidInventoryByItemId.get(item.id) || 0) + (returnedLine?.paidInventoryQuantity || 0))
                ),
                returnedFreeInventoryQuantity: Math.min(
                    getOrderLineFreeBonusInventoryQuantity(item),
                    roundQuantity((returnedFreeInventoryByItemId.get(item.id) || 0) + (returnedLine?.freeInventoryQuantity || 0))
                )
            }
        }),
        originalTotalAmount: order.originalTotalAmount ?? originalTotal,
        returnedAmount: newReturnedAmount,
        returnStatus: nextReturnStatus,
        returnedAt: timestamp,
        returnedBy: input.returnedBy || null,
        total: nextTotal,
        subtotal: roundAmount(Math.max(0, Number(order.subtotal || 0) * (nextTotal / Math.max(Number(order.total || 0), 1))), order.currency),
        discount: roundAmount(Math.max(0, Number(order.discount || 0) * (nextTotal / Math.max(Number(order.total || 0), 1))), order.currency),
        tax: roundAmount(Math.max(0, Number(order.tax || 0) * (nextTotal / Math.max(Number(order.total || 0), 1))), order.currency),
        initialPaymentAmount: financingResult?.initialPaymentAmount ?? order.initialPaymentAmount,
        isPaid: financingResult ? financingResult.loan.balanceAmount <= ORDER_AMOUNT_EPSILON : order.isPaid,
        paymentStatus: financingResult
            ? financingResult.loan.balanceAmount <= ORDER_AMOUNT_EPSILON ? 'paid' : (financingResult.loan.totalPaidAmount + (financingResult.initialPaymentIsLoanRepayment ? 0 : financingResult.initialPaymentAmount || 0) > 0 ? 'partial' : 'unpaid')
            : order.paymentStatus,
        paidAmount: financingResult
            ? roundAmount((financingResult.initialPaymentIsLoanRepayment ? 0 : financingResult.initialPaymentAmount || 0) + financingResult.loan.totalPaidAmount, order.currency)
            : order.paidAmount,
        balanceAmount: financingResult ? financingResult.loan.balanceAmount : order.balanceAmount,
        paidAt: financingResult?.loan.balanceAmount && financingResult.loan.balanceAmount > ORDER_AMOUNT_EPSILON ? null : order.paidAt,
        nextDueDate: financingResult?.loan.nextDueDate ?? order.nextDueDate,
        updatedAt: timestamp,
        version: order.version + 1,
        ...getSyncMetadata(order.workspaceId, timestamp)
    }
    let finalOrder = updatedOrder
    const orderReturn: OrderReturn = {
        id: returnId,
        workspaceId: order.workspaceId,
        orderId: order.id,
        reason,
        status: 'posted',
        refundAmount: returnAmount,
        returnedBy: input.returnedBy || null,
        returnedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 1,
        isDeleted: false,
        ...getSyncMetadata(order.workspaceId, timestamp)
    }
    const orderReturnItems: OrderReturnItem[] = restoredLines.map((line) => ({
        id: generateId(),
        workspaceId: order.workspaceId,
        returnId,
        orderId: order.id,
        orderItemId: line.item.id,
        quantity: line.quantity,
        selectedUnitQuantity: line.selectedUnitQuantity,
        paidSelectedUnitQuantity: line.paidSelectedUnitQuantity,
        freeSelectedUnitQuantity: line.freeSelectedUnitQuantity,
        inventoryQuantity: line.quantity,
        paidInventoryQuantity: line.paidInventoryQuantity,
        freeInventoryQuantity: line.freeInventoryQuantity,
        unitRef: line.item.unitRef ?? null,
        unit: line.item.unit ?? null,
        unitNameSnapshot: line.item.unitNameSnapshot ?? null,
        baseUnitRef: line.item.baseUnitRef ?? null,
        baseUnitCode: line.item.baseUnitCode ?? line.item.unit ?? null,
        baseUnitNameSnapshot: line.item.baseUnitNameSnapshot ?? null,
        unitFactor: getOrderLineUnitFactor(line.item),
        unitRefundAmount: line.unitRefundAmount,
        refundAmount: line.refundAmount,
        restoredStorageId: line.restoredStorageId,
        restoredBatchAllocations: line.restoredBatchAllocations,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 1,
        isDeleted: false,
        ...getSyncMetadata(order.workspaceId, timestamp)
    }))

    await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderLocalWrite', 'persistence', () => db.transaction('rw', [db.sales_orders, db.order_returns, db.order_return_items], async () => {
        await db.sales_orders.put(updatedOrder)
        await db.order_returns.put(orderReturn)
        await db.order_return_items.bulkPut(orderReturnItems)
    }), 'crudDebugger.details.dexiePersistence')

    if (!isFinanced) {
        const activePayments = getActiveOrderPayments(standardPaymentRows).reverse()
        let remainingPaymentReversal = returnAmount
        for (const payment of activePayments) {
            if (remainingPaymentReversal <= ORDER_AMOUNT_EPSILON) break
            const original = standardPaymentRows.find((row) => row.id === payment.id)
            if (!original) continue
            const applied = roundAmount(Math.min(payment.amount, remainingPaymentReversal), order.currency)
            await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderPayment', 'unknown', () => appendOrderReturnPaymentReversal({
                transaction: original,
                amount: applied,
                returnId,
                reason,
                returnedBy: input.returnedBy,
                accountId: input.accountId,
                accountNameSnapshot: input.accountNameSnapshot
            }), 'crudDebugger.details.salesOrderReturnBoundary')
            remainingPaymentReversal = roundAmount(Math.max(0, remainingPaymentReversal - applied), order.currency)
        }
        if (remainingPaymentReversal > ORDER_AMOUNT_EPSILON) {
            throw new Error('The order does not have enough posted payments to reverse this return')
        }
        finalOrder = await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderPayment', 'unknown', () => rebuildOrderPaymentState('sales', order.id, {
            skipCommissionReconcile: true,
            deferOrderSync: true
        }) as Promise<SalesOrder>, 'crudDebugger.details.salesOrderReturnBoundary')
    } else if (!localOrderWorkspace(order.workspaceId)) {
        await measureSalesOrderStage(
            trace,
            'crudDebugger.stages.salesOrderSummary',
            'response',
            () => recalculateCustomerAndPartnerSummaries(order.workspaceId, order.customerId, order.businessPartnerId),
            'crudDebugger.details.salesOrderSummaryBoundary'
        )
    }

    // Return rows establish the server-authorized audit trail before the
    // sales-order summary is updated. This is required by the RLS policy.
    await syncUpsertEntities(
        'order_returns',
        [orderReturn] as unknown as Array<Record<string, unknown> & { id: string; version: number }>,
        order.workspaceId,
        { trace }
    )
    await syncUpsertEntities(
        'order_return_items',
        orderReturnItems as unknown as Array<Record<string, unknown> & { id: string; version: number }>,
        order.workspaceId,
        { trace }
    )
    await syncUpsertEntities(
        'sales_orders',
        [finalOrder] as unknown as Array<Record<string, unknown> & { id: string; version: number }>,
        order.workspaceId,
        // Return item rows are the authoritative audit record. Keep the
        // server's immutable order-line snapshots when updating the summary.
        { omitFields: ['items'], trace }
    )

    await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.orderPaymentCommission',
        'response',
        () => reverseSalesOrderCommissionForReturnBestEffort(order.workspaceId, orderReturn.id, input.returnedBy),
    )

    return { order: finalOrder, return: orderReturn, items: orderReturnItems }
}

async function deleteSalesOrderInternal(id: string, trace?: CrudTraceHandle): Promise<void> {
    const existing = await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderLocalRead',
        'data',
        () => readOrderForOperation('sales_orders', id),
        'crudDebugger.details.dexiePersistence'
    )
    if (!existing || existing.isDeleted) {
        return
    }
    trace?.setEntityId(existing.id)
    trace?.setWorkspaceMode(getWorkspaceDataMode(existing.workspaceId))
    await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderPreparation', 'application', () => assertNoPendingFinancedOrderCancellation(existing.workspaceId, existing.id))

    await measureSalesOrderStage(trace, 'crudDebugger.stages.salesOrderPreparation', 'application', () => {
        if (existing.status === 'completed' || existing.status === 'pending') {
            throw new Error('Active sales orders cannot be deleted')
        }
        if (getOrderPaidAmount(existing) > 0) {
            throw new Error('Orders with posted payments cannot be deleted')
        }
    })

    const now = new Date().toISOString()
    await measureSalesOrderStage(
        trace,
        'crudDebugger.stages.salesOrderLocalWrite',
        'persistence',
        () => db.sales_orders.put({
            ...existing,
            isDeleted: true,
            updatedAt: now,
            version: existing.version + 1,
            ...getSyncMetadata(existing.workspaceId, now)
        }),
        'crudDebugger.details.dexiePersistence'
    )
    await syncSoftDelete('sales_orders', id, existing.workspaceId, trace)
    invalidateOrdersList(existing.workspaceId, 'sales')
    await softDeleteOrderInstallments(id, existing.workspaceId)
    if (!localOrderWorkspace(existing.workspaceId)) await measureSalesOrderStage(
        trace, 'crudDebugger.stages.salesOrderSummary', 'response',
        () => recalculateCustomerAndPartnerSummaries(existing.workspaceId, existing.customerId, existing.businessPartnerId),
        'crudDebugger.details.salesOrderSummaryBoundary'
    )
}

export function deleteSalesOrder(id: string) {
    return runSalesOrderCrud('delete', (trace) => deleteSalesOrderInternal(id, trace), undefined, id)
}

export async function createPurchaseOrder(
    workspaceId: string,
    data: CreateOrderInput<PurchaseOrder>,
    createdBy?: string | null,
    options?: OrderFormSaveOptions
): Promise<PurchaseOrder> {
    if (await needsOfflineStockOperation(workspaceId)) return runOfflineStockOperation(workspaceId, 'purchase_order', () => createPurchaseOrder(workspaceId, data, createdBy, options))
    reportOrderSaveProgress(options, 'preparing')
    const now = new Date().toISOString()
    const orderNumber = await getInitialOrderNumber('purchase_orders', workspaceId)
    const status = data.status || 'draft'
    if (status === 'received' || status === 'completed') {
        assertInventoryMutationConnectivity(workspaceId)
    }
    const counterparty = await normalizePurchaseOrderCounterparty(data)
    const paymentState = normalizeOrderPaymentState(data, now)
    const order = buildBaseEntity(workspaceId, {
        ...data,
        ...paymentState,
        ...counterparty,
        orderNumber,
        status,
        createdBy: createdBy ?? null
    }, options) as PurchaseOrder
    const confirmedAdjustments = normalizeOrderAdjustments(order.orderAdjustments, order.currency)
    if (confirmedAdjustments.length > 0) order.orderAdjustments = confirmedAdjustments
    else delete order.orderAdjustments
    order.nextDueDate = isOrderFinancingMethod(order.paymentMethod) ? order.firstDueDate || null : null

    await assertOrderStorageAccess(order)

    await assertPurchaseOrderItemsAreInventoryProducts(order)

    if (status !== 'draft' && isOrderFinancingMethod(order.paymentMethod)) {
        throw new Error('Financed orders must be activated from draft')
    }
    if (status !== 'draft' && !order.isPaid) {
        throw new Error('non_financed_order_must_be_paid')
    }

    // Payment is the source of truth for a paid purchase order. Validate the
    // account before receiving inventory or persisting the paid order.
    if (!isOrderApprovalRequested(order)) {
        reportOrderSaveProgress(options, 'payment')
        await appendInitialOrderPaymentTransaction('purchase', order, options)
    }
    const shouldReceive = status === 'received' || status === 'completed'
    const usesCloudAuthority = shouldReceive && shouldUseCloudBusinessData(workspaceId)
    let receiptResult: PurchaseReceiptResult | null = null
    let createdOrder: PurchaseOrder
    if (shouldReceive && !usesCloudAuthority) {
        await preparePurchaseOrderReceipt(order)
    }

    reportOrderSaveProgress(options, 'saving')
    if (usesCloudAuthority) {
        // The RPC requires an existing ordered document and changes its status
        // only in the same transaction that posts stock and ledger rows.
        const stagedOrder: PurchaseOrder = {
            ...order,
            status: 'ordered',
            actualDeliveryDate: null
        }
        await db.purchase_orders.put(stagedOrder)
        await syncUpsertEntities(
            'purchase_orders',
            [stagedOrder as unknown as Record<string, unknown> & { id: string; version: number }],
            workspaceId,
            {
                throwOnError: true,
                requireRemoteConfirmation: options?.requireRemoteConfirmation
            }
        )
        const syncedStagedOrder = await readOrderForOperation('purchase_orders', order.id)
        if (!syncedStagedOrder) {
            throw new Error(i18n.t('orders.receiptErrors.prepareFailed'))
        }
        createdOrder = await receivePurchaseOrderRemotely(
            syncedStagedOrder,
            status as Extract<PurchaseOrderStatus, 'received' | 'completed'>,
            true
        )
    } else {
        await db.transaction(
            'rw',
            [
                db.purchase_orders,
                db.products,
                db.inventory,
                db.inventory_transactions,
                db.stock_batches,
                db.storages
            ],
            async () => {
                await db.purchase_orders.put(order)
                if (shouldReceive) {
                    receiptResult = await receiveInventoryForPurchaseOrder(order)
                }
            }
        )

        await syncUpsertEntities(
            'purchase_orders',
            [order as unknown as Record<string, unknown> & { id: string; version: number }],
            workspaceId,
            { requireRemoteConfirmation: options?.requireRemoteConfirmation }
        )
        await syncPurchaseReceiptResult(workspaceId, receiptResult)
        createdOrder = (await readOrderForOperation('purchase_orders', order.id, workspaceId)) as PurchaseOrder
    }

    reportOrderSaveProgress(options, 'confirming')
    await recalculateSupplierAndPartnerSummaries(workspaceId, createdOrder.supplierId, createdOrder.businessPartnerId)

    if (!isOrderApprovalRequested(createdOrder)) {
        await appendInitialOrderPaymentTransaction('purchase', createdOrder, options)
    }

    invalidateOrdersList(workspaceId, 'purchase')
    reportOrderSaveProgress(options, 'complete')
    return createdOrder
}

export async function updatePurchaseOrder(id: string, data: Partial<PurchaseOrder>, options?: OrderFormSaveOptions): Promise<PurchaseOrder> {
    const offlineOrder = await readOrderForOperation('purchase_orders', id)
    if (offlineOrder && await needsOfflineStockOperation(offlineOrder.workspaceId)) return runOfflineStockOperation(offlineOrder.workspaceId, 'purchase_order', () => updatePurchaseOrder(id, data, options))
    reportOrderSaveProgress(options, 'preparing')
    const existing = await readOrderForOperation('purchase_orders', id)
    if (!existing || existing.isDeleted) {
        throw new Error('Purchase order not found')
    }
    await assertNoPendingFinancedOrderCancellation(existing.workspaceId, existing.id)

    if (existing.status !== 'draft') {
        throw new Error('Only draft purchase orders can be edited')
    }

    const now = new Date().toISOString()
    const activePayments = await listActiveOrderPayments(existing.workspaceId, 'purchase_order', existing.id)
    if (activePayments.some((payment) => payment.metadata?.isDownPayment !== true)) {
        throw new Error('Orders with posted installment payments cannot be edited')
    }
    const activePaidAmount = roundOrderAmount(
        activePayments.reduce((sum, payment) => sum + payment.amount, 0),
        data.currency || existing.currency
    )
    const counterparty = await normalizePurchaseOrderCounterparty({
        businessPartnerId: data.businessPartnerId ?? existing.businessPartnerId ?? null,
        supplierId: data.supplierId ?? existing.businessPartnerId ?? existing.supplierId,
        supplierName: data.supplierName ?? existing.supplierName
    })
    const paymentState = normalizeOrderPaymentState({
        total: data.total ?? existing.total,
        currency: data.currency ?? existing.currency,
        paidAmount: activePayments.length > 0 ? activePaidAmount : data.paidAmount ?? getOrderPaidAmount(existing),
        initialPaymentAmount: data.initialPaymentAmount ?? existing.initialPaymentAmount ?? 0,
        paymentMethod: (activePayments.at(-1)?.paymentMethod as OrderPaymentMethod | undefined)
            || data.paymentMethod
            || existing.paymentMethod,
        paidAt: activePayments.at(-1)?.paidAt || data.paidAt || existing.paidAt,
        isInstallmentBased: data.isInstallmentBased ?? existing.isInstallmentBased,
        installmentCount: data.installmentCount ?? existing.installmentCount,
        installmentFrequency: data.installmentFrequency ?? existing.installmentFrequency,
        firstDueDate: data.firstDueDate ?? existing.firstDueDate
    }, now)
    const hasOrderAdjustmentsUpdate = Object.prototype.hasOwnProperty.call(data, 'orderAdjustments')
    const orderCurrency = data.currency ?? existing.currency
    const confirmedAdjustments = normalizeOrderAdjustments(
        hasOrderAdjustmentsUpdate ? data.orderAdjustments : existing.orderAdjustments,
        orderCurrency
    )
    const updated: PurchaseOrder = {
        ...existing,
        ...data,
        ...(confirmedAdjustments.length > 0 ? { orderAdjustments: confirmedAdjustments } : {}),
        ...paymentState,
        ...counterparty,
        linkedLoanId: existing.linkedLoanId || null,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    }
    if (confirmedAdjustments.length === 0) delete updated.orderAdjustments

    updated.nextDueDate = isOrderFinancingMethod(updated.paymentMethod) ? updated.firstDueDate || null : null
    await assertOrderStorageAccess(updated)
    await assertPurchaseOrderItemsAreInventoryProducts(updated)
    reportOrderSaveProgress(options, 'payment')
    await appendInitialOrderPaymentTransaction('purchase', updated, options)
    await db.purchase_orders.put(updated)
    const orderForSync = hasOrderAdjustmentsUpdate && confirmedAdjustments.length === 0
        ? { ...updated, orderAdjustments: null }
        : updated
    reportOrderSaveProgress(options, 'saving')
    await syncUpsertEntities(
        'purchase_orders',
        [orderForSync as unknown as Record<string, unknown> & { id: string; version: number }],
        existing.workspaceId,
        { requireRemoteConfirmation: options?.requireRemoteConfirmation }
    )
    invalidateOrdersList(existing.workspaceId, 'purchase')
    reportOrderSaveProgress(options, 'confirming')

    await Promise.all(
        Array.from(new Set([
            `${existing.supplierId}::${existing.businessPartnerId || ''}`,
            `${updated.supplierId}::${updated.businessPartnerId || ''}`
        ])).map((key) => {
            const [supplierId, businessPartnerId] = key.split('::')
            return recalculateSupplierAndPartnerSummaries(
                existing.workspaceId,
                supplierId || null,
                businessPartnerId || null
            )
        })
    )
    reportOrderSaveProgress(options, 'complete')
    return updated
}

export async function updatePurchaseOrderStatus(id: string, status: PurchaseOrderStatus, expectedVersion?: number): Promise<PurchaseOrder> {
    const offlineOrder = await readOrderForOperation('purchase_orders', id)
    if (offlineOrder && expectedVersion === undefined && await needsOfflineStockOperation(offlineOrder.workspaceId)) {
        return runOfflineStockOperation(offlineOrder.workspaceId, 'purchase_order', () => updatePurchaseOrderStatus(id, status))
    }
    const existing = await readOrderForOperation('purchase_orders', id)
    if (!existing || existing.isDeleted) {
        throw new Error('Purchase order not found')
    }
    assertExpectedCompletionVersion(existing, expectedVersion)
    if (status === 'received' || status === 'completed') {
        assertInventoryMutationConnectivity(existing.workspaceId)
    }

    if (isOrderApprovalRequested(existing)) {
        throw new Error('order_request_requires_approval')
    }

    if ((existing.status === 'received' || existing.status === 'completed') && status === 'cancelled') {
        throw new Error('Received purchase orders cannot be cancelled')
    }

    if (existing.status === 'completed' && status !== 'completed') {
        throw new Error('Completed purchase orders are immutable')
    }
    if (status === 'ordered' && existing.status !== 'draft') {
        throw new Error('invalid_order_transition')
    }
    if (status === 'received' && existing.status !== 'ordered') {
        throw new Error('invalid_order_transition')
    }
    if (status === 'completed' && existing.status !== 'received') {
        throw new Error('invalid_order_transition')
    }

    // A status update persists the complete raw document. Do not let a
    // partially redacted details view change hidden order lines or inventory.
    await assertOrderStorageAccess(existing)

    if (status !== 'cancelled') {
        await assertNoPendingFinancedOrderCancellation(existing.workspaceId, existing.id)
    }

    if (status === 'cancelled' && shouldUseCloudBusinessData(existing.workspaceId)
        && (isOrderFinancingMethod(existing.paymentMethod) || existing.linkedLoanId)) {
        const { cancelFinancedOrder } = await awaitStockDependency(import('./orderCancellation'))
        const result = await cancelFinancedOrder('purchase', existing)
        invalidateOrdersList(existing.workspaceId, 'purchase')
        return result.order as PurchaseOrder
    }

    let workingOrder = existing
    let linkedLoanId = existing.linkedLoanId || null
    if (status === 'ordered') {
        linkedLoanId = await activateOrderFinancing('purchase', existing)
        if (linkedLoanId && localOrderWorkspace(existing.workspaceId)) {
            const current = await readOrderForOperation('purchase_orders', id, existing.workspaceId)
            if (!current || current.isDeleted) throw new Error('Purchase order not found')
            workingOrder = current
        }
    }
    if (status === 'cancelled') {
        await cancelOrderFinancialRecords('purchase', existing)
        const currentOrder = await readOrderForOperation('purchase_orders', id)
        if (!currentOrder || currentOrder.isDeleted) {
            throw new Error('Purchase order not found')
        }
        workingOrder = currentOrder
        linkedLoanId = null
    }

    const now = new Date().toISOString()
    const completingRemotely = status === 'completed' && shouldUseCloudBusinessData(existing.workspaceId)
    const counterparty = completingRemotely ? {} : await normalizePurchaseOrderCounterparty({
        businessPartnerId: workingOrder.businessPartnerId ?? null,
        supplierId: workingOrder.businessPartnerId ?? workingOrder.supplierId,
        supplierName: workingOrder.supplierName
    })
    const updated: PurchaseOrder = {
        ...workingOrder,
        ...counterparty,
        status,
        linkedLoanId,
        updatedAt: now,
        version: workingOrder.version + 1,
        actualDeliveryDate: status === 'received' || status === 'completed' ? (workingOrder.actualDeliveryDate || now) : workingOrder.actualDeliveryDate,
        ...(status === 'cancelled' ? {
            isPaid: false,
            paymentStatus: 'unpaid' as const,
            paidAmount: 0,
            balanceAmount: roundOrderAmount(Math.max(0, Number(workingOrder.total || 0)), workingOrder.currency),
            paidAt: null,
            initialPaymentAmount: 0,
            nextDueDate: null
        } : {}),
        ...getSyncMetadata(existing.workspaceId, now)
    }

    const shouldPostReceipt = status === 'received'
        && existing.status !== 'received'
        && existing.status !== 'completed'
    const usesCloudAuthority = (status === 'received' || status === 'completed')
        && shouldUseCloudBusinessData(existing.workspaceId)
    let receiptResult: PurchaseReceiptResult | null = null
    let persistedOrder: PurchaseOrder
    if (shouldPostReceipt && !usesCloudAuthority) {
        await preparePurchaseOrderReceipt(updated)
    }

    if (usesCloudAuthority) {
        persistedOrder = await receivePurchaseOrderRemotely(
            updated,
            status as Extract<PurchaseOrderStatus, 'received' | 'completed'>,
            shouldPostReceipt
        )
    } else {
        await db.transaction(
            'rw',
            [
                db.purchase_orders,
                db.products,
                db.inventory,
                db.inventory_transactions,
                db.stock_batches,
                db.storages
            ],
            async () => {
                if (shouldPostReceipt) {
                    receiptResult = await receiveInventoryForPurchaseOrder(updated)
                }
                await db.purchase_orders.put(updated)
            }
        )

        await syncUpsertEntities('purchase_orders', [updated as unknown as Record<string, unknown> & { id: string; version: number }], existing.workspaceId)
        await syncPurchaseReceiptResult(existing.workspaceId, receiptResult)
        persistedOrder = updated
    }
    invalidateOrdersList(existing.workspaceId, 'purchase')
    await Promise.all(
        Array.from(new Set([
            `${existing.supplierId}::${existing.businessPartnerId || ''}`,
            `${persistedOrder.supplierId}::${persistedOrder.businessPartnerId || ''}`
        ])).map((key) => {
            const [supplierId, businessPartnerId] = key.split('::')
            return recalculateSupplierAndPartnerSummaries(
                existing.workspaceId,
                supplierId || null,
                businessPartnerId || null
            )
        })
    )
    return persistedOrder
}

export async function approvePurchaseOrderRequest(id: string, reviewedBy?: string | null): Promise<PurchaseOrder> {
    const existing = await readOrderForOperation('purchase_orders', id)
    if (!existing || existing.isDeleted) {
        throw new Error('Purchase order not found')
    }
    if (!isOrderApprovalRequested(existing)) {
        throw new Error('Order request is not pending approval')
    }
    if (existing.status !== 'draft') {
        throw new Error('Only draft purchase order requests can be approved')
    }

    const updated: PurchaseOrder = {
        ...existing,
        ...buildApprovalReviewPatch(existing, reviewedBy)
    }

    await appendInitialOrderPaymentTransaction('purchase', updated)
    await db.purchase_orders.put(updated)
    await syncUpsertEntities('purchase_orders', [updated as unknown as Record<string, unknown> & { id: string; version: number }], existing.workspaceId)
    await appendInitialOrderPaymentTransaction('purchase', updated)
    invalidateOrdersList(existing.workspaceId, 'purchase')
    return updated
}

export async function setPurchaseOrderPaymentStatus(
    id: string,
    input: {
        isPaid: boolean
        paymentMethod?: PurchaseOrder['paymentMethod']
        paidAt?: string | null
    }
): Promise<PurchaseOrder> {
    const existing = await readOrderForOperation('purchase_orders', id)
    if (!existing || existing.isDeleted) {
        throw new Error('Purchase order not found')
    }
    if (isOrderFinancingMethod(existing.paymentMethod) || existing.linkedLoanId) {
        throw new Error('financed_order_payments_managed_in_loan_module')
    }
    if (!input.isPaid && existing.status !== 'draft') {
        throw new Error('non_financed_order_must_be_paid')
    }

    const now = new Date().toISOString()
    const counterparty = await normalizePurchaseOrderCounterparty({
        businessPartnerId: existing.businessPartnerId ?? null,
        supplierId: existing.businessPartnerId ?? existing.supplierId,
        supplierName: existing.supplierName
    })
    const updated: PurchaseOrder = {
        ...existing,
        ...counterparty,
        isPaid: input.isPaid,
        paymentStatus: input.isPaid ? 'paid' : 'unpaid',
        paidAmount: input.isPaid ? existing.total : 0,
        balanceAmount: input.isPaid ? 0 : existing.total,
        paymentMethod: input.paymentMethod || existing.paymentMethod || 'cash',
        initialPaymentAmount: 0,
        paidAt: input.isPaid ? (input.paidAt || now) : null,
        nextDueDate: input.isPaid ? null : existing.firstDueDate || null,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    }

    if (existing.isLocked) {
        throw new Error('locked_order_immutable')
    }

    await db.purchase_orders.put(updated)
    await syncUpsertEntities('purchase_orders', [updated as unknown as Record<string, unknown> & { id: string; version: number }], existing.workspaceId)
    invalidateOrdersList(existing.workspaceId, 'purchase')
    await Promise.all(
        Array.from(new Set([
            `${existing.supplierId}::${existing.businessPartnerId || ''}`,
            `${updated.supplierId}::${updated.businessPartnerId || ''}`
        ])).map((key) => {
            const [supplierId, businessPartnerId] = key.split('::')
            return recalculateSupplierAndPartnerSummaries(
                existing.workspaceId,
                supplierId || null,
                businessPartnerId || null
            )
        })
    )
    return updated
}

export async function lockPurchaseOrder(id: string): Promise<PurchaseOrder> {
    const existing = await readOrderForOperation('purchase_orders', id)
    if (!existing || existing.isDeleted) {
        throw new Error('Purchase order not found')
    }

    if (!existing.isPaid) {
        throw new Error('only_paid_orders_can_be_locked')
    }

    const now = new Date().toISOString()
    const updated: PurchaseOrder = {
        ...existing,
        isLocked: true,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    }

    await db.purchase_orders.put(updated)
    await syncUpsertEntities('purchase_orders', [updated as unknown as Record<string, unknown> & { id: string; version: number }], existing.workspaceId)
    invalidateOrdersList(existing.workspaceId, 'purchase')
    return updated
}

export async function deletePurchaseOrder(id: string): Promise<void> {
    const offlineOrder = await readOrderForOperation('purchase_orders', id)
    if (offlineOrder && await needsOfflineStockOperation(offlineOrder.workspaceId)) return runOfflineStockOperation(offlineOrder.workspaceId, 'purchase_order', () => deletePurchaseOrder(id))
    const existing = await readOrderForOperation('purchase_orders', id)
    if (!existing || existing.isDeleted) {
        return
    }
    await assertNoPendingFinancedOrderCancellation(existing.workspaceId, existing.id)

    if (existing.status === 'received' || existing.status === 'completed' || existing.status === 'ordered') {
        throw new Error('Active purchase orders cannot be deleted')
    }
    if (getOrderPaidAmount(existing) > 0) {
        throw new Error('Orders with posted payments cannot be deleted')
    }

    const now = new Date().toISOString()
    await db.purchase_orders.put({
        ...existing,
        isDeleted: true,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    })
    await syncSoftDelete('purchase_orders', id, existing.workspaceId)
    await softDeleteOrderInstallments(id, existing.workspaceId)
    await recalculateSupplierAndPartnerSummaries(existing.workspaceId, existing.supplierId, existing.businessPartnerId)
    invalidateOrdersList(existing.workspaceId, 'purchase')
}
