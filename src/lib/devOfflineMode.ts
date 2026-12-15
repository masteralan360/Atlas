import { isWindowsTauri } from '@/lib/platform'
import { invoke } from '@tauri-apps/api/core'
import { abortDevOfflineNativeRequests } from '@/lib/devOfflineNetworkAccess'
import { isRemoteNetworkUrl } from '@/lib/networkAddressScope'

const MODE_STORAGE_KEY = 'atlas_dev_offline_mode'
const MODE_CHANGE_EVENT = 'atlas:dev-offline-mode-change'

type WindowWithDevOfflineMode = Window & {
    __ATLAS_DEV_OFFLINE_MODE__?: boolean
}

type TrackedXmlHttpRequest = XMLHttpRequest & { __atlasOfflineUrl?: string }

let initialized = false
let offlineEnabled = false
let deviceOnline = true
let readDeviceOnline: () => boolean = () => deviceOnline
let nativeFetch: typeof window.fetch | null = null
const pendingFetches = new Set<AbortController>()
const remoteSockets = new Set<WebSocket>()
const remoteEventSources = new Set<EventSource>()
const remoteXhrRequests = new Set<TrackedXmlHttpRequest>()
let whatsappWasEnabledBeforeOffline: boolean | null = null
let pendingToggle: Promise<void> | null = null

export function isDevOfflineModeAvailable() {
    return import.meta.env.DEV && isWindowsTauri()
}

export function isDevOfflineModeEnabled() {
    return offlineEnabled
}

function abortRemoteOperations() {
    for (const controller of pendingFetches) controller.abort()
    pendingFetches.clear()

    for (const socket of remoteSockets) {
        try { socket.close(1001, 'Atlas development offline mode') } catch { /* Already closed */ }
    }
    remoteSockets.clear()

    for (const eventSource of remoteEventSources) eventSource.close()
    remoteEventSources.clear()

    for (const request of remoteXhrRequests) {
        try { request.abort() } catch { /* Already completed */ }
    }
    remoteXhrRequests.clear()

    abortDevOfflineNativeRequests()
}

function trackRemoteWebSockets() {
    const original = window.WebSocket
    if (!original) return

    window.WebSocket = new Proxy(original, {
        construct(target, args, newTarget) {
            const url = args[0] as string | URL
            const isRemote = isRemoteNetworkUrl(url)

            const socket = Reflect.construct(target, args, newTarget) as WebSocket
            if (isRemote) {
                remoteSockets.add(socket)
                socket.addEventListener('close', () => remoteSockets.delete(socket), { once: true })
                if (offlineEnabled) {
                    try { socket.close(1001, 'Atlas development offline mode') } catch { /* The connection is already closing. */ }
                }
            }
            return socket
        },
    })
}

function trackRemoteEventSources() {
    const original = window.EventSource
    if (!original) return

    window.EventSource = new Proxy(original, {
        construct(target, args, newTarget) {
            const isRemote = isRemoteNetworkUrl(args[0] as string | URL)

            const eventSource = Reflect.construct(target, args, newTarget) as EventSource
            if (isRemote) {
                remoteEventSources.add(eventSource)
                if (offlineEnabled) eventSource.close()
                eventSource.addEventListener('error', () => {
                    if (offlineEnabled) eventSource.close()
                    if (eventSource.readyState === EventSource.CLOSED) remoteEventSources.delete(eventSource)
                })
            }
            return eventSource
        },
    })
}

function installFetchGuard() {
    if (!nativeFetch) nativeFetch = window.fetch.bind(window)
    const originalFetch = nativeFetch

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const inputUrl = input instanceof Request ? input.url : input
        if (offlineEnabled && isRemoteNetworkUrl(inputUrl as string | URL)) {
            throw new TypeError('Failed to fetch')
        }

        const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
        const controller = new AbortController()
        if (requestSignal?.aborted) controller.abort(requestSignal.reason)
        else requestSignal?.addEventListener('abort', () => controller.abort(requestSignal.reason), { once: true })

        const isRemote = isRemoteNetworkUrl(inputUrl as string | URL)
        if (isRemote) pendingFetches.add(controller)
        try {
            return await originalFetch(input, { ...init, signal: controller.signal })
        } finally {
            pendingFetches.delete(controller)
        }
    }
}

