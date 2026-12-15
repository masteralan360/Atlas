const OFFLINE_PRODUCT_CACHE_PREFIX = 'atlas_offline_product_cache:'

export const OFFLINE_PRODUCT_CACHE_SETTING_CHANGED_EVENT = 'atlas:offline-product-cache-setting-changed'

function getPreferenceKey(workspaceId: string) {
  return `${OFFLINE_PRODUCT_CACHE_PREFIX}${workspaceId}`
}

export function isOfflineProductCacheEnabled(workspaceId?: string | null) {
  if (!workspaceId || typeof localStorage === 'undefined') return false
  try {
    return localStorage.getItem(getPreferenceKey(workspaceId)) === 'true'
  } catch {
    return false
  }
}

export function setOfflineProductCacheEnabled(workspaceId: string, enabled: boolean) {
  if (!workspaceId || typeof localStorage === 'undefined') {
    throw new Error('Local workspace settings are unavailable.')
  }

  localStorage.setItem(getPreferenceKey(workspaceId), String(enabled))
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OFFLINE_PRODUCT_CACHE_SETTING_CHANGED_EVENT, {
      detail: { workspaceId, enabled },
    }))
  }
}
