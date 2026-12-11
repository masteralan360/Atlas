import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef, type SortingState } from '@tanstack/react-table'
import { usePaginationBounds, usePaginationState } from '@/hooks/usePaginationState'
import { queryKeys } from '@/query/queryKeys'
import { useMarketplaceOrderAnalytics, useMarketplaceOrderDetail, useMarketplaceOrderPage, useMarketplaceOrderSummary } from '@/local-db/marketplaceOrderHooks'
import type { MarketplaceOrderSortColumn, MarketplaceOrderSummary } from '@/local-db/marketplaceOrders'
import { ModulePageFreshness } from '@/ui/components/ModulePageFreshness'
import { useLocation, useRoute } from 'wouter'
import {
    BadgeCheck,
    ArrowLeft,
    ArrowDown,
    ArrowUp,
    ArrowUpDown,
    BarChart3,
    CircleDollarSign,
    Clock3,
    Eye,
    LayoutGrid,
    List,
    ListFilter,
    Loader2,
    Package,
    PackageCheck,
    PackageSearch,
    RefreshCw,
    Search,
    ShoppingBag,
    Truck,
    XCircle,
    type LucideIcon
} from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { useAuth } from '@/auth/AuthContext'
import { supabase } from '@/auth/supabase'
import { useDateRange, type DateRangeType } from '@/context/DateRangeContext'
import { useExchangeRate } from '@/context/ExchangeRateContext'
import { getLanguageDirection } from '@/lib/i18nRouting'
import {
    createMarketplaceProductImageUrls,
    type MarketplaceProductImageUrls
} from '@/lib/marketplaceProductImages'
import { getProductImageDisplayUrl } from '@/lib/productImageStorage'
import {
    getMarketplaceOrderDisplayStatus,
} from '@/lib/marketplaceOrderPresentation'
import { formatLocalizedMonthYear } from '@/lib/monthDisplay'
import { getDateRangeBounds } from '@/lib/dateRangeFilters'
import { convertCurrencyAmountWithLiveRates } from '@/lib/orderCurrency'
import { getOrderAnalyticsPeriods } from '@/lib/orderPeriodAnalytics'
import { cn, formatCurrency, formatDate, formatDateTime } from '@/lib/utils'
import { isMobile } from '@/lib/platform'
import { normalizeSupabaseActionError, runSupabaseAction } from '@/lib/supabaseRequest'
import { runCrudOperation, type CrudStageLayer, type CrudTraceHandle } from '@/dev/crud-debugger/trace'
import {
    MARKETPLACE_ORDER_REFRESH_EVENT,
    notifyMarketplaceOrdersChanged,
    type MarketplaceOrderRefreshDetail
} from '@/services/marketplaceOrderRealtime'
import {
    db,
    fetchTableFromSupabase,
    recordObligationSettlement,
    useProductsByIds,
    type CurrencyCode,
    type PaymentObligation,
    type SalesOrder,
    type WorkspacePaymentMethod
} from '@/local-db'
import { useWorkspace } from '@/workspace/WorkspaceContext'
import { EcommerceDetailView } from '@/ui/components/ecommerce/EcommerceDetailView'
import {
    MarketplaceOrderAdvancementDialog,
    type MarketplaceOrderAdvancementProgress
} from '@/ui/components/ecommerce/MarketplaceOrderAdvancementDialog'
import {
    EcommerceStatusBadge,
    MarketplaceDeliveryFeeBadge,
    MarketplacePackagingBadge
} from '@/ui/components/ecommerce/MarketplaceOrderPresentation'
import { getMarketplaceDisplayItems } from '@/ui/components/ecommerce/MarketplaceOrderDisplayItems'
import {
    getMarketplaceOrderAdvancementPath,
    getMarketplaceOrderRefreshDisposition,
    runMarketplaceOrderAdvancement
} from '@/ui/components/ecommerce/MarketplaceOrderWorkflow'
import {
    executeMarketplaceOrderTransition,
    type MarketplaceOrderTransitionArguments,
    type MarketplaceTransitionResponse
} from '@/ui/components/ecommerce/MarketplaceOrderTransition'
import { DateRangeBadge } from '@/ui/components/DateRangeBadge'
import type {
    MarketplaceOrderItemRecord,
    MarketplaceOrderRecord,
    MarketplaceOrderStatus
} from '@/ui/components/ecommerce/MarketplaceOrderTypes'
import { Button } from '@/ui/components/button'
import { DateRangeFilters } from '@/ui/components/DateRangeFilters'
import { OrderAnalyticsDialog } from '@/ui/components/OrderAnalyticsDialog'
import { SettlementDialog } from '@/ui/components/payments/SettlementDialog'
import { Input } from '@/ui/components/input'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  AppPagination,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  useToast,
} from '@/ui/components'
import { FilterDropdown } from '@/ui/components/FilterDropdown'

const DeveloperTestButton = import.meta.env.DEV && __ATLAS_DEV_TESTING__
    ? lazy(() => import('@/dev/testing/DeveloperTestButton')) : null

type MarketplaceOrderFilter = 'all' | MarketplaceOrderStatus

const statusFilterIcons = {
    all: ListFilter,
    pending: Clock3,
    confirmed: BadgeCheck,
    processing: Package,
    shipped: Truck,
    delivered: PackageCheck,
    cancelled: XCircle
} satisfies Record<MarketplaceOrderFilter, LucideIcon>

const ECOMMERCE_PAGE_SIZE_KEY = 'ecommerce_orders_page_size'
const ECOMMERCE_PAGE_SIZE_OPTIONS = [10, 20, 50, 100]
const MARKETPLACE_ORDER_TABLE_COLUMNS: ColumnDef<MarketplaceOrderRecord>[] = [
    { id: 'order_number', accessorFn: (order) => order.order_number },
    { id: 'customer_name', accessorFn: (order) => order.customer_name },
    { id: 'total', accessorFn: (order) => order.total },
    { id: 'created_at', accessorFn: (order) => order.created_at }
]

function readEcommercePageSize() {
    const stored = Number(localStorage.getItem(ECOMMERCE_PAGE_SIZE_KEY))
    return ECOMMERCE_PAGE_SIZE_OPTIONS.includes(stored) ? stored : 20
}

function saveEcommercePageSize(pageSize: number) {
    if (ECOMMERCE_PAGE_SIZE_OPTIONS.includes(pageSize)) {
        localStorage.setItem(ECOMMERCE_PAGE_SIZE_KEY, String(pageSize))
    }
}

function getPreviousDateRange(dateRange: DateRangeType, customDates: { start: string; end: string }) {
    const { start, end } = getDateRangeBounds(dateRange, customDates)
    if (!start || !end) return null

    const duration = end.getTime() - start.getTime()
    return {
        start: new Date(start.getTime() - duration),
        end: start
    }
}

async function hydrateMarketplaceCollectionDependencies(workspaceId: string, salesOrderId: string) {
    await fetchTableFromSupabase('sales_orders', db.sales_orders, workspaceId, { includeDeleted: true })

    const order = await db.sales_orders.get(salesOrderId)
    return order as SalesOrder | undefined
}

function measureMarketplaceCollectionStage<T>(
    trace: CrudTraceHandle | undefined,
    labelKey: string,
    layer: CrudStageLayer,
    work: () => Promise<T> | T,
    detailsKey?: string
) {
    return trace ? trace.measure(labelKey, layer, work, detailsKey) : work()
}