function installXhrGuard() {
    const prototype = window.XMLHttpRequest?.prototype
    if (!prototype || (prototype.open as unknown as { __atlasWrapped?: boolean }).__atlasWrapped) return

    const originalOpen = prototype.open
    const wrappedOpen = function (this: TrackedXmlHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
        this.__atlasOfflineUrl = String(url)
        return Reflect.apply(originalOpen, this, [method, String(url), ...rest])
    }
    ;(wrappedOpen as unknown as { __atlasWrapped?: boolean }).__atlasWrapped = true
    prototype.open = wrappedOpen as typeof prototype.open

    const originalSend = prototype.send
    prototype.send = function (this: TrackedXmlHttpRequest, ...args: [body?: Document | XMLHttpRequestBodyInit | null]) {
        const url = this.__atlasOfflineUrl
        if (offlineEnabled && url && isRemoteNetworkUrl(url)) {
            this.abort()
            return
        }
        if (url && isRemoteNetworkUrl(url)) {
            remoteXhrRequests.add(this)
            this.addEventListener('loadend', () => remoteXhrRequests.delete(this), { once: true })
        }
        return originalSend.apply(this, args)
    }
}

function installSendBeaconGuard() {
    const navigatorObject = window.navigator
    if (!navigatorObject.sendBeacon) return
    const originalSendBeacon = navigatorObject.sendBeacon.bind(navigatorObject)
    try {
        Object.defineProperty(navigatorObject, 'sendBeacon', {
            configurable: true,
            value: (url: string | URL, data?: BodyInit | null) => {
                if (offlineEnabled && isRemoteNetworkUrl(url)) return false
                return originalSendBeacon(url.toString(), data)
            },
        })
    } catch (error) {
        console.warn('[DevOfflineMode] Could not guard navigator.sendBeacon.', error)
    }
}

async function suspendRemoteCompanionWebview(offline: boolean) {
    if (!offline) {
        try {
            const { whatsappManager } = await import('@/lib/whatsappWebviewManager')
            const shouldRestore = whatsappWasEnabledBeforeOffline
            whatsappWasEnabledBeforeOffline = null
            if (shouldRestore && !whatsappManager.isEnabled()) {
                await whatsappManager.setEnabled(true)
            }
        } catch (error) {
            console.warn('[DevOfflineMode] Could not restore the companion webview.', error)
        }
        return
    }

    const { whatsappManager } = await import('@/lib/whatsappWebviewManager')
    if (whatsappWasEnabledBeforeOffline === null) {
        whatsappWasEnabledBeforeOffline = whatsappManager.isEnabled()
    }
    if (whatsappManager.isEnabled()) await whatsappManager.setEnabled(false)

    const { Webview } = await import('@tauri-apps/api/webview')
    const existingWebview = await Webview.getByLabel('whatsapp-persistent')
    if (existingWebview) await existingWebview.close()
}

