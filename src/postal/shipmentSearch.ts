function postalShipmentSearchStorageKey(workspaceId: string, userId: string) {
  return `postal:shipment-search:${encodeURIComponent(workspaceId)}:${encodeURIComponent(userId)}`
}

export function loadPostalShipmentSearch(workspaceId: string, userId: string) {
  try {
    return window.sessionStorage.getItem(postalShipmentSearchStorageKey(workspaceId, userId)) ?? ''
  } catch {
    return ''
  }
}

export function savePostalShipmentSearch(workspaceId: string, userId: string, search: string) {
  try {
    window.sessionStorage.setItem(postalShipmentSearchStorageKey(workspaceId, userId), search)
  } catch {
    // Search persistence is best-effort when browser storage is unavailable.
  }
}

export function clearPostalShipmentSearch(workspaceId: string, userId: string) {
  try {
    window.sessionStorage.removeItem(postalShipmentSearchStorageKey(workspaceId, userId))
  } catch {
    // Search persistence is best-effort when browser storage is unavailable.
  }
}

export function isPostalServiceRoute(path: string) {
  const normalizedPath = path.replace(/[?#].*$/, '').replace(/\/+$/, '') || '/'
  return normalizedPath === '/post-service' || normalizedPath.startsWith('/post-service/')
}
