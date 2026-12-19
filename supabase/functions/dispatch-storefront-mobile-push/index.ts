import { isFirebaseConfigured, sendFirebaseTopicPush } from '../_shared/firebase.ts'
import { errorResponse, jsonResponse } from '../_shared/http.ts'
import { createAdminClient } from '../_shared/supabase.ts'

type ClaimedEvent = {
    id: string
    site_key: string
    event_type: string
    entity_id: string
    lease_id: string
    product_name: string | null
    visible: boolean
}

// Topics contain public storefront information only. Add new event handlers here.
function buildMessage(event: ClaimedEvent) {
    if (event.site_key !== 'jumla-khaleej' || event.event_type !== 'new_product') {
        throw new Error('Unsupported mobile push event')
    }
    if (!event.product_name) throw new Error('Product name is missing')
    return {
        topic: 'jumla-khaleej-new-products-v1',
        notification: { title: 'New product at Khaleej Cosmetic', body: event.product_name.slice(0, 200) },
        data: { type: 'new_product', productId: event.entity_id, eventId: event.id },
        android: { priority: 'high', notification: { channel_id: 'new_products', sound: 'default' } },
        apns: { payload: { aps: { sound: 'default' } } },
    }
}

function secretMatches(expected: string, supplied: string) {
    if (!expected || expected.length !== supplied.length) return false
    let difference = 0
    for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ supplied.charCodeAt(i)
    return difference === 0
}

Deno.serve(async (request) => {
    if (request.method !== 'POST') return errorResponse('Method not allowed', 405)
    if (!secretMatches(Deno.env.get('NOTIFICATION_CRON_SECRET') ?? '', request.headers.get('X-Cron-Secret') ?? '')) {
        return errorResponse('Unauthorized', 401)
    }
    if (!isFirebaseConfigured()) return errorResponse('Firebase push is not configured', 503)

    const admin = createAdminClient()
    const summary = { sent: 0, skipped: 0, failed: 0 }
    const finish = async (event: ClaimedEvent, status: 'sent' | 'skipped' | 'pending', error: string | null = null) => {
        const result = await admin.rpc('finish_storefront_mobile_push_event', {
            p_id: event.id, p_lease_id: event.lease_id, p_status: status, p_error: error,
        })
        if (result.error) throw new Error(`Could not finish push event: ${result.error.message}`)
    }
    const deliver = async (event: ClaimedEvent) => {
        if (!event.visible) {
            await finish(event, 'skipped', 'Product is no longer visible')
            summary.skipped++
            return
        }
        try {
            await sendFirebaseTopicPush(buildMessage(event))
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            console.error('[storefront-mobile-push] Delivery failed', event.id, message)
            await finish(event, 'pending', message)
            summary.failed++
            return
        }
        await finish(event, 'sent')
        summary.sent++
    }

    try {
        // Bound each invocation and send with limited concurrency. Cron drains any remainder.
        for (let batch = 0; batch < 4; batch++) {
            const { data, error } = await admin.rpc('claim_storefront_mobile_push_events', { p_limit: 25 })
            if (error) throw new Error(error.message)
            const events = (data ?? []) as ClaimedEvent[]
            if (!events.length) break
            for (let offset = 0; offset < events.length; offset += 5) {
                const results = await Promise.allSettled(events.slice(offset, offset + 5).map(deliver))
                for (const result of results) {
                    if (result.status === 'rejected') console.error('[storefront-mobile-push] Could not update event', result.reason)
                }
            }
        }
        return jsonResponse(summary)
    } catch (error) {
        console.error('[storefront-mobile-push] Dispatch failed', error)
        return errorResponse('Push dispatch failed', 500)
    }
})
