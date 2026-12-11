import type { DateRangeType } from '@/context/DateRangeContext'
import { getDateRangeBounds } from '@/lib/dateRangeFilters'

export type OrderAnalyticsRange = Extract<DateRangeType, 'today' | 'yesterday' | 'month' | 'lastMonth'>
export type OrderAnalyticsGranularity = 'hour' | 'day'

export interface OrderAnalyticsPeriodQuery {
    startDate: string
    endDate: string
    bucketCount: number
    granularity: OrderAnalyticsGranularity
}

export interface OrderAnalyticsBucket {
    orderCount: number
    orderValueByCurrency: Record<string, number>
}

export interface OrderAnalyticsPeriodData {
    totalCount: number
    totalValueByCurrency: Record<string, number>
    buckets: OrderAnalyticsBucket[]
}

export interface OrderAnalyticsData {
    selected: OrderAnalyticsPeriodData
    comparison: OrderAnalyticsPeriodData
}

export interface OrderAnalyticsPeriod {
    range: OrderAnalyticsRange
    start: Date
    end: Date
    actualEnd: Date
    granularity: OrderAnalyticsGranularity
    bucketCount: number
    bucketMilliseconds: number
}

export interface OrderAnalyticsPeriods {
    selected: OrderAnalyticsPeriod
    comparison: OrderAnalyticsPeriod
    ongoing: OrderAnalyticsPeriod
}

function getComparisonRange(range: DateRangeType): OrderAnalyticsRange | null {
    if (range === 'today') return 'yesterday'
    if (range === 'yesterday') return 'today'
    if (range === 'month') return 'lastMonth'
    if (range === 'lastMonth') return 'month'
    return null
}

function isSupportedAnalyticsRange(range: DateRangeType): range is OrderAnalyticsRange {
    return range === 'today' || range === 'yesterday' || range === 'month' || range === 'lastMonth'
}

function calendarDayCount(start: Date, end: Date) {
    return Math.max(1, Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)))
}

function buildPeriod(
    range: OrderAnalyticsRange,
    now: Date,
    customDates: { start: string; end: string },
    dayBoundary: string
): OrderAnalyticsPeriod | null {
    const bounds = getDateRangeBounds(range, customDates, now, dayBoundary)
    if (!bounds.start || !bounds.end) return null

    const granularity: OrderAnalyticsGranularity = range === 'today' || range === 'yesterday' ? 'hour' : 'day'
    const bucketMilliseconds = granularity === 'hour' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000
    const bucketCount = granularity === 'hour'
        ? 24
        : calendarDayCount(bounds.start, bounds.end)

    return {
        range,
        start: bounds.start,
        end: bounds.end,
        actualEnd: new Date(Math.min(bounds.end.getTime(), now.getTime())),
        granularity,
        bucketCount,
        bucketMilliseconds
    }
}

export function getOrderAnalyticsPeriods(
    range: DateRangeType,
    customDates: { start: string; end: string },
    now = new Date(),
    dayBoundary = '00:00'
): OrderAnalyticsPeriods | null {
    const comparisonRange = getComparisonRange(range)
    if (!comparisonRange || !isSupportedAnalyticsRange(range)) return null

    const selected = buildPeriod(range, now, customDates, dayBoundary)
    const comparison = buildPeriod(comparisonRange, now, customDates, dayBoundary)
    if (!selected || !comparison) return null

    const ongoing = selected.actualEnd < selected.end ? selected : comparison.actualEnd < comparison.end ? comparison : null
    if (!ongoing) return null

    return { selected, comparison, ongoing }
}

export function getElapsedBucketCount(period: OrderAnalyticsPeriod, now: Date) {
    const elapsed = Math.max(0, Math.min(now.getTime(), period.end.getTime()) - period.start.getTime())
    return Math.max(0, Math.min(period.bucketCount, Math.ceil(elapsed / period.bucketMilliseconds)))
}

export function getCompleteElapsedBucketCount(period: OrderAnalyticsPeriod, now: Date) {
    const elapsed = Math.max(0, Math.min(now.getTime(), period.end.getTime()) - period.start.getTime())
    return Math.max(0, Math.min(period.bucketCount, Math.floor(elapsed / period.bucketMilliseconds)))
}

function clamp(value: number, minimum: number, maximum: number) {
    return Math.max(minimum, Math.min(maximum, value))
}

function robustMean(values: number[]) {
    if (values.length === 0) return 0
    const sorted = [...values].sort((left, right) => left - right)
    const trimmed = sorted.length >= 5 ? sorted.slice(1, -1) : sorted
    return trimmed.reduce((sum, value) => sum + value, 0) / trimmed.length
}

