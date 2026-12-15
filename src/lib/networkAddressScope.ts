function parseUrl(value: string | URL | Request, baseUrl: string): URL | null {
    try {
        if (value instanceof Request) return new URL(value.url)
        return new URL(value.toString(), baseUrl)
    } catch {
        return null
    }
}

function isPrivateIpv4(hostname: string) {
    const parts = hostname.split('.').map(Number)
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
    const [first, second] = parts
    return first === 10
        || first === 127
        || (first === 169 && second === 254)
        || (first === 172 && second >= 16 && second <= 31)
        || (first === 192 && second === 168)
}

function isLoopbackHost(hostname: string) {
    const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (normalized === 'localhost' || normalized.endsWith('.localhost') || normalized === '::1') return true
    const parts = normalized.split('.').map(Number)
    return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) && parts[0] === 127
}

export function isLocalNetworkUrl(url: URL) {
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    const isLocalName = hostname === 'localhost'
        || hostname.endsWith('.localhost')
        || hostname.endsWith('.local')
        || hostname.endsWith('.lan')
        || hostname.endsWith('.home.arpa')
        || hostname.endsWith('.internal')
        || (!hostname.includes('.') && !hostname.includes(':'))
    const isLocalIpv6 = hostname.includes(':') && /^(?:fc|fd|fe[89ab])/i.test(hostname)
    return url.protocol === 'file:'
        || url.protocol === 'asset:'
        || url.protocol === 'tauri:'
        || url.protocol === 'blob:'
        || url.protocol === 'data:'
        || hostname === '::1'
        || isLocalName
        || isLocalIpv6
        || isPrivateIpv4(hostname)
}

export function isRemoteNetworkUrl(value: string | URL | Request, baseUrl = window.location.href) {
    const url = parseUrl(value, baseUrl)
    if (!url) return false
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'ws:' && url.protocol !== 'wss:') return false
    if (isLoopbackHost(url.hostname) && ['/api-xeiqd', '/api-forexfy', '/api-pmcgroup'].some((prefix) => url.pathname.startsWith(prefix))) {
        return true
    }
    return !isLocalNetworkUrl(url)
}
