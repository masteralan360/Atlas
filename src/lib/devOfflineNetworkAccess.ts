import { fetch as tauriFetch } from '@tauri-apps/plugin-http'
import type { ClientOptions } from '@tauri-apps/plugin-http'
import { isWindowsTauri } from '@/lib/platform'
import { isRemoteNetworkUrl } from '@/lib/networkAddressScope'

type WindowWithDevOfflineMode = Window & { __ATLAS_DEV_OFFLINE_MODE__?: boolean }

const activeNativeRequests = new Set<AbortController>()

export function isDevOfflineNetworkIsolationEnabled() {
    return import.meta.env.DEV
        && isWindowsTauri()
        && Boolean((window as WindowWithDevOfflineMode).__ATLAS_DEV_OFFLINE_MODE__)
}

export function assertDevOfflineNetworkAllowed(url: string | URL | Request) {
    if (isDevOfflineNetworkIsolationEnabled() && isRemoteNetworkUrl(url)) {
        throw new TypeError('Network access is disabled for Atlas development offline mode.')
    }
}

export function abortDevOfflineNativeRequests() {
    for (const controller of activeNativeRequests) controller.abort()
    activeNativeRequests.clear()
}

export async function devOfflineAwareTauriFetch(
    input: string | URL | Request,
    init?: RequestInit & ClientOptions,
) {
    assertDevOfflineNetworkAllowed(input)
    const isIsolated = isDevOfflineNetworkIsolationEnabled()

    const controller = new AbortController()
    const originalSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    if (originalSignal?.aborted) controller.abort(originalSignal.reason)
    else originalSignal?.addEventListener('abort', () => controller.abort(originalSignal.reason), { once: true })

    activeNativeRequests.add(controller)
    try {
        return await tauriFetch(input, {
            ...init,
            ...(isIsolated ? { maxRedirections: 0 } : {}),
            signal: controller.signal,
        })
    } finally {
        activeNativeRequests.delete(controller)
    }
}