function sameWeekdayAverage(values: number[], targetIndex: number, targetPeriodStart: Date, referencePeriodStart: Date) {
    const targetDate = new Date(targetPeriodStart)
    targetDate.setDate(targetDate.getDate() + targetIndex)
    const targetWeekday = targetDate.getDay()
    const matching = values.filter((_, index) => {
        const date = new Date(referencePeriodStart)
        date.setDate(date.getDate() + index)
        return date.getDay() === targetWeekday
    })
    return robustMean(matching)
}

export function buildOrderAnalyticsForecast({
    currentValues,
    referenceValues,
    currentTotal,
    referencePeriodStart,
    currentPeriod,
    now
}: {
    currentValues: number[]
    referenceValues: number[]
    currentTotal: number
    referencePeriodStart: Date
    currentPeriod: OrderAnalyticsPeriod
    now: Date
}) {
    const { bucketCount, bucketMilliseconds, granularity } = currentPeriod
    const rawElapsed = Math.max(0, Math.min(now.getTime(), currentPeriod.end.getTime()) - currentPeriod.start.getTime()) / bucketMilliseconds
    const elapsedBucketCount = getElapsedBucketCount(currentPeriod, now)
    const completeElapsedBucketCount = getCompleteElapsedBucketCount(currentPeriod, now)
    const currentBucketIndex = Math.floor(rawElapsed)
    const hasPartialBucket = rawElapsed > 0 && currentBucketIndex < bucketCount && rawElapsed % 1 > 0.000001
    const actualThroughCount = Math.min(bucketCount, elapsedBucketCount)
    const historicalActivityCount = referenceValues.slice(0, bucketCount).filter((value) => value > 0).length
    const comparisonElapsedTotal = referenceValues.slice(0, completeElapsedBucketCount).reduce((sum, value) => sum + value, 0)
    const hasEnoughHistory = completeElapsedBucketCount >= 3 && historicalActivityCount >= 2 && comparisonElapsedTotal > 0

    const forecast: Array<number | null> = new Array(bucketCount + 1).fill(null)
    if (!hasEnoughHistory || actualThroughCount === 0) {
        return { forecast, projectedTotal: null, currentBucketEndTotal: null, sufficient: false }
    }

    const actualToDate = currentTotal
    const currentElapsedTotal = currentValues.slice(0, completeElapsedBucketCount).reduce((sum, value) => sum + value, 0)
    const rawMomentum = comparisonElapsedTotal > 0 ? currentElapsedTotal / comparisonElapsedTotal : 1
    const momentum = clamp(Math.sqrt(clamp(rawMomentum, 0.45, 2.2)), 0.72, 1.48)
    const completedCount = Math.min(bucketCount, Math.floor(rawElapsed))
    const recentWindow = granularity === 'hour' ? 4 : 7
    const recentValues = currentValues.slice(Math.max(0, completedCount - recentWindow), completedCount)
    const recentRate = robustMean(recentValues)

    const expectedValues = Array.from({ length: bucketCount }, (_, index) => {
        const aligned = referenceValues[index] ?? 0
        const weekdayAverage = granularity === 'day'
            ? sameWeekdayAverage(referenceValues.slice(0, bucketCount), index, currentPeriod.start, referencePeriodStart)
            : aligned
        const seasonal = granularity === 'day'
            ? aligned * 0.6 + weekdayAverage * 0.4
            : aligned
        const blended = seasonal * 0.65 + recentRate * 0.35
        return Math.max(0, blended * momentum)
    })

    const anchorIndex = actualThroughCount - 1
    let cumulativeActual = currentValues.slice(0, actualThroughCount).reduce((sum, value) => sum + value, 0)
    forecast[anchorIndex] = cumulativeActual

    let remainingInCurrentBucket = 0
    if (hasPartialBucket) {
        const partialActual = currentValues[currentBucketIndex] ?? 0
        remainingInCurrentBucket = Math.max(0, (expectedValues[currentBucketIndex] ?? 0) - partialActual)
    }
    const currentBucketEndTotal = actualToDate + remainingInCurrentBucket

    let projectedTotal = currentBucketEndTotal
    const firstFutureIndex = hasPartialBucket ? currentBucketIndex + 1 : elapsedBucketCount
    for (let index = firstFutureIndex; index < bucketCount; index += 1) {
        projectedTotal += expectedValues[index]
        forecast[index] = projectedTotal
    }
    projectedTotal = Math.max(actualToDate, projectedTotal)
    forecast[bucketCount] = projectedTotal

    return {
        forecast,
        projectedTotal,
        currentBucketEndTotal: hasPartialBucket ? currentBucketEndTotal : null,
        sufficient: true
    }
}

export function buildCumulativeSeries(values: number[], availableBucketCount: number) {
    const result: Array<number | null> = new Array(values.length).fill(null)
    let cumulative = 0
    for (let index = 0; index < Math.min(values.length, availableBucketCount); index += 1) {
        cumulative += values[index] ?? 0
        result[index] = cumulative
    }
    return result
}
