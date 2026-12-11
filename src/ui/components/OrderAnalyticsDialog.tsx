import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowDownRight, ArrowUpRight, BarChart3, CircleDollarSign, Clock3, Loader2, Minus, Package, RefreshCw, TrendingDown, TrendingUp } from 'lucide-react'
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from 'recharts'

import type { CurrencyCode } from '@/local-db/models'
import {
  buildCumulativeSeries,
  buildOrderAnalyticsForecast,
  getCompleteElapsedBucketCount,
  getElapsedBucketCount,
  type OrderAnalyticsData,
  type OrderAnalyticsPeriods,
  type OrderAnalyticsPeriod,
} from '@/lib/orderPeriodAnalytics'
import { cn, formatCurrency } from '@/lib/utils'
import { DateRangeBadge } from '@/ui/components/DateRangeBadge'
import {
  AppDialog,
  AppDialogBody,
  AppDialogContent,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/ui/components'

type AnalyticsMetric = 'orders' | 'value'
type SeriesKey = 'selected' | 'comparison' | 'forecast'
type ChartPoint = {
  position: number
  selected: number | null
  comparison: number | null
  forecast: number | null
  selectedAt?: string
  comparisonAt?: string
  forecastAt?: string
}

const SERIES_COLORS: Record<SeriesKey, string> = {
  selected: '#059669',
  comparison: '#2563eb',
  forecast: '#d97706',
}

function getElapsedFraction(period: OrderAnalyticsPeriod) {
  return Math.max(0, Math.min(period.actualEnd.getTime(), period.end.getTime()) - period.start.getTime()) / period.bucketMilliseconds
}

function putPoint(points: Map<string, ChartPoint>, position: number, key: SeriesKey, value: number, date: Date) {
  const roundedPosition = Number(position.toFixed(5))
  const id = String(roundedPosition)
  const point = points.get(id) ?? {
    position: roundedPosition,
    selected: null,
    comparison: null,
    forecast: null,
  }
  point[key] = value
  point[`${key}At`] = date.toISOString()
  points.set(id, point)
}

function bucketStart(period: OrderAnalyticsPeriod, index: number) {
  return new Date(period.start.getTime() + index * period.bucketMilliseconds)
}

function buildChartPoints({
  selectedValues,
  comparisonValues,
  selectedPeriod,
  comparisonPeriod,
  ongoingPeriod,
  forecastValues,
  currentBucketEndTotal,
}: {
  selectedValues: number[]
  comparisonValues: number[]
  selectedPeriod: OrderAnalyticsPeriod
  comparisonPeriod: OrderAnalyticsPeriod
  ongoingPeriod: OrderAnalyticsPeriod
  forecastValues: Array<number | null>
  currentBucketEndTotal: number | null
}): ChartPoint[] {
  const points = new Map<string, ChartPoint>()

  const addActualSeries = (
    values: number[],
    period: OrderAnalyticsPeriod,
    key: 'selected' | 'comparison'
  ) => {
    const availableCount = getElapsedBucketCount(period, period.actualEnd)
    const elapsedFraction = getElapsedFraction(period)
    const isPartial = elapsedFraction % 1 > 0.000001 && availableCount > 0 && availableCount < period.bucketCount + 1
    const cumulativeValues = buildCumulativeSeries(values, availableCount)

    for (let index = 0; index < availableCount; index += 1) {
      const value = cumulativeValues[index]
      if (value === null) continue
      const partialPoint = isPartial && index === availableCount - 1
      const position = partialPoint ? elapsedFraction : index + 1
      const date = partialPoint
        ? period.actualEnd
        : bucketStart(period, period.granularity === 'hour' ? index + 1 : index)
      putPoint(points, position, key, value, date)
    }
  }

  addActualSeries(selectedValues, selectedPeriod, 'selected')
  addActualSeries(comparisonValues, comparisonPeriod, 'comparison')

  const elapsedFraction = getElapsedFraction(ongoingPeriod)
  const elapsedCount = getElapsedBucketCount(ongoingPeriod, ongoingPeriod.actualEnd)
  const anchorIndex = Math.min(ongoingPeriod.bucketCount - 1, elapsedCount - 1)
  const partialPoint = elapsedFraction % 1 > 0.000001 && elapsedCount > 0
  const anchorPosition = partialPoint ? elapsedFraction : elapsedCount
  const anchorDate = partialPoint ? ongoingPeriod.actualEnd : bucketStart(ongoingPeriod, anchorIndex)
  const cumulativeKey: 'selected' | 'comparison' = ongoingPeriod === selectedPeriod ? 'selected' : 'comparison'
  const ongoingValues = cumulativeKey === 'selected' ? selectedValues : comparisonValues
  const actualCumulative = ongoingValues.slice(0, elapsedCount).reduce((sum, value) => sum + value, 0)
  if (elapsedCount > 0) putPoint(points, anchorPosition, 'forecast', actualCumulative, anchorDate)

  if (currentBucketEndTotal !== null) {
    const currentBucketEndPosition = Math.ceil(elapsedFraction)
    if (currentBucketEndPosition > anchorPosition) {
      putPoint(
        points,
        currentBucketEndPosition,
        'forecast',
        currentBucketEndTotal,
        bucketStart(ongoingPeriod, ongoingPeriod.granularity === 'hour' ? currentBucketEndPosition : currentBucketEndPosition - 1)
      )
    }
  }

  for (let index = 0; index < ongoingPeriod.bucketCount; index += 1) {
    const value = forecastValues[index]
    if (value === null || index === anchorIndex) continue
    const position = index + 1
    if (position <= anchorPosition) continue
    putPoint(
      points,
      position,
      'forecast',
      value,
      bucketStart(ongoingPeriod, ongoingPeriod.granularity === 'hour' ? index + 1 : index)
    )
  }

  const projectedTotal = forecastValues[ongoingPeriod.bucketCount]
  if (projectedTotal !== null && elapsedCount > 0 && ongoingPeriod.bucketCount > anchorPosition) {
    putPoint(points, ongoingPeriod.bucketCount, 'forecast', projectedTotal, ongoingPeriod.end)
  }

  return [...points.values()].sort((left, right) => left.position - right.position)
}

function formatCount(value: number, locale: string) {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Math.round(value))
}

