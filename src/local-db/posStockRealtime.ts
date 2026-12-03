import { useEffect } from 'react'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { isOnline } from '@/lib/network'
import { isSupabaseConfigured, supabase } from '@/auth/supabase'
import { queryClient } from '@/query/queryClient'
import { queryKeys } from '@/query/queryKeys'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'
import { fetchInventoryWorkspaceFromSupabase, hydrateInventoryProductStoragesFromSupabase } from './inventory'
import { refreshStockBatchesForPositionsFromSupabase, refreshStockBatchesFromSupabase } from './stockBatches'
import { stockPositionKey, type StockPosition } from './stockReservationData'

type RealtimePayload = { new: unknown }
type StockTable = 'inventory' | 'stock_batches'

function readPosition(payload: RealtimePayload, workspaceId: string): StockPosition | null {
    if (!payload.new || typeof payload.new !== 'object') return null
    const row = payload.new as Record<string, unknown>
    if (row.workspace_id !== workspaceId
        || typeof row.product_id !== 'string'
        || typeof row.storage_id !== 'string') return null
    return { productId: row.product_id, storageId: row.storage_id }
}

/** Keeps the POS Dexie catalog aligned with stock changes made by other clients. */
export function usePosStockRealtime(
    workspaceId: string | undefined,
    storageIds: readonly string[],
    enabled = true,
    reconcileAllStorages = false,
) {
    const online = useNetworkStatus()
    const storageIdKey = [...new Set(storageIds.filter(Boolean))].sort().join('|')

    useEffect(() => {
        const activeStorageIds = storageIdKey.split('|').filter(Boolean)
        if (!enabled || !online || !workspaceId || activeStorageIds.length === 0
            || !isSupabaseConfigured || isLocalWorkspaceMode(workspaceId)) return

        let disposed = false
        let subscribedOnce = false
        let flushTimer: ReturnType<typeof setTimeout> | undefined
        let refreshQueue = Promise.resolve()
        let workspaceRefresh: Promise<void> | null = null
        const pendingInventory = new Map<string, StockPosition>()
        const pendingBatches = new Map<string, StockPosition>()
        const activeStorageIdSet = new Set(activeStorageIds)

        const invalidateLiveAvailability = async () => {
            await queryClient.invalidateQueries({ queryKey: queryKeys.stockReservations.all(workspaceId) })
        }

        const reconcileWorkspace = () => {
            if (workspaceRefresh) return workspaceRefresh
            workspaceRefresh = (async () => {
                const refreshScopes: Array<string | undefined> = reconcileAllStorages ? [undefined] : activeStorageIds
                const refreshed = await Promise.all(refreshScopes.map(async (storageId) => {
                    const options = storageId ? { storageId } : undefined
                    const [inventoryRefreshed, batchesRefreshed] = await Promise.all([
                        fetchInventoryWorkspaceFromSupabase(workspaceId, options),
                        refreshStockBatchesFromSupabase(workspaceId, options),
                    ])
                    return inventoryRefreshed && batchesRefreshed
                }))
                if (refreshed.some((result) => !result)) {
                    throw new Error('POS stock reconciliation did not complete.')
                }
                if (!disposed) await invalidateLiveAvailability()
            })().catch((error) => {
                console.warn('[POS] Failed to reconcile stock after a Realtime reconnect:', error)
            }).finally(() => {
                workspaceRefresh = null
            })
            return workspaceRefresh
        }

        const flushPositions = () => {
            flushTimer = undefined
            const inventoryPositions = [...pendingInventory.values()]
            const batchPositions = [...pendingBatches.values()]
            pendingInventory.clear()
            pendingBatches.clear()
            if (inventoryPositions.length === 0 && batchPositions.length === 0) return

            refreshQueue = refreshQueue.catch(() => undefined).then(async () => {
                if (disposed || !isOnline(workspaceId)) return

                const storageIdsByProduct = new Map<string, Set<string>>()
                for (const position of inventoryPositions) {
                    const storageIds = storageIdsByProduct.get(position.productId) ?? new Set<string>()
                    storageIds.add(position.storageId)
                    storageIdsByProduct.set(position.productId, storageIds)
                }

                await Promise.all([
                    ...[...storageIdsByProduct].map(([productId, storageIds]) =>
                        hydrateInventoryProductStoragesFromSupabase(workspaceId, productId, [...storageIds]),
                    ),
                    batchPositions.length > 0
                        ? refreshStockBatchesForPositionsFromSupabase(workspaceId, batchPositions)
                        : Promise.resolve(),
                ])
                if (!disposed) await invalidateLiveAvailability()
            }).catch((error) => {
                console.warn('[POS] Failed to refresh a changed stock position:', error)
            })
        }

        const enqueuePosition = (payload: RealtimePayload, table: StockTable) => {
            const position = readPosition(payload, workspaceId)
            if (!position || !activeStorageIdSet.has(position.storageId)) return
            const target = table === 'inventory' ? pendingInventory : pendingBatches
            target.set(stockPositionKey(position), position)
            if (flushTimer) clearTimeout(flushTimer)
            flushTimer = setTimeout(flushPositions, 120)
        }

        let channel = supabase.channel(`pos-stock-${workspaceId}`)
        for (const storageId of activeStorageIds) {
            for (const table of ['inventory', 'stock_batches'] as const) {
                for (const event of ['INSERT', 'UPDATE'] as const) {
                    channel = channel.on('postgres_changes', {
                        event,
                        schema: 'public',
                        table,
                        filter: `storage_id=eq.${storageId}`,
                    }, (payload) => enqueuePosition(payload, table))
                }
            }
        }
        channel = channel.subscribe((status) => {
                if (status === 'SUBSCRIBED') {
                    void reconcileWorkspace()
                    subscribedOnce = true
                    return
                }
                if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
                    console.warn(`[POS] Stock Realtime subscription: ${status}`)
                }
            })

        const refreshWhenVisible = () => {
            if (subscribedOnce && document.visibilityState === 'visible') void reconcileWorkspace()
        }
        document.addEventListener('visibilitychange', refreshWhenVisible)
        window.addEventListener('focus', refreshWhenVisible)

        return () => {
            disposed = true
            if (flushTimer) clearTimeout(flushTimer)
            document.removeEventListener('visibilitychange', refreshWhenVisible)
            window.removeEventListener('focus', refreshWhenVisible)
            void supabase.removeChannel(channel)
        }
    }, [enabled, online, reconcileAllStorages, storageIdKey, workspaceId])
}
