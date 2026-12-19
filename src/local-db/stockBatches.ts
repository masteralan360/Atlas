import { readOrderForOperation } from './orderSqlite'
import { sqliteProductReservations } from './productReservationsSqlite'
import { sqliteBatchPage } from './productStockSqlite'
import { localProductWorkspace, productRow, productRows, useProductRead } from '@/local-db/productSqlite'
import { needsOfflineStockOperation, runOfflineStockOperation, type OfflineStockOperation } from './offlineStockOperations'
import { currentStockOperation, usesLocalStockExecution, type StockOperationEffect } from './offlineStockContext'
import Dexie from 'dexie'
import { useEffect, useMemo } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { toLiveCollection } from './liveCollection'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { getActiveBusinessUserId, getActiveBusinessUserRole, isOnline } from '@/lib/network'
import { getOrderLineInventoryQuantity } from '@/lib/orderLineItems'
import { useOptionalWorkspacePermissions } from '@/permissions/workspacePermissionsState'
import { getSupabaseClientForTable } from '@/lib/supabaseSchema'
import { normalizeSupabaseActionError, runSupabaseAction } from '@/lib/supabaseRequest'
import {
    QUANTITY_EPSILON,
    isNonNegativeQuantity,
    isPositiveQuantity,
    quantitiesEqual,
    roundQuantity
} from '@/lib/quantity'
import { generateId, toCamelCase, toSnakeCase } from '@/lib/utils'
import i18n from '@/i18n/config'
import { queryKeys } from '@/query/queryKeys'
import { recordWorkspaceDataFetch } from '@/workspace/workspaceDataFreshness'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'

import {
    db,
    STOCK_BATCHES_CHANGED_EVENT,
    withoutStockBatchChangeEvents,
} from './database'
import { canReconcileCloudWorkspaceData } from './cloudReconciliation'
import { getInventoryQuantityForProductStorage, useInventoryProducts, type InventoryProduct } from './inventory'
import { fetchStockAvailability, stockPositionKey, type StockPosition } from './stockReservationData'
import { cacheOfflineStockAvailability } from './offlineStockAvailability'
import { addToOfflineMutations } from './offlineMutations'
import {
    assertCurrentUserCanAccessStorage,
    assertRecentCurrentUserCanAccessStorage,
    canAccessStorage,
    useStorageAccess
} from './storagePermissions'
import type {
    CurrencyCode,
    InventoryTransferBatchAllocation,
    StockBatch,
    StockBatchAllocation
} from './models'

const TABLE_NAME = 'stock_batches'
const STOCK_BATCH_FETCH_PAGE_SIZE = 1000
const STOCK_BATCH_POSITION_FETCH_CONCURRENCY = 4
const stockBatchFetchesInFlight = new Map<string, Promise<boolean>>()

async function mapConcurrent<T, TResult>(
    items: readonly T[],
    concurrency: number,
    mapper: (item: T) => Promise<TResult>,
): Promise<TResult[]> {
    const results = new Array<TResult>(items.length)
    const workerCount = Math.min(items.length, Math.max(1, Math.floor(concurrency) || 1))
    let nextIndex = 0

    await Promise.all(Array.from({ length: workerCount }, async () => {
        while (nextIndex < items.length) {
            const index = nextIndex++
            results[index] = await mapper(items[index])
        }
    }))

    return results
}

export interface StockBatchFetchOptions {
    storageId?: string
}

export interface UseStockBatchesOptions extends StockBatchFetchOptions {
    syncRemote?: boolean
    enabled?: boolean
}

export interface StockBatchInput {
    productId: string
    storageId: string
    batchNumber: string
    quantity: number
    price?: number
    costPrice?: number
    currency?: CurrencyCode
    expiryDate?: string | null
    manufacturingDate?: string | null
    notes?: string | null
    sourcePurchaseOrderId?: string | null
    sourcePurchaseOrderItemId?: string | null
}

export interface StockBatchCoverage {
    inventoryQuantity: number
    batchQuantity: number
    isBalanced: boolean
}

export interface StockBatchSalePlan {
    productId: string
    storageId: string
    requestedQuantity: number
    inventoryQuantity: number
    batchQuantity: number
    sellableQuantity: number
    allocations: StockBatchAllocation[]
    batchVersions: Array<{ id: string; version: number }>
}

export interface StockBatchSaleRequest {
    requestId?: string
    productId: string
    storageId: string
    quantity: number
    productName?: string
    unitLabel?: string
    /**
     * `undefined` keeps the legacy automatic FEFO allocation. An empty array
     * explicitly uses regular (non-batch) stock; otherwise only these batches
     * are used for the line.
     */
    selectedBatchAllocations?: StockBatchTransferSelection[]
}

export class SelectedStockBatchInsufficientError extends Error {
    readonly requestId?: string
    readonly productId: string
    readonly storageId: string
    readonly batchId: string
    readonly batchNumber: string
    readonly requestedQuantity: number
    readonly availableQuantity: number

    constructor(details: {
        requestId?: string
        productId: string
        storageId: string
        batchId: string
        batchNumber: string
        requestedQuantity: number
        availableQuantity: number
    }) {
        super('The selected stock batch does not have enough inventory.')
        this.name = 'SelectedStockBatchInsufficientError'
        this.requestId = details.requestId
        this.productId = details.productId
        this.storageId = details.storageId
        this.batchId = details.batchId
        this.batchNumber = details.batchNumber
        this.requestedQuantity = details.requestedQuantity
        this.availableQuantity = details.availableQuantity
    }
}

export class SelectedRegularStockInsufficientError extends Error {
    readonly code = 'insufficient_regular_stock'
    readonly requestId?: string
    readonly productId: string
    readonly storageId: string
    readonly productName?: string
    readonly unitLabel?: string
    readonly requiredQuantity: number
    readonly availableQuantity: number

    constructor(details: {
        requestId?: string
        productId: string
        storageId: string
        productName?: string
        unitLabel?: string
        requiredQuantity: number
        availableQuantity: number
    }) {
        super('Insufficient regular stock in source storage')
        this.name = 'SelectedRegularStockInsufficientError'
        this.requestId = details.requestId
        this.productId = details.productId
        this.storageId = details.storageId
        this.productName = details.productName
        this.unitLabel = details.unitLabel
        this.requiredQuantity = details.requiredQuantity
        this.availableQuantity = details.availableQuantity
    }
}

export interface StockBatchSourceCommitment {
    quantity: number
    sourceType?: 'regular' | 'batch'
    batchId?: string | null
}

export interface StockBatchSourceAvailability {
    inventoryQuantity: number
    regularQuantity: number
    batches: Array<StockBatch & { availableQuantity: number }>
}

export interface StockBatchSourcePositionAvailability {
    productId: string
    storageId: string
    inventoryQuantity: number
    inventoryAvailableQuantity: number
    regularQuantity: number
    regularReservedQuantity: number
    regularAvailableQuantity: number
    batches: Array<{ id: string; quantity: number; reservedQuantity: number; availableQuantity: number }>
}

export interface StockBatchTransferSelection {
    batchId: string
    quantity: number
}

export interface StockBatchTransferPlan {
    requestedQuantity: number
    batchAllocations: StockBatchAllocation[]
    unbatchedQuantity: number
}

export type BatchAwareInventoryProduct = InventoryProduct & {
    basePrice?: number
    baseCostPrice?: number | null
    baseCurrency?: CurrencyCode
    stockBatches: StockBatch[]
    hasBatches: boolean
    batchCount: number
    nextBatchNumber: string | null
    nextBatchExpiryDate: string | null
    nextBatchQuantity: number | null
    nextBatchPrice?: number | null
    nextBatchCostPrice?: number | null
    nextBatchCurrency?: CurrencyCode | null
}

const SUPPORTED_CURRENCIES = new Set<CurrencyCode>(['usd', 'eur', 'iqd', 'try'])

function shouldUseCloudBusinessData(workspaceId?: string | null) {
    return !!workspaceId && !usesLocalStockExecution(workspaceId)
}

