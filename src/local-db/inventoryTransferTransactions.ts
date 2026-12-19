import { productRows, useProductRead } from '@/local-db/productSqlite'
import { useQuery } from '@tanstack/react-query'

import { QUANTITY_EPSILON, isPositiveQuantity, roundQuantity } from '@/lib/quantity'
import { generateId, toCamelCase, toSnakeCase } from '@/lib/utils'
import { getActiveBusinessUserId, isOnline } from '@/lib/network'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'
import i18n from '@/i18n/config'
import { getSupabaseClientForTable } from '@/lib/supabaseSchema'
import { normalizeSupabaseActionError, runSupabaseAction } from '@/lib/supabaseRequest'
import { queryClient } from '@/query/queryClient'
import { queryKeys } from '@/query/queryKeys'
import { currentStockOperation } from './offlineStockContext'
import { hasPendingOfflineStockOperations } from './offlineStockOperations'

import { db } from './database'
import { assertCurrentUserCanAccessStorage, canAccessStorage, useStorageAccess } from './storagePermissions'
import type {
    InventoryTransferBatchAllocation,
    InventoryTransferTransaction,
    InventoryTransferTransactionType
} from './models'

// Offline transfer activity remains local; online Cloud and Hybrid writes are server-confirmed.
export interface InventoryTransferTransactionInput {
    id?: string
    productId: string
    sourceStorageId: string
    destinationStorageId: string
    quantity: number
    batchAllocations?: InventoryTransferBatchAllocation[] | null
    transferType: InventoryTransferTransactionType
    reorderRuleId?: string | null
    sourceWorkspaceId?: string | null
    destinationWorkspaceId?: string | null
    sourceWorkspaceName?: string | null
    destinationWorkspaceName?: string | null
    sourceStorageName?: string | null
    destinationStorageName?: string | null
}

function normalizeTransactionInput(input: InventoryTransferTransactionInput) {
    const productId = input.productId.trim()
    const sourceStorageId = input.sourceStorageId.trim()
    const destinationStorageId = input.destinationStorageId.trim()
    const quantity = Number(input.quantity)
    const batchAllocations = input.batchAllocations?.map((allocation) => ({
        ...allocation,
        sourceBatchId: allocation.sourceBatchId.trim(),
        destinationBatchId: allocation.destinationBatchId.trim(),
        batchNumber: allocation.batchNumber.trim(),
        quantity: roundQuantity(Number(allocation.quantity))
    })) ?? null
    const transferType = input.transferType
    const reorderRuleId = input.reorderRuleId?.trim() || null
    const sourceWorkspaceId = input.sourceWorkspaceId?.trim() || null
    const destinationWorkspaceId = input.destinationWorkspaceId?.trim() || null
    const sourceWorkspaceName = input.sourceWorkspaceName?.trim() || null
    const destinationWorkspaceName = input.destinationWorkspaceName?.trim() || null
    const sourceStorageName = input.sourceStorageName?.trim() || null
    const destinationStorageName = input.destinationStorageName?.trim() || null

    if (!productId) {
        throw new Error('Product is required')
    }

    if (!sourceStorageId) {
        throw new Error('Source storage is required')
    }

    if (!destinationStorageId) {
        throw new Error('Destination storage is required')
    }

    if (sourceStorageId === destinationStorageId) {
        throw new Error('Source and destination storages must be different')
    }

    if (!isPositiveQuantity(quantity)) {
        throw new Error('Transfer quantity must be greater than zero')
    }

    if (transferType !== 'manual' && transferType !== 'automation') {
        throw new Error('Transfer type is invalid')
    }

    for (const allocation of batchAllocations ?? []) {
        if (!allocation.sourceBatchId || !allocation.destinationBatchId || !allocation.batchNumber) {
            throw new Error('Batch allocation is incomplete')
        }

        if (!isPositiveQuantity(allocation.quantity)) {
            throw new Error('Batch allocation quantity must be greater than zero')
        }
    }

    const allocatedQuantity = (batchAllocations ?? []).reduce(
        (sum, allocation) => sum + allocation.quantity,
        0
    )
    if (allocatedQuantity - quantity > QUANTITY_EPSILON) {
        throw new Error('Batch allocation quantity exceeds transfer quantity')
    }

    return {
        productId,
        sourceStorageId,
        destinationStorageId,
        quantity: roundQuantity(quantity),
        batchAllocations,
        transferType,
        reorderRuleId,
        sourceWorkspaceId,
        destinationWorkspaceId,
        sourceWorkspaceName,
        destinationWorkspaceName,
        sourceStorageName,
        destinationStorageName
    }
}

