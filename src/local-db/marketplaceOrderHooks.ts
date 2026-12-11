import { useQuery } from '@tanstack/react-query'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { queryKeys } from '@/query/queryKeys'
import {
    fetchMarketplaceOrderAnalytics,
    fetchMarketplaceOrderDetail,
    fetchMarketplaceOrderPage,
    fetchMarketplaceOrderSummary,
    type MarketplaceOrderAnalyticsQuery,
    type MarketplaceOrderPageQuery,
    type MarketplaceOrderSummaryQuery
} from './marketplaceOrders'
import type { OrderAnalyticsData, OrderAnalyticsPeriodQuery } from '@/lib/orderPeriodAnalytics'

type MarketplaceOrderViewer = { userId?: string | null; role?: string | null }

export function useMarketplaceOrderPage(
    query: MarketplaceOrderPageQuery | null,
    viewer: MarketplaceOrderViewer,
    enabled = true
) {
    return useQuery({
        queryKey: query
            ? queryKeys.ecommerce.page(query, viewer)
            : [...queryKeys.ecommerce.all(undefined), 'page-disabled', viewer.userId ?? null, viewer.role ?? null],
        queryFn: ({ signal }) => {
            if (!query) throw new Error('Marketplace order query is unavailable')
            return fetchMarketplaceOrderPage(query, signal)
        },
        enabled: enabled && Boolean(query)
    })
}

export function useMarketplaceOrderSummary(
    query: MarketplaceOrderSummaryQuery | null,
    viewer: MarketplaceOrderViewer,
    enabled = true
) {
    return useQuery({
        queryKey: query
            ? queryKeys.ecommerce.summary(query, viewer)
            : [...queryKeys.ecommerce.all(undefined), 'summary-disabled', viewer.userId ?? null, viewer.role ?? null],
        queryFn: ({ signal }) => {
            if (!query) throw new Error('Marketplace summary query is unavailable')
            return fetchMarketplaceOrderSummary(query, signal)
        },
        enabled: enabled && Boolean(query)
    })
}

export function useMarketplaceOrderAnalytics(
    query: MarketplaceOrderAnalyticsQuery | null,
    periods: readonly [OrderAnalyticsPeriodQuery, OrderAnalyticsPeriodQuery] | null,
    viewer: MarketplaceOrderViewer,
    enabled = true
) {
    const online = useNetworkStatus()
    const analyticsQuery = useQuery<OrderAnalyticsData>({
        queryKey: query && periods
            ? queryKeys.ecommerce.analytics(query, periods, viewer)
            : [...queryKeys.ecommerce.all(query?.workspaceId), 'analytics-disabled', viewer.userId ?? null, viewer.role ?? null],
        queryFn: ({ signal }) => {
            if (!query || !periods) throw new Error('Marketplace order analytics are unavailable')
            return fetchMarketplaceOrderAnalytics(query, periods, signal)
        },
        enabled: enabled && Boolean(query && periods),
        refetchOnMount: true
    })
    const isOfflineCache = !online && Boolean(analyticsQuery.data)
    const error = analyticsQuery.error ?? (!online && enabled && !analyticsQuery.data
        ? new Error('Marketplace analytics are unavailable offline.')
        : null)

    return {
        ...analyticsQuery,
        error,
        isOfflineCache,
        isLoading: enabled && online && (analyticsQuery.isPending || analyticsQuery.isFetching) && !error
    }
}

export function useMarketplaceOrderDetail(
    workspaceId: string | undefined,
    orderId: string | undefined,
    viewer: MarketplaceOrderViewer
) {
    return useQuery({
        queryKey: queryKeys.ecommerce.detail(workspaceId, orderId, viewer),
        queryFn: ({ signal }) => {
            if (!workspaceId || !orderId) throw new Error('Marketplace order is unavailable')
            return fetchMarketplaceOrderDetail(workspaceId, orderId, signal)
        },
        enabled: Boolean(workspaceId && orderId)
    })
}