function getSyncMetadata(
    workspaceId: string,
    timestamp: string,
    syncSource: 'local' | 'remote' = 'local'
) {
    if (syncSource === 'local' && currentStockOperation(workspaceId)) return { syncStatus: 'pending' as const, lastSyncedAt: null }
    if (syncSource === 'remote' || !shouldUseCloudBusinessData(workspaceId)) {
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

function sanitizeBatchPayload(batch: Record<string, unknown>) {
    return toSnakeCase({
        ...batch,
        syncStatus: undefined,
        lastSyncedAt: undefined
    })
}

function normalizeOptionalString(value?: string | null) {
    const normalized = value?.trim()
    return normalized ? normalized : null
}

function normalizeDateString(value?: string | null) {
    const normalized = normalizeOptionalString(value)
    if (!normalized) {
        return null
    }

    const parsed = new Date(`${normalized}T00:00:00`)
    if (Number.isNaN(parsed.getTime())) {
        throw new Error('Invalid batch date')
    }

    return normalized
}

function normalizeCurrencyCode(
    value: unknown,
    fallback: CurrencyCode = 'usd'
): CurrencyCode {
    if (typeof value !== 'string') {
        return fallback
    }

    const normalized = value.trim().toLowerCase()
    return SUPPORTED_CURRENCIES.has(normalized as CurrencyCode)
        ? (normalized as CurrencyCode)
        : fallback
}

function normalizeMoneyValue(value: unknown, fieldLabel: string) {
    const amount = Number(value)
    if (!Number.isFinite(amount) || amount < 0) {
        throw new Error(`${fieldLabel} must be zero or greater`)
    }

    return amount
}

export function calculateStockBatchUnitCost(
    allocations: StockBatchAllocation[],
    fallbackCost: number,
    targetCurrency: CurrencyCode,
    convertCurrency: (
        amount: number,
        from: CurrencyCode,
        to: CurrencyCode
    ) => number = (amount) => amount,
    requestedQuantity?: number
) {
    const normalizedFallback = normalizeMoneyValue(fallbackCost, 'Fallback cost')
    const validAllocations = allocations.filter((allocation) =>
        isPositiveQuantity(allocation.quantity)
    )
    const allocatedQuantity = validAllocations.reduce((sum, allocation) => sum + allocation.quantity, 0)
    const totalQuantity = requestedQuantity == null
        ? allocatedQuantity
        : Math.max(Number(requestedQuantity), allocatedQuantity)
    if (!Number.isFinite(totalQuantity) || totalQuantity <= 0) {
        return normalizedFallback
    }
    const totalCost = validAllocations.reduce((sum, allocation) => {
        const hasBatchCost = allocation.costPrice != null
        const unitCost = hasBatchCost
            ? normalizeMoneyValue(allocation.costPrice, 'Batch allocation cost')
            : normalizedFallback
        const sourceCurrency = hasBatchCost
            ? normalizeCurrencyCode(allocation.currency, targetCurrency)
            : targetCurrency

        return sum + (convertCurrency(unitCost, sourceCurrency, targetCurrency) * allocation.quantity)
    }, normalizedFallback * (totalQuantity - allocatedQuantity))

    return totalCost / totalQuantity
}

export function shouldCreatePurchaseCostBatch(
    purchaseUnitCost: number,
    productUnitCost: number,
    currency: CurrencyCode
) {
    const precision = currency === 'iqd' ? 1 : 100
    const normalize = (value: number) =>
        Math.round(normalizeMoneyValue(value, 'Purchase cost') * precision) / precision
    return normalize(purchaseUnitCost) !== normalize(productUnitCost)
}

function compareOptionalDate(left?: string | null, right?: string | null) {
    if (!left && !right) {
        return 0
    }

    if (!left) {
        return 1
    }

    if (!right) {
        return -1
    }

    return left.localeCompare(right)
}

function sortBatchesForConsumption<T extends StockBatch>(batches: T[]): T[] {
    return [...batches].sort((left, right) => {
        const expiryComparison = compareOptionalDate(left.expiryDate, right.expiryDate)
        if (expiryComparison !== 0) {
            return expiryComparison
        }

        const manufacturingComparison = compareOptionalDate(left.manufacturingDate, right.manufacturingDate)
        if (manufacturingComparison !== 0) {
            return manufacturingComparison
        }

        const createdAtComparison = new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()
        if (createdAtComparison !== 0) {
            return createdAtComparison
        }

        return left.batchNumber.localeCompare(right.batchNumber)
    })
}

function toBatchAllocation(batch: StockBatch, quantity: number): StockBatchAllocation {
    return {
        batchId: batch.id,
        batchNumber: batch.batchNumber,
        quantity,
        price: batch.price,
        costPrice: batch.costPrice,
        currency: batch.currency,
        expiryDate: batch.expiryDate ?? null,
        manufacturingDate: batch.manufacturingDate ?? null
    }
}

export function planStockBatchTransfer(input: {
    inventoryQuantity: number
    batches: StockBatch[]
    requestedQuantity: number
    selectedBatchAllocations?: StockBatchTransferSelection[]
}): StockBatchTransferPlan {
    const inventoryQuantity = Number(input.inventoryQuantity)
    const requestedQuantity = Number(input.requestedQuantity)

    if (!isNonNegativeQuantity(inventoryQuantity)) {
        throw new Error('Inventory quantity must be greater than or equal to zero')
    }

    if (!isPositiveQuantity(requestedQuantity)) {
        throw new Error('Transfer quantity must be greater than zero')
    }

    if (requestedQuantity - inventoryQuantity > QUANTITY_EPSILON) {
        throw new Error('Insufficient inventory in source storage')
    }

    const activeBatches = sortBatchesForConsumption(
        input.batches.filter((batch) => !batch.isDeleted && batch.quantity > QUANTITY_EPSILON)
    )
    const batchQuantity = activeBatches.reduce((sum, batch) => sum + batch.quantity, 0)
    const unbatchedAvailable = Math.max(inventoryQuantity - batchQuantity, 0)

    if (input.selectedBatchAllocations === undefined) {
        const batchAllocations: StockBatchAllocation[] = []
        let remaining = requestedQuantity

        for (const batch of activeBatches) {
            if (remaining <= QUANTITY_EPSILON) {
                break
            }

            const quantity = Math.min(batch.quantity, remaining)
            if (quantity > QUANTITY_EPSILON) {
                batchAllocations.push(toBatchAllocation(batch, quantity))
                remaining = roundQuantity(remaining - quantity)
            }
        }

        if (remaining - unbatchedAvailable > QUANTITY_EPSILON) {
            throw new Error('Insufficient regular stock in source storage')
        }

        return {
            requestedQuantity,
            batchAllocations,
            unbatchedQuantity: roundQuantity(remaining)
        }
    }

    const requestedByBatchId = new Map<string, number>()
    for (const selection of input.selectedBatchAllocations) {
        const batchId = selection.batchId?.trim()
        const quantity = Number(selection.quantity)

        if (!batchId) {
            throw new Error('Batch selection is missing a batch ID')
        }

        if (!isPositiveQuantity(quantity)) {
            throw new Error('Batch transfer quantity must be greater than zero')
        }

        requestedByBatchId.set(batchId, roundQuantity((requestedByBatchId.get(batchId) || 0) + quantity))
    }

    const batchesById = new Map(activeBatches.map((batch) => [batch.id, batch] as const))
    const batchAllocations = Array.from(requestedByBatchId.entries()).map(([batchId, quantity]) => {
        const batch = batchesById.get(batchId)
        if (!batch) {
            throw new Error('One or more selected batches are no longer available')
        }

        if (quantity - batch.quantity > QUANTITY_EPSILON) {
            throw new Error(`Batch ${batch.batchNumber} does not have enough stock`)
        }

        return toBatchAllocation(batch, quantity)
    })
    const selectedBatchQuantity = batchAllocations.reduce(
        (sum, allocation) => sum + allocation.quantity,
        0
    )

    if (selectedBatchQuantity - requestedQuantity > QUANTITY_EPSILON) {
        throw new Error('Selected batch quantity exceeds the transfer quantity')
    }

    const unbatchedQuantity = roundQuantity(requestedQuantity - selectedBatchQuantity)
    if (unbatchedQuantity - unbatchedAvailable > QUANTITY_EPSILON) {
        throw new Error('Insufficient regular stock in source storage')
    }

    return {
        requestedQuantity,
        batchAllocations,
        unbatchedQuantity
    }
}

function normalizeAllocationList(allocations: StockBatchAllocation[]) {
    const merged = new Map<string, StockBatchAllocation>()

    for (const allocation of allocations) {
        const batchId = allocation.batchId?.trim()
        const batchNumber = allocation.batchNumber?.trim()
        const quantity = Number(allocation.quantity)

        if (!batchId) {
            throw new Error('Batch allocation is missing batch ID')
        }

        if (!batchNumber) {
            throw new Error('Batch allocation is missing batch number')
        }

        if (!isPositiveQuantity(quantity)) {
            throw new Error('Batch allocation quantity must be greater than zero')
        }

        const existing = merged.get(batchId)
        merged.set(batchId, {
            batchId,
            batchNumber,
            quantity: roundQuantity((existing?.quantity || 0) + quantity),
            price: allocation.price == null
                ? (existing?.price ?? null)
                : normalizeMoneyValue(allocation.price, 'Batch allocation price'),
            costPrice: allocation.costPrice == null
                ? (existing?.costPrice ?? null)
                : normalizeMoneyValue(allocation.costPrice, 'Batch allocation cost'),
            currency: allocation.currency == null
                ? (existing?.currency ?? null)
                : normalizeCurrencyCode(allocation.currency, existing?.currency ?? 'usd'),
            expiryDate: allocation.expiryDate ?? existing?.expiryDate ?? null,
            manufacturingDate: allocation.manufacturingDate ?? existing?.manufacturingDate ?? null
        })
    }

    return Array.from(merged.values())
}

function getSellableQuantity(inventoryQuantity: number, batches: StockBatch[]) {
    void batches
    return inventoryQuantity
}

/**
 * Computes source availability after reserving the current cart in order.
 * Unspecified sources retain the normal FEFO allocation behavior used by
 * barcode and other legacy add-to-cart paths.
 */
export function calculateStockBatchSourceAvailability(
    inventoryQuantity: number,
    batches: StockBatch[],
    commitments: StockBatchSourceCommitment[] = []
): StockBatchSourceAvailability {
    const sortedBatches = sortBatchesForConsumption(
        batches.filter((batch) => !batch.isDeleted && batch.quantity > QUANTITY_EPSILON)
    )
    const remainingByBatchId = new Map(sortedBatches.map((batch) => [batch.id, batch.quantity]))
    let remainingInventory = Math.max(0, Number(inventoryQuantity) || 0)

    for (const commitment of commitments) {
        let remaining = Math.max(0, Number(commitment.quantity) || 0)
        if (commitment.sourceType === 'batch') {
            const available = remainingByBatchId.get(commitment.batchId ?? '') ?? 0
            remainingByBatchId.set(commitment.batchId ?? '', Math.max(0, available - remaining))
        } else if (commitment.sourceType !== 'regular') {
            for (const batch of sortedBatches) {
                if (remaining <= QUANTITY_EPSILON) break
                const available = remainingByBatchId.get(batch.id) ?? 0
                const allocated = Math.min(remaining, available)
                remainingByBatchId.set(batch.id, Math.max(0, available - allocated))
                remaining = Math.max(0, remaining - allocated)
            }
        }
        remainingInventory = Math.max(0, remainingInventory - Math.max(0, Number(commitment.quantity) || 0))
    }

    let inventoryAvailableForBatches = remainingInventory
    const availableBatches = sortedBatches.map((batch) => {
        const availableQuantity = Math.min(
            remainingByBatchId.get(batch.id) ?? 0,
            inventoryAvailableForBatches
        )
        inventoryAvailableForBatches = Math.max(0, inventoryAvailableForBatches - availableQuantity)
        return { ...batch, availableQuantity }
    })
    const remainingBatchQuantity = availableBatches.reduce((sum, batch) => sum + batch.availableQuantity, 0)

    return {
        inventoryQuantity: remainingInventory,
        regularQuantity: Math.max(0, remainingInventory - remainingBatchQuantity),
        batches: availableBatches
    }
}

function stockSourceCacheKey(workspaceId: string, position: { productId: string; storageId: string }, excludeOrderId?: string) {
    return `stock-batch-source:v1:${workspaceId}:${getActiveBusinessUserId() ?? ''}:${position.productId}:${position.storageId}:${excludeOrderId ?? ''}`
}

type SourceReservationCommitment = StockBatchSourceCommitment & { batchId?: string | null }

function getOrderSourceCommitments(order: Record<string, unknown> | null, position: { productId: string; storageId: string }): SourceReservationCommitment[] {
    if (!order || order.status !== 'pending' || order.isDeleted || !Array.isArray(order.items)) return []
    const commitments: SourceReservationCommitment[] = []
    for (const value of order.items) {
        if (!value || typeof value !== 'object') continue
        const item = value as Record<string, unknown>
        if (item.productId !== position.productId) continue
        const itemStorageId = (item.storageId as string | null | undefined) || (order.sourceStorageId as string | null | undefined)
        if (itemStorageId && itemStorageId !== position.storageId) continue
        const quantity = getOrderLineInventoryQuantity(item as never)
        if (!isPositiveQuantity(quantity)) continue
        if (Array.isArray(item.batchAllocations)) {
            let batchTotal = 0
            for (const allocationValue of item.batchAllocations) {
                if (!allocationValue || typeof allocationValue !== 'object') continue
                const allocation = allocationValue as Record<string, unknown>
                const batchId = typeof allocation.batchId === 'string' ? allocation.batchId : ''
                const allocationQuantity = Number(allocation.quantity)
                if (!batchId || !isPositiveQuantity(allocationQuantity)) continue
                batchTotal = roundQuantity(batchTotal + allocationQuantity)
                commitments.push({ sourceType: 'batch', batchId, quantity: allocationQuantity })
            }
            const regularQuantity = roundQuantity(Math.max(0, quantity - batchTotal))
            if (regularQuantity > QUANTITY_EPSILON) commitments.push({ sourceType: 'regular', quantity: regularQuantity })
            continue
        }
        if (item.stockSourceType === 'regular') {
            commitments.push({ sourceType: 'regular', quantity })
        } else if (item.stockSourceType === 'batch' && typeof item.stockSourceBatchId === 'string') {
            commitments.push({ sourceType: 'batch', batchId: item.stockSourceBatchId, quantity })
        } else {
            // Legacy lines use the same FEFO source order as fulfillment.
            commitments.push({ quantity })
        }
    }
    return commitments
}

function applySourceCommitmentDelta(
    row: StockBatchSourcePositionAvailability,
    order: Record<string, unknown> | null,
    direction: 1 | -1,
    excludeOrderId?: string
) {
    if (!order || order.id === excludeOrderId) return
    for (const commitment of getOrderSourceCommitments(order, row)) {
        const quantity = Number(commitment.quantity) * direction
        row.inventoryAvailableQuantity = Math.max(0, Math.min(
            row.inventoryQuantity,
            roundQuantity(row.inventoryAvailableQuantity - quantity)
        ))
        if (commitment.sourceType === 'batch' && commitment.batchId) {
            const batch = row.batches.find((candidate) => candidate.id === commitment.batchId)
            if (!batch) continue
            batch.reservedQuantity = Math.max(0, roundQuantity(batch.reservedQuantity + quantity))
            batch.availableQuantity = Math.max(0, roundQuantity(batch.quantity - batch.reservedQuantity))
        } else if (commitment.sourceType === 'regular') {
            row.regularReservedQuantity = Math.max(0, roundQuantity(row.regularReservedQuantity + quantity))
            row.regularAvailableQuantity = Math.max(0, roundQuantity(row.regularQuantity - row.regularReservedQuantity))
        } else if (direction > 0) {
            // The server source projection is authoritative for existing legacy
            // lines. Offline-created legacy changes are conservatively held from
            // regular stock until they can be reconciled online.
            row.regularReservedQuantity = roundQuantity(row.regularReservedQuantity + quantity)
            row.regularAvailableQuantity = Math.max(0, roundQuantity(row.regularQuantity - row.regularReservedQuantity))
        }
    }
}

function applyInventoryEffectToSourceAvailability(row: StockBatchSourcePositionAvailability, effect: StockOperationEffect) {
    const record = effect.after ?? effect.before
    if (record?.productId !== row.productId || record?.storageId !== row.storageId) return
    const previous = effect.before && !effect.before.isDeleted ? Number(effect.before.quantity) || 0 : 0
    const next = effect.after && !effect.after.isDeleted ? Number(effect.after.quantity) || 0 : 0
    const delta = roundQuantity(next - previous)
    row.inventoryQuantity = Math.max(0, roundQuantity(row.inventoryQuantity + delta))
    row.inventoryAvailableQuantity = Math.max(0, Math.min(
        row.inventoryQuantity,
        roundQuantity(row.inventoryAvailableQuantity + delta)
    ))
    row.regularQuantity = Math.max(0, roundQuantity(row.inventoryQuantity - row.batches.reduce((sum, batch) => sum + batch.quantity, 0)))
    row.regularAvailableQuantity = Math.max(0, roundQuantity(row.regularQuantity - row.regularReservedQuantity))
}

function applyBatchEffectToSourceAvailability(row: StockBatchSourcePositionAvailability, effect: StockOperationEffect) {
    const record = effect.after ?? effect.before
    if (record?.productId !== row.productId || record?.storageId !== row.storageId) return
    const nextQuantity = effect.after && !effect.after.isDeleted ? Math.max(0, Number(effect.after.quantity) || 0) : 0
    const existing = row.batches.find((batch) => batch.id === effect.id)
    if (existing) {
        existing.quantity = nextQuantity
        existing.availableQuantity = Math.max(0, roundQuantity(existing.quantity - existing.reservedQuantity))
        if (existing.quantity <= QUANTITY_EPSILON && existing.reservedQuantity <= QUANTITY_EPSILON) {
            row.batches = row.batches.filter((batch) => batch.id !== effect.id)
        }
    } else if (nextQuantity > QUANTITY_EPSILON) {
        row.batches.push({ id: effect.id, quantity: nextQuantity, reservedQuantity: 0, availableQuantity: nextQuantity })
    }
    const batchQuantity = row.batches.reduce((sum, batch) => sum + batch.quantity, 0)
    row.regularQuantity = Math.max(0, roundQuantity(row.inventoryQuantity - batchQuantity))
    row.regularAvailableQuantity = Math.max(0, roundQuantity(row.regularQuantity - row.regularReservedQuantity))
}

async function readLocalStockBatchSourceAvailability(
    workspaceId: string,
    positions: readonly { productId: string; storageId: string }[],
    excludeOrderId?: string
): Promise<StockBatchSourcePositionAvailability[]> {
    if (positions.length === 0) return []
    const byKey = new Map<string, { inventoryQuantity: number; batches: StockBatch[]; commitments: StockBatchSourceCommitment[] }>()
    for (const position of positions) {
        const [inventoryQuantity, batches] = await Promise.all([
            getInventoryQuantityForProductStorage(position.productId, position.storageId, workspaceId),
            productRows(db.stock_batches, workspaceId, { productId: position.productId, storageId: position.storageId, isDeleted: false },
                () => db.stock_batches.where('[productId+storageId]').equals([position.productId, position.storageId])
                .filter((batch) => batch.workspaceId === workspaceId && !batch.isDeleted).toArray())
        ])
        byKey.set(stockPositionKey(position), { inventoryQuantity, batches, commitments: [] })
    }
    const orders: Array<Record<string, unknown>> = []
    if (localProductWorkspace(workspaceId)) {
        const pending = await sqliteProductReservations(workspaceId, positions.map(p => p.productId), excludeOrderId)
        for (const order of pending) orders.push(order as unknown as Record<string, unknown>)
    } else await db.sales_orders.where('[workspaceId+status]').equals([workspaceId, 'pending']).each((order) => {
        if (order.isDeleted || order.id === excludeOrderId) return
        const needsPosition = order.items.some((item) => positions.some((position) =>
            item.productId === position.productId
            && (!(item.storageId || order.sourceStorageId) || (item.storageId || order.sourceStorageId) === position.storageId)
        ))
        if (needsPosition) orders.push(order as unknown as Record<string, unknown>)
    })
    orders.sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? ''))
        || String(left.id ?? '').localeCompare(String(right.id ?? '')))
    for (const order of orders) {
        for (const position of positions) {
            const state = byKey.get(stockPositionKey(position))
            if (!state) continue
            state.commitments.push(...getOrderSourceCommitments(order, position))
        }
    }
    return positions.flatMap((position) => {
        const state = byKey.get(stockPositionKey(position))
        if (!state) return []
        const calculated = calculateStockBatchSourceAvailability(state.inventoryQuantity, state.batches, state.commitments)
        const regularQuantity = roundQuantity(Math.max(0, state.inventoryQuantity - state.batches.reduce((sum, batch) => sum + batch.quantity, 0)))
        return [{
            ...position,
            inventoryQuantity: state.inventoryQuantity,
            inventoryAvailableQuantity: calculated.inventoryQuantity,
            regularQuantity,
            regularReservedQuantity: roundQuantity(Math.max(0, regularQuantity - calculated.regularQuantity)),
            regularAvailableQuantity: calculated.regularQuantity,
            batches: calculated.batches.map((batch) => ({
                id: batch.id,
                quantity: batch.quantity,
                reservedQuantity: roundQuantity(Math.max(0, batch.quantity - batch.availableQuantity)),
                availableQuantity: batch.availableQuantity
            }))
        }]
    })
}