function buildMarketplaceCollectionObligation(order: SalesOrder): PaymentObligation {
    return {
        id: `sales-order:${order.id}`,
        workspaceId: order.workspaceId,
        sourceModule: 'orders',
        sourceType: 'sales_order',
        sourceRecordId: order.id,
        sourceSubrecordId: null,
        direction: 'incoming',
        amount: order.total,
        currency: order.currency,
        dueDate: (order.actualDeliveryDate || order.expectedDeliveryDate || order.updatedAt).slice(0, 10),
        counterpartyName: order.customerName,
        referenceLabel: order.orderNumber,
        title: order.customerName,
        subtitle: order.sourceChannel === 'marketplace'
            ? 'Delivered E-Commerce order'
            : 'Completed sales order',
        status: 'open',
        routePath: `/orders/${order.id}`,
        metadata: {
            orderStatus: order.status,
            sourceChannel: order.sourceChannel || 'marketplace'
        }
    }
}

function getEcommerceOrderSummary(items: MarketplaceOrderItemRecord[]) {
    const displayItems = getMarketplaceDisplayItems(items)
    const firstItems = displayItems.slice(0, 2).map((item) => item.name)
    if (displayItems.length <= 2) return firstItems.join(', ')
    return `${firstItems.join(', ')} +${displayItems.length - 2}`
}

function EcommerceProductMosaic({
    items,
    productImageUrls
}: {
    items: MarketplaceOrderItemRecord[]
    productImageUrls: MarketplaceProductImageUrls
}) {
    const [failedProductIds, setFailedProductIds] = useState<Set<string>>(() => new Set())
    const products = Array.from(new Map(items.map((item) => [item.product_id, item])).values()).slice(0, 4)
    const layoutClass = products.length === 1
        ? 'grid-cols-1 grid-rows-1'
        : products.length === 2
            ? 'grid-cols-2 grid-rows-1'
            : 'grid-cols-2 grid-rows-2'

    return (
        <div
            className={cn('grid h-9 w-9 shrink-0 overflow-hidden rounded-lg border border-border bg-muted/40', layoutClass)}
            title={products.map((item) => item.name).join(', ')}
            aria-label={products.map((item) => item.name).join(', ')}
        >
            {products.map((item, index) => {
                const imageUrl = getProductImageDisplayUrl(productImageUrls.get(item.product_id))
                const hasImage = Boolean(imageUrl && !failedProductIds.has(item.product_id))
                const hasStartDivider = products.length === 2
                    ? index === 1
                    : products.length === 3
                        ? index > 0
                        : index === 1 || index === 3
                const hasTopDivider = products.length > 2 && index >= 2

                return (
                    <div
                        key={item.product_id}
                        className={cn(
                            'relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden bg-muted',
                            products.length === 3 && index === 0 && 'row-span-2',
                            hasStartDivider && 'border-s border-border',
                            hasTopDivider && 'border-t border-border'
                        )}
                    >
                        {hasImage ? (
                            <img
                                src={imageUrl}
                                alt={item.name}
                                loading="lazy"
                                decoding="async"
                                className="h-full w-full object-cover"
                                onError={() => setFailedProductIds((current) => new Set(current).add(item.product_id))}
                            />
                        ) : (
                            <Package className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                        )}
                    </div>
                )
            })}
        </div>
    )
}

function EcommerceSummaryCards({
    summary,
    totalOrdersTrend,
    canOpenAnalytics,
    onOpenAnalytics
}: {
    summary: MarketplaceOrderSummary | undefined
    totalOrdersTrend: number | null
    canOpenAnalytics: boolean
    onOpenAnalytics: (metric: 'orders' | 'value') => void
}) {
    const { t } = useTranslation()
    const { features } = useWorkspace()
    const { exchangeData, eurRates, tryRates } = useExchangeRate()
    const liveRates = useMemo(() => ({
        exchangeData,
        eurRates,
        tryRates
    }), [exchangeData, eurRates, tryRates])
    const workspaceCurrency = (features.default_currency || 'usd') as CurrencyCode
    const orderValueEntries = [...(summary?.orderValueByCurrency ?? [])].sort(({ currency: left }, { currency: right }) => {
        if (left === workspaceCurrency) return -1
        if (right === workspaceCurrency) return 1
        return left.localeCompare(right)
    })
    const orderValueInWorkspaceCurrency = orderValueEntries.reduce(
        (total, entry) => total + convertCurrencyAmountWithLiveRates(entry.total, entry.currency as CurrencyCode, workspaceCurrency, liveRates),
        0
    )
    const pendingCount = summary?.pendingCount ?? '—'
    const pendingFulfillmentCount = summary?.pendingFulfillmentCount ?? '—'
    const deliveredCount = summary?.deliveredCount ?? '—'
    const cancelledCount = summary?.cancelledCount

    return (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Card
                role="button"
                tabIndex={canOpenAnalytics ? 0 : -1}
                aria-disabled={!canOpenAnalytics}
                onClick={() => canOpenAnalytics && onOpenAnalytics('orders')}
                onKeyDown={(event) => {
                    if (canOpenAnalytics && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault()
                        onOpenAnalytics('orders')
                    }
                }}
                className={cn(
                    'rounded-2xl border-border/80 shadow-none',
                    canOpenAnalytics && 'cursor-pointer transition-colors hover:border-primary/40 hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
                )}
            >
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
                    <CardTitle className="text-sm font-semibold text-muted-foreground">
                        {t('ecommerce.summary.totalOrders', { defaultValue: 'Total orders' })}
                    </CardTitle>
                    <span className="rounded-xl bg-muted/60 p-2 text-muted-foreground">
                        {canOpenAnalytics ? <BarChart3 className="h-4 w-4" /> : <ShoppingBag className="h-4 w-4" />}
                    </span>
                </CardHeader>
                <CardContent className="pt-0">
                    <div className="flex items-center gap-2">
                        <div className="text-3xl font-black tracking-tight">{summary?.totalCount ?? '—'}</div>
                        {totalOrdersTrend !== null ? (
                            <span className={cn(
                                'rounded-full px-2 py-1 text-xs font-bold',
                                totalOrdersTrend >= 0
                                    ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                    : 'bg-rose-500/10 text-rose-700 dark:text-rose-300'
                            )}>
                                {totalOrdersTrend >= 0 ? '+' : ''}{totalOrdersTrend.toFixed(1)}%
                            </span>
                        ) : null}
                    </div>
                    <p className="mt-1.5 text-xs text-muted-foreground">
                        {pendingCount} {t('ecommerce.summary.pending', { defaultValue: 'pending' })}
                        <span className="px-1.5">·</span>
                        {deliveredCount} {t('ecommerce.summary.delivered', { defaultValue: 'delivered' })}
                    </p>
                </CardContent>
            </Card>

            <Card
                role="button"
                tabIndex={canOpenAnalytics ? 0 : -1}
                aria-disabled={!canOpenAnalytics}
                onClick={() => canOpenAnalytics && onOpenAnalytics('value')}
                onKeyDown={(event) => {
                    if (canOpenAnalytics && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault()
                        onOpenAnalytics('value')
                    }
                }}
                className={cn(
                    'rounded-2xl border-border/80 shadow-none',
                    canOpenAnalytics && 'cursor-pointer transition-colors hover:border-primary/40 hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
                )}
            >
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
                    <CardTitle className="text-sm font-semibold text-muted-foreground">
                        {t('orders.summary.orderValue', { defaultValue: 'Order value' })}
                    </CardTitle>
                    <span className="rounded-xl bg-muted/60 p-2 text-muted-foreground">
                        {canOpenAnalytics ? <BarChart3 className="h-4 w-4" /> : <CircleDollarSign className="h-4 w-4" />}
                    </span>
                </CardHeader>
                <CardContent className="pt-0">
                    <TooltipProvider delayDuration={300}>
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <div className="cursor-help">
                                    {summary && orderValueEntries.length > 0 ? orderValueEntries.map(({ currency, total }, index) => (
                                        <div
                                            key={currency}
                                            className={cn(
                                                'font-black leading-tight tracking-tight',
                                                index === 0 ? 'text-3xl' : 'mt-1 text-base text-muted-foreground'
                                            )}
                                        >
                                            {formatCurrency(total, currency, features.iqd_display_preference)}
                                        </div>
                                    )) : (
                                        <div className="text-3xl font-black tracking-tight">
                                            {summary
                                                ? formatCurrency(0, workspaceCurrency, features.iqd_display_preference)
                                                : '—'}
                                        </div>
                                    )}
                                </div>
                            </TooltipTrigger>
                            <TooltipContent side="bottom" align="start" className="space-y-1 p-3">
                                <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                                    {t('orders.summary.totalIn', {
                                        defaultValue: 'Total in {{currency}}',
                                        currency: workspaceCurrency.toUpperCase()
                                    })}
                                </div>
                                <div className="text-base font-black">
                                    {summary
                                        ? formatCurrency(orderValueInWorkspaceCurrency, workspaceCurrency, features.iqd_display_preference)
                                        : '—'}
                                </div>
                            </TooltipContent>
                        </Tooltip>
                    </TooltipProvider>
                </CardContent>
            </Card>

            <Card className="rounded-2xl border-border/80 shadow-none">
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
                    <CardTitle className="text-sm font-semibold text-muted-foreground">
                        {t('orders.summary.pendingFulfillment', { defaultValue: 'Pending fulfillment' })}
                    </CardTitle>
                    <span className="rounded-xl bg-muted/60 p-2 text-muted-foreground">
                        <Clock3 className="h-4 w-4" />
                    </span>
                </CardHeader>
                <CardContent className="pt-0">
                    <div className="text-3xl font-black tracking-tight">{pendingFulfillmentCount}</div>
                </CardContent>
            </Card>

            <Card className="rounded-2xl border-border/80 shadow-none">
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
                    <CardTitle className="text-sm font-semibold text-muted-foreground">
                        {t('ecommerce.summary.delivered', { defaultValue: 'Delivered' })}
                    </CardTitle>
                    <span className="rounded-xl bg-muted/60 p-2 text-muted-foreground">
                        <PackageCheck className="h-4 w-4" />
                    </span>
                </CardHeader>
                <CardContent className="pt-0">
                    <div className="text-3xl font-black tracking-tight">{deliveredCount}</div>
                    <p className="mt-1.5 text-xs text-muted-foreground">
                        {summary
                            ? cancelledCount && cancelledCount > 0
                                ? `${cancelledCount} ${t('ecommerce.summary.cancelled', { defaultValue: 'cancelled' })}`
                                : t('ecommerce.summary.noCancellations', { defaultValue: 'No cancellations' })
                            : '—'}
                    </p>
                </CardContent>
            </Card>
        </div>
    )
}

