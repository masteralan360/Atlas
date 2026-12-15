import { describe, expect, it } from 'vitest'
import { isLocalNetworkUrl, isRemoteNetworkUrl } from './networkAddressScope'

describe('development offline network boundary', () => {
    const devOrigin = 'http://localhost:5173/'

    it('allows loopback app resources and development-server connections', () => {
        expect(isRemoteNetworkUrl('/src/main.tsx', devOrigin)).toBe(false)
        expect(isRemoteNetworkUrl('/api-xeiqd/latest', devOrigin)).toBe(true)
        expect(isRemoteNetworkUrl('ws://localhost:5174', devOrigin)).toBe(false)
        expect(isRemoteNetworkUrl('http://127.0.0.1:43821/kds', devOrigin)).toBe(false)
        expect(isRemoteNetworkUrl('http://192.168.1.40/printer', devOrigin)).toBe(false)
        expect(isRemoteNetworkUrl('http://receipt-printer.local/print', devOrigin)).toBe(false)
        expect(isRemoteNetworkUrl('http://printer.lan/print', devOrigin)).toBe(false)
        expect(isRemoteNetworkUrl('http://[fe80::2]/print', devOrigin)).toBe(false)
        expect(isLocalNetworkUrl(new URL('asset://localhost/assets/logo.png'))).toBe(true)
    })

    it('classifies external APIs and real-time sockets as remote', () => {
        expect(isRemoteNetworkUrl('https://example.supabase.co/rest/v1/orders', devOrigin)).toBe(true)
        expect(isRemoteNetworkUrl('https://rates.example.com/latest', devOrigin)).toBe(true)
        expect(isRemoteNetworkUrl('wss://example.supabase.co/realtime/v1/websocket', devOrigin)).toBe(true)
        expect(isRemoteNetworkUrl('https://127.0.0.1.example.com/api', devOrigin)).toBe(true)
    })

    it('does not treat non-network schemes as remote requests', () => {
        expect(isRemoteNetworkUrl('data:application/json,%7B%7D', devOrigin)).toBe(false)
        expect(isRemoteNetworkUrl('blob:http://localhost:5173/id', devOrigin)).toBe(false)
    })
})