async function readOfflineStockBatchSourceAvailability(
    workspaceId: string,
    positions: readonly { productId: string; storageId: string }[],
    excludeOrderId?: string
): Promise<StockBatchSourcePositionAvailability[]> {
    const operations = await db.offline_mutations.where('workspaceId').equals(workspaceId)
        .filter((row) => row.entityType === 'stock_operations' && row.status !== 'synced' && row.status !== 'discarded').toArray()
    const effects: StockOperationEffect[] = operations.flatMap((row) => (row.payload as unknown as OfflineStockOperation).effects)
    effects.push(...(currentStockOperation(workspaceId)?.effects.values() ?? []))
    const rows: StockBatchSourcePositionAvailability[] = []
    for (const position of positions) {
        let stored = await db.app_settings.get(stockSourceCacheKey(workspaceId, position, excludeOrderId))
        if (!stored && excludeOrderId) stored = await db.app_settings.get(stockSourceCacheKey(workspaceId, position))
        if (!stored) throw new Error(i18n.t('inventory.offline.prepareRequired'))
        let row: StockBatchSourcePositionAvailability
        try { row = JSON.parse(stored.value) as StockBatchSourcePositionAvailability }
        catch { throw new Error(i18n.t('inventory.offline.prepareRequired')) }
        if (!Array.isArray(row.batches) || ![row.inventoryQuantity,row.inventoryAvailableQuantity,row.regularQuantity,row.regularReservedQuantity,row.regularAvailableQuantity].every(Number.isFinite)) {
            throw new Error(i18n.t('inventory.offline.prepareRequired'))
        }
        row = { ...row, batches: row.batches.map((batch) => ({ ...batch })) }
        if (excludeOrderId && stored.key !== stockSourceCacheKey(workspaceId, position, excludeOrderId)) {
            const ownOrder = await readOrderForOperation('sales_orders', excludeOrderId)
            applySourceCommitmentDelta(row, ownOrder as unknown as Record<string, unknown> | null, -1)
        }
        for (const effect of effects) {
            if (effect.table === 'inventory') {
                applyInventoryEffectToSourceAvailability(row, effect)
                continue
            }
            if (effect.table === 'stock_batches') {
                applyBatchEffectToSourceAvailability(row, effect)
                continue
            }
            if (effect.table !== 'sales_orders' || effect.id === excludeOrderId) continue
            if (effect.before?.workspaceId !== workspaceId && effect.after?.workspaceId !== workspaceId) continue
            applySourceCommitmentDelta(row, effect.before, -1, excludeOrderId)
            applySourceCommitmentDelta(row, effect.after, 1, excludeOrderId)
        }
        rows.push(row)
    }
    return rows
}

export async function fetchStockBatchSourceAvailability(
    workspaceId: string,
    positions: readonly { productId: string; storageId: string }[],
    excludeOrderId?: string,
    signal?: AbortSignal,
    requireAuthoritative = false
): Promise<StockBatchSourcePositionAvailability[]> {
    const uniquePositions = [...new Map(positions.map((position) => [stockPositionKey(position), position] as const)).values()]
    if (!uniquePositions.length) return []
    if (isLocalWorkspaceMode(workspaceId)) return readLocalStockBatchSourceAvailability(workspaceId, uniquePositions, excludeOrderId)
    if (!isOnline(workspaceId) || currentStockOperation(workspaceId)) {
        if (requireAuthoritative) throw new Error(i18n.t('inventory.errors.onlineRequired'))
        return readOfflineStockBatchSourceAvailability(workspaceId, uniquePositions, excludeOrderId)
    }
    const client = getSupabaseClientForTable(TABLE_NAME)
    const rows: StockBatchSourcePositionAvailability[] = []
    const aggregateRows = await fetchStockAvailability(workspaceId, uniquePositions, excludeOrderId, signal, requireAuthoritative, false)
    const aggregateByPosition = new Map(aggregateRows.map((row) => [stockPositionKey(row), row] as const))
    for (let offset = 0; offset < uniquePositions.length; offset += 200) {
        let request = client.rpc('get_stock_batch_source_availability', {
            p_workspace_id: workspaceId,
            p_positions: uniquePositions.slice(offset, offset + 200),
            p_exclude_order_id: excludeOrderId || null
        })
        if (signal) request = request.abortSignal(signal)
        const { data, error } = await request
        if (error) throw normalizeSupabaseActionError(error)
        if (!Array.isArray(data)) throw new Error('Invalid stock source availability response')
        for (const value of data as Record<string, unknown>[]) {
            if (typeof value.productId !== 'string' || typeof value.storageId !== 'string'
                || ![value.regularQuantity,value.regularReserved,value.regularAvailable].every(Number.isFinite)
                || !Array.isArray(value.batches)
                || !value.batches.every((batch) => batch && typeof batch === 'object'
                    && typeof batch.batchId === 'string'
                    && [batch.quantity, batch.reserved, batch.available].every(Number.isFinite))) {
                throw new Error('Invalid stock source availability response')
            }
            const aggregate = aggregateByPosition.get(stockPositionKey({ productId: value.productId, storageId: value.storageId }))
            if (!aggregate) continue
            rows.push({
                productId: value.productId,
                storageId: value.storageId,
                inventoryQuantity: aggregate.onHand,
                inventoryAvailableQuantity: aggregate.available,
                regularQuantity: value.regularQuantity as number,
                regularReservedQuantity: value.regularReserved as number,
                regularAvailableQuantity: value.regularAvailable as number,
                batches: (value.batches as Array<Record<string, number | string>>).map((batch) => ({
                    id: batch.batchId as string,
                    quantity: batch.quantity as number,
                    reservedQuantity: batch.reserved as number,
                    availableQuantity: batch.available as number
                }))
            })
        }
    }
    const returnedPositionKeys = new Set(rows.map(stockPositionKey))
    if (uniquePositions.some((position) => !returnedPositionKeys.has(stockPositionKey(position)))) {
        throw new Error(i18n.t('stockReservations.loadFailed'))
    }
    await db.transaction('rw', db.app_settings, async () => {
        await cacheOfflineStockAvailability(workspaceId, aggregateRows, excludeOrderId)
        await db.app_settings.bulkPut(rows.map((row) => ({
            workspaceId,
            key: stockSourceCacheKey(workspaceId, row, excludeOrderId),
            value: JSON.stringify({ ...row, confirmedAt: new Date().toISOString() })
        })))
    })
    if (!requireAuthoritative && await needsOfflineStockOperation(workspaceId)) {
        return readOfflineStockBatchSourceAvailability(workspaceId, uniquePositions, excludeOrderId)
    }
    return rows
}

export function useStockBatchSourceAvailability(
    workspaceId: string | undefined,
    positions: readonly { productId: string; storageId: string }[],
    excludeOrderId?: string
) {
    const online = useNetworkStatus()
    const access = useStorageAccess(workspaceId)
    const permissions = useOptionalWorkspacePermissions()
    const signature = JSON.stringify([...new Map(positions.filter((position) => position.productId && position.storageId)
        .map((position) => [stockPositionKey(position), position] as const)).values()]
        .sort((left, right) => stockPositionKey(left).localeCompare(stockPositionKey(right))))
    const scopedPositions = useMemo(() => JSON.parse(signature) as Array<{ productId: string; storageId: string }>, [signature])
    const sqlite = !!workspaceId && !!localProductWorkspace(workspaceId)
    const local = !!workspaceId && !sqlite && (isLocalWorkspaceMode(workspaceId) || !online || !!currentStockOperation(workspaceId))
    const localResult = useLiveQuery(async () => {
        if (!workspaceId || !local || scopedPositions.length === 0) return { rows: [] as StockBatchSourcePositionAvailability[], error: null }
        try {
            const rows = isLocalWorkspaceMode(workspaceId)
                ? await readLocalStockBatchSourceAvailability(workspaceId, scopedPositions, excludeOrderId)
                : await readOfflineStockBatchSourceAvailability(workspaceId, scopedPositions, excludeOrderId)
            return { rows, error: null }
        } catch (error) {
            return { rows: undefined, error: error instanceof Error ? error : new Error(i18n.t('inventory.offline.prepareRequired')) }
        }
    }, [workspaceId, local, signature, excludeOrderId])
    const query = useQuery({
        ...(sqlite ? { networkMode: 'always' as const } : {}),
        queryKey: [...queryKeys.stockReservations.sourceAvailability(workspaceId, scopedPositions, excludeOrderId, getActiveBusinessUserId() ?? undefined, getActiveBusinessUserRole() ?? undefined), `${access.signature}:${permissions?.permissionKeys.join(',') ?? ''}`],
        queryFn: ({ signal }) => fetchStockBatchSourceAvailability(workspaceId!, scopedPositions, excludeOrderId, signal),
        enabled: !!workspaceId && !local && scopedPositions.length > 0,
        staleTime: 5000,
        refetchInterval: sqlite ? false : 15000
    })
    return {
        ...query,
        data: local ? localResult?.rows : query.data,
        error: local ? localResult?.error ?? null : query.error,
        isLoading: local ? localResult === undefined || localResult.rows === undefined : query.isLoading
    }
}

async function getProductBatchDefaults(
    productId: string,
    options?: {
        allowMissing?: boolean
        workspaceId?: string
    }
) {
    const product = await productRow(db.products, productId, options?.workspaceId)
    if (!product || product.isDeleted) {
        if (options?.allowMissing) {
            return {
                price: 0,
                costPrice: 0,
                currency: 'usd' as CurrencyCode
            }
        }

        throw new Error('Product not found')
    }

    return {
        price: normalizeMoneyValue(product.price, 'Batch price'),
        costPrice: normalizeMoneyValue(product.costPrice, 'Batch cost'),
        currency: normalizeCurrencyCode(product.currency, 'usd')
    }
}