export async function createInventoryTransferTransactions(
    workspaceId: string,
    inputs: InventoryTransferTransactionInput[],
    options?: {
        timestamp?: string
    }
) {
    if (inputs.length === 0) {
        return [] as InventoryTransferTransaction[]
    }

    await Promise.all(inputs.flatMap((input) => [
        assertCurrentUserCanAccessStorage(workspaceId, input.sourceStorageId),
        assertCurrentUserCanAccessStorage(workspaceId, input.destinationStorageId)
    ]))

    const timestamp = options?.timestamp || new Date().toISOString()
    const transactions = inputs.map((input) => {
        const normalized = normalizeTransactionInput(input)

        return {
            id: input.id || generateId(),
            workspaceId,
            ...normalized,
            createdAt: timestamp,
            updatedAt: timestamp,
            version: 1,
            isDeleted: false,
            syncStatus: 'synced',
            lastSyncedAt: timestamp
        } satisfies InventoryTransferTransaction
    })

    if (!isLocalWorkspaceMode(workspaceId) && isOnline(workspaceId) && currentStockOperation(workspaceId)) {
        throw new Error(i18n.t('inventory.offline.dependencyPending'))
    }

    if (!isLocalWorkspaceMode(workspaceId) && isOnline(workspaceId)) {
        if (await hasPendingOfflineStockOperations(workspaceId)) {
            throw new Error(i18n.t('inventory.offline.dependencyPending'))
        }
        const client = getSupabaseClientForTable('inventory_transfer_transactions')
        const remoteRows = transactions.map((transaction) => toSnakeCase({
            id: transaction.id,
            workspaceId: transaction.workspaceId,
            productId: transaction.productId,
            sourceStorageId: transaction.sourceStorageId,
            destinationStorageId: transaction.destinationStorageId,
            quantity: transaction.quantity,
            batchAllocations: transaction.batchAllocations,
            transferType: transaction.transferType,
            reorderRuleId: transaction.reorderRuleId,
            sourceWorkspaceId: transaction.sourceWorkspaceId,
            destinationWorkspaceId: transaction.destinationWorkspaceId,
            sourceWorkspaceName: transaction.sourceWorkspaceName,
            destinationWorkspaceName: transaction.destinationWorkspaceName,
            sourceStorageName: transaction.sourceStorageName,
            destinationStorageName: transaction.destinationStorageName,
            createdAt: transaction.createdAt,
            updatedAt: transaction.updatedAt,
            version: transaction.version,
            isDeleted: transaction.isDeleted,
        }))
        const { data, error } = await runSupabaseAction('inventoryTransferActivity.create', () =>
            client.from('inventory_transfer_transactions').insert(remoteRows).select('*')
        )
        if (error) throw error
        if (!Array.isArray(data) || data.length !== transactions.length) {
            throw new Error(i18n.t('inventory.errors.authoritativeResultMissing'))
        }
        const confirmed = data.map((row) => ({
            ...(toCamelCase(row as Record<string, unknown>) as unknown as InventoryTransferTransaction),
            syncStatus: 'synced' as const,
            lastSyncedAt: new Date().toISOString(),
        }))
        try {
            await db.inventory_transfer_transactions.bulkPut(confirmed)
        } catch (cacheError) {
            console.error('[InventoryTransfer] Server activity was created but its local cache update failed:', cacheError)
        }
        void queryClient.invalidateQueries({ queryKey: queryKeys.inventoryTransferTransactions.all(workspaceId) })
        return confirmed
    }

    await db.inventory_transfer_transactions.bulkPut(transactions)
    return transactions
}

