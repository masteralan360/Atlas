import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ModulePageFreshness } from '@/ui/components/ModulePageFreshness'
import { Archive, ArrowDown, ArrowUp, ArrowUpDown, BadgeCheck, BadgeDollarSign, BarChart3, CalendarDays, ChevronDown, CircleCheck, CircleDashed, CircleDollarSign, ClipboardCheck, Clock3, CreditCard, EllipsisVertical, Eye, LayoutGrid, List, ListFilter, Loader2, Lock, Package, PackageCheck, PackagePlus, Pencil, Plus, Printer, RefreshCw, RotateCcw, Search, ShoppingCart, SlidersHorizontal, Trash2, Truck, Unlink, UsersRound, Wallet, Warehouse, XCircle, type LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { getLocalizedOrderError } from '@/lib/orderErrors'
import { isEditableUnpaidReservedSalesOrder } from '@/lib/orderEditability'
import { getPaymentMethodLabel as getSalesOrderPaymentMethodLabel, ORDER_FINANCING_PAYMENT_METHODS, STANDARD_PAYMENT_METHODS, type PaymentMethodOption } from '@/lib/paymentMethods'
import { useLocation, useRoute } from 'wouter'

import { SalesOrderFormPage } from '@/ui/components/orders/SalesOrderFormPage'
import { PurchaseOrderFormPage } from '@/ui/components/orders/PurchaseOrderFormPage'

const DeveloperTestButton = import.meta.env.DEV && __ATLAS_DEV_TESTING__
    ? lazy(() => import('@/dev/testing/DeveloperTestButton'))
    : null

import { useAuth } from '@/auth'
import { UiAccessGate } from '@/context/UiAccessContext'
import { useDateRange, type DateRangeType } from '@/context/DateRangeContext'
import { useExchangeRate } from '@/context/ExchangeRateContext'
import { getLanguageDirection } from '@/lib/i18nRouting'
import { formatLocalizedMonthYear } from '@/lib/monthDisplay'
import { getReportOriginId } from '@/lib/printIdentity'
import {
    buildCustomTemplateLayoutPdf,
    createCustomTemplatePreview,
    getCustomTemplatePrintLanguageWarning,
    getCustomTemplateTarget,
    getStoredCustomTemplateLabel,
    isCustomTemplatePrintLanguageCompatible,
    readCustomTemplateLayout,
    resolveCustomTemplatePrintLanguage,
    SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY,
    type StoredCustomTemplateRow
} from '@/lib/customTemplates'
import { fetchCachedCustomTemplates } from '@/lib/cachedCustomTemplates'
import { buildSalesOrdersProductsReport } from '@/lib/salesOrdersProductsReport'
import type { CustomTemplateLayout } from '@/lib/printPreviewEditorStore'
import { buildOrderExchangeRatesSnapshot, convertCurrencyAmountWithLiveRates, getAppliedCurrencyConversion, getPrimaryExchangeDetails } from '@/lib/orderCurrency'
import { ORDER_DECIMAL_STEP, roundOrderValue } from '@/lib/orderPrecision'
import { isBelowMinimumSellingPrice } from '@/lib/minimumSellingPrice'
import { getDateRangeBounds } from '@/lib/dateRangeFilters'
import { getOrderAnalyticsPeriods } from '@/lib/orderPeriodAnalytics'
import { usePaginationBounds, usePaginationState } from '@/hooks/usePaginationState'
import { createSalesOrderModuleWideIntegrityAuditAdapter } from '@/lib/integrityAudit/salesOrderModuleWide'
import { createPurchaseOrderModuleWideIntegrityAuditAdapter } from '@/lib/integrityAudit/purchaseOrderModuleWide'
import { isPurchaseOrderIntegrityAuditEligible } from '@/lib/integrityAudit/purchaseOrderAudit'
import {
    createOrdersPaginationState,
    ORDERS_PAGE_SIZE_OPTIONS,
    ORDERS_PAGE_SIZE_STORAGE_KEY
} from '@/lib/ordersListPagination'
import { formatCurrency, formatDate, formatLocalDateTimeValue, generateId, parseLocalDateTimeValue } from '@/lib/utils'
import { generateTemplatePdf, type PrintFormat } from '@/services/pdfGenerator'
import {
    createPurchaseOrder,
    createSalesOrder,
    approvePurchaseOrderRequest,
    approveSalesOrderRequest,
    deletePurchaseOrder,
    deleteSalesOrder,
    getOrderBalanceAmount,
    getOrderPaidAmount,
    getOrderPaymentStatus,
    isDraftOrderLoanRepaymentPending,
    getActiveSalesOrderAgentAssignments,
    getPrimaryStorageFromList,
    isOrderApprovalRequested,
    findLatestUnreversedPaymentTransaction,
    lockPurchaseOrder,
    lockSalesOrder,
    recordObligationSettlement,
    reversePaymentTransaction,
    shouldCreatePurchaseCostBatch,
    updatePurchaseOrder,
    updatePurchaseOrderStatus,
    updateSalesOrder,
    updateSalesOrderStatus,
    useCustomers,
    useInventory,
    useProducts,
    useProductsByIds,
    useBusinessPartnersLoading,
    useOrdersListPage,
    useSalesOrderAgentAssignmentsForOrders,
    useWorkspaceUsers,
    useStorages,
    useStorageAccess,
    useSuppliers,
    type CurrencyCode,
    type PaymentAccount,
    type PaymentObligation,
    type PaymentTransaction,
    type PurchaseOrder,
    type PurchaseOrderItem,
    type PurchaseOrderStatus,
    type SalesOrder,
    type SalesOrderItem,
    type SalesOrderStatus,
    type WorkspacePaymentMethod
} from '@/local-db'
import type { OrdersListAdvancedFilters, OrdersListInstallmentFilter, OrdersListSort } from '@/local-db/ordersList'
import { useWorkspace } from '@/workspace/WorkspaceContext'
import { hasEffectiveSalesAgentCommissionPermission, useSalesOrderHidePermissions, useWorkspacePermissions } from '@/permissions'
import { isMobile } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { DateRangeBadge } from '@/ui/components/DateRangeBadge'
import { Input } from '@/ui/components/input'
import { SettlementDialog } from '@/ui/components/payments/SettlementDialog'
import { PrintFlow } from '@/ui/components/PrintFlow'
import { DateRangeFilters } from '@/ui/components/DateRangeFilters'
import { SalesOrderAnalyticsDialog } from '@/ui/components/orders/SalesOrderAnalyticsDialog'
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  AppDialog,
  AppDialogBody,
  AppDialogContent,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
  DateTimePicker,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  PaymentMethodSelect,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  useToast,
  AppPagination,
  CurrencySelector,
} from '@/ui/components'
import { DeleteConfirmationModal } from '@/ui/components/DeleteConfirmationModal'
import { FilterDropdown } from '@/ui/components/FilterDropdown'
import { PaymentAccountSelector } from '@/ui/components/payments/PaymentAccountSelector'
import { PaymentReversalDialog, type PaymentReversalDialogInput } from '@/ui/components/payments/PaymentReversalDialog'
import { OrderDetailsView } from '@/ui/components/orders/OrderDetailsView'
import { ModuleWideIntegrityAuditDialog } from '@/ui/components/integrity-audit/ModuleWideIntegrityAuditDialog'
import { ProductMosaic } from '@/ui/components/ProductAvatars'
import { OrderListPrintTemplate } from '@/ui/components/orders/OrderPrintTemplates'
import { OrderStatusBadge } from '@/ui/components/orders/OrderStatusBadge'
import { ProductAutocompleteInput } from '@/ui/components/orders/ProductAutocompleteInput'
import { PartnerAutocompleteInput } from '@/ui/components/crm/PartnerAutocompleteInput'
import { ProductsViewModal, ProductsViewModalTrigger } from '@/ui/components/ProductsViewModal'
import { useUnitRegistry } from '@/ui/components/unitRegistry'
import {
    CommissionFeatureBoundary,
    useOptionalCommissionFeatureData
} from '@/ui/components/commissions/useCommissionAgentDirectory'
import { getWorkspaceDataMode } from '@/workspace/workspaceMode'
import { isOnline } from '@/lib/network'

type OrderTab = 'sales' | 'purchase'
type StatusFilter = 'all' | 'draft' | 'pending' | 'ordered' | 'received' | 'completed' | 'cancelled'
type PaymentFilter = 'all' | 'unpaid' | 'partial' | 'paid' | 'returned'
type EcommerceFilter = 'all' | 'ecommerce' | 'nonEcommerce'
type CommissionModeFilter = 'all' | 'payable' | 'tracked'
type SalesOrderApprovalFilter = 'all' | 'none' | 'requested' | 'approved' | 'rejected'
type SalesOrderReturnFilter = 'all' | 'none' | 'partial' | 'full'

type SalesOrderFilterDraft = Omit<OrdersListAdvancedFilters, 'minTotal' | 'maxTotal' | 'minBalance' | 'maxBalance'> & {
    minTotal: string
    maxTotal: string
    minBalance: string
    maxBalance: string
    customerName: string
    productName: string
}

const DEFAULT_SALES_ORDER_FILTERS: OrdersListAdvancedFilters = {
    currencies: [],
    installmentFilter: 'all',
    sort: 'created_desc',
}

const DEFAULT_SALES_ORDER_FILTER_DRAFT: SalesOrderFilterDraft = {
    ...DEFAULT_SALES_ORDER_FILTERS,
    minTotal: '',
    maxTotal: '',
    minBalance: '',
    maxBalance: '',
    customerName: '',
    productName: '',
}

const ORDER_FILTER_CURRENCIES: CurrencyCode[] = ['usd', 'eur', 'iqd', 'try']

function formatOrderFilterAmount(value: string) {
    const cleaned = value.replace(/[^\d.]/g, '')
    const [integerPart = '', ...fractionParts] = cleaned.split('.')
    const fractionalPart = fractionParts.join('').slice(0, 3)
    const groupedInteger = integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    return fractionParts.length > 0 ? `${groupedInteger}.${fractionalPart}` : groupedInteger
}

function parseOrderFilterAmount(value: string) {
    if (!value.trim()) return undefined
    const parsed = Number(value.replace(/,/g, ''))
    return Number.isFinite(parsed) ? parsed : Number.NaN
}

function isSalesOrderFilterDraftValid(filters: SalesOrderFilterDraft) {
    const minTotal = parseOrderFilterAmount(filters.minTotal)
    const maxTotal = parseOrderFilterAmount(filters.maxTotal)
    const minBalance = parseOrderFilterAmount(filters.minBalance)
    const maxBalance = parseOrderFilterAmount(filters.maxBalance)
    return [minTotal, maxTotal, minBalance, maxBalance].every((value) => value === undefined || Number.isFinite(value))
        && !(minTotal !== undefined && maxTotal !== undefined && minTotal > maxTotal)
        && !(minBalance !== undefined && maxBalance !== undefined && minBalance > maxBalance)
}

function toAppliedSalesOrderFilters(filters: SalesOrderFilterDraft): OrdersListAdvancedFilters {
    const minTotal = parseOrderFilterAmount(filters.minTotal)
    const maxTotal = parseOrderFilterAmount(filters.maxTotal)
    const minBalance = parseOrderFilterAmount(filters.minBalance)
    const maxBalance = parseOrderFilterAmount(filters.maxBalance)
    return {
        customerId: filters.customerId || undefined,
        productId: filters.productId || undefined,
        sourceStorageId: filters.sourceStorageId || undefined,
        approvalStatus: filters.approvalStatus || undefined,
        returnStatus: filters.returnStatus || undefined,
        paymentMethod: filters.paymentMethod || undefined,
        currencies: filters.currencies?.length ? [...filters.currencies] : [],
        minTotal,
        maxTotal,
        minBalance,
        maxBalance,
        installmentFilter: filters.installmentFilter || 'all',
        sort: filters.sort || 'created_desc',
    }
}

function advancedSalesOrderFilterCount(filters: OrdersListAdvancedFilters) {
    return [
        filters.customerId,
        filters.productId,
        filters.sourceStorageId,
        filters.approvalStatus,
        filters.returnStatus,
        filters.paymentMethod,
        filters.currencies?.length ? 'currency' : undefined,
        filters.minTotal !== undefined ? 'minTotal' : undefined,
        filters.maxTotal !== undefined ? 'maxTotal' : undefined,
        filters.minBalance !== undefined ? 'minBalance' : undefined,
        filters.maxBalance !== undefined ? 'maxBalance' : undefined,
        filters.installmentFilter && filters.installmentFilter !== 'all' ? 'installmentFilter' : undefined,
        filters.sort && filters.sort !== 'created_desc' ? 'sort' : undefined,
    ].filter(Boolean).length
}

const statusFilterIcons = {
    all: ListFilter,
    draft: Pencil,
    pending: Clock3,
    ordered: ShoppingCart,
    received: PackageCheck,
    completed: CircleCheck,
    cancelled: XCircle
} satisfies Record<StatusFilter, LucideIcon>

const paymentFilterIcons = {
    all: CreditCard,
    unpaid: Wallet,
    partial: CircleDashed,
    paid: BadgeCheck,
    returned: RotateCcw
} satisfies Record<PaymentFilter, LucideIcon>

const ecommerceFilterIcons = {
    all: ListFilter,
    ecommerce: ShoppingCart,
    nonEcommerce: List
} satisfies Record<EcommerceFilter, LucideIcon>

const commissionModeFilterIcons = {
    all: ListFilter,
    payable: CircleDollarSign,
    tracked: BadgeDollarSign
} satisfies Record<CommissionModeFilter, LucideIcon>

type FormItem = {
    id: string
    productId: string
    storageId: string
    quantity: string
    unitPrice: string
    batchNumber: string
    batchSalePrice: string
    batchExpiryDate: string
    batchManufacturingDate: string
}

type SalesFormState = {
    customerId: string
    sourceStorageId: string
    currency: CurrencyCode
    shippingAddress: string
    expectedDeliveryDate: string
    discount: string
    tax: string
    notes: string
    isPaid: boolean
    paymentMethod: string
    items: FormItem[]
}

type PurchaseFormState = {
    supplierId: string
    destinationStorageId: string
    currency: CurrencyCode
    expectedDeliveryDate: string
    discount: string
    notes: string
    isPaid: boolean
    paymentMethod: string
    items: FormItem[]
}

type DeleteTarget =
    | { type: 'sales'; order: SalesOrder }
    | { type: 'purchase'; order: PurchaseOrder }

function createEmptyItem(storageId = ''): FormItem {
    return {
        id: generateId(),
        productId: '',
        storageId,
        quantity: '1',
        unitPrice: '',
        batchNumber: '',
        batchSalePrice: '',
        batchExpiryDate: '',
        batchManufacturingDate: ''
    }
}

function roundFormAmount(value: number) {
    return roundOrderValue(value)
}

function formatStatusLabel(t: (key: string) => string, status: string) {
    const translated = t(`orders.status.${status}`)
    return translated && translated !== `orders.status.${status}` ? translated : status
}

function formatPaymentStatus(t: (key: string, options?: Record<string, unknown>) => string, order: SalesOrder | PurchaseOrder) {
    if ((order as SalesOrder).returnStatus === 'full') {
        return t('sales.return.returnedStatus') || 'Returned'
    }
    if (isDraftOrderLoanRepaymentPending(order)) {
        return t('orders.draftFinancing.pendingActivation')
    }

    const status = getOrderPaymentStatus(order)
    if (status === 'paid') return t('orders.status.paid', { defaultValue: 'Paid' })
    if (status === 'partial') return t('orders.status.partial', { defaultValue: 'Partially Paid' })
    return t('orders.status.unpaid', { defaultValue: 'Unpaid' })
}