async function normalizeBatchInput(
    input: StockBatchInput,
    existing?: Partial<StockBatch>,
    workspaceId = existing?.workspaceId
) {
    const productId = input.productId.trim()
    const storageId = input.storageId.trim()
    const batchNumber = input.batchNumber.trim()
    const quantity = Number(input.quantity)

    if (!productId) {
        throw new Error('Product is required')
    }

    if (!storageId) {
        throw new Error('Storage is required')
    }

    if (!batchNumber) {
        throw new Error('Batch number is required')
    }

    if (!isPositiveQuantity(quantity)) {
        throw new Error('Batch quantity must be greater than zero')
    }

    const productDefaults = await getProductBatchDefaults(productId, { workspaceId })

    return {
        productId,
        storageId,
        batchNumber,
        quantity: roundQuantity(quantity),
        price: normalizeMoneyValue(
            input.price ?? existing?.price ?? productDefaults.price,
            'Batch price'
        ),
        costPrice: normalizeMoneyValue(
            input.costPrice ?? existing?.costPrice ?? productDefaults.costPrice,
            'Batch cost'
        ),
        currency: normalizeCurrencyCode(
            input.currency ?? existing?.currency ?? productDefaults.currency,
            productDefaults.currency
        ),
        expiryDate: normalizeDateString(input.expiryDate),
        manufacturingDate: normalizeDateString(input.manufacturingDate),
        notes: normalizeOptionalString(input.notes),
        sourcePurchaseOrderId: normalizeOptionalString(
            input.sourcePurchaseOrderId ?? existing?.sourcePurchaseOrderId
        ),
        sourcePurchaseOrderItemId: normalizeOptionalString(
            input.sourcePurchaseOrderItemId ?? existing?.sourcePurchaseOrderItemId
        )
    }
}

async function markBatchesSynced(ids: string[]) {
    if (ids.length === 0) {
        return
    }

    const syncedAt = new Date().toISOString()
    await Promise.all(ids.map((id) =>
        db.stock_batches.update(id, {
            syncStatus: 'synced',
            lastSyncedAt: syncedAt
        })
    ))
}

async function queueOfflineUpserts(
    batches: StockBatch[],
    workspaceId: string
) {
    await Promise.all(batches.map((batch) =>
        addToOfflineMutations(
            TABLE_NAME,
            batch.id,
            batch.version > 1 ? 'update' : 'create',
            batch as unknown as Record<string, unknown>,
            workspaceId
        )
    ))
}

export async function syncStockBatchesBestEffort(
    batches: StockBatch[],
    workspaceId: string
) {
    const dedupedBatches = Array.from(
        new Map(batches.map((batch) => [batch.id, batch])).values()
    )
    if (!dedupedBatches.length || !shouldUseCloudBusinessData(workspaceId)) {
        return
    }

    if (!isOnline()) {
        await queueOfflineUpserts(dedupedBatches, workspaceId)
        return
    }

    try {
        const client = getSupabaseClientForTable(TABLE_NAME)
        const payload = dedupedBatches.map((batch) =>
            sanitizeBatchPayload(batch as unknown as Record<string, unknown>)
        )

        const { error } = await runSupabaseAction(`${TABLE_NAME}.sync`, () =>
            client.from(TABLE_NAME).upsert(payload)
        )

        if (error) {
            throw error
        }

        await markBatchesSynced(dedupedBatches.map((batch) => batch.id))
    } catch (error) {
        console.error('[StockBatches] Failed to sync batches:', error)
        await queueOfflineUpserts(dedupedBatches, workspaceId)
    }
}

async function getActiveBatchesForProductStorage(productId: string, storageId: string, workspaceId?: string) {
    return productRows(db.stock_batches, workspaceId, { productId, storageId, isDeleted: false },
        () => db.stock_batches
        .where('[productId+storageId]')
        .equals([productId, storageId])
        .and((row) => !row.isDeleted)
        .toArray())
}

type NormalizedStockBatchInput = Awaited<ReturnType<typeof normalizeBatchInput>>

async function validateBatchTotals(
    workspaceId: string,
    batch: NormalizedStockBatchInput,
    currentBatchId?: string
) {
    const inventoryQuantity = await getInventoryQuantityForProductStorage(batch.productId, batch.storageId, workspaceId)
    const activeBatches = await getActiveBatchesForProductStorage(batch.productId, batch.storageId, workspaceId)

    const duplicateBatch = activeBatches.find((row) =>
        row.id !== currentBatchId
        && row.batchNumber.trim().toLowerCase() === batch.batchNumber.toLowerCase()
    )

    if (duplicateBatch) {
        throw new Error('Batch number already exists for this product and storage')
    }

    const otherBatchQuantity = activeBatches
        .filter((row) => row.id !== currentBatchId)
        .reduce((sum, row) => sum + row.quantity, 0)

    const nextBatchQuantity = roundQuantity(otherBatchQuantity + batch.quantity)
    if (nextBatchQuantity - inventoryQuantity > QUANTITY_EPSILON) {
        throw new Error('Batch quantities cannot exceed inventory quantity')
    }

    return {
        workspaceId,
        inventoryQuantity,
        batchQuantity: nextBatchQuantity,
        isBalanced: quantitiesEqual(inventoryQuantity, nextBatchQuantity)
    } satisfies StockBatchCoverage & { workspaceId: string }
}

export async function getStockBatchCoverage(
    productId: string,
    storageId: string
): Promise<StockBatchCoverage> {
    const [inventoryQuantity, activeBatches] = await Promise.all([
        getInventoryQuantityForProductStorage(productId, storageId),
        getActiveBatchesForProductStorage(productId, storageId)
    ])

    const batchQuantity = activeBatches.reduce((sum, row) => sum + row.quantity, 0)
    return {
        inventoryQuantity,
        batchQuantity,
        isBalanced: quantitiesEqual(inventoryQuantity, batchQuantity)
    }
}

export async function getStockBatchSalePlan(
    productId: string,
    storageId: string,
    requestedQuantity: number
): Promise<StockBatchSalePlan> {
    const [plan] = await getStockBatchSalePlans([{
        productId,
        storageId,
        quantity: requestedQuantity
    }])
    return plan
}

export async function getStockBatchTransferPlan(
    productId: string,
    storageId: string,
    requestedQuantity: number,
    selectedBatchAllocations?: StockBatchTransferSelection[]
) {
    const [inventoryQuantity, batches] = await Promise.all([
        getInventoryQuantityForProductStorage(productId, storageId),
        getActiveBatchesForProductStorage(productId, storageId)
    ])

    return planStockBatchTransfer({
        inventoryQuantity,
        batches,
        requestedQuantity,
        selectedBatchAllocations
    })
}

async function buildStockBatchSalePlans(
    requests: StockBatchSaleRequest[],
    loadPosition: (request: StockBatchSaleRequest) => Promise<{
        inventoryQuantity: number
        inventoryAvailableQuantity?: number
        regularAvailableQuantity?: number
        activeBatches: Array<StockBatch & { availableQuantity?: number }>
    }>
): Promise<StockBatchSalePlan[]> {
    const normalizedRequests = requests.map((request) => {
        const quantity = Number(request.quantity)
        if (!isPositiveQuantity(quantity)) {
            throw new Error('Sale quantity must be greater than zero')
        }
        return {
            requestId: request.requestId,
            productId: request.productId,
            storageId: request.storageId,
            quantity: roundQuantity(quantity),
            productName: request.productName,
            unitLabel: request.unitLabel,
            selectedBatchAllocations: request.selectedBatchAllocations === undefined
                ? undefined
                : request.selectedBatchAllocations.map((selection) => ({
                    batchId: selection.batchId,
                    quantity: roundQuantity(Number(selection.quantity))
                }))
        }
    })
    const positionKeys = Array.from(new Set(normalizedRequests.map((request) =>
        `${request.productId}:${request.storageId}`
    )))
    const positionState = new Map<string, {
        inventoryQuantity: number
        inventoryAvailableQuantity: number
        remainingInventory: number
        batchQuantity: number
        sellableQuantity: number
        regularRemainingQuantity: number
        batches: Array<StockBatch & { remainingQuantity: number }>
    }>()

    await Promise.all(positionKeys.map(async (positionKey) => {
        const request = normalizedRequests.find((entry) =>
            `${entry.productId}:${entry.storageId}` === positionKey
        )
        if (!request) {
            return
        }

        const { inventoryQuantity, inventoryAvailableQuantity, regularAvailableQuantity, activeBatches } = await loadPosition(request)
        const sortedBatches = sortBatchesForConsumption(activeBatches)
        const batchQuantity = sortedBatches.reduce((sum, row) => sum + row.quantity, 0)
        const availableInventory = Math.max(0, inventoryAvailableQuantity ?? inventoryQuantity)
        const regularAvailable = Math.max(0, regularAvailableQuantity ?? (inventoryQuantity - batchQuantity))

        positionState.set(positionKey, {
            inventoryQuantity,
            inventoryAvailableQuantity: availableInventory,
            remainingInventory: availableInventory,
            batchQuantity,
            sellableQuantity: getSellableQuantity(availableInventory, sortedBatches),
            regularRemainingQuantity: regularAvailable,
            batches: sortedBatches.map((batch) => ({
                ...batch,
                remainingQuantity: batch.availableQuantity ?? batch.quantity
            }))
        })
    }))

    return normalizedRequests.map((request) => {
        const positionKey = `${request.productId}:${request.storageId}`
        const state = positionState.get(positionKey)
        if (!state) {
            throw new Error('Insufficient inventory for this product')
        }
        const hasExplicitBatchSelection = request.selectedBatchAllocations?.some((selection) => Boolean(selection.batchId?.trim())) ?? false
        if (!hasExplicitBatchSelection && request.quantity - state.remainingInventory > QUANTITY_EPSILON) {
            throw new Error('Insufficient inventory for this product')
        }
        const allocations: StockBatchAllocation[] = []
        let regularQuantity = 0
        if (request.selectedBatchAllocations === undefined) {
            let remaining = request.quantity
            for (const batch of state.batches) {
                if (remaining <= QUANTITY_EPSILON) {
                    break
                }

                const allocatedQuantity = Math.min(remaining, batch.remainingQuantity)
                if (allocatedQuantity <= QUANTITY_EPSILON) {
                    continue
                }

                allocations.push(toBatchAllocation(batch, allocatedQuantity))
                batch.remainingQuantity = roundQuantity(batch.remainingQuantity - allocatedQuantity)
                remaining = roundQuantity(remaining - allocatedQuantity)
            }
            if (remaining - state.regularRemainingQuantity > QUANTITY_EPSILON) {
                throw new SelectedRegularStockInsufficientError({
                    requestId: request.requestId,
                    productId: request.productId,
                    storageId: request.storageId,
                    productName: request.productName,
                    unitLabel: request.unitLabel,
                    requiredQuantity: remaining,
                    availableQuantity: state.regularRemainingQuantity
                })
            }
            regularQuantity = remaining
        } else {
            const requestedByBatchId = new Map<string, number>()
            for (const selection of request.selectedBatchAllocations) {
                const batchId = selection.batchId?.trim()
                if (!batchId || !isPositiveQuantity(selection.quantity)) {
                    throw new Error('Invalid batch selection')
                }
                requestedByBatchId.set(
                    batchId,
                    roundQuantity((requestedByBatchId.get(batchId) || 0) + selection.quantity)
                )
            }

            const selectedQuantity = Array.from(requestedByBatchId.values())
                .reduce((sum, quantity) => roundQuantity(sum + quantity), 0)
            if (selectedQuantity - request.quantity > QUANTITY_EPSILON) {
                throw new Error('Selected batch quantity exceeds the sale quantity')
            }

            for (const [batchId, quantity] of requestedByBatchId) {
                const batch = state.batches.find((entry) => entry.id === batchId)
                if (!batch) {
                    throw new Error('One or more selected batches are no longer available')
                }
                if (quantity - batch.remainingQuantity > QUANTITY_EPSILON) {
                    throw new SelectedStockBatchInsufficientError({
                        requestId: request.requestId,
                        productId: request.productId,
                        storageId: request.storageId,
                        batchId,
                        batchNumber: batch.batchNumber,
                        requestedQuantity: quantity,
                        availableQuantity: batch.remainingQuantity
                    })
                }

                allocations.push(toBatchAllocation(batch, quantity))
                batch.remainingQuantity = roundQuantity(batch.remainingQuantity - quantity)
            }

            regularQuantity = roundQuantity(request.quantity - selectedQuantity)
            if (regularQuantity - state.regularRemainingQuantity > QUANTITY_EPSILON) {
                throw new SelectedRegularStockInsufficientError({
                    requestId: request.requestId,
                    productId: request.productId,
                    storageId: request.storageId,
                    productName: request.productName,
                    unitLabel: request.unitLabel,
                    requiredQuantity: regularQuantity,
                    availableQuantity: state.regularRemainingQuantity
                })
            }
        }

        // For an explicitly selected batch, report its source-level shortage
        // before the aggregate position shortage so the user sees the batch and
        // the exact available/required quantities.
        if (request.quantity - state.remainingInventory > QUANTITY_EPSILON) {
            throw new Error('Insufficient inventory for this product')
        }

        state.regularRemainingQuantity = roundQuantity(Math.max(0, state.regularRemainingQuantity - regularQuantity))
        state.remainingInventory = roundQuantity(state.remainingInventory - request.quantity)
        const allocatedIds = new Set(allocations.map((allocation) => allocation.batchId))
        return {
            productId: request.productId,
            storageId: request.storageId,
            requestedQuantity: request.quantity,
            inventoryQuantity: state.inventoryQuantity,
            batchQuantity: state.batchQuantity,
            sellableQuantity: state.sellableQuantity,
            allocations,
            batchVersions: state.batches.filter((batch) => allocatedIds.has(batch.id))
                .map(({ id, version }) => ({ id, version }))
        }
    })
}

