import { useEffect, useState } from 'react'

import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import {
  OFFLINE_PRODUCT_CACHE_SETTING_CHANGED_EVENT,
  isOfflineProductCacheEnabled,
} from '@/workspace/offlineProductCacheSettings'
import {
  ensureHybridProductCacheHydrated,
  getHybridProductCacheStatus,
  HYBRID_PRODUCT_CACHE_STATUS_CHANGED_EVENT,
  registerHybridProductDataConsumer,
  type HybridProductCacheStatus,
} from './hybridProductCache'
import { isHybridWorkspaceMode } from '@/workspace/workspaceMode'

export { manuallySynchronizeHybridProductCache } from './hybridProductCache'

const DISABLED_STATUS: HybridProductCacheStatus = { state: 'disabled', lastSyncedAt: null }

/** Mark a mounted product workflow as an active cache consumer. Reuse this
 * hook in applicable product workflows so cache refresh stays scoped to pages
 * where the product data is needed.
 */
export function useHybridProductDataConsumer(
  workspaceId: string | undefined,
  isHybridMode: boolean,
  active = true,
) {
  const online = useNetworkStatus()
  const [enabled, setEnabled] = useState(() => isOfflineProductCacheEnabled(workspaceId))
  const [hasOfflineSnapshot, setHasOfflineSnapshot] = useState<boolean | null>(null)

  useEffect(() => {
    setEnabled(isOfflineProductCacheEnabled(workspaceId))
    if (!workspaceId || typeof window === 'undefined') return
    const update = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string; enabled?: boolean }>).detail
      if (detail?.workspaceId === workspaceId && typeof detail.enabled === 'boolean') {
        setEnabled(detail.enabled)
      }
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === `atlas_offline_product_cache:${workspaceId}`) {
        setEnabled(isOfflineProductCacheEnabled(workspaceId))
      }
    }
    window.addEventListener(OFFLINE_PRODUCT_CACHE_SETTING_CHANGED_EVENT, update)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(OFFLINE_PRODUCT_CACHE_SETTING_CHANGED_EVENT, update)
      window.removeEventListener('storage', onStorage)
    }
  }, [workspaceId])

  useEffect(() => {
    if (!workspaceId || !isHybridMode || !enabled || !active) return
    let cancelled = false
    let release: () => void = () => {}
    let retryTimer: number | null = null
    let attempts = 0
    const registerWhenModeIsReady = () => {
      if (cancelled) return
      if (isHybridWorkspaceMode(workspaceId)) {
        release = registerHybridProductDataConsumer(workspaceId, online)
        return
      }
      // WorkspaceContext exposes the authoritative mode before its passive
      // effect writes the same mode snapshot used by persistence guards. Wait
      // briefly for that write so the first selling screen does not miss its
      // initial cache sync on app/workspace startup.
      if (attempts < 20) {
        attempts += 1
        retryTimer = window.setTimeout(registerWhenModeIsReady, 25)
      }
    }
    registerWhenModeIsReady()
    return () => {
      cancelled = true
      if (retryTimer !== null) window.clearTimeout(retryTimer)
      release()
    }
  }, [active, enabled, isHybridMode, online, workspaceId])

  useEffect(() => {
    if (!workspaceId || !isHybridMode || !enabled || !active || online) {
      setHasOfflineSnapshot(null)
      return
    }
    let cancelled = false
    setHasOfflineSnapshot(null)
    void ensureHybridProductCacheHydrated(workspaceId).then((available) => {
      if (!cancelled) setHasOfflineSnapshot(available)
    }).catch((error) => {
      console.error('[HybridProductCache] Offline product data is not available:', error)
      if (!cancelled) setHasOfflineSnapshot(false)
    })
    return () => { cancelled = true }
  }, [active, enabled, isHybridMode, online, workspaceId])

  return {
    enabled: isHybridMode && enabled,
    online,
    hasOfflineSnapshot,
  }
}

export function useHybridProductCacheStatus(
  workspaceId: string | undefined,
  isHybridMode: boolean,
  online: boolean,
) {
  const [status, setStatus] = useState<HybridProductCacheStatus>(DISABLED_STATUS)

  useEffect(() => {
    if (!workspaceId || !isHybridMode) {
      setStatus(DISABLED_STATUS)
      return
    }

    let cancelled = false
    let requestSequence = 0
    const refresh = () => {
      const requestId = ++requestSequence
      if (!isOfflineProductCacheEnabled(workspaceId)) {
        setStatus(DISABLED_STATUS)
        return
      }
      void getHybridProductCacheStatus(workspaceId, { enabled: true, online }).then((next) => {
        if (!cancelled && requestId === requestSequence) setStatus(next)
      }).catch(() => {
        if (!cancelled && requestId === requestSequence) setStatus({ state: 'failed', lastSyncedAt: null })
      })
    }
    const onStatus = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string; status?: HybridProductCacheStatus }>).detail
      if (detail?.workspaceId === workspaceId && detail.status) {
        setStatus(isOfflineProductCacheEnabled(workspaceId) ? detail.status : DISABLED_STATUS)
      } else refresh()
    }
    const onPreference = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string }>).detail
      if (detail?.workspaceId === workspaceId) refresh()
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === `atlas_offline_product_cache:${workspaceId}`) refresh()
    }

    refresh()
    const statusPoll = window.setInterval(refresh, 10_000)
    window.addEventListener(HYBRID_PRODUCT_CACHE_STATUS_CHANGED_EVENT, onStatus)
    window.addEventListener(OFFLINE_PRODUCT_CACHE_SETTING_CHANGED_EVENT, onPreference)
    window.addEventListener('storage', onStorage)
    return () => {
      cancelled = true
      window.clearInterval(statusPoll)
      window.removeEventListener(HYBRID_PRODUCT_CACHE_STATUS_CHANGED_EVENT, onStatus)
      window.removeEventListener(OFFLINE_PRODUCT_CACHE_SETTING_CHANGED_EVENT, onPreference)
      window.removeEventListener('storage', onStorage)
    }
  }, [isHybridMode, online, workspaceId])

  return status
}