function paymentStatusClass(order: SalesOrder | PurchaseOrder, isFullyReturnedSalesOrder: boolean) {
    if (isFullyReturnedSalesOrder) return 'text-rose-600'
    if (isDraftOrderLoanRepaymentPending(order)) return 'text-violet-600'

    const status = getOrderPaymentStatus(order)
    if (status === 'paid') return 'text-emerald-600'
    if (status === 'partial') return 'text-sky-600'
    return 'text-amber-600'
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

const ORDER_ITEM_SUMMARY_MAX_CHARACTERS = 32

function OrderItemSummary({
    items,
    className
}: {
    items: Array<{ productName: string }>
    className?: string
}) {
    const fullProductNames = items.slice(0, 2).map((item) => item.productName).join(', ')
    const productNameCharacters = Array.from(fullProductNames)
    const productNames = productNameCharacters.length > ORDER_ITEM_SUMMARY_MAX_CHARACTERS
        ? `${productNameCharacters.slice(0, ORDER_ITEM_SUMMARY_MAX_CHARACTERS - 1).join('').trimEnd()}…`
        : fullProductNames
    const remainingCount = Math.max(0, items.length - 2)
    const fullSummary = items.map((item) => item.productName).join(', ')

    return (
        <div
            className={cn('flex w-full min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap text-xs text-muted-foreground', className)}
            title={fullSummary}
            aria-label={fullSummary}
        >
            <span className="min-w-0 truncate">{productNames}</span>
            {remainingCount > 0 ? <span className="shrink-0">+{remainingCount}</span> : null}
        </div>
    )
}

function getCommonStorageId(items: Array<{ storageId?: string | null }>, fallbackStorageId = '') {
    const storageIds = Array.from(new Set(items.map((item) => item.storageId || fallbackStorageId).filter(Boolean)))
    return storageIds.length === 1 ? storageIds[0] : null
}

function buildSalesOrderPaymentObligation(order: SalesOrder): PaymentObligation {
    return {
        id: `sales-order:${order.id}`,
        workspaceId: order.workspaceId,
        sourceModule: 'orders',
        sourceType: 'sales_order',
        sourceRecordId: order.id,
        sourceSubrecordId: null,
        direction: 'incoming',
        amount: getOrderBalanceAmount(order),
        currency: order.currency,
        dueDate: (order.expectedDeliveryDate || order.actualDeliveryDate || order.updatedAt).slice(0, 10),
        counterpartyName: order.customerName,
        referenceLabel: order.orderNumber,
        title: order.customerName,
        subtitle: order.status,
        status: 'open',
        routePath: `/orders/${order.id}`,
        metadata: {
            orderStatus: order.status,
            sourceChannel: order.sourceChannel || 'manual'
        }
    }
}

function buildPurchaseOrderPaymentObligation(order: PurchaseOrder): PaymentObligation {
    return {
        id: `purchase-order:${order.id}`,
        workspaceId: order.workspaceId,
        sourceModule: 'orders',
        sourceType: 'purchase_order',
        sourceRecordId: order.id,
        sourceSubrecordId: null,
        direction: 'outgoing',
        amount: getOrderBalanceAmount(order),
        currency: order.currency,
        dueDate: (order.expectedDeliveryDate || order.actualDeliveryDate || order.updatedAt).slice(0, 10),
        counterpartyName: order.supplierName,
        referenceLabel: order.orderNumber,
        title: order.supplierName,
        subtitle: order.status,
        status: 'open',
        routePath: `/orders/${order.id}`,
        metadata: {
            orderStatus: order.status
        }
    }
}

function OrdersListView({ workspaceId, initialTab = 'sales' }: { workspaceId: string; initialTab?: OrderTab }) {
    const { t, i18n } = useTranslation()
    const pageDirection = getLanguageDirection(i18n.resolvedLanguage || i18n.language)
    const { user } = useAuth()
    const { features, workspaceName, hasCapability } = useWorkspace()
    const { permissionKeys } = useWorkspacePermissions()
    const salesOrderHidePermissions = useSalesOrderHidePermissions()
    const simpleSalesPaymentMethods = useMemo<PaymentMethodOption[]>(() => (
        (['cash', 'bank_transfer'] as const).filter((method) =>
            salesOrderHidePermissions.allowedPaymentMethods.includes(method),
        )
    ), [salesOrderHidePermissions.allowedPaymentMethods])
    const workspaceUsers = useWorkspaceUsers(workspaceId)
    const workspaceUserNamesById = useMemo(() => new Map(
        workspaceUsers.map((workspaceUser) => [workspaceUser.id, workspaceUser.name.trim()] as const)
    ), [workspaceUsers])
    const getCreatedByName = (createdBy: string | null | undefined) => {
        if (!createdBy) return t('common.unknown', { defaultValue: 'Unknown' })
        return workspaceUserNamesById.get(createdBy) || t('common.unknown', { defaultValue: 'Unknown' })
    }
    const { exchangeData, eurRates, tryRates } = useExchangeRate()
    const { toast } = useToast()
    const [, navigate] = useLocation()
    const { dateRange, customDates, dateFilterDayBoundary, setDateRange, setCustomDates } = useDateRange()
    const orderDateBounds = useMemo(() => {
        const { start, end } = getDateRangeBounds(dateRange, customDates)
        return {
            startDate: start?.toISOString(),
            endDate: end?.toISOString()
        }
    }, [customDates, dateFilterDayBoundary, dateRange])
    const previousDateRange = useMemo(
        () => getPreviousDateRange(dateRange, customDates),
        [dateRange, customDates, dateFilterDayBoundary]
    )
    const previousOrderDateBounds = useMemo(() => previousDateRange ? {
        startDate: previousDateRange.start.toISOString(),
        endDate: previousDateRange.end.toISOString()
    } : {}, [previousDateRange])
    const [activeTab, setActiveTab] = useState<OrderTab>(initialTab)
    const [analyticsNow, setAnalyticsNow] = useState(() => new Date())
    const [totalOrdersAnalyticsOpen, setTotalOrdersAnalyticsOpen] = useState(false)
    const [orderValueAnalyticsOpen, setOrderValueAnalyticsOpen] = useState(false)
    const analyticsPeriods = useMemo(
        () => getOrderAnalyticsPeriods(dateRange, customDates, analyticsNow, dateFilterDayBoundary),
        [analyticsNow, customDates, dateFilterDayBoundary, dateRange]
    )
    const canOpenSalesOrderAnalytics = activeTab === 'sales' && analyticsPeriods !== null

    useEffect(() => {
        setAnalyticsNow(new Date())
    }, [customDates, dateFilterDayBoundary, dateRange])

    useEffect(() => {
        if (activeTab !== 'sales' || !analyticsPeriods) {
            setTotalOrdersAnalyticsOpen(false)
            setOrderValueAnalyticsOpen(false)
        }
    }, [activeTab, analyticsPeriods])

    const openSalesOrderAnalytics = (metric: 'orders' | 'value') => {
        if (!canOpenSalesOrderAnalytics) return
        setAnalyticsNow(new Date())
        setTotalOrdersAnalyticsOpen(metric === 'orders')
        setOrderValueAnalyticsOpen(metric === 'value')
    }
    const [viewMode, setViewMode] = useState<'table' | 'grid'>(() => (localStorage.getItem('orders_view_mode') as 'table' | 'grid') || 'table')
    const [search, setSearch] = useState(() => {
        const hashQuery = window.location.hash.split('?')[1] ?? ''
        return new URLSearchParams(hashQuery).get('ordersReturnSearch') ?? ''
    })
    const deferredSearch = useDeferredValue(search)
    const openOrderDetails = (orderId: string) => {
        const path = `/orders/${orderId}`
        if (search === '') {
            navigate(path)
            return
        }
        const returnParams = new URLSearchParams({ ordersReturnSearch: search, ordersReturnTab: activeTab })
        navigate(`${path}?${returnParams.toString()}`)
    }
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
    const [paymentFilter, setPaymentFilter] = useState<PaymentFilter>('all')
    const [ecommerceFilter, setEcommerceFilter] = useState<EcommerceFilter>('all')
    const [commissionModeFilter, setCommissionModeFilter] = useState<CommissionModeFilter>('all')
    const [advancedSalesOrderFilters, setAdvancedSalesOrderFilters] = useState<OrdersListAdvancedFilters>(DEFAULT_SALES_ORDER_FILTERS)
    const [salesOrderFilterDraft, setSalesOrderFilterDraft] = useState<SalesOrderFilterDraft>(DEFAULT_SALES_ORDER_FILTER_DRAFT)
    const [customerFilterLabel, setCustomerFilterLabel] = useState('')
    const [productFilterLabel, setProductFilterLabel] = useState('')
    const [salesOrderFiltersOpen, setSalesOrderFiltersOpen] = useState(false)
    const [productFilterBrowseOpen, setProductFilterBrowseOpen] = useState(false)
    const [fulfillmentDateRange, setFulfillmentDateRange] = useState<DateRangeType>('allTime')
    const [fulfillmentCustomDates, setFulfillmentCustomDates] = useState({ start: '', end: '' })
    const [isFulfilledDateFilterExpanded, setIsFulfilledDateFilterExpanded] = useState(false)
    const [archivesOpen, setArchivesOpen] = useState(false)
    const [moduleWideAuditOpen, setModuleWideAuditOpen] = useState(false)
    const archivePagination = usePaginationState({
        resetOn: [activeTab, archivesOpen],
        initialPageSize: 20,
    })
    const [ordersRefreshToken, setOrdersRefreshToken] = useState(0)
    const [dialogOpen, setDialogOpen] = useState(false)
    const pagination = usePaginationState({
        resetOn: [
            activeTab,
            commissionModeFilter,
            customDates,
            dateRange,
            ecommerceFilter,
            fulfillmentCustomDates,
            fulfillmentDateRange,
            paymentFilter,
            search,
            statusFilter,
            advancedSalesOrderFilters,
        ],
        initialPageSize: createOrdersPaginationState(localStorage.getItem(ORDERS_PAGE_SIZE_STORAGE_KEY)).pageSize,
    })

    const fulfillmentBounds = useMemo(() => {
        const { start, end } = getDateRangeBounds(fulfillmentDateRange, fulfillmentCustomDates)
        return {
            startDate: start?.toISOString(),
            endDate: end?.toISOString()
        }
    }, [dateFilterDayBoundary, fulfillmentCustomDates, fulfillmentDateRange])
    const ordersPageQuery = useMemo(() => ({
        workspaceId,
        orderType: activeTab,
        createdFrom: orderDateBounds.startDate,
        createdTo: orderDateBounds.endDate,
        fulfilledFrom: fulfillmentBounds.startDate,
        fulfilledTo: fulfillmentBounds.endDate,
        status: statusFilter,
        paymentStatus: paymentFilter,
        ecommerceFilter: activeTab === 'sales' ? ecommerceFilter : 'all',
        commissionMode: activeTab === 'sales' ? commissionModeFilter : 'all',
        customerId: activeTab === 'sales' ? advancedSalesOrderFilters.customerId : undefined,
        productId: activeTab === 'sales' ? advancedSalesOrderFilters.productId : undefined,
        sourceStorageId: activeTab === 'sales' ? advancedSalesOrderFilters.sourceStorageId : undefined,
        approvalStatus: activeTab === 'sales' ? advancedSalesOrderFilters.approvalStatus : undefined,
        returnStatus: activeTab === 'sales' ? advancedSalesOrderFilters.returnStatus : undefined,
        paymentMethod: activeTab === 'sales' ? advancedSalesOrderFilters.paymentMethod : undefined,
        currencies: activeTab === 'sales' ? advancedSalesOrderFilters.currencies : [],
        minTotal: activeTab === 'sales' ? advancedSalesOrderFilters.minTotal : undefined,
        maxTotal: activeTab === 'sales' ? advancedSalesOrderFilters.maxTotal : undefined,
        minBalance: activeTab === 'sales' ? advancedSalesOrderFilters.minBalance : undefined,
        maxBalance: activeTab === 'sales' ? advancedSalesOrderFilters.maxBalance : undefined,
        installmentFilter: activeTab === 'sales' ? advancedSalesOrderFilters.installmentFilter : 'all',
        sort: activeTab === 'sales' ? advancedSalesOrderFilters.sort : 'created_desc',
        includeCommerceAttribution: activeTab === 'sales' && Boolean(features.commerce_operations),
        search: deferredSearch,
        page: pagination.currentPage,
        pageSize: pagination.pageSize,
        refreshToken: ordersRefreshToken,
        enabled: true
    }), [activeTab, advancedSalesOrderFilters, commissionModeFilter, deferredSearch, ecommerceFilter, features.commerce_operations, fulfillmentBounds.endDate, fulfillmentBounds.startDate, orderDateBounds.endDate, orderDateBounds.startDate, ordersRefreshToken, pagination.currentPage, pagination.pageSize, paymentFilter, statusFilter, workspaceId])
    const commissionData = useOptionalCommissionFeatureData()
    const salesAgentCommissionsEnabled = Boolean(commissionData)
    const canAssignSalesAgentCommissions = hasEffectiveSalesAgentCommissionPermission(
        user?.role,
        permissionKeys,
        'salesAgentCommissions.assignOrders'
    )
    const canViewAllSalesAgentAssignments = hasEffectiveSalesAgentCommissionPermission(
        user?.role,
        permissionKeys,
        'salesAgentCommissions.viewAll'
    ) || canAssignSalesAgentCommissions
    const canViewOwnSalesAgentAssignments = hasEffectiveSalesAgentCommissionPermission(
        user?.role,
        permissionKeys,
        'salesAgentCommissions.viewOwn'
    )
    const [ordersForProductsReport, setOrdersForProductsReport] = useState<SalesOrder[] | null>(null)
    const [productsReportTemplates, setProductsReportTemplates] = useState<StoredCustomTemplateRow[]>([])
    const [selectedProductsReportTemplate, setSelectedProductsReportTemplate] = useState<StoredCustomTemplateRow | null>(null)
    const [selectedOrderPrintMode, setSelectedOrderPrintMode] = useState<'orders' | 'productsReport' | null>(null)
    const ordersPage = useOrdersListPage(ordersPageQuery, undefined, { debugTraceRead: activeTab === 'sales' })
    const storageAccess = useStorageAccess(workspaceId, user?.id)
    const productsReportProductIds = useMemo(
        () => [...new Set(ordersForProductsReport?.flatMap((order) => order.items
            .map((item) => item.productId)
            .filter((productId): productId is string => Boolean(productId))) || [])],
        [ordersForProductsReport]
    )
    const productsReportProducts = useProductsByIds(workspaceId, productsReportProductIds)
    const productsReportProductUnits = useMemo(() => productsReportProducts.reduce<Record<string, string | null | undefined>>((units, product) => {
        units[product.id] = product.unit
        return units
    }, {}), [productsReportProducts])
    const productsReportData = useMemo(() => {
        if (!ordersForProductsReport) return null
        return {
            ...buildSalesOrdersProductsReport(ordersForProductsReport, productsReportProductUnits),
            generatedAt: new Date().toISOString()
        }
    }, [ordersForProductsReport, productsReportProductUnits])
    const productsReportPrintLang = features.print_lang && features.print_lang !== 'auto' ? features.print_lang : i18n.language
    const currentProductsReportTemplateLanguage = resolveCustomTemplatePrintLanguage(productsReportPrintLang)
    const productsReportTarget = useMemo(
        () => getCustomTemplateTarget(SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY),
        []
    )
    const availableProductsReportTemplates = useMemo(
        () => productsReportTemplates.filter((template) => template.module_type_key === SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY
            && template.active
            && Boolean(readCustomTemplateLayout(template))),
        [productsReportTemplates]
    )
    const selectedProductsReportLayout = useMemo(
        () => selectedProductsReportTemplate
            && isCustomTemplatePrintLanguageCompatible(selectedProductsReportTemplate, currentProductsReportTemplateLanguage)
            ? readCustomTemplateLayout(selectedProductsReportTemplate)
            : null,
        [currentProductsReportTemplateLanguage, selectedProductsReportTemplate]
    )
    const activeProductsReportLayout = useMemo<CustomTemplateLayout | null>(() => {
        if (selectedProductsReportLayout) return selectedProductsReportLayout
        if (!productsReportTarget) return null
        return {
            version: 1,
            label: t('orders.productsReport.title', { defaultValue: 'Sales Orders Products Report' }),
            moduleTypeKey: SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY,
            nativeTemplateKey: productsReportTarget.nativeTemplateKey,
            page: productsReportTarget.page!,
            fields: {},
            fieldOrders: {},
            fieldLabelOverrides: {},
            annotations: [],
            texts: [],
            images: [],
            shapes: [],
            updatedAt: new Date().toISOString()
        }
    }, [productsReportTarget, selectedProductsReportLayout, t])
    const productsReportPreview = useMemo(
        () => productsReportTarget && productsReportData
            ? createCustomTemplatePreview(productsReportTarget, {
                workspaceId,
                workspaceName,
                features,
                salesOrdersProductsReportData: productsReportData,
                printLang: productsReportPrintLang
            })
            : undefined,
        [features, productsReportData, productsReportPrintLang, productsReportTarget, workspaceId, workspaceName]
    )
    const buildEditableProductsReportPdf = useCallback(async (
        layout: CustomTemplateLayout,
        printLangOverride?: string,
        effectiveId?: string
    ) => {
        if (!productsReportTarget || !productsReportData) {
            throw new Error('Sales orders products report data is not available.')
        }
        return buildCustomTemplateLayoutPdf({
            target: productsReportTarget,
            layout,
            values: {},
            options: {
                workspaceId,
                workspaceName,
                features,
                salesOrdersProductsReportData: productsReportData,
                printLang: printLangOverride || productsReportPrintLang
            },
            effectiveId,
            fieldMode: 'layoutOverrides'
        })
    }, [features, productsReportData, productsReportPrintLang, productsReportTarget, workspaceId, workspaceName])
    const productsReportPrintOptions = useMemo(
        () => availableProductsReportTemplates.map((template) => ({
            format: 'a4' as const,
            template,
            label: getStoredCustomTemplateLabel(template),
            description: t('orders.productsReport.customTemplateDescription', {
                defaultValue: 'Use this saved Sales Orders Products Report layout.'
            }),
            primary: template.primary,
            allowA4Document: true,
            disabled: !isCustomTemplatePrintLanguageCompatible(template, currentProductsReportTemplateLanguage),
            warning: getCustomTemplatePrintLanguageWarning(template, currentProductsReportTemplateLanguage, t)
        })),
        [availableProductsReportTemplates, currentProductsReportTemplateLanguage, t]
    )
    const salesOrderPrintOptions = useMemo(() => {
        const defaultFormat: PrintFormat = hasCapability('a4PdfInvoices') ? 'a4' : 'receipt'
        return [
            {
                format: defaultFormat,
                nativeTemplateKey: 'orders.list',
                label: t('orders.tabs.sales', { defaultValue: 'Sales Orders' }),
                description: defaultFormat === 'receipt'
                    ? t('sales.print.receiptdesc', { defaultValue: 'Thermal receipt document' })
                    : t('sales.print.a4desc', { defaultValue: 'Detailed full-page document' })
            },
            {
                format: 'a4' as const,
                nativeTemplateKey: SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY,
                label: t('orders.productsReport.title', { defaultValue: 'Sales Orders Products Report' }),
                description: t('orders.productsReport.description', {
                    defaultValue: 'View aggregated quantities for products in the current Sales Orders list.'
                }),
                allowA4Document: true
            }
        ]
    }, [hasCapability, t])
    const handleOrderPrintSelection = useCallback(async (
        _format: PrintFormat,
        template?: StoredCustomTemplateRow,
        nativeTemplateKey?: string
    ) => {
        const requestedKey = template?.module_type_key || nativeTemplateKey
        const isProductsReport = requestedKey === SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY
        if (isProductsReport && template && !isCustomTemplatePrintLanguageCompatible(template, currentProductsReportTemplateLanguage)) return false
        try {
            const rows = await ordersPage.fetchAllMatches()
            setSelectedOrderPrintMode(isProductsReport ? 'productsReport' : 'orders')
            setSelectedProductsReportTemplate(isProductsReport ? template || null : null)
            setOrdersForProductsReport(isProductsReport ? rows as SalesOrder[] : null)
            setOrdersForPrint(isProductsReport ? null : rows)
            return true
        } catch (error) {
            console.error('[Orders] Failed to load orders for printing:', error)
            toast({ title: t('common.error'), description: t('orders.listLoadError'), variant: 'destructive' })
            return false
        }
    }, [currentProductsReportTemplateLanguage, ordersPage.fetchAllMatches, t, toast])
    const products = useProducts(workspaceId, { enabled: dialogOpen || productFilterBrowseOpen })
    const visibleProductIds = useMemo(() => [...new Set(ordersPage.rows.flatMap((order) => order.items
        .map((item) => item.productId)
        .filter((productId): productId is string => Boolean(productId))))], [ordersPage.rows])
    const pageProducts = useProductsByIds(workspaceId, visibleProductIds)
    const productImageUrls = useMemo(() => pageProducts.reduce<Record<string, string>>((imageUrls, product) => {
        const imageUrl = product.imageUrl?.trim()
        if (imageUrl) imageUrls[product.id] = imageUrl
        return imageUrls
    }, {}), [pageProducts])
    const inventory = useInventory(workspaceId, { enabled: dialogOpen })
    const storages = useStorages(dialogOpen || salesOrderFiltersOpen ? workspaceId : undefined)
    const accessibleStorages = useMemo(
        () => storages.filter((storage) => storageAccess.canAccessStorage(storage.id)),
        [storages, storageAccess]
    )
    const customers = useCustomers(dialogOpen ? workspaceId : undefined)
    const suppliers = useSuppliers(dialogOpen ? workspaceId : undefined)
    const areCustomersLoading = useBusinessPartnersLoading(dialogOpen ? workspaceId : undefined, { roles: ['customer'] })
    const areSuppliersLoading = useBusinessPartnersLoading(dialogOpen ? workspaceId : undefined, { roles: ['supplier'] })
    const defaultStorageId = getPrimaryStorageFromList(storages)?.id || ''
    const unitRegistry = useUnitRegistry(dialogOpen ? workspaceId : undefined)
    const previousOrdersPage = useOrdersListPage({
        ...ordersPageQuery,
        ...DEFAULT_SALES_ORDER_FILTERS,
        createdFrom: previousOrderDateBounds.startDate,
        createdTo: previousOrderDateBounds.endDate,
        fulfilledFrom: undefined,
        fulfilledTo: undefined,
        status: 'all',
        paymentStatus: 'all',
        ecommerceFilter: 'all',
        commissionMode: 'all',
        search: '',
        page: 1,
        pageSize: 1,
        enabled: Boolean(previousDateRange)
    })
    const archivedOrdersPage = useOrdersListPage({
        workspaceId,
        orderType: activeTab,
        page: archivePagination.currentPage,
        pageSize: archivePagination.pageSize,
        refreshToken: ordersRefreshToken,
        includeArchived: true,
        includeCommerceAttribution: activeTab === 'sales' && Boolean(features.commerce_operations),
        enabled: archivesOpen
    }, undefined, { debugTraceRead: activeTab === 'sales' })
    const archivedPagination = usePaginationBounds({
        currentPage: archivePagination.currentPage,
        setCurrentPage: archivePagination.setCurrentPage,
        totalCount: archivedOrdersPage.totalCount,
        pageSize: archivePagination.pageSize,
        isLoading: archivedOrdersPage.isLoading,
        error: archivedOrdersPage.error,
    })

    const salesOrders = activeTab === 'sales' ? ordersPage.rows as SalesOrder[] : []
    const commerceAttributionByOrderId = ordersPage.commerceAttributionByOrderId ?? {}
    const visibleSalesOrderIds = useMemo(() => salesOrders.map((order) => order.id), [salesOrders])
    const pageCommissionAssignments = useSalesOrderAgentAssignmentsForOrders(
        salesAgentCommissionsEnabled && activeTab === 'sales' ? workspaceId : undefined,
        visibleSalesOrderIds
    )
    const activeSalesAgentAssignmentsByOrderId = useMemo(() => new Map(salesOrders.flatMap((order) => {
        const assignments = getActiveSalesOrderAgentAssignments(pageCommissionAssignments, order.id)
        return assignments.length > 0 ? [[order.id, assignments] as const] : []
    })), [pageCommissionAssignments, salesOrders])
    const visibleCommissionAgentsByOrderId = useMemo(() => new Map(Array.from(activeSalesAgentAssignmentsByOrderId, ([orderId, assignments]) => {
        const agents = assignments.flatMap((assignment) => {
            const agent = commissionData?.agentById.get(assignment.agentId)
            const canSeeAgent = canViewAllSalesAgentAssignments
                || (canViewOwnSalesAgentAssignments && agent?.agent.linkedUserId === user?.id)
            return agent && canSeeAgent ? [agent] : []
        })
        return [orderId, agents] as const
    })), [activeSalesAgentAssignmentsByOrderId, canViewAllSalesAgentAssignments, canViewOwnSalesAgentAssignments, commissionData?.agentById, user?.id])
    useEffect(() => {
        setActiveTab(initialTab)
    }, [initialTab])

    useEffect(() => {
        setFulfillmentDateRange('allTime')
        setFulfillmentCustomDates({ start: '', end: '' })
        setIsFulfilledDateFilterExpanded(false)
    }, [workspaceId])

    useEffect(() => {
        localStorage.setItem('orders_view_mode', viewMode)
    }, [viewMode])

    useEffect(() => {
        const hash = window.location.hash
        const queryIndex = hash.indexOf('?')
        if (queryIndex < 0 || !new URLSearchParams(hash.slice(queryIndex + 1)).has('ordersReturnSearch')) return
        window.history.replaceState(
            window.history.state,
            '',
            `${window.location.pathname}${window.location.search}${hash.slice(0, queryIndex)}`
        )
    }, [])

    useEffect(() => {
        localStorage.setItem(ORDERS_PAGE_SIZE_STORAGE_KEY, String(pagination.pageSize))
    }, [pagination.pageSize])
    const [editingSalesOrder, setEditingSalesOrder] = useState<SalesOrder | null>(null)
    const [editingPurchaseOrder, setEditingPurchaseOrder] = useState<PurchaseOrder | null>(null)
    const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
    const [isSaving, setIsSaving] = useState(false)
    const [workflowActionByOrderId, setWorkflowActionByOrderId] = useState<Record<string, string>>({})
    const workflowActionByOrderIdRef = useRef(new Map<string, string>())
    const [lockConfirm, setLockConfirm] = useState<{ isOpen: boolean; orderId: string; type: 'sales' | 'purchase' | null }>({
        isOpen: false,
        orderId: '',
        type: null
    })
    const [cancelConfirm, setCancelConfirm] = useState<{ isOpen: boolean; orderId: string; type: 'sales' | 'purchase' | null }>({
        isOpen: false,
        orderId: '',
        type: null
    })
    const [settlementTarget, setSettlementTarget] = useState<PaymentObligation | null>(null)
    const [isSubmittingSettlement, setIsSubmittingSettlement] = useState(false)
    const [transactionToReverse, setTransactionToReverse] = useState<PaymentTransaction | null>(null)
    const [isReversingPayment, setIsReversingPayment] = useState(false)
    const [showPrintPreview, setShowPrintPreview] = useState(false)
    const [ordersForPrint, setOrdersForPrint] = useState<Array<SalesOrder | PurchaseOrder> | null>(null)
    const [ordersForAudit, setOrdersForAudit] = useState<Array<SalesOrder | PurchaseOrder> | null>(null)
    const [isLoadingFullOrderActionData, setIsLoadingFullOrderActionData] = useState(false)
    const moduleWideAuditAdapter = useMemo(
        () => createSalesOrderModuleWideIntegrityAuditAdapter(workspaceId, getWorkspaceDataMode(workspaceId)),
        [workspaceId]
    )
    const purchaseModuleWideAuditAdapter = useMemo(
        () => createPurchaseOrderModuleWideIntegrityAuditAdapter(workspaceId, getWorkspaceDataMode(workspaceId)),
        [workspaceId]
    )

    const [salesForm, setSalesForm] = useState<SalesFormState>({
        customerId: '',
        sourceStorageId: defaultStorageId,
        currency: features.default_currency,
        shippingAddress: '',
        expectedDeliveryDate: '',
        discount: '',
        tax: '',
        notes: '',
        isPaid: false,
        paymentMethod: 'cash',
        items: [createEmptyItem(defaultStorageId)]
    })

    const [purchaseForm, setPurchaseForm] = useState<PurchaseFormState>({
        supplierId: '',
        destinationStorageId: defaultStorageId,
        currency: features.default_currency,
        expectedDeliveryDate: '',
        discount: '',
        notes: '',
        isPaid: false,
        paymentMethod: 'cash',
        items: [createEmptyItem(defaultStorageId)]
    })
    const [isCancellingOrder, setIsCancellingOrder] = useState(false)
    const cancellingOrderRef = useRef(false)
    const [salesPaymentAccount, setSalesPaymentAccount] = useState<PaymentAccount | null>(null)
    const [purchasePaymentAccount, setPurchasePaymentAccount] = useState<PaymentAccount | null>(null)

    const liveRates = useMemo(() => ({
        exchangeData,
        eurRates,
        tryRates
    }), [exchangeData, eurRates, tryRates])

    const canManageOrders = user?.role === 'admin'
        || (user?.role === 'staff' && !(activeTab === 'sales'
            && permissionKeys.includes('coach')
            && !permissionKeys.includes('orders.saleOrdersAccess')))
    const hideSalesOrderTotal = activeTab === 'sales'
        && user?.role === 'staff'
        && permissionKeys.includes('coach')
    const canDeleteOrders = user?.role === 'admin'
    const canApproveOrderRequests = user?.role === 'admin'
    const availableSalesProductIdsByStorage = useMemo(() => {
        const rows = new Map<string, Set<string>>()
        for (const row of inventory) {
            if (row.quantity <= 0) {
                continue
            }

            const current = rows.get(row.storageId) ?? new Set<string>()
            current.add(row.productId)
            rows.set(row.storageId, current)
        }

        return rows
    }, [inventory])

    useEffect(() => {
        if (!defaultStorageId) {
            return
        }

        setSalesForm((current) => ({
            ...current,
            sourceStorageId: current.sourceStorageId || defaultStorageId,
            items: current.items.map((item) => !item.storageId ? { ...item, storageId: defaultStorageId } : item)
        }))
        setPurchaseForm((current) => ({
            ...current,
            destinationStorageId: current.destinationStorageId || defaultStorageId,
            items: current.items.map((item) => !item.storageId ? { ...item, storageId: defaultStorageId } : item)
        }))
    }, [defaultStorageId])

    const summaryTotalCount = ordersPage.totalCount
    const ordersPagination = usePaginationBounds({
        currentPage: pagination.currentPage,
        setCurrentPage: pagination.setCurrentPage,
        totalCount: summaryTotalCount,
        pageSize: pagination.pageSize,
        isLoading: ordersPage.isLoading,
        error: ordersPage.error,
    })
    const paginatedOrders = useMemo(() => ({
        ...ordersPage,
        currentPage: ordersPagination.currentPage
    }), [ordersPage, ordersPagination.currentPage])

    const workspaceCurrency = (features.default_currency || 'usd') as CurrencyCode
    const convertOrderValueForAnalytics = useCallback((amount: number, currency: CurrencyCode) => (
        convertCurrencyAmountWithLiveRates(amount, currency, workspaceCurrency, liveRates)
    ), [liveRates, workspaceCurrency])
    const orderValueEntries = useMemo(
        () => [...ordersPage.totalsByCurrency]
            .sort((left, right) => {
                if (left.currency === workspaceCurrency) return -1
                if (right.currency === workspaceCurrency) return 1
                return left.currency.localeCompare(right.currency)
            })
            .map((entry) => [entry.currency, entry.total] as const),
        [ordersPage.totalsByCurrency, workspaceCurrency]
    )
    const orderValueInWorkspaceCurrency = useMemo(
        () => ordersPage.totalsByCurrency.reduce((total, entry) => (
            total + convertCurrencyAmountWithLiveRates(entry.total, entry.currency as CurrencyCode, workspaceCurrency, liveRates)
        ), 0),
        [liveRates, ordersPage.totalsByCurrency, workspaceCurrency]
    )
    const pendingFulfillmentCount = activeTab === 'sales' ? ordersPage.pendingCount : 0
    const outstandingPayments = useMemo(() => ordersPage.outstandingByCurrency.reduce((summary, entry) => ({
        total: summary.total + convertCurrencyAmountWithLiveRates(entry.total, entry.currency as CurrencyCode, workspaceCurrency, liveRates),
        unpaid: summary.unpaid + entry.unpaidCount,
        partiallyPaid: summary.partiallyPaid + entry.partialCount
    }), { total: 0, unpaid: 0, partiallyPaid: 0 }), [liveRates, ordersPage.outstandingByCurrency, workspaceCurrency])
    const previousOrderCount = previousDateRange ? previousOrdersPage.totalCount : null
    const hasAdditionalTableFilters = statusFilter !== 'all'
        || paymentFilter !== 'all'
        || (activeTab === 'sales' && ecommerceFilter !== 'all')
        || (activeTab === 'sales' && commissionModeFilter !== 'all')
        || Boolean(search.trim())
        || fulfillmentDateRange !== 'allTime'
        || (activeTab === 'sales' && advancedSalesOrderFilterCount(advancedSalesOrderFilters) > 0)
    const totalOrdersTrend = !hasAdditionalTableFilters && previousOrderCount && previousOrderCount > 0
        ? ((summaryTotalCount - previousOrderCount) / previousOrderCount) * 100
        : null

    useEffect(() => {
        if (ordersPage.error) {
            console.error('[Orders] Failed to load order page:', ordersPage.error)
        }
    }, [ordersPage.error])

    const hasOrderListError = Boolean(ordersPage.error)
    const activeAdvancedSalesOrderFilterCount = advancedSalesOrderFilterCount(advancedSalesOrderFilters)
    const salesOrderFilterDraftValid = isSalesOrderFilterDraftValid(salesOrderFilterDraft)

    const openSalesOrderFilters = () => {
        setSalesOrderFilterDraft({
            ...advancedSalesOrderFilters,
            minTotal: advancedSalesOrderFilters.minTotal === undefined ? '' : formatOrderFilterAmount(String(advancedSalesOrderFilters.minTotal)),
            maxTotal: advancedSalesOrderFilters.maxTotal === undefined ? '' : formatOrderFilterAmount(String(advancedSalesOrderFilters.maxTotal)),
            minBalance: advancedSalesOrderFilters.minBalance === undefined ? '' : formatOrderFilterAmount(String(advancedSalesOrderFilters.minBalance)),
            maxBalance: advancedSalesOrderFilters.maxBalance === undefined ? '' : formatOrderFilterAmount(String(advancedSalesOrderFilters.maxBalance)),
            customerName: customerFilterLabel,
            productName: productFilterLabel,
        })
        setSalesOrderFiltersOpen(true)
    }

    const resetSalesOrderFilterDraft = () => setSalesOrderFilterDraft({
        ...DEFAULT_SALES_ORDER_FILTER_DRAFT,
        currencies: [],
    })

    const applySalesOrderFilters = () => {
        if (!salesOrderFilterDraftValid) return
        const appliedFilters = toAppliedSalesOrderFilters(salesOrderFilterDraft)
        setAdvancedSalesOrderFilters(appliedFilters)
        setCustomerFilterLabel(appliedFilters.customerId ? salesOrderFilterDraft.customerName : '')
        setProductFilterLabel(appliedFilters.productId ? salesOrderFilterDraft.productName : '')
        setSalesOrderFiltersOpen(false)
    }

    const clearSalesOrderFilters = () => {
        setAdvancedSalesOrderFilters({ ...DEFAULT_SALES_ORDER_FILTERS, currencies: [] })
        setCustomerFilterLabel('')
        setProductFilterLabel('')
        resetSalesOrderFilterDraft()
    }

    const refreshOrdersList = () => setOrdersRefreshToken((current) => current + 1)

    const loadAllFilteredOrders = async () => {
        setIsLoadingFullOrderActionData(true)
        try {
            return await ordersPage.fetchAllMatches()
        } catch (error) {
            console.error('[Orders] Failed to load all filtered orders:', error)
            toast({ title: t('common.error'), description: t('orders.listLoadError'), variant: 'destructive' })
            return null
        } finally {
            setIsLoadingFullOrderActionData(false)
        }
    }

    const handleOpenOrderPrint = async () => {
        if (ordersPage.isLoading || deferredSearch !== search) return
        setOrdersForPrint(null)
        setOrdersForProductsReport(null)
        setSelectedProductsReportTemplate(null)
        setSelectedOrderPrintMode(null)
        setShowPrintPreview(true)

        if (activeTab === 'sales' && workspaceId) {
            void fetchCachedCustomTemplates(workspaceId, {
                moduleTypeKey: SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY,
                activeOnly: true
            }).then((templates) => {
                setProductsReportTemplates(templates as StoredCustomTemplateRow[])
            }).catch((error) => {
                console.warn('[Orders] Could not load Sales Orders Products Report templates:', error)
                setProductsReportTemplates([])
            })
        } else {
            setProductsReportTemplates([])
        }
    }

    const handleOpenModuleWideAudit = async () => {
        const rows = await loadAllFilteredOrders()
        if (!rows) return
        setOrdersForAudit(rows)
        setModuleWideAuditOpen(true)
    }

    const salesPreview = useMemo(() => {
        const subtotal = salesForm.items.reduce((sum, item) => sum + ((Number(item.quantity) || 0) * (Number(item.unitPrice) || 0)), 0)
        const total = subtotal - Number(salesForm.discount || 0) + Number(salesForm.tax || 0)
        return roundFormAmount(total)
    }, [salesForm.currency, salesForm.discount, salesForm.items, salesForm.tax])
    const salesConfiguredItemsCount = useMemo(
        () => salesForm.items.filter((item) => item.productId && Number(item.quantity) > 0).length,
        [salesForm.items]
    )
    const salesMinimumPriceViolations = useMemo(() => salesForm.items.flatMap((item, lineIndex) => {
        if (user?.role !== 'staff' || !item.productId || Number(item.quantity) <= 0) return []
        const product = products.find((entry) => entry.id === item.productId)
        if (!product || product.minimumSellingPrice == null) return []
        const effectivePrice = Number(item.unitPrice) || 0
        const conversion = getAppliedCurrencyConversion(
            effectivePrice,
            salesForm.currency,
            product.currency,
            buildOrderExchangeRatesSnapshot(liveRates)
        )
        if (!conversion) {
            return [{ lineIndex, product, currencyUnavailable: true }]
        }
        return isBelowMinimumSellingPrice(user.role, conversion.convertedAmount, product.minimumSellingPrice)
            ? [{ lineIndex, product, currencyUnavailable: false }]
            : []
    }), [liveRates, products, salesForm.currency, salesForm.items, user?.role])

    const purchasePreview = useMemo(() => {
        const subtotal = purchaseForm.items.reduce((sum, item) => sum + ((Number(item.quantity) || 0) * (Number(item.unitPrice) || 0)), 0)
        const total = subtotal - Number(purchaseForm.discount || 0)
        return roundFormAmount(total)
    }, [purchaseForm.currency, purchaseForm.discount, purchaseForm.items])
    const purchaseConfiguredItemsCount = useMemo(
        () => purchaseForm.items.filter((item) => item.productId && Number(item.quantity) > 0).length,
        [purchaseForm.items]
    )

    const getDateDisplay = () => {
        if (dateRange === 'today' || dateRange === 'yesterday') {
            const start = getDateRangeBounds(dateRange, customDates).start
            return start ? formatDate(start) : ''
        }
        if (dateRange === 'month') {
            const now = new Date()
            return formatLocalizedMonthYear(now, i18n.language)
        }
        if (dateRange === 'lastMonth') {
            const now = new Date()
            return formatLocalizedMonthYear(new Date(now.getFullYear(), now.getMonth() - 1, 1), i18n.language)
        }
        if (dateRange === 'custom') {
            if (ordersPage.minCreatedAt && ordersPage.maxCreatedAt) {
                const minDate = new Date(ordersPage.minCreatedAt)
                const maxDate = new Date(ordersPage.maxCreatedAt)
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
            if (ordersPage.minCreatedAt && ordersPage.maxCreatedAt) {
                const minDate = new Date(ordersPage.minCreatedAt)
                const maxDate = new Date(ordersPage.maxCreatedAt)
                return `${t('performance.filters.from')} ${formatDate(minDate)} ${t('performance.filters.to')} ${formatDate(maxDate)}`
            }
            return t('performance.filters.allTime') || 'All Time'
        }
        return ''
    }

    const getStorageDisplayName = (storageId: string) => {
        const storage = storages.find((entry) => entry.id === storageId)
        if (!storage) {
            return t('orders.form.selectStorage', { defaultValue: 'Select Storage' })
        }

        return storage.isSystem ? (t(`storages.${storage.name.toLowerCase()}`) || storage.name) : storage.name
    }
    const multipleStoragesLabel = t('orders.form.multipleStorages', { defaultValue: 'Multiple storages' })
    const getStorageSummaryName = (items: FormItem[], fallbackStorageId: string) => {
        const commonStorageId = getCommonStorageId(items, fallbackStorageId)
        if (commonStorageId) {
            return getStorageDisplayName(commonStorageId)
        }

        return items.some((item) => item.storageId) ? multipleStoragesLabel : t('orders.form.selectStorage', { defaultValue: 'Select Storage' })
    }
    const getSalesProductOptions = (storageId: string, selectedProductId: string) => {
        const dataMode = getWorkspaceDataMode(workspaceId)
        if (dataMode !== 'local' && dataMode !== 'demo' && isOnline(workspaceId)) {
            return products
        }
        const availableIds = availableSalesProductIdsByStorage.get(storageId) ?? new Set<string>()
        return products.filter((product) => product.id === selectedProductId || availableIds.has(product.id))
    }

    const selectedCustomerName = customers.find((entry) => entry.id === salesForm.customerId)?.partnerName
        || t('orders.form.selectCustomer', { defaultValue: 'Select Customer' })
    const selectedSupplierName = suppliers.find((entry) => entry.id === purchaseForm.supplierId)?.partnerName
        || t('orders.form.selectSupplier', { defaultValue: 'Select Supplier' })
    const selectedSalesStorageName = getStorageSummaryName(salesForm.items, salesForm.sourceStorageId)
    const selectedPurchaseStorageName = getStorageSummaryName(purchaseForm.items, purchaseForm.destinationStorageId)
    const inventoryByStorageProduct = useMemo(() => new Map(
        inventory.map((row) => [`${row.storageId}:${row.productId}`, row.quantity] as const)
    ), [inventory])

    const getAvailableQuantity = (productId: string, storageId: string) => {
        if (!productId || !storageId) {
            return 0
        }

        return inventoryByStorageProduct.get(`${storageId}:${productId}`) ?? 0
    }

    const getPaymentMethodLabel = (paymentMethod: string) => {
        switch (paymentMethod) {
            case 'cash':
                return 'Cash'
            case 'bank_transfer':
                return 'Bank Transfer'
            case 'loan':
                return 'Loans'
            case 'installments':
                return 'Installments'
            case 'ecommerce':
                return 'E-Commerce'
            default:
                return paymentMethod
        }
    }

    function resetSalesForm(customerId?: string) {
        const customer = customerId ? customers.find((entry) => entry.id === customerId) : undefined
        setEditingSalesOrder(null)
        setSalesPaymentAccount(null)
        setSalesForm({
            customerId: customerId || '',
            sourceStorageId: defaultStorageId,
            currency: customer?.defaultCurrency || features.default_currency,
            shippingAddress: '',
            expectedDeliveryDate: '',
            discount: '',
            tax: '',
            notes: '',
            isPaid: false,
            paymentMethod: 'cash',
            items: [createEmptyItem(defaultStorageId)]
        })
    }

    function resetPurchaseForm(supplierId?: string) {
        const supplier = supplierId ? suppliers.find((entry) => entry.id === supplierId) : undefined
        setEditingPurchaseOrder(null)
        setPurchasePaymentAccount(null)
        setPurchaseForm({
            supplierId: supplierId || '',
            destinationStorageId: defaultStorageId,
            currency: supplier?.defaultCurrency || features.default_currency,
            expectedDeliveryDate: '',
            discount: '',
            notes: '',
            isPaid: false,
            paymentMethod: 'cash',
            items: [createEmptyItem(defaultStorageId)]
        })
    }

    function openSalesEdit(order: SalesOrder) {
        navigate(`/orders/edit/sales/${order.id}`)
    }

    function openPurchaseEdit(order: PurchaseOrder) {
        navigate(`/orders/edit/purchase/${order.id}`)
    }

    async function handleOrderSettlement(input: {
        paymentMethod: WorkspacePaymentMethod
        paidAt: string
        amount?: number
        idempotencyKey?: string
        note?: string
        accountId?: string | null
        accountNameSnapshot?: string | null
    }) {
        if (!workspaceId || !settlementTarget) {
            return
        }

        setIsSubmittingSettlement(true)
        try {
            await recordObligationSettlement(workspaceId, settlementTarget, {
                ...input,
                createdBy: user?.id || null
            })
            refreshOrdersList()
            toast({ title: settlementTarget.direction === 'incoming' ? 'Collection recorded' : 'Payment recorded' })
            setSettlementTarget(null)
        } catch (error: any) {
            toast({
                title: t('common.error') || 'Error',
                description: getLocalizedOrderError(error, t, t('payments.settlementFailed', { defaultValue: 'Failed to record settlement.' })),
                variant: 'destructive'
            })
        } finally {
            setIsSubmittingSettlement(false)
        }
    }

    async function handleOrderUnpay(order: SalesOrder | PurchaseOrder, type: 'sales' | 'purchase') {
        if (!workspaceId) {
            return
        }

        const sourceType = type === 'sales' ? 'sales_order' : 'purchase_order'
        try {
            const transaction = await findLatestUnreversedPaymentTransaction(workspaceId, {
                sourceType,
                sourceRecordId: order.id
            })
            if (!transaction) {
                throw new Error('No posted payment was found for this order.')
            }

            setTransactionToReverse(transaction)
        } catch (error: any) {
            toast({
                title: t('common.error') || 'Error',
                description: error?.message || 'Failed to reverse payment',
                variant: 'destructive'
            })
        }
    }

    async function confirmOrderPaymentReversal(input: PaymentReversalDialogInput) {
        if (!workspaceId || !transactionToReverse || isReversingPayment) return

        setIsReversingPayment(true)
        try {
            await reversePaymentTransaction(workspaceId, transactionToReverse.id, {
                ...input,
                createdBy: user?.id || null
            })
            refreshOrdersList()
            toast({ title: t('payments.reversed', { defaultValue: 'Transaction reversed' }) })
            setTransactionToReverse(null)
        } catch (error: any) {
            toast({
                title: t('common.error') || 'Error',
                description: error?.message || t('payments.reverseFailed', { defaultValue: 'Failed to reverse payment.' }),
                variant: 'destructive'
            })
        } finally {
            setIsReversingPayment(false)
        }
    }

    function applyDefaultItemPrice(tab: OrderTab, productId: string, partnerCurrency: CurrencyCode) {
        const product = products.find((entry) => entry.id === productId)
        if (!product) return ''

        const sourcePrice = tab === 'sales' ? product.price : (product.costPrice ?? 0)
        return String(convertCurrencyAmountWithLiveRates(sourcePrice, product.currency, partnerCurrency, liveRates))
    }

    function updateSalesItem(index: number, changes: Partial<FormItem>) {
        setSalesForm((current) => ({
            ...current,
            sourceStorageId: changes.storageId || current.sourceStorageId,
            items: current.items.map((item, itemIndex) => {
                if (itemIndex !== index) return item
                const next = { ...item, ...changes }
                if (changes.productId && (!item.unitPrice || changes.productId !== item.productId)) {
                    next.unitPrice = applyDefaultItemPrice('sales', changes.productId, current.currency)
                }
                return next
            })
        }))
    }

    function updatePurchaseItem(index: number, changes: Partial<FormItem>) {
        setPurchaseForm((current) => ({
            ...current,
            destinationStorageId: changes.storageId || current.destinationStorageId,
            items: current.items.map((item, itemIndex) => {
                if (itemIndex !== index) return item
                const next = { ...item, ...changes }
                if (changes.productId && (!item.unitPrice || changes.productId !== item.productId)) {
                    next.unitPrice = applyDefaultItemPrice('purchase', changes.productId, current.currency)
                    const product = products.find((entry) => entry.id === changes.productId)
                    next.batchSalePrice = product ? String(product.price) : ''
                }
                return next
            })
        }))
    }

    function buildSalesItems(orderCurrency: CurrencyCode) {
        const snapshot = buildOrderExchangeRatesSnapshot(liveRates)
        const items: SalesOrderItem[] = salesForm.items
            .filter((item) => item.productId && Number(item.quantity) > 0)
            .map((item) => {
                const product = products.find((entry) => entry.id === item.productId)
                if (!product) throw new Error('Selected product was not found')
                if (!item.storageId) throw new Error(`Select a source storage for ${product.name}`)

                const quantity = Number(item.quantity)
                const unitPrice = Number(item.unitPrice || 0)
                const productPriceConversion = getAppliedCurrencyConversion(
                    unitPrice,
                    orderCurrency,
                    product.currency,
                    snapshot
                )
                if (user?.role === 'staff' && product.minimumSellingPrice != null && !productPriceConversion) {
                    throw new Error(t('products.minimumSellingPrice.currencyUnavailable', { productName: product.name }))
                }
                return {
                    id: item.id,
                    productId: product.id,
                    storageId: item.storageId,
                    productName: product.name,
                    productSku: product.sku,
                    unit: product.unit,
                    quantity,
                    lineTotal: roundFormAmount(quantity * unitPrice),
                    originalCurrency: product.currency,
                    originalUnitPrice: productPriceConversion?.convertedAmount
                        ?? convertCurrencyAmountWithLiveRates(unitPrice, orderCurrency, product.currency, liveRates),
                    convertedUnitPrice: roundFormAmount(unitPrice),
                    settlementCurrency: orderCurrency,
                    costPrice: product.costPrice ?? 0,
                    convertedCostPrice: convertCurrencyAmountWithLiveRates(product.costPrice ?? 0, product.currency, orderCurrency, liveRates)
                }
            })

        return { items, snapshot }
    }

    function buildPurchaseItems(orderCurrency: CurrencyCode) {
        const snapshot = buildOrderExchangeRatesSnapshot(liveRates)
        const items: PurchaseOrderItem[] = purchaseForm.items
            .filter((item) => item.productId && Number(item.quantity) > 0)
            .map((item) => {
                const product = products.find((entry) => entry.id === item.productId)
                if (!product) throw new Error('Selected product was not found')
                if (!item.storageId) throw new Error(`Select a target storage for ${product.name}`)

                const quantity = Number(item.quantity)
                const unitPrice = Number(item.unitPrice || 0)
                const batchSalePrice = item.batchSalePrice === '' ? null : Number(item.batchSalePrice)
                if (batchSalePrice !== null && (!Number.isFinite(batchSalePrice) || batchSalePrice < 0)) {
                    throw new Error(`Enter a valid batch selling price for ${product.name}`)
                }
                return {
                    id: item.id,
                    productId: product.id,
                    storageId: item.storageId,
                    productName: product.name,
                    productSku: product.sku,
                    unit: product.unit,
                    quantity,
                    lineTotal: roundFormAmount(quantity * unitPrice),
                    originalCurrency: product.currency,
                    originalUnitPrice: convertCurrencyAmountWithLiveRates(unitPrice, orderCurrency, product.currency, liveRates),
                    convertedUnitPrice: roundFormAmount(unitPrice),
                    settlementCurrency: orderCurrency,
                    batchNumber: item.batchNumber.trim() || null,
                    batchSalePrice,
                    batchExpiryDate: item.batchExpiryDate || null,
                    batchManufacturingDate: item.batchManufacturingDate || null
                }
            })

        return { items, snapshot }
    }

    async function handleSalesSubmit(event: FormEvent) {
        event.preventDefault()
        if (!user?.workspaceId) return

        if (salesOrderHidePermissions.isLoading) {
            toast({
                title: t('common.error') || 'Error',
                description: t('members.permissions.salesOrderPermissionsLoading', { defaultValue: 'Sales Order permissions are still loading.' }),
                variant: 'destructive'
            })
            return
        }
        if (!salesOrderHidePermissions.isPaymentMethodAllowed(salesForm.paymentMethod)) {
            toast({
                title: t('common.error') || 'Error',
                description: t('members.permissions.salesOrderPaymentMethodNotAllowed', { defaultValue: 'This Sales Order payment method is not allowed for your account.' }),
                variant: 'destructive'
            })
            return
        }

        if (salesMinimumPriceViolations.length > 0) {
            const violation = salesMinimumPriceViolations[0]
            toast({
                title: t('common.error') || 'Error',
                description: violation.currencyUnavailable
                    ? t('products.minimumSellingPrice.currencyUnavailable', { productName: violation.product.name })
                    : t('products.minimumSellingPrice.orderLineViolation', {
                        productName: violation.product.name,
                        minimumPrice: formatCurrency(violation.product.minimumSellingPrice!, violation.product.currency, features.iqd_display_preference)
                    }),
                variant: 'destructive'
            })
            return
        }

        const customer = customers.find((entry) => entry.id === salesForm.customerId)
        if (!customer) {
            toast({ title: t('common.error') || 'Error', description: t('orders.noCustomers') || 'Add customers before creating orders.', variant: 'destructive' })
            return
        }

        setIsSaving(true)
        try {
            const { items, snapshot } = buildSalesItems(salesForm.currency)
            if (items.length === 0) throw new Error('Add at least one item')
            const sourceStorageId = getCommonStorageId(items)

            const subtotal = roundFormAmount(items.reduce((sum, item) => sum + item.lineTotal, 0))
            const discount = roundFormAmount(Number(salesForm.discount || 0))
            const tax = roundFormAmount(Number(salesForm.tax || 0))
            const total = roundFormAmount(subtotal - discount + tax)
            const primaryRate = getPrimaryExchangeDetails(salesForm.currency, features.default_currency, snapshot)

            const payload = {
                businessPartnerId: customer.id,
                customerId: customer.id,
                customerName: customer.partnerName,
                sourceStorageId,
                items,
                subtotal,
                discount,
                tax,
                total,
                currency: salesForm.currency,
                exchangeRate: primaryRate.exchangeRate,
                exchangeRateSource: primaryRate.exchangeRateSource,
                exchangeRateTimestamp: primaryRate.exchangeRateTimestamp,
                exchangeRates: snapshot,
                status: 'draft' as SalesOrderStatus,
                expectedDeliveryDate: salesForm.expectedDeliveryDate || null,
                actualDeliveryDate: null,
                isPaid: salesForm.isPaid,
                paymentStatus: salesForm.isPaid ? 'paid' as const : editingSalesOrder?.paymentStatus || 'unpaid' as const,
                paidAmount: salesForm.isPaid ? total : editingSalesOrder?.paidAmount || 0,
                balanceAmount: salesForm.isPaid ? 0 : editingSalesOrder?.balanceAmount ?? total,
                paidAt: salesForm.isPaid ? new Date().toISOString() : null,
                paymentMethod: salesForm.paymentMethod as SalesOrder['paymentMethod'],
                initialPaymentAccountId: salesForm.isPaid ? salesPaymentAccount?.id ?? null : null,
                initialPaymentAccountNameSnapshot: salesForm.isPaid ? salesPaymentAccount?.name ?? null : null,
                initialPaymentAmount: 0,
                linkedLoanId: editingSalesOrder?.linkedLoanId || null,
                isInstallmentBased: editingSalesOrder?.isInstallmentBased || false,
                installmentCount: editingSalesOrder?.installmentCount || 0,
                installmentFrequency: editingSalesOrder?.installmentFrequency || null,
                firstDueDate: editingSalesOrder?.firstDueDate || null,
                nextDueDate: editingSalesOrder?.nextDueDate || null,
                reservedAt: null,
                shippingAddress: salesForm.shippingAddress || undefined,
                notes: salesForm.notes || undefined
            }

            if (editingSalesOrder) await updateSalesOrder(editingSalesOrder.id, payload, { actingUserRole: user.role })
            else await createSalesOrder(user.workspaceId, payload, user?.id ?? null, { actingUserRole: user.role })

            refreshOrdersList()
            toast({ title: editingSalesOrder ? (t('common.save') || 'Saved') : (t('common.create') || 'Created') })
            setDialogOpen(false)
            resetSalesForm()
        } catch (error: any) {
            toast({ title: t('common.error') || 'Error', description: error?.message || 'Failed to save sales order', variant: 'destructive' })
        } finally {
            setIsSaving(false)
        }
    }

    async function handlePurchaseSubmit(event: FormEvent) {
        event.preventDefault()
        if (!user?.workspaceId) return

        const supplier = suppliers.find((entry) => entry.id === purchaseForm.supplierId)
        if (!supplier) {
            toast({ title: t('common.error') || 'Error', description: 'Add suppliers before creating purchase orders.', variant: 'destructive' })
            return
        }

        setIsSaving(true)
        try {
            const { items, snapshot } = buildPurchaseItems(purchaseForm.currency)
            if (items.length === 0) throw new Error('Add at least one item')
            const destinationStorageId = getCommonStorageId(items)

            const subtotal = roundFormAmount(items.reduce((sum, item) => sum + item.lineTotal, 0))
            const discount = roundFormAmount(Number(purchaseForm.discount || 0))
            const total = roundFormAmount(subtotal - discount)
            const primaryRate = getPrimaryExchangeDetails(purchaseForm.currency, features.default_currency, snapshot)

            const payload = {
                businessPartnerId: supplier.id,
                supplierId: supplier.id,
                supplierName: supplier.partnerName,
                destinationStorageId,
                items,
                subtotal,
                discount,
                total,
                currency: purchaseForm.currency,
                exchangeRate: primaryRate.exchangeRate,
                exchangeRateSource: primaryRate.exchangeRateSource,
                exchangeRateTimestamp: primaryRate.exchangeRateTimestamp,
                exchangeRates: snapshot,
                status: 'draft' as PurchaseOrderStatus,
                expectedDeliveryDate: purchaseForm.expectedDeliveryDate || null,
                actualDeliveryDate: null,
                isPaid: purchaseForm.isPaid,
                paymentStatus: purchaseForm.isPaid ? 'paid' as const : editingPurchaseOrder?.paymentStatus || 'unpaid' as const,
                paidAmount: purchaseForm.isPaid ? total : editingPurchaseOrder?.paidAmount || 0,
                balanceAmount: purchaseForm.isPaid ? 0 : editingPurchaseOrder?.balanceAmount ?? total,
                paidAt: purchaseForm.isPaid ? new Date().toISOString() : null,
                paymentMethod: purchaseForm.paymentMethod as PurchaseOrder['paymentMethod'],
                initialPaymentAccountId: purchaseForm.isPaid ? purchasePaymentAccount?.id ?? null : null,
                initialPaymentAccountNameSnapshot: purchaseForm.isPaid ? purchasePaymentAccount?.name ?? null : null,
                initialPaymentAmount: 0,
                linkedLoanId: editingPurchaseOrder?.linkedLoanId || null,
                isInstallmentBased: editingPurchaseOrder?.isInstallmentBased || false,
                installmentCount: editingPurchaseOrder?.installmentCount || 0,
                installmentFrequency: editingPurchaseOrder?.installmentFrequency || null,
                firstDueDate: editingPurchaseOrder?.firstDueDate || null,
                nextDueDate: editingPurchaseOrder?.nextDueDate || null,
                notes: purchaseForm.notes || undefined
            }

            if (editingPurchaseOrder) await updatePurchaseOrder(editingPurchaseOrder.id, payload)
            else await createPurchaseOrder(user.workspaceId, payload, user?.id ?? null)

            refreshOrdersList()
            toast({ title: editingPurchaseOrder ? (t('common.save') || 'Saved') : (t('common.create') || 'Created') })
            setDialogOpen(false)
            resetPurchaseForm()
        } catch (error: any) {
            toast({ title: t('common.error') || 'Error', description: error?.message || 'Failed to save purchase order', variant: 'destructive' })
        } finally {
            setIsSaving(false)
        }
    }

    async function runAction(action: () => Promise<unknown>, successMessage: string) {
        try {
            await action()
            refreshOrdersList()
            toast({ title: successMessage })
        } catch (error: any) {
            toast({
                title: t('common.error') || 'Error',
                description: getLocalizedOrderError(error, t, 'Action failed'),
                variant: 'destructive'
            })
        }
    }

    async function runWorkflowAction(orderId: string, actionName: string, action: () => Promise<unknown>, successMessage: string) {
        if (workflowActionByOrderIdRef.current.has(orderId)) return

        workflowActionByOrderIdRef.current.set(orderId, actionName)
        setWorkflowActionByOrderId((current) => ({ ...current, [orderId]: actionName }))

        try {
            await action()
            refreshOrdersList()
            toast({ title: successMessage })
        } catch (error: any) {
            toast({
                title: t('common.error') || 'Error',
                description: getLocalizedOrderError(error, t, 'Action failed'),
                variant: 'destructive'
            })
        } finally {
            workflowActionByOrderIdRef.current.delete(orderId)
            setWorkflowActionByOrderId((current) => {
                const { [orderId]: _completedAction, ...remainingActions } = current
                return remainingActions
            })
        }
    }

    function renderOrderMoreOptions({
        order,
        type,
        canEdit,
        canDelete,
        className
    }: {
        order: SalesOrder | PurchaseOrder
        type: 'sales' | 'purchase'
        canEdit: boolean
        canDelete: boolean
        className?: string
    }) {
        const isSalesOrder = type === 'sales'
        const isApprovalRequested = isOrderApprovalRequested(order)
        const isFullyReturnedSalesOrder = isSalesOrder && (order as SalesOrder).returnStatus === 'full'
        const activeAction = workflowActionByOrderId[order.id]
        const canPay = !isFullyReturnedSalesOrder
            && !isApprovalRequested
            && canManageOrders
            && !order.isLocked
            && order.paymentMethod !== 'loan'
            && order.paymentMethod !== 'installments'
            && !order.linkedLoanId
        const canLock = !isFullyReturnedSalesOrder
            && !isApprovalRequested
            && canManageOrders
            && !order.isLocked
            && (isSalesOrder ? getOrderPaidAmount(order) > 0 : order.isPaid)

        const renderWorkflowItem = ({
            actionName,
            icon: Icon,
            label,
            onSelect
        }: {
            actionName: string
            icon: LucideIcon
            label: string
            onSelect: () => void
        }) => {
            const isLoading = activeAction === actionName

            return (
                <DropdownMenuItem
                    disabled={Boolean(activeAction)}
                    aria-busy={isLoading}
                    onSelect={onSelect}
                >
                    {isLoading
                        ? <Loader2 className="me-2 h-4 w-4 animate-spin" aria-hidden="true" />
                        : <Icon className="me-2 h-4 w-4" aria-hidden="true" />}
                    {label}
                </DropdownMenuItem>
            )
        }

        return (
            <DropdownMenu dir={pageDirection}>
                <DropdownMenuTrigger asChild>
                    <Button
                        variant="outline"
                        size="icon"
                        allowViewer={true}
                        className={className}
                        aria-label={t('common.moreOptions', { defaultValue: 'More options' })}
                        title={t('common.moreOptions', { defaultValue: 'More options' })}
                    >
                        <EllipsisVertical className="h-4 w-4" />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-40">
                    {canEdit && (
                        <DropdownMenuItem onSelect={() => isSalesOrder
                            ? openSalesEdit(order as SalesOrder)
                            : openPurchaseEdit(order as PurchaseOrder)}
                        >
                            <Pencil className="me-2 h-4 w-4" />
                            {t('common.edit') || 'Edit'}
                        </DropdownMenuItem>
                    )}
                    {isApprovalRequested && canApproveOrderRequests && renderWorkflowItem({
                        actionName: 'approve',
                        icon: BadgeCheck,
                        label: t('orders.actions.approve', { defaultValue: 'Approve' }),
                        onSelect: () => runWorkflowAction(
                            order.id,
                            'approve',
                            () => isSalesOrder
                                ? approveSalesOrderRequest(order.id, user?.id ?? null)
                                : approvePurchaseOrderRequest(order.id, user?.id ?? null),
                            t('orders.actions.approveRequestSuccess', { defaultValue: 'Order request approved' })
                        )
                    })}
                    {!isApprovalRequested && canManageOrders && isSalesOrder && order.status === 'draft' && salesOrderHidePermissions.isStatusAllowed('pending') && renderWorkflowItem({
                        actionName: 'reserve',
                        icon: PackagePlus,
                        label: t('orders.actions.reserve') || 'Reserve',
                        onSelect: () => runWorkflowAction(
                            order.id,
                            'reserve',
                            () => updateSalesOrderStatus(order.id, 'pending', { actingUserRole: user?.role }),
                            'Sales order reserved'
                        )
                    })}
                    {!isApprovalRequested && canManageOrders && isSalesOrder && order.status === 'pending' && salesOrderHidePermissions.isStatusAllowed('completed') && renderWorkflowItem({
                        actionName: 'complete',
                        icon: CircleCheck,
                        label: t('orders.actions.complete') || 'Complete',
                        onSelect: () => runWorkflowAction(
                            order.id,
                            'complete',
                            () => updateSalesOrderStatus(order.id, 'completed', { actingUserRole: user?.role }),
                            'Sales order completed'
                        )
                    })}
                    {!isApprovalRequested && canManageOrders && isSalesOrder && (order.status === 'draft' || order.status === 'pending') && (
                        <DropdownMenuItem onSelect={() => setCancelConfirm({ isOpen: true, orderId: order.id, type: 'sales' })}>
                            <XCircle className="me-2 h-4 w-4" />
                            {t('orders.actions.cancel') || 'Cancel'}
                        </DropdownMenuItem>
                    )}
                    {!isApprovalRequested && canManageOrders && !isSalesOrder && order.status === 'draft' && renderWorkflowItem({
                        actionName: 'order',
                        icon: ShoppingCart,
                        label: t('orders.actions.order') || 'Order',
                        onSelect: () => runWorkflowAction(
                            order.id,
                            'order',
                            () => updatePurchaseOrderStatus(order.id, 'ordered'),
                            'Purchase order sent'
                        )
                    })}
                    {!isApprovalRequested && canManageOrders && !isSalesOrder && order.status === 'ordered' && renderWorkflowItem({
                        actionName: 'receive',
                        icon: PackageCheck,
                        label: t('orders.actions.receive') || 'Receive',
                        onSelect: () => runWorkflowAction(
                            order.id,
                            'receive',
                            () => updatePurchaseOrderStatus(order.id, 'received'),
                            'Purchase order received'
                        )
                    })}
                    {!isApprovalRequested && canManageOrders && !isSalesOrder && order.status === 'received' && renderWorkflowItem({
                        actionName: 'complete',
                        icon: CircleCheck,
                        label: t('orders.actions.complete') || 'Complete',
                        onSelect: () => runWorkflowAction(
                            order.id,
                            'complete',
                            () => updatePurchaseOrderStatus(order.id, 'completed'),
                            'Purchase order completed'
                        )
                    })}
                    {!isApprovalRequested && canManageOrders && !isSalesOrder && (order.status === 'draft' || order.status === 'ordered') && (
                        <DropdownMenuItem onSelect={() => setCancelConfirm({ isOpen: true, orderId: order.id, type: 'purchase' })}>
                            <XCircle className="me-2 h-4 w-4" />
                            {t('orders.actions.cancel') || 'Cancel'}
                        </DropdownMenuItem>
                    )}
                    {canPay && (
                        <DropdownMenuItem onSelect={() => order.isPaid
                            ? handleOrderUnpay(order, type)
                            : setSettlementTarget(isSalesOrder
                                ? buildSalesOrderPaymentObligation(order as SalesOrder)
                                : buildPurchaseOrderPaymentObligation(order as PurchaseOrder))}
                        >
                            {order.isPaid
                                ? <RotateCcw className="me-2 h-4 w-4" />
                                : <Wallet className="me-2 h-4 w-4" />}
                            {order.isPaid ? (t('orders.actions.unpay') || 'Unpay') : (t('orders.actions.pay') || 'Pay')}
                        </DropdownMenuItem>
                    )}
                    {canLock && (
                        <DropdownMenuItem onSelect={() => setLockConfirm({ isOpen: true, orderId: order.id, type })}>
                            <Lock className="me-2 h-4 w-4" />
                            {t('orders.actions.lock') || 'Lock'}
                        </DropdownMenuItem>
                    )}
                    {canDelete && (
                        <DropdownMenuItem
                            className="text-destructive focus:bg-destructive/10 focus:text-destructive"
                            onSelect={() => setDeleteTarget(isSalesOrder
                                ? { type: 'sales', order: order as SalesOrder }
                                : { type: 'purchase', order: order as PurchaseOrder })}
                        >
                            <Trash2 className="me-2 h-4 w-4" />
                            {t('common.delete') || 'Delete'}
                        </DropdownMenuItem>
                    )}
                </DropdownMenuContent>
            </DropdownMenu>
        )
    }

    async function handleDeleteConfirm() {
        if (!deleteTarget) return
        if (deleteTarget.type === 'sales') {
            await runAction(() => deleteSalesOrder(deleteTarget.order.id), 'Sales order deleted')
        } else {
            await runAction(() => deletePurchaseOrder(deleteTarget.order.id), 'Purchase order deleted')
        }
        setDeleteTarget(null)
    }

    async function handleLockConfirm() {
        if (!lockConfirm.orderId || !lockConfirm.type) return

        const action = lockConfirm.type === 'sales' ? () => lockSalesOrder(lockConfirm.orderId) : () => lockPurchaseOrder(lockConfirm.orderId)
        await runAction(action, t('orders.lockedSuccess') || 'Order locked successfully')
        setLockConfirm({ isOpen: false, orderId: '', type: null })
    }

    async function handleCancelConfirm() {
        if (!cancelConfirm.orderId || !cancelConfirm.type || cancellingOrderRef.current) return

        cancellingOrderRef.current = true
        setIsCancellingOrder(true)

        const action = cancelConfirm.type === 'sales'
            ? () => updateSalesOrderStatus(cancelConfirm.orderId, 'cancelled')
            : () => updatePurchaseOrderStatus(cancelConfirm.orderId, 'cancelled')
        try {
            const result = await action()
            refreshOrdersList()
            toast({ title: result.status === 'cancelled'
                ? t('orders.cancellationComplete')
                : t('orders.cancellationQueued') })
            setCancelConfirm({ isOpen: false, orderId: '', type: null })
        } catch (error) {
            toast({ title: t('common.error'), description: getLocalizedOrderError(error, t, 'Cancellation failed'), variant: 'destructive' })
        } finally {
            cancellingOrderRef.current = false
            setIsCancellingOrder(false)
        }
    }

    function toggleSalesOrderSort(ascendingSort: OrdersListSort, descendingSort: OrdersListSort) {
        if (activeTab !== 'sales') return
        setAdvancedSalesOrderFilters((current) => ({
            ...current,
            sort: current.sort === ascendingSort ? descendingSort : ascendingSort,
        }))
    }

    function renderSalesOrderSortHeader(label: string, ascendingSort: OrdersListSort, descendingSort: OrdersListSort) {
        const currentSort = advancedSalesOrderFilters.sort || 'created_desc'
        const isAscending = currentSort === ascendingSort
        const isDescending = currentSort === descendingSort

        return (
            <TableHead
                className="cursor-pointer select-none group/sort"
                aria-sort={isAscending ? 'ascending' : isDescending ? 'descending' : 'none'}
                onClick={() => toggleSalesOrderSort(ascendingSort, descendingSort)}
            >
                <span className="inline-flex items-center gap-1.5">
                    {label}
                    {isAscending ? (
                        <ArrowUp className="w-3.5 h-3.5 text-primary" />
                    ) : isDescending ? (
                        <ArrowDown className="w-3.5 h-3.5 text-primary" />
                    ) : (
                        <ArrowUpDown className="w-3.5 h-3.5 text-muted-foreground/40 opacity-0 group-hover/sort:opacity-100 transition-opacity" />
                    )}
                </span>
            </TableHead>
        )
    }

    function renderOrderTable() {
        const rows = paginatedOrders.rows
        const columnCount = 9
            + (activeTab === 'sales' ? 1 : 0)
            + (activeTab === 'sales' && salesAgentCommissionsEnabled ? 1 : 0)
            - (hideSalesOrderTotal ? 1 : 0)

        return (
            <div className="overflow-x-auto">
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead>{t('orders.table.orderNumber') || 'Order #'}</TableHead>
                            <TableHead>{activeTab === 'sales' ? (t('orders.table.customer') || 'Customer') : (t('suppliers.title') || 'Supplier')}</TableHead>
                            {activeTab === 'sales' && salesAgentCommissionsEnabled ? <TableHead>{t('salesAgentCommissions.salesAgent')}</TableHead> : null}
                            {activeTab === 'sales' ? <TableHead>{t('orders.table.createdBy')}</TableHead> : null}
                            <TableHead>{t('orders.table.items') || 'Items'}</TableHead>
                            <TableHead>{t('common.status') || 'Status'}</TableHead>
                            {!hideSalesOrderTotal ? activeTab === 'sales'
                                ? renderSalesOrderSortHeader(t('common.total') || 'Total', 'total_asc', 'total_desc')
                                : <TableHead>{t('common.total') || 'Total'}</TableHead>
                                : null}
                            {activeTab === 'sales'
                                ? renderSalesOrderSortHeader(t('orders.form.date') || 'Date', 'created_asc', 'created_desc')
                                : <TableHead>{t('orders.form.date') || 'Date'}</TableHead>}
                            {activeTab === 'sales'
                                ? renderSalesOrderSortHeader(t('orders.table.fulfilledDate', { defaultValue: 'Fulfilled date' }), 'fulfilled_asc', 'fulfilled_desc')
                                : <TableHead>{t('orders.table.fulfilledDate', { defaultValue: 'Fulfilled date' })}</TableHead>}
                            <TableHead>{t('orders.paymentStatus', { defaultValue: 'Payment status' })}</TableHead>
                            <TableHead className="text-end">{t('common.actions') || 'Actions'}</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {ordersPage.isLoading ? (
                            <TableRow>
                                <TableCell colSpan={columnCount}>
                                    <div className="flex min-h-60 items-center justify-center gap-2 text-center text-muted-foreground" aria-live="polite">
                                        <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                                        {t('common.loading', { defaultValue: 'Loading...' })}
                                    </div>
                                </TableCell>
                            </TableRow>
                        ) : hasOrderListError ? (
                            <TableRow>
                                <TableCell colSpan={columnCount} className="py-12 text-center text-destructive">
                                    {t('orders.listLoadError')}
                                </TableCell>
                            </TableRow>
                        ) : rows.length === 0 ? (
                            <TableRow>
                                <TableCell colSpan={columnCount} className="py-12 text-center text-muted-foreground">
                                    {t('common.noData') || 'No data available'}
                                </TableCell>
                            </TableRow>
                        ) : rows.map((row) => {
                            const isDraft = row.status === 'draft'
                            const isEditablePendingUnpaid = activeTab === 'sales'
                                && isEditableUnpaidReservedSalesOrder(row as SalesOrder)
                            const isApprovalRequested = isOrderApprovalRequested(row)
                            const canEdit = canManageOrders
                                && (isDraft || isEditablePendingUnpaid)
                                && (!isApprovalRequested || canApproveOrderRequests)
                            const canDelete = canDeleteOrders && isDraft
                            const returnStatus = activeTab === 'sales' ? (row as SalesOrder).returnStatus : 'none'
                            const isFullyReturnedSalesOrder = activeTab === 'sales' && returnStatus === 'full'
                            const commerceAttribution = activeTab === 'sales' ? commerceAttributionByOrderId[row.id] : undefined
                            const commerceAttributionLabel = commerceAttribution ? [
                                commerceAttribution.platform
                                    ? t(`commerceOperations.platforms.${commerceAttribution.platform}`, { defaultValue: commerceAttribution.platform })
                                    : null,
                                commerceAttribution.agentName
                                    ? `${t('commerceOperations.fields.agent')}: ${commerceAttribution.agentName}`
                                    : null
                            ].filter(Boolean).join(' · ') : ''

                            return (
                                <TableRow key={row.id} className={isApprovalRequested ? 'bg-violet-50/70 hover:bg-violet-50 dark:bg-violet-950/20 dark:hover:bg-violet-950/30' : undefined}>
                                    <TableCell className="font-semibold">
                                        <div className="flex min-w-[11rem] items-center gap-3">
                                            <ProductMosaic items={row.items.map((item) => ({
                                                productId: item.productId,
                                                productName: item.productName,
                                                imageUrl: productImageUrls[item.productId],
                                            }))} />
                                            <div className="min-w-0">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span>{row.orderNumber}</span>
                                                    {activeTab === 'sales' && (row as SalesOrder).sourceChannel === 'marketplace' ? (
                                                        <span className="inline-flex rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-sky-700 dark:text-sky-300">
                                                            {t('ecommerce.title', { defaultValue: 'E-Commerce' })}
                                                        </span>
                                                    ) : null}
                                                    {activeTab === 'sales' && (row as SalesOrder).commissionMode === 'tracked' ? (
                                                        <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-sky-700 dark:text-sky-300">
                                                            <BadgeDollarSign className="h-3 w-3" />
                                                            {t('salesAgentCommissions.trackedCommission')} · {t('salesAgentCommissions.nonpayable')}
                                                        </span>
                                                    ) : null}
                                                    {commerceAttributionLabel ? (
                                                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                                                            <UsersRound className="h-3 w-3" />{commerceAttributionLabel}
                                                        </span>
                                                    ) : null}
                                                </div>
                                                <OrderItemSummary items={row.items} />
                                            </div>
                                        </div>
                                    </TableCell>
                                    <TableCell>{activeTab === 'sales' ? (row as SalesOrder).customerName : (row as PurchaseOrder).supplierName}</TableCell>
                                    {activeTab === 'sales' && salesAgentCommissionsEnabled ? (
                                        <TableCell>
                                            {(() => {
                                                const assignments = activeSalesAgentAssignmentsByOrderId.get(row.id) || []
                                                const agents = visibleCommissionAgentsByOrderId.get(row.id) || []
                                                return agents.length > 0 ? (
                                                    <div className="space-y-1">
                                                        {agents.map((agent) => (
                                                            <div key={agent.agent.id}>
                                                                <div className="font-medium">{agent.name}</div>
                                                                <div className="text-xs text-muted-foreground">{agent.plan?.name || t('salesAgentCommissions.noCommissionPlan')}</div>
                                                            </div>
                                                        ))}
                                                    </div>
                                                ) : <span className="text-muted-foreground">{assignments.length > 0 ? t('salesAgentCommissions.restricted') : t('salesAgentCommissions.unassigned')}</span>
                                            })()}
                                        </TableCell>
                                    ) : null}
                                    {activeTab === 'sales' ? (
                                        <TableCell className="max-w-48 truncate" title={getCreatedByName(row.createdBy)}>
                                            {getCreatedByName(row.createdBy)}
                                        </TableCell>
                                    ) : null}
                                    <TableCell>{row.items.length}</TableCell>
                                    <TableCell>
                                        <div className="flex flex-wrap gap-1.5">
                                            <OrderStatusBadge
                                                status={isApprovalRequested ? 'approval_requested' : row.status}
                                                label={isApprovalRequested
                                                    ? t('orders.status.requested', { defaultValue: 'Requested' })
                                                    : formatStatusLabel(t, row.status)}
                                            />
                                            {returnStatus === 'full' ? (
                                                <OrderStatusBadge status="returned" label={t('sales.return.returnedStatus') || 'Returned'} />
                                            ) : returnStatus === 'partial' ? (
                                                <OrderStatusBadge status="partially_returned" label={t('sales.return.partialReturn') || 'Partially Returned'} />
                                            ) : null}
                                        </div>
                                    </TableCell>
                                    {!hideSalesOrderTotal ? <TableCell>{formatCurrency(row.total, row.currency, features.iqd_display_preference)}</TableCell> : null}
                                    <TableCell>{formatDate(row.createdAt)}</TableCell>
                                    <TableCell>{row.actualDeliveryDate ? formatDate(row.actualDeliveryDate) : '—'}</TableCell>
                                    <TableCell>
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-1.5">
                                                {isDraftOrderLoanRepaymentPending(row) && <Clock3 className="h-3.5 w-3.5 shrink-0 text-violet-600" />}
                                                <span className={cn('font-semibold', paymentStatusClass(row, isFullyReturnedSalesOrder))}>
                                                    {formatPaymentStatus(t, row)}
                                                </span>
                                                {row.isLocked && <Lock className="h-3.5 w-3.5 text-muted-foreground" />}
                                            </div>
                                            {isDraftOrderLoanRepaymentPending(row) ? (
                                                <div className="mt-0.5 text-xs text-muted-foreground">
                                                    {t('orders.draftFinancing.plannedInitialRepaymentSummary', {
                                                        amount: formatCurrency(row.initialPaymentAmount, row.currency, features.iqd_display_preference)
                                                    })}
                                                </div>
                                            ) : null}
                                        </div>
                                    </TableCell>
                                    <TableCell className="text-end">
                                        <div className="flex flex-wrap justify-end gap-2">
                                            <Button variant="outline" size="sm" allowViewer={true} onClick={() => openOrderDetails(row.id)}>
                                                <Eye className="me-1 h-3.5 w-3.5" />
                                                {t('common.view') || 'View'}
                                            </Button>
                                            {renderOrderMoreOptions({
                                                order: row,
                                                type: activeTab,
                                                canEdit,
                                                canDelete
                                            })}
                                        </div>
                                    </TableCell>
                                </TableRow>
                            )
                        })}
                    </TableBody>
                </Table>
            </div>
        )
    }

    function renderOrderGrid() {
        const rows = paginatedOrders.rows

        return (
            <div className={cn(
                "grid gap-4 p-4 bg-muted/5",
                viewMode === 'grid' && !isMobile() ? "md:grid-cols-2 xl:grid-cols-3" : "grid-cols-1"
            )}>
                {ordersPage.isLoading ? (
                    <div className="col-span-full flex min-h-60 items-center justify-center gap-2 text-center text-muted-foreground" aria-live="polite">
                        <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                        {t('common.loading', { defaultValue: 'Loading...' })}
                    </div>
                ) : hasOrderListError ? (
                    <div className="col-span-full py-12 text-center text-destructive">{t('orders.listLoadError')}</div>
                ) : rows.length === 0 ? (
                    <div className="text-center text-muted-foreground py-12 bg-background rounded-lg border">
                        {t('common.noData') || 'No data available'}
                    </div>
                ) : rows.map((row) => {
                    const isDraft = row.status === 'draft'
                    const isEditablePendingUnpaid = activeTab === 'sales'
                        && isEditableUnpaidReservedSalesOrder(row as SalesOrder)
                    const isApprovalRequested = isOrderApprovalRequested(row)
                    const canEdit = canManageOrders
                        && (isDraft || isEditablePendingUnpaid)
                        && (!isApprovalRequested || canApproveOrderRequests)
                    const canDelete = canDeleteOrders && isDraft
                    const returnStatus = activeTab === 'sales' ? (row as SalesOrder).returnStatus : 'none'
                    const isFullyReturnedSalesOrder = activeTab === 'sales' && returnStatus === 'full'
                    const commerceAttribution = activeTab === 'sales' ? commerceAttributionByOrderId[row.id] : undefined
                    const commerceAttributionLabel = commerceAttribution ? [
                        commerceAttribution.platform
                            ? t(`commerceOperations.platforms.${commerceAttribution.platform}`, { defaultValue: commerceAttribution.platform })
                            : null,
                        commerceAttribution.agentName
                            ? `${t('commerceOperations.fields.agent')}: ${commerceAttribution.agentName}`
                            : null
                    ].filter(Boolean).join(' · ') : ''

                    return (
                        <div
                            key={row.id}
                            className={cn(
                                'p-4 border shadow-sm space-y-4 transition-all active:scale-[0.98] rounded-2xl',
                                isApprovalRequested
                                    ? 'border-violet-300/70 bg-violet-50/70 dark:border-violet-800/60 dark:bg-violet-950/20'
                                    : 'bg-background'
                            )}
                        >
                            <div className="flex justify-between items-start">
                                <div className="flex min-w-0 items-start gap-3">
                                    <ProductMosaic items={row.items.map((item) => ({
                                        productId: item.productId,
                                        productName: item.productName,
                                        imageUrl: productImageUrls[item.productId],
                                    }))} />
                                    <div className="min-w-0 space-y-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="text-sm font-bold text-primary">{row.orderNumber}</span>
                                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-primary/10 text-primary">
                                                {activeTab === 'sales' ? t('orders.tabs.sales') : t('orders.tabs.purchase')}
                                            </span>
                                            {activeTab === 'sales' && (row as SalesOrder).sourceChannel === 'marketplace' ? (
                                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-sky-500/10 text-sky-700 dark:text-sky-300 border border-sky-500/20">
                                                    {t('ecommerce.title', { defaultValue: 'E-Commerce' })}
                                                </span>
                                            ) : null}
                                            {activeTab === 'sales' && (row as SalesOrder).commissionMode === 'tracked' ? (
                                                <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/20 bg-sky-500/10 px-2 py-0.5 text-[10px] font-bold uppercase text-sky-700 dark:text-sky-300">
                                                    <BadgeDollarSign className="h-3 w-3" />
                                                    {t('salesAgentCommissions.trackedCommission')} · {t('salesAgentCommissions.nonpayable')}
                                                </span>
                                            ) : null}
                                            {commerceAttributionLabel ? (
                                                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                                                    <UsersRound className="h-3 w-3" />{commerceAttributionLabel}
                                                </span>
                                            ) : null}
                                        </div>
                                         <div className="text-base font-bold text-foreground">
                                             {activeTab === 'sales' ? (row as SalesOrder).customerName : (row as PurchaseOrder).supplierName}
                                         </div>
                                         {activeTab === 'sales' && salesAgentCommissionsEnabled ? (
                                             <div className="flex items-center gap-1.5 text-xs text-violet-700 dark:text-violet-300">
                                                 <UsersRound className="h-3.5 w-3.5" />
                                                 {(() => {
                                                     const assignments = activeSalesAgentAssignmentsByOrderId.get(row.id) || []
                                                     const agents = visibleCommissionAgentsByOrderId.get(row.id) || []
                                                     return agents.length > 0
                                                         ? agents.map((agent) => agent.name).join(', ')
                                                         : (assignments.length > 0 ? t('salesAgentCommissions.restricted') : t('salesAgentCommissions.unassigned'))
                                                 })()}
                                             </div>
                                         ) : null}
                                        <OrderItemSummary items={row.items} className="max-w-[200px]" />
                                    </div>
                                </div>
                                <div className="flex flex-col items-end gap-1.5 text-end">
                                    <OrderStatusBadge
                                        status={isApprovalRequested ? 'approval_requested' : row.status}
                                        label={isApprovalRequested
                                            ? t('orders.status.requested', { defaultValue: 'Requested' })
                                            : formatStatusLabel(t, row.status)}
                                    />
                                    {returnStatus === 'full' ? (
                                        <OrderStatusBadge status="returned" label={t('sales.return.returnedStatus') || 'Returned'} />
                                    ) : returnStatus === 'partial' ? (
                                        <OrderStatusBadge status="partially_returned" label={t('sales.return.partialReturn') || 'Partially Returned'} />
                                    ) : null}
                                    <div className="mt-2 grid gap-1 text-[10px] font-medium text-muted-foreground">
                                        <div>
                                            <span className="me-1 uppercase tracking-tight">{t('orders.dateFilters.created', { defaultValue: 'Created' })}</span>
                                            {formatDate(row.createdAt)}
                                        </div>
                                        <div>
                                            <span className="me-1 uppercase tracking-tight">{t('orders.dateFilters.fulfilled', { defaultValue: 'Fulfilled' })}</span>
                                            {row.actualDeliveryDate ? formatDate(row.actualDeliveryDate) : '—'}
                                        </div>
                                    </div>
                                </div>
                            </div>

                            <div className={cn(
                                'grid gap-2 border-y border-border/50 py-3',
                                activeTab === 'sales' ? (hideSalesOrderTotal ? 'grid-cols-3' : 'grid-cols-4') : 'grid-cols-3'
                            )}>
                                <div className="text-center">
                                    <div className="text-[10px] text-muted-foreground font-bold uppercase tracking-tight">{t('orders.table.items') || 'Items'}</div>
                                    <div className="text-[11px] font-bold">{row.items.length}</div>
                                </div>
                                {activeTab === 'sales' ? (
                                    <div className="text-center border-s border-border/50">
                                        <div className="text-[10px] text-muted-foreground font-bold uppercase tracking-tight">{t('orders.table.createdBy')}</div>
                                        <div className="truncate text-[11px] font-bold" title={getCreatedByName(row.createdBy)}>
                                            {getCreatedByName(row.createdBy)}
                                        </div>
                                    </div>
                                ) : null}
                                {!hideSalesOrderTotal ? (
                                    <div className="text-center border-s border-border/50">
                                        <div className="text-[10px] text-muted-foreground font-bold uppercase tracking-tight">{t('common.total') || 'Total'}</div>
                                        <div className="text-[11px] font-bold text-primary">{formatCurrency(row.total, row.currency, features.iqd_display_preference)}</div>
                                    </div>
                                ) : null}
                                <div className="text-center border-s border-border/50">
                                    <div className="text-[10px] text-muted-foreground font-bold uppercase tracking-tight">{t('orders.paymentStatus', { defaultValue: 'Payment status' })}</div>
                                    <div className={cn(
                                        "text-[11px] font-bold flex items-center justify-center gap-1",
                                        paymentStatusClass(row, isFullyReturnedSalesOrder)
                                    )}>
                                        {isDraftOrderLoanRepaymentPending(row) && <Clock3 className="h-2.5 w-2.5 shrink-0" />}
                                        {formatPaymentStatus(t, row)}
                                        {row.isLocked && <Lock className="h-2.5 w-2.5 text-muted-foreground" />}
                                    </div>
                                    {isDraftOrderLoanRepaymentPending(row) ? (
                                        <div className="mt-0.5 text-[9px] font-medium normal-case text-muted-foreground">
                                            {t('orders.draftFinancing.notPostedYet')}
                                        </div>
                                    ) : null}
                                </div>
                            </div>

                            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                                <Button variant="outline" size="sm" allowViewer={true} className="flex-1 h-9 rounded-xl font-bold gap-2 text-xs" onClick={() => openOrderDetails(row.id)}>
                                    <Eye className="w-3.5 h-3.5" />
                                    {t('common.view') || 'View'}
                                </Button>
                                {renderOrderMoreOptions({
                                    order: row,
                                    type: activeTab,
                                    canEdit,
                                    canDelete,
                                    className: 'h-9 w-9 rounded-xl'
                                })}
                            </div>
                        </div>
                    )
                })}
            </div>
        )
    }

    const salesDisabled = dialogOpen && !areCustomersLoading && !products.isLoading && (customers.length === 0 || products.length === 0)
    const purchaseDisabled = dialogOpen && !areSuppliersLoading && !products.isLoading && (suppliers.length === 0 || products.length === 0)
    const areDateFiltersSynced = dateRange === fulfillmentDateRange
        && customDates.start === fulfillmentCustomDates.start
        && customDates.end === fulfillmentCustomDates.end

    function syncFulfillmentDateFilter() {
        setFulfillmentDateRange(dateRange)
        setFulfillmentCustomDates({ ...customDates })
    }

    function handleCreatedDateRangeChange(nextDateRange: DateRangeType) {
        setDateRange(nextDateRange)
        if (fulfillmentDateRange !== 'allTime') {
            setFulfillmentDateRange(nextDateRange)
            setFulfillmentCustomDates({ ...customDates })
        }
    }

    function handleCreatedCustomDatesChange(nextCustomDates: { start: string; end: string }) {
        setCustomDates(nextCustomDates)
        if (fulfillmentDateRange !== 'allTime') {
            setFulfillmentCustomDates({ ...nextCustomDates })
        }
    }

    return (
        <div className="space-y-6" dir={pageDirection}>
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                <div>
                    <h1 className="flex flex-wrap items-center gap-2 text-2xl font-bold">
                        <ShoppingCart className="h-6 w-6 text-primary" />
                        {t('orders.title') || 'Orders'}
                        <DateRangeBadge>{getDateDisplay()}</DateRangeBadge>
                    </h1>
                    <p className="text-muted-foreground">
                        {t('orders.subtitle') || 'Track sales and purchase orders'} <ModulePageFreshness className="ms-2" tableNames={[activeTab === 'sales' ? 'sales_orders' : 'purchase_orders']} />
                    </p>
                </div>
                <div className="flex flex-col sm:flex-row lg:items-center gap-4 self-start lg:self-auto w-full lg:w-auto">
                    <div className="relative w-full lg:w-auto">
                        <div className="relative flex flex-col gap-3 2xl:flex-row 2xl:items-center 2xl:gap-6">
                            <div aria-hidden="true" className="pointer-events-none absolute start-12 end-12 top-1/2 hidden h-px -translate-y-1/2 bg-border/70 2xl:block" />
                            <div className="relative">
                                <DateRangeFilters
                                    label={t('orders.dateFilters.created', { defaultValue: 'Created date' })}
                                    dateRange={dateRange}
                                    customDates={customDates}
                                    onDateRangeChange={handleCreatedDateRangeChange}
                                    onCustomDatesChange={handleCreatedCustomDatesChange}
                                />
                                <button
                                    type="button"
                                    className="absolute inset-x-0 top-0 z-10 flex h-7 items-center justify-end px-2.5 text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 2xl:hidden"
                                    onClick={() => setIsFulfilledDateFilterExpanded((expanded) => !expanded)}
                                    aria-expanded={isFulfilledDateFilterExpanded}
                                    aria-controls="fulfilled-date-filter"
                                    aria-label={t('orders.dateFilters.toggleFulfilled', { defaultValue: 'Show fulfilled date filter' })}
                                    title={t('orders.dateFilters.toggleFulfilled', { defaultValue: 'Show fulfilled date filter' })}
                                >
                                    <ChevronDown className={cn('h-4 w-4 transition-transform duration-200', isFulfilledDateFilterExpanded && 'rotate-180')} />
                                </button>
                            </div>
                            <Button
                                type="button"
                                variant="outline"
                                size="icon"
                                className={cn(
                                    'relative z-10 hidden h-9 w-9 self-center rounded-full bg-background shadow-sm 2xl:-mx-3 2xl:flex',
                                    !areDateFiltersSynced && 'border-primary/40 text-primary hover:bg-primary/10 hover:text-primary'
                                )}
                                disabled={areDateFiltersSynced}
                                onClick={syncFulfillmentDateFilter}
                                title={t('orders.dateFilters.sync', { defaultValue: 'Sync fulfilled date with created date' })}
                                aria-label={t('orders.dateFilters.sync', { defaultValue: 'Sync fulfilled date with created date' })}
                            >
                                <RefreshCw className="h-4 w-4" />
                            </Button>
                            <div
                                id="fulfilled-date-filter"
                                className={cn(
                                    'relative 2xl:block',
                                    isFulfilledDateFilterExpanded ? 'block animate-in fade-in slide-in-from-top-2 duration-200' : 'hidden'
                                )}
                            >
                                <DateRangeFilters
                                    label={t('orders.dateFilters.fulfilled', { defaultValue: 'Fulfilled date' })}
                                    labelDotClassName="bg-sky-500"
                                    allTimeButtonClassName="border border-sky-500/70 hover:border-sky-500"
                                    dateRange={fulfillmentDateRange}
                                    customDates={fulfillmentCustomDates}
                                    onDateRangeChange={setFulfillmentDateRange}
                                    onCustomDatesChange={setFulfillmentCustomDates}
                                />
                            </div>
                        </div>
                    </div>
                    {canManageOrders && (
                        <Button
                            className="gap-2 self-start sm:self-center w-full sm:w-auto rounded-xl"
                            onClick={() => navigate(activeTab === 'sales' ? '/orders/new/sales' : '/orders/new/purchase')}
                        >
                            <Plus className="h-4 w-4" />
                            {activeTab === 'sales' ? (t('orders.form.newSalesOrder') || 'New Sales Order') : (t('orders.form.newPurchaseOrder') || 'New Purchase Order')}
                        </Button>
                    )}
                </div>
            </div>

            <div className={cn(
                'grid gap-4 sm:grid-cols-2 xl:grid-cols-4'
            )}>
                <Card
                    role="button"
                    tabIndex={canOpenSalesOrderAnalytics ? 0 : -1}
                    aria-disabled={!canOpenSalesOrderAnalytics}
                    onClick={() => openSalesOrderAnalytics('orders')}
                    onKeyDown={(event) => {
                        if (canOpenSalesOrderAnalytics && (event.key === 'Enter' || event.key === ' ')) {
                            event.preventDefault()
                            openSalesOrderAnalytics('orders')
                        }
                    }}
                    className={cn(
                        'rounded-2xl border-border/80 shadow-none',
                        canOpenSalesOrderAnalytics && 'cursor-pointer transition-colors hover:border-primary/40 hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
                    )}
                >
                    <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
                        <CardTitle className="text-sm font-semibold text-muted-foreground">
                            {t('orders.summary.totalOrders', { defaultValue: 'Total orders' })}
                        </CardTitle>
                        <span className="rounded-xl bg-muted/60 p-2 text-muted-foreground">
                            {canOpenSalesOrderAnalytics
                                ? <BarChart3 className="h-4 w-4" />
                                : <Package className="h-4 w-4" />}
                        </span>
                    </CardHeader>
                    <CardContent className="pt-0">
                        <div className="flex items-center gap-2">
                            <div className="text-3xl font-black tracking-tight">{summaryTotalCount.toLocaleString()}</div>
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
                            {summaryTotalCount.toLocaleString()} {activeTab === 'sales'
                                ? t('orders.summary.sales', { defaultValue: 'sales' })
                                : t('orders.summary.purchase', { defaultValue: 'purchase' })}
                        </p>
                    </CardContent>
                </Card>

                <Card
                    role="button"
                    tabIndex={canOpenSalesOrderAnalytics ? 0 : -1}
                    aria-disabled={!canOpenSalesOrderAnalytics}
                    onClick={() => openSalesOrderAnalytics('value')}
                    onKeyDown={(event) => {
                        if (canOpenSalesOrderAnalytics && (event.key === 'Enter' || event.key === ' ')) {
                            event.preventDefault()
                            openSalesOrderAnalytics('value')
                        }
                    }}
                    className={cn(
                        'rounded-2xl border-border/80 shadow-none',
                        canOpenSalesOrderAnalytics && 'cursor-pointer transition-colors hover:border-primary/40 hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
                    )}
                >
                    <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
                        <CardTitle className="text-sm font-semibold text-muted-foreground">
                            {t('orders.summary.orderValue', { defaultValue: 'Order value' })}
                        </CardTitle>
                        <span className="rounded-xl bg-muted/60 p-2 text-muted-foreground">
                            {canOpenSalesOrderAnalytics
                                ? <BarChart3 className="h-4 w-4" />
                                : <CircleDollarSign className="h-4 w-4" />}
                        </span>
                    </CardHeader>
                    <CardContent className="pt-0">
                        <TooltipProvider delayDuration={300}>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <div className="cursor-help">
                                        {orderValueEntries.length > 0 ? orderValueEntries.map(([currency, value], index) => (
                                            <div
                                                key={currency}
                                                className={cn(
                                                    'font-black leading-tight tracking-tight',
                                                    index === 0 ? 'text-3xl' : 'mt-1 text-base text-muted-foreground'
                                                )}
                                            >
                                                {formatCurrency(value, currency, features.iqd_display_preference)}
                                            </div>
                                        )) : (
                                            <div className="text-3xl font-black tracking-tight">
                                                {formatCurrency(0, workspaceCurrency, features.iqd_display_preference)}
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
                                        {formatCurrency(orderValueInWorkspaceCurrency, workspaceCurrency, features.iqd_display_preference)}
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
                            {t('orders.summary.outstandingPayments', { defaultValue: 'Outstanding payments' })}
                        </CardTitle>
                        <span className="rounded-xl bg-muted/60 p-2 text-muted-foreground">
                            <CreditCard className="h-4 w-4" />
                        </span>
                    </CardHeader>
                    <CardContent className="pt-0">
                        <div className="text-3xl font-black tracking-tight">
                            {formatCurrency(outstandingPayments.total, workspaceCurrency, features.iqd_display_preference)}
                        </div>
                        <p className="mt-1.5 text-xs text-muted-foreground">
                            {outstandingPayments.unpaid > 0 || outstandingPayments.partiallyPaid > 0 ? (
                                <>
                                    {outstandingPayments.unpaid > 0 ? `${outstandingPayments.unpaid} ${t('orders.summary.unpaid', { defaultValue: 'unpaid' })}` : null}
                                    {outstandingPayments.unpaid > 0 && outstandingPayments.partiallyPaid > 0 ? <span className="px-1.5">·</span> : null}
                                    {outstandingPayments.partiallyPaid > 0 ? `${outstandingPayments.partiallyPaid} ${t('orders.summary.partiallyPaid', { defaultValue: 'partially paid' })}` : null}
                                </>
                            ) : t('orders.summary.noOutstanding', { defaultValue: 'No outstanding payments' })}
                        </p>
                    </CardContent>
                </Card>
            </div>

            <Card>
                <CardHeader className="gap-4 lg:flex-row lg:items-center lg:justify-between">
                    <Tabs
                        value={activeTab}
                        onValueChange={(value) => { setActiveTab(value as OrderTab); navigate(value === 'sales' ? '/orders/sales' : '/orders/purchase') }}
                        className="w-full"
                        dir={pageDirection}
                    >
                        <div className="space-y-4">
                            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                                <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                                    <TabsList className="w-full sm:w-auto">
                                        <TabsTrigger value="sales" className="flex-1 gap-1.5 sm:flex-none">
                                            <ShoppingCart className="h-4 w-4" />
                                            {t('orders.tabs.sales') || 'Sales Orders'}
                                        </TabsTrigger>
                                        <TabsTrigger value="purchase" className="flex-1 gap-1.5 sm:flex-none">
                                            <Truck className="h-4 w-4" />
                                            {t('orders.tabs.purchase') || 'Purchase Orders'}
                                        </TabsTrigger>
                                    </TabsList>

                                    {activeTab === 'sales' && DeveloperTestButton && <Suspense fallback={null}>
                                        <DeveloperTestButton suiteId="sales-order-resilience" labelKey="devTesting.resilience.title" />
                                    </Suspense>}

                                    <div className="flex flex-wrap items-center gap-3 self-start sm:self-auto">
                                        {!isMobile() && (
                                            <div className="flex items-center rounded-xl border border-border/60 bg-muted/30 p-1">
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
                                        <div className="flex flex-wrap items-center gap-3">
                                            <AppPagination
                                                currentPage={paginatedOrders.currentPage}
                                                totalCount={summaryTotalCount}
                                                pageCount={ordersPagination.pageCount}
                                                pageSize={pagination.pageSize}
                                                pageSizeOptions={[...ORDERS_PAGE_SIZE_OPTIONS]}
                                                onPageChange={pagination.setCurrentPage}
                                                onPageSizeChange={pagination.setPageSize}
                                                className="w-auto"
                                            />
                                        </div>
                                    </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-2 self-start print:hidden sm:self-auto">
                                    {(activeTab === 'sales' || activeTab === 'purchase') && !isMobile() && (
                                      <UiAccessGate>
                                        <Button
                                            variant="outline"
                                            allowViewer={true}
                                            onClick={() => void handleOpenModuleWideAudit()}
                                            disabled={isLoadingFullOrderActionData || ordersPage.isLoading}
                                            className="gap-2 whitespace-nowrap rounded-xl"
                                        >
                                            {isLoadingFullOrderActionData ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <ClipboardCheck className="h-4 w-4" aria-hidden="true" />}
                                            {isLoadingFullOrderActionData ? t('common.loading', { defaultValue: 'Loading...' }) : t('moduleWideIntegrityAudit.open')}
                                        </Button>
                                      </UiAccessGate>
                                    )}
                                    <Button variant="outline" allowViewer={true} onClick={() => setArchivesOpen(true)} className="gap-2 rounded-xl">
                                        <Archive className="h-4 w-4" />
                                        {t('orders.archive.open')}
                                    </Button>
                                    <Button variant="outline" allowViewer={true} onClick={() => void handleOpenOrderPrint()} disabled={ordersPage.isLoading || deferredSearch !== search} className="gap-2 rounded-xl">
                                        <Printer className="h-4 w-4" />
                                        {t('common.print') || 'Print'}
                                    </Button>
                                </div>
                            </div>

                            <div className="flex flex-col gap-2 xl:flex-row xl:items-center">
                                <div className="relative min-w-0 flex-1">
                                    <Search className="pointer-events-none absolute start-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                                    <Input
                                        value={search}
                                        onChange={(event) => setSearch(event.target.value)}
                                        allowViewer={true}
                                        placeholder={activeTab === 'sales'
                                            ? (t('orders.placeholder.searchSales') || 'Search sales orders...')
                                            : (t('orders.placeholder.searchPurchase') || 'Search purchase orders...')}
                                        className="h-10 rounded-xl border-border/70 bg-background ps-10 shadow-sm transition-shadow focus-visible:shadow-md"
                                    />
                                </div>

                                <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
                                    <FilterDropdown
                                        dir={pageDirection}
                                        value={statusFilter}
                                        label={t('common.status') || 'Status'}
                                        hasActiveFilter={statusFilter !== 'all'}
                                        options={(['all', 'draft', 'pending', 'ordered', 'received', 'completed', 'cancelled'] as const).map((value) => ({
                                            value,
                                            icon: statusFilterIcons[value],
                                            label: value === 'all' ? (t('common.all') || 'All') : t(`orders.status.${value}`) || value,
                                        }))}
                                        onValueChange={setStatusFilter}
                                    />

                                    {activeTab === 'sales' && (
                                        <FilterDropdown
                                            dir={pageDirection}
                                            value={ecommerceFilter}
                                            label={t('orders.ecommerceFilter.label', { defaultValue: 'Order source' })}
                                            hasActiveFilter={ecommerceFilter !== 'all'}
                                            contentClassName="min-w-52"
                                            options={(['all', 'ecommerce', 'nonEcommerce'] as const).map((value) => ({
                                                value,
                                                icon: ecommerceFilterIcons[value],
                                                label: value === 'all'
                                                    ? (t('common.all') || 'All')
                                                    : value === 'ecommerce'
                                                        ? t('orders.ecommerceFilter.ecommerce', { defaultValue: 'E-Commerce Orders' })
                                                        : t('orders.ecommerceFilter.nonEcommerce', { defaultValue: 'Non-E-Commerce Orders' }),
                                            }))}
                                            onValueChange={setEcommerceFilter}
                                        />
                                    )}

                                    {activeTab === 'sales' && salesAgentCommissionsEnabled ? (
                                        <FilterDropdown
                                            dir={pageDirection}
                                            value={commissionModeFilter}
                                            label={t('salesAgentCommissions.commissionMode')}
                                            hasActiveFilter={commissionModeFilter !== 'all'}
                                            contentClassName="min-w-52"
                                            options={(['all', 'payable', 'tracked'] as const).map((value) => ({
                                                value,
                                                icon: commissionModeFilterIcons[value],
                                                label: value === 'all'
                                                    ? (t('common.all') || 'All')
                                                    : value === 'tracked'
                                                        ? t('salesAgentCommissions.trackedCommission')
                                                        : t('salesAgentCommissions.payableCommission')
                                            }))}
                                            onValueChange={setCommissionModeFilter}
                                        />
                                    ) : null}

                                    <FilterDropdown
                                        dir={pageDirection}
                                        value={paymentFilter}
                                        label={t('orders.paymentStatus', { defaultValue: 'Payment status' })}
                                        hasActiveFilter={paymentFilter !== 'all'}
                                        contentClassName="min-w-40"
                                        options={(['all', 'unpaid', 'partial', 'paid', 'returned'] as const).map((value) => ({
                                            value,
                                            icon: paymentFilterIcons[value],
                                            label: value === 'all'
                                                ? (t('common.all') || 'All')
                                                : value === 'returned'
                                                    ? (t('sales.return.returnedStatus') || 'Returned')
                                                    : t(`orders.status.${value}`) || value,
                                            tone: value === 'returned' ? 'danger' as const : undefined,
                                        }))}
                                        onValueChange={setPaymentFilter}
                                    />
                                    {activeTab === 'sales' ? (
                                        <>
                                            <Button
                                                type="button"
                                                variant="outline"
                                                className="h-10 rounded-xl border-border/70 px-3"
                                                onClick={openSalesOrderFilters}
                                            >
                                                <SlidersHorizontal className="me-2 h-4 w-4" />
                                                {t('orders.advancedFilters.title')}
                                                {activeAdvancedSalesOrderFilterCount > 0 ? (
                                                    <span className="ms-2 inline-flex min-w-6 items-center justify-center rounded-full bg-primary px-2 py-0.5 text-[10px] font-bold text-primary-foreground">
                                                        {activeAdvancedSalesOrderFilterCount}
                                                    </span>
                                                ) : null}
                                            </Button>
                                            {activeAdvancedSalesOrderFilterCount > 0 ? (
                                                <Button type="button" variant="ghost" className="h-10 rounded-xl px-3 text-muted-foreground" onClick={clearSalesOrderFilters}>
                                                    <RotateCcw className="me-2 h-4 w-4" />
                                                    {t('orders.advancedFilters.clear')}
                                                </Button>
                                            ) : null}
                                        </>
                                    ) : null}
                                </div>
                            </div>
                        </div>
                        <TabsContent value="sales" className="mt-0">
                            {salesDisabled && (
                                <div className="mb-4 rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
                                    {customers.length === 0 ? (t('orders.noCustomers') || 'Add customers before creating orders.') : 'Add products before creating orders.'}
                                </div>
                            )}
                            {isMobile() || viewMode === 'grid' ? renderOrderGrid() : renderOrderTable()}
                        </TabsContent>
                        <TabsContent value="purchase" className="mt-0">
                            {purchaseDisabled && (
                                <div className="mb-4 rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
                                    {suppliers.length === 0 ? 'Add suppliers before creating purchase orders.' : 'Add products before creating purchase orders.'}
                                </div>
                            )}
                            {isMobile() || viewMode === 'grid' ? renderOrderGrid() : renderOrderTable()}
                        </TabsContent>
                    </Tabs>
                </CardHeader>
            </Card>

            <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
                <DialogContent layout="structured" className="max-w-6xl sm:w-[calc(100vw-2rem)] sm:max-h-[calc(100dvh-var(--titlebar-height)-var(--safe-area-top)-var(--safe-area-bottom)-2rem)]">
                    <DialogHeader layout="structured">
                        <DialogTitle className="text-xl">
                            {activeTab === 'sales'
                                ? (editingSalesOrder ? (t('orders.form.editSalesOrder') || 'Edit Sales Order') : (t('orders.form.newSalesOrder') || 'New Sales Order'))
                                : (editingPurchaseOrder ? (t('orders.form.editPurchaseOrder') || 'Edit Purchase Order') : (t('orders.form.newPurchaseOrder') || 'New Purchase Order'))}
                        </DialogTitle>
                        <p className="text-sm text-muted-foreground">
                            {activeTab === 'sales'
                                ? 'Choose the customer and assign a source storage to each line before reserving stock.'
                                : 'Choose the supplier and assign a target storage to each line before posting stock.'}
                        </p>
                    </DialogHeader>

                    {activeTab === 'sales' ? (
                        <form onSubmit={handleSalesSubmit} className="flex min-h-0 flex-1 flex-col">
                            <DialogBody>
                                <div className="mb-6 grid gap-3 sm:grid-cols-3">
                                    <div className="rounded-2xl border bg-background/90 p-3 shadow-sm sm:p-4">
                                        <div className="flex items-start gap-3">
                                            <div className="rounded-xl bg-primary/10 p-2 text-primary">
                                                <UsersRound className="h-4 w-4" />
                                            </div>
                                            <div className="min-w-0">
                                                <p className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">
                                                    {t('orders.form.customer') || 'Customer'}
                                                </p>
                                                <p className="truncate text-sm font-semibold">{selectedCustomerName}</p>
                                            </div>
                                        </div>
                                    </div>
                                    <div className="rounded-2xl border bg-background/90 p-3 shadow-sm sm:p-4">
                                        <div className="flex items-start gap-3">
                                            <div className="rounded-xl bg-primary/10 p-2 text-primary">
                                                <Warehouse className="h-4 w-4" />
                                            </div>
                                            <div className="min-w-0">
                                                <p className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">
                                                    {t('orders.form.sourceStorage', { defaultValue: 'Source Storage' })}
                                                </p>
                                                <p className="truncate text-sm font-semibold">{selectedSalesStorageName}</p>
                                            </div>
                                        </div>
                                    </div>
                                    <div className="rounded-2xl border bg-background/90 p-3 shadow-sm sm:p-4">
                                        <div className="flex items-start gap-3">
                                            <div className="rounded-xl bg-primary/10 p-2 text-primary">
                                                <Wallet className="h-4 w-4" />
                                            </div>
                                            <div className="min-w-0">
                                                <p className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">
                                                    {t('common.total') || 'Total'}
                                                </p>
                                                <p className="truncate text-sm font-semibold">
                                                    {formatCurrency(salesPreview, salesForm.currency, features.iqd_display_preference)}
                                                </p>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                                <div className="grid gap-6 xl:grid-cols-[minmax(0,1.5fr)_minmax(320px,0.95fr)]">
                                    <Card className="border-border/60 shadow-sm">
                                        <CardHeader className="flex flex-col items-start justify-between gap-4 space-y-0 sm:flex-row">
                                            <div className="space-y-1">
                                                <CardTitle>{t('orders.form.addProducts') || 'Add Products'}</CardTitle>
                                                <p className="text-sm text-muted-foreground">
                                                    Pick the source storage inside each line so availability is checked against the right stock position.
                                                </p>
                                            </div>
                                            <Button type="button" variant="outline" size="sm" onClick={() => setSalesForm((current) => ({ ...current, items: [...current.items, createEmptyItem(current.items[current.items.length - 1]?.storageId || current.sourceStorageId || defaultStorageId)] }))}>
                                                <Plus className="me-1 h-3.5 w-3.5" />
                                                {t('orders.form.addItem') || 'Add Item'}
                                            </Button>
                                        </CardHeader>
                                        <CardContent className="space-y-3">
                                            {salesForm.items.map((item, index) => {
                                                const product = products.find((entry) => entry.id === item.productId)
                                                const lineTotal = roundFormAmount((Number(item.quantity) || 0) * (Number(item.unitPrice) || 0))

                                                return (
                                                    <div key={`sales-item-${index}`} className={cn('grid gap-3 rounded-2xl border bg-background p-4 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_110px_140px_40px]', salesMinimumPriceViolations.some((entry) => entry.lineIndex === index) && 'border-destructive bg-destructive/5 ring-1 ring-destructive/25')}>
                                                        <div className="space-y-2">
                                                            <Label className="md:hidden">{t('orders.form.table.product') || 'Product'}</Label>
                                                            <Select value={item.productId} onValueChange={(value) => updateSalesItem(index, { productId: value })}>
                                                                <SelectTrigger><SelectValue placeholder={t('orders.form.selectProduct') || 'Select Product'} /></SelectTrigger>
                                                                <SelectContent>
                                                                    {getSalesProductOptions(item.storageId, item.productId).map((productOption) => (
                                                                        <SelectItem key={productOption.id} value={productOption.id}>{productOption.name}</SelectItem>
                                                                    ))}
                                                                </SelectContent>
                                                            </Select>
                                                        </div>
                                                        <div className="space-y-2">
                                                            <Label className="md:hidden">{t('orders.form.sourceStorage', { defaultValue: 'Source Storage' })}</Label>
                                                            <Select value={item.storageId} onValueChange={(value) => updateSalesItem(index, { storageId: value })}>
                                                                <SelectTrigger><SelectValue placeholder={t('orders.form.selectStorage', { defaultValue: 'Select Storage' })} /></SelectTrigger>
                                                                <SelectContent>
                                                                    {storages.map((storage) => (
                                                                        <SelectItem key={storage.id} value={storage.id}>
                                                                            {storage.isSystem ? (t(`storages.${storage.name.toLowerCase()}`) || storage.name) : storage.name}
                                                                        </SelectItem>
                                                                    ))}
                                                                </SelectContent>
                                                            </Select>
                                                            <p className="text-xs text-muted-foreground">
                                                                {item.storageId && item.productId
                                                                    ? `Available in ${getStorageDisplayName(item.storageId)}: ${getAvailableQuantity(item.productId, item.storageId)}`
                                                                    : 'Choose a storage for this line before checking stock.'}
                                                            </p>
                                                        </div>
                                                        <div className="space-y-2">
                                                            <Label className="md:hidden">{t('orders.form.table.qty') || 'Qty'}</Label>
                                                            <Input type="number" min={unitRegistry.isDynamicUnit(product?.unit) ? ORDER_DECIMAL_STEP : '1'} step={unitRegistry.isDynamicUnit(product?.unit) ? ORDER_DECIMAL_STEP : '1'} value={item.quantity} onChange={(event) => updateSalesItem(index, { quantity: event.target.value })} placeholder={t('common.quantity') || 'Quantity'} />
                                                        </div>
                                                        <div className="space-y-2">
                                                            <Label className="md:hidden">{t('orders.form.table.price') || 'Unit Price'}</Label>
                                                            <Input type="number" min="0" step={ORDER_DECIMAL_STEP} value={item.unitPrice} onChange={(event) => updateSalesItem(index, { unitPrice: event.target.value })} placeholder={t('common.price') || 'Price'} aria-invalid={salesMinimumPriceViolations.some((entry) => entry.lineIndex === index)} className={salesMinimumPriceViolations.some((entry) => entry.lineIndex === index) ? 'border-destructive text-destructive focus-visible:ring-destructive/25' : undefined} />
                                                        </div>
                                                        <div className="flex items-start justify-end">
                                                            <Button type="button" variant="ghost" size="icon" className="text-destructive" onClick={() => setSalesForm((current) => ({ ...current, items: current.items.filter((_, itemIndex) => itemIndex !== index) }))}>
                                                                <Trash2 className="h-4 w-4" />
                                                            </Button>
                                                        </div>
                                                        <div className="flex items-center justify-between text-xs text-muted-foreground md:col-span-5">
                                                            <span>{product?.sku ? `SKU: ${product.sku}` : '\u00A0'}</span>
                                                            <span>{(t('orders.form.table.total') || 'Total')}: {formatCurrency(lineTotal, salesForm.currency, features.iqd_display_preference)}</span>
                                                        </div>
                                                        {salesMinimumPriceViolations.find((entry) => entry.lineIndex === index) && product?.minimumSellingPrice != null && (
                                                            <p role="alert" className="text-sm font-semibold text-destructive md:col-span-5">
                                                                {salesMinimumPriceViolations.find((entry) => entry.lineIndex === index)?.currencyUnavailable
                                                                    ? t('products.minimumSellingPrice.currencyUnavailable', { productName: product.name })
                                                                    : t('products.minimumSellingPrice.orderLineViolation', {
                                                                        productName: product.name,
                                                                        minimumPrice: formatCurrency(product.minimumSellingPrice, product.currency, features.iqd_display_preference)
                                                                    })}
                                                            </p>
                                                        )}
                                                    </div>
                                                )
                                            })}
                                        </CardContent>
                                    </Card>

                                    <div className="space-y-6">
                                        <Card className="border-border/60 shadow-sm">
                                            <CardHeader className="space-y-1">
                                                <CardTitle>Order Setup</CardTitle>
                                                <p className="text-sm text-muted-foreground">
                                                    Customer, payment, and fulfillment details in one place.
                                                </p>
                                            </CardHeader>
                                            <CardContent className="space-y-4">
                                                <div className="space-y-2">
                                                    <Label>{t('orders.form.customer') || 'Customer'}</Label>
                                                    <Select value={salesForm.customerId} onValueChange={(value) => {
                                                        const customer = customers.find((entry) => entry.id === value)
                                                        setSalesForm((current) => ({ ...current, customerId: value, currency: customer?.defaultCurrency || current.currency }))
                                                    }}>
                                                        <SelectTrigger><SelectValue placeholder={t('orders.form.selectCustomer') || 'Select Customer'} /></SelectTrigger>
                                                        <SelectContent>
                                                            {customers.map((customer) => (
                                                                <SelectItem key={customer.id} value={customer.id}>{customer.partnerName}</SelectItem>
                                                            ))}
                                                        </SelectContent>
                                                    </Select>
                                                </div>
                                                <div className="grid gap-4 sm:grid-cols-2">
                                                    <div className="space-y-2">
                                                        <Label htmlFor="sales-delivery" className="flex items-center gap-2">
                                                            <CalendarDays className="h-4 w-4 text-muted-foreground" />
                                                            {t('orders.form.date') || 'Date'}
                                                        </Label>
                                                        <DateTimePicker
                                                            id="sales-delivery"
                                                            mode="date-time"
                                                            date={parseLocalDateTimeValue(salesForm.expectedDeliveryDate)}
                                                            setDate={(value) => setSalesForm((current) => ({
                                                                ...current,
                                                                expectedDeliveryDate: value ? formatLocalDateTimeValue(value) : ''
                                                            }))}
                                                            placeholder={t('orders.form.date') || 'Date'}
                                                        />
                                                    </div>
                                                    <div className="space-y-2">
                                                        <Label>{t('orders.form.currency') || 'Currency'}</Label>
                                                        <Input value={salesForm.currency.toUpperCase()} disabled />
                                                    </div>
                                                </div>
                                                <div className="space-y-2">
                                                    <Label htmlFor="sales-payment" className="flex items-center gap-2">
                                                        <CreditCard className="h-4 w-4 text-muted-foreground" />
                                                        {t('pos.paymentMethod') || 'Payment Method'}
                                                        <span className="text-destructive">*</span>
                                                    </Label>
                                                    <PaymentMethodSelect
                                                        id="sales-payment"
                                                        value={salesForm.paymentMethod as PaymentMethodOption}
                                                        onValueChange={(value) => setSalesForm((current) => ({ ...current, paymentMethod: value }))}
                                                        workspaceId={user?.workspaceId}
                                                        methods={simpleSalesPaymentMethods}
                                                        disabled={salesOrderHidePermissions.isLoading || simpleSalesPaymentMethods.length === 0}
                                                        unavailableValueLabel={salesOrderHidePermissions.isPaymentMethodRestricted(salesForm.paymentMethod)
                                                            ? t('members.permissions.currentSalesOrderMethodRestricted', {
                                                                method: getSalesOrderPaymentMethodLabel(salesForm.paymentMethod as PaymentMethodOption, t),
                                                                defaultValue: '{{method}} is hidden for this member. Choose an allowed method.'
                                                            })
                                                            : getSalesOrderPaymentMethodLabel(salesForm.paymentMethod as PaymentMethodOption, t)}
                                                    />
                                                    {salesOrderHidePermissions.isLoading ? (
                                                        <p role="status" className="text-xs text-muted-foreground">
                                                            {t('members.permissions.salesOrderPermissionsLoading', { defaultValue: 'Sales Order permissions are still loading.' })}
                                                        </p>
                                                    ) : simpleSalesPaymentMethods.length === 0 ? (
                                                        <p role="alert" className="text-xs text-destructive">
                                                            {t('members.permissions.noSalesOrderPaymentMethodsAllowed', { defaultValue: 'No Sales Order payment methods are currently allowed. Ask an administrator to update your permissions.' })}
                                                        </p>
                                                    ) : salesOrderHidePermissions.isPaymentMethodRestricted(salesForm.paymentMethod) ? (
                                                        <p role="alert" className="text-xs text-destructive">
                                                            {t('members.permissions.currentSalesOrderMethodRestricted', {
                                                                method: getSalesOrderPaymentMethodLabel(salesForm.paymentMethod as PaymentMethodOption, t),
                                                                defaultValue: '{{method}} is hidden for this member. Choose an allowed method.'
                                                            })}
                                                        </p>
                                                    ) : null}
                                                </div>
                                                <div className="flex items-center justify-between rounded-2xl border bg-muted/20 px-4 py-3">
                                                    <div>
                                                        <div className="text-sm font-medium">Paid on save</div>
                                                        <div className="text-xs text-muted-foreground">Mark the order as already settled.</div>
                                                    </div>
                                                    <Switch checked={salesForm.isPaid} onCheckedChange={(checked) => setSalesForm((current) => ({ ...current, isPaid: checked }))} />
                                                </div>
                                                {salesForm.isPaid ? (
                                                    <PaymentAccountSelector
                                                        workspaceId={user?.workspaceId}
                                                        value={salesPaymentAccount?.id ?? null}
                                                        onValueChange={setSalesPaymentAccount}
                                                        cashDrawerOnly={salesForm.paymentMethod === 'cash'}
                                                    />
                                                ) : null}
                                                <div className="space-y-2">
                                                    <Label htmlFor="sales-shipping" className="flex items-center gap-2">
                                                        <Truck className="h-4 w-4 text-muted-foreground" />
                                                        {t('orders.form.shippingAddress') || 'Shipping Address'}
                                                    </Label>
                                                    <Textarea id="sales-shipping" rows={3} value={salesForm.shippingAddress} onChange={(event) => setSalesForm((current) => ({ ...current, shippingAddress: event.target.value }))} placeholder={t('orders.form.shippingPlaceholder') || 'Enter shipping address...'} />
                                                </div>
                                                <div className="space-y-2">
                                                    <Label htmlFor="sales-notes">{t('orders.form.notes') || 'Notes'}</Label>
                                                    <Textarea id="sales-notes" rows={3} value={salesForm.notes} onChange={(event) => setSalesForm((current) => ({ ...current, notes: event.target.value }))} />
                                                </div>
                                            </CardContent>
                                        </Card>

                                        <Card className="border-border/60 shadow-sm">
                                            <CardHeader className="space-y-1">
                                                <CardTitle>Commercials</CardTitle>
                                                <p className="text-sm text-muted-foreground">
                                                    Review pricing and settlement before saving the draft.
                                                </p>
                                            </CardHeader>
                                            <CardContent className="space-y-4">
                                                <div className="grid gap-4 sm:grid-cols-2">
                                                    <div className="space-y-2">
                                                        <Label htmlFor="sales-discount">{t('orders.form.discount') || 'Discount'}</Label>
                                                        <Input id="sales-discount" type="number" min="0" step={ORDER_DECIMAL_STEP} value={salesForm.discount} onChange={(event) => setSalesForm((current) => ({ ...current, discount: event.target.value }))} />
                                                    </div>
                                                    <div className="space-y-2">
                                                        <Label htmlFor="sales-tax">{t('orders.form.tax') || 'Tax'}</Label>
                                                        <Input id="sales-tax" type="number" min="0" step={ORDER_DECIMAL_STEP} value={salesForm.tax} onChange={(event) => setSalesForm((current) => ({ ...current, tax: event.target.value }))} />
                                                    </div>
                                                </div>
                                                <div className="rounded-2xl border bg-muted/30 p-4">
                                                    <div className="flex items-center justify-between text-sm">
                                                        <span>Items configured</span>
                                                        <span className="font-semibold">{salesConfiguredItemsCount}</span>
                                                    </div>
                                                    <div className="mt-2 flex items-center justify-between text-sm">
                                                        <span>{t('pos.paymentMethod') || 'Payment Method'}</span>
                                                        <span className="font-medium">{getPaymentMethodLabel(salesForm.paymentMethod)}</span>
                                                    </div>
                                                    <div className="mt-2 flex items-center justify-between text-sm">
                                                        <span>{t('common.total') || 'Total'}</span>
                                                        <span className="text-xl font-black">{formatCurrency(salesPreview, salesForm.currency, features.iqd_display_preference)}</span>
                                                    </div>
                                                    <div className="mt-3 flex items-start gap-2 text-sm text-muted-foreground">
                                                        <Wallet className="mt-0.5 h-4 w-4" />
                                                        <span>{salesForm.isPaid ? 'This order will start as paid.' : 'This order will start as unpaid until payment is posted.'}</span>
                                                    </div>
                                                </div>
                                            </CardContent>
                                        </Card>
                                    </div>
                                </div>
                            </DialogBody>

                            <DialogFooter layout="structured">
                                <Button type="button" variant="outline" className="w-full sm:w-auto" onClick={() => setDialogOpen(false)}>{t('common.cancel') || 'Cancel'}</Button>
                                <Button type="submit" className="w-full sm:w-auto" disabled={isSaving || salesOrderHidePermissions.isLoading || !salesOrderHidePermissions.isPaymentMethodAllowed(salesForm.paymentMethod) || salesMinimumPriceViolations.length > 0}>
                                    {isSaving ? (t('common.loading') || 'Loading...') : (editingSalesOrder ? (t('common.save') || 'Save') : (t('orders.form.saveOrder') || 'Save Order'))}
                                </Button>
                            </DialogFooter>
                        </form>
                    ) : (
                        <form onSubmit={handlePurchaseSubmit} className="flex min-h-0 flex-1 flex-col">
                            <DialogBody>
                                <div className="mb-6 grid gap-3 sm:grid-cols-3">
                                    <div className="rounded-2xl border bg-background/90 p-3 shadow-sm sm:p-4">
                                        <div className="flex items-start gap-3">
                                            <div className="rounded-xl bg-primary/10 p-2 text-primary">
                                                <Truck className="h-4 w-4" />
                                            </div>
                                            <div className="min-w-0">
                                                <p className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">
                                                    {t('orders.form.supplier') || 'Supplier'}
                                                </p>
                                                <p className="truncate text-sm font-semibold">{selectedSupplierName}</p>
                                            </div>
                                        </div>
                                    </div>
                                    <div className="rounded-2xl border bg-background/90 p-3 shadow-sm sm:p-4">
                                        <div className="flex items-start gap-3">
                                            <div className="rounded-xl bg-primary/10 p-2 text-primary">
                                                <Warehouse className="h-4 w-4" />
                                            </div>
                                            <div className="min-w-0">
                                                <p className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">
                                                    {t('orders.form.destinationStorage', { defaultValue: 'Target Storage' })}
                                                </p>
                                                <p className="truncate text-sm font-semibold">{selectedPurchaseStorageName}</p>
                                            </div>
                                        </div>
                                    </div>
                                    <div className="rounded-2xl border bg-background/90 p-3 shadow-sm sm:p-4">
                                        <div className="flex items-start gap-3">
                                            <div className="rounded-xl bg-primary/10 p-2 text-primary">
                                                <Wallet className="h-4 w-4" />
                                            </div>
                                            <div className="min-w-0">
                                                <p className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">
                                                    {t('common.total') || 'Total'}
                                                </p>
                                                <p className="truncate text-sm font-semibold">
                                                    {formatCurrency(purchasePreview, purchaseForm.currency, features.iqd_display_preference)}
                                                </p>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                                <div className="grid gap-6 xl:grid-cols-[minmax(0,1.5fr)_minmax(320px,0.95fr)]">
                                    <Card className="border-border/60 shadow-sm">
                                        <CardHeader className="flex flex-col items-start justify-between gap-4 space-y-0 sm:flex-row">
                                            <div className="space-y-1">
                                                <CardTitle>{t('orders.form.addProducts') || 'Add Products'}</CardTitle>
                                                <p className="text-sm text-muted-foreground">
                                                    Pick the target storage inside each line so every received product lands in the right place.
                                                </p>
                                            </div>
                                            <Button type="button" variant="outline" size="sm" onClick={() => setPurchaseForm((current) => ({ ...current, items: [...current.items, createEmptyItem(current.items[current.items.length - 1]?.storageId || current.destinationStorageId || defaultStorageId)] }))}>
                                                <Plus className="me-1 h-3.5 w-3.5" />
                                                {t('orders.form.addItem') || 'Add Item'}
                                            </Button>
                                        </CardHeader>
                                        <CardContent className="space-y-3">
                                            {purchaseForm.items.map((item, index) => {
                                                const product = products.find((entry) => entry.id === item.productId)
                                                const lineTotal = roundFormAmount((Number(item.quantity) || 0) * (Number(item.unitPrice) || 0))
                                                const createsBatch = product
                                                    ? shouldCreatePurchaseCostBatch(
                                                        convertCurrencyAmountWithLiveRates(
                                                            Number(item.unitPrice) || 0,
                                                            purchaseForm.currency,
                                                            product.currency,
                                                            liveRates
                                                        ),
                                                        product.costPrice ?? 0,
                                                        product.currency
                                                    )
                                                    : false

                                                return (
                                                    <div key={item.id} className="grid gap-3 rounded-2xl border bg-background p-4 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_110px_140px_40px]">
                                                        <div className="space-y-2">
                                                            <Label className="md:hidden">{t('orders.form.table.product') || 'Product'}</Label>
                                                            <Select value={item.productId} onValueChange={(value) => updatePurchaseItem(index, { productId: value })}>
                                                                <SelectTrigger><SelectValue placeholder={t('orders.form.selectProduct') || 'Select Product'} /></SelectTrigger>
                                                                <SelectContent>
                                                                    {products.map((productOption) => (
                                                                        <SelectItem key={productOption.id} value={productOption.id}>{productOption.name}</SelectItem>
                                                                    ))}
                                                                </SelectContent>
                                                            </Select>
                                                        </div>
                                                        <div className="space-y-2">
                                                            <Label className="md:hidden">{t('orders.form.destinationStorage', { defaultValue: 'Target Storage' })}</Label>
                                                            <Select value={item.storageId} onValueChange={(value) => updatePurchaseItem(index, { storageId: value })}>
                                                                <SelectTrigger><SelectValue placeholder={t('orders.form.selectStorage', { defaultValue: 'Select Storage' })} /></SelectTrigger>
                                                                <SelectContent>
                                                                    {storages.map((storage) => (
                                                                        <SelectItem key={storage.id} value={storage.id}>
                                                                            {storage.isSystem ? (t(`storages.${storage.name.toLowerCase()}`) || storage.name) : storage.name}
                                                                        </SelectItem>
                                                                    ))}
                                                                </SelectContent>
                                                            </Select>
                                                            <p className="text-xs text-muted-foreground">
                                                                {item.storageId
                                                                    ? `Will be received into ${getStorageDisplayName(item.storageId)} when the order is completed.`
                                                                    : 'Choose a target storage for this line.'}
                                                            </p>
                                                        </div>
                                                        <div className="space-y-2">
                                                            <Label className="md:hidden">{t('orders.form.table.qty') || 'Qty'}</Label>
                                                            <Input type="number" min={unitRegistry.isDynamicUnit(product?.unit) ? ORDER_DECIMAL_STEP : '1'} step={unitRegistry.isDynamicUnit(product?.unit) ? ORDER_DECIMAL_STEP : '1'} value={item.quantity} onChange={(event) => updatePurchaseItem(index, { quantity: event.target.value })} placeholder={t('common.quantity') || 'Quantity'} />
                                                        </div>
                                                        <div className="space-y-2">
                                                            <Label className="md:hidden">{t('orders.form.table.price') || 'Unit Price'}</Label>
                                                            <Input type="number" min="0" step={ORDER_DECIMAL_STEP} value={item.unitPrice} onChange={(event) => updatePurchaseItem(index, { unitPrice: event.target.value })} placeholder={t('common.price') || 'Price'} />
                                                        </div>
                                                        <div className="flex items-start justify-end">
                                                            <Button type="button" variant="ghost" size="icon" className="text-destructive" onClick={() => setPurchaseForm((current) => ({ ...current, items: current.items.filter((_, itemIndex) => itemIndex !== index) }))}>
                                                                <Trash2 className="h-4 w-4" />
                                                            </Button>
                                                        </div>
                                                        <div className="flex items-center justify-between text-xs text-muted-foreground md:col-span-5">
                                                            <span>{product?.sku ? `SKU: ${product.sku}` : '\u00A0'}</span>
                                                            <span>{(t('orders.form.table.total') || 'Total')}: {formatCurrency(lineTotal, purchaseForm.currency, features.iqd_display_preference)}</span>
                                                        </div>
                                                        {createsBatch && <div className="grid gap-3 border-t pt-3 md:col-span-5 md:grid-cols-4">
                                                            <div className="space-y-2">
                                                                <Label>Batch / Lot Number</Label>
                                                                <Input value={item.batchNumber} onChange={(event) => updatePurchaseItem(index, { batchNumber: event.target.value })} placeholder="Auto-generated" />
                                                            </div>
                                                            <div className="space-y-2">
                                                                <Label>Batch Selling Price{product ? ` (${product.currency.toUpperCase()})` : ''}</Label>
                                                                <Input type="number" min="0" step={ORDER_DECIMAL_STEP} value={item.batchSalePrice} onChange={(event) => updatePurchaseItem(index, { batchSalePrice: event.target.value })} placeholder={product ? String(product.price) : '0'} />
                                                            </div>
                                                            <div className="space-y-2">
                                                                <Label>Manufacturing Date</Label>
                                                                <Input type="date" value={item.batchManufacturingDate} onChange={(event) => updatePurchaseItem(index, { batchManufacturingDate: event.target.value })} />
                                                            </div>
                                                            <div className="space-y-2">
                                                                <Label>Expiry Date</Label>
                                                                <Input type="date" value={item.batchExpiryDate} onChange={(event) => updatePurchaseItem(index, { batchExpiryDate: event.target.value })} />
                                                            </div>
                                                        </div>}
                                                    </div>
                                                )
                                            })}
                                        </CardContent>
                                    </Card>

                                    <div className="space-y-6">
                                        <Card className="border-border/60 shadow-sm">
                                            <CardHeader className="space-y-1">
                                                <CardTitle>Order Setup</CardTitle>
                                                <p className="text-sm text-muted-foreground">
                                                    Supplier, payment, and receiving notes in one place.
                                                </p>
                                            </CardHeader>
                                            <CardContent className="space-y-4">
                                                <div className="space-y-2">
                                                    <Label>{t('orders.form.supplier') || 'Supplier'}</Label>
                                                    <Select value={purchaseForm.supplierId} onValueChange={(value) => {
                                                        const supplier = suppliers.find((entry) => entry.id === value)
                                                        setPurchaseForm((current) => ({ ...current, supplierId: value, currency: supplier?.defaultCurrency || current.currency }))
                                                    }}>
                                                        <SelectTrigger><SelectValue placeholder={t('orders.form.selectSupplier') || 'Select Supplier'} /></SelectTrigger>
                                                        <SelectContent>
                                                            {suppliers.map((supplier) => (
                                                                <SelectItem key={supplier.id} value={supplier.id}>{supplier.partnerName}</SelectItem>
                                                            ))}
                                                        </SelectContent>
                                                    </Select>
                                                </div>
                                                <div className="grid gap-4 sm:grid-cols-2">
                                                    <div className="space-y-2">
                                                        <Label htmlFor="purchase-delivery" className="flex items-center gap-2">
                                                            <CalendarDays className="h-4 w-4 text-muted-foreground" />
                                                            {t('orders.form.date') || 'Date'}
                                                        </Label>
                                                        <DateTimePicker
                                                            id="purchase-delivery"
                                                            mode="date-time"
                                                            date={parseLocalDateTimeValue(purchaseForm.expectedDeliveryDate)}
                                                            setDate={(value) => setPurchaseForm((current) => ({
                                                                ...current,
                                                                expectedDeliveryDate: value ? formatLocalDateTimeValue(value) : ''
                                                            }))}
                                                            placeholder={t('orders.form.date') || 'Date'}
                                                        />
                                                    </div>
                                                    <div className="space-y-2">
                                                        <Label>{t('orders.form.currency') || 'Currency'}</Label>
                                                        <Input value={purchaseForm.currency.toUpperCase()} disabled />
                                                    </div>
                                                </div>
                                                <div className="space-y-2">
                                                    <Label htmlFor="purchase-payment" className="flex items-center gap-2">
                                                        <CreditCard className="h-4 w-4 text-muted-foreground" />
                                                        {t('pos.paymentMethod') || 'Payment Method'}
                                                    </Label>
                                                    <PaymentMethodSelect
                                                        id="purchase-payment"
                                                        value={purchaseForm.paymentMethod as PaymentMethodOption}
                                                        onValueChange={(value) => setPurchaseForm((current) => ({ ...current, paymentMethod: value }))}
                                                        workspaceId={user?.workspaceId}
                                                        methods={['cash', 'bank_transfer'] as const}
                                                    />
                                                </div>
                                                <div className="flex items-center justify-between rounded-2xl border bg-muted/20 px-4 py-3">
                                                    <div>
                                                        <div className="text-sm font-medium">Paid on save</div>
                                                        <div className="text-xs text-muted-foreground">Record the order as already settled.</div>
                                                    </div>
                                                    <Switch checked={purchaseForm.isPaid} onCheckedChange={(checked) => setPurchaseForm((current) => ({ ...current, isPaid: checked }))} />
                                                </div>
                                                {purchaseForm.isPaid ? (
                                                    <PaymentAccountSelector
                                                        workspaceId={user?.workspaceId}
                                                        value={purchasePaymentAccount?.id ?? null}
                                                        onValueChange={setPurchasePaymentAccount}
                                                        cashDrawerOnly={purchaseForm.paymentMethod === 'cash'}
                                                    />
                                                ) : null}
                                                <div className="space-y-2">
                                                    <Label htmlFor="purchase-notes">{t('orders.form.notes') || 'Notes'}</Label>
                                                    <Textarea id="purchase-notes" rows={4} value={purchaseForm.notes} onChange={(event) => setPurchaseForm((current) => ({ ...current, notes: event.target.value }))} />
                                                </div>
                                            </CardContent>
                                        </Card>

                                        <Card className="border-border/60 shadow-sm">
                                            <CardHeader className="space-y-1">
                                                <CardTitle>Commercials</CardTitle>
                                                <p className="text-sm text-muted-foreground">
                                                    Review purchase totals and where incoming stock will land.
                                                </p>
                                            </CardHeader>
                                            <CardContent className="space-y-4">
                                                <div className="space-y-2">
                                                    <Label htmlFor="purchase-discount">{t('orders.form.discount') || 'Discount'}</Label>
                                                    <Input id="purchase-discount" type="number" min="0" step={ORDER_DECIMAL_STEP} value={purchaseForm.discount} onChange={(event) => setPurchaseForm((current) => ({ ...current, discount: event.target.value }))} />
                                                </div>
                                                <div className="rounded-2xl border bg-muted/30 p-4">
                                                    <div className="flex items-center justify-between text-sm">
                                                        <span>Items configured</span>
                                                        <span className="font-semibold">{purchaseConfiguredItemsCount}</span>
                                                    </div>
                                                    <div className="mt-2 flex items-center justify-between text-sm">
                                                        <span>{t('pos.paymentMethod') || 'Payment Method'}</span>
                                                        <span className="font-medium">{getPaymentMethodLabel(purchaseForm.paymentMethod)}</span>
                                                    </div>
                                                    <div className="mt-2 flex items-center justify-between text-sm">
                                                        <span>{t('common.total') || 'Total'}</span>
                                                        <span className="text-xl font-black">{formatCurrency(purchasePreview, purchaseForm.currency, features.iqd_display_preference)}</span>
                                                    </div>
                                                    <div className="mt-3 flex items-start gap-2 text-sm text-muted-foreground">
                                                        <PackagePlus className="mt-0.5 h-4 w-4" />
                                                        <span>{`Completing this order will add stock to ${selectedPurchaseStorageName}.`}</span>
                                                    </div>
                                                </div>
                                            </CardContent>
                                        </Card>
                                    </div>
                                </div>
                            </DialogBody>

                            <DialogFooter layout="structured">
                                <Button type="button" variant="outline" className="w-full sm:w-auto" onClick={() => setDialogOpen(false)}>{t('common.cancel') || 'Cancel'}</Button>
                                <Button type="submit" className="w-full sm:w-auto" disabled={isSaving}>
                                    {isSaving ? (t('common.loading') || 'Loading...') : (editingPurchaseOrder ? (t('common.save') || 'Save') : (t('orders.form.saveOrder') || 'Save Order'))}
                                </Button>
                            </DialogFooter>
                        </form>
                    )}
                </DialogContent>
            </Dialog>

            <SettlementDialog
                open={!!settlementTarget}
                onOpenChange={(open) => {
                    if (!open) {
                        setSettlementTarget(null)
                    }
                }}
                obligation={settlementTarget}
                isSubmitting={isSubmittingSettlement}
                onSubmit={handleOrderSettlement}
            />

            <PaymentReversalDialog
                open={!!transactionToReverse}
                onOpenChange={(open) => {
                    if (!open) setTransactionToReverse(null)
                }}
                onSubmit={confirmOrderPaymentReversal}
                isProcessing={isReversingPayment}
                transaction={transactionToReverse}
                workspaceId={workspaceId}
                iqdPreference={features.iqd_display_preference}
            />

            <DeleteConfirmationModal
                isOpen={!!deleteTarget}
                onClose={() => setDeleteTarget(null)}
                onConfirm={handleDeleteConfirm}
                itemName={deleteTarget?.order.orderNumber}
                title={t('orders.confirmDelete') || 'Delete Order'}
                description={t('orders.deleteWarning') || 'This will permanently remove the order record. Associated invoices should be checked.'}
            />

            <Dialog open={lockConfirm.isOpen} onOpenChange={(open) => !open && setLockConfirm({ isOpen: false, orderId: '', type: null })}>
                <DialogContent className="max-w-[400px] rounded-3xl p-0 overflow-hidden border-none shadow-2xl">
                    <div className="bg-gradient-to-b from-amber-500/10 to-transparent p-8 text-center space-y-4">
                        <div className="mx-auto w-16 h-16 bg-amber-500/20 rounded-2xl flex items-center justify-center mb-2">
                            <Lock className="w-8 h-8 text-amber-600" />
                        </div>
                        <DialogHeader>
                            <DialogTitle className="text-2xl font-black text-center">{t('orders.lockTitle') || 'Lock Order?'}</DialogTitle>
                        </DialogHeader>
                        <p className="text-muted-foreground text-sm font-medium leading-relaxed">
                            {t('orders.lockDescription') || 'Locking this order will prevent any changes to its payment status. This action cannot be undone.'}
                        </p>
                    </div>
                    <DialogFooter className="p-6 pt-2 grid grid-cols-2 gap-3 sm:justify-start">
                        <Button
                            variant="outline"
                            className="rounded-xl h-12 font-bold border-2"
                            onClick={() => setLockConfirm({ isOpen: false, orderId: '', type: null })}
                        >
                            {t('common.cancel')}
                        </Button>
                        <Button
                            className="rounded-xl h-12 font-bold bg-amber-600 hover:bg-amber-700 shadow-lg shadow-amber-600/20"
                            onClick={handleLockConfirm}
                        >
                            {t('orders.actions.lock') || 'Lock Now'}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={cancelConfirm.isOpen} onOpenChange={(open) => !isCancellingOrder && !open && setCancelConfirm({ isOpen: false, orderId: '', type: null })}>
                <DialogContent className="max-w-[400px] rounded-3xl p-0 overflow-hidden border-none shadow-2xl">
                    <div className="bg-gradient-to-b from-red-500/10 to-transparent p-8 text-center space-y-4">
                        <div className="mx-auto w-16 h-16 bg-red-500/20 rounded-2xl flex items-center justify-center mb-2">
                            <XCircle className="w-8 h-8 text-red-600" />
                        </div>
                        <DialogHeader>
                            <DialogTitle className="text-2xl font-black text-center">{t('orders.cancelTitle') || 'Cancel Order?'}</DialogTitle>
                        </DialogHeader>
                        <p className="text-muted-foreground text-sm font-medium leading-relaxed">
                            {t('orders.cancelDescription') || 'Are you sure you want to cancel this order? This action cannot be undone.'}
                        </p>
                    </div>
                    <DialogFooter className="p-6 pt-2 grid grid-cols-2 gap-3 sm:justify-start">
                        <Button
                            variant="outline"
                            className="rounded-xl h-12 font-bold border-2"
                            onClick={() => setCancelConfirm({ isOpen: false, orderId: '', type: null })}
                            disabled={isCancellingOrder}
                        >
                            {t('common.back') || 'Back'}
                        </Button>
                        <Button
                            className="rounded-xl h-12 font-bold bg-red-600 hover:bg-red-700 shadow-lg shadow-red-600/20"
                            onClick={handleCancelConfirm}
                            disabled={isCancellingOrder}
                        >
                            {isCancellingOrder ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" />{t('orders.details.cancelling')}</> : t('orders.actions.cancel')}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <AppDialog open={archivesOpen} onOpenChange={setArchivesOpen}>
                <AppDialogContent className="max-w-4xl">
                    <AppDialogHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        <AppDialogTitle className="flex items-center gap-2">
                            <Archive className="h-5 w-5 text-primary" />
                            {activeTab === 'sales' ? t('orders.archive.salesTitle') : t('orders.archive.purchaseTitle')}
                        </AppDialogTitle>
                        {archivedOrdersPage.totalCount > 0 ? (
                            <AppPagination
                                currentPage={archivedPagination.currentPage}
                                totalCount={archivedOrdersPage.totalCount}
                                pageCount={archivedPagination.pageCount}
                                pageSize={archivePagination.pageSize}
                                pageSizeOptions={[...ORDERS_PAGE_SIZE_OPTIONS]}
                                onPageChange={archivePagination.setCurrentPage}
                                onPageSizeChange={archivePagination.setPageSize}
                                className="w-auto"
                            />
                        ) : null}
                    </AppDialogHeader>
                    <AppDialogBody className="space-y-3">
                        {archivedOrdersPage.isLoading ? (
                            <div className="flex min-h-60 items-center justify-center gap-2 text-center text-muted-foreground" aria-live="polite">
                                <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                                {t('common.loading', { defaultValue: 'Loading...' })}
                            </div>
                        ) : archivedOrdersPage.error ? (
                            <div className="rounded-xl border border-dashed px-4 py-10 text-center text-sm text-destructive">
                                {t('orders.listLoadError')}
                            </div>
                        ) : archivedOrdersPage.rows.length === 0 ? (
                            <div className="rounded-xl border border-dashed px-4 py-10 text-center text-sm text-muted-foreground">
                                {t('orders.archive.empty')}
                            </div>
                        ) : archivedOrdersPage.rows.map((order) => {
                            const isReturned = activeTab === 'sales'
                                ? (order as SalesOrder).returnStatus === 'full' || order.status === 'returned'
                                : order.status === 'returned'
                            const status = isReturned ? 'returned' : order.status
                            const partnerName = activeTab === 'sales'
                                ? (order as SalesOrder).customerName
                                : (order as PurchaseOrder).supplierName
                            return (
                                <div key={order.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-border/70 bg-background p-3 sm:p-4">
                                    <div className="min-w-0 flex-1 space-y-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="font-semibold">{order.orderNumber}</span>
                                            <OrderStatusBadge status={status} label={isReturned
                                                ? t('sales.return.returnedStatus')
                                                : formatStatusLabel(t, status)} />
                                        </div>
                                        <div className="truncate text-sm text-muted-foreground">{partnerName}</div>
                                        <div className="text-xs text-muted-foreground">
                                            {formatDate(order.createdAt)}{hideSalesOrderTotal ? '' : ` · ${formatCurrency(order.total, order.currency, features.iqd_display_preference)}`}
                                        </div>
                                    </div>
                                    <Button
                                        variant="outline"
                                        className="shrink-0 gap-2"
                                        onClick={() => {
                                            setArchivesOpen(false)
                                            openOrderDetails(order.id)
                                        }}
                                    >
                                        <Eye className="h-4 w-4" />
                                        {t('orders.archive.view')}
                                    </Button>
                                </div>
                            )
                        })}
                    </AppDialogBody>
                    <AppDialogFooter>
                        <Button variant="outline" onClick={() => setArchivesOpen(false)}>
                            {t('common.cancel')}
                        </Button>
                    </AppDialogFooter>
                </AppDialogContent>
            </AppDialog>

            <AppDialog open={salesOrderFiltersOpen} onOpenChange={setSalesOrderFiltersOpen}>
                <AppDialogContent className="max-w-5xl">
                    <AppDialogHeader>
                        <AppDialogTitle className="flex items-center gap-3 text-xl font-black tracking-tight">
                            <span className="rounded-2xl bg-primary/10 p-2.5 text-primary"><SlidersHorizontal className="h-5 w-5" /></span>
                            {t('orders.advancedFilters.dialogTitle')}
                        </AppDialogTitle>
                    </AppDialogHeader>
                    <AppDialogBody className="space-y-5">
                        <p className="text-sm text-muted-foreground">{t('orders.advancedFilters.dialogDescription')}</p>
                        <div className="grid gap-4 lg:grid-cols-2">
                            <section className="space-y-4 rounded-3xl border border-border/60 bg-background/80 p-4 sm:p-5">
                                <h3 className="flex items-center gap-2 text-base font-black tracking-tight"><UsersRound className="h-4 w-4 text-primary" />{t('orders.advancedFilters.customerAndOrder')}</h3>
                                <div className="space-y-2">
                                    <Label htmlFor="sales-orders-filter-customer">{t('orders.advancedFilters.customer')}</Label>
                                    <div className="flex min-w-0 items-center gap-2">
                                        <PartnerAutocompleteInput
                                            id="sales-orders-filter-customer"
                                            value={salesOrderFilterDraft.customerName}
                                            onChange={(value) => setSalesOrderFilterDraft((current) => ({ ...current, customerId: undefined, customerName: value }))}
                                            onSelectPartner={(partner) => setSalesOrderFilterDraft((current) => ({ ...current, customerId: partner.id, customerName: partner.partnerName }))}
                                            workspaceId={workspaceId}
                                            roles={['customer']}
                                            placeholder={t('orders.advancedFilters.searchCustomer')}
                                            className="min-w-0 flex-1"
                                        />
                                        {salesOrderFilterDraft.customerId ? (
                                            <>
                                                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300"><BadgeCheck className="h-3 w-3" />{t('orders.advancedFilters.linked')}</span>
                                                <Button type="button" variant="outline" size="icon" className="h-9 w-9 shrink-0" onClick={() => setSalesOrderFilterDraft((current) => ({ ...current, customerId: undefined, customerName: '' }))} aria-label={t('orders.advancedFilters.unlinkCustomer')} title={t('orders.advancedFilters.unlinkCustomer')}>
                                                    <Unlink className="h-4 w-4" />
                                                </Button>
                                            </>
                                        ) : null}
                                    </div>
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="sales-orders-filter-source-storage">{t('orders.advancedFilters.sourceStorage')}</Label>
                                    <Select
                                        value={salesOrderFilterDraft.sourceStorageId || 'all'}
                                        onValueChange={(value) => setSalesOrderFilterDraft((current) => ({ ...current, sourceStorageId: value === 'all' ? undefined : value }))}
                                    >
                                        <SelectTrigger id="sales-orders-filter-source-storage"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="all">{t('orders.advancedFilters.allStorages')}</SelectItem>
                                            {salesOrderFilterDraft.sourceStorageId && !accessibleStorages.some((storage) => storage.id === salesOrderFilterDraft.sourceStorageId) ? (
                                                <SelectItem value={salesOrderFilterDraft.sourceStorageId}>{t('orders.advancedFilters.unavailableOption', { value: salesOrderFilterDraft.sourceStorageId })}</SelectItem>
                                            ) : null}
                                            {accessibleStorages.map((storage) => <SelectItem key={storage.id} value={storage.id}>{storage.name}</SelectItem>)}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="grid gap-4 sm:grid-cols-2">
                                    <div className="space-y-2">
                                        <Label htmlFor="sales-orders-filter-approval">{t('orders.advancedFilters.approvalStatus')}</Label>
                                        <Select value={salesOrderFilterDraft.approvalStatus || 'all'} onValueChange={(value: SalesOrderApprovalFilter) => setSalesOrderFilterDraft((current) => ({ ...current, approvalStatus: value === 'all' ? undefined : value }))}>
                                            <SelectTrigger id="sales-orders-filter-approval"><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="all">{t('common.all')}</SelectItem>
                                                <SelectItem value="none">{t('orders.advancedFilters.noApproval')}</SelectItem>
                                                <SelectItem value="requested">{t('orders.advancedFilters.approvalRequested')}</SelectItem>
                                                <SelectItem value="approved">{t('orders.advancedFilters.approvalApproved')}</SelectItem>
                                                <SelectItem value="rejected">{t('orders.advancedFilters.approvalRejected')}</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                    <div className="space-y-2">
                                        <Label htmlFor="sales-orders-filter-return">{t('orders.advancedFilters.returnStatus')}</Label>
                                        <Select value={salesOrderFilterDraft.returnStatus || 'all'} onValueChange={(value: SalesOrderReturnFilter) => setSalesOrderFilterDraft((current) => ({ ...current, returnStatus: value === 'all' ? undefined : value }))}>
                                            <SelectTrigger id="sales-orders-filter-return"><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="all">{t('common.all')}</SelectItem>
                                                <SelectItem value="none">{t('orders.advancedFilters.noReturn')}</SelectItem>
                                                <SelectItem value="partial">{t('orders.advancedFilters.partialReturn')}</SelectItem>
                                                <SelectItem value="full">{t('sales.return.returnedStatus')}</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                </div>
                            </section>

                            <section className="space-y-4 rounded-3xl border border-border/60 bg-background/80 p-4 sm:p-5">
                                <h3 className="flex items-center gap-2 text-base font-black tracking-tight"><Package className="h-4 w-4 text-primary" />{t('orders.advancedFilters.itemsAndPayment')}</h3>
                                <div className="space-y-2">
                                    <Label htmlFor="sales-orders-filter-product">{t('orders.advancedFilters.product')}</Label>
                                    <div className="flex min-w-0 items-center gap-2">
                                        <div className="flex min-w-0 flex-1">
                                            <ProductsViewModalTrigger
                                                onClick={() => setProductFilterBrowseOpen(true)}
                                                label={t('orders.advancedFilters.browseProducts')}
                                                className="h-10 w-10 rounded-s-lg"
                                            />
                                            <ProductAutocompleteInput
                                                id="sales-orders-filter-product"
                                                value={salesOrderFilterDraft.productName}
                                                onChange={(value) => setSalesOrderFilterDraft((current) => ({ ...current, productId: undefined, productName: value }))}
                                                onSelectProduct={(product) => setSalesOrderFilterDraft((current) => ({ ...current, productId: product.id, productName: product.name }))}
                                                hasSelection={Boolean(salesOrderFilterDraft.productId)}
                                                linkedLabel={t('orders.advancedFilters.linked')}
                                                placeholder={t('orders.advancedFilters.searchProduct')}
                                                className="min-w-0 flex-1"
                                                inputClassName="rounded-s-none rounded-e-none border-s-0"
                                            />
                                        </div>
                                        {salesOrderFilterDraft.productId ? (
                                            <Button type="button" variant="outline" size="icon" className="h-9 w-9 shrink-0" onClick={() => setSalesOrderFilterDraft((current) => ({ ...current, productId: undefined, productName: '' }))} aria-label={t('orders.advancedFilters.unlinkProduct')} title={t('orders.advancedFilters.unlinkProduct')}>
                                                <Unlink className="h-4 w-4" />
                                            </Button>
                                        ) : null}
                                    </div>
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="sales-orders-filter-payment-method">{t('orders.advancedFilters.paymentMethod')}</Label>
                                    <PaymentMethodSelect
                                        id="sales-orders-filter-payment-method"
                                        allowNone
                                        noneLabel={t('orders.advancedFilters.allPaymentMethods')}
                                        value={(salesOrderFilterDraft.paymentMethod || null) as PaymentMethodOption | null}
                                        onValueChange={(value) => setSalesOrderFilterDraft((current) => ({ ...current, paymentMethod: value || undefined }))}
                                        methods={[...STANDARD_PAYMENT_METHODS, ...ORDER_FINANCING_PAYMENT_METHODS]}
                                        workspaceId={workspaceId}
                                    />
                                </div>
                                <CurrencySelector
                                    multiple
                                    label={t('orders.advancedFilters.currency')}
                                    value={salesOrderFilterDraft.currencies || []}
                                    allowedCurrencies={[...new Set([...ORDER_FILTER_CURRENCIES, ...(salesOrderFilterDraft.currencies || [])])]}
                                    allLabel={t('orders.advancedFilters.allCurrencies')}
                                    multipleLabel={t('orders.advancedFilters.selectedCurrencyCount', { count: salesOrderFilterDraft.currencies?.length || 0 })}
                                    onChange={(currencies) => setSalesOrderFilterDraft((current) => ({ ...current, currencies }))}
                                />
                                <p className="text-xs text-muted-foreground">{t('orders.advancedFilters.amountCurrencyHint')}</p>
                            </section>

                            <section className="space-y-4 rounded-3xl border border-border/60 bg-background/80 p-4 sm:p-5">
                                <h3 className="flex items-center gap-2 text-base font-black tracking-tight"><Wallet className="h-4 w-4 text-primary" />{t('orders.advancedFilters.amountsAndFinancing')}</h3>
                                <div className="space-y-2">
                                    <Label>{t('orders.advancedFilters.orderTotalRange')}</Label>
                                    <div className="grid gap-3 sm:grid-cols-2">
                                        <Input inputMode="decimal" aria-label={t('orders.advancedFilters.minTotal')} value={salesOrderFilterDraft.minTotal} onChange={(event) => setSalesOrderFilterDraft((current) => ({ ...current, minTotal: formatOrderFilterAmount(event.target.value) }))} placeholder="0" />
                                        <Input inputMode="decimal" aria-label={t('orders.advancedFilters.maxTotal')} value={salesOrderFilterDraft.maxTotal} onChange={(event) => setSalesOrderFilterDraft((current) => ({ ...current, maxTotal: formatOrderFilterAmount(event.target.value) }))} placeholder="0" />
                                    </div>
                                    <div className="grid grid-cols-2 gap-3 text-xs text-muted-foreground"><span>{t('orders.advancedFilters.minTotal')}</span><span>{t('orders.advancedFilters.maxTotal')}</span></div>
                                </div>
                                <div className="space-y-2">
                                    <Label>{t('orders.advancedFilters.remainingBalanceRange')}</Label>
                                    <div className="grid gap-3 sm:grid-cols-2">
                                        <Input inputMode="decimal" aria-label={t('orders.advancedFilters.minBalance')} value={salesOrderFilterDraft.minBalance} onChange={(event) => setSalesOrderFilterDraft((current) => ({ ...current, minBalance: formatOrderFilterAmount(event.target.value) }))} placeholder="0" />
                                        <Input inputMode="decimal" aria-label={t('orders.advancedFilters.maxBalance')} value={salesOrderFilterDraft.maxBalance} onChange={(event) => setSalesOrderFilterDraft((current) => ({ ...current, maxBalance: formatOrderFilterAmount(event.target.value) }))} placeholder="0" />
                                    </div>
                                    <div className="grid grid-cols-2 gap-3 text-xs text-muted-foreground"><span>{t('orders.advancedFilters.minBalance')}</span><span>{t('orders.advancedFilters.maxBalance')}</span></div>
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="sales-orders-filter-installments">{t('orders.advancedFilters.installmentOrders')}</Label>
                                    <Select value={salesOrderFilterDraft.installmentFilter || 'all'} onValueChange={(value: OrdersListInstallmentFilter) => setSalesOrderFilterDraft((current) => ({ ...current, installmentFilter: value }))}>
                                        <SelectTrigger id="sales-orders-filter-installments"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="all">{t('common.all')}</SelectItem>
                                            <SelectItem value="installments">{t('orders.advancedFilters.installmentsOnly')}</SelectItem>
                                            <SelectItem value="nonInstallments">{t('orders.advancedFilters.nonInstallments')}</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                            </section>

                            <section className="space-y-4 rounded-3xl border border-border/60 bg-background/80 p-4 sm:p-5">
                                <h3 className="flex items-center gap-2 text-base font-black tracking-tight"><ListFilter className="h-4 w-4 text-primary" />{t('orders.advancedFilters.sortTitle')}</h3>
                                <div className="space-y-2">
                                    <Label htmlFor="sales-orders-filter-sort">{t('orders.advancedFilters.sortBy')}</Label>
                                    <Select value={salesOrderFilterDraft.sort || 'created_desc'} onValueChange={(value: OrdersListSort) => setSalesOrderFilterDraft((current) => ({ ...current, sort: value }))}>
                                        <SelectTrigger id="sales-orders-filter-sort"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="created_desc">{t('orders.advancedFilters.sortNewest')}</SelectItem>
                                            <SelectItem value="created_asc">{t('orders.advancedFilters.sortOldest')}</SelectItem>
                                            <SelectItem value="total_desc">{t('orders.advancedFilters.sortTotalHigh')}</SelectItem>
                                            <SelectItem value="total_asc">{t('orders.advancedFilters.sortTotalLow')}</SelectItem>
                                            <SelectItem value="delivery_asc">{t('orders.advancedFilters.sortDeliverySoonest')}</SelectItem>
                                            <SelectItem value="delivery_desc">{t('orders.advancedFilters.sortDeliveryLatest')}</SelectItem>
                                            <SelectItem value="fulfilled_asc">{t('orders.advancedFilters.sortFulfilledSoonest')}</SelectItem>
                                            <SelectItem value="fulfilled_desc">{t('orders.advancedFilters.sortFulfilledLatest')}</SelectItem>
                                            <SelectItem value="order_number_asc">{t('orders.advancedFilters.sortOrderNumberAsc')}</SelectItem>
                                            <SelectItem value="order_number_desc">{t('orders.advancedFilters.sortOrderNumberDesc')}</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                {!salesOrderFilterDraftValid ? (
                                    <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2 text-sm text-destructive">{t('orders.advancedFilters.invalidAmountRange')}</p>
                                ) : null}
                            </section>
                        </div>
                    </AppDialogBody>
                    <AppDialogFooter className="flex-col-reverse sm:flex-row sm:justify-between">
                        <Button type="button" variant="ghost" onClick={resetSalesOrderFilterDraft} className="rounded-xl">
                            <RotateCcw className="me-2 h-4 w-4" />{t('orders.advancedFilters.resetDraft')}
                        </Button>
                        <div className="flex flex-col-reverse gap-2 sm:flex-row">
                            <Button type="button" variant="outline" onClick={() => setSalesOrderFiltersOpen(false)} className="rounded-xl">{t('common.cancel')}</Button>
                            <Button type="button" onClick={applySalesOrderFilters} disabled={!salesOrderFilterDraftValid} className="rounded-xl">{t('orders.advancedFilters.apply')}</Button>
                        </div>
                    </AppDialogFooter>
                </AppDialogContent>
            </AppDialog>

            <ProductsViewModal
                open={productFilterBrowseOpen}
                onOpenChange={setProductFilterBrowseOpen}
                products={products}
                storages={accessibleStorages}
                showStorageSelector={false}
                onSelectProduct={(product) => setSalesOrderFilterDraft((current) => ({ ...current, productId: product.id, productName: product.name }))}
                labels={{
                    title: t('orders.advancedFilters.browseProducts'),
                    description: t('orders.advancedFilters.productBrowseDescription'),
                    searchLabel: t('orders.advancedFilters.searchProduct'),
                    searchPlaceholder: t('orders.advancedFilters.searchProduct'),
                    storageLabel: t('orders.advancedFilters.sourceStorage'),
                    noProductsLabel: t('orders.advancedFilters.noProducts'),
                    noResultsLabel: t('common.autocomplete.noResults'),
                    skuLabel: t('products.form.sku', { defaultValue: 'SKU' }),
                    selectSourceLabel: t('orders.advancedFilters.selectProduct'),
                }}
            />

            <PrintFlow
                isOpen={showPrintPreview}
                onClose={() => {
                    setShowPrintPreview(false)
                    setOrdersForPrint(null)
                    setOrdersForProductsReport(null)
                    setSelectedProductsReportTemplate(null)
                    setSelectedOrderPrintMode(null)
                }}
                onConfirm={() => {
                    setShowPrintPreview(false)
                    setOrdersForPrint(null)
                    setOrdersForProductsReport(null)
                    setSelectedProductsReportTemplate(null)
                    setSelectedOrderPrintMode(null)
                }}
                title={selectedOrderPrintMode === 'productsReport'
                    ? t('orders.productsReport.title', { defaultValue: 'Sales Orders Products Report' })
                    : activeTab === 'sales' ? (t('orders.tabs.sales') || 'Sales Orders') : (t('orders.tabs.purchase') || 'Purchase Orders')}
                module="orders"
                features={features}
                workspaceName={workspaceName}
                documentId={selectedOrderPrintMode === 'productsReport'
                    ? getReportOriginId(workspaceId, 'order_report', 'sales-orders-products-report')
                    : undefined}
                originId={selectedOrderPrintMode === 'productsReport'
                    ? getReportOriginId(workspaceId, 'order_report', 'sales-orders-products-report')
                    : getReportOriginId(user?.workspaceId, 'order_report', `orders:${activeTab}`)}
                invoiceData={selectedOrderPrintMode === 'productsReport' ? undefined : {
                    invoiceid: `ORDERS-${activeTab.toUpperCase()}`,
                    totalAmount: (ordersForPrint || []).reduce((sum, order) => sum + order.total, 0),
                    settlementCurrency: features.default_currency || 'usd',
                    origin: 'order_report' as const,
                    createdByName: user?.name || 'Unknown',
                    cashierName: user?.name || 'Unknown',
                    printFormat: 'a4' as const
                }}
                pdfBuilder={selectedOrderPrintMode === 'productsReport' ? undefined : async ({ format }: { format: PrintFormat; effectiveId: string }) => {
                    const printLang = features?.print_lang && features.print_lang !== 'auto' ? features.print_lang : i18n.language
                    const orders = ordersForPrint || []
                    const printSalesOrders = activeTab === 'sales' ? orders as SalesOrder[] : []
                    const printPurchaseOrders = activeTab === 'purchase' ? orders as PurchaseOrder[] : []
                    const metrics = {
                        totalOrders: orders.length,
                        totalValue: orders.reduce((s, o) => s + o.total, 0),
                        paidCount: orders.filter(o => o.isPaid).length,
                        unpaidCount: orders.filter(o => !o.isPaid).length
                    }
                    return generateTemplatePdf({
                        element: (
                            <OrderListPrintTemplate
                                workspaceName={workspaceName}
                                printLang={printLang}
                                salesOrders={printSalesOrders}
                                purchaseOrders={printPurchaseOrders}
                                activeTab={activeTab}
                                iqdPreference={features.iqd_display_preference}
                                metrics={metrics}
                                logoUrl={features.logo_url}
                            />
                        ),
                        format,
                        printLang,
                    })
                }}
                printTemplate={selectedOrderPrintMode === 'productsReport' ? undefined : () => {
                    const printLang = features?.print_lang && features.print_lang !== 'auto' ? features.print_lang : i18n.language
                    const orders = ordersForPrint || []
                    const printSalesOrders = activeTab === 'sales' ? orders as SalesOrder[] : []
                    const printPurchaseOrders = activeTab === 'purchase' ? orders as PurchaseOrder[] : []
                    const metrics = {
                        totalOrders: orders.length,
                        totalValue: orders.reduce((s, o) => s + o.total, 0),
                        paidCount: orders.filter(o => o.isPaid).length,
                        unpaidCount: orders.filter(o => !o.isPaid).length
                    }
                    return (
                        <OrderListPrintTemplate
                            workspaceName={workspaceName}
                            printLang={printLang}
                            salesOrders={printSalesOrders}
                            purchaseOrders={printPurchaseOrders}
                            activeTab={activeTab}
                            iqdPreference={features.iqd_display_preference}
                            metrics={metrics}
                            logoUrl={features.logo_url}
                        />
                    )
                }}
                templatePreview={selectedOrderPrintMode === 'productsReport' ? productsReportPreview : undefined}
                customTemplate={selectedOrderPrintMode === 'productsReport' && productsReportTarget ? {
                    moduleTypeKey: SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY,
                    nativeTemplateKey: productsReportTarget.nativeTemplateKey,
                    templateId: selectedProductsReportTemplate?.id,
                    label: selectedProductsReportTemplate
                        ? getStoredCustomTemplateLabel(selectedProductsReportTemplate)
                        : t('orders.productsReport.title', { defaultValue: 'Sales Orders Products Report' })
                } : undefined}
                initialTemplateLayout={selectedOrderPrintMode === 'productsReport' ? activeProductsReportLayout : undefined}
                generateTemplateLayoutBlob={selectedOrderPrintMode === 'productsReport' ? buildEditableProductsReportPdf : undefined}
                showSaveButton={selectedOrderPrintMode !== 'productsReport'}
                showStandardPdfActions={selectedOrderPrintMode === 'productsReport'}
                allowA4Document={selectedOrderPrintMode === 'productsReport'}
                printSelectionOptions={activeTab === 'sales' ? salesOrderPrintOptions : undefined}
                printSelectionTemplates={activeTab === 'sales' ? productsReportPrintOptions : undefined}
                onPrintSelection={handleOrderPrintSelection}
            />
            {activeTab === 'sales' && !isMobile() && (
                <ModuleWideIntegrityAuditDialog
                    open={moduleWideAuditOpen}
                    onOpenChange={(open) => {
                        setModuleWideAuditOpen(open)
                        if (!open) setOrdersForAudit(null)
                    }}
                    transactions={(ordersForAudit || []).filter((order): order is SalesOrder => 'customerName' in order)}
                    adapter={moduleWideAuditAdapter}
                    transactionLabel={t('orders.tabs.sales')}
                    onOpenTransaction={(transactionId) => {
                        setModuleWideAuditOpen(false)
                        setOrdersForAudit(null)
                        navigate(`/orders/${transactionId}`)
                    }}
                />
            )}
            {activeTab === 'purchase' && !isMobile() && (
                <ModuleWideIntegrityAuditDialog
                    open={moduleWideAuditOpen}
                    onOpenChange={(open) => {
                        setModuleWideAuditOpen(open)
                        if (!open) setOrdersForAudit(null)
                    }}
                    transactions={(ordersForAudit || []).filter((order): order is PurchaseOrder => 'supplierName' in order).filter(isPurchaseOrderIntegrityAuditEligible)}
                    adapter={purchaseModuleWideAuditAdapter}
                    transactionLabel={t('orders.tabs.purchase')}
                    scopeMessageKey="moduleWideIntegrityAudit.purchaseScope"
                    emptyMessageKey="moduleWideIntegrityAudit.purchaseEmpty"
                    onOpenTransaction={(transactionId) => {
                        setModuleWideAuditOpen(false)
                        setOrdersForAudit(null)
                        navigate(`/orders/${transactionId}`)
                    }}
                />
            )}
            <SalesOrderAnalyticsDialog
                open={totalOrdersAnalyticsOpen && activeTab === 'sales' && analyticsPeriods !== null}
                onOpenChange={setTotalOrdersAnalyticsOpen}
                metric="orders"
                periods={analyticsPeriods}
                now={analyticsNow}
                query={ordersPageQuery}
                workspaceCurrency={workspaceCurrency}
                iqdPreference={features.iqd_display_preference}
                convertOrderValue={convertOrderValueForAnalytics}
            />
            <SalesOrderAnalyticsDialog
                open={orderValueAnalyticsOpen && activeTab === 'sales' && analyticsPeriods !== null}
                onOpenChange={setOrderValueAnalyticsOpen}
                metric="value"
                periods={analyticsPeriods}
                now={analyticsNow}
                query={ordersPageQuery}
                workspaceCurrency={workspaceCurrency}
                iqdPreference={features.iqd_display_preference}
                convertOrderValue={convertOrderValueForAnalytics}
            />
        </div>
    )
}

export function Orders() {
    const { user } = useAuth()
    const { hasFeature } = useWorkspace()
    const { permissionKeys } = useWorkspacePermissions()
    const [, navigate] = useLocation()
    const [salesNewMatch] = useRoute('/orders/new/sales')
    const [purchaseNewMatch] = useRoute('/orders/new/purchase')
    const [salesEditMatch, salesEditParams] = useRoute('/orders/edit/sales/:orderId')
    const [purchaseEditMatch, purchaseEditParams] = useRoute('/orders/edit/purchase/:orderId')
    const [salesTabMatch] = useRoute('/orders/sales')
    const [purchaseTabMatch] = useRoute('/orders/purchase')
    const [detailMatch, params] = useRoute('/orders/:orderId')
    const workspaceId = user?.workspaceId
    const salesAgentCommissionsEnabled = hasFeature('sales_agent_commissions')
    const hasSalesAgentCommissionAccess = salesAgentCommissionsEnabled && (
        hasEffectiveSalesAgentCommissionPermission(user?.role, permissionKeys, 'salesAgentCommissions.viewAll')
        || hasEffectiveSalesAgentCommissionPermission(user?.role, permissionKeys, 'salesAgentCommissions.viewOwn')
        || hasEffectiveSalesAgentCommissionPermission(user?.role, permissionKeys, 'salesAgentCommissions.assignOrders')
    )

    if (!workspaceId) {
        return null
    }

    if (salesNewMatch) {
        return (
            <SalesOrderFormPage
                workspaceId={workspaceId}
                onCancel={() => navigate('/orders')}
                onCreated={(orderId) => navigate(`/orders/${orderId}`)}
            />
        )
    }

    if (purchaseNewMatch) {
        return (
            <PurchaseOrderFormPage
                workspaceId={workspaceId}
                onCancel={() => navigate('/orders')}
                onCreated={(orderId) => navigate(`/orders/${orderId}`)}
            />
        )
    }

    if (salesEditMatch && salesEditParams?.orderId) {
        return (
            <SalesOrderFormPage
                workspaceId={workspaceId}
                editingOrderId={salesEditParams.orderId}
                onCancel={() => navigate(`/orders/${salesEditParams.orderId}`)}
                onCreated={(orderId) => navigate(`/orders/${orderId}`)}
            />
        )
    }

    if (purchaseEditMatch && purchaseEditParams?.orderId) {
        return (
            <PurchaseOrderFormPage
                workspaceId={workspaceId}
                editingOrderId={purchaseEditParams.orderId}
                onCancel={() => navigate(`/orders/${purchaseEditParams.orderId}`)}
                onCreated={(orderId) => navigate(`/orders/${orderId}`)}
            />
        )
    }

    if (detailMatch && params?.orderId && params.orderId !== 'sales' && params.orderId !== 'purchase') {
        return <OrderDetailsView workspaceId={workspaceId} orderId={params.orderId} />
    }

    const initialTab: OrderTab = salesTabMatch ? 'sales' : purchaseTabMatch ? 'purchase' : 'sales'
    return (
        <CommissionFeatureBoundary enabled={hasSalesAgentCommissionAccess} workspaceId={workspaceId} includeAssignments={false}>
            <OrdersListView workspaceId={workspaceId} initialTab={initialTab} />
        </CommissionFeatureBoundary>
    )
}