export async function getStockBatchSalePlans(
    requests: StockBatchSaleRequest[]
): Promise<StockBatchSalePlan[]> {
    const workspaceId = requests[0]?.productId ? (await productRow(db.products, requests[0].productId))?.workspaceId : undefined
    if (workspaceId) {
        return getStockBatchSalePlansForWorkspace(workspaceId, requests)
    }
    return buildStockBatchSalePlans(requests, async (request) => {
        const [inventoryQuantity, activeBatches] = await Promise.all([
            getInventoryQuantityForProductStorage(request.productId, request.storageId),
            getActiveBatchesForProductStorage(request.productId, request.storageId)
        ])
        return { inventoryQuantity, activeBatches }
    })
}

/**
 * Online sales must plan against current server stock and batches. Dexie is
 * still used for Local, offline, and queued stock operations so their local
 * projection remains in order.
 */
export async function getStockBatchSalePlansForWorkspace(
    workspaceId: string,
    requests: StockBatchSaleRequest[],
    excludeOrderId?: string,
    requireAuthoritative = false
): Promise<StockBatchSalePlan[]> {
    if (requests.length === 0) return []
    const positions = [...new Map(requests.map((request) => {
        const position = { productId: request.productId, storageId: request.storageId }
        return [stockPositionKey(position), position] as const
    })).values()]
    const hasQueuedStockOperations = !requireAuthoritative && await needsOfflineStockOperation(workspaceId)
    const localPlanning = !!localProductWorkspace(workspaceId) || !requireAuthoritative && (isLocalWorkspaceMode(workspaceId) || usesLocalStockExecution(workspaceId)
        || !isOnline(workspaceId) || hasQueuedStockOperations)
    const sourceAvailability = localPlanning
        ? (isLocalWorkspaceMode(workspaceId)
            ? await readLocalStockBatchSourceAvailability(workspaceId, positions, excludeOrderId)
            : !isOnline(workspaceId) || currentStockOperation(workspaceId) || hasQueuedStockOperations
                ? await readOfflineStockBatchSourceAvailability(workspaceId, positions, excludeOrderId)
                : await readLocalStockBatchSourceAvailability(workspaceId, positions, excludeOrderId))
        : await fetchStockBatchSourceAvailability(workspaceId, positions, excludeOrderId, undefined, requireAuthoritative)
    const availabilityByPosition = new Map(sourceAvailability.map((row) => [stockPositionKey(row), row] as const))

    if (localPlanning) {
        return buildStockBatchSalePlans(requests, async (request) => {
            const position = availabilityByPosition.get(stockPositionKey(request))
            if (!position) throw new Error(i18n.t('stockReservations.loadFailed'))
            const activeBatches = await getActiveBatchesForProductStorage(request.productId, request.storageId)
            const availableByBatch = new Map(position.batches.map((batch) => [batch.id, batch.availableQuantity] as const))
            return {
                inventoryQuantity: position.inventoryQuantity,
                inventoryAvailableQuantity: position.inventoryAvailableQuantity,
                regularAvailableQuantity: position.regularAvailableQuantity,
                activeBatches: activeBatches.map((batch) => ({
                    ...batch,
                    availableQuantity: availableByBatch.get(batch.id) ?? 0
                }))
            }
        })
    }

    const batchesByPosition = new Map<string, StockBatch[]>()
    const requestedKeys = new Set(positions.map(stockPositionKey))
    const productIds = [...new Set(positions.map((position) => position.productId))]
    const storageIds = [...new Set(positions.map((position) => position.storageId))]
    const client = getSupabaseClientForTable(TABLE_NAME)

    for (let from = 0; ; from += STOCK_BATCH_FETCH_PAGE_SIZE) {
        const { data, error } = await runSupabaseAction('stockBatches.salePlan.fetch', () => client
            .from(TABLE_NAME)
            .select('*')
            .eq('workspace_id', workspaceId)
            .eq('is_deleted', false)
            .in('product_id', productIds)
            .in('storage_id', storageIds)
            .order('id', { ascending: true })
            .range(from, from + STOCK_BATCH_FETCH_PAGE_SIZE - 1))
        if (error || !data) throw normalizeSupabaseActionError(error ?? new Error('Stock batch data is unavailable.'))
        for (const value of data as Record<string, unknown>[]) {
            const batch = normalizeStockBatchPageRow(value, workspaceId)
            if (!batch) continue
            const key = stockPositionKey(batch)
            if (!requestedKeys.has(key)) continue
            batchesByPosition.set(key, [...(batchesByPosition.get(key) ?? []), batch])
        }
        if (data.length < STOCK_BATCH_FETCH_PAGE_SIZE) break
    }

    return buildStockBatchSalePlans(requests, async (request) => {
        const key = stockPositionKey(request)
        const stock = availabilityByPosition.get(key)
        if (!stock) throw new Error(i18n.t('stockReservations.loadFailed'))
        const availableByBatch = new Map(stock.batches.map((batch) => [batch.id, batch.availableQuantity] as const))
        return {
            inventoryQuantity: stock.inventoryQuantity,
            inventoryAvailableQuantity: stock.inventoryAvailableQuantity,
            regularAvailableQuantity: stock.regularAvailableQuantity,
            activeBatches: (batchesByPosition.get(key) ?? []).map((batch) => ({
                ...batch,
                availableQuantity: availableByBatch.get(batch.id) ?? 0
            }))
        }
    })
}

export async function commitStockBatchAllocations(
    workspaceId: string,
    productId: string,
    storageId: string,
    allocations: StockBatchAllocation[],
    options?: {
        timestamp?: string
        syncSource?: 'local' | 'remote'
        skipRemoteSync?: boolean
        storageAccessPrevalidated?: boolean
    }
) {
    const normalizedAllocations = normalizeAllocationList(allocations)
    if (normalizedAllocations.length === 0) {
        return []
    }

    const timestamp = options?.timestamp || new Date().toISOString()
    const syncSource = options?.syncSource || 'local'
    if (syncSource === 'local' && !options?.storageAccessPrevalidated) {
        if (!assertRecentCurrentUserCanAccessStorage(workspaceId, storageId)) {
            await assertCurrentUserCanAccessStorage(workspaceId, storageId)
        }
    }
    const updatedBatches = await db.transaction('rw', db.stock_batches, async () => {
        const rowsToSync: StockBatch[] = []

        for (const allocation of normalizedAllocations) {
            const existing = await productRow(db.stock_batches, allocation.batchId, workspaceId)
            if (!existing || existing.isDeleted) {
                throw new Error(`Batch ${allocation.batchNumber} is not available`)
            }

            if (existing.productId !== productId || existing.storageId !== storageId) {
                throw new Error(`Batch ${allocation.batchNumber} does not belong to the selected product/storage`)
            }

            if (allocation.quantity - existing.quantity > QUANTITY_EPSILON) {
                throw new Error(`Batch ${allocation.batchNumber} does not have enough stock`)
            }

            const nextQuantity = roundQuantity(existing.quantity - allocation.quantity)
            const updated: StockBatch = {
                ...existing,
                quantity: nextQuantity,
                isDeleted: nextQuantity <= QUANTITY_EPSILON,
                updatedAt: timestamp,
                version: existing.version + 1,
                ...getSyncMetadata(workspaceId, timestamp, syncSource)
            }

            await db.stock_batches.put(updated)
            rowsToSync.push(updated)
        }

        return rowsToSync
    })

    if (!options?.skipRemoteSync && syncSource !== 'remote') {
        await syncStockBatchesBestEffort(updatedBatches, workspaceId)
    }
    return updatedBatches
}

export function splitStockBatchAllocationsForReturn(
    allocations: StockBatchAllocation[] | undefined,
    returnQuantity: number
) {
    const normalizedQuantity = Number(returnQuantity)
    if (!isNonNegativeQuantity(normalizedQuantity)) {
        throw new Error('Return quantity must be greater than or equal to zero')
    }

    const normalizedAllocations = normalizeAllocationList(allocations ?? [])
    if (normalizedQuantity <= QUANTITY_EPSILON || normalizedAllocations.length === 0) {
        return {
            restoredAllocations: [] as StockBatchAllocation[],
            remainingAllocations: normalizedAllocations
        }
    }

    const allocatedQuantity = normalizedAllocations.reduce((sum, allocation) => sum + allocation.quantity, 0)
    if (normalizedQuantity - allocatedQuantity > QUANTITY_EPSILON) {
        throw new Error('Return quantity exceeds stored batch allocations')
    }

    let remainingToRestore = roundQuantity(normalizedQuantity)
    const restoredAllocations: StockBatchAllocation[] = []
    const remainingAllocations: StockBatchAllocation[] = []

    for (const allocation of normalizedAllocations) {
        if (remainingToRestore <= QUANTITY_EPSILON) {
            remainingAllocations.push(allocation)
            continue
        }

        const restoredQuantity = Math.min(remainingToRestore, allocation.quantity)
        if (restoredQuantity > QUANTITY_EPSILON) {
            restoredAllocations.push({
                ...allocation,
                quantity: restoredQuantity
            })
        }

        const leftoverQuantity = roundQuantity(allocation.quantity - restoredQuantity)
        if (leftoverQuantity > QUANTITY_EPSILON) {
            remainingAllocations.push({
                ...allocation,
                quantity: leftoverQuantity
            })
        }

        remainingToRestore = roundQuantity(remainingToRestore - restoredQuantity)
    }

    return {
        restoredAllocations,
        remainingAllocations
    }
}

export async function restoreStockBatchAllocations(
    workspaceId: string,
    productId: string,
    storageId: string,
    allocations: StockBatchAllocation[],
    options?: {
        timestamp?: string
        syncSource?: 'local' | 'remote'
        skipRemoteSync?: boolean
    }
) {
    const normalizedAllocations = normalizeAllocationList(allocations)
    if (normalizedAllocations.length === 0) {
        return []
    }

    const timestamp = options?.timestamp || new Date().toISOString()
    const syncSource = options?.syncSource || 'local'
    const productDefaults = await getProductBatchDefaults(productId, {
        allowMissing: true
    })
    const restorationResult = await db.transaction('rw', db.stock_batches, async () => {
        const rowsToSync: StockBatch[] = []
        const appliedAllocations: StockBatchAllocation[] = []

        for (const allocation of normalizedAllocations) {
            const existing = await productRow(db.stock_batches, allocation.batchId, workspaceId)

            if (existing && existing.productId === productId && existing.storageId === storageId) {
                const updated: StockBatch = {
                    ...existing,
                    quantity: roundQuantity(existing.quantity + allocation.quantity),
                    batchNumber: existing.batchNumber || allocation.batchNumber,
                    price: Number.isFinite(existing.price)
                        ? existing.price
                        : normalizeMoneyValue(
                            allocation.price ?? productDefaults.price,
                            'Batch price'
                        ),
                    costPrice: Number.isFinite(existing.costPrice)
                        ? existing.costPrice
                        : normalizeMoneyValue(
                            allocation.costPrice ?? productDefaults.costPrice,
                            'Batch cost'
                        ),
                    currency: normalizeCurrencyCode(
                        existing.currency ?? allocation.currency ?? productDefaults.currency,
                        productDefaults.currency
                    ),
                    expiryDate: existing.expiryDate ?? allocation.expiryDate ?? null,
                    manufacturingDate: existing.manufacturingDate ?? allocation.manufacturingDate ?? null,
                    isDeleted: false,
                    updatedAt: timestamp,
                    version: existing.version + 1,
                    ...getSyncMetadata(workspaceId, timestamp, syncSource)
                }

                await db.stock_batches.put(updated)
                rowsToSync.push(updated)
                appliedAllocations.push({
                    batchId: updated.id,
                    batchNumber: updated.batchNumber,
                    quantity: allocation.quantity,
                    price: updated.price,
                    costPrice: updated.costPrice,
                    currency: updated.currency,
                    expiryDate: updated.expiryDate ?? null,
                    manufacturingDate: updated.manufacturingDate ?? null
                })
                continue
            }

            const matchingBatchNumbers = await productRows(db.stock_batches, workspaceId, { productId, storageId, batch: allocation.batchNumber },
                () => db.stock_batches
                .where('[productId+storageId]')
                .equals([productId, storageId])
                .filter((row) => row.batchNumber.trim().toLowerCase() === allocation.batchNumber.toLowerCase())
                .toArray())
            const matchingBatchNumber = matchingBatchNumbers.find((batch) => !batch.isDeleted)
                ?? matchingBatchNumbers[0]

            if (matchingBatchNumber) {
                const updated: StockBatch = {
                    ...matchingBatchNumber,
                    quantity: roundQuantity(matchingBatchNumber.quantity + allocation.quantity),
                    batchNumber: matchingBatchNumber.batchNumber || allocation.batchNumber,
                    price: Number.isFinite(matchingBatchNumber.price)
                        ? matchingBatchNumber.price
                        : normalizeMoneyValue(
                            allocation.price ?? productDefaults.price,
                            'Batch price'
                        ),
                    costPrice: Number.isFinite(matchingBatchNumber.costPrice)
                        ? matchingBatchNumber.costPrice
                        : normalizeMoneyValue(
                            allocation.costPrice ?? productDefaults.costPrice,
                            'Batch cost'
                        ),
                    currency: normalizeCurrencyCode(
                        matchingBatchNumber.currency ?? allocation.currency ?? productDefaults.currency,
                        productDefaults.currency
                    ),
                    expiryDate: matchingBatchNumber.expiryDate ?? allocation.expiryDate ?? null,
                    manufacturingDate: matchingBatchNumber.manufacturingDate ?? allocation.manufacturingDate ?? null,
                    isDeleted: false,
                    updatedAt: timestamp,
                    version: matchingBatchNumber.version + 1,
                    ...getSyncMetadata(workspaceId, timestamp, syncSource)
                }

                await db.stock_batches.put(updated)
                rowsToSync.push(updated)
                appliedAllocations.push({
                    batchId: updated.id,
                    batchNumber: updated.batchNumber,
                    quantity: allocation.quantity,
                    price: updated.price,
                    costPrice: updated.costPrice,
                    currency: updated.currency,
                    expiryDate: updated.expiryDate ?? null,
                    manufacturingDate: updated.manufacturingDate ?? null
                })
                continue
            }

            const restored: StockBatch = {
                id: existing ? generateId() : allocation.batchId,
                workspaceId,
                productId,
                storageId,
                batchNumber: allocation.batchNumber,
                quantity: allocation.quantity,
                price: normalizeMoneyValue(
                    allocation.price ?? productDefaults.price,
                    'Batch price'
                ),
                costPrice: normalizeMoneyValue(
                    allocation.costPrice ?? productDefaults.costPrice,
                    'Batch cost'
                ),
                currency: normalizeCurrencyCode(
                    allocation.currency ?? productDefaults.currency,
                    productDefaults.currency
                ),
                expiryDate: allocation.expiryDate ?? null,
                manufacturingDate: allocation.manufacturingDate ?? null,
                notes: null,
                createdAt: timestamp,
                updatedAt: timestamp,
                version: 1,
                isDeleted: false,
                ...getSyncMetadata(workspaceId, timestamp, syncSource)
            }

            await db.stock_batches.put(restored)
            rowsToSync.push(restored)
            appliedAllocations.push({
                batchId: restored.id,
                batchNumber: restored.batchNumber,
                quantity: allocation.quantity,
                price: restored.price,
                costPrice: restored.costPrice,
                currency: restored.currency,
                expiryDate: restored.expiryDate ?? null,
                manufacturingDate: restored.manufacturingDate ?? null
            })
        }

        return {
            rowsToSync,
            appliedAllocations
        }
    })

    if (!options?.skipRemoteSync && syncSource !== 'remote') {
        await syncStockBatchesBestEffort(restorationResult.rowsToSync, workspaceId)
    }
    return restorationResult.appliedAllocations
}