async function fetchAuthoritativeTransferTransactions(workspaceId: string, signal?: AbortSignal) {
    const client = getSupabaseClientForTable('inventory_transfer_transactions')
    const pageSize = 1000
    const remoteRows: InventoryTransferTransaction[] = []

    for (let from = 0; ; from += pageSize) {
        const response = await runSupabaseAction('inventoryTransferActivity.list', () => {
            const request = client.from('inventory_transfer_transactions')
                .select('*')
                .eq('workspace_id', workspaceId)
                .eq('is_deleted', false)
                .order('created_at', { ascending: false })
                .order('id', { ascending: false })
                .range(from, from + pageSize - 1)
            return signal ? request.abortSignal(signal) : request
        })
        if (response.error) throw normalizeSupabaseActionError(response.error)
        if (!Array.isArray(response.data)) throw new Error(i18n.t('inventory.errors.authoritativeReadFailed'))

        const pageRows = response.data.map((row) =>
            toCamelCase(row as Record<string, unknown>) as unknown as InventoryTransferTransaction
        )
        if (pageRows.some((row) => row.workspaceId !== workspaceId || !row.id || !row.productId
            || !row.sourceStorageId || !row.destinationStorageId || !isPositiveQuantity(Number(row.quantity)))) {
            throw new Error(i18n.t('inventory.errors.authoritativeResultMissing'))
        }
        const fetchedAt = new Date().toISOString()
        remoteRows.push(...pageRows.map((row) => ({
            ...row,
            syncStatus: 'synced' as const,
            lastSyncedAt: fetchedAt,
        })))
        if (response.data.length < pageSize) break
    }

    const remoteIds = new Set(remoteRows.map((row) => row.id))
    await db.transaction('rw', db.inventory_transfer_transactions, async () => {
        const localRows = await db.inventory_transfer_transactions.where('workspaceId').equals(workspaceId).toArray()
        for (const local of localRows) {
            if (!remoteIds.has(local.id) && local.syncStatus === 'synced') {
                await db.inventory_transfer_transactions.delete(local.id)
            }
        }
        for (const remote of remoteRows) {
            const local = localRows.find((row) => row.id === remote.id)
            if (local?.syncStatus === 'pending' || local?.syncStatus === 'conflict') continue
            await db.inventory_transfer_transactions.put({ ...remote, lastSyncedAt: new Date().toISOString() })
        }
    })

    return remoteRows
}

export function useInventoryTransferTransactions(workspaceId: string | undefined) {
    const storageAccess = useStorageAccess(workspaceId)
    const networkOnline = useNetworkStatus()
    const userId = getActiveBusinessUserId()
    const useRemoteSource = !!workspaceId && !isLocalWorkspaceMode(workspaceId)
        && networkOnline && isOnline(workspaceId)
    const localTransactions = useProductRead(workspaceId, 'transfers',
        async () => {
            if (!workspaceId) {
                return []
            }

            const rows = await productRows(db.inventory_transfer_transactions, workspaceId, { isDeleted: false },
                () => db.inventory_transfer_transactions
                .where('workspaceId')
                .equals(workspaceId)
                .and((row) => !row.isDeleted)
                .toArray())

            return rows
                .filter((row) => (
                    canAccessStorage(row.sourceStorageId, storageAccess)
                    && canAccessStorage(row.destinationStorageId, storageAccess)
                ))
                .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime())
        },
        [storageAccess.signature, workspaceId]
    )
    const remoteTransactions = useQuery({
        queryKey: queryKeys.inventoryTransferTransactions.list(workspaceId, userId, storageAccess.signature),
        queryFn: ({ signal }) => fetchAuthoritativeTransferTransactions(workspaceId!, signal),
        enabled: useRemoteSource && storageAccess.isReady,
        staleTime: 0,
    })

    if (useRemoteSource) {
        return storageAccess.isReady
            ? (remoteTransactions.data ?? []).filter((row) => (
                canAccessStorage(row.sourceStorageId, storageAccess)
                && canAccessStorage(row.destinationStorageId, storageAccess)
            ))
            : []
    }

    return localTransactions ?? []
}
