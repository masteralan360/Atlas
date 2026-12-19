import { StockReservationInfo } from '@/ui/components/inventory/StockReservationInfo'
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, ArrowLeft, BadgeDollarSign, CalendarDays, Check, CreditCard, Link2, NotebookPen, Plus, ShoppingCart, Star, Trash2, Truck, Unlink, Users } from 'lucide-react'

import { useAuth } from '@/auth'
import { useUiAccess } from '@/context/UiAccessContext'
import { isMobile } from '@/lib/platform'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'
import { getPrioritizedPaymentMethod, setPrioritizedPaymentMethod } from '@/lib/prioritizedPaymentMethod'
import { ORDER_FINANCING_PAYMENT_METHODS, STANDARD_PAYMENT_METHODS, getPaymentMethodLabel, type PaymentMethodOption } from '@/lib/paymentMethods'
import { useExchangeRate } from '@/context/ExchangeRateContext'
import { buildOrderExchangeRatesSnapshot, convertCurrencyAmountWithLiveRates, getAppliedCurrencyConversion, getPrimaryExchangeDetails } from '@/lib/orderCurrency'
import { calculateOrderTotalWithAdjustments, normalizeOrderAdjustments, repriceOrderAdjustment } from '@/lib/orderAdjustments'
import {
    cn,
    formatCurrency,
    formatLocalDateTimeValue,
    formatNumericInput,
    generateId,
    parseLocalDateTimeValue,
    sanitizeNumericInput
} from '@/lib/utils'
import { getOrderLineFreeBonusQuantity, getOrderLineInventoryQuantity, hasOrderLineInventoryQuantity } from '@/lib/orderLineItems'
import { ORDER_DECIMAL_STEP, roundOrderValue } from '@/lib/orderPrecision'
import { isService, SERVICES_VIRTUAL_STORAGE_ID } from '@/lib/catalogItem'
import {
    buildSalesOrderLineId,
    clearSalesItemProductForServicesStorage,
    getPersistedSalesOrderItemStorageId,
    getSalesOrderFormItemStorageId
} from '@/lib/salesOrderLineStorage'
import {
    appendSalesOrderLineDraft,
    getSalesOrderLineIdForSave,
    getSalesOrderLineSequence,
    getSalesOrderLinesNewestFirst,
    removeSalesOrderLineDraft,
    shouldInitializeSalesOrderDraft,
    updateSalesOrderLineDraft
} from '@/lib/salesOrderLineDraft'
import {
    createSalesOrder,
    buildAgentCommissionObligations,
    findPartnerProductPriceBookItem,
    getActiveSalesOrderAgentAssignments,
    getPrimaryStorageFromList,
    getStockBatchSalePlansForWorkspace,
    updateSalesOrder,
    recordObligationSettlement,
    useAgents,
    useHybridProductDataConsumer,
    useBusinessPartnerIdentities,
    useInventory,
    useDiscountPriceResolver,
    useProductCommissionCatalogState,
    usePriceBookCatalogState,
    useProducts,
    usePriceBookUomPrices,
    useProductUoms,
    useUnits,
    useSalesOrderAgentAssignments,
    useSalesOrder,
    useStockBatches,
    useStockBatchSourceAvailability,
    useStorages,
    type BusinessPartner,
    type CurrencyCode,
    type Product,
    type InstallmentFrequency,
    type OrderAdjustment,
    type SalesOrder,
    type SalesOrderItem,
    type SalesOrderStatus,
    type UnitRef,
    type PaymentObligation,
    type WorkspacePaymentMethod,
    type StockBatch,
    type StockBatchAllocation,
    SelectedStockBatchInsufficientError,
    SelectedRegularStockInsufficientError
} from '@/local-db'
import { useWorkspace } from '@/workspace/WorkspaceContext'
import { useOrderEditorLiveData } from '@/hooks/useOrderEditorLiveData'
import { isEditableUnpaidReservedSalesOrder, isOrderReadOnly } from '@/lib/orderEditability'
import { resolvePartnerPriceBookUnitPrice } from '@/lib/priceBooks'
import { isBelowMinimumSellingPrice } from '@/lib/minimumSellingPrice'
import { isRemoteOrderSaveConfirmationError, ORDER_SUMMARY_RECOVERY_PERSISTENCE_ERROR, type OrderSaveProgress } from '@/lib/orderSaveProgress'
import { getLocalizedOrderError } from '@/lib/orderErrors'
import { hasEffectiveSalesAgentCommissionPermission, useHideCosts, useSalesOrderHidePermissions, useWorkspacePermissions } from '@/permissions'
import {
    assertValidOrderUnitQuantity,
    buildProductUomOrderOptions,
    getUomDescriptors,
    indexProductUomsByProduct,
    soldQuantityToInventoryQuantity,
    type ProductUomOrderOption
} from '@/lib/productUoms'
import { isOrderUnitConfigurationError } from '@/lib/orderUnitErrors'
import { isPositiveQuantity } from '@/lib/quantity'
import { Input } from '@/ui/components/input'
import {
  Button,
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CurrencySelector,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DateTimePicker,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  useToast,
} from '@/ui/components'
import { PartnerAutocompleteInput } from '@/ui/components/crm/PartnerAutocompleteInput'
import { PartnerBalanceSummary } from '@/ui/components/crm/PartnerBalanceSummary'
import { QuickCustomerButton } from '@/ui/components/crm/QuickCustomerButton'
import { ProductsViewModal, ProductsViewModalTrigger } from '@/ui/components/ProductsViewModal'
import { PaymentMethodSelect } from '@/ui/components/payments/PaymentMethodSelect'
import { PaymentAccountSelector } from '@/ui/components/payments/PaymentAccountSelector'
import { OrderFinancingTermsFields } from './OrderFinancingTermsFields'
import { SettlementDialog } from '@/ui/components/payments/SettlementDialog'
import { ProductAutocompleteInput } from './ProductAutocompleteInput'
import { LoanPartyPickerDialog } from '@/ui/components/loans/LoanPartyPickerDialog'
import { OrderAdjustmentsDialog } from './OrderAdjustmentsDialog'
import { OrderLineItemNoteDialog } from './OrderLineItemNoteDialog'
import { FreeBonusUnitSelect } from './FreeBonusUnitSelect'
import { useUnitRegistry } from '@/ui/components/unitRegistry'
import {
    SalesOrderCommissionAssignmentSection,
    type SalesOrderCommissionAssignmentHandle,
    type SalesOrderCommissionAssignmentSummary
} from '@/ui/components/commissions/SalesOrderCommissionAssignmentSection'
import {
    hasEligibleProductCommission,
    ProductCommissionPreview,
    type ProductCommissionPreviewAgent
} from '@/ui/components/commissions/ProductCommissionPreview'
import { findLinkedProductCommissionAgent } from '@/ui/components/commissions/productCommissionAgent'
import { hasConfiguredSalesOrderCommission } from '@/ui/components/commissions/salesOrderCommissionSummary'
import { useCommissionAgentDirectory } from '@/ui/components/commissions/useCommissionAgentDirectory'
import {
    isSalesAccountSelectionVisible,
    OLD_SALES_AGENT_CONFIGURATION
} from '@/ui/components/commissions/oldSalesAgentConfiguration'
import { OrderEditorLoadingSection, OrderEditorReadOnlyScope } from './OrderEditorLoadingOverlay'
import { ProgressToast } from '@/ui/components/ProgressToast'
import { ToastAction } from '@/ui/components/toast'
import { stockPositionKey, useStockAvailability, useStockDemandGuard } from '@/local-db/stockReservations'
import { StockDemandNotice } from '@/ui/components/inventory/StockReservationInfo'

interface SalesOrderFormPageProps {
    workspaceId: string
    onCancel: () => void
    onCreated?: (orderId: string) => void
    editingOrderId?: string
}
type FormItem = {
    clientId: string
    persistedId?: string
    seq: number
    productId: string
    productSearch: string
    storageId: string
    quantity: string
    unitRef: string
    uomId: string
    unitFactor: string
    baseUnitRef: string
    baseUnitCode: string
    unitNameSnapshot: string
    baseUnitNameSnapshot: string
    freeBonusQuantity: string
    freeBonusUnit: string
    unitPrice: string
    batchId: string
    priceBookId: string
    priceBookItemId: string
    priceSourceCurrency: CurrencyCode | ''
    priceBookCostPrice: string
    priceBookCostCurrency: CurrencyCode | ''
    priceBookMinimumSellingPrice: string
    priceBookMinimumCurrency: CurrencyCode | ''
    note: string
}

function createEmptyItem(storageId = '', seq = 1, clientId = generateId()): FormItem {
    return {
        clientId,
        seq,
        productId: '',
        productSearch: '',
        storageId,
        quantity: '1',
        unitRef: '',
        uomId: '',
        unitFactor: '',
        baseUnitRef: '',
        baseUnitCode: '',
        unitNameSnapshot: '',
        baseUnitNameSnapshot: '',
        freeBonusQuantity: '',
        freeBonusUnit: '',
        unitPrice: '',
        batchId: '',
        priceBookId: '',
        priceBookItemId: '',
        priceSourceCurrency: '',
        priceBookCostPrice: '',
        priceBookCostCurrency: '',
        priceBookMinimumSellingPrice: '',
        priceBookMinimumCurrency: '',
        note: ''
    }
}

function roundFormAmount(value: number) {
    return roundOrderValue(value)
}

const PRODUCT_STOCK_SELECTION = '__product_stock__'

function sortBatchesForSalesOrder(batches: StockBatch[]) {
    return [...batches].sort((left, right) =>
        (left.expiryDate ?? '9999-12-31').localeCompare(right.expiryDate ?? '9999-12-31')
        || (left.manufacturingDate ?? '9999-12-31').localeCompare(right.manufacturingDate ?? '9999-12-31')
        || left.createdAt.localeCompare(right.createdAt)
        || left.batchNumber.localeCompare(right.batchNumber)
    )
}

function getCommonStorageId(items: Array<{ storageId?: string | null }>, fallbackStorageId = '') {
    const storageIds = Array.from(new Set(items.map((item) => item.storageId || fallbackStorageId).filter(Boolean)))
    return storageIds.length === 1 ? storageIds[0] : null
}

type PartnerRequiredSectionProps = {
    locked: boolean
    unlockLabel: string
    onLockedInteraction: () => void
    children: ReactNode
}

function PartnerRequiredSection({ locked, unlockLabel, onLockedInteraction, children }: PartnerRequiredSectionProps) {
    const contentRef = useRef<HTMLDivElement>(null)

    useEffect(() => {
        const content = contentRef.current
        if (!content) return

        if (locked) {
            content.setAttribute('inert', '')
        } else {
            content.removeAttribute('inert')
        }

        return () => content.removeAttribute('inert')
    }, [locked])

    return (
        <div className={cn('relative rounded-2xl', locked && 'cursor-not-allowed')} aria-disabled={locked || undefined}>
            <div ref={contentRef} className={cn(locked && 'select-none opacity-70')}>
                {children}
            </div>
            {locked ? (
                <button
                    type="button"
                    className="absolute inset-0 z-10 flex cursor-pointer items-center justify-center rounded-2xl p-4 text-center outline-none focus-visible:ring-2 focus-visible:ring-destructive focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                    onClick={onLockedInteraction}
                >
                    <span className="inline-flex items-center gap-2 rounded-full border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs font-semibold text-destructive shadow-sm">
                        <Users className="h-3.5 w-3.5" />
                        {unlockLabel}
                    </span>
                </button>
            ) : null}
        </div>
    )
}