function batchSnapshotsAreCompatible(
    batch: StockBatch,
    allocation: StockBatchAllocation
) {
    return batch.price === Number(allocation.price ?? batch.price)
        && batch.costPrice === Number(allocation.costPrice ?? batch.costPrice)
        && batch.currency === normalizeCurrencyCode(allocation.currency, batch.currency)
        && (batch.expiryDate ?? null) === (allocation.expiryDate ?? null)
        && (batch.manufacturingDate ?? null) === (allocation.manufacturingDate ?? null)
}

export async function transferStockBatchAllocations(input: {
    workspaceId: string
    productId: string
    sourceStorageId: string
    targetStorageId: string
    allocations: StockBatchAllocation[]
    timestamp?: string
}): Promise<InventoryTransferBatchAllocation[]> {
    const allocations = normalizeAllocationList(input.allocations)
    if (allocations.length === 0) {
        return []
    }

    for (const allocation of allocations) {
        const matchingTargetBatches = await productRows(db.stock_batches, undefined, { productId: input.productId, storageId: input.targetStorageId, batch: allocation.batchNumber },
            () => db.stock_batches
            .where('[productId+storageId]')
            .equals([input.productId, input.targetStorageId])
            .filter((batch) =>
                batch.batchNumber.trim().toLowerCase()
                === allocation.batchNumber.trim().toLowerCase()
            )
            .toArray())
        const matchingTargetBatch = matchingTargetBatches.find((batch) => !batch.isDeleted)
            ?? matchingTargetBatches[0]

        if (matchingTargetBatch && !batchSnapshotsAreCompatible(matchingTargetBatch, allocation)) {
            throw new Error(
                `Destination batch ${allocation.batchNumber} has different pricing or dates`
            )
        }
    }

    const timestamp = input.timestamp || new Date().toISOString()
    await commitStockBatchAllocations(
        input.workspaceId,
        input.productId,
        input.sourceStorageId,
        allocations,
        { timestamp }
    )

    let destinationAllocations: StockBatchAllocation[]
    try {
        destinationAllocations = await restoreStockBatchAllocations(
            input.workspaceId,
            input.productId,
            input.targetStorageId,
            allocations,
            { timestamp }
        )
    } catch (error) {
        await restoreStockBatchAllocations(
            input.workspaceId,
            input.productId,
            input.sourceStorageId,
            allocations,
            { timestamp: new Date().toISOString() }
        )
        throw error
    }

    const destinationByBatchNumber = new Map(
        destinationAllocations.map((allocation) => [
            allocation.batchNumber.trim().toLowerCase(),
            allocation
        ] as const)
    )

    return allocations.map((allocation) => {
        const destination = destinationByBatchNumber.get(
            allocation.batchNumber.trim().toLowerCase()
        )
        if (!destination) {
            throw new Error(`Destination batch ${allocation.batchNumber} was not created`)
        }

        return {
            sourceBatchId: allocation.batchId,
            destinationBatchId: destination.batchId,
            batchNumber: allocation.batchNumber,
            quantity: allocation.quantity,
            price: allocation.price ?? null,
            costPrice: allocation.costPrice ?? null,
            currency: allocation.currency ?? null,
            expiryDate: allocation.expiryDate ?? null,
            manufacturingDate: allocation.manufacturingDate ?? null
        }
    })
}

function localBatchTransaction<T>(write: () => Promise<T>) {
    return db.transaction('rw', [
        db.stock_batches, db.products, db.inventory, db.storages, db.users, db.profiles, db.storage_member_exclusions,
    ], write)
}

export async function createStockBatch(
    workspaceId: string,
    input: StockBatchInput,
    options?: {
        timestamp?: string
        id?: string
        syncSource?: 'local' | 'remote'
        skipRemoteSync?: boolean
    }
): Promise<StockBatch> {
    if (localProductWorkspace(workspaceId) && !Dexie.currentTransaction) {
        return localBatchTransaction(() => createStockBatch(workspaceId, input, options))
    }
    if ((!options?.syncSource || options.syncSource === 'local') && await needsOfflineStockOperation(workspaceId)) return runOfflineStockOperation(workspaceId, 'batch', () => createStockBatch(workspaceId, input, options))
    const timestamp = options?.timestamp || new Date().toISOString()
    const syncSource = options?.syncSource || 'local'
    const normalized = await normalizeBatchInput(input, undefined, workspaceId)
    if (syncSource === 'local') {
        await assertCurrentUserCanAccessStorage(workspaceId, normalized.storageId)
    }
    await validateBatchTotals(workspaceId, normalized)

    const batch: StockBatch = {
        id: options?.id || generateId(),
        workspaceId,
        ...normalized,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 1,
        isDeleted: false,
        ...getSyncMetadata(workspaceId, timestamp, syncSource)
    }

    await db.stock_batches.put(batch)
    if (!options?.skipRemoteSync && syncSource !== 'remote') {
        await syncStockBatchesBestEffort([batch], workspaceId)
    }
    return batch
}

export async function updateStockBatch(id: string, data: Partial<StockBatchInput>): Promise<StockBatch> {
    if (localProductWorkspace() && !Dexie.currentTransaction) {
        return localBatchTransaction(() => updateStockBatch(id, data))
    }
    const offlineBatch = await productRow(db.stock_batches, id)
    if (offlineBatch && await needsOfflineStockOperation(offlineBatch.workspaceId)) return runOfflineStockOperation(offlineBatch.workspaceId, 'batch', () => updateStockBatch(id, data))
    const existing = localProductWorkspace() ? offlineBatch : await productRow(db.stock_batches, id)
    if (!existing || existing.isDeleted) {
        throw new Error('Batch not found')
    }

    const timestamp = new Date().toISOString()
    const normalized = await normalizeBatchInput({
        productId: data.productId ?? existing.productId,
        storageId: data.storageId ?? existing.storageId,
        batchNumber: data.batchNumber ?? existing.batchNumber,
        quantity: data.quantity ?? existing.quantity,
        price: data.price ?? existing.price,
        costPrice: data.costPrice ?? existing.costPrice,
        currency: data.currency ?? existing.currency,
        expiryDate: data.expiryDate ?? existing.expiryDate,
        manufacturingDate: data.manufacturingDate ?? existing.manufacturingDate,
        notes: data.notes ?? existing.notes,
        sourcePurchaseOrderId: data.sourcePurchaseOrderId ?? existing.sourcePurchaseOrderId,
        sourcePurchaseOrderItemId: data.sourcePurchaseOrderItemId ?? existing.sourcePurchaseOrderItemId
    }, existing)
    await assertCurrentUserCanAccessStorage(existing.workspaceId, normalized.storageId)
    await validateBatchTotals(existing.workspaceId, normalized, existing.id)

    const updated: StockBatch = {
        ...existing,
        ...normalized,
        updatedAt: timestamp,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, timestamp)
    }

    await db.stock_batches.put(updated)
    await syncStockBatchesBestEffort([updated], existing.workspaceId)
    return updated
}

export async function deleteStockBatch(id: string): Promise<void> {
    if (localProductWorkspace() && !Dexie.currentTransaction) {
        return localBatchTransaction(() => deleteStockBatch(id))
    }
    const offlineBatch = await productRow(db.stock_batches, id)
    if (offlineBatch && await needsOfflineStockOperation(offlineBatch.workspaceId)) return runOfflineStockOperation(offlineBatch.workspaceId, 'batch', () => deleteStockBatch(id))
    const existing = localProductWorkspace() ? offlineBatch : await productRow(db.stock_batches, id)
    if (!existing || existing.isDeleted) {
        return
    }

    const timestamp = new Date().toISOString()
    await assertCurrentUserCanAccessStorage(existing.workspaceId, existing.storageId)
    const deleted: StockBatch = {
        ...existing,
        isDeleted: true,
        updatedAt: timestamp,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, timestamp)
    }

    await db.stock_batches.put(deleted)
    await syncStockBatchesBestEffort([deleted], existing.workspaceId)
}

async function refreshStockBatchesFromSupabaseInternal(
    workspaceId: string,
    options: StockBatchFetchOptions
): Promise<boolean> {
    if (!await canReconcileCloudWorkspaceData(workspaceId)) {
        return true
    }

    const storageId = options.storageId?.trim()
    const client = getSupabaseClientForTable(TABLE_NAME)
    const remoteRows: Record<string, unknown>[] = []

    for (let from = 0; ; from += STOCK_BATCH_FETCH_PAGE_SIZE) {
        let query = client
            .from(TABLE_NAME)
            .select('*')
            .eq('workspace_id', workspaceId)
            .eq('is_deleted', false)

        if (storageId) {
            query = query.eq('storage_id', storageId)
        }

        query = query
            .order('id', { ascending: true })
            .range(from, from + STOCK_BATCH_FETCH_PAGE_SIZE - 1)

        const { data, error } = await runSupabaseAction(`${TABLE_NAME}.fetch.page`, () => query)
        if (!data || error) return false
        if (!await canReconcileCloudWorkspaceData(workspaceId)) return true

        remoteRows.push(...(data as Record<string, unknown>[]))
        if (data.length < STOCK_BATCH_FETCH_PAGE_SIZE) {
            break
        }
    }

    const syncedAt = new Date().toISOString()
    const remoteIds = new Set(remoteRows.map((row) => row.id as string))
    const remoteProductIds = Array.from(new Set(
        remoteRows
            .map((row) => row.product_id ?? row.productId)
            .filter((productId): productId is string => typeof productId === 'string')
    ))
    const productRows = storageId
        ? (await db.products.bulkGet(remoteProductIds)).filter((product): product is NonNullable<typeof product> =>
            !!product && product.workspaceId === workspaceId && !product.isDeleted
        )
        : await db.products.where('workspaceId').equals(workspaceId).and((row) => !row.isDeleted).toArray()
    const productDefaultsById = new Map(productRows.map((product) => [product.id, {
        price: normalizeMoneyValue(product.price, 'Batch price'),
        costPrice: normalizeMoneyValue(product.costPrice, 'Batch cost'),
        currency: normalizeCurrencyCode(product.currency, 'usd')
    }] as const))

    const localItems = remoteRows.map((remoteItem) => {
        const localItem = toCamelCase(remoteItem) as unknown as StockBatch
        const productDefaults = productDefaultsById.get(localItem.productId)
        localItem.price = Number.isFinite(localItem.price)
            ? localItem.price
            : productDefaults?.price ?? 0
        localItem.costPrice = Number.isFinite(localItem.costPrice)
            ? localItem.costPrice
            : productDefaults?.costPrice ?? 0
        localItem.currency = normalizeCurrencyCode(
            localItem.currency,
            productDefaults?.currency ?? 'usd'
        )
        localItem.syncStatus = 'synced'
        localItem.lastSyncedAt = syncedAt
        return localItem
    })

    if (!await canReconcileCloudWorkspaceData(workspaceId)) {
        return true
    }

    await db.transaction('rw', db.stock_batches, async () => {
        const localRows = storageId
            ? await db.stock_batches.where('[workspaceId+storageId]').equals([workspaceId, storageId]).toArray()
            : await db.stock_batches.where('workspaceId').equals(workspaceId).toArray()
        const staleIds = localRows
            .filter((row) => row.syncStatus === 'synced' && !remoteIds.has(row.id))
            .map((row) => row.id)

        if (staleIds.length > 0) {
            await db.stock_batches.bulkDelete(staleIds)
        }

        if (localItems.length > 0) {
            const pendingIds = new Set(localRows.filter(row => row.syncStatus === 'pending' || row.syncStatus === 'conflict').map(row => row.id))
            await db.stock_batches.bulkPut(localItems.filter(row => !pendingIds.has(row.id)))
        }
    })

    return true
}

