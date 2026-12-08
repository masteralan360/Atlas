import { errorResponse, jsonResponse } from '../_shared/http.ts'
import { getJumlaKhaleejVipPackagingFeeIqd } from '../_shared/jumlaKhaleejPackaging.ts'
import { isWebsiteStorefrontGatewayRequest } from '../_shared/websiteStorefront.ts'

Deno.serve(async (req) => {
    if (req.method !== 'GET') return errorResponse('Method not allowed', 405)
    if (!isWebsiteStorefrontGatewayRequest(req)) return errorResponse('Unauthorized', 401)

    const headers = new Headers({ 'Cache-Control': 'private, no-store, max-age=0' })
    return jsonResponse({
        normal_packaging_fee: 0,
        vip_packaging_fee: getJumlaKhaleejVipPackagingFeeIqd()
    }, { headers })
})