export function SalesOrderFormPage({
    workspaceId,
    onCancel,
    onCreated,
    editingOrderId
}: SalesOrderFormPageProps) {
    const { t } = useTranslation()
    const { toast } = useToast()
    const { user } = useAuth()
    const salesOrderHidePermissions = useSalesOrderHidePermissions()
    const hideCosts = useHideCosts()
    const { features, hasCapability, hasFeature, isHybridMode } = useWorkspace()
    const online = useNetworkStatus()
    const productCacheConsumer = useHybridProductDataConsumer(workspaceId, isHybridMode)
    const productCacheWarningShown = useRef(false)
    useEffect(() => {
        if (online || productCacheConsumer.hasOfflineSnapshot !== false) {
            productCacheWarningShown.current = false
            return
        }
        if (productCacheWarningShown.current) return
        productCacheWarningShown.current = true
        toast({
            title: t('products.offlineProductCache.unavailableTitle'),
            description: t('products.offlineProductCache.unavailableDescription'),
            variant: 'destructive'
        })
    }, [online, productCacheConsumer.hasOfflineSnapshot, t, toast])
    const hasRemoteStockAuthority = online && !isLocalWorkspaceMode(workspaceId)
    const { permissionKeys } = useWorkspacePermissions()
    const isSellingPriceReadOnly = user?.role !== 'admin' && permissionKeys.includes('pos.hideModifyPriceButton')
    const { exchangeData, eurRates, tryRates } = useExchangeRate()
    const salesAgentCommissionsEnabled = hasFeature('sales_agent_commissions')
    const agentSalesAccountsEnabled = hasFeature('agent_sales_accounts')
    const showSalesAccountSelection = isSalesAccountSelectionVisible({
        agentSalesAccountsEnabled,
        userRole: user?.role
    })
    const salesOrderPaymentMethods = useMemo<PaymentMethodOption[]>(() => [
        ...STANDARD_PAYMENT_METHODS,
        ...(hasFeature('loans') ? [ORDER_FINANCING_PAYMENT_METHODS[0]] : []),
        ...(hasFeature('installments') ? [ORDER_FINANCING_PAYMENT_METHODS[1]] : [])
    ].filter((method) => salesOrderHidePermissions.allowedPaymentMethods.includes(method)), [
        hasFeature,
        salesOrderHidePermissions.allowedPaymentMethods
    ])

    const products = useProducts(workspaceId)
    const productUoms = useProductUoms(workspaceId)
    const priceBookUomPrices = usePriceBookUomPrices(workspaceId)
    const customUnits = useUnits(workspaceId)
    const unitDescriptors = useMemo(() => getUomDescriptors(customUnits), [customUnits])
    const productUnitContexts = useMemo(
        () => indexProductUomsByProduct(productUoms),
        [productUoms]
    )
    const inventory = useInventory(workspaceId)
    const resolveDiscountForPrice = useDiscountPriceResolver(workspaceId, { inventoryRows: inventory })
    const stockBatches = useStockBatches(workspaceId)
    const storages = useStorages(workspaceId)
    const { options: unitOptions } = useUnitRegistry(workspaceId)
    const customerPartners = useBusinessPartnerIdentities(workspaceId, { roles: ['customer'] })
    const agentPartners = useBusinessPartnerIdentities(workspaceId, { roles: ['agent'], includeAgentRoles: true })
    const agents = useAgents(workspaceId)
    const salesOrderAgentAssignments = useSalesOrderAgentAssignments(workspaceId)
    const productCommissionCatalog = useProductCommissionCatalogState(
        salesAgentCommissionsEnabled ? workspaceId : undefined,
        salesAgentCommissionsEnabled
    )
    const productCommissionRules = productCommissionCatalog.rules
    const productCommissionRuleAgents = productCommissionCatalog.recipients
    const commissionAgentDirectory = useCommissionAgentDirectory(salesAgentCommissionsEnabled ? workspaceId : undefined)
    const editingOrder = useSalesOrder(editingOrderId)
    const commissionMode = editingOrder?.commissionMode ?? features.sales_agent_commission_mode
    const isTrackedCommission = commissionMode === 'tracked'
    const canAssignSalesAgents = OLD_SALES_AGENT_CONFIGURATION.showSalesAgentBeneficiaries
        && salesAgentCommissionsEnabled
        && hasEffectiveSalesAgentCommissionPermission(user?.role, permissionKeys, 'salesAgentCommissions.assignOrders')
    const canPaySalesAgentCommissions = salesAgentCommissionsEnabled
        && !isTrackedCommission
        && hasEffectiveSalesAgentCommissionPermission(user?.role, permissionKeys, 'salesAgentCommissions.pay')
    const defaultStorageId = getPrimaryStorageFromList(storages)?.id || ''
    const storageOptionsForModal = useMemo(() => {
        if (!hasFeature('services')) return storages
        return [
            ...storages,
            {
                id: SERVICES_VIRTUAL_STORAGE_ID,
                workspaceId,
                name: t('services.title', { defaultValue: 'Services' }),
                isSystem: false,
                isProtected: true,
                isPrimary: false,
                isMarketplace: false,
                createdAt: '',
                updatedAt: '',
                syncStatus: 'synced' as const,
                lastSyncedAt: null,
                version: 1,
                isDeleted: false
            }
        ]
    }, [hasFeature, storages, t, workspaceId])
    const priceBooksEnabled = hasCapability('priceBooks')
    const {
        priceBooks,
        priceBookItems,
        isReady: isPriceBookCatalogReady,
        error: priceBookCatalogError,
        retry: retryPriceBookCatalog
    } = usePriceBookCatalogState(priceBooksEnabled ? workspaceId : undefined, { enabled: priceBooksEnabled })
    const orderEditorLiveData = useOrderEditorLiveData({
        workspaceId,
        editingOrderId,
        kind: 'sales',
        priceBooksEnabled,
        salesAgentCommissionsEnabled,
        agentSalesAccountsEnabled,
        priceBookCatalog: {
            isReady: isPriceBookCatalogReady,
            error: priceBookCatalogError,
            retry: retryPriceBookCatalog
        },
        productCommissionCatalog
    })
    const isOrderEditorBlocked = Boolean(editingOrderId)
        && (orderEditorLiveData.isLoading || Boolean(orderEditorLiveData.error))
    const isPendingUnpaidOrderEdit = isEditableUnpaidReservedSalesOrder(editingOrder)
    const isFinancedPendingUnpaidOrderEdit = isPendingUnpaidOrderEdit
        && (editingOrder?.paymentMethod === 'loan' || editingOrder?.paymentMethod === 'installments')
    const isExistingOrderReadOnly = isOrderReadOnly(editingOrder?.status) && !isPendingUnpaidOrderEdit
    const readOnlyOrderStatusLabel = editingOrder && isExistingOrderReadOnly
        ? t(`orders.status.${editingOrder.status}`, { defaultValue: editingOrder.status })
        : ''
    const customerInformationLoad = orderEditorLiveData.getSectionState([
        'order', 'businessPartners', 'agents', 'priceBooks'
    ])
    const lineItemsLoad = orderEditorLiveData.getSectionState([
        'order', 'products', 'storages', 'units', 'inventory', 'stockBatches', 'discounts', 'priceBooks'
    ])
    const commissionLoad = orderEditorLiveData.getSectionState([
        'order', 'businessPartners', 'agents', 'salesOrderAgentAssignments',
        'agentCommissionMemberships', 'agentCommissionPlans', 'productCommissionCatalog'
    ])
    const orderDataLoad = orderEditorLiveData.getSectionState(['order'])
    const { isAccessKeyHeld } = useUiAccess()
    const formOpenedAtRef = useRef(new Date().toISOString())
    const commissionAssignmentRef = useRef<SalesOrderCommissionAssignmentHandle>(null)
    const finalizedOrderIdRef = useRef<string | null>(null)
    const [commissionAssignmentSummaries, setCommissionAssignmentSummaries] = useState<SalesOrderCommissionAssignmentSummary[]>([])
    const [paidCommissionOnSave, setPaidCommissionOnSave] = useState(false)
    const [commissionPaymentAccountId, setCommissionPaymentAccountId] = useState<string | null>(null)
    const [commissionPaymentAccountNameSnapshot, setCommissionPaymentAccountNameSnapshot] = useState<string | null>(null)
    const [commissionSettlementQueue, setCommissionSettlementQueue] = useState<PaymentObligation[]>([])
    const [savedOrderAwaitingCommissionSettlement, setSavedOrderAwaitingCommissionSettlement] = useState<string | null>(null)
    const [isSubmittingCommissionSettlement, setIsSubmittingCommissionSettlement] = useState(false)
    const [isOrderCreationPickerOpen, setIsOrderCreationPickerOpen] = useState(false)
    const canEditOrderCreation = user?.role === 'admin' && (isAccessKeyHeld || isOrderCreationPickerOpen)
    const [prioritizedMethod, setPrioritizedMethod] = useState<string | null>(getPrioritizedPaymentMethod)

    const [isSaving, setIsSaving] = useState(false)
    const progressToastRef = useRef<ReturnType<typeof toast> | null>(null)
    const saveOperationRef = useRef<{
        orderId: string
        initialPaymentTransactionId: string
        financingOperationId: string
    } | null>(null)
    const dismissSaveProgressToast = useCallback(() => {
        if (progressToastRef.current) {
            progressToastRef.current.dismiss()
            progressToastRef.current = null
        }
    }, [])
    const beginSaveProgressToast = useCallback(() => {
        dismissSaveProgressToast()
        progressToastRef.current = toast({
            title: t('orders.form.saveProgressTitle'),
            description: <ProgressToast fraction={0} stageKey="orders.form.saveProgressPreparing" />,
            duration: 600000,
            placement: 'floating'
        })
    }, [dismissSaveProgressToast, t, toast])
    const updateSaveProgressToast = useCallback((progress: OrderSaveProgress) => {
        const progressToast = progressToastRef.current
        if (!progressToast) return
        progressToast.update({
            id: progressToast.id,
            description: <ProgressToast fraction={progress.fraction} stageKey={progress.stageKey} />
        })
    }, [])
    useEffect(() => () => dismissSaveProgressToast(), [dismissSaveProgressToast])
    const [isLossWarningOpen, setIsLossWarningOpen] = useState(false)
    const [productsViewItemId, setProductsViewItemId] = useState<string | null>(null)
    const [customerId, setCustomerId] = useState(editingOrder?.businessPartnerId || editingOrder?.customerId || '')
    const [customerSearch, setCustomerSearch] = useState(editingOrder?.customerName || '')
    const [selectedCustomerSnapshot, setSelectedCustomerSnapshot] = useState<BusinessPartner | null>(null)
    const [salesAccountAgentId, setSalesAccountAgentId] = useState(editingOrder?.salesAccountAgentId || '')
    const [isCustomerPickerOpen, setIsCustomerPickerOpen] = useState(false)
    const [sourceStorageId, setSourceStorageId] = useState(editingOrder?.sourceStorageId || defaultStorageId)
    const [currency, setCurrency] = useState<CurrencyCode>(editingOrder?.currency || features.default_currency)
    const [orderAdjustments, setOrderAdjustments] = useState<OrderAdjustment[]>(() =>
        normalizeOrderAdjustments(editingOrder?.orderAdjustments, editingOrder?.currency || features.default_currency)
    )
    const [isOrderAdjustmentsOpen, setIsOrderAdjustmentsOpen] = useState(false)
    const [shippingAddress, setShippingAddress] = useState(editingOrder?.shippingAddress || '')
    const [expectedDeliveryDate, setExpectedDeliveryDate] = useState(editingOrder?.expectedDeliveryDate ? formatLocalDateTimeValue(editingOrder.expectedDeliveryDate) : '')
    const [orderCreationDate, setOrderCreationDate] = useState(editingOrder?.createdAt || formOpenedAtRef.current)
    const [discount, setDiscount] = useState(editingOrder?.discount ? String(editingOrder.discount) : '')
    const [tax, setTax] = useState(editingOrder?.tax ? String(editingOrder.tax) : '')
    const [notes, setNotes] = useState(editingOrder?.notes || '')
    const [isPaid, setIsPaid] = useState(editingOrder?.isPaid || false)
    const [paymentMethod, setPaymentMethod] = useState<string>(editingOrder?.paymentMethod || prioritizedMethod || 'cash')
    const [installmentCount, setInstallmentCount] = useState(String(editingOrder?.installmentCount || 3))
    const [installmentFrequency, setInstallmentFrequency] = useState<InstallmentFrequency>(editingOrder?.installmentFrequency || 'monthly')
    const [firstDueDate, setFirstDueDate] = useState(editingOrder?.firstDueDate?.slice(0, 10) || '')
    const [initialPaymentAmount, setInitialPaymentAmount] = useState(
        editingOrder?.initialPaymentAmount ? String(editingOrder.initialPaymentAmount) : ''
    )
    const [initialPaymentAccountId, setInitialPaymentAccountId] = useState<string | null>(editingOrder?.initialPaymentAccountId ?? null)
    const [initialPaymentAccountNameSnapshot, setInitialPaymentAccountNameSnapshot] = useState<string | null>(editingOrder?.initialPaymentAccountNameSnapshot ?? null)
    const changeOrderCurrency = useCallback((nextCurrency: CurrencyCode) => {
        const adjustmentRates = buildOrderExchangeRatesSnapshot({ exchangeData, eurRates, tryRates })
        const repricedAdjustments = orderAdjustments.map((adjustment) =>
            repriceOrderAdjustment(adjustment, nextCurrency, adjustmentRates)
        )
        if (repricedAdjustments.some((adjustment) => !adjustment)) {
            toast({
                title: t('common.error', { defaultValue: 'Error' }),
                description: t('orders.adjustments.exchangeRateUnavailable', { defaultValue: 'Exchange rate unavailable for the selected currency.' }),
                variant: 'destructive'
            })
            return
        }
        setCurrency(nextCurrency)
        setOrderAdjustments(repricedAdjustments as OrderAdjustment[])
    }, [eurRates, exchangeData, orderAdjustments, t, toast, tryRates])
    const mapExistingOrderItems = useCallback((order: SalesOrder): FormItem[] => order.items.map((item, index) => {
        const product = products.find((candidate) => candidate.id === item.productId)
        return {
            clientId: `persisted:${item.id}`,
            persistedId: item.id,
            seq: getSalesOrderLineSequence(item.id, index + 1),
            productId: item.productId,
            productSearch: product?.name || '',
            storageId: getSalesOrderFormItemStorageId(
                product,
                item.storageId,
                order.sourceStorageId || defaultStorageId
            ),
            quantity: String(item.quantity),
            unitRef: item.unitRef || '',
            uomId: item.uomId || '',
            unitFactor: item.unitFactor == null ? '' : String(item.unitFactor),
            baseUnitRef: item.baseUnitRef || '',
            baseUnitCode: item.baseUnitCode || item.unit || product?.unit || '',
            unitNameSnapshot: item.unitNameSnapshot || item.unit || product?.unit || '',
            baseUnitNameSnapshot: item.baseUnitNameSnapshot || item.baseUnitCode || item.unit || product?.unit || '',
            freeBonusQuantity: String(getOrderLineFreeBonusQuantity(item)),
            freeBonusUnit: item.freeBonusUnit || '',
            unitPrice: String(item.convertedUnitPrice),
            batchId: item.batchAllocations?.[0]?.batchId || '',
            priceBookId: item.priceBookId || '',
            priceBookItemId: item.priceBookItemId || '',
            priceSourceCurrency: item.priceBookId && item.priceBookItemId ? item.originalCurrency : '',
            priceBookCostPrice: item.priceBookId && item.priceBookItemId
                ? String(item.uomCostPrice ?? item.costPrice)
                : '',
            priceBookCostCurrency: item.priceBookId && item.priceBookItemId ? item.originalCurrency : '',
            priceBookMinimumSellingPrice: item.priceBookId && item.priceBookItemId && item.minimumSellingPriceSnapshot != null
                ? String(item.minimumSellingPriceSnapshot)
                : '',
            priceBookMinimumCurrency: item.priceBookId && item.priceBookItemId ? product?.currency ?? '' : '',
            note: item.note || ''
        }
    }), [defaultStorageId, products])
    const [items, setItems] = useState<FormItem[]>(() => {
        if (editingOrder) return mapExistingOrderItems(editingOrder)
        return [createEmptyItem(defaultStorageId)]
    })
    const stockSourcePositions = useMemo(() => [...new Map(items
        .filter((item) => item.productId && item.storageId
            && !isService(products.find((product) => product.id === item.productId)))
        .map((item) => {
            const position = { productId: item.productId, storageId: item.storageId }
            return [`${position.productId}:${position.storageId}`, position] as const
        })).values()], [items, products])
    const stockSourceAvailability = useStockBatchSourceAvailability(workspaceId, stockSourcePositions, editingOrderId)
    const stockSourceAvailabilityByPosition = useMemo(() => new Map(
        (stockSourceAvailability.data ?? []).map((row) => [`${row.productId}:${row.storageId}`, row] as const)
    ), [stockSourceAvailability.data])
    const warehouseAvailability = useStockAvailability(
        workspaceId,
        stockSourcePositions,
        editingOrderId,
        { requireAuthoritative: hasRemoteStockAuthority }
    )
    const availableByPosition = useMemo(() => new Map(
        (warehouseAvailability.data ?? []).map((row) => [stockPositionKey(row), row.available] as const)
    ), [warehouseAvailability.data])
    const displayedItems = useMemo(() => getSalesOrderLinesNewestFirst(items), [items])
    const requiresApprovalRequest = user?.role === 'staff' && permissionKeys.includes('orders.requireSalesOrderRequest')
    const canUseFreeBonus = hasCapability('orderFreeBonus')
    const [highlightedStorageItemId, setHighlightedStorageItemId] = useState<string | null>(null)
    const [highlightedNewItemId, setHighlightedNewItemId] = useState<string | null>(null)
    const [isCustomerInformationHighlighted, setIsCustomerInformationHighlighted] = useState(false)
    const customerInformationRef = useRef<HTMLDivElement>(null)
    const customerHighlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

    useEffect(() => {
        if (highlightedNewItemId == null) return
        const timeout = setTimeout(() => setHighlightedNewItemId(null), 1600)
        return () => clearTimeout(timeout)
    }, [highlightedNewItemId])

    useEffect(() => {
        if (isTrackedCommission) {
            setPaidCommissionOnSave(false)
            setCommissionPaymentAccountId(null)
            setCommissionPaymentAccountNameSnapshot(null)
        }
    }, [isTrackedCommission])

    useEffect(() => () => {
        if (customerHighlightTimeoutRef.current) clearTimeout(customerHighlightTimeoutRef.current)
    }, [])
    const initializedOrderIdRef = useRef<string | null>(null)
    useEffect(() => {
        if (!editingOrder || editingOrder.id !== editingOrderId) return
        if (!shouldInitializeSalesOrderDraft(initializedOrderIdRef.current, editingOrder.id)) return
        initializedOrderIdRef.current = editingOrder.id
        setCustomerId(editingOrder.businessPartnerId || editingOrder.customerId)
        setCustomerSearch(editingOrder.customerName)
        setSalesAccountAgentId(editingOrder.salesAccountAgentId || '')
        setSourceStorageId(editingOrder.sourceStorageId || defaultStorageId)
        setCurrency(editingOrder.currency)
        setOrderAdjustments(normalizeOrderAdjustments(editingOrder.orderAdjustments, editingOrder.currency))
        setShippingAddress(editingOrder.shippingAddress || '')
        setExpectedDeliveryDate(editingOrder.expectedDeliveryDate ? formatLocalDateTimeValue(editingOrder.expectedDeliveryDate) : '')
        setOrderCreationDate(editingOrder.createdAt || formOpenedAtRef.current)
        setDiscount(editingOrder.discount ? String(editingOrder.discount) : '')
        setTax(editingOrder.tax ? String(editingOrder.tax) : '')
        setNotes(editingOrder.notes || '')
        setIsPaid(editingOrder.isPaid)
        setPaidCommissionOnSave(false)
        setPaymentMethod(editingOrder.paymentMethod || 'cash')
        setInstallmentCount(String(editingOrder.installmentCount || 3))
        setInstallmentFrequency(editingOrder.installmentFrequency || 'monthly')
        setFirstDueDate(editingOrder.firstDueDate?.slice(0, 10) || '')
        setInitialPaymentAmount(editingOrder.initialPaymentAmount ? String(editingOrder.initialPaymentAmount) : '')
        setInitialPaymentAccountId(editingOrder.initialPaymentAccountId ?? null)
        setInitialPaymentAccountNameSnapshot(editingOrder.initialPaymentAccountNameSnapshot ?? null)
        setItems(mapExistingOrderItems(editingOrder))
    }, [defaultStorageId, editingOrder, editingOrderId, mapExistingOrderItems])

    useEffect(() => {
        if (salesOrderHidePermissions.isLoading || editingOrderId) return
        if (!salesOrderHidePermissions.isPaymentMethodAllowed(paymentMethod)) {
            setPaymentMethod(salesOrderPaymentMethods[0] ?? '')
        }
    }, [
        editingOrderId,
        paymentMethod,
        salesOrderHidePermissions,
        salesOrderHidePermissions.isLoading,
        salesOrderHidePermissions.isPaymentMethodAllowed,
        salesOrderPaymentMethods
    ])

    useEffect(() => {
        if (!editingOrder || !products.length) return
        setItems((current) => {
            let changed = false
            const next = current.map((item) => {
                if (item.productId) {
                    const product = products.find((p) => p.id === item.productId)
                    if (product && (!item.productSearch || !item.unitRef)) {
                        const options = buildProductUomOrderOptions(
                            product,
                            productUnitContexts.get(product.id) ?? [],
                            unitDescriptors
                        )
                        const legacyUnit = options.find((option) => option.isBase) ?? options[0]
                        if (!legacyUnit) return item
                        changed = true
                        return {
                            ...item,
                            productSearch: item.productSearch || product.name,
                            ...(!item.unitRef ? {
                                unitRef: legacyUnit.unitRef,
                                uomId: '',
                                unitFactor: '1',
                                baseUnitRef: legacyUnit.baseUnitRef,
                                baseUnitCode: legacyUnit.baseUnitCode,
                                unitNameSnapshot: item.unitNameSnapshot || legacyUnit.unitCode,
                                baseUnitNameSnapshot: item.baseUnitNameSnapshot || legacyUnit.baseUnitCode
                            } : {})
                        }
                    }
                }
                return item
            })
            return changed ? next : current
        })
    }, [editingOrder, productUnitContexts, products, unitDescriptors])

    const liveRates = useMemo(() => ({ exchangeData, eurRates, tryRates }), [exchangeData, eurRates, tryRates])
    const adjustmentExchangeRates = useMemo(() => buildOrderExchangeRatesSnapshot(liveRates), [liveRates])

    const availableSalesProductIdsByStorage = useMemo(() => {
        const rows = new Map<string, Set<string>>()
        for (const row of inventory) {
            if (row.quantity <= 0) continue
            const current = rows.get(row.storageId) ?? new Set<string>()
            current.add(row.productId)
            rows.set(row.storageId, current)
        }
        return rows
    }, [inventory])

    const selectedCustomerFromPicker = customerPartners.find((entry) => entry.id === customerId)
        ?? (selectedCustomerSnapshot?.id === customerId ? selectedCustomerSnapshot : undefined)
    const selectedSalesAccount = useMemo(() => {
        const agent = agents.find((candidate) => (
            candidate.id === salesAccountAgentId
            && !candidate.isDeleted
            && candidate.status === 'active'
            && candidate.salesAccountEnabled
        ))
        if (!agent) return null
        const partner = agentPartners.find((candidate) => candidate.id === agent.businessPartnerId)
        return partner ? { agent, partner } : null
    }, [agentPartners, agents, salesAccountAgentId])
    const selectedCustomer = selectedSalesAccount?.partner ?? selectedCustomerFromPicker
    const isCustomerSelectionRequired = !editingOrderId && !selectedCustomer
    const activeCommissionAssignments = useMemo(
        () => editingOrderId
            ? getActiveSalesOrderAgentAssignments(salesOrderAgentAssignments, editingOrderId)
            : [],
        [editingOrderId, salesOrderAgentAssignments]
    )
    const creatorCommissionAgent = useMemo(() => {
        const creatorUserId = editingOrder?.createdBy ?? user?.id
        return findLinkedProductCommissionAgent(agents, creatorUserId)
    }, [agents, editingOrder?.createdBy, user?.id])
    const productCommissionAgentIds = useMemo(() => {
        const agentIds = new Set(activeCommissionAssignments.map((assignment) => assignment.agentId))
        if (selectedSalesAccount) agentIds.add(selectedSalesAccount.agent.id)
        if (creatorCommissionAgent) agentIds.add(creatorCommissionAgent.id)
        for (const summary of commissionAssignmentSummaries) agentIds.add(summary.agentId)
        return [...agentIds]
    }, [activeCommissionAssignments, commissionAssignmentSummaries, creatorCommissionAgent, selectedSalesAccount])
    const productCommissionPreviewAgents = useMemo<ProductCommissionPreviewAgent[]>(() => {
        const agentNameById = new Map(commissionAssignmentSummaries.map((summary) => [summary.agentId, summary.agentName]))
        const partnerById = new Map(agentPartners.map((partner) => [partner.id, partner]))
        for (const agent of agents) {
            const name = partnerById.get(agent.businessPartnerId)?.partnerName
            if (name && !agentNameById.has(agent.id)) agentNameById.set(agent.id, name)
        }
        return productCommissionAgentIds.map((id) => ({
            id,
            name: agentNameById.get(id) || t('salesAgentCommissions.salesAgent')
        }))
    }, [agentPartners, agents, commissionAssignmentSummaries, productCommissionAgentIds, t])
    const productCommissionPreviewItems = useMemo(() => items.map((item) => ({
        id: String(item.seq),
        productId: item.productId,
        productName: item.productSearch,
        quantity: soldQuantityToInventoryQuantity(Number(item.quantity) || 0, Number(item.unitFactor) || 1),
        convertedUnitPrice: Number(item.unitPrice) || 0,
        priceBookId: item.priceBookId || null
    })), [items])
    const inventoryByStorageProduct = useMemo(() => new Map(
        inventory.map((row) => [`${row.storageId}:${row.productId}`, row.quantity])
    ), [inventory])
    const stockBatchesById = useMemo(
        () => new Map(stockBatches.map((batch) => [batch.id, batch])),
        [stockBatches]
    )
    const stockBatchesByPosition = useMemo(() => {
        const rows = new Map<string, StockBatch[]>()
        for (const batch of stockBatches) {
            if (batch.quantity <= 0) continue
            const key = `${batch.storageId}:${batch.productId}`
            const current = rows.get(key) ?? []
            current.push(batch)
            rows.set(key, current)
        }
        for (const [key, batches] of rows) {
            rows.set(key, sortBatchesForSalesOrder(batches))
        }
        return rows
    }, [stockBatches])

    const getAvailableQuantity = useCallback((productId: string, storageId: string) => {
        if (!productId || !storageId) return 0
        return inventoryByStorageProduct.get(`${storageId}:${productId}`) ?? 0
    }, [inventoryByStorageProduct])

    const getBatchesForPosition = useCallback((productId: string, storageId: string) =>
        stockBatchesByPosition.get(`${storageId}:${productId}`) ?? [],
        [stockBatchesByPosition])

    const getRegularStockQuantity = useCallback((productId: string, storageId: string) =>
        stockSourceAvailabilityByPosition.get(`${productId}:${storageId}`)?.regularAvailableQuantity
            ?? Math.max(
                getAvailableQuantity(productId, storageId)
                - getBatchesForPosition(productId, storageId).reduce((sum, batch) => sum + batch.quantity, 0),
                0
            ),
        [getAvailableQuantity, getBatchesForPosition, stockSourceAvailabilityByPosition])

    const getBatchAvailableQuantity = useCallback((batch: StockBatch) =>
        stockSourceAvailabilityByPosition.get(`${batch.productId}:${batch.storageId}`)?.batches
            .find((source) => source.id === batch.id)?.availableQuantity ?? batch.quantity,
        [stockSourceAvailabilityByPosition])

    const getBatchReservedQuantity = useCallback((batch: StockBatch) =>
        stockSourceAvailabilityByPosition.get(`${batch.productId}:${batch.storageId}`)?.batches
            .find((source) => source.id === batch.id)?.reservedQuantity ?? 0,
        [stockSourceAvailabilityByPosition])

    const getPriceBookItemForPartner = useCallback((partner: Pick<BusinessPartner, 'priceBookId'> | null | undefined, productId: string) =>
        findPartnerProductPriceBookItem(
            priceBooksEnabled,
            partner,
            productId,
            priceBooks,
            priceBookItems
        ),
        [priceBookItems, priceBooks, priceBooksEnabled])

    const getSalesProductOptions = (storageId: string, selectedProductId: string) => {
        const availableIds = availableSalesProductIdsByStorage.get(storageId) ?? new Set<string>()
        const isServicesSource = storageId === SERVICES_VIRTUAL_STORAGE_ID
        if (hasRemoteStockAuthority && !isServicesSource) return products
        return products.filter((product) => {
            const serviceInServicesSource = isServicesSource && hasFeature('services') && isService(product)
            return (product.id === selectedProductId
                || availableIds.has(product.id)
                || serviceInServicesSource)
        })
    }

    const getProductUnitOptions = useCallback((productId: string) => {
        const product = products.find((entry) => entry.id === productId)
        if (!product) return []
        return buildProductUomOrderOptions(product, productUnitContexts.get(productId) ?? [], unitDescriptors)
    }, [productUnitContexts, products, unitDescriptors])

    const getFormUnitOption = useCallback((item: FormItem, product: typeof products[number] | undefined): ProductUomOrderOption | null => {
        if (!product || !item.unitRef) return null
        const current = getProductUnitOptions(product.id).find((option) => option.unitRef === item.unitRef)
        if (!current) {
            const factor = Number(item.unitFactor)
            if (!Number.isFinite(factor) || factor <= 0 || !item.unitNameSnapshot) return null
            const baseUnit = productUnitContexts.get(product.id)?.find((row) => row.isBase)
            return {
                kind: item.unitRef === baseUnit?.unitRef ? 'base' : 'converted',
                uomId: item.uomId || '',
                unitRef: item.unitRef as UnitRef,
                unitCode: item.unitNameSnapshot,
                baseUnitRef: (item.baseUnitRef || baseUnit?.unitRef || item.unitRef) as UnitRef,
                baseUnitCode: item.baseUnitCode || baseUnit?.unitCode || product.unit,
                factor,
                isDynamic: false,
                isBase: item.unitRef === baseUnit?.unitRef,
                isDefaultSelling: false,
                sellingPrice: 0,
                costPrice: null,
                minimumSellingPrice: null,
            }
        }
        const snapshotFactor = Number(item.unitFactor)
        if (!Number.isFinite(snapshotFactor) || snapshotFactor <= 0) return current
        return {
            ...current,
            factor: snapshotFactor,
            uomId: item.uomId || current.uomId,
            baseUnitRef: (item.baseUnitRef || current.baseUnitRef) as UnitRef,
            baseUnitCode: item.baseUnitCode || current.baseUnitCode
        }
    }, [getProductUnitOptions])

    const reservationValidationDemands = useMemo(() => {
        if (!isPendingUnpaidOrderEdit || !editingOrder) return []

        const previousByPosition = new Map<string, number>()
        for (const item of editingOrder.items) {
            const product = products.find((entry) => entry.id === item.productId)
            if (product && isService(product)) continue
            const storageId = item.storageId || editingOrder.sourceStorageId
            if (!storageId) continue
            const key = `${item.productId}:${storageId}`
            previousByPosition.set(key, (previousByPosition.get(key) || 0) + getOrderLineInventoryQuantity(item))
        }

        const currentByPosition = new Map<string, { productId: string; storageId: string; quantity: number }>()
        for (const item of items) {
            if (!item.productId) continue
            const product = products.find((entry) => entry.id === item.productId)
            if (product && isService(product)) continue
            const storageId = item.storageId || sourceStorageId
            if (!storageId) continue
            const unitOption = getFormUnitOption(item, product)
            const factor = unitOption?.factor ?? Math.max(Number(item.unitFactor) || 1, 0)
            const quantity = soldQuantityToInventoryQuantity(Number(item.quantity) || 0, factor)
                + soldQuantityToInventoryQuantity(Number(item.freeBonusQuantity) || 0, factor)
            const key = `${item.productId}:${storageId}`
            const current = currentByPosition.get(key)
            currentByPosition.set(key, {
                productId: item.productId,
                storageId,
                quantity: (current?.quantity || 0) + quantity
            })
        }

        return [...currentByPosition.entries()]
            .filter(([key, demand]) => demand.quantity > (previousByPosition.get(key) || 0) + 0.0000005)
            .map(([, demand]) => demand)
    }, [editingOrder, getFormUnitOption, isPendingUnpaidOrderEdit, items, products, sourceStorageId])
    const reservationGuard = useStockDemandGuard(
        workspaceId,
        reservationValidationDemands,
        isPendingUnpaidOrderEdit ? editingOrderId : undefined
    )

    const getUnitLabel = useCallback((unitCode: string) =>
        t(`products.units.${unitCode}`, { defaultValue: unitCode }), [t])

    const getUnitSnapshotFields = useCallback((option: ProductUomOrderOption): Pick<FormItem,
        'unitRef' | 'uomId' | 'unitFactor' | 'baseUnitRef' | 'baseUnitCode' | 'unitNameSnapshot' | 'baseUnitNameSnapshot'> => ({
        unitRef: option.unitRef,
        uomId: option.uomId,
        unitFactor: String(option.factor),
        baseUnitRef: option.baseUnitRef,
        baseUnitCode: option.baseUnitCode,
        unitNameSnapshot: option.unitCode,
        baseUnitNameSnapshot: option.baseUnitCode
    }), [])

    const formatProductAvailability = useCallback((productId: string, baseQuantity: number) => {
        const base = productUnitContexts.get(productId)?.find((row) => row.isBase)
        const productUnit = products.find((entry) => entry.id === productId)?.unit ?? ''
        return `${new Intl.NumberFormat().format(baseQuantity)} ${getUnitLabel(base?.unitCode ?? productUnit)}`
    }, [getUnitLabel, productUnitContexts, products])

    const resolveItemPricing = useCallback((
        productId: string,
        batchId: string,
        partnerCurrency: CurrencyCode,
        partner: Pick<BusinessPartner, 'priceBookId'> | null | undefined,
        unitRef: string
    ): Pick<FormItem,
        'unitPrice' | 'priceBookId' | 'priceBookItemId' | 'priceSourceCurrency'
        | 'priceBookCostPrice' | 'priceBookCostCurrency'
        | 'priceBookMinimumSellingPrice' | 'priceBookMinimumCurrency'> => {
        const product = products.find((entry) => entry.id === productId)
        if (!product) {
            return {
                unitPrice: '',
                priceBookId: '',
                priceBookItemId: '',
                priceSourceCurrency: '',
                priceBookCostPrice: '',
                priceBookCostCurrency: '',
                priceBookMinimumSellingPrice: '',
                priceBookMinimumCurrency: ''
            }
        }

        const unitOption = getProductUnitOptions(productId).find((option) => option.unitRef === unitRef)
        if (productUnitContexts.has(productId) && !unitOption) {
            return {
                unitPrice: '',
                priceBookId: '',
                priceBookItemId: '',
                priceSourceCurrency: '',
                priceBookCostPrice: '',
                priceBookCostCurrency: '',
                priceBookMinimumSellingPrice: '',
                priceBookMinimumCurrency: ''
            }
        }

        const priceBookItem = getPriceBookItemForPartner(partner, productId)
        if (priceBookItem) {
            const selectedUnitPrice = unitOption && partner?.priceBookId
                ? priceBookUomPrices.find((entry) => entry.priceBookId === partner.priceBookId
                    && entry.productId === productId
                    && entry.unitRef === unitOption.unitRef
                    && !entry.isDeleted)
                : undefined
            const selectedPricing = resolvePartnerPriceBookUnitPrice(
                priceBookItem,
                product.currency,
                unitOption,
                selectedUnitPrice
            )
            const basePrice = selectedPricing.price
            const sourceCurrency = selectedPricing.currency
            const discount = resolveDiscountForPrice(product, {
                priceBookId: partner?.priceBookId ?? null,
                basePrice,
                currency: sourceCurrency
            })
            return {
                unitPrice: String(convertCurrencyAmountWithLiveRates(
                    discount?.discountPrice ?? basePrice,
                    sourceCurrency,
                    partnerCurrency,
                    liveRates
                )),
                priceBookId: priceBookItem.priceBookId,
                priceBookItemId: priceBookItem.id,
                priceSourceCurrency: sourceCurrency,
                priceBookCostPrice: selectedUnitPrice?.costPrice != null
                    ? String(selectedUnitPrice.costPrice)
                    : unitOption?.isBase && priceBookItem.costPrice != null
                        ? String(priceBookItem.costPrice)
                        : unitOption?.costPrice != null
                            ? String(unitOption.costPrice)
                            : priceBookItem.costPrice == null
                                ? ''
                                : String(priceBookItem.costPrice * (unitOption?.factor ?? 1)),
                priceBookCostCurrency: selectedUnitPrice?.costPrice != null
                    ? selectedUnitPrice.currency
                    : unitOption?.isBase && priceBookItem.costPrice != null
                        ? priceBookItem.currency
                        : unitOption?.costPrice != null
                            ? product.currency
                            : priceBookItem.currency,
                priceBookMinimumSellingPrice: selectedUnitPrice?.minimumSellingPrice != null
                    ? String(selectedUnitPrice.minimumSellingPrice)
                    : unitOption?.isBase && priceBookItem.minimumSellingPrice != null
                        ? String(priceBookItem.minimumSellingPrice)
                        : '',
                priceBookMinimumCurrency: selectedUnitPrice?.minimumSellingPrice != null
                    ? selectedUnitPrice.currency
                    : unitOption?.isBase && priceBookItem.minimumSellingPrice != null
                        ? priceBookItem.currency
                        : ''
            }
        }

        const batch = batchId && batchId !== PRODUCT_STOCK_SELECTION
            ? stockBatchesById.get(batchId)
            : undefined
        const sourcePrice = unitOption
            ? unitOption.sellingPrice
            : batch && batch.productId === productId ? batch.price : product.price
        const sourceCurrency = unitOption
            ? product.currency
            : batch && batch.productId === productId ? batch.currency : product.currency
        const discount = resolveDiscountForPrice(product, {
            priceBookId: partner?.priceBookId ?? null,
            basePrice: sourcePrice,
            currency: sourceCurrency
        })
        return {
            unitPrice: String(convertCurrencyAmountWithLiveRates(discount?.discountPrice ?? sourcePrice, sourceCurrency, partnerCurrency, liveRates)),
            priceBookId: '',
            priceBookItemId: '',
            priceSourceCurrency: '',
            priceBookCostPrice: unitOption?.costPrice == null ? '' : String(unitOption.costPrice),
            priceBookCostCurrency: unitOption?.costPrice == null ? '' : product.currency,
            priceBookMinimumSellingPrice: '',
            priceBookMinimumCurrency: ''
        }
    }, [getPriceBookItemForPartner, getProductUnitOptions, liveRates, priceBookUomPrices, productUnitContexts, products, resolveDiscountForPrice, stockBatchesById])

    const getItemCostDetails = useCallback((item: FormItem, product: typeof products[number]) => {
        const hasPriceBookProvenance = Boolean(item.priceBookId && item.priceBookItemId)
        const priceBookItem = hasPriceBookProvenance
            ? priceBookItems.find((entry) => entry.id === item.priceBookItemId)
            : undefined
        const unitOption = getFormUnitOption(item, product)
        const baseUnitOption = getProductUnitOptions(product.id).find((option) => option.isBase)
        const unitFactor = unitOption?.factor ?? 1
        const hasPriceBookUnitCost = hasPriceBookProvenance
            && item.priceBookCostPrice.trim() !== ''
            && Number.isFinite(Number(item.priceBookCostPrice))
        const priceBookUnitCost = hasPriceBookUnitCost ? Number(item.priceBookCostPrice) : null
        const hasPriceBookBaseUnitCost = hasPriceBookProvenance
            && unitOption?.isBase === true
            && priceBookItem?.costPrice != null
        const hasScaledPriceBookBaseCost = hasPriceBookProvenance
            && !hasPriceBookBaseUnitCost
            && priceBookItem?.costPrice != null
            && unitOption?.costPrice == null
        const selectedUnitCostPrice = hasPriceBookUnitCost
            ? priceBookUnitCost!
            : hasPriceBookBaseUnitCost
                ? priceBookItem!.costPrice!
                : unitOption?.costPrice != null
                    ? unitOption.costPrice
                    : hasScaledPriceBookBaseCost
                        ? priceBookItem!.costPrice! * unitFactor
                        : (baseUnitOption?.costPrice ?? product.costPrice ?? 0) * unitFactor
        const selectedUnitCostCurrency = hasPriceBookUnitCost
            ? item.priceBookCostCurrency || item.priceSourceCurrency || priceBookItem?.currency || product.currency
            : hasPriceBookBaseUnitCost || hasScaledPriceBookBaseCost
                ? priceBookItem?.currency ?? product.currency
                : product.currency
        const sourceCurrency = hasPriceBookProvenance && item.priceSourceCurrency
            ? item.priceSourceCurrency
            : product.currency
        const sourceCostPrice = convertCurrencyAmountWithLiveRates(
            selectedUnitCostPrice / unitFactor,
            selectedUnitCostCurrency,
            sourceCurrency,
            liveRates
        )
        return {
            sourceCostPrice,
            convertedCostPrice: convertCurrencyAmountWithLiveRates(
                sourceCostPrice,
                sourceCurrency,
                currency,
                liveRates
            ),
            selectedConvertedCostPrice: convertCurrencyAmountWithLiveRates(
                selectedUnitCostPrice,
                selectedUnitCostCurrency,
                currency,
                liveRates
            ),
            selectedUnitCostPrice: convertCurrencyAmountWithLiveRates(
                selectedUnitCostPrice,
                selectedUnitCostCurrency,
                sourceCurrency,
                liveRates
            )
        }
    }, [currency, getFormUnitOption, getProductUnitOptions, liveRates, priceBookItems])

    const getItemMinimumPriceDetails = useCallback((item: FormItem, product: typeof products[number]) => {
        const hasPriceBookProvenance = Boolean(item.priceBookId && item.priceBookItemId)
        const unitOption = getFormUnitOption(item, product)
        const priceBookItem = hasPriceBookProvenance
            ? priceBookItems.find((entry) => entry.id === item.priceBookItemId)
            : undefined
        const priceBookMinimum = hasPriceBookProvenance && item.priceBookMinimumSellingPrice.trim() !== ''
            ? Number(item.priceBookMinimumSellingPrice)
            : null
        if (priceBookMinimum != null && Number.isFinite(priceBookMinimum)) {
            return {
                amount: priceBookMinimum,
                currency: item.priceBookMinimumCurrency || item.priceSourceCurrency || product.currency
            }
        }
        if (priceBookItem?.minimumSellingPrice != null) {
            return {
                amount: priceBookItem.minimumSellingPrice * (unitOption?.factor ?? 1),
                currency: priceBookItem.currency
            }
        }
        if (unitOption?.minimumSellingPrice != null) {
            return { amount: unitOption.minimumSellingPrice, currency: product.currency }
        }
        return product.minimumSellingPrice == null
            ? null
            : {
                amount: product.minimumSellingPrice * (unitOption?.factor ?? 1),
                currency: product.currency
            }
    }, [getFormUnitOption, priceBookItems])

    const isItemSellingAtLoss = useCallback((item: FormItem, product: typeof products[number] | undefined) => {
        if (!product || item.unitPrice.trim() === '') return false

        const sellingPrice = Number(item.unitPrice)
        const { selectedConvertedCostPrice } = getItemCostDetails(item, product)
        return Number.isFinite(sellingPrice)
            && selectedConvertedCostPrice > 0
            && sellingPrice < selectedConvertedCostPrice
    }, [getItemCostDetails])

    const selectCustomerPartner = useCallback((
        partner: Pick<BusinessPartner, 'id' | 'partnerName' | 'defaultCurrency' | 'priceBookId'>,
        selectedPartner?: BusinessPartner
    ) => {
        setSalesAccountAgentId('')
        const nextCurrency = partner.defaultCurrency || currency
        setSelectedCustomerSnapshot(selectedPartner ?? null)
        setCustomerSearch(partner.partnerName)
        setCustomerId(partner.id)
        changeOrderCurrency(nextCurrency)
        setItems((current) => current.map((item) => item.productId
            ? { ...item, ...resolveItemPricing(item.productId, item.batchId, nextCurrency, partner, item.unitRef) }
            : item
        ))
    }, [changeOrderCurrency, currency, resolveItemPricing])

    const selectSalesAccountAgent = useCallback((agentId: string) => {
        if (!agentId) {
            setSalesAccountAgentId('')
            setCustomerId('')
            setCustomerSearch('')
            setSelectedCustomerSnapshot(null)
            return
        }
        const agent = agents.find((candidate) => (
            candidate.id === agentId
            && !candidate.isDeleted
            && candidate.status === 'active'
            && candidate.salesAccountEnabled
        ))
        const partner = agent && agentPartners.find((candidate) => candidate.id === agent.businessPartnerId)
        if (!agent || !partner) return

        setSalesAccountAgentId(agent.id)
        setSelectedCustomerSnapshot(null)
        const nextCurrency = partner.defaultCurrency || currency
        setCustomerSearch(partner.partnerName)
        setCustomerId(partner.id)
        changeOrderCurrency(nextCurrency)
        setItems((current) => current.map((item) => item.productId
            ? { ...item, ...resolveItemPricing(item.productId, item.batchId, nextCurrency, partner, item.unitRef) }
            : item
        ))
    }, [agentPartners, agents, changeOrderCurrency, currency, resolveItemPricing])

    const handleStorageMissing = useCallback((clientId: string) => {
        setHighlightedStorageItemId(clientId)
        setTimeout(() => setHighlightedStorageItemId((previous) => previous === clientId ? null : previous), 3000)
        const el = document.getElementById(`sales-storage-${clientId}`)
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, [])

    const highlightCustomerInformation = useCallback(() => {
        if (!isCustomerSelectionRequired) return

        setIsCustomerInformationHighlighted(true)
        if (customerHighlightTimeoutRef.current) clearTimeout(customerHighlightTimeoutRef.current)
        customerHighlightTimeoutRef.current = setTimeout(() => {
            setIsCustomerInformationHighlighted(false)
            customerHighlightTimeoutRef.current = null
        }, 1800)

        const customerInformation = customerInformationRef.current
        customerInformation?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
        setTimeout(() => {
            customerInformation?.querySelector<HTMLElement>('input, button')?.focus({ preventScroll: true })
        }, 250)
    }, [isCustomerSelectionRequired])

    const updateItem = (clientId: string, changes: Partial<FormItem>) => {
        setItems((current) => updateSalesOrderLineDraft(current, clientId, (item) => {
                if (priceBooksEnabled && changes.productId && !selectedCustomer) return item
                const next = { ...item, ...changes }
                if (changes.productId !== undefined) {
                    if (!changes.productId) {
                        next.batchId = ''
                        next.unitRef = ''
                        next.uomId = ''
                        next.unitFactor = ''
                        next.baseUnitRef = ''
                        next.baseUnitCode = ''
                        next.unitNameSnapshot = ''
                        next.baseUnitNameSnapshot = ''
                        next.unitPrice = ''
                        next.freeBonusQuantity = ''
                        next.freeBonusUnit = ''
                        next.priceBookId = ''
                        next.priceBookItemId = ''
                        next.priceSourceCurrency = ''
                        next.priceBookCostPrice = ''
                        next.priceBookCostCurrency = ''
                        next.priceBookMinimumSellingPrice = ''
                        next.priceBookMinimumCurrency = ''
                    } else {
                        const selectedProduct = products.find((product) => product.id === changes.productId)
                        const unitOptions = getProductUnitOptions(changes.productId)
                        const defaultUnit = unitOptions.find((option) => option.isDefaultSelling) ?? unitOptions[0] ?? null
                        Object.assign(next, defaultUnit ? getUnitSnapshotFields(defaultUnit) : {
                            unitRef: '',
                            uomId: '',
                            unitFactor: '',
                            baseUnitRef: '',
                            baseUnitCode: '',
                            unitNameSnapshot: '',
                            baseUnitNameSnapshot: ''
                        })
                        next.unitPrice = ''
                        next.freeBonusQuantity = ''
                        next.freeBonusUnit = ''
                        if (isService(selectedProduct)) {
                            next.storageId = SERVICES_VIRTUAL_STORAGE_ID
                            next.batchId = ''
                            if (defaultUnit) Object.assign(next, resolveItemPricing(changes.productId, '', currency, selectedCustomer, defaultUnit.unitRef))
                            return next
                        }
                        const preferredBatchId = changes.batchId === undefined
                            ? getBatchesForPosition(changes.productId, next.storageId)[0]?.id || ''
                            : changes.batchId
                        next.batchId = preferredBatchId
                        if (defaultUnit) Object.assign(next, resolveItemPricing(changes.productId, next.batchId, currency, selectedCustomer, defaultUnit.unitRef))
                    }
                } else if (changes.unitRef !== undefined && next.productId) {
                    const selectedUnit = getProductUnitOptions(next.productId).find((option) => option.unitRef === changes.unitRef)
                    next.batchId = ''
                    next.freeBonusQuantity = ''
                    next.freeBonusUnit = ''
                    if (selectedUnit) {
                        Object.assign(next, getUnitSnapshotFields(selectedUnit))
                        Object.assign(next, resolveItemPricing(next.productId, '', currency, selectedCustomer, selectedUnit.unitRef))
                    } else {
                        next.unitPrice = ''
                    }
                } else if (
                    changes.storageId === SERVICES_VIRTUAL_STORAGE_ID
                    && (item.productId || item.productSearch)
                ) {
                    // A regular product cannot be sold from the virtual Services
                    // source. Reset the line so the user can deliberately choose
                    // an eligible service and its selling price.
                    Object.assign(next, clearSalesItemProductForServicesStorage(next))
                } else if (changes.storageId !== undefined && next.productId) {
                    const preferredBatch = getBatchesForPosition(next.productId, changes.storageId)[0]
                    next.batchId = preferredBatch?.id || ''
                    next.unitPrice = resolveItemPricing(next.productId, next.batchId, currency, selectedCustomer, next.unitRef).unitPrice
                } else if (changes.batchId !== undefined) {
                    next.unitPrice = resolveItemPricing(next.productId, changes.batchId, currency, selectedCustomer, next.unitRef).unitPrice
                }
                return next
            }))
    }

    const selectProductForItem = (clientId: string, product: Product) => {
        updateItem(clientId, {
            productId: product.id,
            productSearch: product.name,
            ...(isService(product) ? { storageId: SERVICES_VIRTUAL_STORAGE_ID, batchId: '' } : {})
        })
    }

    useEffect(() => {
        if (stockBatches.length === 0) return
        if (priceBooksEnabled && !selectedCustomer) return
        setItems((current) => {
            let changed = false
            const next = current.map((item) => {
                if (!item.productId || !item.storageId || item.batchId || isService(products.find((product) => product.id === item.productId))) return item
                const preferredBatch = getBatchesForPosition(item.productId, item.storageId)[0]
                if (!preferredBatch) return item
                changed = true
                return {
                    ...item,
                    batchId: preferredBatch.id,
                    unitPrice: resolveItemPricing(item.productId, preferredBatch.id, currency, selectedCustomer, item.unitRef).unitPrice
                }
            })
            return changed ? next : current
        })
    }, [currency, getBatchesForPosition, priceBooksEnabled, products, resolveItemPricing, selectedCustomer, stockBatches.length])

    const lossMakingItems = useMemo(() => {
        const rows: Array<{
            clientId: string
            productName: string
            sellingPrice: number
            costPrice: number
        }> = []

        items.forEach((item) => {
            const product = products.find((entry) => entry.id === item.productId)
            if (!product || Number(item.quantity) <= 0 || !isItemSellingAtLoss(item, product)) return

            rows.push({
                clientId: item.clientId,
                productName: product.name,
                sellingPrice: Number(item.unitPrice),
                costPrice: getItemCostDetails(item, product).selectedConvertedCostPrice
            })
        })

        return rows
    }, [getItemCostDetails, isItemSellingAtLoss, items, products])

    const preview = useMemo(() => {
        const subtotal = items.reduce((sum, item) => sum + ((Number(item.quantity) || 0) * (Number(item.unitPrice) || 0)), 0)
        const existingCalculatedTotal = subtotal - Number(discount || 0) + Number(tax || 0)
        return calculateOrderTotalWithAdjustments(existingCalculatedTotal, orderAdjustments)
    }, [discount, items, orderAdjustments, tax])

    const configuredItemsCount = useMemo(
        () => items.filter((item) => item.productId && hasOrderLineInventoryQuantity(item)).length,
        [items]
    )

    const minimumPriceValidationItems = useMemo(() => items.flatMap((item) => {
        if (!item.productId || !hasOrderLineInventoryQuantity(item)) return []
        const product = products.find((entry) => entry.id === item.productId)
        if (!product) return []
        const unitOption = getFormUnitOption(item, product)
        const minimumPrice = getItemMinimumPriceDetails(item, product)
        const effectivePrice = Number(item.unitPrice) || 0
        const conversion = getAppliedCurrencyConversion(
            effectivePrice,
            currency,
            product.currency,
            buildOrderExchangeRatesSnapshot(liveRates)
        )
        const minimumConversion = minimumPrice
            ? getAppliedCurrencyConversion(
                minimumPrice.amount,
                minimumPrice.currency,
                product.currency,
                buildOrderExchangeRatesSnapshot(liveRates)
            )
            : null
        return [{
            productId: product.id,
            effectiveSellingPrice: conversion?.convertedAmount ?? effectivePrice,
            unitFactor: unitOption?.factor ?? 1,
            minimumSellingPrice: minimumConversion?.convertedAmount ?? null,
            sellingUomId: unitOption?.uomId ?? null,
            currency: product.currency
        }]
    }), [currency, getFormUnitOption, getItemMinimumPriceDetails, items, liveRates, products])
    const minimumPriceViolations = useMemo(() => items.flatMap((item) => {
        if (user?.role !== 'staff') return []
        const product = products.find((entry) => entry.id === item.productId)
        if (!product) return []
        const minimumPrice = getItemMinimumPriceDetails(item, product)
        if (!minimumPrice) return []
        const exchangeSnapshot = buildOrderExchangeRatesSnapshot(liveRates)
        const effectivePrice = Number(item.unitPrice) || 0
        const minimumPriceConversion = getAppliedCurrencyConversion(
            minimumPrice.amount,
            minimumPrice.currency,
            currency,
            exchangeSnapshot
        )
        if (!minimumPriceConversion) {
            return [{
                clientId: item.clientId,
                product,
                minimumPrice: minimumPrice.amount,
                currency: minimumPrice.currency,
                currencyUnavailable: true
            }]
        }
        return isBelowMinimumSellingPrice(user.role, effectivePrice, minimumPriceConversion.convertedAmount)
            ? [{
                clientId: item.clientId,
                product,
                minimumPrice: minimumPriceConversion.convertedAmount,
                currency,
                currencyUnavailable: false
            }]
            : []
    }), [currency, getItemMinimumPriceDetails, items, liveRates, products, user?.role])

    const initialPayment = roundFormAmount(Math.max(0, Number(initialPaymentAmount || 0)))
    const isFinanced = paymentMethod === 'loan' || paymentMethod === 'installments'
    const isInstallmentBased = paymentMethod === 'installments'
    const hasSelectedStockSourceShortage = items.some((item) => {
        if (!item.productId || !item.storageId) return false
        const product = products.find((entry) => entry.id === item.productId)
        const sourceAvailability = stockSourceAvailabilityByPosition.get(`${item.productId}:${item.storageId}`)
        const unitOption = product ? getFormUnitOption(item, product) : null
        if (!product || isService(product) || !sourceAvailability || !unitOption) return false

        const requiredQuantity = soldQuantityToInventoryQuantity(Number(item.quantity) || 0, unitOption.factor)
            + soldQuantityToInventoryQuantity(
                canUseFreeBonus ? Number(item.freeBonusQuantity) || 0 : 0,
                unitOption.factor
            )
        if (!isPositiveQuantity(requiredQuantity)) return false

        const selectedBatchId = item.batchId && item.batchId !== PRODUCT_STOCK_SELECTION ? item.batchId : null
        const availableQuantity = selectedBatchId
            ? sourceAvailability.batches.find((batch) => batch.id === selectedBatchId)?.availableQuantity ?? 0
            : sourceAvailability.regularAvailableQuantity
        return requiredQuantity - availableQuantity > 0.0000005
    })
    const canSubmit = Boolean(selectedCustomer) &&
        !salesOrderHidePermissions.isLoading &&
        salesOrderHidePermissions.isPaymentMethodAllowed(paymentMethod) &&
        items.some((item) => item.productId && item.unitRef && hasOrderLineInventoryQuantity(item)) &&
        items.every((item) => !item.productId || Boolean(item.unitRef)) &&
        (!priceBooksEnabled || isPriceBookCatalogReady) &&
        (!isFinanced || initialPayment < preview) &&
        (!isInstallmentBased || (
            Number(installmentCount) >= 1
            && Boolean(firstDueDate)
        )) && minimumPriceViolations.length === 0 && !hasSelectedStockSourceShortage

    const finishSavedOrder = useCallback((orderId: string) => {
        if (finalizedOrderIdRef.current === orderId) return
        finalizedOrderIdRef.current = orderId
        onCreated?.(orderId)
    }, [onCreated])

    const closeCommissionSettlement = useCallback(() => {
        const orderId = savedOrderAwaitingCommissionSettlement
        setCommissionSettlementQueue([])
        setSavedOrderAwaitingCommissionSettlement(null)
        if (orderId) finishSavedOrder(orderId)
    }, [finishSavedOrder, savedOrderAwaitingCommissionSettlement])

    const recordCommissionSettlement = async (input: {
        paymentMethod: WorkspacePaymentMethod
        paidAt: string
        amount?: number
        note?: string
        accountId?: string | null
        accountNameSnapshot?: string | null
    }) => {
        const obligation = commissionSettlementQueue[0]
        if (!obligation) return
        setIsSubmittingCommissionSettlement(true)
        try {
            await recordObligationSettlement(workspaceId, obligation, {
                ...input,
                createdBy: user?.id || null
            })
            const remaining = commissionSettlementQueue.slice(1)
            setCommissionSettlementQueue(remaining)
            toast({ title: t('salesAgentCommissions.paymentRecorded') })
            if (remaining.length === 0) {
                closeCommissionSettlement()
            }
        } catch (error: any) {
            toast({
                title: t('common.error', { defaultValue: 'Error' }),
                description: error?.message || t('payments.settlementFailed'),
                variant: 'destructive'
            })
        } finally {
            setIsSubmittingCommissionSettlement(false)
        }
    }

    const submitOrder = async (skipLossWarning = false) => {
        if (isOrderEditorBlocked || isExistingOrderReadOnly) return
        if (priceBooksEnabled && !isPriceBookCatalogReady) return
        if (!user?.workspaceId || isSaving) return

        if (salesOrderHidePermissions.isLoading) {
            toast({
                title: t('common.error', { defaultValue: 'Error' }),
                description: t('members.permissions.salesOrderPermissionsLoading', { defaultValue: 'Sales Order permissions are still loading.' }),
                variant: 'destructive'
            })
            return
        }
        if (!salesOrderHidePermissions.isPaymentMethodAllowed(paymentMethod)) {
            toast({
                title: t('common.error', { defaultValue: 'Error' }),
                description: t('members.permissions.salesOrderPaymentMethodNotAllowed', { defaultValue: 'This Sales Order payment method is not allowed for your account.' }),
                variant: 'destructive'
            })
            return
        }

        if (minimumPriceViolations.length > 0) {
            const violation = minimumPriceViolations[0]
            toast({
                title: t('common.error') || 'Error',
                description: violation.currencyUnavailable
                    ? t('products.minimumSellingPrice.currencyUnavailable', { productName: violation.product.name })
                    : t('products.minimumSellingPrice.orderLineViolation', {
                        minimumPrice: formatCurrency(violation.minimumPrice, violation.currency, features.iqd_display_preference)
                    }),
                variant: 'destructive'
            })
            return
        }

        const customer = selectedCustomer
        if (!customer) {
            toast({ title: t('common.error') || 'Error', description: t('orders.noCustomers') || 'Add customers before creating orders.', variant: 'destructive' })
            return
        }
        if (isFinanced && initialPayment >= preview) {
            toast({
                title: t('common.error') || 'Error',
                description: t('orders.form.errors.installmentBalanceRequired', { defaultValue: 'The initial payment must be less than the order total.' }),
                variant: 'destructive'
            })
            return
        }

        setIsSaving(true)
        beginSaveProgressToast()
        try {
            let usesPriceBookPricing = false
            const stockSourceItems = items.flatMap((item) => {
                if (!item.productId || !item.storageId) return []
                const product = products.find((entry) => entry.id === item.productId)
                if (!product || isService(product)) return []
                const unitOption = getFormUnitOption(item, product)
                if (!unitOption) return []
                const quantity = soldQuantityToInventoryQuantity(Number(item.quantity) || 0, unitOption.factor)
                    + soldQuantityToInventoryQuantity(canUseFreeBonus ? Number(item.freeBonusQuantity) || 0 : 0, unitOption.factor)
                if (!isPositiveQuantity(quantity)) return []
                return [{
                    item,
                    quantity,
                    productName: product.name,
                    unitLabel: item.baseUnitNameSnapshot || unitOption.baseUnitCode || unitOption.unitCode,
                    selectedBatchAllocations: item.batchId && item.batchId !== PRODUCT_STOCK_SELECTION
                        ? [{ batchId: item.batchId, quantity }]
                        : []
                }]
            })
            const selectedBatchPlans = stockSourceItems.length > 0
                ? await getStockBatchSalePlansForWorkspace(workspaceId, stockSourceItems.map(({ item, quantity, productName, unitLabel, selectedBatchAllocations }) => ({
                    requestId: item.clientId,
                    productId: item.productId,
                    storageId: item.storageId,
                    quantity,
                    productName,
                    unitLabel,
                    selectedBatchAllocations,
                })), editingOrderId)
                : []
            const selectedBatchAllocationByClientId = new Map<string, StockBatchAllocation>()
            stockSourceItems.forEach(({ item }, index) => {
                if (!item.batchId || item.batchId === PRODUCT_STOCK_SELECTION) return
                const allocation = selectedBatchPlans[index]?.allocations.find((entry) => entry.batchId === item.batchId)
                if (allocation) selectedBatchAllocationByClientId.set(item.clientId, allocation)
            })
            const orderItems: SalesOrderItem[] = items
                .filter((item) => item.productId && hasOrderLineInventoryQuantity(item))
                .map((item) => {
                    const product = products.find((entry) => entry.id === item.productId)
                    if (!product) {
                        throw new Error(t('orders.form.errors.productNotFound', { defaultValue: 'Selected product was not found.' }))
                    }
                    const service = isService(product)
                    if (!service && !item.storageId) {
                        throw new Error(t('orders.form.errors.sourceStorageRequired', {
                            productName: product.name,
                            defaultValue: `Select a source storage for ${product.name}.`
                        }))
                    }

                    const unitOption = getFormUnitOption(item, product)
                    if (!unitOption) {
                        throw new Error(t('orders.form.errors.unitRequired', {
                            productName: product.name,
                            defaultValue: `Select a selling unit for ${product.name}.`
                        }))
                    }
                    const quantity = Number(item.quantity)
                    const freeBonusQuantityValue = Number(item.freeBonusQuantity || 0)
                    try {
                        assertValidOrderUnitQuantity(quantity, service || unitOption.isDynamic)
                    } catch {
                        throw new Error(t('orders.form.errors.invalidQuantity', {
                            productName: product.name,
                            defaultValue: `Enter a valid quantity for ${product.name}.`
                        }))
                    }
                    const hasPriceBookProvenance = Boolean(item.priceBookId && item.priceBookItemId)
                    if (hasPriceBookProvenance) usesPriceBookPricing = true
                    const sourceCurrency = hasPriceBookProvenance && item.priceSourceCurrency
                        ? item.priceSourceCurrency
                        : product.currency
                    const { sourceCostPrice, convertedCostPrice, selectedUnitCostPrice, selectedConvertedCostPrice } = getItemCostDetails(item, product)
                    const minimumPrice = getItemMinimumPriceDetails(item, product)
                    const minimumPriceInProductCurrency = minimumPrice
                        ? getAppliedCurrencyConversion(
                            minimumPrice.amount,
                            minimumPrice.currency,
                            product.currency,
                            buildOrderExchangeRatesSnapshot(liveRates)
                        )?.convertedAmount ?? null
                        : null
                    const unitPrice = Number(item.unitPrice || 0)
                    try {
                        assertValidOrderUnitQuantity(freeBonusQuantityValue, unitOption.isDynamic)
                    } catch {
                        throw new Error(t('orders.form.errors.invalidFreeBonus', {
                            productName: product.name,
                            defaultValue: `Enter a valid free bonus for ${product.name}.`
                        }))
                    }
                    const freeBonusQuantity = freeBonusQuantityValue
                    const paidInventoryQuantity = soldQuantityToInventoryQuantity(quantity, unitOption.factor)
                    const freeBonusInventoryQuantity = soldQuantityToInventoryQuantity(freeBonusQuantity, unitOption.factor)
                    const inventoryQuantity = paidInventoryQuantity + freeBonusInventoryQuantity
                    const selectedBatch = !service && item.batchId && item.batchId !== PRODUCT_STOCK_SELECTION
                        ? selectedBatchAllocationByClientId.get(item.clientId)
                        : null
                    if (item.batchId && item.batchId !== PRODUCT_STOCK_SELECTION) {
                        if (!selectedBatch) {
                            throw new Error(t('orders.form.errors.batchNotAvailable', {
                                productName: product.name,
                                defaultValue: `The selected batch for ${product.name} is no longer available.`
                            }))
                        }
                    }
                    return {
                        id: getSalesOrderLineIdForSave(item.persistedId, () => buildSalesOrderLineId({
                            productId: product.id,
                            storageId: item.storageId,
                            batchId: item.batchId,
                            unitRef: unitOption.unitRef,
                            quantity,
                            freeBonusQuantity,
                            unitPrice,
                            seq: item.seq
                        })),
                        productId: product.id,
                        note: item.note.trim() || null,
                        priceBookId: hasPriceBookProvenance ? item.priceBookId : null,
                        priceBookItemId: hasPriceBookProvenance ? item.priceBookItemId : null,
                        storageId: getPersistedSalesOrderItemStorageId(product, item.storageId),
                        productName: product.name,
                        productSku: product.sku,
                        unit: unitOption.unitCode,
                        uomId: unitOption.uomId,
                        unitRef: unitOption.unitRef,
                        unitNameSnapshot: item.unitNameSnapshot || unitOption.unitCode,
                        baseUnitRef: unitOption.baseUnitRef,
                        baseUnitCode: unitOption.baseUnitCode,
                        baseUnitNameSnapshot: item.baseUnitNameSnapshot || unitOption.baseUnitCode,
                        unitFactor: unitOption.factor,
                        minimumSellingPriceSnapshot: minimumPriceInProductCurrency,
                        uomCostPrice: selectedUnitCostPrice,
                        convertedUomCostPrice: selectedConvertedCostPrice,
                        quantity,
                        ...(freeBonusQuantity > 0 ? { freeBonusQuantity } : {}),
                        inventoryQuantity: paidInventoryQuantity,
                        freeBonusInventoryQuantity,
                        ...(unitOption.isBase && item.freeBonusUnit && item.freeBonusUnit !== unitOption.unitCode ? { freeBonusUnit: item.freeBonusUnit } : {}),
                        lineTotal: roundFormAmount(quantity * unitPrice),
                        originalCurrency: sourceCurrency,
                        originalUnitPrice: convertCurrencyAmountWithLiveRates(
                            unitPrice,
                            currency,
                            sourceCurrency,
                            liveRates
                        ),
                        convertedUnitPrice: roundFormAmount(unitPrice),
                        settlementCurrency: currency,
                        costPrice: sourceCostPrice,
                        convertedCostPrice,
                        ...(service
                            ? { batchAllocations: null }
                            : item.batchId === '' || item.batchId === PRODUCT_STOCK_SELECTION
                                ? { batchAllocations: [] }
                                : {
                                    batchAllocations: [{
                                        batchId: selectedBatch!.batchId,
                                        batchNumber: selectedBatch!.batchNumber,
                                        quantity: inventoryQuantity,
                                        price: selectedBatch!.price ?? null,
                                        costPrice: selectedBatch!.costPrice ?? null,
                                        currency: selectedBatch!.currency ?? null,
                                        expiryDate: selectedBatch!.expiryDate ?? null,
                                        manufacturingDate: selectedBatch!.manufacturingDate ?? null
                                    }]
                                })
                    }
                })

            if (orderItems.length === 0) {
                throw new Error(t('orders.form.errors.atLeastOneItem', { defaultValue: 'Add at least one item.' }))
            }
            if (!hideCosts && !skipLossWarning && orderItems.some((item) =>
                item.convertedCostPrice > 0 && item.convertedUnitPrice < (item.convertedUomCostPrice ?? item.convertedCostPrice * (item.unitFactor || 1))
            )) {
                setIsLossWarningOpen(true)
                return
            }
            const hasMultiCurrency = orderItems.some(item => item.originalCurrency !== item.settlementCurrency)
            const hasAdjustmentCurrencyConversion = orderAdjustments.some((adjustment) => adjustment.currency !== currency)
            const manualCommissionValidation = commissionAssignmentRef.current?.validate()
            const hasManualCommissionCurrencyConversion = Boolean(manualCommissionValidation?.hasManualCommissionCurrencyConversion)
            const hasCommissionPlanCurrencyConversion = Boolean(manualCommissionValidation?.hasCommissionPlanCurrencyConversion)
            const hasOrderRateSnapshot = hasMultiCurrency
                || usesPriceBookPricing
                || hasAdjustmentCurrencyConversion
                || hasManualCommissionCurrencyConversion
                || hasCommissionPlanCurrencyConversion
            const snapshot = hasOrderRateSnapshot ? adjustmentExchangeRates : []
            const primaryRate = hasMultiCurrency ? getPrimaryExchangeDetails(currency, features.default_currency, snapshot) : null
            const commonStorageId = getCommonStorageId(orderItems)
            const subtotal = roundFormAmount(orderItems.reduce((sum, item) => sum + item.lineTotal, 0))
            const discountNum = roundFormAmount(Number(discount || 0))
            const taxNum = roundFormAmount(Number(tax || 0))
            const existingCalculatedTotal = roundFormAmount(subtotal - discountNum + taxNum)
            const total = calculateOrderTotalWithAdjustments(existingCalculatedTotal, orderAdjustments)
            const paidAmount = isFinanced ? initialPayment : isPaid ? total : 0
            const balanceAmount = roundFormAmount(Math.max(total - paidAmount, 0))
            const savedAt = new Date().toISOString()
            const hasSalesAccountPlanCommission = Boolean(
                selectedSalesAccount
                && commissionAgentDirectory.agentById.get(selectedSalesAccount.agent.id)?.plan
            )
            const hasManualCommission = hasConfiguredSalesOrderCommission(commissionAssignmentSummaries)
                || hasSalesAccountPlanCommission
            const hasAutomaticProductCommission = salesAgentCommissionsEnabled
                && hasEligibleProductCommission({
                    items: productCommissionPreviewItems,
                    agentIds: productCommissionAgentIds,
                    rules: productCommissionRules,
                    recipients: productCommissionRuleAgents,
                    at: savedAt
                })
            const commissionEnabled = hasManualCommission || hasAutomaticProductCommission
            // Users who cannot manage beneficiaries must not accidentally
            // clear existing manual commission while editing unrelated order
            // fields. New orders and automatic product commission remain
            // determinable from the form's current state.
            const shouldPersistCommissionState = !editingOrderId
                || canAssignSalesAgents
                || hasAutomaticProductCommission
                || hasSalesAccountPlanCommission

            const payload = {
                businessPartnerId: customer.id,
                customerId: customer.id,
                customerName: customer.partnerName,
                ...(agentSalesAccountsEnabled
                    ? { salesAccountAgentId: selectedSalesAccount?.agent.id ?? null }
                    : {}),
                ...(shouldPersistCommissionState ? { commissionEnabled } : {}),
                sourceStorageId: commonStorageId === SERVICES_VIRTUAL_STORAGE_ID ? null : commonStorageId,
                items: orderItems,
                subtotal,
                discount: discountNum,
                tax: taxNum,
                total,
                currency,
                // Undefined is intentionally used for an empty collection. The
                // local order layer removes the property and clears JSONB remotely.
                orderAdjustments: orderAdjustments.length > 0 ? orderAdjustments : undefined,
                exchangeRate: primaryRate?.exchangeRate ?? null,
                exchangeRateSource: primaryRate?.exchangeRateSource ?? null,
                exchangeRateTimestamp: primaryRate?.exchangeRateTimestamp ?? null,
                exchangeRates: hasOrderRateSnapshot ? snapshot : null,
                status: editingOrder?.status ?? ('draft' as SalesOrderStatus),
                expectedDeliveryDate: expectedDeliveryDate || null,
                createdAt: parseLocalDateTimeValue(orderCreationDate)?.toISOString() || formOpenedAtRef.current,
                actualDeliveryDate: null,
                isPaid: !isFinanced && balanceAmount <= 0,
                paymentStatus: balanceAmount <= 0 ? 'paid' as const : paidAmount > 0 ? 'partial' as const : 'unpaid' as const,
                paidAmount,
                balanceAmount,
                paidAt: !isFinanced && paidAmount > 0 ? savedAt : null,
                paymentMethod: paymentMethod as SalesOrder['paymentMethod'],
                initialPaymentAmount: isFinanced ? initialPayment : 0,
                initialPaymentAccountId,
                initialPaymentAccountNameSnapshot,
                linkedLoanId: editingOrder?.linkedLoanId || null,
                isInstallmentBased,
                installmentCount: isInstallmentBased ? Math.max(1, Math.trunc(Number(installmentCount) || 1)) : paymentMethod === 'loan' && firstDueDate ? 1 : 0,
                installmentFrequency: isFinanced ? installmentFrequency : null,
                firstDueDate: isFinanced ? firstDueDate || null : null,
                nextDueDate: isFinanced ? firstDueDate || null : null,
                reservedAt: editingOrder?.reservedAt ?? null,
                shippingAddress: shippingAddress || undefined,
                notes: notes || undefined,
                ...(requiresApprovalRequest ? {
                    approvalStatus: 'requested' as const,
                    approvalRequestedBy: user.id,
                    approvalRequestedAt: savedAt,
                    approvalReviewedBy: null,
                    approvalReviewedAt: null
                } : {})
            }

            const saveOperation = saveOperationRef.current ?? {
                orderId: editingOrderId ?? generateId(),
                initialPaymentTransactionId: generateId(),
                financingOperationId: generateId()
            }
            saveOperationRef.current = saveOperation
            const saveOptions = {
                requireRemoteConfirmation: true,
                deferSummaryRefresh: true,
                orderId: saveOperation.orderId,
                initialPaymentTransactionId: saveOperation.initialPaymentTransactionId,
                financingOperationId: saveOperation.financingOperationId,
                onProgress: updateSaveProgressToast,
                actingUserRole: user.role,
                minimumPriceValidationItems
            }
            if (isPendingUnpaidOrderEdit) await reservationGuard.assert()
            const savedOrder = editingOrderId
                ? await updateSalesOrder(editingOrderId, payload, saveOptions)
                : await createSalesOrder(workspaceId, payload, user?.id ?? null, saveOptions)
            saveOperationRef.current = null
            dismissSaveProgressToast()

            let commissionAssignmentError: unknown = null
            try {
                await commissionAssignmentRef.current?.save(savedOrder)
            } catch (error) {
                commissionAssignmentError = error
            }

            if (commissionAssignmentError) {
                toast({
                    title: t('salesAgentCommissions.assignmentNeedsAttention'),
                    description: commissionAssignmentError instanceof Error
                        ? commissionAssignmentError.message
                        : t('salesAgentCommissions.assignmentNeedsAttentionDescription'),
                    variant: 'destructive'
                })
            } else {
                toast({
                    title: savedOrder.syncStatus === 'pending'
                        ? t('inventory.offline.saved')
                        : requiresApprovalRequest
                        ? t('orders.form.requestSent', { defaultValue: 'Request sent' })
                        : editingOrderId ? (t('common.save') || 'Saved') : (t('common.create') || 'Created')
                })
            }
            const dueCommissionPayments = canPaySalesAgentCommissions && paidCommissionOnSave && !commissionAssignmentError
                ? (await buildAgentCommissionObligations(workspaceId))
                    .filter((obligation) => (
                        obligation.sourceType === 'agent_commission_payout'
                        && obligation.sourceRecordId === savedOrder.id
                    ))
                : []
            if (dueCommissionPayments.length > 0) {
                setSavedOrderAwaitingCommissionSettlement(savedOrder.id)
                setCommissionSettlementQueue(dueCommissionPayments)
            } else {
                finishSavedOrder(savedOrder.id)
            }
        } catch (error: any) {
            const selectedBatchShortage = error instanceof SelectedStockBatchInsufficientError
                ? error
                : null
            const selectedRegularStockShortage = error instanceof SelectedRegularStockInsufficientError
            const selectedBatchLine = selectedBatchShortage
                ? items.find((item) => selectedBatchShortage.requestId
                    ? item.clientId === selectedBatchShortage.requestId
                    : item.productId === selectedBatchShortage.productId
                        && item.storageId === selectedBatchShortage.storageId
                        && item.batchId === selectedBatchShortage.batchId)
                : undefined
            const selectedBatchProduct = selectedBatchShortage
                ? products.find((product) => product.id === selectedBatchShortage.productId)
                : undefined
            if (selectedBatchShortage) {
                console.warn('[SalesOrderForm] Selected stock batch is below the requested quantity', {
                    productId: selectedBatchShortage.productId,
                    storageId: selectedBatchShortage.storageId,
                    batchNumber: selectedBatchShortage.batchNumber,
                    requestedQuantity: selectedBatchShortage.requestedQuantity,
                    availableQuantity: selectedBatchShortage.availableQuantity
                })
            }
            const selectedBatchShortageMessage = selectedBatchShortage && selectedBatchProduct
                ? t('orders.form.errors.selectedBatchInsufficient', {
                    lineNumber: selectedBatchLine?.seq ?? '',
                    sourceName: `${t('orders.form.batch', { defaultValue: 'Batch' })} ${selectedBatchShortage.batchNumber}`,
                    productName: selectedBatchProduct.name,
                    available: formatProductAvailability(selectedBatchProduct.id, selectedBatchShortage.availableQuantity),
                    required: formatProductAvailability(selectedBatchProduct.id, selectedBatchShortage.requestedQuantity),
                    defaultValue: 'Line {{lineNumber}}: {{sourceName}} for {{productName}} has {{available}} available; {{required}} is required. Choose another source or reduce the quantity.'
                })
                : null
            const message = isRemoteOrderSaveConfirmationError(error)
                ? t('orders.form.errors.remoteSaveFailed')
                : error?.message === ORDER_SUMMARY_RECOVERY_PERSISTENCE_ERROR
                    ? t('orders.form.errors.summaryRecoveryFailed')
                : isOrderUnitConfigurationError(error)
                    ? t('orders.form.errors.unitConfigurationChanged')
                : selectedBatchShortageMessage
                    ? selectedBatchShortageMessage
                : error?.message === 'agent_sales_accounts_not_enabled'
                ? t('agentSalesAccounts.notEnabled')
                : error?.message === 'agent_sales_account_unavailable'
                    ? t('agentSalesAccounts.unavailable')
                    : getLocalizedOrderError(error, t, t('orders.form.errors.saveSalesFailed', { defaultValue: 'Failed to save sales order.' }))
            dismissSaveProgressToast()
            toast({
                title: t('common.error') || 'Error',
                description: message,
                variant: 'destructive',
                action: selectedBatchShortage || selectedRegularStockShortage ? undefined : (
                    <ToastAction altText={t('orders.form.saveProgressRetry')} onClick={() => void submitOrder()}>
                        {t('orders.form.saveProgressRetry')}
                    </ToastAction>
                )
            })
        } finally {
            dismissSaveProgressToast()
            setIsSaving(false)
        }
    }

    const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        void submitOrder()
    }

    return (
        <div className="w-full">
            <form onSubmit={handleSubmit}>
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                    <div className="space-y-1">
                        <Button
                            type="button"
                            variant="ghost"
                            className="h-auto gap-2 px-0 text-muted-foreground hover:bg-transparent hover:text-foreground"
                            onClick={onCancel}
                        >
                            <ArrowLeft className="h-4 w-4" />
                            {t('orders.title', { defaultValue: 'Orders' })}
                        </Button>
                        <h1 className="flex items-center gap-2 text-3xl font-bold tracking-tight">
                            <ShoppingCart className="h-7 w-7" />
                            {editingOrderId
                                ? t('orders.form.editSalesOrder', { defaultValue: 'Edit Sales Order' })
                                : t('orders.form.newSalesOrder', { defaultValue: 'New Sales Order' })}
                        </h1>
                        <p className="text-sm text-muted-foreground">
                            {t('orders.form.salesDescription', { defaultValue: 'Create a sales order, assign a customer and products, then reserve stock.' })}
                        </p>
                    </div>
                </div>

                <OrderEditorReadOnlyScope
                    isReadOnly={isExistingOrderReadOnly}
                    statusLabel={readOnlyOrderStatusLabel}
                >
                <div className="mt-6 grid gap-6 xl:grid-cols-[minmax(0,2.5fr)_minmax(400px,0.9fr)]">
                    <div className="space-y-5">
                        <OrderEditorLoadingSection
                            state={customerInformationLoad}
                            onRetry={orderEditorLiveData.retry}
                            onBack={onCancel}
                            readOnly={isPendingUnpaidOrderEdit ? true : undefined}
                            readOnlyTitle={isPendingUnpaidOrderEdit ? t('orders.form.customerInformationLockedTitle') : undefined}
                            readOnlyMessage={isPendingUnpaidOrderEdit ? t('orders.form.customerInformationLockedMessage') : undefined}
                            readOnlyDescription={isPendingUnpaidOrderEdit ? t('orders.form.customerInformationLockedDescription') : undefined}
                        >
                        <Card
                            ref={customerInformationRef}
                            tabIndex={-1}
                            className={cn(
                                'transition-[border-color,box-shadow] duration-200',
                                isCustomerInformationHighlighted && 'border-destructive ring-2 ring-destructive/70 ring-offset-2 ring-offset-background motion-safe:animate-pulse'
                            )}
                        >
                            <CardHeader>
                                <CardTitle>{t('orders.form.customerInformation', { defaultValue: 'Customer Information' })}</CardTitle>
                            </CardHeader>
                            <CardContent>
                                <div className="grid gap-4">
                                    {showSalesAccountSelection ? (
                                        <div className="grid gap-2">
                                            <Label htmlFor="sales-order-sales-account" className="flex items-center gap-2">
                                                <Users className="h-4 w-4 text-muted-foreground" />
                                                {t('agentSalesAccounts.salesAccount')}
                                            </Label>
                                            <Select
                                                value={salesAccountAgentId || 'workspace'}
                                                onValueChange={(value) => selectSalesAccountAgent(value === 'workspace' ? '' : value)}
                                                disabled={isSaving}
                                            >
                                                <SelectTrigger id="sales-order-sales-account">
                                                    <SelectValue />
                                                </SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value="workspace">
                                                        {t('agentSalesAccounts.workspaceAccount')}
                                                    </SelectItem>
                                                    {agents
                                                        .filter((agent) => !agent.isDeleted && agent.status === 'active' && agent.salesAccountEnabled)
                                                        .map((agent) => {
                                                            const partner = agentPartners.find((candidate) => candidate.id === agent.businessPartnerId)
                                                            if (!partner) return null
                                                            return (
                                                                <SelectItem key={agent.id} value={agent.id}>
                                                                    {partner.partnerName}
                                                                </SelectItem>
                                                            )
                                                        })}
                                                </SelectContent>
                                            </Select>
                                            <p className="text-xs leading-5 text-muted-foreground">
                                                {t('agentSalesAccounts.salesAccountOrderHint')}
                                            </p>
                                        </div>
                                    ) : null}
                                    <div className="grid gap-2">
                                        <Label>
                                            {selectedSalesAccount
                                                ? t('agentSalesAccounts.sellingAgent')
                                                : t('orders.form.customer', { defaultValue: 'Customer' })}{' '}
                                            <span className="text-destructive">*</span>
                                        </Label>
                                        {!selectedSalesAccount ? (
                                            <div className="flex flex-col gap-2 md:flex-row md:items-center">
                                                <PartnerAutocompleteInput
                                                    value={customerSearch}
                                                    onChange={(value) => {
                                                        setCustomerSearch(value)
                                                        setCustomerId('')
                                                        setSelectedCustomerSnapshot(null)
                                                    }}
                                                    onSelectPartner={(partner: BusinessPartner) => {
                                                        selectCustomerPartner(partner, partner)
                                                    }}
                                                    workspaceId={workspaceId}
                                                    roles={['customer']}

                                                    placeholder={t('orders.form.selectCustomer', { defaultValue: 'Select Customer' })}
                                                />
                                                <QuickCustomerButton
                                                    workspaceId={workspaceId}
                                                    className="w-full shrink-0 md:w-auto"
                                                    onCreated={(partner) => selectCustomerPartner(partner, partner)}
                                                />
                                                <Button
                                                    type="button"
                                                    variant="outline"
                                                    className="w-full shrink-0 gap-2 md:w-auto"
                                                    onClick={() => setIsCustomerPickerOpen(true)}
                                                >
                                                    <Users className="h-4 w-4" />
                                                    {t('orders.form.businessPartner')}
                                                </Button>
                                            </div>
                                        ) : null}
                                        {customerId && selectedCustomer ? (
                                            <div className="rounded-xl border border-primary/20 bg-primary/5 px-3 py-2">
                                                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                                                    <div className="min-w-0">
                                                        <div className="text-[11px] font-bold uppercase tracking-wide text-primary">
                                                            {selectedSalesAccount
                                                                ? t('agentSalesAccounts.sellingAgent')
                                                                : t('customers.title', { defaultValue: 'Customer' })}
                                                        </div>
                                                        <div className="flex flex-wrap items-center gap-2">
                                                            <div className="text-sm font-semibold">{selectedCustomer.partnerName}</div>
                                                            <Badge variant="secondary" className="gap-1">
                                                                <Link2 className="h-3 w-3" />
                                                                {t('businessPartners.linked')}
                                                            </Badge>
                                                            <PartnerBalanceSummary
                                                                compact
                                                                partner={selectedCustomer}
                                                                iqdPreference={features.iqd_display_preference}
                                                            />
                                                        </div>
                                                    </div>
                                                    {!selectedSalesAccount ? (
                                                        <Button
                                                            type="button"
                                                            variant="ghost"
                                                            size="sm"
                                                            className="h-8 shrink-0 px-2 text-muted-foreground"
                                                            onClick={() => {
                                                                setCustomerId('')
                                                                setCustomerSearch('')
                                                                setSelectedCustomerSnapshot(null)
                                                            }}
                                                        >
                                                            <Unlink className="h-4 w-4" />
                                                            {t('loans.clearParty', { defaultValue: 'Clear Link' })}
                                                        </Button>
                                                    ) : null}
                                                </div>
                                            </div>
                                        ) : null}
                                    </div>
                                    <div className="grid gap-2">
                                        <Label className="flex items-center gap-2">
                                            <Truck className="h-4 w-4 text-muted-foreground" />
                                            {t('orders.form.shippingAddress', { defaultValue: 'Shipping Address' })}
                                        </Label>
                                        <Textarea
                                            rows={3}
                                            value={shippingAddress}
                                            onChange={(event) => setShippingAddress(event.target.value)}
                                            placeholder={t('orders.form.shippingPlaceholder', { defaultValue: 'Enter shipping address...' })}
                                        />
                                    </div>
                                </div>
                            </CardContent>
                        </Card>
                        </OrderEditorLoadingSection>
                        {canAssignSalesAgents ? (
                            <PartnerRequiredSection
                                locked={isCustomerSelectionRequired}
                            unlockLabel={t('orders.form.selectBusinessPartnerToUnlock')}
                            onLockedInteraction={highlightCustomerInformation}
                        >
                            <OrderEditorLoadingSection
                                state={commissionLoad}
                                onRetry={orderEditorLiveData.retry}
                                onBack={onCancel}
                            >
                                {isTrackedCommission ? (
                                    <div className="mb-3 flex flex-wrap items-center gap-2 rounded-2xl border border-sky-500/20 bg-sky-500/[0.05] px-4 py-3 text-sm text-sky-800 dark:text-sky-200">
                                        <BadgeDollarSign className="h-4 w-4" />
                                        <span className="font-semibold">{t('salesAgentCommissions.trackedCommission')}</span>
                                        <Badge variant="secondary">{t('salesAgentCommissions.nonpayable')}</Badge>
                                        <span className="basis-full text-xs text-muted-foreground sm:basis-auto">
                                            {t('salesAgentCommissions.trackedOrderDescription')}
                                        </span>
                                    </div>
                                ) : null}
                                <SalesOrderCommissionAssignmentSection
                                    ref={commissionAssignmentRef}
                                    workspaceId={workspaceId}
                                    editingOrderId={editingOrderId}
                                    salesAccountAgentId={selectedSalesAccount?.agent.id ?? null}
                                    customerCity={selectedCustomer?.city || ''}
                                    assignedBy={user?.id}
                                    orderCurrency={currency}
                                    orderTotal={preview}
                                    exchangeRates={adjustmentExchangeRates}
                                    availableCurrencies={Array.from(new Set([features.default_currency, ...features.allowed_currencies])) as CurrencyCode[]}
                                    iqdDisplayPreference={features.iqd_display_preference}
                                    allowPlanCommissionAmountOverride
                                    onCommissionSummaryChange={setCommissionAssignmentSummaries}
                                    disabled={isSaving}
                                />
                            </OrderEditorLoadingSection>
                            </PartnerRequiredSection>
                        ) : null}
                        <LoanPartyPickerDialog
                            isOpen={isCustomerPickerOpen}
                            onOpenChange={setIsCustomerPickerOpen}
                            workspaceId={workspaceId}
                            roles={['customer']}
                            selectedPartyId={customerId}
                            copy={{
                                title: t('orders.form.businessPartner'),
                                description: t('orders.form.businessPartnerPickerDescription'),
                                searchPlaceholder: t('orders.form.searchBusinessPartners'),
                                noResultsMessage: t('orders.form.noBusinessPartnersFound')
                            }}
                            onSelect={(selection) => {
                                if (selection.linkedPartyId) {
                                    const partner = customerPartners.find((entry) => entry.id === selection.linkedPartyId)
                                    if (partner) {
                                        selectCustomerPartner(partner, partner)
                                    } else {
                                        selectCustomerPartner({
                                            id: selection.linkedPartyId,
                                            partnerName: selection.linkedPartyName || '',
                                            defaultCurrency: selection.defaultCurrency,
                                            priceBookId: null
                                        })
                                    }
                                }
                                setIsCustomerPickerOpen(false)
                            }}
                        />

                        <PartnerRequiredSection
                            locked={isCustomerSelectionRequired}
                            unlockLabel={t('orders.form.selectBusinessPartnerToUnlock', { defaultValue: 'Select a business partner to unlock this section.' })}
                            onLockedInteraction={highlightCustomerInformation}
                        >
                            <OrderEditorLoadingSection
                                state={lineItemsLoad}
                                onRetry={orderEditorLiveData.retry}
                                onBack={onCancel}
                            >
                            <Card className={cn(
                                'transition-[border-color,background-color] duration-200',
                                isCustomerSelectionRequired && 'border-destructive/70 bg-destructive/5'
                            )}>
                                <CardHeader className="flex flex-col items-start justify-between gap-4 space-y-0 sm:flex-row">
                                    <div className="space-y-1">
                                        <CardTitle>{t('orders.form.lineItems', { defaultValue: 'Line Items' })}</CardTitle>
                                        <p className="text-sm text-muted-foreground">
                                            {t('orders.form.lineItemsDescription', { defaultValue: 'Add products with quantities and prices.' })}
                                        </p>
                                    </div>
                                    <Button type="button" variant="outline" size="sm" onClick={() => {
                                        const clientId = generateId()
                                        setItems((current) => appendSalesOrderLineDraft(current, (seq) => {
                                            const newestItem = current.reduce<FormItem | null>(
                                                (newest, candidate) => !newest || candidate.seq > newest.seq ? candidate : newest,
                                                null
                                            )
                                            return createEmptyItem(
                                                newestItem?.storageId || sourceStorageId || defaultStorageId,
                                                seq,
                                                clientId
                                            )
                                        }))
                                        setHighlightedNewItemId(clientId)
                                    }}>
                                        <Plus className="mr-1 h-3.5 w-3.5" />
                                        {t('orders.form.addItem', { defaultValue: 'Add Item' })}
                                    </Button>
                                </CardHeader>
                                <CardContent className="space-y-3">
                                    <StockDemandNotice workspaceId={workspaceId} guard={reservationGuard} />
                                    {displayedItems.map((item) => {
                                        const product = products.find((entry) => entry.id === item.productId)
                                        const itemUnitOptions = product ? getProductUnitOptions(product.id) : []
            const hasAdditionalUoms = itemUnitOptions.length > 1
                                        const selectedUnitOption = getFormUnitOption(item, product)
                                        const selectedUnitCode = selectedUnitOption?.unitCode || ''
                                        const freeBonusDisplayUnit = item.freeBonusUnit || selectedUnitCode
                                        const lineTotal = roundFormAmount((Number(item.quantity) || 0) * (Number(item.unitPrice) || 0))
                                        const costPrice = product ? getItemCostDetails(item, product).selectedConvertedCostPrice : 0
                                        const isSellingAtLoss = isItemSellingAtLoss(item, product)
                                        const minimumPriceViolation = minimumPriceViolations.find((violation) => violation.clientId === item.clientId)
                                        const freeBonusQuantity = Math.max(0, Number(item.freeBonusQuantity || 0))
                                        const inventoryQuantity = getOrderLineInventoryQuantity({
                                            quantity: Number(item.quantity) || 0,
                                            freeBonusQuantity: canUseFreeBonus ? freeBonusQuantity : 0,
                                            unitFactor: selectedUnitOption?.factor ?? 1
                                        })
                                        const lineBatches = getBatchesForPosition(item.productId, item.storageId)
                                        const selectedBatch = item.batchId && item.batchId !== PRODUCT_STOCK_SELECTION
                                            ? stockBatchesById.get(item.batchId)
                                            : null
                                        const batchSelectionValue = item.batchId || PRODUCT_STOCK_SELECTION
                                        const regularStockQuantity = getRegularStockQuantity(item.productId, item.storageId)
                                        const selectedSourceQuantity = selectedBatch ? getBatchAvailableQuantity(selectedBatch) : regularStockQuantity
                                        const selectedSourceReservedQuantity = selectedBatch
                                            ? getBatchReservedQuantity(selectedBatch)
                                            : stockSourceAvailabilityByPosition.get(`${item.productId}:${item.storageId}`)?.regularReservedQuantity ?? 0
                                        const hasSourceReservationData = stockSourceAvailabilityByPosition.has(`${item.productId}:${item.storageId}`)
                                        const selectedSourceExceeded = Boolean(item.productId && item.storageId && inventoryQuantity > selectedSourceQuantity)
                                            && (hasSourceReservationData || !hasRemoteStockAuthority)
                                        const warehouseAvailable = warehouseAvailability.error
                                            ? undefined
                                            : availableByPosition.get(stockPositionKey(item))
                                        const canOpenProductsView = Boolean(item.storageId)
                                            && !(priceBooksEnabled && (!isPriceBookCatalogReady || !selectedCustomer))

                                        return (
                                            <div
                                                key={item.clientId}
                                                className={cn(
                                                    'relative grid gap-4 rounded-2xl border bg-background p-4 transition-all duration-700 sm:grid-cols-2 lg:grid-cols-[repeat(24,minmax(0,1fr))]',
                                                    (isSellingAtLoss || minimumPriceViolation) && 'border-destructive bg-destructive/5',
                                                    item.clientId === highlightedNewItemId && 'border-primary ring-2 ring-primary/60 bg-primary/5'
                                                )}
                                            >
                                                <span className="absolute -top-2 start-3 z-10 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-semibold text-primary-foreground">
                                                    {item.seq}
                                                </span>
                                                <div
                                                    className={cn(
                                                        'min-w-0 space-y-2 sm:col-span-2',
                                                        canUseFreeBonus ? 'lg:col-span-6' : 'lg:col-span-7'
                                                    )}
                                                    data-demo-product-linked={item.productId ? 'true' : 'false'}
                                                >
                                                    <Label className="flex min-w-0 items-center gap-2" >
                                                        <span className="truncate">{t('orders.form.selectProduct', { defaultValue: 'Select Product' })}</span>
                                                        {item.productId ? (
                                                            selectedBatch ? (
                                                                <TooltipProvider delayDuration={150}>
                                                                    <Tooltip>
                                                                        <TooltipTrigger asChild>
                                                                            <span tabIndex={0} className="inline-flex max-w-40 cursor-help items-center gap-1 rounded-full bg-green-500/10 px-2 py-0.5 text-[11px] font-medium text-green-600 outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-green-400">
                                                                                <Check className="h-3 w-3 shrink-0" />
                                                                                <span className="truncate">{selectedBatch.batchNumber}</span>
                                                                            </span>
                                                                        </TooltipTrigger>
                                                                        <TooltipContent side="top" align="start" className="max-w-xs break-words text-xs">
                                                                            {t('orders.form.batch', { defaultValue: 'Batch' })}: {selectedBatch.batchNumber}
                                                                        </TooltipContent>
                                                                    </Tooltip>
                                                                </TooltipProvider>
                                                            ) : (
                                                                <span className="inline-flex max-w-28 items-center gap-1 rounded-full bg-green-500/10 px-2 py-0.5 text-[11px] font-medium text-green-600 dark:text-green-400">
                                                                    <Check className="h-3 w-3 shrink-0" />
                                                                    <span className="truncate">{t('orders.form.productStock', { defaultValue: 'Product stock' })}</span>
                                                                </span>
                                                            )
                                                        ) : null}
                                                    </Label>
                                                    <div className="flex min-w-0 items-center">
                                                        {canOpenProductsView ? (
                                                            <ProductsViewModalTrigger
                                                                label={t('products.title', { defaultValue: 'Browse products' })}
                                                            onClick={() => setProductsViewItemId(item.clientId)}
                                                            />
                                                        ) : null}
                                                        <ProductAutocompleteInput
                                                            className="min-w-0 flex-1"
                                                            inputClassName={canOpenProductsView ? 'rounded-s-none' : undefined}
                                                            value={item.productSearch}
                                                            onChange={(value) => updateItem(item.clientId, { productSearch: value, productId: '' })}
                                                            onSelectProduct={(product) => selectProductForItem(item.clientId, product)}

                                                            disabled={priceBooksEnabled && (!isPriceBookCatalogReady || !selectedCustomer)}
                                                            placeholder={priceBooksEnabled && !selectedCustomer
                                                                ? t('priceBooks.selectPartnerFirst', { defaultValue: 'Select a business partner first' })
                                                                : priceBooksEnabled && priceBookCatalogError
                                                                    ? t('priceBooks.loadingErrorShort', { defaultValue: 'Price Books unavailable - retrying...' })
                                                                    : t('orders.form.selectProduct', { defaultValue: 'Select Product' })}
                                                            hasSelection={!!item.productId}
                                                            showLinkedIndicator={false}
                                                            storageScopeId={item.storageId}
                                                            requirePositiveStock={item.storageId !== SERVICES_VIRTUAL_STORAGE_ID}
                                                            isProductAvailable={(product) => getSalesProductOptions(item.storageId, item.productId)
                                                                .some((candidate) => candidate.id === product.id)}
                                                            storageMissing={!item.storageId}
                                                            storageMissingLabel={t('orders.form.selectStorage', { defaultValue: 'Select Storage' })}
                                                            onStorageMissingClick={() => handleStorageMissing(item.clientId)}
                                                        />
                                                    </div>
                                                    {product && !isService(product) && (
                                                        <div className="min-w-0">
                                                            <StockReservationInfo workspaceId={workspaceId} productId={item.productId} storageId={item.storageId || sourceStorageId} sellingUnit={selectedUnitOption ? { ...selectedUnitOption, unitCode: item.unitRef.startsWith('custom:') ? item.unitNameSnapshot || selectedUnitOption.unitCode : selectedUnitOption.unitCode, baseUnitCode: item.baseUnitRef.startsWith('custom:') ? item.baseUnitNameSnapshot || selectedUnitOption.baseUnitCode : selectedUnitOption.baseUnitCode } : undefined} hideWhenUnreserved />
                                                        </div>
                                                    )}
                                                    {item.productId && item.storageId && !isService(product) ? (
                                                        <div className="space-y-1.5 pt-1">
                                                            <Label className="text-xs">{t('orders.form.stockSource', { defaultValue: 'Stock source' })}</Label>
                                                            <Select value={batchSelectionValue} onValueChange={(value) => updateItem(item.clientId, { batchId: value })}>
                                                                <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
                                                                <SelectContent>
                                                                    <SelectItem value={PRODUCT_STOCK_SELECTION} disabled={regularStockQuantity <= 0 && lineBatches.length > 0}>
                                                                         {t('orders.form.productStock', { defaultValue: 'Product stock' })} · {formatProductAvailability(item.productId, regularStockQuantity)} {t('orders.form.available', { defaultValue: 'available' })}
                                                                        {selectedSourceReservedQuantity > 0 && !selectedBatch ? ` · ${t('stockReservations.reservedQuantity', { quantity: formatProductAvailability(item.productId, selectedSourceReservedQuantity) })}` : ''}
                                                                    </SelectItem>
                                                                    {lineBatches.map((batch) => (
                                                                        <SelectItem key={batch.id} value={batch.id} disabled={getBatchAvailableQuantity(batch) <= 0 && batchSelectionValue !== batch.id}>
                                                                             {t('orders.form.batch', { defaultValue: 'Batch' })} {batch.batchNumber} · {formatProductAvailability(item.productId, getBatchAvailableQuantity(batch))} {t('orders.form.available', { defaultValue: 'available' })}
                                                                            {getBatchReservedQuantity(batch) > 0 ? ` · ${t('stockReservations.reservedQuantity', { quantity: formatProductAvailability(item.productId, getBatchReservedQuantity(batch)) })}` : ''}
                                                                            {' · '}{formatCurrency(
                                                                                convertCurrencyAmountWithLiveRates(batch.price, batch.currency, currency, liveRates),
                                                                                currency,
                                                                                features.iqd_display_preference
                                                                            )}
                                                                        </SelectItem>
                                                                    ))}
                                                                </SelectContent>
                                                            </Select>
                                                            <p className={cn('text-xs', selectedSourceExceeded ? 'text-destructive' : 'text-muted-foreground')}>
                                                                {selectedBatch
                                                                     ? `${t('orders.form.batch', { defaultValue: 'Batch' })} ${selectedBatch.batchNumber}: ${formatProductAvailability(item.productId, selectedSourceQuantity)} ${t('orders.form.available', { defaultValue: 'available' })}${selectedSourceReservedQuantity > 0 ? ` · ${t('stockReservations.reservedQuantity', { quantity: formatProductAvailability(item.productId, selectedSourceReservedQuantity) })}` : ''}`
                                                                     : `${t('orders.form.productStock', { defaultValue: 'Product stock' })}: ${formatProductAvailability(item.productId, regularStockQuantity)} ${t('orders.form.available', { defaultValue: 'available' })}${selectedSourceReservedQuantity > 0 ? ` · ${t('stockReservations.reservedQuantity', { quantity: formatProductAvailability(item.productId, selectedSourceReservedQuantity) })}` : ''}`}
                                                                {selectedSourceExceeded ? ` — ${t('orders.form.errors.batchQuantityExceeded', {
                                                                    productName: product?.name || '',
                                                                    defaultValue: 'Selected source does not have enough stock.'
                                                                })}` : ''}
                                                            </p>
                                                        </div>
                                                    ) : null}
                                                </div>
                                                {isService(product) ? (
                                                    <div className={cn(
                                                        'min-w-0 space-y-2',
                                                        canUseFreeBonus ? 'lg:col-span-4' : 'lg:col-span-5'
                                                    )}>
                                                        <Label>{t('services.title', { defaultValue: 'Services' })}</Label>
                                                        <p className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground">
                                                            {t('services.noInventory', { defaultValue: 'Service sale — no stock or storage movement.' })}
                                                        </p>
                                                    </div>
                                                ) : (
                                                    <div
                                                        id={`sales-storage-${item.clientId}`}
                                                        className={cn(
                                                            'min-w-0 space-y-2',
                                                            canUseFreeBonus ? 'lg:col-span-4' : 'lg:col-span-5',
                                                            highlightedStorageItemId === item.clientId && 'animate-pulse'
                                                        )}
                                                    >
                                                        <Label className={cn(highlightedStorageItemId === item.clientId && 'text-destructive font-bold')}>{t('orders.form.selectStorage', { defaultValue: 'Select Storage' })}</Label>
                                                        <Select value={item.storageId} onValueChange={(value) => { setHighlightedStorageItemId(null); updateItem(item.clientId, { storageId: value }) }}>
                                                            <SelectTrigger className={cn('w-full min-w-0', highlightedStorageItemId === item.clientId && 'ring-2 ring-destructive')}><SelectValue placeholder={t('orders.form.selectStorage', { defaultValue: 'Select Storage' })} /></SelectTrigger>
                                                            <SelectContent>
                                                                {storages.map((storage) => (
                                                                    <SelectItem key={storage.id} value={storage.id}>
                                                                        {storage.isSystem ? (t(`storages.${storage.name.toLowerCase()}`) || storage.name) : storage.name}
                                                                    </SelectItem>
                                                                ))}
                                                                {hasFeature('services') && (
                                                                    <SelectItem value={SERVICES_VIRTUAL_STORAGE_ID}>
                                                                        {t('services.title', { defaultValue: 'Services' })}
                                                                    </SelectItem>
                                                                )}
                                                            </SelectContent>
                                                        </Select>
                                                        <p className="break-words text-xs text-muted-foreground" role="status">
                                                            {!item.storageId || !item.productId
                                                                ? t('orders.form.chooseSourceStorageForLine', { defaultValue: 'Choose a source storage for this line.' })
                                                                : warehouseAvailable !== undefined
                                                                    ? t('orders.form.availableQuantity', { quantity: formatProductAvailability(item.productId, warehouseAvailable) })
                                                                    : t(warehouseAvailability.isLoading ? 'stockReservations.checking' : 'stockReservations.loadFailed')}
                                                        </p>
                                                    </div>
                                                )}
                                                <div className="min-w-0 space-y-2 lg:col-span-5">
                                                    <Label>
                                                        {hasAdditionalUoms
                                                            ? t('orders.form.quantityAndUnit', { defaultValue: 'Quantity and unit' })
                                                            : t('common.quantity', { defaultValue: 'Quantity' })} *
                                                    </Label>
                                                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                                                        <Input
                                                            className="min-w-20 flex-1 basis-20"
                                                            type="number"
                                                            min={(isService(product) || selectedUnitOption?.isDynamic) ? ORDER_DECIMAL_STEP : '1'}
                                                            step={(isService(product) || selectedUnitOption?.isDynamic) ? ORDER_DECIMAL_STEP : '1'}
                                                            value={item.quantity}
                                                            onChange={(event) => updateItem(item.clientId, { quantity: event.target.value })}
                                                            placeholder={t('common.quantity', { defaultValue: 'Quantity' })}
                                                        />
                                                        {hasAdditionalUoms ? (
                                                            <Select value={item.unitRef} onValueChange={(value) => updateItem(item.clientId, { unitRef: value })}>
                                                                <SelectTrigger className="min-w-28 flex-1 basis-28" aria-label={t('orders.form.unit', { defaultValue: 'Unit' })}>
                                                                    <SelectValue placeholder={t('orders.form.selectUnit', { defaultValue: 'Select unit' })} />
                                                                </SelectTrigger>
                                                                <SelectContent>
                                                                    {itemUnitOptions.map((option) => (
                                                                        <SelectItem key={option.unitRef} value={option.unitRef}>
                                                                            {getUnitLabel(option.unitCode)}
                                                                        </SelectItem>
                                                                    ))}
                                                                </SelectContent>
                                                            </Select>
                                                        ) : selectedUnitCode ? (
                                                            <Badge variant="outline" className="max-w-full shrink-0 truncate">{getUnitLabel(selectedUnitCode)}</Badge>
                                                        ) : null}
                                                    </div>
                                                </div>
                                                {canUseFreeBonus ? (
                                                    <div className="min-w-0 space-y-2 lg:col-span-3">
                                                        <Label>{t('orders.form.freeBonus', { defaultValue: 'Free Bonus' })}</Label>
                                                        <div className="min-w-0 space-y-1.5">
                                                            <Input
                                                                className="w-full min-w-0"
                                                                type="number"
                                                                min="0"
                                                                step={selectedUnitOption?.isDynamic ? ORDER_DECIMAL_STEP : '1'}
                                                                value={item.freeBonusQuantity}
                                                                onChange={(event) => updateItem(item.clientId, { freeBonusQuantity: event.target.value })}
                                                                placeholder="0"
                                                            />
                                                            {freeBonusDisplayUnit && <span className="block truncate text-xs text-muted-foreground">{t(`products.units.${freeBonusDisplayUnit}`, freeBonusDisplayUnit)}</span>}
                                                        </div>
                                                        {isAccessKeyHeld && !hasAdditionalUoms ? (
                                                            <FreeBonusUnitSelect
                                                                value={item.freeBonusUnit}
                                                                productUnit={product?.unit}
                                                                units={unitOptions}
                                                                onValueChange={(value) => updateItem(item.clientId, { freeBonusUnit: value })}
                                                            />
                                                        ) : null}
                                                    </div>
                                                ) : null}
                                                <div
                                                    className={cn(
                                                        'min-w-0 space-y-2',
                                                        canUseFreeBonus ? 'lg:col-span-4' : 'lg:col-span-5'
                                                    )}
                                                >
                                                    <Label>{t('common.sellingPrice', { defaultValue: 'Selling Price' })}</Label>
                                                    <Input
                                                        className={cn(
                                                            'w-full min-w-0',
                                                            minimumPriceViolation && 'border-destructive bg-destructive/5 text-destructive focus-visible:ring-destructive/25'
                                                        )}
                                                        disabled={isSellingPriceReadOnly}
                                                        value={formatNumericInput(item.unitPrice)}
                                                        onChange={(event) => updateItem(item.clientId, { unitPrice: sanitizeNumericInput(event.target.value, { allowDecimal: true, maxFractionDigits: 3 }) })}
                                                        placeholder={t('common.sellingPrice', { defaultValue: 'Selling Price' })}
                                                        aria-invalid={Boolean(minimumPriceViolation)}
                                                    />
                                                    {minimumPriceViolation ? (
                                                        <p role="alert" className="flex items-start gap-1.5 text-xs font-semibold text-destructive">
                                                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                                            <span>{minimumPriceViolation.currencyUnavailable
                                                                ? t('products.minimumSellingPrice.currencyUnavailable', { productName: minimumPriceViolation.product.name })
                                                                : t('products.minimumSellingPrice.orderLineViolation', {
                                                                    minimumPrice: formatCurrency(minimumPriceViolation.minimumPrice, minimumPriceViolation.currency, features.iqd_display_preference)
                                                                })}</span>
                                                        </p>
                                                    ) : null}
                                                    {!hideCosts && isSellingAtLoss ? (
                                                        <div role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
                                                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                                            <span>
                                                                {t('orders.form.sellingBelowCost', { defaultValue: 'Selling below cost' })}
                                                                <br />
                                                                {t('orders.form.costPrice', { defaultValue: 'Cost Price' })}: {formatCurrency(costPrice, currency, features.iqd_display_preference)}
                                                            </span>
                                                        </div>
                                                    ) : null}
                                                </div>
                                                <div className="flex min-w-0 items-start justify-end gap-0 sm:col-span-2 lg:col-span-2 lg:justify-center">
                                                    <OrderLineItemNoteDialog
                                                        note={item.note}
                                                        onSave={(note) => updateItem(item.clientId, { note })}
                                                        labels={{
                                                            trigger: t('orders.form.lineItemNote', { defaultValue: 'Line item note' }),
                                                            title: t('orders.form.lineItemNote', { defaultValue: 'Line item note' }),
                                                            description: t('orders.form.lineItemNoteDescription', { defaultValue: 'Add a note that will be saved with this line item.' }),
                                                            field: t('common.note', { defaultValue: 'Note' }),
                                                            save: t('common.save', { defaultValue: 'Save' }),
                                                            cancel: t('common.cancel', { defaultValue: 'Cancel' })
                                                        }}
                                                    />
                                                    <Button type="button" variant="ghost" size="icon" className="text-destructive" onClick={() => setItems((current) => removeSalesOrderLineDraft(current, item.clientId))}>
                                                        <Trash2 className="h-4 w-4" />
                                                    </Button>
                                                </div>
                                                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground sm:col-span-2 lg:col-span-full">
                                                    <span>{product?.sku ? `SKU: ${product.sku}` : '\u00A0'}</span>
                                                    <span className="ms-auto text-end">
                                                        {selectedUnitOption && (hasAdditionalUoms || (canUseFreeBonus && freeBonusQuantity > 0))
                                                            ? `${t('orders.form.inventoryQuantity', { defaultValue: 'Inventory Qty' })}: ${inventoryQuantity} ${getUnitLabel(selectedUnitOption.baseUnitCode)} - `
                                                            : ''}
                                                        {(t('orders.form.table.total', { defaultValue: 'Total' }))}: {formatCurrency(lineTotal, currency, features.iqd_display_preference)}
                                                    </span>
                                                </div>
                                            </div>
                                        )
                                    })}
                                </CardContent>
                            </Card>
                            </OrderEditorLoadingSection>
                        </PartnerRequiredSection>

                        <PartnerRequiredSection
                            locked={isCustomerSelectionRequired}
                            unlockLabel={t('orders.form.selectBusinessPartnerToUnlock', { defaultValue: 'Select a business partner to unlock this section.' })}
                            onLockedInteraction={highlightCustomerInformation}
                        >
                            <OrderEditorLoadingSection
                                state={orderDataLoad}
                                onRetry={orderEditorLiveData.retry}
                                onBack={onCancel}
                            >
                            <Card
                                className={cn(
                                    'transition-[border-color,background-color] duration-200',
                                    isCustomerSelectionRequired && 'border-destructive/70 bg-destructive/5'
                                )}
                            >
                                <CardHeader>
                                    <CardTitle>{t('orders.form.notes', { defaultValue: 'Notes' })}</CardTitle>
                                </CardHeader>
                                <CardContent>
                                    <Textarea
                                        rows={4}
                                        value={notes}
                                        onChange={(event) => setNotes(event.target.value)}
                                        placeholder={t('orders.form.notesPlaceholder', { defaultValue: 'Order notes, special instructions...' })}
                                    />
                                </CardContent>
                            </Card>
                            </OrderEditorLoadingSection>
                        </PartnerRequiredSection>
                    </div>

                    <div className="space-y-5">
                        <PartnerRequiredSection
                            locked={isCustomerSelectionRequired}
                            unlockLabel={t('orders.form.selectBusinessPartnerToUnlock', { defaultValue: 'Select a business partner to unlock this section.' })}
                            onLockedInteraction={highlightCustomerInformation}
                        >
                            <OrderEditorLoadingSection
                                state={orderDataLoad}
                                onRetry={orderEditorLiveData.retry}
                                onBack={onCancel}
                            >
                            <Card className={cn(
                                'transition-[border-color,background-color] duration-200',
                                isCustomerSelectionRequired && 'border-destructive/70 bg-destructive/5'
                            )}>
                                <CardHeader>
                                    <CardTitle>{t('orders.form.orderDetails', { defaultValue: 'Order Details' })}</CardTitle>
                                </CardHeader>
                                <CardContent className="space-y-4">
                                    <div className="grid gap-4 sm:grid-cols-2">
                                        <div className="space-y-2">
                                            <Label htmlFor="sales-delivery" className="flex items-center gap-2">
                                                <CalendarDays className="h-4 w-4 text-muted-foreground" />
                                                {t('orders.form.expectedDelivery', { defaultValue: 'Expected Delivery' })}
                                            </Label>
                                            <DateTimePicker
                                                id="sales-delivery"
                                                mode="date-time"
                                                date={parseLocalDateTimeValue(expectedDeliveryDate)}
                                                setDate={(value) => setExpectedDeliveryDate(value ? formatLocalDateTimeValue(value) : '')}
                                                placeholder={t('orders.form.expectedDelivery', { defaultValue: 'Expected Delivery' })}
                                            />
                                        </div>
                                        {canEditOrderCreation ? (
                                            <div className="space-y-2">
                                                <Label htmlFor="sales-order-creation" className="flex items-center gap-2">
                                                    <CalendarDays className="h-4 w-4 text-muted-foreground" />
                                                    {t('orders.form.orderCreation', { defaultValue: 'Order Creation' })}
                                                </Label>
                                                <DateTimePicker
                                                    id="sales-order-creation"
                                                    mode="date-time"
                                                    date={parseLocalDateTimeValue(orderCreationDate)}
                                                    open={isOrderCreationPickerOpen}
                                                    onOpenChange={setIsOrderCreationPickerOpen}
                                                    setDate={(value) => {
                                                        if (value) setOrderCreationDate(value.toISOString())
                                                    }}
                                                    placeholder={t('orders.form.orderCreation', { defaultValue: 'Order Creation' })}
                                                />
                                            </div>
                                        ) : null}
                                        <div className="space-y-2">
                                            <CurrencySelector
                                                value={currency}
                                                onChange={changeOrderCurrency}
                                                label={t('orders.form.currency', { defaultValue: 'Currency' })}
                                                iqdDisplayPreference={features.iqd_display_preference}
                                                allowedCurrencies={Array.from(new Set([features.default_currency, ...features.allowed_currencies])) as CurrencyCode[]}
                                                disabled={isSaving || isFinancedPendingUnpaidOrderEdit}
                                            />
                                        </div>
                                    </div>
                                    <div className="space-y-2">
                                        <Label htmlFor="sales-payment" className="flex items-center gap-2">
                                            <CreditCard className="h-4 w-4 text-muted-foreground" />
                                            {t('pos.paymentMethod', { defaultValue: 'Payment Method' })}
                                            <span className="text-destructive">*</span>
                                        </Label>
                                        <PaymentMethodSelect
                                            id="sales-payment"
                                            value={paymentMethod as PaymentMethodOption}
                                            onValueChange={(value) => {
                                                setPaymentMethod(value)
                                                if (value === 'loan' || value === 'installments') setIsPaid(false)
                                            }}
                                            onLinkedPaymentAccountSelect={(account) => {
                                                setInitialPaymentAccountId(account.id)
                                                setInitialPaymentAccountNameSnapshot(account.name)
                                            }}
                                            workspaceId={workspaceId}
                                            methods={salesOrderPaymentMethods}
                                            disabled={isSaving || isFinancedPendingUnpaidOrderEdit || salesOrderHidePermissions.isLoading || salesOrderPaymentMethods.length === 0}
                                            unavailableValueLabel={salesOrderHidePermissions.isLoading
                                                ? t('members.permissions.salesOrderPermissionsLoading', { defaultValue: 'Sales Order permissions are still loading.' })
                                                : t('members.permissions.currentSalesOrderMethodRestricted', {
                                                    method: getPaymentMethodLabel(paymentMethod as PaymentMethodOption, t),
                                                    defaultValue: '{{method}} is hidden for this member. Choose an allowed method.'
                                                })}
                                            onOptionPointerDown={(event, method) => {
                                                if (!(event.shiftKey || isAccessKeyHeld) || isMobile()) return
                                                if (prioritizedMethod === method) {
                                                    setPrioritizedPaymentMethod(null)
                                                    setPrioritizedMethod(null)
                                                    setPaymentMethod('cash')
                                                    return
                                                }
                                                setPrioritizedPaymentMethod(method)
                                                setPrioritizedMethod(method)
                                            }}
                                            renderOptionEnd={(method) => prioritizedMethod === method
                                                ? <Star className="ml-2 inline h-3 w-3 fill-yellow-400" />
                                                : null}
                                        />
                                        {salesOrderHidePermissions.isLoading ? (
                                            <p role="status" className="text-xs text-muted-foreground">
                                                {t('members.permissions.salesOrderPermissionsLoading', { defaultValue: 'Sales Order permissions are still loading.' })}
                                            </p>
                                        ) : salesOrderPaymentMethods.length === 0 ? (
                                            <p role="alert" className="text-xs text-destructive">
                                                {t('members.permissions.noSalesOrderPaymentMethodsAllowed', { defaultValue: 'No Sales Order payment methods are currently allowed. Ask an administrator to update your permissions.' })}
                                            </p>
                                        ) : salesOrderHidePermissions.isPaymentMethodRestricted(paymentMethod) ? (
                                            <p role="alert" className="text-xs text-destructive">
                                                {t('members.permissions.currentSalesOrderMethodRestricted', {
                                                    method: getPaymentMethodLabel(paymentMethod as PaymentMethodOption, t),
                                                    defaultValue: '{{method}} is hidden for this member. Choose an allowed method.'
                                                })}
                                            </p>
                                        ) : null}
                                        {(isPaid || (isFinanced && initialPayment > 0)) ? (
                                            <PaymentAccountSelector
                                                workspaceId={workspaceId}
                                                value={initialPaymentAccountId}
                                                onValueChange={(account) => {
                                                    setInitialPaymentAccountId(account?.id ?? null)
                                                    setInitialPaymentAccountNameSnapshot(account?.name ?? null)
                                                }}
                                                cashDrawerOnly={paymentMethod === 'cash'}
                                            />
                                        ) : null}
                                    </div>
                                    {!isFinanced ? <div className="flex items-center justify-between rounded-2xl border bg-muted/20 px-4 py-3">
                                        <div>
                                            <div className="text-sm font-medium">{t('orders.form.paidOnSave', { defaultValue: 'Paid on save' })}</div>
                                            <div className="text-xs text-muted-foreground">{t('orders.form.paidOnSaveDescription', { defaultValue: 'Mark the order as already settled.' })}</div>
                                        </div>
                                        <Switch
                                            checked={isPaid}
                                            onCheckedChange={setIsPaid}
                                        />
                                    </div> : null}
                                    {canPaySalesAgentCommissions ? (
                                        <div className="space-y-3 rounded-2xl border border-violet-500/20 bg-violet-500/[0.03] p-4">
                                            <div className="flex items-center justify-between gap-4">
                                                <div>
                                                    <div className="text-sm font-medium">
                                                        {t('salesAgentCommissions.payCommissionOnSave')}
                                                    </div>
                                                    <div className="text-xs text-muted-foreground">
                                                        {t('salesAgentCommissions.payCommissionOnSaveDescription')}
                                                    </div>
                                                </div>
                                                <Switch
                                                    checked={paidCommissionOnSave}
                                                    onCheckedChange={setPaidCommissionOnSave}
                                                    disabled={isSaving}
                                                />
                                            </div>
                                            {paidCommissionOnSave ? <PaymentAccountSelector
                                                workspaceId={workspaceId}
                                                value={commissionPaymentAccountId}
                                                onValueChange={(account) => {
                                                    setCommissionPaymentAccountId(account?.id ?? null)
                                                    setCommissionPaymentAccountNameSnapshot(account?.name ?? null)
                                                }}
                                                disabled={isSaving}
                                            /> : null}
                                        </div>
                                    ) : null}
                                    {isFinanced ? (
                                        <OrderFinancingTermsFields
                                            mode={isInstallmentBased ? 'installments' : 'loan'}
                                            idPrefix="sales"
                                            orderTotal={preview}
                                            currency={currency}
                                            iqdPreference={features.iqd_display_preference}
                                            initialPaymentAmount={initialPaymentAmount}
                                            onInitialPaymentAmountChange={setInitialPaymentAmount}
                                            firstDueDate={firstDueDate}
                                            onFirstDueDateChange={setFirstDueDate}
                                            installmentCount={installmentCount}
                                            onInstallmentCountChange={setInstallmentCount}
                                            installmentFrequency={installmentFrequency}
                                            onInstallmentFrequencyChange={setInstallmentFrequency}
                                            initialPaymentDisabled={isFinancedPendingUnpaidOrderEdit}
                                        />
                                    ) : null}
                                </CardContent>
                            </Card>
                            </OrderEditorLoadingSection>
                        </PartnerRequiredSection>

                        <PartnerRequiredSection
                            locked={isCustomerSelectionRequired}
                            unlockLabel={t('orders.form.selectBusinessPartnerToUnlock', { defaultValue: 'Select a business partner to unlock this section.' })}
                            onLockedInteraction={highlightCustomerInformation}
                        >
                            <OrderEditorLoadingSection
                                state={orderDataLoad}
                                onRetry={orderEditorLiveData.retry}
                                onBack={onCancel}
                            >
                            <Card
                                className={cn(
                                    'transition-[border-color,background-color] duration-200',
                                    isCustomerSelectionRequired && 'border-destructive/70 bg-destructive/5'
                                )}
                            >
                                <CardHeader className="flex-row items-center justify-between space-y-0">
                                    <CardTitle>{t('orders.form.commercials', { defaultValue: 'Commercials' })}</CardTitle>
                                    <div className="relative">
                                        <Button
                                            type="button"
                                            variant="outline"
                                            size="icon"
                                            className="h-10 w-10"
                                            onClick={() => setIsOrderAdjustmentsOpen(true)}
                                            aria-label={t('orders.adjustments.title', { defaultValue: 'Order Adjustments' })}
                                        >
                                            <NotebookPen className="h-4.5 w-4.5" />
                                        </Button>
                                        {orderAdjustments.length > 0 ? (
                                            <Badge className="absolute -right-2 -top-2 h-5 min-w-5 justify-center px-1 text-[10px]">
                                                {orderAdjustments.length}
                                            </Badge>
                                        ) : null}
                                    </div>
                                </CardHeader>
                                <CardContent className="space-y-4">
                                    <div className="grid gap-4 sm:grid-cols-2">
                                        <div className="space-y-2">
                                            <Label htmlFor="sales-discount">- {t('orders.form.discount', { defaultValue: 'Discount' })}</Label>
                                            <Input id="sales-discount" value={formatNumericInput(discount)} onChange={(event) => setDiscount(sanitizeNumericInput(event.target.value, { allowDecimal: true, maxFractionDigits: 3 }))} />
                                        </div>
                                        <div className="space-y-2">
                                            <Label htmlFor="sales-tax">+ {t('orders.form.tax', { defaultValue: 'Tax' })}</Label>
                                            <Input id="sales-tax" value={formatNumericInput(tax)} onChange={(event) => setTax(sanitizeNumericInput(event.target.value, { allowDecimal: true, maxFractionDigits: 3 }))} />
                                        </div>
                                    </div>
                                    <div className="rounded-2xl border bg-muted/30 p-4">
                                        <div className="flex items-center justify-between text-sm">
                                            <span>{t('orders.form.itemsConfigured', { defaultValue: 'Items configured' })}</span>
                                            <span className="font-semibold">{configuredItemsCount}</span>
                                        </div>
                                        <div className="mt-2 flex items-center justify-between text-sm">
                                            <span>{t('pos.paymentMethod', { defaultValue: 'Payment Method' })}</span>
                                            <span className="font-medium capitalize">{paymentMethod}</span>
                                        </div>
                                        <div className="mt-2 flex items-center justify-between text-sm">
                                            <span>{t('common.total', { defaultValue: 'Total' })}</span>
                                            <span className="text-xl font-black">{formatCurrency(preview, currency, features.iqd_display_preference)}</span>
                                        </div>
                                    </div>
                                </CardContent>
                            </Card>
                            </OrderEditorLoadingSection>
                        </PartnerRequiredSection>
                        {salesAgentCommissionsEnabled && productCommissionAgentIds.length > 0 ? (
                            <ProductCommissionPreview
                                workspaceId={workspaceId}
                                items={productCommissionPreviewItems}
                                agentIds={productCommissionAgentIds}
                                agents={productCommissionPreviewAgents}
                                currency={currency}
                                exchangeRates={adjustmentExchangeRates}
                                iqdPreference={features.iqd_display_preference}
                                commissionMode={commissionMode}
                                showTotal
                            />
                        ) : null}
                        {isExistingOrderReadOnly ? null : <Card className="border-border/60 shadow-sm">
                            <CardHeader className="space-y-1">
                                <CardTitle className="text-xl">{t('common.actions') || 'Actions'}</CardTitle>
                                <p className="text-sm text-muted-foreground">
                                    {t('orders.form.saveHint', { defaultValue: 'Review the order details, then save or cancel.' })}
                                </p>
                            </CardHeader>
                            <CardContent className="space-y-3">
                                <Button type="submit" className="h-12 w-full rounded-xl font-black" disabled={!canSubmit || isSaving || isOrderEditorBlocked || reservationGuard.blocked}>
                                    {isSaving
                                        ? (t('common.loading') || 'Loading...')
                                        : requiresApprovalRequest
                                            ? (editingOrderId
                                                ? t('orders.form.sendUpdateRequest', { defaultValue: 'Send Update Request' })
                                                : t('orders.form.sendRequest', { defaultValue: 'Send Request' }))
                                            : (editingOrderId ? (t('common.save') || 'Save') : (t('orders.form.saveOrder', { defaultValue: 'Save Order' })))}
                                </Button>
                                <Button type="button" variant="outline" className="h-12 w-full rounded-xl" onClick={onCancel} disabled={isSaving}>
                                    {t('common.cancel') || 'Cancel'}
                                </Button>
                            </CardContent>
                        </Card>}
                    </div>
                </div>
                </OrderEditorReadOnlyScope>
            </form>
            <OrderAdjustmentsDialog
                open={isOrderAdjustmentsOpen}
                onOpenChange={setIsOrderAdjustmentsOpen}
                adjustments={orderAdjustments}
                onAdjustmentsChange={setOrderAdjustments}
                orderCurrency={currency}
                exchangeRates={adjustmentExchangeRates}
                availableCurrencies={Array.from(new Set([features.default_currency, ...features.allowed_currencies])) as CurrencyCode[]}
                iqdDisplayPreference={features.iqd_display_preference}
            />
            <Dialog open={isLossWarningOpen} onOpenChange={setIsLossWarningOpen}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2 text-destructive">
                            <AlertTriangle className="h-5 w-5" />
                            {t('orders.form.lossWarningTitle', { defaultValue: 'Items selling below cost' })}
                        </DialogTitle>
                        <DialogDescription>
                            {t('orders.form.lossWarningDescription', {
                                count: lossMakingItems.length,
                                defaultValue: 'This order has {{count}} item(s) selling below cost. Do you want to continue?'
                            })}
                        </DialogDescription>
                    </DialogHeader>
                    <div className="max-h-48 space-y-2 overflow-y-auto rounded-xl border border-destructive/20 bg-destructive/5 p-3">
                        {lossMakingItems.map((item) => (
                            <div key={`${item.clientId}-${item.productName}`} className="flex items-center justify-between gap-3 text-sm">
                                <span className="min-w-0 truncate font-medium">{item.productName}</span>
                                <span className="shrink-0 text-xs text-muted-foreground">
                                    {t('common.sellingPrice', { defaultValue: 'Selling Price' })}: {formatCurrency(item.sellingPrice, currency, features.iqd_display_preference)}
                                    <br />
                                    {t('orders.form.costPrice', { defaultValue: 'Cost Price' })}: {formatCurrency(item.costPrice, currency, features.iqd_display_preference)}
                                </span>
                            </div>
                        ))}
                    </div>
                    <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                        <Button type="button" variant="outline" onClick={() => setIsLossWarningOpen(false)}>
                            {t('common.cancel', { defaultValue: 'Cancel' })}
                        </Button>
                        <Button
                            type="button"
                            variant="destructive"
                            onClick={() => {
                                setIsLossWarningOpen(false)
                                void submitOrder(true)
                            }}
                            disabled={isSaving}
                        >
                            {t('common.continue', { defaultValue: 'Continue' })}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
            <ProductsViewModal
                open={productsViewItemId !== null}
                onOpenChange={(open) => {
                    if (!open) setProductsViewItemId(null)
                }}
                products={products}
                storages={storageOptionsForModal}
                initialStorageId={productsViewItemId === null
                    ? ''
                    : (items.find((item) => item.clientId === productsViewItemId)?.storageId || sourceStorageId)}
                filterProducts={(_, storageId) => getSalesProductOptions(
                    storageId,
                    productsViewItemId === null
                        ? ''
                        : (items.find((item) => item.clientId === productsViewItemId)?.productId || '')
                )}
                getStorageLabel={(storage) => storage.isSystem
                    ? (t(`storages.${storage.name.toLowerCase()}`) || storage.name)
                    : storage.name}
                getProductMeta={(product, storageId) => isService(product)
                    ? null
                    : t('orders.form.availableQuantity', {
                        quantity: getAvailableQuantity(product.id, storageId),
                        defaultValue: `Available: ${getAvailableQuantity(product.id, storageId)}`
                    })}
                getProductStockOption={(product, storageId) => {
                    const quantity = getRegularStockQuantity(product.id, storageId)
                    if (quantity <= 0) return null

                    return {
                        label: t('orders.form.productStock', { defaultValue: 'Product stock' }),
                        description: `${quantity} ${t('orders.form.available', { defaultValue: 'available' })}`
                    }
                }}
                getBatchOptions={(product, storageId) => getBatchesForPosition(product.id, storageId).map((batch) => ({
                    id: batch.id,
                    label: `${t('orders.form.batch', { defaultValue: 'Batch' })} ${batch.batchNumber}`,
                    description: `${batch.quantity} ${t('orders.form.available', { defaultValue: 'available' })}${batch.expiryDate ? ` · ${batch.expiryDate}` : ''}`
                }))}
                labels={{
                    title: t('products.title', { defaultValue: 'Products' }),
                    description: t('orders.form.selectProduct', { defaultValue: 'Select a product for this line item.' }),
                    searchLabel: t('common.search', { defaultValue: 'Search' }),
                    searchPlaceholder: t('products.searchPlaceholder', { defaultValue: 'Search products...' }),
                    storageLabel: t('orders.form.selectStorage', { defaultValue: 'Select Storage' }),
                    storagePlaceholder: t('orders.form.selectStorage', { defaultValue: 'Select Storage' }),
                    noProductsLabel: t('inventoryTransfer.noProducts', { defaultValue: 'No products in this storage.' }),
                    noResultsLabel: t('inventoryTransfer.noMatchingProducts', { defaultValue: 'No products match your search.' }),
                    selectSourceLabel: t('orders.form.stockSource', { defaultValue: 'Select stock source' })
                }}
                onSelectProduct={(product, storageId, batchId) => {
                    if (productsViewItemId === null) return
                    setHighlightedStorageItemId(null)
                    updateItem(productsViewItemId, {
                        productId: product.id,
                        productSearch: product.name,
                        storageId: isService(product) ? SERVICES_VIRTUAL_STORAGE_ID : storageId,
                        batchId: isService(product) ? '' : batchId
                    })
                    setProductsViewItemId(null)
                }}
            />
            <SettlementDialog
                open={commissionSettlementQueue.length > 0}
                onOpenChange={(open) => {
                    if (!open && !isSubmittingCommissionSettlement) closeCommissionSettlement()
                }}
                obligation={commissionSettlementQueue[0] || null}
                initialPaymentAccountId={commissionPaymentAccountId}
                initialPaymentAccountNameSnapshot={commissionPaymentAccountNameSnapshot}
                isSubmitting={isSubmittingCommissionSettlement}
                onSubmit={recordCommissionSettlement}
            />
        </div>
    )
}