export async function refreshStockBatchesFromSupabase(
    workspaceId: string,
    options: StockBatchFetchOptions = {}
): Promise<boolean> {
    if (!workspaceId || !isOnline()) {
        return true
    }

    const storageId = options.storageId?.trim()
    const key = `${workspaceId}:${storageId || 'all'}`
    const existing = stockBatchFetchesInFlight.get(key)
    if (existing) {
        return existing
    }

    const request = (async () => {
        if (!await canReconcileCloudWorkspaceData(workspaceId)) {
            return true
        }
        return refreshStockBatchesFromSupabaseInternal(workspaceId, { storageId })
    })()
        .finally(() => {
            if (stockBatchFetchesInFlight.get(key) === request) {
                stockBatchFetchesInFlight.delete(key)
            }
        })

    stockBatchFetchesInFlight.set(key, request)
    return request
}

export async function hydrateStockBatchesForPurchaseOrder(
    workspaceId: string,
    purchaseOrderId: string
) {
    if (!workspaceId || !purchaseOrderId || !shouldUseCloudBusinessData(workspaceId) || !isOnline()) {
        return
    }

    const client = getSupabaseClientForTable(TABLE_NAME)
    const { data, error } = await runSupabaseAction(`${TABLE_NAME}.purchaseReceipt.fetch`, () =>
        client
            .from(TABLE_NAME)
            .select('*')
            .eq('workspace_id', workspaceId)
            .eq('source_purchase_order_id', purchaseOrderId)
    )
    if (error || !data) {
        return
    }

    const syncedAt = new Date().toISOString()
    await db.transaction('rw', db.stock_batches, async () => {
        for (const remoteItem of data) {
            const localItem = toCamelCase(remoteItem as Record<string, unknown>) as unknown as StockBatch
            localItem.syncStatus = 'synced'
            localItem.lastSyncedAt = syncedAt
            await db.stock_batches.put(localItem)
        }
    })
}

export function useStockBatches(workspaceId: string | undefined, options: UseStockBatchesOptions = {}) {
    const online = useNetworkStatus()
    const enabled = options.enabled ?? true
    const syncRemote = options.syncRemote ?? true
    const storageId = options.storageId?.trim()
    const storageAccess = useStorageAccess(workspaceId)

    const batches = useProductRead(workspaceId, 'batches',
        async () => {
            if (!enabled || !workspaceId) {
                return []
            }

            const rows = storageId
                ? await productRows(db.stock_batches, workspaceId, { storageId, isDeleted: false },
                    () => db.stock_batches
                    .where('[workspaceId+storageId]')
                    .equals([workspaceId, storageId])
                    .and((row) => !row.isDeleted)
                    .toArray())
                : await productRows(db.stock_batches, workspaceId, { isDeleted: false },
                    () => db.stock_batches
                    .where('workspaceId')
                    .equals(workspaceId)
                    .and((row) => !row.isDeleted)
                    .toArray())

            return rows.filter((row) => canAccessStorage(row.storageId, storageAccess)).sort((left, right) => {
                if (left.productId !== right.productId) {
                    return left.productId.localeCompare(right.productId)
                }

                if (left.storageId !== right.storageId) {
                    return left.storageId.localeCompare(right.storageId)
                }

                return left.batchNumber.localeCompare(right.batchNumber)
            })
        },
        [enabled, storageAccess.signature, storageId, workspaceId]
    )

    useEffect(() => {
        async function fetchFromSupabase() {
            if (!enabled || !syncRemote || !online || !workspaceId) {
                return
            }

            await refreshStockBatchesFromSupabase(workspaceId, { storageId })
        }

        void fetchFromSupabase()
    }, [enabled, online, storageId, syncRemote, workspaceId])

    return useMemo(
        () => toLiveCollection(batches, enabled && Boolean(workspaceId) && batches === undefined),
        [batches, enabled, workspaceId]
    )
}

export interface StockBatchGroup {
    productId: string
    storageId: string
    rows: StockBatch[]
    batchQuantity: number
}

export interface StockBatchGroupPageQuery {
    workspaceId?: string
    page: number
    pageSize: number
    search: string
    /** Product names and SKUs matching the search, used by the offline cache query. */
    searchProductIds: string[]
    /** Storage names matching the search, used by the offline cache query. */
    searchStorageIds: string[]
}

export interface StockBatchGroupPage {
    rows: StockBatchGroup[]
    totalCount: number
    pageCount: number
}

const EMPTY_STOCK_BATCH_GROUP_PAGE: StockBatchGroupPage = {
    rows: [],
    totalCount: 0,
    pageCount: 1,
}

function stockBatchSearchMatches(batch: StockBatch, search: string) {
    if (!search) return true
    const normalized = search.trim().toLocaleLowerCase()
    return batch.batchNumber.toLocaleLowerCase().includes(normalized)
        || (batch.notes || '').toLocaleLowerCase().includes(normalized)
}

async function fetchLocalStockBatchGroupPage(
    query: StockBatchGroupPageQuery,
    access: ReturnType<typeof useStorageAccess>,
): Promise<StockBatchGroupPage> {
    if (!query.workspaceId || access.isReady === false) return EMPTY_STOCK_BATCH_GROUP_PAGE

    const search = query.search.trim()
    const matchingProductIds = new Set(query.searchProductIds)
    const matchingStorageIds = new Set(query.searchStorageIds)
    const offset = (Math.max(1, query.page) - 1) * Math.max(1, query.pageSize)
    const limit = Math.max(1, query.pageSize)
    const selectedGroups: Array<{ productId: string; storageId: string; includeWholeGroup: boolean }> = []
    let totalCount = 0
    let activeGroupKey = ''
    let activeProductId = ''
    let activeStorageId = ''
    let activeGroupMatches = false
    let activeProductMatches = false

    const collectActiveGroup = () => {
        if (!activeGroupKey || !activeGroupMatches) return
        if (totalCount >= offset && selectedGroups.length < limit) {
            selectedGroups.push({
                productId: activeProductId,
                storageId: activeStorageId,
                includeWholeGroup: !search || activeProductMatches || matchingStorageIds.has(activeStorageId),
            })
        }
        totalCount += 1
    }

    await db.stock_batches
        .where('[workspaceId+productId+storageId]')
        .between(
            [query.workspaceId, Dexie.minKey, Dexie.minKey],
            [query.workspaceId, Dexie.maxKey, Dexie.maxKey],
        )
        .each((batch) => {
            if (batch.isDeleted || !canAccessStorage(batch.storageId, access)) return
            const groupKey = `${batch.productId}:${batch.storageId}`
            if (groupKey !== activeGroupKey) {
                collectActiveGroup()
                activeGroupKey = groupKey
                activeProductId = batch.productId
                activeStorageId = batch.storageId
                activeProductMatches = !search || matchingProductIds.has(batch.productId)
                    || matchingStorageIds.has(batch.storageId)
                activeGroupMatches = activeProductMatches || stockBatchSearchMatches(batch, search)
            } else if (!activeGroupMatches && stockBatchSearchMatches(batch, search)) {
                activeGroupMatches = true
            }
        })
    collectActiveGroup()

    const pageCount = Math.max(1, Math.ceil(totalCount / limit))
    if (selectedGroups.length === 0) {
        recordWorkspaceDataFetch(query.workspaceId, 'local', undefined, TABLE_NAME)
        return { ...EMPTY_STOCK_BATCH_GROUP_PAGE, totalCount, pageCount }
    }

    const keys = selectedGroups.map((group) => [query.workspaceId!, group.productId, group.storageId])
    const pageBatches = await db.stock_batches
        .where('[workspaceId+productId+storageId]')
        .anyOf(keys)
        .filter((batch) => !batch.isDeleted && canAccessStorage(batch.storageId, access))
        .toArray()
    const selectedGroupByKey = new Map<string, (typeof selectedGroups)[number]>(selectedGroups.map((group) => [
        `${group.productId}:${group.storageId}`,
        group,
    ] as const))
    const groupedRows = new Map<string, StockBatch[]>()

    for (const batch of pageBatches) {
        const key = `${batch.productId}:${batch.storageId}`
        const selectedGroup = selectedGroupByKey.get(key)
        if (!selectedGroup || (!selectedGroup.includeWholeGroup && !stockBatchSearchMatches(batch, search))) continue
        const rows = groupedRows.get(key) ?? []
        rows.push(batch)
        groupedRows.set(key, rows)
    }

    const rows = selectedGroups.flatMap((group) => {
        const groupRows = (groupedRows.get(`${group.productId}:${group.storageId}`) ?? [])
            .sort((left, right) => left.batchNumber.localeCompare(right.batchNumber) || left.id.localeCompare(right.id))
        if (groupRows.length === 0) return []
        return [{
            productId: group.productId,
            storageId: group.storageId,
            rows: groupRows,
            batchQuantity: groupRows.reduce((total, batch) => total + batch.quantity, 0),
        }]
    })

    recordWorkspaceDataFetch(query.workspaceId, 'local', undefined, TABLE_NAME)
    return { rows, totalCount, pageCount }
}

function normalizeStockBatchPageRow(value: unknown, workspaceId: string): StockBatch | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const row = toCamelCase(value as Record<string, unknown>) as Record<string, unknown>
    const quantity = Number(row.quantity)
    const price = Number(row.price)
    const costPrice = Number(row.costPrice)
    const createdAt = typeof row.createdAt === 'string' ? row.createdAt : ''
    const updatedAt = typeof row.updatedAt === 'string' ? row.updatedAt : ''
    if (
        typeof row.id !== 'string'
        || row.workspaceId !== workspaceId
        || typeof row.productId !== 'string'
        || typeof row.storageId !== 'string'
        || typeof row.batchNumber !== 'string'
        || !Number.isFinite(quantity) || quantity <= 0
        || !Number.isFinite(price) || price < 0
        || !Number.isFinite(costPrice) || costPrice < 0
        || !createdAt || Number.isNaN(Date.parse(createdAt))
        || !updatedAt || Number.isNaN(Date.parse(updatedAt))
        || row.isDeleted === true
    ) return null

    return {
        ...row,
        id: row.id,
        workspaceId,
        productId: row.productId,
        storageId: row.storageId,
        batchNumber: row.batchNumber,
        quantity,
        price,
        costPrice,
        currency: normalizeCurrencyCode(row.currency),
        createdAt,
        updatedAt,
        isDeleted: false,
        syncStatus: 'synced',
        lastSyncedAt: new Date().toISOString(),
    } as StockBatch
}

export async function fetchStockBatchesForPositionsFromSupabase(
    workspaceId: string,
    productIds: readonly string[],
    storageIds: readonly string[],
): Promise<StockBatch[]> {
    const products = [...new Set(productIds.filter(Boolean))]
    const storages = [...new Set(storageIds.filter(Boolean))]
    if (!workspaceId || products.length === 0 || storages.length === 0) return []
    if (!isOnline(workspaceId)) throw new Error(i18n.t('inventory.errors.onlineRequired'))

    const client = getSupabaseClientForTable(TABLE_NAME)
    const productChunks = Array.from(
        { length: Math.ceil(products.length / 200) },
        (_, index) => products.slice(index * 200, (index + 1) * 200),
    )
    const rowsByProductChunk = await mapConcurrent(productChunks, STOCK_BATCH_POSITION_FETCH_CONCURRENCY, async (productChunk) => {
        const rows: StockBatch[] = []
        for (let from = 0; ; from += STOCK_BATCH_FETCH_PAGE_SIZE) {
            const { data, error } = await runSupabaseAction('stockBatches.positions.fetch', () => client
                .from(TABLE_NAME)
                .select('*')
                .eq('workspace_id', workspaceId)
                .eq('is_deleted', false)
                .in('product_id', productChunk)
                .in('storage_id', storages)
                .order('id', { ascending: true })
                .range(from, from + STOCK_BATCH_FETCH_PAGE_SIZE - 1))
            if (error || !data) throw normalizeSupabaseActionError(error ?? new Error('Stock batch data is unavailable.'))
            for (const value of data as Record<string, unknown>[]) {
                const batch = normalizeStockBatchPageRow(value, workspaceId)
                if (batch && productChunk.includes(batch.productId) && storages.includes(batch.storageId)) rows.push(batch)
            }
            if (data.length < STOCK_BATCH_FETCH_PAGE_SIZE) break
        }
        return rows
    })
    return rowsByProductChunk.flat()
}