function formatPercentage(value: number, locale: string) {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1, minimumFractionDigits: 1, signDisplay: 'exceptZero' }).format(value) + '%'
}

function periodPointDateLabel(value: string, granularity: 'hour' | 'day', locale: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(locale, granularity === 'hour'
    ? { dateStyle: 'medium', timeStyle: 'short' }
    : { dateStyle: 'medium' }).format(date)
}

export function OrderAnalyticsDialog({
  open,
  onOpenChange,
  metric,
  periods,
  now,
  data,
  isLoading,
  error,
  onRetry,
  isOfflineCache,
  workspaceCurrency,
  iqdPreference,
  convertOrderValue,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  metric: AnalyticsMetric
  periods: OrderAnalyticsPeriods | null
  now: Date
  data?: OrderAnalyticsData
  isLoading: boolean
  error: unknown
  onRetry: () => void
  isOfflineCache: boolean
  workspaceCurrency: CurrencyCode
  iqdPreference: 'IQD' | 'د.ع'
  convertOrderValue: (amount: number, currency: CurrencyCode) => number
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage || i18n.language
  const rtl = i18n.dir() === 'rtl'
  const [visibleSeries, setVisibleSeries] = useState<Record<SeriesKey, boolean>>({
    selected: true,
    comparison: true,
    forecast: true,
  })
  const isValueMetric = metric === 'value'
  const titleKey = isValueMetric ? 'orders.analytics.valueTitle' : 'orders.analytics.ordersTitle'
  const descriptorKey = isValueMetric ? 'orders.analytics.valueDescription' : 'orders.analytics.ordersDescription'
  const MetricIcon = isValueMetric ? CircleDollarSign : Package
  const selectedLabel = t('orders.analytics.series.selected', { defaultValue: 'Selected period' })
  const comparisonLabel = t('orders.analytics.series.comparison', { defaultValue: 'Comparison period' })
  const forecastLabel = t('orders.analytics.series.forecast', { defaultValue: 'Forecast' })
  const numberValue = (value: number) => isValueMetric
    ? formatCurrency(value, workspaceCurrency, iqdPreference)
    : formatCount(value, locale)

  const values = useMemo(() => {
    if (!data || !periods) return null
    const valueFromCurrencies = (valueByCurrency: Record<string, number>) => Object.entries(valueByCurrency).reduce(
      (total, [currency, amount]) => total + convertOrderValue(amount, currency as CurrencyCode),
      0
    )
    const selected = data.selected
    const comparison = data.comparison
    const selectedValues = selected.buckets.map((bucket) => isValueMetric
      ? valueFromCurrencies(bucket.orderValueByCurrency)
      : bucket.orderCount)
    const comparisonValues = comparison.buckets.map((bucket) => isValueMetric
      ? valueFromCurrencies(bucket.orderValueByCurrency)
      : bucket.orderCount)
    const selectedTotal = isValueMetric ? valueFromCurrencies(selected.totalValueByCurrency) : selected.totalCount
    const comparisonTotal = isValueMetric ? valueFromCurrencies(comparison.totalValueByCurrency) : comparison.totalCount
    const elapsedBucketCount = Math.min(
      getCompleteElapsedBucketCount(periods.ongoing, now),
      periods.selected.bucketCount,
      periods.comparison.bucketCount
    )
    const equivalentSelected = selectedValues.slice(0, elapsedBucketCount).reduce((sum, value) => sum + value, 0)
    const equivalentComparison = comparisonValues.slice(0, elapsedBucketCount).reduce((sum, value) => sum + value, 0)
    const difference = equivalentSelected - equivalentComparison
    const percentage = equivalentComparison === 0
      ? equivalentSelected === 0 ? 0 : null
      : difference / equivalentComparison * 100
    const ongoingValues = periods.ongoing === periods.selected ? selectedValues : comparisonValues
    const referenceValues = periods.ongoing === periods.selected ? comparisonValues : selectedValues
    const ongoingTotal = periods.ongoing === periods.selected ? selectedTotal : comparisonTotal
    const forecast = buildOrderAnalyticsForecast({
      currentValues: ongoingValues,
      referenceValues,
      currentTotal: ongoingTotal,
      referencePeriodStart: (periods.ongoing === periods.selected ? periods.comparison : periods.selected).start,
      currentPeriod: periods.ongoing,
      now,
    })
    return {
      selectedValues,
      comparisonValues,
      selectedTotal,
      comparisonTotal,
      equivalentSelected,
      equivalentComparison,
      difference,
      percentage,
      forecast,
      chartData: buildChartPoints({
        selectedValues,
        comparisonValues,
        selectedPeriod: periods.selected,
        comparisonPeriod: periods.comparison,
        ongoingPeriod: periods.ongoing,
        forecastValues: forecast.forecast,
        currentBucketEndTotal: forecast.currentBucketEndTotal,
      }),
      totalOrders: selected.totalCount + comparison.totalCount,
    }
  }, [data, convertOrderValue, isValueMetric, now, periods])

  const hasNoOrders = Boolean(values && values.totalOrders === 0)
  const changeDirection = !values || values.difference === 0 ? 'same' : values.difference > 0 ? 'up' : 'down'
  const deltaLabel = !values ? '—'
    : isValueMetric
      ? `${values.difference > 0 ? '+' : ''}${formatCurrency(values.difference, workspaceCurrency, iqdPreference)}`
      : new Intl.NumberFormat(locale, { maximumFractionDigits: 0, signDisplay: 'exceptZero' }).format(Math.round(values.difference))
  const elapsedCompareLabel = t('orders.analytics.sameElapsed', { defaultValue: 'Same elapsed span' })

  const tooltipContent = ({ active, payload }: TooltipContentProps<number, string>) => {
    if (!active || !payload?.length || !periods) return null
    const entries = payload.filter((entry) => entry.value !== null && entry.value !== undefined && typeof entry.dataKey === 'string')
    if (entries.length === 0) return null

    return <div className="min-w-48 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl">
      <div className="mb-2 flex items-center gap-2 text-xs font-bold">
        <Clock3 className="h-3.5 w-3.5 text-muted-foreground" />
        {t('orders.analytics.trendTooltip', { defaultValue: 'Cumulative total at this point' })}
      </div>
      <div className="space-y-2">
        {entries.map((entry) => {
          const key = entry.dataKey as SeriesKey
          const pointAt = entry.payload?.[`${key}At`]
          const pointPeriod = key === 'selected' ? periods.selected : key === 'comparison' ? periods.comparison : periods.ongoing
          return <div key={key} className="border-t border-border/70 pt-2 first:border-0 first:pt-0">
            <div className="flex items-center justify-between gap-4 text-xs">
              <span className="flex items-center gap-2 font-medium">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: SERIES_COLORS[key] }} />
                {t(`orders.analytics.series.${key}`, { defaultValue: key })}
              </span>
              <span className="font-bold tabular-nums">{numberValue(Number(entry.value))}</span>
            </div>
            {typeof pointAt === 'string' && <div className="mt-1 text-[11px] text-muted-foreground">
              {periodPointDateLabel(pointAt, pointPeriod.granularity, locale)}
            </div>}
          </div>
        })}
      </div>
    </div>
  }

  const labelForSeries = (key: SeriesKey) => key === 'selected' ? selectedLabel : key === 'comparison' ? comparisonLabel : forecastLabel
  const yTickFormatter = (value: number) => new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value)

  return <AppDialog open={open && Boolean(periods)} onOpenChange={onOpenChange}>
    <AppDialogContent className="max-w-6xl" showCloseButton>
      <AppDialogHeader>
        <AppDialogTitle className="flex items-center gap-2">
          <MetricIcon className="h-5 w-5 text-primary" aria-hidden="true" />
          {t(titleKey)}
        </AppDialogTitle>
        <p className="text-sm text-muted-foreground">{t(descriptorKey)}</p>
      </AppDialogHeader>
      <AppDialogBody className="space-y-4">
        {periods && <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-muted/20 p-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
            <span>{t('orders.analytics.selectedPeriod', { defaultValue: 'Selected period' })}</span>
            <DateRangeBadge className="px-2 py-0.5 text-xs" dateRange={periods.selected.range} />
          </div>
          <span aria-hidden="true" className="text-muted-foreground">↔</span>
          <div className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
            <span>{t('orders.analytics.comparisonPeriod', { defaultValue: 'Comparison period' })}</span>
            <DateRangeBadge className="px-2 py-0.5 text-xs" dateRange={periods.comparison.range} />
          </div>
          <span className="ms-auto text-xs text-muted-foreground">
            {periods.selected.granularity === 'hour'
              ? t('orders.analytics.hourly', { defaultValue: 'Hourly' })
              : t('orders.analytics.daily', { defaultValue: 'Daily' })}
          </span>
        </div>}

        {values && isOfflineCache && <div role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          {t('orders.analytics.offlineCache', { defaultValue: 'Showing cached order data. It may be out of date until syncing completes.' })}
        </div>}

        {isLoading && <div role="status" className="flex min-h-56 items-center justify-center gap-3 text-sm text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
          {t('orders.analytics.loading', { defaultValue: 'Loading order analytics…' })}
        </div>}

        {!isLoading && Boolean(error) && <div role="alert" className="flex flex-col items-center justify-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-10 text-center">
          <TrendingDown className="h-6 w-6 text-destructive" aria-hidden="true" />
          <p className="text-sm text-destructive">{t('orders.analytics.loadError', { defaultValue: 'Analytics could not be loaded. Please try again.' })}</p>
          <Button type="button" variant="outline" onClick={onRetry} className="gap-2">
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {t('orders.analytics.retry', { defaultValue: 'Retry' })}
          </Button>
        </div>}

        {!isLoading && !error && values && periods && <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Card className="rounded-xl border-emerald-500/20 bg-emerald-500/5 shadow-none">
              <CardHeader className="space-y-2 p-4 pb-2">
                <CardTitle className="text-xs font-semibold text-muted-foreground">
                  {t('orders.analytics.selectedTotal', { defaultValue: 'Selected period total' })}
                </CardTitle>
                <DateRangeBadge className="w-fit px-2 py-0.5 text-xs" dateRange={periods.selected.range} />
              </CardHeader>
              <CardContent className="p-4 pt-1 text-2xl font-black tabular-nums">{numberValue(values.selectedTotal)}</CardContent>
            </Card>
            <Card className="rounded-xl border-blue-500/20 bg-blue-500/5 shadow-none">
              <CardHeader className="space-y-2 p-4 pb-2">
                <CardTitle className="text-xs font-semibold text-muted-foreground">
                  {t('orders.analytics.comparisonTotal', { defaultValue: 'Comparison period total' })}
                </CardTitle>
                <DateRangeBadge className="w-fit px-2 py-0.5 text-xs" dateRange={periods.comparison.range} />
              </CardHeader>
              <CardContent className="p-4 pt-1 text-2xl font-black tabular-nums">{numberValue(values.comparisonTotal)}</CardContent>
            </Card>
            <Card className={cn(
              'rounded-xl shadow-none',
              changeDirection === 'up' ? 'border-emerald-500/25 bg-emerald-500/5' : changeDirection === 'down' ? 'border-rose-500/25 bg-rose-500/5' : 'border-border bg-muted/20'
            )}>
              <CardHeader className="space-y-2 p-4 pb-2">
                <CardTitle className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  {changeDirection === 'up' ? <ArrowUpRight className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                    : changeDirection === 'down' ? <ArrowDownRight className="h-4 w-4 text-rose-600" aria-hidden="true" />
                      : <Minus className="h-4 w-4" aria-hidden="true" />}
                  {t('orders.analytics.difference', { defaultValue: 'Difference' })}
                </CardTitle>
                <span className="w-fit rounded-full bg-background/70 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">{elapsedCompareLabel}</span>
              </CardHeader>
              <CardContent className="p-4 pt-1">
                <div className={cn('text-2xl font-black tabular-nums', changeDirection === 'up' && 'text-emerald-700 dark:text-emerald-300', changeDirection === 'down' && 'text-rose-700 dark:text-rose-300')}>
                  {deltaLabel}
                </div>
                <div className="mt-1 text-xs font-semibold text-muted-foreground">
                  {values.percentage === null
                    ? t('orders.analytics.noPercentageBaseline', { defaultValue: 'Percentage unavailable because the comparison value is zero' })
                    : formatPercentage(values.percentage, locale)}
                </div>
              </CardContent>
            </Card>
            <Card className="rounded-xl border-amber-500/25 bg-amber-500/5 shadow-none">
              <CardHeader className="space-y-2 p-4 pb-2">
                <CardTitle className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <BarChart3 className="h-4 w-4 text-amber-600" aria-hidden="true" />
                  {t('orders.analytics.projectedTotal', { defaultValue: 'Projected total' })}
                </CardTitle>
                <DateRangeBadge className="w-fit px-2 py-0.5 text-xs" dateRange={periods.ongoing.range} />
              </CardHeader>
              <CardContent className="p-4 pt-1">
                <div className="text-2xl font-black tabular-nums">
                  {values.forecast.sufficient && values.forecast.projectedTotal !== null
                    ? numberValue(values.forecast.projectedTotal)
                    : '—'}
                </div>
                {!values.forecast.sufficient && <p className="mt-1 text-xs text-muted-foreground">
                  {t('orders.analytics.insufficientForecast', { defaultValue: 'Not enough data yet to make a reliable forecast.' })}
                </p>}
              </CardContent>
            </Card>
          </div>

          <Card className="overflow-hidden rounded-2xl shadow-none">
            <CardHeader className="gap-2 pb-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle className="flex items-center gap-2 text-sm font-bold">
                  <TrendingUp className="h-4 w-4 text-primary" aria-hidden="true" />
                  {t(isValueMetric ? 'orders.analytics.valueTrend' : 'orders.analytics.ordersTrend', {
                    defaultValue: isValueMetric ? 'Cumulative order value trend' : 'Cumulative total orders trend'
                  })}
                </CardTitle>
                <p className="mt-1 text-xs text-muted-foreground">{t('orders.analytics.cumulativeNote', { defaultValue: 'Actual results are solid lines; the dashed segment estimates the ongoing period.' })}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {(['selected', 'comparison', 'forecast'] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={visibleSeries[key]}
                    onClick={() => setVisibleSeries((current) => ({ ...current, [key]: !current[key] }))}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-opacity',
                      visibleSeries[key] ? 'bg-background' : 'opacity-45'
                    )}
                  >
                    <span className={cn('h-0.5 w-4 rounded-full', key === 'forecast' && 'border-t-2 border-dashed bg-transparent')} style={{ backgroundColor: key === 'forecast' ? undefined : SERIES_COLORS[key], borderColor: key === 'forecast' ? SERIES_COLORS[key] : undefined }} />
                    {labelForSeries(key)}
                  </button>
                ))}
              </div>
            </CardHeader>
            <CardContent className="px-2 pb-4 pt-2 sm:px-4">
              {hasNoOrders ? <div className="flex h-72 flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
                <MetricIcon className="h-8 w-8 opacity-45" aria-hidden="true" />
                {t('orders.analytics.empty', { defaultValue: 'No orders match these periods and filters.' })}
              </div> : <div className="h-72 min-w-0 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={values.chartData} margin={{ top: 12, right: rtl ? 8 : 18, bottom: 6, left: rtl ? 18 : 8 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" opacity={0.45} />
                    <XAxis
                      type="number"
                      dataKey="position"
                      domain={[0, Math.max(periods.selected.bucketCount, periods.comparison.bucketCount)]}
                      ticks={Array.from({ length: Math.max(periods.selected.bucketCount, periods.comparison.bucketCount) }, (_, index) => index + 1).filter((value) => periods.selected.granularity === 'hour' ? value % 4 === 0 : value === 1 || value % 5 === 0)}
                      allowDecimals
                      axisLine={false}
                      tickLine={false}
                      tick={{ fontSize: 10, fill: 'currentColor' }}
                      reversed={rtl}
                      tickFormatter={(value: number) => periods.selected.granularity === 'hour'
                        ? value === 24 ? t('orders.analytics.end', { defaultValue: 'End' }) : new Intl.DateTimeFormat(locale, { hour: 'numeric' }).format(new Date(periods.selected.start.getTime() + value * periods.selected.bucketMilliseconds))
                        : String(Math.max(1, Math.floor(value)))}
                    />
                    <YAxis
                      axisLine={false}
                      tickLine={false}
                      tick={{ fontSize: 10, fill: 'currentColor' }}
                      orientation={rtl ? 'right' : 'left'}
                      tickFormatter={yTickFormatter}
                      width={48}
                    />
                    <Tooltip content={tooltipContent} cursor={{ stroke: 'hsl(var(--muted-foreground))', strokeDasharray: '4 4', opacity: 0.45 }} />
                    {visibleSeries.selected && <Line type="monotone" dataKey="selected" name={selectedLabel} stroke={SERIES_COLORS.selected} strokeWidth={2.5} dot={false} activeDot={{ r: 5 }} connectNulls />}
                    {visibleSeries.comparison && <Line type="monotone" dataKey="comparison" name={comparisonLabel} stroke={SERIES_COLORS.comparison} strokeWidth={2.5} dot={false} activeDot={{ r: 5 }} connectNulls />}
                    {visibleSeries.forecast && values.forecast.sufficient && <Line type="monotone" dataKey="forecast" name={forecastLabel} stroke={SERIES_COLORS.forecast} strokeWidth={2.5} strokeDasharray="7 5" dot={false} activeDot={{ r: 5 }} connectNulls />}
                  </LineChart>
                </ResponsiveContainer>
              </div>}
            </CardContent>
          </Card>
          <div className="rounded-xl border bg-muted/20 p-3 text-xs text-muted-foreground">
            {t('orders.analytics.equivalentExplanation', { defaultValue: 'The difference compares the same elapsed hours or days in both periods. The selected and comparison totals show all recorded orders available in each period.' })}
          </div>
        </>}
      </AppDialogBody>
      <AppDialogFooter>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
          {t('orders.analytics.close', { defaultValue: 'Close' })}
        </Button>
      </AppDialogFooter>
    </AppDialogContent>
  </AppDialog>
}