function EcommerceListView({
    workspaceId,
    userId,
    userRole
}: {
    workspaceId?: string
    userId?: string
    userRole?: string | null
}) {
    const { t, i18n } = useTranslation()
    const pageDirection = getLanguageDirection(i18n.resolvedLanguage || i18n.language)
    const [, navigate] = useLocation()
    const { features } = useWorkspace()
    const { exchangeData, eurRates, tryRates } = useExchangeRate()
    const liveRates = useMemo(() => ({ exchangeData, eurRates, tryRates }), [exchangeData, eurRates, tryRates])
    const workspaceCurrency = (features.default_currency || 'usd') as CurrencyCode
    const convertOrderValueForAnalytics = useCallback((amount: number, currency: CurrencyCode) =>
        convertCurrencyAmountWithLiveRates(amount, currency, workspaceCurrency, liveRates),
    [liveRates, workspaceCurrency])
    const { dateRange, customDates, dateFilterDayBoundary, setDateRange, setCustomDates } = useDateRange()
    const [viewMode, setViewMode] = useState<'table' | 'grid'>(() => (localStorage.getItem('ecommerce_view_mode') as 'table' | 'grid') || 'table')
    const [search, setSearch] = useState('')
    const [statusFilter, setStatusFilter] = useState<MarketplaceOrderFilter>('all')
    const [sorting, setSorting] = useState<SortingState>([{ id: 'created_at', desc: true }])
    const [analyticsNow, setAnalyticsNow] = useState(() => new Date())
    const [totalOrdersAnalyticsOpen, setTotalOrdersAnalyticsOpen] = useState(false)
    const [orderValueAnalyticsOpen, setOrderValueAnalyticsOpen] = useState(false)

    useEffect(() => {
        localStorage.setItem('ecommerce_view_mode', viewMode)
    }, [viewMode])

    const dateBounds = getDateRangeBounds(dateRange, customDates)
    const createdFrom = dateBounds.start?.toISOString()
    const createdBefore = dateBounds.end?.toISOString()
    const previousDateRange = useMemo(
        () => getPreviousDateRange(dateRange, customDates),
        [dateRange, customDates, dateFilterDayBoundary]
    )
    const analyticsPeriods = useMemo(
        () => getOrderAnalyticsPeriods(dateRange, customDates, analyticsNow, dateFilterDayBoundary),
        [analyticsNow, customDates, dateFilterDayBoundary, dateRange]
    )
    const analyticsPeriodQueries = useMemo(() => analyticsPeriods
        ? [
            {
                startDate: analyticsPeriods.selected.start.toISOString(),
                endDate: analyticsPeriods.selected.actualEnd.toISOString(),
                bucketCount: analyticsPeriods.selected.bucketCount,
                granularity: analyticsPeriods.selected.granularity
            },
            {
                startDate: analyticsPeriods.comparison.start.toISOString(),
                endDate: analyticsPeriods.comparison.actualEnd.toISOString(),
                bucketCount: analyticsPeriods.comparison.bucketCount,
                granularity: analyticsPeriods.comparison.granularity
            }
        ] as const
        : null, [analyticsPeriods])
    const previousFrom = previousDateRange?.start.toISOString()
    const previousBefore = previousDateRange?.end.toISOString()
    const sortBy = (['created_at', 'order_number', 'customer_name', 'total'] as string[]).includes(sorting[0]?.id ?? '')
        ? sorting[0].id as MarketplaceOrderSortColumn
        : 'created_at'
    const sortDirection: 'asc' | 'desc' = sorting[0]?.desc === false ? 'asc' : 'desc'
    const pagination = usePaginationState({
        resetOn: [workspaceId, search, statusFilter, dateRange, customDates.start, customDates.end, dateFilterDayBoundary, createdFrom, createdBefore, sortBy, sortDirection],
        initialPageSize: readEcommercePageSize(),
        onPageSizeChange: saveEcommercePageSize
    })
    const pageQuery = workspaceId ? {
        workspaceId,
        page: pagination.currentPage,
        pageSize: pagination.pageSize,
        search,
        status: statusFilter,
        createdFrom,
        createdBefore,
        sortBy,
        sortDirection
    } : null
    const summaryQuery = workspaceId ? {
        workspaceId,
        createdFrom,
        createdBefore,
        previousFrom,
        previousBefore
    } : null
    const viewer = { userId, role: userRole }
    const canLoadOrders = features.data_mode === 'cloud' || features.data_mode === 'hybrid'
    const analyticsOpen = totalOrdersAnalyticsOpen || orderValueAnalyticsOpen
    const analyticsQuery = useMarketplaceOrderAnalytics(
        workspaceId ? { workspaceId, status: statusFilter, search } : null,
        analyticsPeriodQueries,
        viewer,
        canLoadOrders && analyticsOpen
    )
    const canOpenAnalytics = canLoadOrders && analyticsPeriods !== null
    const openAnalytics = (metric: 'orders' | 'value') => {
        if (!canOpenAnalytics) return
        setAnalyticsNow(new Date())
        setTotalOrdersAnalyticsOpen(metric === 'orders')
        setOrderValueAnalyticsOpen(metric === 'value')
    }

    useEffect(() => {
        setAnalyticsNow(new Date())
    }, [customDates, dateFilterDayBoundary, dateRange])

    useEffect(() => {
        if (!canLoadOrders || !analyticsPeriods) {
            setTotalOrdersAnalyticsOpen(false)
            setOrderValueAnalyticsOpen(false)
        }
    }, [analyticsPeriods, canLoadOrders])

    const page = useMarketplaceOrderPage(pageQuery, viewer, canLoadOrders)
    const summary = useMarketplaceOrderSummary(summaryQuery, viewer, canLoadOrders)
    const pageBounds = usePaginationBounds({
        currentPage: pagination.currentPage,
        setCurrentPage: pagination.setCurrentPage,
        totalCount: page.data?.totalCount,
        pageSize: pagination.pageSize,
        isLoading: page.isLoading,
        error: page.error
    })
    const table = useReactTable({
        data: page.data?.items ?? [],
        columns: MARKETPLACE_ORDER_TABLE_COLUMNS,
        getRowId: (order) => order.id,
        getCoreRowModel: getCoreRowModel(),
        manualPagination: true,
        manualFiltering: true,
        manualSorting: true,
        enableMultiSort: false,
        rowCount: page.data?.totalCount ?? 0,
        state: {
            pagination: { pageIndex: pageBounds.currentPage - 1, pageSize: pagination.pageSize },
            globalFilter: search,
            sorting
        },
        onPaginationChange: (updater) => {
            const next = typeof updater === 'function'
                ? updater({ pageIndex: pageBounds.currentPage - 1, pageSize: pagination.pageSize })
                : updater
            if (next.pageSize !== pagination.pageSize) pagination.setPageSize(next.pageSize)
            else pagination.setCurrentPage(next.pageIndex + 1)
        },
        onSortingChange: (updater) => setSorting((current) => typeof updater === 'function' ? updater(current) : updater)
    })
    const visibleOrders = table.getRowModel().rows.map((row) => row.original)
    const pageProductIds = useMemo(() => [...new Set((page.data?.items ?? []).flatMap((order) =>
        order.items.map((item) => item.product_id)
    ))], [page.data?.items])
    const pageProducts = useProductsByIds(workspaceId, pageProductIds)
    const productImageUrls = useMemo(
        () => createMarketplaceProductImageUrls(pageProducts),
        [pageProducts]
    )
    const totalOrdersTrend = summary.data?.previousCount && summary.data.previousCount > 0
        ? ((summary.data.totalCount - summary.data.previousCount) / summary.data.previousCount) * 100
        : null

    const refresh = async () => {
        if (!canLoadOrders) return
        await Promise.all([page.refetch(), summary.refetch()])
    }

    const getDateDisplay = () => {
        if (dateRange === 'today' || dateRange === 'yesterday') {
            const start = getDateRangeBounds(dateRange, customDates).start
            return start ? formatDate(start) : ''
        }
        if (dateRange === 'month') {
            return formatLocalizedMonthYear(new Date(), i18n.language)
        }
        if (dateRange === 'lastMonth') {
            return formatLocalizedMonthYear(new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1), i18n.language)
        }
        if (dateRange === 'custom') {
            if (summary.data?.minCreatedAt && summary.data.maxCreatedAt) {
                const minDate = new Date(summary.data.minCreatedAt)
                const maxDate = new Date(summary.data.maxCreatedAt)
                return `${t('performance.filters.from')} ${formatDate(minDate)} ${t('performance.filters.to')} ${formatDate(maxDate)}`
            }
            if (customDates.start || customDates.end) {
                const parts = []
                if (customDates.start) parts.push(`${t('performance.filters.from')} ${formatDate(customDates.start)}`)
                if (customDates.end) parts.push(`${t('performance.filters.to')} ${formatDate(customDates.end)}`)
                return parts.join(' ')
            }
        }
        if (dateRange === 'allTime') {
            if (summary.data?.minCreatedAt && summary.data.maxCreatedAt) {
                const minDate = new Date(summary.data.minCreatedAt)
                const maxDate = new Date(summary.data.maxCreatedAt)
                return `${t('performance.filters.from')} ${formatDate(minDate)} ${t('performance.filters.to')} ${formatDate(maxDate)}`
            }
            return t('performance.filters.allTime') || 'All Time'
        }
        return ''
    }

    const renderSortableHeader = (columnId: MarketplaceOrderSortColumn, label: string) => {
        const column = table.getColumn(columnId)
        const direction = column?.getIsSorted()
        const SortIcon = direction === 'asc' ? ArrowUp : direction === 'desc' ? ArrowDown : ArrowUpDown
        return (
            <Button
                variant="ghost"
                size="sm"
                className="-ms-3 h-8 gap-1 px-3 font-semibold"
                onClick={column?.getToggleSortingHandler()}
            >
                {label}
                <SortIcon className="h-3.5 w-3.5" />
            </Button>
        )
    }

    function renderOrderTable() {
        return (
            <div className="overflow-x-auto">
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead>{renderSortableHeader('order_number', t('orders.table.orderNumber') || 'Order #')}</TableHead>
                            <TableHead>{renderSortableHeader('customer_name', t('ecommerce.customer', { defaultValue: 'Customer' }))}</TableHead>
                            <TableHead>{t('orders.table.items') || 'Items'}</TableHead>
                            <TableHead>{t('common.status') || 'Status'}</TableHead>
                            <TableHead>{renderSortableHeader('total', t('common.total') || 'Total')}</TableHead>
                            <TableHead>{renderSortableHeader('created_at', t('orders.form.date') || 'Date')}</TableHead>
                            <TableHead className="text-end">{t('common.actions') || 'Actions'}</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {visibleOrders.length === 0 ? (
                            <TableRow>
                                <TableCell colSpan={7} className="py-12 text-center text-muted-foreground">
                                    {t('common.noData') || 'No data available'}
                                </TableCell>
                            </TableRow>
                        ) : visibleOrders.map((order) => (
                            <TableRow key={order.id} className="hover:bg-muted/40">
                                <TableCell className="font-semibold">
                                    <div className="flex min-w-[11rem] items-center gap-3">
                                        <EcommerceProductMosaic items={order.items} productImageUrls={productImageUrls} />
                                        <div className="min-w-0">
                                            <span>{order.order_number}</span>
                                            <div className="truncate text-xs text-muted-foreground">
                                                {getEcommerceOrderSummary(order.items)}
                                            </div>
                                            {order.delivery_fee !== null || order.packaging_type === 'vip' ? (
                                                <div className="mt-1 flex flex-wrap gap-1">
                                                    <MarketplaceDeliveryFeeBadge fee={order.delivery_fee} />
                                                    {order.packaging_type === 'vip' ? <MarketplacePackagingBadge fee={order.packaging_fee} /> : null}
                                                </div>
                                            ) : null}
                                        </div>
                                    </div>
                                </TableCell>
                                <TableCell>{order.customer_name}</TableCell>
                                <TableCell>{getMarketplaceDisplayItems(order.items).length}</TableCell>
                                <TableCell>
                                    <EcommerceStatusBadge status={getMarketplaceOrderDisplayStatus(order.status, order.sales_order_return_status)} />
                                </TableCell>
                                <TableCell>{formatCurrency(order.total, order.currency, features.iqd_display_preference)}</TableCell>
                                <TableCell className="whitespace-nowrap">{formatDateTime(order.created_at)}</TableCell>
                                <TableCell className="text-end">
                                    <div className="flex flex-wrap justify-end gap-2">
                                        <Button variant="outline" size="sm" allowViewer={true} onClick={() => navigate(`/ecommerce/${order.id}`)}>
                                            <Eye className="me-1 h-3.5 w-3.5" />
                                            {t('common.view') || 'View'}
                                        </Button>
                                    </div>
                                </TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </div>
        )
    }

    function renderOrderGrid() {
        return (
            <div className={cn(
                "grid gap-4 p-4 bg-muted/5",
                viewMode === 'grid' && !isMobile() ? "md:grid-cols-2 xl:grid-cols-3" : "grid-cols-1"
            )}>
                {visibleOrders.length === 0 ? (
                    <div className="text-center text-muted-foreground py-12 bg-background rounded-lg border">
                        {t('common.noData') || 'No data available'}
                    </div>
                ) : visibleOrders.map((order) => (
                    <div
                        key={order.id}
                        className="p-4 border shadow-sm space-y-4 transition-all active:scale-[0.98] rounded-2xl bg-background"
                    >
                        <div className="flex justify-between items-start">
                            <div className="flex min-w-0 items-start gap-3">
                                <EcommerceProductMosaic items={order.items} productImageUrls={productImageUrls} />
                                <div className="min-w-0 space-y-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="text-sm font-bold text-primary">{order.order_number}</span>
                                        <MarketplaceDeliveryFeeBadge fee={order.delivery_fee} />
                                        {order.packaging_type === 'vip' ? <MarketplacePackagingBadge fee={order.packaging_fee} /> : null}
                                    </div>
                                    <div className="text-base font-bold text-foreground">{order.customer_name}</div>
                                    <div className="text-xs text-muted-foreground truncate max-w-[200px]">
                                        {getEcommerceOrderSummary(order.items)}
                                    </div>
                                </div>
                            </div>
                            <div className="flex flex-col items-end gap-1.5 text-end">
                                <EcommerceStatusBadge status={getMarketplaceOrderDisplayStatus(order.status, order.sales_order_return_status)} />
                                <div className="mt-2 grid gap-1 text-[10px] font-medium text-muted-foreground">
                                    <div>
                                        <span className="me-1 uppercase tracking-tight">{t('orders.dateFilters.created', { defaultValue: 'Created' })}</span>
                                        {formatDateTime(order.created_at)}
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div className="grid grid-cols-3 gap-2 py-3 border-y border-border/50">
                            <div className="text-center">
                                <div className="text-[10px] text-muted-foreground font-bold uppercase tracking-tight">{t('orders.table.items') || 'Items'}</div>
                                <div className="text-[11px] font-bold">{getMarketplaceDisplayItems(order.items).length}</div>
                            </div>
                            <div className="text-center border-s border-border/50">
                                <div className="text-[10px] text-muted-foreground font-bold uppercase tracking-tight">{t('common.total') || 'Total'}</div>
                                <div className="text-[11px] font-bold text-primary">{formatCurrency(order.total, order.currency, features.iqd_display_preference)}</div>
                            </div>
                            <div className="text-center border-s border-border/50">
                                <div className="text-[10px] text-muted-foreground font-bold uppercase tracking-tight">{t('ecommerce.city', { defaultValue: 'City' })}</div>
                                <div className="text-[11px] font-bold">{order.customer_city || '—'}</div>
                            </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                            <Button variant="outline" size="sm" allowViewer={true} className="flex-1 h-9 rounded-xl font-bold gap-2 text-xs" onClick={() => navigate(`/ecommerce/${order.id}`)}>
                                <Eye className="w-3.5 h-3.5" />
                                {t('common.view') || 'View'}
                            </Button>
                        </div>
                    </div>
                ))}
            </div>
        )
    }

    return (
        <div className="space-y-6" dir={pageDirection}>
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                <div>
                    <h1 className="flex flex-wrap items-center gap-2 text-2xl font-bold">
                        <ShoppingBag className="h-6 w-6 text-primary" />
                        {t('ecommerce.title', { defaultValue: 'E-Commerce' })}
                        <DateRangeBadge>{getDateDisplay()}</DateRangeBadge>
                    </h1>
                    <p className="text-muted-foreground">
                        {t('ecommerce.subtitle', { defaultValue: 'Track and manage marketplace orders' })} <ModulePageFreshness className="ms-2" tableNames={['marketplace_orders', 'crm.sales_orders']} />
                    </p>
                </div>
                <div className="flex flex-col sm:flex-row lg:items-center gap-4 self-start lg:self-auto w-full lg:w-auto">
                    {DeveloperTestButton && <Suspense fallback={null}><DeveloperTestButton suiteId="ecommerce" /></Suspense>}
                    <div className="relative w-full lg:w-auto">
                        <DateRangeFilters
                            label={t('orders.dateFilters.created', { defaultValue: 'Created date' })}
                            dateRange={dateRange}
                            customDates={customDates}
                            onDateRangeChange={setDateRange}
                            onCustomDatesChange={setCustomDates}
                        />
                    </div>
                    <Button variant="outline" className="gap-2 self-start rounded-xl sm:self-auto" onClick={refresh} disabled={!canLoadOrders || page.isFetching || summary.isFetching}>
                        {page.isFetching || summary.isFetching
                            ? <Loader2 className="h-4 w-4 animate-spin" />
                            : <RefreshCw className="h-4 w-4" />}
                        {t('common.refresh', { defaultValue: 'Refresh' })}
                    </Button>
                </div>
            </div>

            {(features.data_mode === 'local' || features.data_mode === 'demo') && (
                <Card className="border-amber-500/20 bg-amber-500/5">
                    <CardContent className="p-5 text-sm text-amber-700 dark:text-amber-300">
                        {t('settings.marketplace.localUnsupported', {
                            defaultValue: 'Marketplace publishing and order management are available only for cloud and hybrid workspaces.'
                        })}
                    </CardContent>
                </Card>
            )}

            <EcommerceSummaryCards
                summary={summary.data}
                totalOrdersTrend={totalOrdersTrend}
                canOpenAnalytics={canOpenAnalytics}
                onOpenAnalytics={openAnalytics}
            />
            {(summary.error || (page.error && page.data)) && (
                <p role="alert" className="text-sm text-destructive">{t('ecommerce.loadOrdersFailed')}</p>
            )}

            <Card>
                <CardHeader className="gap-4 lg:flex-row lg:items-center lg:justify-between">
                    <div className="w-full space-y-4">
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                                <CardTitle>{t('ecommerce.orders', { defaultValue: 'Orders' })}</CardTitle>

                                {!isMobile() && (
                                    <div className="flex items-center self-start rounded-xl border border-border/60 bg-muted/30 p-1 sm:self-auto">
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            allowViewer={true}
                                            onClick={() => setViewMode('table')}
                                            className={cn(
                                                'h-8 gap-1.5 rounded-lg px-3 text-[10px] font-bold uppercase tracking-wide transition-all',
                                                viewMode === 'table'
                                                    ? 'bg-primary text-primary-foreground shadow-sm'
                                                    : 'text-muted-foreground hover:bg-background hover:text-foreground'
                                            )}
                                        >
                                            <List className="h-3.5 w-3.5" />
                                            {t('orders.view.table') || 'Details'}
                                        </Button>
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            allowViewer={true}
                                            onClick={() => setViewMode('grid')}
                                            className={cn(
                                                'h-8 gap-1.5 rounded-lg px-3 text-[10px] font-bold uppercase tracking-wide transition-all',
                                                viewMode === 'grid'
                                                    ? 'bg-primary text-primary-foreground shadow-sm'
                                                    : 'text-muted-foreground hover:bg-background hover:text-foreground'
                                            )}
                                        >
                                            <LayoutGrid className="h-3.5 w-3.5" />
                                            {t('orders.view.grid') || 'Grid'}
                                        </Button>
                                    </div>
                                )}
                            </div>
                        </div>

                        <div className="flex flex-col gap-2 xl:flex-row xl:items-center">
                            <div className="relative min-w-0 flex-1">
                                <Search className="pointer-events-none absolute start-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                                <Input
                                    value={search}
                                    onChange={(event) => setSearch(event.target.value)}
                                    allowViewer={true}
                                    placeholder={t('marketplace.searchOrders', { defaultValue: 'Search orders...' })}
                                    className="h-10 rounded-xl border-border/70 bg-background ps-10 shadow-sm transition-shadow focus-visible:shadow-md"
                                />
                            </div>

                            <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
                                <FilterDropdown
                                    dir={pageDirection}
                                    value={statusFilter}
                                    label={t('common.status') || 'Status'}
                                    hasActiveFilter={statusFilter !== 'all'}
                                    options={(['all', 'pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'] as MarketplaceOrderFilter[]).map((value) => ({
                                        value,
                                        icon: statusFilterIcons[value],
                                        label: value === 'all'
                                            ? (t('common.all') || 'All')
                                            : t(`ecommerce.status.${value}`, { defaultValue: value }),
                                    }))}
                                    onValueChange={setStatusFilter}
                                />
                            </div>
                        </div>
                        <AppPagination
                            currentPage={pageBounds.currentPage}
                            pageCount={pageBounds.pageCount}
                            totalCount={page.data?.totalCount ?? 0}
                            pageSize={pagination.pageSize}
                            onPageChange={(pageNumber) => table.setPageIndex(pageNumber - 1)}
                            onPageSizeChange={(pageSize) => table.setPageSize(pageSize)}
                            pageSizeOptions={ECOMMERCE_PAGE_SIZE_OPTIONS}
                        />
                    </div>
                </CardHeader>

                {page.isLoading && !page.data ? (
                    <div className="mx-5 mb-5 flex min-h-48 items-center justify-center gap-3 rounded-2xl border border-border/60 bg-card/70 p-5 text-muted-foreground">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {t('common.loading', { defaultValue: 'Loading...' })}
                    </div>
                ) : page.error && !page.data ? (
                    <div className="mx-5 mb-5 flex min-h-48 flex-col items-center justify-center gap-3 rounded-2xl border border-border/60 bg-card/70 p-5 text-center">
                        <p className="text-sm text-muted-foreground">{t('ecommerce.loadOrdersFailed')}</p>
                        <Button variant="outline" className="gap-2" onClick={refresh}>
                            <RefreshCw className="h-4 w-4" />
                            {t('common.refresh', { defaultValue: 'Refresh' })}
                        </Button>
                    </div>
                ) : visibleOrders.length === 0 ? (
                    <div className="px-5 pb-5">
                        <Card className="border-dashed border-border/60 bg-card/50">
                            <CardContent className="flex flex-col items-center gap-3 p-10 text-center">
                                <PackageSearch className="h-10 w-10 text-muted-foreground/50" />
                                <div className="space-y-1">
                                    <h2 className="text-xl font-black">{t('ecommerce.noOrders', { defaultValue: 'No marketplace orders yet' })}</h2>
                                    <p className="text-sm text-muted-foreground">
                                        {t('ecommerce.noOrdersHint', { defaultValue: 'New inquiry orders from your public store will appear here.' })}
                                    </p>
                                </div>
                            </CardContent>
                        </Card>
                    </div>
                ) : (isMobile() || viewMode === 'grid') ? renderOrderGrid() : renderOrderTable()}
            </Card>
            <OrderAnalyticsDialog
                open={totalOrdersAnalyticsOpen && canOpenAnalytics}
                onOpenChange={setTotalOrdersAnalyticsOpen}
                metric="orders"
                periods={analyticsPeriods}
                now={analyticsNow}
                data={analyticsQuery.data}
                isLoading={analyticsQuery.isLoading && totalOrdersAnalyticsOpen}
                error={analyticsQuery.error}
                onRetry={() => { void analyticsQuery.refetch() }}
                isOfflineCache={analyticsQuery.isOfflineCache}
                workspaceCurrency={workspaceCurrency}
                iqdPreference={features.iqd_display_preference}
                convertOrderValue={convertOrderValueForAnalytics}
            />
            <OrderAnalyticsDialog
                open={orderValueAnalyticsOpen && canOpenAnalytics}
                onOpenChange={setOrderValueAnalyticsOpen}
                metric="value"
                periods={analyticsPeriods}
                now={analyticsNow}
                data={analyticsQuery.data}
                isLoading={analyticsQuery.isLoading && orderValueAnalyticsOpen}
                error={analyticsQuery.error}
                onRetry={() => { void analyticsQuery.refetch() }}
                isOfflineCache={analyticsQuery.isOfflineCache}
                workspaceCurrency={workspaceCurrency}
                iqdPreference={features.iqd_display_preference}
                convertOrderValue={convertOrderValueForAnalytics}
            />
        </div>
    )
}

export function Ecommerce() {
    const { t } = useTranslation()
    const { toast } = useToast()
    const { user } = useAuth()
    const queryClient = useQueryClient()
    const [detailMatch, params] = useRoute('/ecommerce/:orderId')
    const [, navigate] = useLocation()
    const [isSaving, setIsSaving] = useState(false)
    const [advancementProgress, setAdvancementProgress] = useState<MarketplaceOrderAdvancementProgress | null>(null)
    const [settlementTarget, setSettlementTarget] = useState<PaymentObligation | null>(null)
    const [isSubmittingSettlement, setIsSubmittingSettlement] = useState(false)
    const [isOpeningCollection, setIsOpeningCollection] = useState(false)
    const isOpeningCollectionRef = useRef(false)
    const isSavingRef = useRef(false)
    const deferredOrderRefreshRef = useRef(false)
    const activeOrderId = detailMatch ? params?.orderId : undefined
    const detailQuery = useMarketplaceOrderDetail(user?.workspaceId, activeOrderId, {
        userId: user?.id,
        role: user?.role
    })
    const activeOrder = detailQuery.data ?? null
    const detailProductIds = useMemo(() => [...new Set(activeOrder?.items.map((item) => item.product_id) ?? [])], [activeOrder])
    const detailProducts = useProductsByIds(user?.workspaceId, detailProductIds)
    const detailProductImageUrls = useMemo(
        () => createMarketplaceProductImageUrls(detailProducts),
        [detailProducts]
    )

    const invalidateMarketplaceOrders = async (workspaceId = user?.workspaceId) => {
        if (!workspaceId) return
        await queryClient.invalidateQueries({ queryKey: queryKeys.ecommerce.all(workspaceId) })
    }

    useEffect(() => {
        const handleMarketplaceOrderChange = (event: Event) => {
            const detail = (event as CustomEvent<MarketplaceOrderRefreshDetail>).detail
            const disposition = getMarketplaceOrderRefreshDisposition({
                eventWorkspaceId: detail?.workspaceId,
                activeWorkspaceId: user?.workspaceId,
                source: detail?.source,
                isTransitioning: isSavingRef.current
            })
            if (disposition === 'ignore') return
            if (disposition === 'defer') {
                deferredOrderRefreshRef.current = true
                return
            }
            void queryClient.invalidateQueries({ queryKey: queryKeys.ecommerce.all(user?.workspaceId) })
        }

        window.addEventListener(MARKETPLACE_ORDER_REFRESH_EVENT, handleMarketplaceOrderChange)
        return () => window.removeEventListener(MARKETPLACE_ORDER_REFRESH_EVENT, handleMarketplaceOrderChange)
    }, [user?.workspaceId, queryClient])

    const openRecordCollection = async (salesOrderId: string) => {
        if (!user?.workspaceId) {
            return
        }
        const workspaceId = user.workspaceId

        if (isOpeningCollectionRef.current) {
            return
        }

        isOpeningCollectionRef.current = true
        try {
            await runCrudOperation({
                action: 'read',
                entityKey: 'salesOrder',
                entityId: salesOrderId,
                workspaceId
            }, async (trace) => {
                await measureMarketplaceCollectionStage(
                    trace,
                    'crudDebugger.stages.salesOrderCollectionOpen',
                    'interaction',
                    () => setIsOpeningCollection(true)
                )

                let salesOrder = await measureMarketplaceCollectionStage(
                    trace,
                    'crudDebugger.stages.salesOrderLocalRead',
                    'data',
                    () => db.sales_orders.get(salesOrderId),
                    'crudDebugger.details.dexiePersistence'
                )

                if (!salesOrder || salesOrder.isDeleted) {
                    await measureMarketplaceCollectionStage(
                        trace,
                        'crudDebugger.stages.salesOrderCollectionHydration',
                        'network',
                        () => hydrateMarketplaceCollectionDependencies(workspaceId, salesOrderId),
                        'crudDebugger.details.salesOrderCollectionHydrationBoundary'
                    )
                    salesOrder = await measureMarketplaceCollectionStage(
                        trace,
                        'crudDebugger.stages.salesOrderLocalRead',
                        'data',
                        () => db.sales_orders.get(salesOrderId),
                        'crudDebugger.details.dexiePersistence'
                    )
                }

                if (!salesOrder || salesOrder.isDeleted) {
                    await measureMarketplaceCollectionStage(
                        trace,
                        'crudDebugger.stages.salesOrderCollectionUnavailable',
                        'application',
                        () => toast({
                            title: t('common.error', { defaultValue: 'Error' }),
                            description: t('ecommerce.salesOrderForCollectionUnavailable', {
                                defaultValue: 'The sales order could not be loaded for collection.'
                            }),
                            variant: 'destructive'
                        })
                    )
                    return
                }

                const collectionOrder = salesOrder
                if (collectionOrder.isPaid) {
                    await measureMarketplaceCollectionStage(
                        trace,
                        'crudDebugger.stages.salesOrderCollectionAlreadyPaid',
                        'application',
                        () => toast({
                            title: t('common.success', { defaultValue: 'Success' }),
                            description: t('orders.details.fullySettled', { defaultValue: 'Fully settled' })
                        })
                    )
                    return
                }

                const obligation = await measureMarketplaceCollectionStage(
                    trace,
                    'crudDebugger.stages.salesOrderCollectionPreparation',
                    'application',
                    () => buildMarketplaceCollectionObligation(collectionOrder)
                )
                await measureMarketplaceCollectionStage(
                    trace,
                    'crudDebugger.stages.salesOrderCollectionDialog',
                    'interaction',
                    () => setSettlementTarget(obligation)
                )
            })
        } catch (error) {
            toast({
                title: t('common.error', { defaultValue: 'Error' }),
                description: error instanceof Error ? error.message : 'Failed to open collection dialog',
                variant: 'destructive'
            })
        } finally {
            isOpeningCollectionRef.current = false
            setIsOpeningCollection(false)
        }
    }

    const handleCollectionSettlement = async (input: {
        paymentMethod: WorkspacePaymentMethod
        paidAt: string
        idempotencyKey?: string
        note?: string
        accountId?: string | null
        accountNameSnapshot?: string | null
    }) => {
        if (!user?.workspaceId || !settlementTarget) {
            return
        }
        const workspaceId = user.workspaceId
        const createdBy = user.id || null
        const target = settlementTarget

        setIsSubmittingSettlement(true)
        try {
            await runCrudOperation({
                action: 'update',
                entityKey: 'salesOrder',
                entityId: target.sourceRecordId,
                workspaceId
            }, async (trace) => {
                await measureMarketplaceCollectionStage(
                    trace,
                    'crudDebugger.stages.salesOrderCollectionSubmit',
                    'application',
                    () => recordObligationSettlement(workspaceId, target, {
                        ...input,
                        createdBy
                    }, trace),
                    'crudDebugger.details.salesOrderCollectionSubmitBoundary'
                )

                toast({
                    title: t('common.success', { defaultValue: 'Success' }),
                    description: t('ecommerce.collectionRecorded', { defaultValue: 'Collection recorded and the order is now marked as paid.' })
                })
                setSettlementTarget(null)
                await measureMarketplaceCollectionStage(
                    trace,
                    'crudDebugger.stages.salesOrderCollectionRefresh',
                    'response',
                    () => invalidateMarketplaceOrders(workspaceId),
                    'crudDebugger.details.salesOrderCollectionRefreshBoundary'
                )
                notifyMarketplaceOrdersChanged({ workspaceId, source: 'local' })
            })
        } catch (error) {
            toast({
                title: t('common.error', { defaultValue: 'Error' }),
                description: error instanceof Error ? error.message : 'Failed to record collection',
                variant: 'destructive'
            })
        } finally {
            setIsSubmittingSettlement(false)
        }
    }

    const callMarketplaceOrderTransition = async (
        orderId: string,
        nextStatus: MarketplaceOrderStatus,
        cancelReason?: string
    ): Promise<MarketplaceTransitionResponse | null> => {
        const result = await runSupabaseAction('ecommerce.transitionOrder', () => executeMarketplaceOrderTransition({
            rpc: (functionName, arguments_) => supabase.rpc(
                functionName,
                arguments_ as MarketplaceOrderTransitionArguments
            ) as unknown as PromiseLike<{
                data: MarketplaceTransitionResponse | null
                error: unknown | null
            }>,
            orderId,
            nextStatus,
            cancelReason
        }))

        return result
    }

    const refreshAfterOrderTransition = async () => {
        if (!user?.workspaceId) {
            throw new Error(t('ecommerce.transitionRefreshFailed', {
                defaultValue: 'The order advanced, but its updated status could not be loaded. Automatic advancement stopped.'
            }))
        }

        const namespace = queryKeys.ecommerce.all(user.workspaceId)
        await queryClient.invalidateQueries({ queryKey: namespace, refetchType: 'none' })
        await queryClient.refetchQueries({ queryKey: namespace, type: 'active' }, { throwOnError: true })
        const refreshedDetail = detailMatch && params?.orderId
            ? queryClient.getQueryData<MarketplaceOrderRecord | null>(queryKeys.ecommerce.detail(
                user.workspaceId,
                params.orderId,
                { userId: user.id, role: user.role }
            ))
            : undefined
        if (detailMatch && params?.orderId && !refreshedDetail) {
            throw new Error(t('ecommerce.transitionRefreshFailed', {
                defaultValue: 'The order advanced, but its updated status could not be loaded. Automatic advancement stopped.'
            }))
        }

        notifyMarketplaceOrdersChanged({ workspaceId: user.workspaceId, source: 'local' })
    }

    const beginOrderTransition = () => {
        if (isSavingRef.current) return false
        isSavingRef.current = true
        setIsSaving(true)
        return true
    }

    const finishOrderTransition = () => {
        isSavingRef.current = false
        setIsSaving(false)
        if (deferredOrderRefreshRef.current) {
            deferredOrderRefreshRef.current = false
            void invalidateMarketplaceOrders()
        }
    }

    const transitionOrder = async (orderId: string, nextStatus: MarketplaceOrderStatus, cancelReason?: string) => {
        if (!beginOrderTransition()) return

        try {
            const data = await callMarketplaceOrderTransition(orderId, nextStatus, cancelReason)
            await refreshAfterOrderTransition()
            toast({
                title: t('common.success', { defaultValue: 'Success' }),
                description: data?.warning
                    || t('ecommerce.transitionSuccess', { defaultValue: 'Marketplace order updated successfully.' })
            })
        } catch (error) {
            toast({
                title: t('common.error', { defaultValue: 'Error' }),
                description: normalizeSupabaseActionError(error).message
                    || t('ecommerce.transitionFailed', { defaultValue: 'Failed to update marketplace order.' }),
                variant: 'destructive'
            })
        } finally {
            finishOrderTransition()
        }
    }

    const advanceOrderToStatus = async (
        order: MarketplaceOrderRecord,
        targetStatus: MarketplaceOrderStatus,
        showProgress = false
    ) => {
        const path = getMarketplaceOrderAdvancementPath(order.status, targetStatus)
        if (!path || !beginOrderTransition()) return

        if (showProgress) {
            setAdvancementProgress({
                orderId: order.id,
                orderNumber: order.order_number,
                targetStatus,
                path,
                completedCount: 0
            })
        }

        try {
            const results = await runMarketplaceOrderAdvancement({
                currentStatus: order.status,
                targetStatus,
                advanceStep: (nextStatus) => callMarketplaceOrderTransition(order.id, nextStatus),
                afterStep: async () => {
                    await refreshAfterOrderTransition()
                    if (showProgress) {
                        setAdvancementProgress((current) => current?.orderId === order.id
                            ? {
                                ...current,
                                completedCount: Math.min(current.completedCount + 1, current.path.length)
                            }
                            : current)
                    }
                }
            })
            if (!results) {
                throw new Error(t('ecommerce.transitionFailed', {
                    defaultValue: 'Failed to update marketplace order.'
                }))
            }

            const shippingResult = results.find((result) => result?.status === 'shipped' && result.sales_order_id)
            const warning = results.find((result) => result?.warning)?.warning
            if (showProgress) setAdvancementProgress(null)
            toast({
                title: t('common.success', { defaultValue: 'Success' }),
                description: warning || t('ecommerce.advanceSequenceSuccess', {
                    defaultValue: 'Order advanced to {{status}}.',
                    status: t(`ecommerce.status.${targetStatus}`, { defaultValue: targetStatus })
                })
            })

            if (shippingResult?.sales_order_id) {
                await openRecordCollection(shippingResult.sales_order_id)
            }
        } catch (error) {
            if (showProgress) setAdvancementProgress(null)
            toast({
                title: t('common.error', { defaultValue: 'Error' }),
                description: normalizeSupabaseActionError(error).message
                    || t('ecommerce.transitionFailed', { defaultValue: 'Failed to update marketplace order.' }),
                variant: 'destructive'
            })
        } finally {
            if (showProgress) setAdvancementProgress(null)
            finishOrderTransition()
        }
    }

const editMarketplaceOrderItems = async (orderId: string, items: MarketplaceOrderItemRecord[]) => {
        try {
            const { error } = await runSupabaseAction('ecommerce.editOrderItems', () =>
                supabase.rpc('edit_marketplace_order_items', {
                    order_id: orderId,
                    items
                })
            ) as { data: unknown; error: unknown | null }

            if (error) {
                throw error
            }

            await invalidateMarketplaceOrders()
            if (user?.workspaceId) {
                notifyMarketplaceOrdersChanged({
                    workspaceId: user.workspaceId,
                    source: 'local'
                })
            }
            toast({
                title: t('common.success', { defaultValue: 'Success' }),
                description: t('ecommerce.itemsEdited', { defaultValue: 'Order items updated.' })
            })
        } catch (error) {
            const message = normalizeSupabaseActionError(error).message
            const normalizedMessage = message.toLocaleLowerCase()
            const storageSelectionFailed = normalizedMessage.includes('storage') && (
                normalizedMessage.includes('not available')
                || normalizedMessage.includes('not assigned')
                || normalizedMessage.includes('required')
            )
            toast({
                title: t('common.error', { defaultValue: 'Error' }),
                description: message.includes('Shipped, delivered, and cancelled marketplace orders cannot be edited')
                    ? t('ecommerce.shippedOrderItemsBlocked', { defaultValue: 'Items cannot be changed after the order ships.' })
                    : storageSelectionFailed
                        ? t('ecommerce.addItemStorageSaveFailed', {
                            defaultValue: 'The product is no longer available in that storage. Remove it and add it again using an available storage.'
                        })
                        : t('ecommerce.editItemsFailed', { defaultValue: 'Failed to update order items.' }),
                variant: 'destructive'
            })
            throw error
        }
    }

    if (!user?.workspaceId) {
        return null
    }

    if (detailMatch && params?.orderId && activeOrder) {
        return (
            <>
                <EcommerceDetailView
                    order={activeOrder}
                    productImageUrls={detailProductImageUrls}
                    isSaving={isSaving}
                    isOpeningCollection={isOpeningCollection}
                    onAdvance={(targetStatus, mode = 'manual') => advanceOrderToStatus(
                        activeOrder,
                        targetStatus,
                        mode === 'automatic'
                    )}
                    onCancel={(reason) => transitionOrder(activeOrder.id, 'cancelled', reason)}
                    onRecordCollection={openRecordCollection}
                    onSaveItems={editMarketplaceOrderItems}
                />

                <MarketplaceOrderAdvancementDialog progress={advancementProgress} />

                <SettlementDialog
                    open={!!settlementTarget}
                    onOpenChange={(open) => {
                        if (!open) {
                            setSettlementTarget(null)
                        }
                    }}
                    obligation={settlementTarget}
                    isSubmitting={isSubmittingSettlement}
                    onSubmit={handleCollectionSettlement}
                />
            </>
        )
    }

    if (detailMatch && params?.orderId) {
        return (
            <Card className="min-h-56">
                <CardContent className="flex min-h-56 flex-col items-center justify-center gap-4 text-center">
                    {detailQuery.isLoading
                        ? <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                        : <PackageSearch className="h-8 w-8 text-muted-foreground/60" />}
                    <p className="text-sm text-muted-foreground">
                        {detailQuery.isLoading ? t('common.loading', { defaultValue: 'Loading...' })
                            : detailQuery.error ? t('ecommerce.loadOrdersFailed') : t('common.noData', { defaultValue: 'No data available' })}
                    </p>
                    {!detailQuery.isLoading && (
                        <Button variant="outline" className="gap-2" onClick={() => navigate('/ecommerce')}>
                            <ArrowLeft className="h-4 w-4" />
                            {t('common.back', { defaultValue: 'Back' })}
                        </Button>
                    )}
                </CardContent>
            </Card>
        )
    }

    return (
        <>
            <EcommerceListView
                workspaceId={user.workspaceId}
                userId={user.id}
                userRole={user.role}
            />

            <MarketplaceOrderAdvancementDialog progress={advancementProgress} />

            <SettlementDialog
                open={!!settlementTarget}
                onOpenChange={(open) => {
                    if (!open) {
                        setSettlementTarget(null)
                    }
                }}
                obligation={settlementTarget}
                isSubmitting={isSubmittingSettlement}
                onSubmit={handleCollectionSettlement}
            />
        </>
    )
}