/** Refreshes only the batch positions that changed remotely, preserving local pending/conflicting rows. */
export async function refreshStockBatchesForPositionsFromSupabase(
    workspaceId: string,
    positions: readonly StockPosition[],
): Promise<void> {
    const uniquePositions = [...new Map(
        positions
            .filter((position) => position.productId && position.storageId)
            .map((position) => [stockPositionKey(position), position] as const),
    ).values()]
    if (!workspaceId || uniquePositions.length === 0 || isLocalWorkspaceMode(workspaceId) || !isOnline(workspaceId)
        || !await canReconcileCloudWorkspaceData(workspaceId)) return

    // Query by storage to keep each request exact; productIds and storageIds
    // are combined as an IN pair by the existing paged fetcher.
    const positionsByStorage = new Map<string, StockPosition[]>()
    for (const position of uniquePositions) {
        positionsByStorage.set(position.storageId, [...(positionsByStorage.get(position.storageId) ?? []), position])
    }
    const remoteGroups = await Promise.all([...positionsByStorage].map(([storageId, storagePositions]) =>
        fetchStockBatchesForPositionsFromSupabase(
            workspaceId,
            storagePositions.map((position) => position.productId),
            [storageId],
        ),
    ))
    if (!await canReconcileCloudWorkspaceData(workspaceId)) return
    const remoteByPosition = new Map<string, StockBatch[]>()
    for (const batch of remoteGroups.flat()) {
        const key = stockPositionKey(batch)
        remoteByPosition.set(key, [...(remoteByPosition.get(key) ?? []), batch])
    }

    const fetchedAt = new Date().toISOString()
    await withoutStockBatchChangeEvents(() => db.transaction('rw', db.stock_batches, async () => {
        for (const position of uniquePositions) {
            const key = stockPositionKey(position)
            const localRows = await db.stock_batches
                .where('[productId+storageId]')
                .equals([position.productId, position.storageId])
                .and((row) => row.workspaceId === workspaceId)
                .toArray()
            const remoteRows = remoteByPosition.get(key) ?? []
            const remoteIds = new Set(remoteRows.map((row) => row.id))
            const staleIds = localRows
                .filter((row) => row.syncStatus === 'synced' && !remoteIds.has(row.id))
                .map((row) => row.id)
            if (staleIds.length > 0) await db.stock_batches.bulkDelete(staleIds)

            const localById = new Map(localRows.map((row) => [row.id, row] as const))
            const cacheRows = remoteRows.filter((remoteRow) => {
                const localRow = localById.get(remoteRow.id)
                if (localRow?.syncStatus === 'pending' || localRow?.syncStatus === 'conflict') return false
                const localUpdatedAt = Date.parse(localRow?.updatedAt ?? '')
                const remoteUpdatedAt = Date.parse(remoteRow.updatedAt)
                return !(localRow && Number.isFinite(localUpdatedAt) && Number.isFinite(remoteUpdatedAt)
                    && localUpdatedAt > remoteUpdatedAt)
            }).map((row) => ({ ...row, syncStatus: 'synced' as const, lastSyncedAt: fetchedAt }))
            if (cacheRows.length > 0) await db.stock_batches.bulkPut(cacheRows)
        }
    }))
}

export async function cacheRemoteStockBatches(rows: readonly StockBatch[]) {
    if (rows.length === 0) return
    const fetchedAt = new Date().toISOString()
    await withoutStockBatchChangeEvents(() => db.transaction('rw', db.stock_batches, async () => {
        const existingRows = await db.stock_batches.bulkGet(rows.map((batch) => batch.id))
        const cacheRows = rows.flatMap((batch, index) => {
            const existing = existingRows[index]
            if (existing?.syncStatus === 'pending' || existing?.syncStatus === 'conflict') return []
            const existingUpdatedAt = Date.parse(existing?.updatedAt || '')
            const remoteUpdatedAt = Date.parse(batch.updatedAt || '')
            if (existing && Number.isFinite(existingUpdatedAt) && Number.isFinite(remoteUpdatedAt)
                && remoteUpdatedAt <= existingUpdatedAt) return []
            return [{ ...batch, syncStatus: 'synced' as const, lastSyncedAt: fetchedAt }]
        })
        if (cacheRows.length > 0) await db.stock_batches.bulkPut(cacheRows)
    }))
}

async function fetchRemoteStockBatchGroupPage(
    query: StockBatchGroupPageQuery,
    access: ReturnType<typeof useStorageAccess>,
    signal?: AbortSignal,
): Promise<StockBatchGroupPage> {
    if (!query.workspaceId) return EMPTY_STOCK_BATCH_GROUP_PAGE
    const response = await runSupabaseAction('stockBatches.listGroupPage', () => {
        const request = getSupabaseClientForTable(TABLE_NAME).rpc('get_stock_batch_groups_page', {
            p_workspace_id: query.workspaceId,
            p_page: Math.max(1, Math.floor(query.page)),
            p_page_size: Math.max(1, Math.floor(query.pageSize)),
            p_search: query.search.trim() || null,
            p_excluded_storage_ids: access.isAdmin ? [] : Array.from(access.excludedStorageIds),
        })
        return signal ? request.abortSignal(signal) : request
    })
    if (response.error) throw normalizeSupabaseActionError(response.error)
    if (signal?.aborted) throw signal.reason ?? new Error('Stock batch request cancelled.')
    if (!response.data || typeof response.data !== 'object' || Array.isArray(response.data)) {
        throw new Error('Invalid stock batch page response.')
    }

    const payload = response.data as Record<string, unknown>
    if (!Array.isArray(payload.rows)) throw new Error('Invalid stock batch groups.')
    const totalCount = Number(payload.total_count)
    if (!Number.isInteger(totalCount) || totalCount < 0) throw new Error('Invalid stock batch count.')
    const rows = payload.rows.map((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null
        const group = value as Record<string, unknown>
        if (typeof group.product_id !== 'string' || typeof group.storage_id !== 'string' || !Array.isArray(group.rows)) return null
        const batches = group.rows.map((batch) => normalizeStockBatchPageRow(batch, query.workspaceId!))
        if (batches.some((batch) => batch === null)) return null
        const normalizedBatches = batches as StockBatch[]
        return {
            productId: group.product_id,
            storageId: group.storage_id,
            rows: normalizedBatches,
            batchQuantity: Number(group.batch_quantity),
        } satisfies StockBatchGroup
    })
    if (rows.some((group) => group === null || !Number.isFinite(group.batchQuantity))) {
        throw new Error('Invalid stock batch group record.')
    }
    const page = {
        rows: rows as StockBatchGroup[],
        totalCount,
        pageCount: Math.max(1, Math.ceil(totalCount / Math.max(1, query.pageSize))),
    }
    await cacheRemoteStockBatches(page.rows.flatMap((group) => group.rows))
    recordWorkspaceDataFetch(query.workspaceId, 'supabase', undefined, TABLE_NAME)
    return page
}

export function useStockBatchGroupPage(
    query: StockBatchGroupPageQuery,
    enabled = true,
    onlineOverride?: boolean,
) {
    const access = useStorageAccess(query.workspaceId)
    const online = onlineOverride ?? isOnline(query.workspaceId)
    const sourceMode = query.workspaceId && online && !usesLocalStockExecution(query.workspaceId)
        ? 'remote'
        : 'local'
    const viewer = {
        userId: getActiveBusinessUserId(),
        role: getActiveBusinessUserRole(),
        storageScope: access.signature,
    }
    const sqlite = !!localProductWorkspace(query.workspaceId)
    const useQuerySource = sqlite || sourceMode === 'remote'
    const remoteQuery = useQuery({
        ...(sqlite ? { networkMode: 'always' as const } : {}),
        queryKey: queryKeys.stockBatches.groupPage(query, sourceMode, viewer),
        queryFn: ({ signal }) => sqlite ? sqliteBatchPage(query, access) : fetchRemoteStockBatchGroupPage(query, access, signal),
        enabled: enabled && useQuerySource && Boolean(query.workspaceId) && access.isReady !== false,
        placeholderData: undefined,
    })
    const localPage = useLiveQuery(
        () => enabled && !sqlite && sourceMode === 'local'
            ? fetchLocalStockBatchGroupPage(query, access)
            : Promise.resolve(undefined),
        [
            sqlite, access.signature,
            enabled,
            query.page,
            query.pageSize,
            query.search,
            query.searchProductIds.join('|'),
            query.searchStorageIds.join('|'),
            query.workspaceId,
            sourceMode,
        ],
    )

    return {
        data: useQuerySource ? remoteQuery.data : localPage,
        error: useQuerySource ? remoteQuery.error : null,
        isPending: useQuerySource
            ? remoteQuery.isPending
            : enabled && sourceMode === 'local' && localPage === undefined,
        isFetching: useQuerySource ? remoteQuery.isFetching : false,
        sourceMode,
    }
}

export function useStockBatchPagesChanged(workspaceId?: string) {
    const queryClient = useQueryClient()
    useEffect(() => {
        if (!workspaceId || typeof window === 'undefined') return
        const handleChanged = (event: Event) => {
            const changedWorkspaceIds = (event as CustomEvent<{ workspaceIds?: string[] }>).detail?.workspaceIds
            if (!changedWorkspaceIds?.includes(workspaceId)) return
            void queryClient.invalidateQueries({ queryKey: queryKeys.stockBatches.all(workspaceId) })
            void queryClient.invalidateQueries({ queryKey: queryKeys.stockReservations.all(workspaceId) })
        }
        window.addEventListener(STOCK_BATCHES_CHANGED_EVENT, handleChanged)
        return () => window.removeEventListener(STOCK_BATCHES_CHANGED_EVENT, handleChanged)
    }, [queryClient, workspaceId])
}

export function useBatchAwareInventoryProducts(workspaceId: string | undefined, options: UseStockBatchesOptions = {}) {
    const inventoryProducts = useInventoryProducts(workspaceId, options)
    const stockBatches = useStockBatches(workspaceId, options)

    return useMemo(() => {
        const batchRowsByPosition = new Map<string, StockBatch[]>()

        for (const batch of stockBatches) {
            const positionKey = `${batch.productId}:${batch.storageId}`
            const existing = batchRowsByPosition.get(positionKey) ?? []
            existing.push(batch)
            batchRowsByPosition.set(positionKey, existing)
        }

        return inventoryProducts.map((product) => {
            const positionKey = `${product.id}:${product.storageId}`
            const batchRows = batchRowsByPosition.get(positionKey) ?? []
            const sortedBatchRows = sortBatchesForConsumption(batchRows)

            if (sortedBatchRows.length === 0) {
                return {
                    ...product,
                    basePrice: product.price,
                    baseCostPrice: product.costPrice,
                    baseCurrency: product.currency,
                    stockBatches: [],
                    hasBatches: false,
                    batchCount: 0,
                    nextBatchNumber: null,
                    nextBatchExpiryDate: null,
                    nextBatchQuantity: null
                } satisfies BatchAwareInventoryProduct
            }

            const nextBatch = sortedBatchRows[0]
            const sellableQuantity = getSellableQuantity(product.inventoryQuantity, sortedBatchRows)
            
            const effectivePrice = nextBatch?.price ?? product.price
            const effectiveCostPrice = nextBatch?.costPrice ?? product.costPrice
            const effectiveCurrency = nextBatch?.currency ?? product.currency

            return {
                ...product,
                basePrice: product.price,
                baseCostPrice: product.costPrice,
                baseCurrency: product.currency,
                stockBatches: sortedBatchRows,
                price: effectivePrice,
                costPrice: effectiveCostPrice,
                currency: effectiveCurrency,
                inventoryQuantity: sellableQuantity,
                quantity: sellableQuantity,
                hasBatches: true,
                batchCount: sortedBatchRows.length,
                nextBatchNumber: nextBatch?.batchNumber ?? null,
                nextBatchExpiryDate: nextBatch?.expiryDate ?? null,
                nextBatchQuantity: nextBatch?.quantity ?? null,
                nextBatchPrice: effectivePrice,
                nextBatchCostPrice: effectiveCostPrice,
                nextBatchCurrency: effectiveCurrency
            } satisfies BatchAwareInventoryProduct
        })
    }, [inventoryProducts, stockBatches])
}

export function useStockBatchesForProduct(productId: string | undefined) {
    const storageAccess = useStorageAccess(undefined)
    const batches = useProductRead(undefined, 'product-batches',
        async () => {
            if (!productId) {
                return []
            }

            const rows = await productRows(db.stock_batches, undefined, { productId, isDeleted: false },
                () => db.stock_batches
                .where('productId')
                .equals(productId)
                .and((row) => !row.isDeleted)
                .toArray())

            return rows
                .filter((row) => canAccessStorage(row.storageId, storageAccess))
                .sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime())
        },
        [productId, storageAccess.signature]
    )

    return batches ?? []
}
