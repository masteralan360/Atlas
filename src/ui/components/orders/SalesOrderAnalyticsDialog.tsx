import { useMemo } from 'react'

import type { CurrencyCode } from '@/local-db/models'
import type { OrdersListPageQuery } from '@/local-db/ordersList'
import { useOrdersListAnalyticsData } from '@/local-db/ordersList'
import type { OrderAnalyticsPeriods, OrderAnalyticsPeriod } from '@/lib/orderPeriodAnalytics'
import { OrderAnalyticsDialog } from '@/ui/components/OrderAnalyticsDialog'

function periodRequest(period: OrderAnalyticsPeriod) {
  return {
    startDate: period.start.toISOString(),
    endDate: period.actualEnd.toISOString(),
    bucketCount: period.bucketCount,
    granularity: period.granularity,
  }
}

export function SalesOrderAnalyticsDialog({
  open,
  onOpenChange,
  metric,
  periods,
  now,
  query,
  workspaceCurrency,
  iqdPreference,
  convertOrderValue,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  metric: 'orders' | 'value'
  periods: OrderAnalyticsPeriods | null
  now: Date
  query: OrdersListPageQuery
  workspaceCurrency: CurrencyCode
  iqdPreference: 'IQD' | 'د.ع'
  convertOrderValue: (amount: number, currency: CurrencyCode) => number
}) {
  const queryPeriods = useMemo(() => periods
    ? [periodRequest(periods.selected), periodRequest(periods.comparison)] as const
    : null, [periods])
  const analyticsQuery = useOrdersListAnalyticsData(query, queryPeriods, open)

  return <OrderAnalyticsDialog
    open={open}
    onOpenChange={onOpenChange}
    metric={metric}
    periods={periods}
    now={now}
    data={analyticsQuery.data}
    isLoading={open && (analyticsQuery.isPending || analyticsQuery.isFetching) && !analyticsQuery.error}
    error={analyticsQuery.error}
    onRetry={() => { void analyticsQuery.refetch() }}
    isOfflineCache={analyticsQuery.isOfflineCache}
    workspaceCurrency={workspaceCurrency}
    iqdPreference={iqdPreference}
    convertOrderValue={convertOrderValue}
  />
}