async function setOfflineMode(enabled: boolean, persist = true) {
    if (offlineEnabled === enabled) return
    if (enabled) {
        offlineEnabled = true
        ;(window as WindowWithDevOfflineMode).__ATLAS_DEV_OFFLINE_MODE__ = true
        if (persist) {
            try { sessionStorage.setItem(MODE_STORAGE_KEY, 'true') } catch { /* Session storage may be unavailable in a restricted WebView. */ }
        }
        abortRemoteOperations()
    }

    try {
        if (enabled && navigator.onLine !== false) {
            throw new Error('The application offline state could not be activated.')
        }
        if (enabled) await suspendRemoteCompanionWebview(true)
        await invoke('set_dev_offline_mode', { enabled })
    } catch (error) {
        if (enabled) {
            offlineEnabled = false
            ;(window as WindowWithDevOfflineMode).__ATLAS_DEV_OFFLINE_MODE__ = false
            if (persist) {
                try { sessionStorage.removeItem(MODE_STORAGE_KEY) } catch { /* Session storage may be unavailable in a restricted WebView. */ }
            }
            await suspendRemoteCompanionWebview(false).catch((restoreError) => {
                console.warn('[DevOfflineMode] Could not restore the companion webview after isolation failed.', restoreError)
            })
        }
        window.dispatchEvent(new CustomEvent(MODE_CHANGE_EVENT, { detail: { enabled: offlineEnabled } }))
        throw error
    }

    if (!enabled) {
        offlineEnabled = false
        ;(window as WindowWithDevOfflineMode).__ATLAS_DEV_OFFLINE_MODE__ = false
        if (persist) {
            try { sessionStorage.removeItem(MODE_STORAGE_KEY) } catch { /* Session storage may be unavailable in a restricted WebView. */ }
        }
        await suspendRemoteCompanionWebview(false)
    }

    window.dispatchEvent(new CustomEvent(MODE_CHANGE_EVENT, { detail: { enabled } }))
}

function handleDeviceNetworkChange(event: Event) {
    deviceOnline = readDeviceOnline()
    if (event.type === 'online' && offlineEnabled) {
        event.stopImmediatePropagation()
        event.preventDefault()
    }
}

function installNavigatorOnlineView() {
    const navigatorObject = window.navigator
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigatorObject), 'onLine')
    const ownDescriptor = Object.getOwnPropertyDescriptor(navigatorObject, 'onLine')
    const getter = descriptor?.get ?? ownDescriptor?.get
    const initialValue = navigatorObject.onLine !== false
    readDeviceOnline = getter
        ? () => getter.call(navigatorObject) !== false
        : () => deviceOnline
    deviceOnline = initialValue

    try {
        Object.defineProperty(navigatorObject, 'onLine', {
            configurable: true,
            enumerable: true,
            get: () => offlineEnabled ? false : readDeviceOnline(),
        })
    } catch (error) {
        console.warn('[DevOfflineMode] Could not expose the isolated connection state through navigator.onLine.', error)
    }

    window.addEventListener('online', handleDeviceNetworkChange, true)
    window.addEventListener('offline', handleDeviceNetworkChange, true)
}

export async function initializeDevOfflineMode() {
    if (initialized || !isDevOfflineModeAvailable()) return
    initialized = true

    installNavigatorOnlineView()
    installFetchGuard()
    installSendBeaconGuard()
    installXhrGuard()
    trackRemoteWebSockets()
    trackRemoteEventSources()
    let restoreOffline = false
    try { restoreOffline = sessionStorage.getItem(MODE_STORAGE_KEY) === 'true' } catch { /* Ignore inaccessible storage. */ }
    if (restoreOffline) {
        try {
            await setOfflineMode(true, false)
        } catch (error) {
            console.warn('[DevOfflineMode] Could not restore offline isolation for this development session.', error)
            try { sessionStorage.removeItem(MODE_STORAGE_KEY) } catch { /* Ignore inaccessible storage. */ }
        }
    }
}

async function toggleMode() {
    if (!initialized) await initializeDevOfflineMode()

    const enabled = !offlineEnabled
    await setOfflineMode(enabled)

    if (enabled) {
        window.dispatchEvent(new Event('offline'))
        const { connectionManager } = await import('@/lib/connectionManager')
        connectionManager.continueOffline()
        if (connectionManager.getState().isOnline) {
            await setOfflineMode(false)
            throw new Error('The application did not enter its offline workflow.')
        }
    } else {
        window.dispatchEvent(new Event(readDeviceOnline() ? 'online' : 'offline'))
    }
}

export function toggleDevOfflineMode() {
    if (!isDevOfflineModeAvailable()) return Promise.resolve()
    if (!pendingToggle) {
        pendingToggle = toggleMode().finally(() => { pendingToggle = null })
    }
    return pendingToggle
}

export const DEV_OFFLINE_MODE_CHANGE_EVENT = MODE_CHANGE_EVENT
