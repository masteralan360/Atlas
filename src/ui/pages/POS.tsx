import { useLocalProductMatches } from '@/local-db/productSelectionSqlite'
import { useStockAvailability, useStockDemandGuard } from '@/local-db/stockReservations'
import { usePosStockRealtime } from '@/local-db/posStockRealtime'
import { StockReservationInfo, StockDemandNotice, SellableStockQuantity } from '@/ui/components/inventory/StockReservationInfo'
import { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense, type MouseEvent as ReactMouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { useAuth } from '@/auth'
import {
    calculateStockBatchUnitCost,
    calculateStockBatchSourceAvailability,
    getStockBatchSalePlans,
    getStockBatchSalePlansForWorkspace,
    useStockBatchSourceAvailability,
    getPrimaryStorageFromList,
    useBatchAwareInventoryProducts,
    useHybridProductDataConsumer,
    useProductSelectionAccess,
    useDiscountPriceResolver,
    useCategories,
    useWorkspaceProductBarcodes,
    useStorages,
    createActivityTransaction,
    createQuickSalesOrder,
    isOrderFinancingMethod,
    updateActivityTransactionNotes,
    useActivityCatalog,
    usePriceBookCatalogState,
    usePriceBookUomPrices,
    useProductUoms,
    useUnits,
    usePaymentAccounts,
    useProducts,
    toUISaleFromActivityTransaction,
    type BatchAwareInventoryProduct,
    type Category,
    type CurrencyCode,
    type ExchangeRateSnapshot,
    type InventoryProduct,
    type PriceBook,
    type ActivityTransaction,
    type ActivityTransactionLine,
    type PaymentAccount,
    type SalesOrder,
    type SalesOrderItem,
    type ProductUom,
    type StockBatch,
    type StockBatchSourcePositionAvailability
} from '@/local-db'
import { ACTIVITIES_VIRTUAL_STORAGE_ID, isService, SERVICES_VIRTUAL_STORAGE_ID } from '@/lib/catalogItem'
import { getProductCategoryIds } from '@/local-db/productCategories'
import { getPersistedSalesOrderItemStorageId } from '@/lib/salesOrderLineStorage'
import { isBelowMinimumSellingPrice } from '@/lib/minimumSellingPrice'
import { isPosPaymentTypeAllowed, getPosCheckoutRoute, shouldShowPosLoanPaymentOption, type PosPaymentType } from '@/lib/posPaymentPolicy'
import { createPosServiceNameMetadata, formatPosServiceName, normalizePosServiceNameSuffix } from '@/lib/posServiceName'
import {
    canOfferMobileFreeOnlyOrderHold,
    canAddPosCartItemFromStorage,
    canSetPosPaidQuantity,
    convertPosPrice,
    getCartBasePrice,
    getCartEffectivePrice,
    getPosCartItemCurrency,
    shouldShowPosCartStorageLabels,
    hasPosOrderFreeBonus,
    isFreeOnlyPosQuickOrder,
    restorePosCart,
    shouldRemovePosCartItem,
    snapshotPosCart,
    applyPosBulkDiscount,
    hasPosConversionRate
} from '@/lib/posCart'
import { getActiveProductUoms, getCartInventoryQuantity, getUomDescriptors, indexProductUomsByProduct, inventoryQuantityToSellingAvailability } from '@/lib/productUoms'
import { commitPosCheckout, PosCheckoutError, loadPosCurrencyConversionPolicy } from '@/local-db/posCheckout'
import { PosCheckoutAttempt, PosCheckoutPendingError } from '@/lib/posCheckoutAttempt'
import { runCrudOperation, type CrudTraceHandle } from '@/dev/crud-debugger/trace'
import { formatCurrency, generateId, cn } from '@/lib/utils'
import { roundOrderValue } from '@/lib/orderPrecision'
import { CartItem } from '@/types'
import { useWorkspace } from '@/workspace/WorkspaceContext'
import { type WorkspaceFeatures } from '@/workspace'
import { useHideCosts, useWorkspacePermissions } from '@/permissions'
import { useExchangeRate } from '@/context/ExchangeRateContext'
import {
    BARCODE_SCANNER_ACTIVE_FAST_KEY_COUNT,
    BARCODE_SCANNER_AUTO_COMMIT_DELAY_MS,
    BARCODE_SCANNER_ACTIVE_KEY_GRACE_MS,
    BARCODE_SCANNER_BLUETOOTH_ACTIVE_KEY_GRACE_MS,
    BARCODE_SCANNER_BLUETOOTH_AUTO_COMMIT_DELAY_MS,
    BARCODE_SCANNER_BLUETOOTH_FAST_KEY_THRESHOLD_MS,
    BARCODE_SCANNER_BLUETOOTH_STALE_RESET_MS,
    BARCODE_SCANNER_FAST_KEY_THRESHOLD_MS,
    BARCODE_SCANNER_MIN_SCAN_LENGTH,
    BARCODE_SCANNER_STALE_RESET_MS,
    classifyBarcodeScannerKeyTiming,
    createBarcodeScannerCodeIndex,
    getBarcodeScannerEventKey,
    hasBarcodeScannerKnownPrefix,
    isBarcodeScannerIgnoredKey,
    isBarcodeScannerTerminatorKey,
    normalizeBarcodeScannerText,
    shouldCommitBarcodeScannerValue
} from '@/lib/barcodeScanner'
import { findPosBarcodeCandidates, getPosBarcodeLookupProducts } from '@/lib/posCatalogBarcodeLookup'
import { ExchangeRateResult } from '@/lib/exchangeRate'
import { buildCheckoutRatesSnapshot, buildExchangeRateSnapshot, getPrimaryCheckoutRate } from '@/lib/currencyRates'
import { buildOrderExchangeRatesSnapshot } from '@/lib/orderCurrency'
import { exchangeSnapshotsToPayloads } from '@/lib/salesExchange'
import type { ResolvedActiveDiscount } from '@/lib/discounts'
import { Input } from '@/ui/components/input'
import {
  Button,
  AppDialog,
  AppDialogBody,
  AppDialogContent,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
  CurrencySelector,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogTrigger,
  DialogClose,
  useToast,
  Label,
  Textarea,
  Switch,
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '@/ui/components'
import { UiAccessGate } from '@/context/UiAccessContext'
import {
    Search,
    ShoppingCart,
    Plus,
    Minus,
    Zap,
    Loader2,
    Barcode,
    Camera,
    ScanBarcode,
    ScanLine,
    Trash2,
    TrendingUp,
    Menu,
    Pencil,
    Coins,
    RefreshCw,
    X,
    Archive,
    ChevronRight,
    ChevronUp,
    ChevronDown,
    Warehouse,
    BookOpen,
    Check,
    Banknote,
    BadgePercent,
    ClipboardCheck,
    Gift,
    Receipt,
    NotebookPen,
    Package,
    Boxes
} from 'lucide-react'
import { isDesktop, isMobile } from '@/lib/platform'
import { getProductImageDisplayUrl } from '@/lib/productImageStorage'
import { ExchangeRateList } from '@/ui/components'
import { CheckoutSuccessModal } from '@/ui/components/pos/CheckoutSuccessModal'
import {
  HeldSalesModal,
  type HeldSale,
  StorageSelector,
} from '@/ui/components'
import { BarcodeScannerModal } from '@/ui/components/pos/BarcodeScannerModal'
import { CameraBarcodeScannerModal } from '@/ui/components/pos/CameraBarcodeScannerModal'
import { PosAdjust } from '@/ui/components/pos/PosAdjust'
import { usePosReceiptPrinter } from '@/ui/components/pos/usePosReceiptPrinter'
import type { StorageSelectorOption } from '@/ui/components/pos/StorageSelector'
import { PosPriceBookSelector } from '@/ui/components/pos/PosPriceBookSelector'
import { PriceBookName } from '@/ui/components/PriceBookName'
import { CameraBarcodeScanner } from '@/ui/components/pos/CameraBarcodeScanner'
import { MobileCatalogQuantityButton } from '@/ui/components/pos/MobileCatalogQuantityButton'
import { mapSaleToUniversal } from '@/lib/mappings'
import { printPosPreprintReceipt } from '@/lib/posPreprintReceipt'
import { LoanRegistrationModal, type LoanRegistrationData } from '@/ui/components/pos/LoanRegistrationModal'
import { SaveBorrowerAsPartnerDialog, usePendingSavePartnerPrompt } from '@/ui/components/loans/SaveBorrowerAsPartnerDialog'
import { isRetriableWebRequestError, normalizeSupabaseActionError } from '@/lib/supabaseRequest'
import { isOnline } from '@/lib/network'
import { useWebHaptics } from 'web-haptics/react'
import { getLanguageDirection } from '@/lib/i18nRouting'
import { ActivityReceiptPrintTemplate, createActivityReceiptLabels } from '@/ui/components/activities/ActivityReceiptPrintTemplate'
import { PaymentAccountSelector } from '@/ui/components/payments/PaymentAccountSelector'
import { generateTemplatePdf } from '@/services/pdfGenerator'
import type { PosReceiptPrintQuality } from '@/services/posReceiptPrintQuality'
import { PressAndHoldButton } from '@/ui/components/PressAndHoldButton'
import { useUnitRegistry, getDynamicUnitAdjustmentLabel, type UnitRegistry } from '@/ui/components/unitRegistry'
import { hasEffectiveSalesAgentCommissionPermission } from '@/permissions/salesAgentCommissionPermissions'
import { OLD_SALES_AGENT_CONFIGURATION } from '@/ui/components/commissions/oldSalesAgentConfiguration'
import { getOrderLineFreeBonusQuantity, normalizeOrderLineUnitCostSnapshot } from '@/lib/orderLineItems'
import { FreeBonusUnitSelect } from '@/ui/components/orders/FreeBonusUnitSelect'
import {
    QuickOrderModal,
    type QuickOrderCheckoutData,
    type QuickOrderProgressStage,
    type QuickOrderSubmissionOptions
} from '@/ui/components/pos/QuickOrderModal'
import {
    QuickOrderSuccessModal,
    type CompletedQuickOrder
} from '@/ui/components/pos/QuickOrderSuccessModal'
import { useLocation } from 'wouter'
import {
    SmallDialog,
    SmallDialogBody,
    SmallDialogContent,
    SmallDialogDescription,
    SmallDialogHeader,
    SmallDialogTitle
} from '@/ui/components/small-dialog'

const DeveloperTestButton = import.meta.env.DEV && __ATLAS_DEV_TESTING__
    ? lazy(() => import('@/dev/testing/DeveloperTestButton')) : null

const CART_IMAGE_VISIBILITY_THRESHOLD = 450
const POS_MOBILE_BREAKPOINT = 1024
const POS_TABLET_MAX_WIDTH = 1366
const POS_WIDE_TABLET_CATALOG_BREAKPOINT = 1180
const POS_EXTRA_WIDE_TABLET_CATALOG_BREAKPOINT = 1600

const ACTIVITIES_STORAGE_ID = ACTIVITIES_VIRTUAL_STORAGE_ID
const ACTIVITY_POS_QUANTITY_LIMIT = Number.MAX_SAFE_INTEGER

type PosCatalogProduct = BatchAwareInventoryProduct & {
    isInfiniteActivity?: boolean
}

type CompletedActivityCheckout = {
    transaction: ActivityTransaction
    lines: ActivityTransactionLine[]
}

function isLoanRegistrationData(value: unknown): value is LoanRegistrationData {
    if (!value || typeof value !== 'object') return false
    const payload = value as Partial<LoanRegistrationData>
    return (
        (payload.linkedPartyType === undefined ||
            payload.linkedPartyType === null ||
            payload.linkedPartyType === 'business_partner') &&
        (payload.linkedPartyId === undefined || payload.linkedPartyId === null || typeof payload.linkedPartyId === 'string') &&
        (payload.linkedPartyName === undefined || payload.linkedPartyName === null || typeof payload.linkedPartyName === 'string') &&
        typeof payload.borrowerName === 'string' &&
        typeof payload.borrowerPhone === 'string' &&
        typeof payload.borrowerAddress === 'string' &&
        typeof payload.borrowerNationalId === 'string' &&
        Number.isFinite(Number(payload.installmentCount)) &&
        (payload.installmentFrequency === 'daily' ||
            payload.installmentFrequency === 'weekly' ||
            payload.installmentFrequency === 'biweekly' ||
            payload.installmentFrequency === 'monthly') &&
        (payload.firstDueDate === null || typeof payload.firstDueDate === 'string')
    )
}
function buildCartItemKey(
    productId: string,
    storageId?: string | null,
    sellingUnitRef?: string | null,
    stockSourceType?: CartItem['stock_source_type'],
    stockSourceBatchId?: string | null
) {
    const sourceKey = stockSourceType === 'regular'
        ? 'regular'
        : stockSourceType === 'batch'
            ? `batch:${stockSourceBatchId ?? ''}`
            : ''
    return `${productId}:${storageId ?? ''}:${sellingUnitRef ?? ''}:${sourceKey}`
}

type PosUnitSelection = {
    uomId: string
    sellingUnitRef: string
    sellingUnitCode: string
    baseUnitRef: string
    baseUnitCode: string
    factor: number
    price: number
    costPrice: number | null
    minimumSellingPrice: number | null
    minimumSellingPriceCurrency: CurrencyCode
    currency: CurrencyCode
    priceBookId?: string
    priceBookName?: string
}

type PosStockSourceSelection =
    | { type: 'regular' }
    | { type: 'batch'; batch: StockBatch }

type PosProductCardStockDisplay = {
    inventoryQuantity: number
    batch: StockBatch | null
}

function addBarcodeLookupCode(map: Map<string, string>, code: string | undefined | null, productId: string, prefer = false) {
    const normalized = normalizeBarcodeScannerText(code ?? '')
    if (!normalized) {
        return
    }

    for (const key of new Set([normalized, normalized.toLowerCase()])) {
        if (prefer || !map.has(key)) {
            map.set(key, productId)
        }
    }
}

function hasAutomaticDiscount(item: CartItem) {
    return typeof item.discounted_price === 'number' && item.discounted_price < item.price
}

function formatDiscountBadge(
    discount: { discountType: 'percentage' | 'fixed_amount'; discountValue: number },
    currency: CurrencyCode,
    iqdPreference: WorkspaceFeatures['iqd_display_preference']
) {
    if (discount.discountType === 'percentage') {
        return `-${Number(discount.discountValue)}%`
    }

    return `-${formatCurrency(discount.discountValue, currency, iqdPreference)}`
}

function getBatchExpiryStatus(expiryDate?: string | null) {
    if (!expiryDate) {
        return 'none' as const
    }

    const expiryTime = new Date(`${expiryDate}T00:00:00`).getTime()
    if (Number.isNaN(expiryTime)) {
        return 'none' as const
    }

    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const thirtyDaysFromNow = new Date(today)
    thirtyDaysFromNow.setDate(thirtyDaysFromNow.getDate() + 30)

    if (expiryTime < today.getTime()) {
        return 'expired' as const
    }

    if (expiryTime <= thirtyDaysFromNow.getTime()) {
        return 'soon' as const
    }

    return 'fresh' as const
}

function formatBatchExpiryDate(expiryDate?: string | null) {
    if (!expiryDate) {
        return 'No expiry'
    }

    const parsed = new Date(`${expiryDate}T00:00:00`)
    if (Number.isNaN(parsed.getTime())) {
        return expiryDate
    }

    return new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
    }).format(parsed)
}

type EditableScanElement = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLElement

type EditableScanSnapshot = {
    element: EditableScanElement
    value?: string
    selectionStart?: number | null
    selectionEnd?: number | null
    textContent?: string | null
}

function getFocusedEditableScanElement(): EditableScanElement | null {
    const activeElement = document.activeElement

    if (activeElement instanceof HTMLInputElement) {
        return activeElement
    }

    if (activeElement instanceof HTMLTextAreaElement) {
        return activeElement
    }

    if (activeElement instanceof HTMLSelectElement) {
        return activeElement
    }

    if (activeElement instanceof HTMLElement && activeElement.isContentEditable) {
        return activeElement
    }

    return null
}

function createEditableScanSnapshot(element: EditableScanElement): EditableScanSnapshot {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        return {
            element,
            value: element.value,
            selectionStart: element.selectionStart,
            selectionEnd: element.selectionEnd
        }
    }

    if (element instanceof HTMLSelectElement) {
        return {
            element,
            value: element.value
        }
    }

    return {
        element,
        textContent: element.textContent
    }
}

function setNativeEditableValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
    const valueSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set

    if (valueSetter) {
        valueSetter.call(element, value)
    } else {
        element.value = value
    }
}

function restoreEditableScanSnapshot(snapshot: EditableScanSnapshot | null) {
    if (!snapshot) {
        return
    }

    const { element } = snapshot

    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        setNativeEditableValue(element, snapshot.value ?? '')
        element.dispatchEvent(new Event('input', { bubbles: true }))
        if (
            typeof snapshot.selectionStart === 'number'
            && typeof snapshot.selectionEnd === 'number'
            && typeof element.setSelectionRange === 'function'
        ) {
            element.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd)
        }
        element.blur()
        return
    }

    if (element instanceof HTMLSelectElement) {
        setNativeEditableValue(element, snapshot.value ?? '')
        element.dispatchEvent(new Event('change', { bubbles: true }))
        element.blur()
        return
    }

    element.textContent = snapshot.textContent ?? ''
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.blur()
}


const playCheckoutSound = () => {
    try {
        const AudioContext = window.AudioContext || (window as any).webkitAudioContext;
        if (!AudioContext) return;
        const ctx = new AudioContext();

        const playNote = (freq: number, startDelay: number, type: OscillatorType = 'sine', duration: number = 0.15) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = type;
            osc.frequency.setValueAtTime(freq, ctx.currentTime + startDelay);
            gain.gain.setValueAtTime(0, ctx.currentTime + startDelay);
            gain.gain.linearRampToValueAtTime(0.06, ctx.currentTime + startDelay + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startDelay + duration);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(ctx.currentTime + startDelay);
            osc.stop(ctx.currentTime + startDelay + duration);
        };

        // A minimalist, modern dual-tone chime (elegant UI success pop)
        playNote(783.99, 0, 'sine', 0.1);     // G5 short
        playNote(1046.50, 0.08, 'sine', 0.3); // C6 slightly longer with fade
    } catch (e) {
        // Ignore gracefully
    }
};

export function POS() {
    const [, navigate] = useLocation()
    const { trigger: hapticTrigger } = useWebHaptics({ debug: true })
    const { toast } = useToast()
    const { user } = useAuth()
    const { t, i18n } = useTranslation()
    const { features, hasCapability, hasFeature, workspaceName, isLocalMode, isHybridMode, isLoading: isWorkspaceLoading, refreshFeatures, updateSettings } = useWorkspace()
    const productCacheConsumer = useHybridProductDataConsumer(user?.workspaceId, isHybridMode)
    const productCacheWarningShown = useRef<string | null>(null)
    useEffect(() => {
        if (productCacheConsumer.online || productCacheConsumer.hasOfflineSnapshot !== false) {
            productCacheWarningShown.current = null
            return
        }
        if (productCacheWarningShown.current === user?.workspaceId) return
        productCacheWarningShown.current = user?.workspaceId ?? null
        toast({
            title: t('products.offlineProductCache.unavailableTitle'),
            description: t('products.offlineProductCache.unavailableDescription'),
            variant: 'destructive'
        })
    }, [productCacheConsumer.hasOfflineSnapshot, productCacheConsumer.online, t, toast, user?.workspaceId])
    const isRTL = getLanguageDirection(i18n.resolvedLanguage || i18n.language) === 'rtl'
    const { permissionKeys, hasPermission, isLoading: arePermissionsLoading } = useWorkspacePermissions()
    const hideCosts = useHideCosts()
    const unitRegistry = useUnitRegistry(user?.workspaceId)
    // Activities are a POS storage. Any user who may use POS can sell from it
    // when the workspace has enabled the Activities feature; access to the
    // standalone Activities management module remains separately permissioned.
    const canSellActivities = features.activities && hasPermission('pos.access')
    const storages = useStorages(user?.workspaceId)
    const [selectedStorageId, setSelectedStorageId] = useState<string>(() => {
        return localStorage.getItem('pos_selected_storage') || ''
    })
    const isActivitiesStorage = selectedStorageId === ACTIVITIES_STORAGE_ID
    const isServicesStorage = selectedStorageId === SERVICES_VIRTUAL_STORAGE_ID
    const hasRemoteStockAuthority = !!user?.workspaceId
        && !isLocalMode
        && !isActivitiesStorage
        && !isServicesStorage
        && isOnline(user.workspaceId)
    const priceBooksEnabled = hasCapability('priceBooks')
    // A Quick Order is still a Sales Order, so it requires the existing Orders
    // module in addition to the opt-in Quick Order capability.
    const quickOrderEnabled = hasCapability('quickOrder') && hasFeature('orders')
    const canAssignQuickOrderCommissions = OLD_SALES_AGENT_CONFIGURATION.showSalesAgentBeneficiaries
        && hasFeature('sales_agent_commissions')
        && hasEffectiveSalesAgentCommissionPermission(user?.role, permissionKeys, 'salesAgentCommissions.assignOrders')
    const priceBookCatalog = usePriceBookCatalogState(user?.workspaceId, {
        enabled: priceBooksEnabled && !!selectedStorageId && !isLocalMode
    })
    const productUoms = useProductUoms(user?.workspaceId)
    const customUnits = useUnits(user?.workspaceId)
    const unitDescriptors = useMemo(() => getUomDescriptors(customUnits), [customUnits])
    const priceBookUomPrices = usePriceBookUomPrices(user?.workspaceId)
    const unitContextsByProductId = useMemo(
        () => indexProductUomsByProduct(productUoms),
        [productUoms]
    )
    const [selectedPriceBookId, setSelectedPriceBookId] = useState<string>(() => {
        return localStorage.getItem('pos_selected_price_book') || ''
    })
    const posPriceBooks = useMemo(() => {
        const sorted = [...priceBookCatalog.priceBooks].sort((left, right) => left.name.localeCompare(right.name))
        return sorted
    }, [priceBookCatalog.priceBooks])
    const priceBookById = useMemo(
        () => new Map(posPriceBooks.map((priceBook) => [priceBook.id, priceBook] as const)),
        [posPriceBooks]
    )
    const priceBookItemByProductId = useMemo(() => {
        const map = new Map<string, {
            price: number
            costPrice: number | null
            minimumSellingPrice: number | null
            currency: CurrencyCode
            priceBook: PriceBook
        }>()
        if (!selectedPriceBookId) {
            return map
        }
        for (const priceBookItem of priceBookCatalog.priceBookItems) {
            if (priceBookItem.isDeleted || priceBookItem.priceBookId !== selectedPriceBookId) {
                continue
            }
            const priceBook = priceBookById.get(priceBookItem.priceBookId)
            if (!priceBook || priceBook.isDeleted) {
                continue
            }
            map.set(priceBookItem.productId, {
                price: priceBookItem.price,
                costPrice: priceBookItem.costPrice,
                minimumSellingPrice: priceBookItem.minimumSellingPrice ?? null,
                currency: priceBookItem.currency,
                priceBook
            })
        }
        return map
    }, [priceBookCatalog.priceBookItems, priceBookById, selectedPriceBookId])
    const [isSkuModalOpen, setIsSkuModalOpen] = useState(false)
    const [isBarcodeModalOpen, setIsBarcodeModalOpen] = useState(false)
    const [isCameraProductScannerOpen, setIsCameraProductScannerOpen] = useState(false)
    const [isCameraScannerAutoEnabled, setIsCameraScannerAutoEnabled] = useState(() => (
        localStorage.getItem('scanner_auto_enabled') === 'true'
    ))
    const [isDeviceScannerAutoEnabled, setIsDeviceScannerAutoEnabled] = useState(() => (
        localStorage.getItem('scanner_device_auto_enabled') === 'true'
    ))
    const [cart, setCart] = useState<CartItem[]>([])
    const reservationGuard = useStockDemandGuard(user?.workspaceId, cart.filter(item => !item.is_service && item.storageId && ![ACTIVITIES_VIRTUAL_STORAGE_ID, SERVICES_VIRTUAL_STORAGE_ID].includes(item.storageId)).map(item => ({ productId: item.product_id, storageId: item.storageId!, quantity: getCartInventoryQuantity(item) })))
    const hasCrossStorageCartItems = cart.some((item) => (
        !item.storageId
        || (item.storageId !== selectedStorageId
            && item.storageId !== ACTIVITIES_VIRTUAL_STORAGE_ID
            && item.storageId !== SERVICES_VIRTUAL_STORAGE_ID)
    ))
    const hasPhysicalStorageSelection = Boolean(selectedStorageId)
        && !isActivitiesStorage
        && !isServicesStorage
    const requiresWorkspaceProductLookup = hasCrossStorageCartItems
        || isSkuModalOpen
        || isBarcodeModalOpen
        || isCameraProductScannerOpen
        || isCameraScannerAutoEnabled
        || isDeviceScannerAutoEnabled
    const inventoryQueryStorageId = requiresWorkspaceProductLookup
        ? undefined
        : hasPhysicalStorageSelection
            ? selectedStorageId
            : undefined
    const products = useBatchAwareInventoryProducts(user?.workspaceId, {
        enabled: !!user?.workspaceId && (hasPhysicalStorageSelection || requiresWorkspaceProductLookup),
        storageId: inventoryQueryStorageId
    })
    const catalogProducts = useProducts(user?.workspaceId, {
        syncBarcodeCache: false,
        enabled: requiresWorkspaceProductLookup || isServicesStorage || cart.some((item) => item.storageId === SERVICES_VIRTUAL_STORAGE_ID)
    })
    const productAccessStorageId = requiresWorkspaceProductLookup
        ? undefined
        : hasPhysicalStorageSelection
            ? selectedStorageId
            : isActivitiesStorage
                ? undefined
                : null
    const { canSelectProduct, canSelectServiceId, serviceAccessReady, storageAccess, filterProducts: filterSelectableProducts } = useProductSelectionAccess(
        user?.workspaceId,
        user?.id,
        { storageId: productAccessStorageId }
    )
    const activityCatalog = useActivityCatalog(canSellActivities ? user?.workspaceId : undefined)
    const infiniteActivityIds = useMemo(
        () => new Set(activityCatalog.filter((activity) => activity.isInfinite && !activity.isDeleted).map((activity) => activity.id)),
        [activityCatalog]
    )
    const productBarcodes = useWorkspaceProductBarcodes(user?.workspaceId, {
        syncProductCache: false
    })
    const resolveDiscountForPrice = useDiscountPriceResolver(user?.workspaceId, {
        inventoryRows: selectedStorageId && !isActivitiesStorage && !isServicesStorage ? undefined : [],
        storageId: !isActivitiesStorage && !isServicesStorage ? selectedStorageId || undefined : undefined,
        syncRemote: false
    })
    const [search, setSearch] = useState('')
    const isActivitiesCart = cart.some((item) => item.storageId === ACTIVITIES_STORAGE_ID)
    const isActivitiesCheckout = cart.length > 0 ? isActivitiesCart : isActivitiesStorage
    const [unitSelectionProduct, setUnitSelectionProduct] = useState<PosCatalogProduct | null>(null)
    const unitSelectionStock = useStockAvailability(user?.workspaceId, unitSelectionProduct?.storageId
        ? [{ productId: unitSelectionProduct.id, storageId: unitSelectionProduct.storageId }] : [])
    const [unitSelectionStockSource, setUnitSelectionStockSource] = useState<PosStockSourceSelection | null>(null)
    const [stockSourceSelectionProduct, setStockSourceSelectionProduct] = useState<PosCatalogProduct | null>(null)
    const sourceAvailabilityProduct = stockSourceSelectionProduct ?? (unitSelectionStockSource ? unitSelectionProduct : null)
    const sourceAvailabilityPositions = useMemo(() => {
        const positions = new Map<string, { productId: string; storageId: string }>()
        if (sourceAvailabilityProduct?.storageId) {
            const position = { productId: sourceAvailabilityProduct.id, storageId: sourceAvailabilityProduct.storageId }
            positions.set(`${position.productId}:${position.storageId}`, position)
        }
        for (const item of cart) {
            if (!item.stock_source_type || !item.storageId || item.is_service) continue
            const position = { productId: item.product_id, storageId: item.storageId }
            positions.set(`${position.productId}:${position.storageId}`, position)
        }
        return [...positions.values()]
    }, [cart, sourceAvailabilityProduct])
    const sourceAvailabilityQuery = useStockBatchSourceAvailability(user?.workspaceId, sourceAvailabilityPositions)
    const sourceAvailabilityByPosition = useMemo(() => new Map<string, StockBatchSourcePositionAvailability>(
        (sourceAvailabilityQuery.data ?? []).map((row) => [`${row.productId}:${row.storageId}`, row] as const)
    ), [sourceAvailabilityQuery.data])
    const sourceAvailabilityForSelection = sourceAvailabilityProduct?.storageId
        ? sourceAvailabilityByPosition.get(`${sourceAvailabilityProduct.id}:${sourceAvailabilityProduct.storageId}`)
        : undefined
    const pendingCameraScannerAdd = useRef<{ productId: string; resolve: (succeeded: boolean) => void } | null>(null)
    useEffect(() => () => {
        const pending = pendingCameraScannerAdd.current
        pendingCameraScannerAdd.current = null
        pending?.resolve(false)
    }, [])
    const [dynamicUnitModal, setDynamicUnitModal] = useState<{ type: string; itemKey: string } | null>(null)
    const [dynamicInputBuffer, setDynamicInputBuffer] = useState<Record<string, string>>({})
    const [selectedCategory, setSelectedCategory] = useState<string>(() => {
        return localStorage.getItem('pos_selected_category') || 'all'
    })
    const categories = useCategories(user?.workspaceId)
    const [skuInput, setSkuInput] = useState('')
    const [isLoading, setIsLoading] = useState(false)
    // State updates do not take effect until React re-renders. Keep a synchronous
    // lock as well so two rapid clicks (or keyboard and pointer activation) cannot
    // start separate checkout transactions in that interval.
    const checkoutSubmissionInProgress = useRef(false)
    const posCheckoutAttempt = useRef(new PosCheckoutAttempt())
    const [isPreprinting, setIsPreprinting] = useState(false)
    const isCameraProductScannerOpenRef = useRef(false)
    isCameraProductScannerOpenRef.current = isCameraProductScannerOpen
    const [isPosAdjustOpen, setIsPosAdjustOpen] = useState(false)
    const [isBluetoothScannerModeEnabled, setIsBluetoothScannerModeEnabled] = useState(() => {
        return localStorage.getItem('scanner_bluetooth_mode_enabled') === 'true'
    })
    const [isDeviceScannerImmediateSubmitEnabled, setIsDeviceScannerImmediateSubmitEnabled] = useState(() => {
        return localStorage.getItem('scanner_device_immediate_submit_enabled') !== 'false'
    })
    const [selectedCameraId, setSelectedCameraId] = useState(localStorage.getItem('scanner_camera_id') || '')
    const [cameras, setCameras] = useState<MediaDeviceInfo[]>([])
    const skuInputRef = useRef<HTMLInputElement>(null)
    const lastScannedCode = useRef<string | null>(null)
    const lastScannedTime = useRef<number>(0)
    const deviceScanBuffer = useRef('')
    const deviceScanTimeout = useRef<number | null>(null)
    const deviceScanLastTime = useRef(0)
    const deviceScanFastCount = useRef(0)
    const deviceScanActive = useRef(false)
    const deviceScanEditableSnapshot = useRef<EditableScanSnapshot | null>(null)
    const [scanDelay, setScanDelay] = useState(() => {
        return Number(localStorage.getItem('scanner_scan_delay')) || 500
    })
    const isScannerAutoActive = !isCameraProductScannerOpen && (isCameraScannerAutoEnabled || isDeviceScannerAutoEnabled)

    const updateCameraScannerAutoEnabled = (val: boolean) => {
        setIsCameraScannerAutoEnabled(val)
        localStorage.setItem('scanner_auto_enabled', String(val))
        if (val) {
            setIsDeviceScannerAutoEnabled(false)
            localStorage.setItem('scanner_device_auto_enabled', 'false')
        }
    }

    const updateDeviceScannerAutoEnabled = (val: boolean) => {
        setIsDeviceScannerAutoEnabled(val)
        localStorage.setItem('scanner_device_auto_enabled', String(val))
        if (val) {
            setIsCameraScannerAutoEnabled(false)
            localStorage.setItem('scanner_auto_enabled', 'false')
        }
    }

    const updateBluetoothScannerModeEnabled = (val: boolean) => {
        setIsBluetoothScannerModeEnabled(val)
        localStorage.setItem('scanner_bluetooth_mode_enabled', String(val))
    }

    const updateDeviceScannerImmediateSubmitEnabled = (val: boolean) => {
        setIsDeviceScannerImmediateSubmitEnabled(val)
        localStorage.setItem('scanner_device_immediate_submit_enabled', String(val))
    }

    const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
    const isLayoutMobile = viewportWidth < POS_MOBILE_BREAKPOINT
    // Android and iPad PWAs can expose a high-density viewport wider than a
    // typical laptop. Keep their landscape POS in the tablet layout instead
    // of allowing the checkout pane to be pushed outside the screen.
    const isTabletLayout = viewportWidth >= POS_MOBILE_BREAKPOINT && (
        viewportWidth < POS_TABLET_MAX_WIDTH || isMobile()
    )
    useEffect(() => {
        if (isCameraScannerAutoEnabled && isDeviceScannerAutoEnabled) {
            const preferredScannerMode = localStorage.getItem('pos_barcode_scanner_mode')
            if (preferredScannerMode === 'device') {
                setIsCameraScannerAutoEnabled(false)
                localStorage.setItem('scanner_auto_enabled', 'false')
            } else {
                setIsDeviceScannerAutoEnabled(false)
                localStorage.setItem('scanner_device_auto_enabled', 'false')
            }
        }
    }, [isCameraScannerAutoEnabled, isDeviceScannerAutoEnabled])
    useEffect(() => {
        if (selectedStorageId) {
            localStorage.setItem('pos_selected_storage', selectedStorageId)
        }
    }, [selectedStorageId])
    useEffect(() => {
        localStorage.setItem('pos_selected_price_book', selectedPriceBookId)
    }, [selectedPriceBookId])
    useEffect(() => {
        if (selectedPriceBookId && priceBookById.size > 0 && !priceBookById.has(selectedPriceBookId)) {
            setSelectedPriceBookId('')
        }
    }, [priceBookById, selectedPriceBookId])

    const posStorages = useMemo<StorageSelectorOption[]>(() => {
        const virtualStorages: StorageSelectorOption[] = []
        if (canSellActivities) {
            virtualStorages.push({
                id: ACTIVITIES_STORAGE_ID,
                name: t('activities.title', { defaultValue: 'Activities' }),
                isSystem: false,
                isVirtual: true
            })
        }
        if (hasFeature('services')) {
            virtualStorages.push({
                id: SERVICES_VIRTUAL_STORAGE_ID,
                name: t('services.title', { defaultValue: 'Services' }),
                isSystem: false,
                isVirtual: true
            })
        }
        return [...storages, ...virtualStorages]
    }, [canSellActivities, hasFeature, storages, t])
    const posRealtimeStorageIds = useMemo(() => {
        const accessibleStorageIds = new Set(storages.map((storage) => storage.id))
        const requestedStorageIds = requiresWorkspaceProductLookup
            ? storages.map((storage) => storage.id)
            : [selectedStorageId, ...cart.map((item) => item.storageId ?? '')]
        return [...new Set(requestedStorageIds)].filter((storageId) => accessibleStorageIds.has(storageId))
    }, [cart, requiresWorkspaceProductLookup, selectedStorageId, storages])
    usePosStockRealtime(user?.workspaceId, posRealtimeStorageIds, !isLocalMode, requiresWorkspaceProductLookup)

    const showCartStorageLabels = useMemo(
        () => shouldShowPosCartStorageLabels(cart, selectedStorageId),
        [cart, selectedStorageId]
    )
    const getCartStorageName = useCallback((storageId?: string | null) => {
        if (storageId === SERVICES_VIRTUAL_STORAGE_ID) {
            return t('services.title', { defaultValue: 'Services' })
        }
        if (storageId === ACTIVITIES_STORAGE_ID) {
            return t('activities.title', { defaultValue: 'Activities' })
        }
        const storage = posStorages.find((entry) => entry.id === storageId)
        if (!storage) return t('pos.unknownStorage', { defaultValue: 'Unknown storage' })
        return storage.isSystem
            ? t(`storages.${storage.name.toLowerCase()}`, { defaultValue: storage.name })
            : storage.name
    }, [posStorages, t])

    const activityProducts = useMemo<PosCatalogProduct[]>(() => activityCatalog
        .filter((activity) => activity.isActive && !activity.isDeleted && activity.currency === features.default_currency)
        .map((activity) => {
            const availableQuantity = activity.isInfinite
                ? ACTIVITY_POS_QUANTITY_LIMIT
                : Math.max(0, Number(activity.availableQuantity ?? 0))

            return {
                id: activity.id,
                workspaceId: activity.workspaceId,
                sku: 'ACTIVITY',
                name: activity.name,
                description: '',
                categoryId: null,
                category: 'Activities',
                storageId: ACTIVITIES_STORAGE_ID,
                storageName: t('activities.title', { defaultValue: 'Activities' }),
                imageUrl: activity.imageUrl || undefined,
                price: activity.defaultUnitPrice,
                costPrice: 0,
                quantity: availableQuantity,
                minStockLevel: 0,
                // Activities are sold as activities, not as a product measurement.
                unit: 'activity',
                currency: activity.currency,
                canBeReturned: false,
                createdBy: activity.createdBy ?? null,
                createdAt: activity.createdAt,
                updatedAt: activity.updatedAt,
                version: activity.version,
                isDeleted: activity.isDeleted,
                syncStatus: activity.syncStatus,
                lastSyncedAt: activity.lastSyncedAt,
                inventoryId: `activity:${activity.id}`,
                inventoryQuantity: availableQuantity,
                stockBatches: [],
                hasBatches: false,
                batchCount: 0,
                nextBatchNumber: null,
                nextBatchExpiryDate: null,
                nextBatchQuantity: null,
                isInfiniteActivity: activity.isInfinite
            }
        }), [activityCatalog, features.default_currency, t])

    const selectableInventoryProducts = useMemo(
        () => filterSelectableProducts(products),
        [filterSelectableProducts, products]
    )
    const inventoryProductsById = useMemo(() => {
        const grouped = new Map<string, (typeof selectableInventoryProducts)[number][]>()
        for (const product of selectableInventoryProducts) {
            const rows = grouped.get(product.id) ?? []
            rows.push(product)
            grouped.set(product.id, rows)
        }
        return grouped
    }, [selectableInventoryProducts])
    const serviceProducts = useMemo<PosCatalogProduct[]>(() => {
        if (!hasFeature('services')) return []
        return filterSelectableProducts(catalogProducts.filter(isService)).map((service) => ({
            ...service,
            unit: '', storageId: SERVICES_VIRTUAL_STORAGE_ID, storageName: 'Services',
            quantity: Number.MAX_SAFE_INTEGER, minStockLevel: 0,
            inventoryId: `service:${service.id}`, inventoryQuantity: Number.MAX_SAFE_INTEGER,
            stockBatches: [],
            hasBatches: false, batchCount: 0, nextBatchNumber: null, nextBatchExpiryDate: null, nextBatchQuantity: null
        }))
    }, [catalogProducts, filterSelectableProducts, hasFeature])
    const scannableProducts = useMemo(
        () => getPosBarcodeLookupProducts(selectableInventoryProducts, serviceProducts, isServicesStorage),
        [isServicesStorage, selectableInventoryProducts, serviceProducts]
    )
    const catalogScannableProducts = useMemo(
        () => filterSelectableProducts(catalogProducts.filter((product) => !isService(product))),
        [catalogProducts, filterSelectableProducts]
    )
    const sellableProducts: PosCatalogProduct[] = isActivitiesStorage
        ? activityProducts
        : isServicesStorage
            ? serviceProducts
            : selectableInventoryProducts
    const cartLookupProducts = useMemo<PosCatalogProduct[]>(
        () => [...selectableInventoryProducts, ...serviceProducts, ...activityProducts],
        [activityProducts, selectableInventoryProducts, serviceProducts]
    )
    const unavailableServiceCartItem = cart.find((item) => (
        (item.is_service || item.storageId === SERVICES_VIRTUAL_STORAGE_ID)
        && (!serviceAccessReady || !canSelectServiceId(item.product_id))
    ))

    // Permission refreshes may block additions/checkout, but must never remove
    // existing cart lines. This also protects against temporary lookup failures.

    useEffect(() => {
        // Keep an explicitly selected Activities storage while workspace features
        // and permissions are still resolving. It is a virtual storage, so it is
        // not present in the physical-storage query during that short period.
        if (selectedStorageId === ACTIVITIES_STORAGE_ID) {
            if (isWorkspaceLoading || arePermissionsLoading || canSellActivities) return
        } else if (selectedStorageId && posStorages.some((storage) => storage.id === selectedStorageId)) {
            return
        }

        // A real storage is only chosen as a fallback after the physical list has
        // loaded, or when Activities is no longer available to this user.
        if (storages.length === 0) return

        const mainStorage = getPrimaryStorageFromList(storages)
        const fallbackStorage = mainStorage || storages[0]
        if (fallbackStorage && selectedStorageId !== fallbackStorage.id) {
            setSelectedStorageId(fallbackStorage.id)
        }
    }, [arePermissionsLoading, canSellActivities, isWorkspaceLoading, posStorages, selectedStorageId, storages])

    const handleStorageSelect = useCallback((storageId: string) => {
        setSelectedStorageId(storageId)
    }, [])

    const handlePriceBookSelect = useCallback((priceBookId: string) => {
        if (cart.length > 0 && priceBookId !== selectedPriceBookId) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.switchPriceBookBlocked') || 'Finish or clear the current cart before changing the Price Book.'
            })
            return
        }

        setSelectedPriceBookId(priceBookId)
    }, [cart.length, selectedPriceBookId, t, toast])

    const getPriceBookPricing = useCallback((product: Pick<PosCatalogProduct, 'id'>) => {
        const priceBookItem = priceBookItemByProductId.get(product.id)
        if (!priceBookItem) {
            return null
        }

        return {
            price: priceBookItem.price,
            costPrice: priceBookItem.costPrice,
            minimumSellingPrice: priceBookItem.minimumSellingPrice,
            currency: priceBookItem.currency,
            priceBookId: priceBookItem.priceBook.id,
            priceBookName: priceBookItem.priceBook.name
        }
    }, [priceBookItemByProductId])

    const getProductForStockSource = useCallback((
        product: PosCatalogProduct,
        stockSource?: PosStockSourceSelection | null
    ): PosCatalogProduct => {
        if (!stockSource) return product
        const batch = stockSource.type === 'batch' ? stockSource.batch : null
        return {
            ...product,
            price: batch?.price ?? product.basePrice ?? product.price,
            costPrice: batch?.costPrice ?? product.baseCostPrice ?? product.costPrice,
            currency: batch?.currency ?? product.baseCurrency ?? product.currency
        }
    }, [])

    const getStockSourceAvailability = useCallback((
        product: PosCatalogProduct,
        cartItems: CartItem[] = cart,
        reservedSources?: StockBatchSourcePositionAvailability
    ) => {
        const sourceReservation = reservedSources ?? sourceAvailabilityByPosition.get(`${product.id}:${product.storageId}`)
        const reservedBatchById = new Map((sourceReservation?.batches ?? []).map((batch) => [batch.id, batch] as const))
        const reservedCommitments = sourceReservation ? [
            ...(sourceReservation.regularReservedQuantity > 0
                ? [{ sourceType: 'regular' as const, quantity: sourceReservation.regularReservedQuantity }]
                : []),
            ...sourceReservation.batches
                .filter((batch) => batch.reservedQuantity > 0)
                .map((batch) => ({ sourceType: 'batch' as const, batchId: batch.id, quantity: batch.reservedQuantity }))
        ] : []
        const batches = sourceReservation
            ? product.stockBatches.flatMap((batch) => {
                const source = reservedBatchById.get(batch.id)
                return source ? [{ ...batch, quantity: source.quantity }] : []
            })
            : product.stockBatches

        return calculateStockBatchSourceAvailability(
            sourceReservation?.inventoryQuantity ?? product.inventoryQuantity,
            batches,
            [
                ...reservedCommitments,
                ...cartItems
                    .filter((item) => item.product_id === product.id && item.storageId === product.storageId)
                    .map((item) => ({
                        quantity: getCartInventoryQuantity(item),
                        sourceType: item.stock_source_type,
                        batchId: item.stock_source_batch_id
                    }))
            ]
        )
    }, [cart, sourceAvailabilityByPosition])

    const getProductCardStockDisplay = useCallback((
        product: PosCatalogProduct,
        cartItems: CartItem[]
    ): PosProductCardStockDisplay => {
        const availability = getStockSourceAvailability(product, cartItems)
        const productCartItems = cartItems.filter((item) => (
            item.product_id === product.id && item.storageId === product.storageId
        ))
        const selectedBatchId = [...productCartItems]
            .reverse()
            .find((item) => item.stock_source_type === 'batch')
            ?.stock_source_batch_id
        const batch = (selectedBatchId
            ? product.stockBatches.find((candidate) => candidate.id === selectedBatchId)
            : null)
            ?? availability.batches.find((candidate) => candidate.availableQuantity > 0.000001)
            ?? product.stockBatches[0]
            ?? null

        return {
            inventoryQuantity: availability.inventoryQuantity,
            batch
        }
    }, [getStockSourceAvailability])

    const getProductUomOptions = useCallback((product: Pick<PosCatalogProduct, 'id' | 'unit' | 'price' | 'costPrice' | 'minimumSellingPrice' | 'currency'>) => (
        getActiveProductUoms(product, unitContextsByProductId.get(product.id) ?? [], unitDescriptors)
    ), [unitContextsByProductId, unitDescriptors])

    const [restoredSale, setRestoredSale] = useState<HeldSale | null>(null)

    // Exchange Rate for advisory display and calculations. Keep these values
    // above pricing callbacks that capture them in their dependency arrays.
    const { exchangeData: globalExchangeData, eurRates: globalEurRates, tryRates: globalTryRates, status, currencyStatus, refresh: refreshExchangeRate } = useExchangeRate()

    // Use restored rates if available (historical persistence), otherwise use global live rates
    const exchangeData = restoredSale ? {
        rate: restoredSale.rates.usd_iqd * 100,
        source: restoredSale.rates.sources.usd_iqd,
        timestamp: restoredSale.timestamp,
        isFallback: false
    } as ExchangeRateResult : globalExchangeData

    const eurRates = restoredSale ? {
        usd_eur: { rate: restoredSale.rates.usd_eur * 100, source: restoredSale.rates.sources.usd_eur, timestamp: restoredSale.timestamp, isFallback: false },
        eur_iqd: { rate: restoredSale.rates.eur_iqd * 100, source: restoredSale.rates.sources.eur_iqd, timestamp: restoredSale.timestamp, isFallback: false }
    } : globalEurRates

    const tryRates = restoredSale ? {
        usd_try: globalTryRates.usd_try, // Fallback to live or null for irrelevant pairs
        try_iqd: { rate: restoredSale.rates.try_iqd * 100, source: restoredSale.rates.sources.try_iqd, timestamp: restoredSale.timestamp, isFallback: false }
    } : globalTryRates

    const buildPosUnitSelection = useCallback((
        product: PosCatalogProduct,
        uom: ProductUom,
        stockSource?: PosStockSourceSelection | null,
    ): PosUnitSelection => {
        const pricingProduct = getProductForStockSource(product, stockSource)
        const options = getProductUomOptions(product)
        const base = options.find((row) => row.isBase) ?? options[0]
        const priceBookPricing = getPriceBookPricing(product)
        const priceBookUnitPrice = selectedPriceBookId
            ? priceBookUomPrices.find((row) => !row.isDeleted
                && row.priceBookId === selectedPriceBookId
                && row.productId === product.id
                && row.unitRef === uom.unitRef)
            : undefined
        const priceBook = priceBookUnitPrice ? priceBookById.get(priceBookUnitPrice.priceBookId) : undefined
        const stockSourceBaseCost = stockSource?.type === 'batch' && stockSource.batch.costPrice != null
            ? pricingProduct.costPrice
            : base?.costPrice ?? pricingProduct.costPrice
        const currency = (priceBookUnitPrice?.currency
            ?? (uom.isBase ? priceBookPricing?.currency : pricingProduct.currency)
            ?? pricingProduct.currency) as CurrencyCode
        const fallbackCostPrice = uom.isBase
            ? priceBookPricing?.costPrice ?? stockSourceBaseCost
            : uom.costPrice ?? ((priceBookPricing?.costPrice ?? stockSourceBaseCost ?? 0) * uom.coefficient)
        const fallbackCostCurrency = priceBookPricing?.costPrice != null
            && (uom.isBase || uom.costPrice == null)
            ? priceBookPricing.currency
            : pricingProduct.currency
        const sourceCostPrice = priceBookUnitPrice?.costPrice ?? fallbackCostPrice
        const sourceCostCurrency = priceBookUnitPrice?.costPrice != null
            ? priceBookUnitPrice.currency
            : fallbackCostCurrency
        const pricingRates = {
            usdIqd: exchangeData,
            eurIqd: eurRates.eur_iqd,
            usdEur: eurRates.usd_eur,
            tryIqd: tryRates.try_iqd,
            usdTry: tryRates.usd_try
        }
        const rawMinimumPrice = priceBookUnitPrice?.minimumSellingPrice
            ?? (priceBookPricing?.minimumSellingPrice == null
                ? null
                : priceBookPricing.minimumSellingPrice * uom.coefficient)
            ?? uom.minimumSellingPrice
            ?? (product.minimumSellingPrice == null ? null : product.minimumSellingPrice * uom.coefficient)
        const minimumSellingPriceCurrency = priceBookUnitPrice?.minimumSellingPrice != null
            ? priceBookUnitPrice.currency
            : priceBookPricing?.minimumSellingPrice != null
                ? priceBookPricing.currency
                : product.currency
        return {
            uomId: uom.id,
            sellingUnitRef: uom.unitRef,
            sellingUnitCode: uom.unitCode,
            baseUnitRef: base?.unitRef ?? uom.unitRef,
            baseUnitCode: base?.unitCode ?? product.unit,
            factor: uom.coefficient,
            price: priceBookUnitPrice?.price ?? (uom.isBase ? priceBookPricing?.price ?? pricingProduct.price : uom.sellingPrice),
            costPrice: sourceCostPrice == null
                ? null
                : convertPosPrice(sourceCostPrice, sourceCostCurrency, currency, pricingRates),
            minimumSellingPrice: rawMinimumPrice,
            minimumSellingPriceCurrency,
            currency,
            priceBookId: priceBookUnitPrice?.priceBookId ?? (uom.isBase ? priceBookPricing?.priceBookId : undefined),
            priceBookName: priceBook?.name ?? (uom.isBase ? priceBookPricing?.priceBookName : undefined),
        }
    }, [exchangeData, eurRates.eur_iqd, eurRates.usd_eur, getPriceBookPricing, getProductForStockSource, getProductUomOptions, priceBookById, priceBookUomPrices, selectedPriceBookId, tryRates.try_iqd, tryRates.usd_try])

    const getDefaultPosUnitSelection = useCallback((product: PosCatalogProduct, stockSource?: PosStockSourceSelection | null) => {
        const options = getProductUomOptions(product)
        const selected = options.find((row) => row.isDefaultSelling) ?? options.find((row) => row.isBase) ?? options[0]
        return selected ? buildPosUnitSelection(product, selected, stockSource) : undefined
    }, [buildPosUnitSelection, getProductUomOptions])

    const getEffectiveProductCurrency = useCallback((product: PosCatalogProduct | undefined) => {
        if (!product) {
            return 'usd' as CurrencyCode
        }
        return (getPriceBookPricing(product)?.currency ?? product.currency) as CurrencyCode
    }, [getPriceBookPricing])

    const findStockProduct = useCallback((productId: string, storageId?: string) => {
        const resolvedStorageId = storageId || selectedStorageId
        if (resolvedStorageId === SERVICES_VIRTUAL_STORAGE_ID) {
            return serviceProducts.find((product) => product.id === productId)
        }
        if (resolvedStorageId === ACTIVITIES_STORAGE_ID) {
            return activityProducts.find((product) => product.id === productId)
        }
        if (resolvedStorageId) {
            return products.find((product) => product.id === productId && product.storageId === resolvedStorageId)
        }

        const matches = products.filter((product) => product.id === productId)
        return matches.length === 1 ? matches[0] : undefined
    }, [activityProducts, products, selectedStorageId, serviceProducts])

    const getCartItemKey = useCallback((item: Pick<CartItem, 'product_id' | 'storageId' | 'selling_unit_ref' | 'stock_source_type' | 'stock_source_batch_id'>) => {
        return buildCartItemKey(
            item.product_id,
            item.storageId,
            item.selling_unit_ref,
            item.stock_source_type,
            item.stock_source_batch_id
        )
    }, [])

    const [mobileView, setMobileView] = useState<'grid' | 'cart'>(() => {
        return (localStorage.getItem('pos_mobile_view') as 'grid' | 'cart') || 'grid'
    })

    useEffect(() => {
        localStorage.setItem('pos_selected_category', selectedCategory)
    }, [selectedCategory])

    useEffect(() => {
        localStorage.setItem('pos_mobile_view', mobileView)
    }, [mobileView])

    useEffect(() => {
        const handleResize = () => setViewportWidth(window.innerWidth)
        window.addEventListener('resize', handleResize)
        return () => window.removeEventListener('resize', handleResize)
    }, [])

    // Keyboard Navigation State (Electron Only)
    const [isElectron, setIsElectron] = useState(false)
    const [focusedSection, setFocusedSection] = useState<'grid' | 'cart'>('grid')
    const [focusedProductIndex, setFocusedProductIndex] = useState<number>(-1)
    const [focusedCartIndex, setFocusedCartIndex] = useState<number>(-1)
    const searchInputRef = useRef<HTMLInputElement>(null)
    const productRefs = useRef<(HTMLButtonElement | null)[]>([])
    const catalogGridRef = useRef<VirtuosoHandle | null>(null)
    const cartItemRefs = useRef<(HTMLDivElement | null)[]>([])
    const cartContainerRef = useRef<HTMLDivElement>(null)
    const sidebarRef = useRef<HTMLDivElement>(null)
    const lastEnterTime = useRef<number>(0)
    const isPosKeyboardSelectionEnabled = isElectron && !isDeviceScannerAutoEnabled

    useEffect(() => {
        setIsElectron(isDesktop());
        if (isDesktop()) setFocusedProductIndex(0);
    }, [])

    useEffect(() => {
        if (!isElectron) {
            return
        }

        if (isDeviceScannerAutoEnabled) {
            setFocusedSection('grid')
            setFocusedProductIndex(-1)
            setFocusedCartIndex(-1)
            lastEnterTime.current = 0
        } else if (focusedProductIndex < 0 && focusedCartIndex < 0) {
            setFocusedProductIndex(0)
        }
    }, [isDeviceScannerAutoEnabled, isElectron, focusedCartIndex, focusedProductIndex])

    const [productsPerRow, setProductsPerRow] = useState<number>(() => {
        const saved = localStorage.getItem('pos_products_per_row')
        return saved ? parseInt(saved, 10) : 4
    })
    // Landscape tablets benefit from one additional catalogue column, while
    // still respecting an operator's choice when they have selected more.
    const tabletCatalogMinimum = viewportWidth >= POS_EXTRA_WIDE_TABLET_CATALOG_BREAKPOINT
        ? 6
        : viewportWidth >= POS_WIDE_TABLET_CATALOG_BREAKPOINT
            ? 5
            : 4
    const catalogColumns = isTabletLayout ? Math.max(productsPerRow, tabletCatalogMinimum) : productsPerRow

    useEffect(() => {
        localStorage.setItem('pos_products_per_row', productsPerRow.toString())
    }, [productsPerRow])

    const [showQuantityIndicator, setShowQuantityIndicator] = useState<boolean>(() => {
        return localStorage.getItem('pos_show_quantity_indicator') !== 'false'
    })

    useEffect(() => {
        localStorage.setItem('pos_show_quantity_indicator', showQuantityIndicator.toString())
    }, [showQuantityIndicator])

    const [showCategories, setShowCategories] = useState<boolean>(() => {
        return localStorage.getItem('pos_show_categories') === 'true'
    })

    useEffect(() => {
        localStorage.setItem('pos_show_categories', showCategories.toString())
    }, [showCategories])

    const [showPreprintReceipt, setShowPreprintReceipt] = useState<boolean>(() => {
        return localStorage.getItem('pos_show_preprint_receipt') === 'true'
    })

    useEffect(() => {
        localStorage.setItem('pos_show_preprint_receipt', showPreprintReceipt.toString())
    }, [showPreprintReceipt])

    // Calculate grid columns for ArrowUp/Down navigation
    const getGridColumns = () => {
        if (!isLayoutMobile) return catalogColumns
        const width = window.innerWidth
        if (width >= 1280) return 4 // xl
        if (width >= 1024) return 3 // lg
        return 2 // default/md
    }

    // Negotiated Price Edit State
    const [editingPriceItemKey, setEditingPriceItemKey] = useState<string | null>(null)
    const [negotiatedPriceInput, setNegotiatedPriceInput] = useState('')
    const [priceEditCurrency, setPriceEditCurrency] = useState<CurrencyCode | null>(null)
    const [priceEditExchangeSnapshots, setPriceEditExchangeSnapshots] = useState<ExchangeRateSnapshot[]>([])
    const [serviceNameSuffixInput, setServiceNameSuffixInput] = useState('')
    const [priceEditNoteInput, setPriceEditNoteInput] = useState('')
    const [isPriceEditNoteVisible, setIsPriceEditNoteVisible] = useState(false)
    const isAdmin = user?.role === 'admin'
    const arePriceEditFieldsHidden = !isAdmin && permissionKeys.includes('pos.hideModifyPriceButton' as any)
    const isPriceBelowCostHidden = hideCosts || (!isAdmin && permissionKeys.includes('pos.hidePriceBelowCostIndicator' as any))

    const [paymentType, setPaymentType] = useState<PosPaymentType>(() => quickOrderEnabled ? 'order' : 'cash')
    const canUseOrderFreeBonus = hasCapability('orderFreeBonus')
    const hasFreeOrderBonus = hasPosOrderFreeBonus(cart)
    const showOrderFreeBonus = canUseOrderFreeBonus && paymentType === 'order'
    const [freeBonusEditorItemKey, setFreeBonusEditorItemKey] = useState<string | null>(null)
    const [freeBonusQuantityInput, setFreeBonusQuantityInput] = useState('')
    const [freeBonusUnitInput, setFreeBonusUnitInput] = useState('')
    const [mobileFreeOnlyProduct, setMobileFreeOnlyProduct] = useState<PosCatalogProduct | null>(null)
    const [isAddingMobileFreeOnlyProduct, setIsAddingMobileFreeOnlyProduct] = useState(false)
    const [digitalProvider, setDigitalProvider] = useState<'fib' | 'qicard' | 'zaincash' | 'fastpay'>('fib')
    const [paymentAccount, setPaymentAccount] = useState<PaymentAccount | null>(null)
    const paymentAccounts = usePaymentAccounts(user?.workspaceId, user?.id)
    const selectDigitalProvider = useCallback((provider: 'fib' | 'qicard' | 'zaincash' | 'fastpay') => {
        setDigitalProvider(provider)
        const linkedWallet = paymentAccounts.find((account) => (
            account.isActive
            && account.accountType === 'digital_wallet'
            && account.linkedPaymentMethod === provider
        ))
        if (linkedWallet) setPaymentAccount(linkedWallet)
    }, [paymentAccounts])
    const [isLoanRegistrationModalOpen, setIsLoanRegistrationModalOpen] = useState(false)
    const [isQuickOrderModalOpen, setIsQuickOrderModalOpen] = useState(false)
    const [quickOrderProgressStage, setQuickOrderProgressStage] = useState<QuickOrderProgressStage>(null)
    const [posLoanSavePartnerData, setPosLoanSavePartnerData] = usePendingSavePartnerPrompt()

    // Held Sales State
    const [heldSales, setHeldSales] = useState<HeldSale[]>(() => {
        const saved = localStorage.getItem('pos_held_sales')
        return saved ? JSON.parse(saved) : []
    })

    const [canScrollUp, setCanScrollUp] = useState(false)
    const [canScrollDown, setCanScrollDown] = useState(false)

    useEffect(() => {
        setPaymentType((current) => {
            if (isActivitiesCheckout) return current === 'order' || current === 'loan' ? 'cash' : current
            if (!quickOrderEnabled && current === 'order') return 'cash'
            if (quickOrderEnabled && current === 'cash') return 'order'
            return current
        })
    }, [isActivitiesCheckout, quickOrderEnabled])

    useEffect(() => {
        if (isActivitiesStorage || isServicesStorage) {
            setSelectedCategory('all')
            setShowExchangeTicker(false)
        }

        if (!isPosPaymentTypeAllowed(paymentType, {
            isActivitiesStorage: isActivitiesCheckout,
            isServicesStorage,
            quickOrderEnabled
        })) {
            setPaymentType('cash')
        }
    }, [isActivitiesCheckout, isActivitiesStorage, isServicesStorage, paymentType, quickOrderEnabled])

    useEffect(() => {
        if (!showOrderFreeBonus) {
            setFreeBonusEditorItemKey(null)
        }
    }, [showOrderFreeBonus])

    useEffect(() => {
        if (!hasFreeOrderBonus || !quickOrderEnabled || isActivitiesCheckout || paymentType === 'order') return
        setPaymentType('order')
        setPaymentAccount(null)
    }, [hasFreeOrderBonus, isActivitiesCheckout, paymentType, quickOrderEnabled])

    const resetCheckoutPaymentType = useCallback(() => {
        setPaymentType(quickOrderEnabled ? 'order' : 'cash')
    }, [quickOrderEnabled])

    // Scroll Indicator Logic (Desktop)
    const checkScroll = useCallback(() => {
        if (!cartContainerRef.current) return
        const { scrollTop, scrollHeight, clientHeight } = cartContainerRef.current
        setCanScrollUp(scrollTop > 10)
        setCanScrollDown(scrollTop + clientHeight < scrollHeight - 10)
    }, [])

    useEffect(() => {
        const container = cartContainerRef.current
        if (!container) return

        const handleScroll = () => checkScroll()
        container.addEventListener('scroll', handleScroll)

        // Watch for content changes (adding/removing items)
        const observer = new ResizeObserver(() => checkScroll())
        observer.observe(container)

        // Also observe the inner items container if possible
        const innerItems = container.querySelector('.space-y-3')
        if (innerItems) observer.observe(innerItems)

        checkScroll() // Initial check

        return () => {
            container.removeEventListener('scroll', handleScroll)
            observer.disconnect()
        }
    }, [cart.length, checkScroll])
    const [isHeldSalesModalOpen, setIsHeldSalesModalOpen] = useState(false)
    const [isSuccessModalOpen, setIsSuccessModalOpen] = useState(false)
    const [isCurrencyConversionDialogOpen, setIsCurrencyConversionDialogOpen] = useState(false)
    const [currencyConversionDraft, setCurrencyConversionDraft] = useState(true)
    const [isSavingCurrencyConversion, setIsSavingCurrencyConversion] = useState(false)
    const [completedSaleData, setCompletedSaleData] = useState<any>(null)
    const [completedActivityCheckout, setCompletedActivityCheckout] = useState<CompletedActivityCheckout | null>(null)
    const [completedQuickOrder, setCompletedQuickOrder] = useState<CompletedQuickOrder | null>(null)
    const [isQuickOrderSuccessModalOpen, setIsQuickOrderSuccessModalOpen] = useState(false)
    const buildActivityCheckoutReceiptPdf = useCallback(async (receiptQuality?: PosReceiptPrintQuality) => {
        if (!completedActivityCheckout) throw new Error('Activity transaction is not available.')

        const printLanguage = features.print_lang !== 'auto' ? features.print_lang : i18n.language
        return generateTemplatePdf({
            element: <ActivityReceiptPrintTemplate
                transaction={completedActivityCheckout.transaction}
                lines={completedActivityCheckout.lines}
                infiniteActivityIds={infiniteActivityIds}
                workspaceName={workspaceName || 'Atlas'}
                logoUrl={features.logo_url}
                iqdDisplayPreference={features.iqd_display_preference}
                labels={createActivityReceiptLabels(completedActivityCheckout.transaction, i18n.getFixedT(printLanguage))}
                locale={printLanguage}
            />,
            format: 'receipt',
            printLang: printLanguage,
            receiptQuality
        })
    }, [completedActivityCheckout, features.iqd_display_preference, features.logo_url, features.print_lang, i18n, infiniteActivityIds, workspaceName])

    const saveCompletedActivityNote = useCallback(async (notes: string) => {
        if (!user || !completedActivityCheckout) return
        const transaction = await updateActivityTransactionNotes(user.workspaceId, completedActivityCheckout.transaction.id, notes)

        setCompletedActivityCheckout((current) => current?.transaction.id === transaction.id
            ? { ...current, transaction }
            : current)
        setCompletedSaleData((current: any) => current?.id === transaction.id
            ? { ...current, notes: transaction.notes, invoiceid: transaction.transactionNo }
            : current)
    }, [completedActivityCheckout, user])
    const [showExchangeTicker, setShowExchangeTicker] = useState(() => {
        const saved = localStorage.getItem('pos_show_exchange_ticker')
        if (saved !== null) return saved === 'true'
        // Default to ON only if we started in a mobile layout
        return window.innerWidth < 1024
    })

    useEffect(() => {
        localStorage.setItem('pos_show_exchange_ticker', String(showExchangeTicker))
    }, [showExchangeTicker])
    const [discountValue, setDiscountValue] = useState<string>('')
    const [discountType, setDiscountType] = useState<'percent' | 'amount'>('amount')

    useEffect(() => {
        localStorage.setItem('pos_held_sales', JSON.stringify(heldSales))
    }, [heldSales])

    // Cart resizing state
    const [cartWidth, setCartWidth] = useState<number>(() => {
        const saved = localStorage.getItem('pos_cart_width')
        return saved ? parseInt(saved, 10) : 502
    })
    // Keep both panes useful on landscape tablets even when this device has a
    // wider cart size saved from a desktop terminal.
    const cartPanelWidth = isTabletLayout ? Math.min(cartWidth, 440) : cartWidth
    const [isResizing, setIsResizing] = useState(false)

    const handleMouseDown = useCallback((e: React.MouseEvent) => {
        e.preventDefault()
        setIsResizing(true)
        document.body.style.cursor = 'col-resize'
        document.body.style.userSelect = 'none'
    }, [])

    const handleMouseUp = useCallback(() => {
        setIsResizing(false)
        document.body.style.cursor = ''
        document.body.style.userSelect = ''

        // Sync the temporary DOM width back to React state on release
        if (sidebarRef.current && !isLayoutMobile && !isTabletLayout) {
            const finalWidth = sidebarRef.current.offsetWidth
            setCartWidth(finalWidth)
            localStorage.setItem('pos_cart_width', finalWidth.toString())
        }
    }, [isLayoutMobile, isTabletLayout])

    const handleMouseMove = useCallback((e: MouseEvent) => {
        if (!isResizing || isLayoutMobile || isTabletLayout) return
        const newWidth = isRTL ? e.clientX : window.innerWidth - e.clientX
        if (newWidth >= 384 && newWidth <= 800) {
            if (sidebarRef.current) {
                // Bypass React state for 60fps responsiveness during drag
                sidebarRef.current.style.width = `${newWidth}px`
            }
        }
    }, [isResizing, isRTL, isLayoutMobile, isTabletLayout])

    useEffect(() => {
        if (isResizing) {
            window.addEventListener('mousemove', handleMouseMove)
            window.addEventListener('mouseup', handleMouseUp)
        } else {
            window.removeEventListener('mousemove', handleMouseMove)
            window.removeEventListener('mouseup', handleMouseUp)
            localStorage.setItem('pos_cart_width', cartWidth.toString())
        }
        return () => {
            window.removeEventListener('mousemove', handleMouseMove)
            window.removeEventListener('mouseup', handleMouseUp)
        }
    }, [isResizing, handleMouseMove, handleMouseUp, cartWidth])

    // Filter products
    const localMatches = useLocalProductMatches(user?.workspaceId, sellableProducts, {
        search, category: selectedCategory, storageId: selectedStorageId || undefined, sortByName: true
    }, !isActivitiesStorage)
    const filteredProducts = useMemo(() => {
        if (localMatches) return localMatches
        const normalizedSearch = search.trim().toLowerCase()

        return sellableProducts.filter((p) => {
            const matchesSearch = !normalizedSearch ||
                (p.name || '').toLowerCase().includes(normalizedSearch) ||
                (p.sku || '').toLowerCase().includes(normalizedSearch)

            // Storage Filter
            if (selectedStorageId && p.storageId !== selectedStorageId) {
                return false
            }

            if (selectedCategory !== 'all') {
                if (selectedCategory === 'none') {
                    return matchesSearch && getProductCategoryIds(p).length === 0
                }
                return matchesSearch && getProductCategoryIds(p).includes(selectedCategory)
            }
            return matchesSearch
        }).sort((left, right) => (left.name || '').localeCompare(right.name || ''))
    }, [localMatches, search, selectedCategory, selectedStorageId, sellableProducts])
    const catalogGridColumns = isLayoutMobile ? getGridColumns() : catalogColumns
    const filteredProductRows = useMemo(() => {
        const columns = Math.max(1, catalogGridColumns)
        const rows: PosCatalogProduct[][] = []
        for (let index = 0; index < filteredProducts.length; index += columns) {
            rows.push(filteredProducts.slice(index, index + columns))
        }
        return rows
    }, [catalogGridColumns, filteredProducts])

    const barcodeMap = useMemo(() => {
        const map = new Map<string, string>()
        const scannableProductIds = new Set(scannableProducts.map((product) => product.id))
        for (const barcodeRow of productBarcodes) {
            if (scannableProductIds.has(barcodeRow.productId)) {
                addBarcodeLookupCode(map, barcodeRow.barcode, barcodeRow.productId, barcodeRow.isPrimary)
            }
        }
        for (const product of scannableProducts) {
            addBarcodeLookupCode(map, product.barcode, product.id)
            for (const barcode of product.barcodes ?? []) {
                addBarcodeLookupCode(map, barcode, product.id)
            }
        }
        for (const uom of productUoms) {
            if (!uom.isActive || uom.isDeleted || !scannableProductIds.has(uom.productId)) continue
            addBarcodeLookupCode(map, uom.barcode, uom.productId, true)
            addBarcodeLookupCode(map, uom.sku, uom.productId, true)
        }
        return map
    }, [productBarcodes, productUoms, scannableProducts])

    const catalogBarcodeMap = useMemo(() => {
        const map = new Map<string, string>()
        const catalogProductIds = new Set(catalogScannableProducts.map((product) => product.id))

        for (const barcodeRow of productBarcodes) {
            if (catalogProductIds.has(barcodeRow.productId)) {
                addBarcodeLookupCode(map, barcodeRow.barcode, barcodeRow.productId, barcodeRow.isPrimary)
            }
        }
        for (const product of catalogScannableProducts) {
            addBarcodeLookupCode(map, product.barcode, product.id)
            for (const barcode of product.barcodes ?? []) {
                addBarcodeLookupCode(map, barcode, product.id)
            }
        }
        for (const uom of productUoms) {
            if (!uom.isActive || uom.isDeleted || !catalogProductIds.has(uom.productId)) continue
            addBarcodeLookupCode(map, uom.barcode, uom.productId, true)
            addBarcodeLookupCode(map, uom.sku, uom.productId, true)
        }
        return map
    }, [catalogScannableProducts, productBarcodes, productUoms])

    const findCatalogProductByScanCode = useCallback((scannedValue: string) => {
        if (isServicesStorage || isActivitiesStorage) return undefined
        return findPosBarcodeCandidates(scannedValue, catalogScannableProducts, catalogBarcodeMap)[0]
    }, [catalogBarcodeMap, catalogScannableProducts, isActivitiesStorage, isServicesStorage])

    const findAccessibleAlternateStock = useCallback((productId: string, currentStorageId?: string | null) => {
        const alternate = (inventoryProductsById.get(productId) ?? [])
            .map((product) => ({
                product,
                quantity: getStockSourceAvailability(product).inventoryQuantity
            }))
            .filter(({ product, quantity }) => (
                product.storageId !== currentStorageId
                && storageAccess.canAccessStorage(product.storageId)
                && Number.isFinite(quantity)
                && quantity > 0.000001
            ))
            .sort((left, right) => right.quantity - left.quantity)[0]
        if (!alternate) return undefined

        const storage = storages.find((candidate) => (
            candidate.id === alternate.product.storageId
            && storageAccess.canAccessStorage(candidate.id)
        ))
        if (!storage) return undefined
        return { quantity: alternate.quantity, storageName: storage.name }
    }, [getStockSourceAvailability, inventoryProductsById, storageAccess, storages])

    const barcodeUomMap = useMemo(() => {
        const map = new Map<string, string>()
        for (const uom of productUoms) {
            if (!uom.isActive || uom.isDeleted || !uom.barcode) continue
            const normalized = normalizeBarcodeScannerText(uom.barcode)
            if (normalized) {
                map.set(normalized, uom.id)
                map.set(normalized.toLowerCase(), uom.id)
            }
            if (uom.sku) {
                const normalizedSku = normalizeBarcodeScannerText(uom.sku)
                if (normalizedSku) {
                    map.set(normalizedSku, uom.id)
                    map.set(normalizedSku.toLowerCase(), uom.id)
                }
            }
        }
        return map
    }, [productUoms])

    const knownScannerCodeIndex = useMemo(() => {
        const codes: string[] = []
        const catalogProductIds = new Set(catalogScannableProducts.map((product) => product.id))

        for (const barcodeRow of productBarcodes) {
            if (scannableProducts.some((product) => product.id === barcodeRow.productId)) {
                codes.push(barcodeRow.barcode)
            }
        }

        for (const product of scannableProducts) {
            codes.push(product.sku, product.barcode ?? '')
            codes.push(...(product.barcodes ?? []))
        }
        for (const uom of productUoms) {
            if (uom.isActive && !uom.isDeleted) codes.push(uom.sku ?? '', uom.barcode ?? '')
        }

        for (const barcodeRow of productBarcodes) {
            if (catalogProductIds.has(barcodeRow.productId)) {
                codes.push(barcodeRow.barcode)
            }
        }
        for (const product of catalogScannableProducts) {
            codes.push(product.sku, product.barcode ?? '')
            codes.push(...(product.barcodes ?? []))
        }

        return createBarcodeScannerCodeIndex(codes)
    }, [catalogScannableProducts, productBarcodes, productUoms, scannableProducts])

    const canImmediatelySubmitDeviceScan = useCallback((value: string) => {
        // Treat a recognized, unambiguous code as the end of a scan. If a code
        // can also be the prefix of a longer barcode, keep collecting keys so a
        // scanner without an Enter suffix cannot submit the shorter item early.
        return shouldCommitBarcodeScannerValue(value, knownScannerCodeIndex)
    }, [knownScannerCodeIndex])

    const getDisplayImageUrl = (url?: string) => getProductImageDisplayUrl(url)


    const quickOrderCommissionExchangeRates = useMemo(
        () => buildOrderExchangeRatesSnapshot({ exchangeData, eurRates, tryRates }),
        [eurRates, exchangeData, tryRates]
    )

    const currencyConversionEnabled = features.pos_convert_to_workspace_currency
    const cartCurrencies = useMemo(() => Array.from(new Set(
        cart.map((item) => getPosCartItemCurrency(
            item,
            getEffectiveProductCurrency(findStockProduct(item.product_id, item.storageId))
        ))
    )), [cart, findStockProduct, getEffectiveProductCurrency])
    const hasExplicitCurrencyOverrides = cart.some((item) => !!item.price_currency_override)
    // Let a homogeneous cart of explicit line overrides settle in that currency.
    // Mixed carts still need one common currency for their payment total.
    const allCartLinesExplicitlyUseOneCurrency = cart.length > 0
        && cart.every((item) => !!item.price_currency_override)
        && cartCurrencies.length === 1
    const hasMixedUnmodifiedCartCurrencies = new Set(cart
        .filter((item) => !item.price_currency_override)
        .map((item) => getPosCartItemCurrency(
            item,
            getEffectiveProductCurrency(findStockProduct(item.product_id, item.storageId))
        ))).size > 1
    const unmodifiedCartCurrency = cart.find((item) => !item.price_currency_override)
    const settlementCurrency = (currencyConversionEnabled || cartCurrencies.length === 0
        ? allCartLinesExplicitlyUseOneCurrency
            ? cartCurrencies[0]
            : features.default_currency || 'usd'
        : unmodifiedCartCurrency
            ? getPosCartItemCurrency(unmodifiedCartCurrency, features.default_currency || 'usd')
            : cartCurrencies[0]) as CurrencyCode

    const openCurrencyConversionSettings = useCallback(() => {
        if (!isAdmin || isActivitiesCheckout || isServicesStorage) return
        setCurrencyConversionDraft(features.pos_convert_to_workspace_currency)
        setIsCurrencyConversionDialogOpen(true)
    }, [features.pos_convert_to_workspace_currency, isActivitiesCheckout, isActivitiesStorage, isServicesStorage, isAdmin])

    const saveCurrencyConversionSettings = useCallback(async () => {
        if (!isAdmin || !user) return

        setIsSavingCurrencyConversion(true)
        try {
            await updateSettings({ pos_convert_to_workspace_currency: currencyConversionDraft })
            setIsCurrencyConversionDialogOpen(false)
            toast({
                title: t('messages.success'),
                description: currencyConversionDraft
                    ? t('pos.currencyConversionEnabled', 'POS sales will be converted to the workspace currency.')
                    : t('pos.currencyConversionDisabled', 'POS sales will be recorded in the product currency without conversion.')
            })
        } catch (error) {
            const normalized = normalizeSupabaseActionError(error)
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: normalized.message || t('pos.currencyConversionSaveFailed', 'Could not update the POS currency conversion setting.')
            })
        } finally {
            setIsSavingCurrencyConversion(false)
        }
    }, [currencyConversionDraft, isAdmin, t, toast, updateSettings, user])

    const convertPrice = useCallback((amount: number, from: CurrencyCode, to: CurrencyCode) => convertPosPrice(amount, from, to, {
        usdIqd: exchangeData, eurIqd: eurRates.eur_iqd, usdEur: eurRates.usd_eur,
        tryIqd: tryRates.try_iqd, usdTry: tryRates.usd_try
    }), [exchangeData, eurRates, tryRates])

    const posExchangeRates = useMemo(() => {
        const timestamp = new Date().toISOString()
        const normalizeRate = (entry: { rate: number; source?: string; timestamp?: string } | null | undefined) => entry
            ? { rate: entry.rate, source: entry.source || 'unknown', timestamp: entry.timestamp || timestamp }
            : null
        return {
            usdIqd: normalizeRate(exchangeData),
            eurIqd: normalizeRate(eurRates.eur_iqd),
            tryIqd: normalizeRate(tryRates.try_iqd),
            usdEur: normalizeRate(eurRates.usd_eur),
            usdTry: normalizeRate(tryRates.usd_try),
        }
    }, [eurRates.eur_iqd, eurRates.usd_eur, exchangeData, tryRates.try_iqd, tryRates.usd_try])

    const priceEditSessionRef = useRef<{
        baseAmount: number
        baseCurrency: CurrencyCode
        rates: typeof posExchangeRates | null
        manuallyEdited: boolean
    } | null>(null)

    const buildPosCheckoutExchangeSnapshot = useCallback((items: CartItem[], settlement: CurrencyCode) => {
        const lineCurrencies = new Set(items.map((item) => getPosCartItemCurrency(
            item,
            getEffectiveProductCurrency(findStockProduct(item.product_id, item.storageId))
        )))
        const settlementSnapshots = buildCheckoutRatesSnapshot(lineCurrencies, settlement, posExchangeRates)
        const usedSnapshots = [
            ...settlementSnapshots,
            ...items.flatMap((item) => item.price_currency_exchange_snapshot ?? []),
        ]
        const byPair = new Map<string, ExchangeRateSnapshot>()
        for (const snapshot of usedSnapshots) byPair.set(snapshot.pair.toUpperCase(), snapshot)
        return [...byPair.values()]
    }, [findStockProduct, getEffectiveProductCurrency, posExchangeRates])

    const buildPriceCurrencyExchangeSnapshot = useCallback((
        from: CurrencyCode,
        to: CurrencyCode,
        rates: typeof posExchangeRates = posExchangeRates
    ) => {
        const snapshot = buildExchangeRateSnapshot(from, to, rates)
        return snapshot ? [snapshot] : []
    }, [posExchangeRates])

    const getCartMinimumPriceViolation = useCallback((item: CartItem) => {
        if (user?.role !== 'staff') return null
        const product = findStockProduct(item.product_id, item.storageId)
        const minimumSellingPrice = item.minimum_selling_price_snapshot
            ?? (product?.minimumSellingPrice == null ? null : product.minimumSellingPrice * (item.unit_factor ?? 1))
        if (!product || minimumSellingPrice == null) return null

        const effectiveCurrency = getPosCartItemCurrency(item, getEffectiveProductCurrency(product))
        const minimumCurrency = item.minimum_selling_price_currency_snapshot ?? product.currency
        const posRates = {
            usdIqd: exchangeData, eurIqd: eurRates.eur_iqd, usdEur: eurRates.usd_eur,
            tryIqd: tryRates.try_iqd, usdTry: tryRates.usd_try
        }
        if (!hasPosConversionRate(effectiveCurrency, product.currency, posRates)
            || !hasPosConversionRate(minimumCurrency, product.currency, posRates)) {
            return { product, minimumSellingPrice, currency: product.currency, currencyUnavailable: true }
        }
        const effectivePriceInProductCurrency = convertPrice(
            getCartEffectivePrice(item),
            effectiveCurrency,
            product.currency
        )
        const lineMinimum = convertPrice(minimumSellingPrice, minimumCurrency, product.currency)
        return isBelowMinimumSellingPrice(user.role, effectivePriceInProductCurrency, lineMinimum)
            ? { product, minimumSellingPrice: lineMinimum, currency: product.currency }
            : null
    }, [convertPrice, exchangeData, eurRates.eur_iqd, eurRates.usd_eur, findStockProduct, getEffectiveProductCurrency, tryRates.try_iqd, tryRates.usd_try, user?.role])

    const minimumPriceValidationItems = useMemo(() => cart.flatMap((item) => {
        const product = findStockProduct(item.product_id, item.storageId)
        if (!product) return []
        const effectiveCurrency = getPosCartItemCurrency(item, getEffectiveProductCurrency(product))
        const posRates = {
            usdIqd: exchangeData, eurIqd: eurRates.eur_iqd, usdEur: eurRates.usd_eur,
            tryIqd: tryRates.try_iqd, usdTry: tryRates.usd_try
        }
        const hasProductCurrencyRate = hasPosConversionRate(effectiveCurrency, product.currency, posRates)
        const minimumSellingPrice = item.minimum_selling_price_snapshot
        const minimumCurrency = item.minimum_selling_price_currency_snapshot ?? product.currency
        const hasMinimumPriceCurrencyRate = minimumSellingPrice == null
            || hasPosConversionRate(minimumCurrency, product.currency, posRates)
        return [{
            productId: product.id,
            effectiveSellingPrice: convertPrice(getCartEffectivePrice(item), effectiveCurrency, product.currency),
            unitFactor: item.unit_factor ?? 1,
            minimumSellingPrice: minimumSellingPrice == null || !hasMinimumPriceCurrencyRate
                ? null
                : convertPrice(minimumSellingPrice, minimumCurrency, product.currency),
            sellingUomId: item.selling_uom_id ?? null,
            currency: hasProductCurrencyRate && hasMinimumPriceCurrencyRate ? product.currency : effectiveCurrency
        }]
    }), [cart, convertPrice, exchangeData, eurRates.eur_iqd, eurRates.usd_eur, findStockProduct, getEffectiveProductCurrency, tryRates.try_iqd, tryRates.usd_try])
    const hasMinimumSellingPriceViolation = useMemo(
        () => cart.some((item) => getCartMinimumPriceViolation(item) !== null),
        [cart, getCartMinimumPriceViolation]
    )

    // Calculate totals
    const totalAmount = cart.reduce((sum, item) => {
        const product = findStockProduct(item.product_id, item.storageId)
        const itemCurrency = getPosCartItemCurrency(item, (product?.currency ?? 'usd') as CurrencyCode)
        const basePrice = getCartEffectivePrice(item)
        const converted = convertPrice(basePrice, itemCurrency, settlementCurrency)
        return sum + (converted * item.quantity)
    }, 0)
    const isFreeOnlyQuickOrder = isFreeOnlyPosQuickOrder(cart, totalAmount)
    const originalSubtotal = cart.reduce((sum, item) => {
        const product = findStockProduct(item.product_id, item.storageId)
        const itemCurrency = getPosCartItemCurrency(item, (product?.currency ?? 'usd') as CurrencyCode)
        const converted = convertPrice(getCartBasePrice(item), itemCurrency, settlementCurrency)
        return sum + (converted * item.quantity)
    }, 0)
    const cartLineCount = cart.length
    const totalItems = cart.reduce(
        (sum, item) => sum + item.quantity + getOrderLineFreeBonusQuantity(item),
        0
    )

    // Check if any cart item requires a missing exchange rate
    // hasTrulyMissingRates: no rate at all (red alert, blocks checkout)
    // hasLoadingRates: rate cached but context is refreshing (yellow alert, allows checkout)
    const rateCheck = (() => {
        if (cart.length === 0) return { hasTrulyMissingRates: false, hasLoadingRates: false }

        let trulyMissing = false
        let loading = false

        for (const item of cart) {
            const product = findStockProduct(item.product_id, item.storageId)
            const itemCurrency = getPosCartItemCurrency(item, (product?.currency || 'usd') as CurrencyCode)
            if (itemCurrency === settlementCurrency) continue
            const rateAvailable = hasPosConversionRate(itemCurrency, settlementCurrency, posExchangeRates)
            if (!rateAvailable) {
                if (status === 'loading') loading = true
                else trulyMissing = true
            } else if (status === 'loading') {
                loading = true
            }
        }

        return { hasTrulyMissingRates: trulyMissing, hasLoadingRates: loading }
    })()

    const { hasTrulyMissingRates, hasLoadingRates } = rateCheck

    // A pre-print is a receipt-only snapshot. It deliberately does not call
    // checkout, reserve inventory, or create a sales-history record.
    const preprintReceiptData = useMemo(() => {
        if (!user || cart.length === 0 || isActivitiesCheckout || paymentType === 'order') {
            return null
        }

        const printedAt = new Date().toISOString()
        const previewId = generateId()
        const exchangeRatesSnapshot = currencyConversionEnabled || hasExplicitCurrencyOverrides
            ? buildPosCheckoutExchangeSnapshot(cart, settlementCurrency)
            : []
        const paymentMethod = paymentType === 'cash'
            ? 'cash'
            : paymentType === 'loan'
                ? 'loan'
                : digitalProvider

        const receiptData = mapSaleToUniversal({
            id: previewId,
            workspace_id: user.workspaceId,
            cashier_id: user.id,
            cashier_name: user.name || '',
            created_at: printedAt,
            total_amount: totalAmount,
            settlement_currency: settlementCurrency,
            currency_conversion_applied: currencyConversionEnabled || exchangeRatesSnapshot.length > 0,
            sales_exchange: exchangeSnapshotsToPayloads(exchangeRatesSnapshot),
            origin: 'pos',
            payment_method: paymentMethod,
            items: cart.map((item) => {
                const product = findStockProduct(item.product_id, item.storageId)
                const sourceCurrency = (item.effective_currency ?? getEffectiveProductCurrency(product)) as CurrencyCode
                const originalCurrency = getPosCartItemCurrency(item, sourceCurrency)
                const effectivePrice = getCartEffectivePrice(item)
                const convertedUnitPrice = convertPrice(effectivePrice, originalCurrency, settlementCurrency)

                return {
                    id: generateId(),
                    sale_id: previewId,
                    created_at: printedAt,
                    updated_at: printedAt,
                    product_id: item.product_id,
                    storage_id: item.storageId || selectedStorageId || null,
                    product_name: formatPosServiceName(product?.name || item.name || 'Unknown', item.is_service ? item.service_name_suffix : undefined),
                    product_sku: product?.sku || '',
                    product: product ? {
                        ...product,
                        name: formatPosServiceName(product.name, item.is_service ? item.service_name_suffix : undefined),
                        can_be_returned: true
                    } : undefined,
                    quantity: item.quantity,
                    unit_price: effectivePrice,
                    total_price: effectivePrice * item.quantity,
                    original_currency: originalCurrency,
                    original_unit_price: convertPrice(item.price, sourceCurrency, originalCurrency),
                    converted_unit_price: convertedUnitPrice,
                    settlement_currency: settlementCurrency,
                    negotiated_price: item.negotiated_price,
                    metadata: item.price_currency_override ? {
                        posPriceCurrencyOverride: {
                            sourceCurrency,
                            selectedCurrency: item.price_currency_override,
                            sourceUnitPrice: item.price,
                            validationPriceInProductCurrency: product
                                ? convertPrice(effectivePrice, originalCurrency, product.currency)
                                : effectivePrice,
                            exchangeRates: item.price_currency_exchange_snapshot ?? [],
                        }
                    } : null,
                }
            })
        } as any)

        return {
            ...receiptData,
            invoiceid: `PRE-${previewId.slice(0, 8).toUpperCase()}`
        }
    }, [
        cart,
        buildPosCheckoutExchangeSnapshot,
        convertPrice,
        currencyConversionEnabled,
        digitalProvider,
        findStockProduct,
        getEffectiveProductCurrency,
        hasExplicitCurrencyOverrides,
        isActivitiesCheckout,
        paymentType,
        selectedStorageId,
        settlementCurrency,
        totalAmount,
        user,
    ])
    const canPreprintReceipt = showPreprintReceipt && !!preprintReceiptData && hasPermission('global.print' as any)
    const {
        buildReceiptPdf: buildPreprintReceiptPdf,
        isLoadingPrimaryReceiptTemplate: isLoadingPreprintTemplate,
        printReceipt: printPreprintReceipt,
    } = usePosReceiptPrinter({
        saleData: preprintReceiptData,
        features,
        enabled: canPreprintReceipt,
    })
    const handlePreprintReceipt = useCallback(async () => {
        if (!preprintReceiptData || !hasPermission('global.print' as any) || isPreprinting) return
        setIsPreprinting(true)
        try {
            await printPosPreprintReceipt({
                saleData: preprintReceiptData,
                pdfBuilder: buildPreprintReceiptPdf,
                printReceipt: printPreprintReceipt,
            })
        } catch (error) {
            console.error('[POS] Failed to print pre-print receipt:', error)
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.preprintReceiptFailed', { defaultValue: 'Could not print the pre-print receipt.' }),
            })
        } finally {
            setIsPreprinting(false)
        }
    }, [buildPreprintReceiptPdf, hasPermission, isPreprinting, preprintReceiptData, printPreprintReceipt, t, toast])

    // Reapply when the discount changes or its source cart changes. originalSubtotal
    // uses base prices, so the negotiated prices created here do not retrigger it.
    useEffect(() => {
        setCart(prev => applyPosBulkDiscount(prev, discountValue, discountType, originalSubtotal))
    }, [discountValue, discountType, originalSubtotal, cartLineCount])

    // Keyboard Navigation Effect
    useEffect(() => {
        if (!isPosKeyboardSelectionEnabled) return

        const handleNavigation = (e: KeyboardEvent) => {
            // Disable if modals are open
            if (isCameraProductScannerOpenRef.current || isSkuModalOpen || isBarcodeModalOpen || isPosAdjustOpen || editingPriceItemKey) return

            // If search is focused, only handle Escape and Enter
            if (document.activeElement === searchInputRef.current) {
                if (e.key === 'Escape') {
                    searchInputRef.current?.blur()
                    setFocusedSection('grid')
                    setFocusedProductIndex(0)
                    e.preventDefault()
                } else if (e.key === 'Enter') {
                    searchInputRef.current?.blur()
                    setFocusedSection('grid')
                    setFocusedProductIndex(0)
                    e.preventDefault()
                }
                return
            }


            const cols = getGridColumns()

            // CART SECTION NAVIGATION
            if (focusedSection === 'cart') {
                switch (e.key) {
                    case 'ArrowUp':
                        e.preventDefault()
                        setFocusedCartIndex(prev => Math.max(0, prev - 1))
                        break
                    case 'ArrowDown':
                        e.preventDefault()
                        setFocusedCartIndex(prev => Math.min(cart.length - 1, prev + 1))
                        break
                    case 'ArrowRight':
                        e.preventDefault()
                        if (focusedCartIndex >= 0 && focusedCartIndex < cart.length) {
                            updateQuantity(getCartItemKey(cart[focusedCartIndex]), 1)
                        }
                        break
                    case 'ArrowLeft':
                        e.preventDefault()
                        if (focusedCartIndex >= 0 && focusedCartIndex < cart.length) {
                            updateQuantity(getCartItemKey(cart[focusedCartIndex]), -1)
                        }
                        break
                    case 'Escape':
                        e.preventDefault()
                        if (focusedCartIndex >= 0 && focusedCartIndex < cart.length) {
                            removeFromCart(getCartItemKey(cart[focusedCartIndex]))
                            // Adjust index if needed
                            if (focusedCartIndex >= cart.length - 1) {
                                setFocusedCartIndex(Math.max(0, cart.length - 2))
                            }
                        }
                        break
                    case 'Enter':
                        e.preventDefault()
                        const now = Date.now()
                        if (now - lastEnterTime.current < 500) {
                            // Double Enter - checkout
                            handleCheckout()
                            lastEnterTime.current = 0
                        } else {
                            lastEnterTime.current = now
                        }
                        break
                    case 'Tab':
                        e.preventDefault()
                        setFocusedSection('grid')
                        setFocusedCartIndex(-1)
                        if (focusedProductIndex < 0) setFocusedProductIndex(0)
                        break
                }
                // Scroll cart item into view
                if (focusedCartIndex >= 0 && cartItemRefs.current[focusedCartIndex]) {
                    cartItemRefs.current[focusedCartIndex]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
                }
                return
            }

            // GRID SECTION NAVIGATION
            let newIndex = focusedProductIndex

            switch (e.key) {
                case 'ArrowRight':
                    newIndex = Math.min(filteredProducts.length - 1, focusedProductIndex + 1)
                    e.preventDefault()
                    break
                case 'ArrowLeft':
                    newIndex = Math.max(0, focusedProductIndex - 1)
                    e.preventDefault()
                    break
                case 'ArrowDown':
                    newIndex = Math.min(filteredProducts.length - 1, focusedProductIndex + cols)
                    e.preventDefault()
                    break
                case 'ArrowUp':
                    newIndex = Math.max(0, focusedProductIndex - cols)
                    e.preventDefault()
                    break
                case ' ': // Space to Add
                case 'Enter':
                    if (focusedProductIndex >= 0 && focusedProductIndex < filteredProducts.length) {
                        const product = filteredProducts[focusedProductIndex]
                        if (product.hasBatches && !product.isInfiniteActivity && !isService(product)) {
                            setStockSourceSelectionProduct(product)
                        } else {
                            addToCart(product)
                        }
                        e.preventDefault()

                        // Visual feedback animation on the button
                        const btn = productRefs.current[focusedProductIndex]
                        if (btn) {
                            btn.classList.add('ring-4', 'ring-primary/50', 'scale-95')
                            setTimeout(() => btn.classList.remove('ring-4', 'ring-primary/50', 'scale-95'), 150)
                        }
                    }
                    break
                case 'Tab':
                    e.preventDefault()
                    // Switch to cart section
                    if (cart.length > 0) {
                        setFocusedSection('cart')
                        setFocusedCartIndex(0)
                        setFocusedProductIndex(-1)
                    }
                    break
                case 'Escape':
                    // Clear search if any
                    if (search) {
                        setSearch('')
                        e.preventDefault()
                    }
                    break
            }

            if (newIndex !== focusedProductIndex) {
                setFocusedProductIndex(newIndex)
                catalogGridRef.current?.scrollToIndex(Math.floor(newIndex / Math.max(1, cols)))
                // Scroll into view
                const el = productRefs.current[newIndex]
                if (el) {
                    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
                }
            }
        }

        window.addEventListener('keydown', handleNavigation)
        return () => window.removeEventListener('keydown', handleNavigation)
    }, [isPosKeyboardSelectionEnabled, isSkuModalOpen, isBarcodeModalOpen, isCameraProductScannerOpen, isPosAdjustOpen, editingPriceItemKey, focusedProductIndex, focusedSection, focusedCartIndex, filteredProducts, cart, search, getCartItemKey])

    // Hotkey listener
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (isCameraProductScannerOpenRef.current) return
            // Automatic keyboard-wedge scanning must classify the opening
            // characters before they are allowed to trigger POS shortcuts.
            if (isDeviceScannerAutoEnabled) return

            const skuHotkey = localStorage.getItem('pos_hotkey') || ''
            const barcodeHotkey = localStorage.getItem('barcode_hotkey') || ''

            if (e.key.toLowerCase() === skuHotkey.toLowerCase() && !isSkuModalOpen && !isBarcodeModalOpen && !isCameraProductScannerOpen) {
                e.preventDefault()
                setIsSkuModalOpen(true)
            }
            if (e.key.toLowerCase() === barcodeHotkey.toLowerCase() && !isBarcodeModalOpen && !isSkuModalOpen && !isCameraProductScannerOpen) {
                e.preventDefault()
                setIsBarcodeModalOpen(true)
            }
        }
        window.addEventListener('keydown', handleKeyDown)
        return () => window.removeEventListener('keydown', handleKeyDown)
    }, [isSkuModalOpen, isBarcodeModalOpen, isDeviceScannerAutoEnabled, isCameraProductScannerOpen])

    // Fetch cameras
    useEffect(() => {
        if (isBarcodeModalOpen || isCameraProductScannerOpen) {
            if (!navigator.mediaDevices?.enumerateDevices) {
                setCameras([])
                return
            }
            navigator.mediaDevices.enumerateDevices().then(devices => {
                const videoDevices = devices.filter(d => d.kind === 'videoinput')
                setCameras(videoDevices)
                if (isBarcodeModalOpen && !selectedCameraId && videoDevices.length > 0) {
                    setSelectedCameraId(videoDevices[0].deviceId)
                }
            }).catch(err => {
                console.error('Error listing cameras:', err)
            })
        }
    }, [isBarcodeModalOpen, isCameraProductScannerOpen, selectedCameraId])

    // Focus SKU input when modal opens
    useEffect(() => {
        if (isSkuModalOpen && skuInputRef.current) {
            setTimeout(() => skuInputRef.current?.focus(), 100)
        }
    }, [isSkuModalOpen])

    // Auto-scroll cart to bottom on desktop when items are added
    useEffect(() => {
        if (!isLayoutMobile && cart.length > 0 && cartContainerRef.current) {
            cartContainerRef.current.scrollTo({
                top: cartContainerRef.current.scrollHeight,
                behavior: 'smooth'
            });
        }
    }, [cart.length, isLayoutMobile])

    const getActiveDiscountForProduct = useCallback((product: PosCatalogProduct, basePrice: number, currency: CurrencyCode) => {
        if (product.isInfiniteActivity === true) return null

        return resolveDiscountForPrice(product, {
            priceBookId: selectedPriceBookId || null,
            basePrice,
            currency
        })
    }, [resolveDiscountForPrice, selectedPriceBookId])

    const toastInsufficientStock = useCallback((product: Pick<PosCatalogProduct, 'id' | 'name'>, storageId?: string | null) => {
        const resolvedStorageId = storageId || selectedStorageId
        const storageName = storages.find((storage) => storage.id === resolvedStorageId)?.name
            || t('pos.unknownStorage', { defaultValue: 'Unknown storage' })
        const alternateStock = findAccessibleAlternateStock(product.id, resolvedStorageId)
        toast({
            variant: 'destructive',
            title: t('messages.error'),
            description: alternateStock
                ? t('pos.insufficientStockWithAlternate', {
                    productName: product.name,
                    storageName,
                    availableQuantity: new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 6 }).format(alternateStock.quantity),
                    alternateStorageName: alternateStock.storageName
                })
                : t('pos.insufficientStock', { productName: product.name, storageName })
        })
        hapticTrigger('error')
    }, [findAccessibleAlternateStock, hapticTrigger, i18n.language, selectedStorageId, storages, t, toast])

    const addSelectedUnitToCart = useCallback((
        product: PosCatalogProduct,
        unitSelection?: PosUnitSelection,
        stockSource?: PosStockSourceSelection | null
    ): boolean => {
        const isInfiniteActivity = product.isInfiniteActivity === true
        const isNonInventoryService = isService(product)
        if (!canAddPosCartItemFromStorage(cart, product.storageId, ACTIVITIES_STORAGE_ID)) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.activitiesSeparateCart', {
                    defaultValue: 'Activities must be checked out separately from products and services.'
                })
            })
            return false
        }
        const pricingProduct = getProductForStockSource(product, stockSource)
        const priceBookPricing = isInfiniteActivity ? null : getPriceBookPricing(product)
        const effectivePrice = unitSelection?.price ?? priceBookPricing?.price ?? pricingProduct.price
        const effectiveCurrency = (unitSelection?.currency ?? priceBookPricing?.currency ?? pricingProduct.currency) as CurrencyCode
        const effectiveCostPrice = unitSelection?.costPrice ?? priceBookPricing?.costPrice ?? pricingProduct.costPrice
        const sellingFactor = unitSelection?.factor ?? 1
        const sourcePosition = `${product.id}:${product.storageId}`
        const sourceReservation = sourceAvailabilityByPosition.get(sourcePosition)
        const sourceAvailability = !isInfiniteActivity && !isNonInventoryService
            ? getStockSourceAvailability(product)
            : null
        const availableSourceQuantity = stockSource?.type === 'batch'
            ? sourceAvailability?.batches.find((batch) => batch.id === stockSource.batch.id)?.availableQuantity ?? 0
            : stockSource?.type === 'regular'
                ? sourceAvailability?.regularQuantity ?? 0
                : sourceAvailability?.inventoryQuantity ?? product.inventoryQuantity
        const maxSellingQuantity = (isInfiniteActivity || isNonInventoryService || hasRemoteStockAuthority)
            && !(stockSource && product.hasBatches)
            ? ACTIVITY_POS_QUANTITY_LIMIT
            : inventoryQuantityToSellingAvailability(availableSourceQuantity, sellingFactor)
        if (!canSelectProduct(product)) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('businessPartners.agent.productCategoryExcluded', { defaultValue: 'This product category is not available to this user.' })
            })
            hapticTrigger('error')
            return false
        }
        const committedInventoryQuantity = cart
            .filter((item) => item.product_id === product.id && item.storageId === product.storageId)
            .reduce((sum, item) => sum + getCartInventoryQuantity(item), 0)
        if (!hasRemoteStockAuthority && !isInfiniteActivity && !isNonInventoryService
            && committedInventoryQuantity + sellingFactor > product.inventoryQuantity + 0.000001) {
            toastInsufficientStock(product, product.storageId)
            return false
        }
        if (stockSource && product.hasBatches && (!sourceReservation || sourceAvailabilityQuery.error)) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('stockReservations.loadFailed')
            })
            return false
        }
        if (stockSource && !isInfiniteActivity && !isNonInventoryService
            && sellingFactor > availableSourceQuantity + 0.000001) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.stockSource.changed')
            })
            return false
        }
        const activeDiscount = getActiveDiscountForProduct(product, effectivePrice, effectiveCurrency)

        if (!currencyConversionEnabled && !isInfiniteActivity) {
            const unmodifiedCartItem = cart.find((item) => !item.price_currency_override)
            const cartCurrency = unmodifiedCartItem
                ? getPosCartItemCurrency(unmodifiedCartItem, (unmodifiedCartItem.effective_currency ?? effectiveCurrency) as CurrencyCode)
                : null
            if (cartCurrency && cartCurrency !== effectiveCurrency) {
                toast({
                    variant: 'destructive',
                    title: t('messages.error'),
                    description: t('pos.currencyConversionSingleCurrencyCart', 'Currency conversion is disabled. A sale can contain products in only one currency.')
                })
                return false
            }
        }

        // Check EUR support
        if (effectiveCurrency === 'eur' && !features.allowed_currencies.includes('eur')) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.eurDisabled') || 'Euro products represent a currency that is currently disabled in settings.',
            })
            return false
        }

        if (effectiveCurrency === 'try' && !features.allowed_currencies.includes('try')) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.tryDisabled') || 'TRY conversion is disabled.',
            })
            return false
        }

        setCart((prev) => {
            const itemKey = buildCartItemKey(
                product.id,
                product.storageId,
                unitSelection?.sellingUnitRef,
                stockSource?.type,
                stockSource?.type === 'batch' ? stockSource.batch.id : null
            )
            const existing = prev.find((item) => getCartItemKey(item) === itemKey)
            const committedInventoryQuantity = prev
                .filter((item) => item.product_id === product.id && item.storageId === product.storageId)
                .reduce((sum, item) => sum + getCartInventoryQuantity(item), 0)
            if (!hasRemoteStockAuthority && !isInfiniteActivity && !isNonInventoryService
                && committedInventoryQuantity + sellingFactor > product.inventoryQuantity + 0.000001) return prev
            const latestSourceAvailability = stockSource && !isInfiniteActivity && !isNonInventoryService
                ? getStockSourceAvailability(product, prev)
                : null
            const latestAvailableSourceQuantity = stockSource?.type === 'batch'
                ? latestSourceAvailability?.batches.find((batch) => batch.id === stockSource.batch.id)?.availableQuantity ?? 0
                : stockSource?.type === 'regular'
                    ? latestSourceAvailability?.regularQuantity ?? 0
                    : null
            if (!hasRemoteStockAuthority && latestAvailableSourceQuantity !== null
                && sellingFactor > latestAvailableSourceQuantity + 0.000001) return prev
            if (existing) {
                return prev.map((item) =>
                    getCartItemKey(item) === itemKey
                        ? {
                            ...item,
                            quantity: item.quantity + 1,
                            max_stock: maxSellingQuantity
                        }
                        : item
                )
            }
            return [
                ...prev,
                {
                    product_id: product.id,
                    storageId: product.storageId,
                    sku: product.sku,
                    name: product.name,
                    price: effectivePrice,
                    effective_currency: effectiveCurrency,
                    stock_source_type: stockSource?.type,
                    stock_source_batch_id: stockSource?.type === 'batch' ? stockSource.batch.id : undefined,
                    stock_source_batch_number: stockSource?.type === 'batch' ? stockSource.batch.batchNumber : undefined,
                    stock_source_expiry_date: stockSource?.type === 'batch' ? stockSource.batch.expiryDate ?? null : undefined,
                    discounted_price: activeDiscount?.discountPrice,
                    discount_type: activeDiscount?.discountType,
                    discount_value: activeDiscount?.discountValue,
                    discount_source: activeDiscount?.source,
                    discount_ends_at: activeDiscount?.endsAt,
                    quantity: 1,
                    max_stock: maxSellingQuantity,
                    imageUrl: product.imageUrl,
                    unit: unitSelection?.sellingUnitCode ?? product.unit,
                    selling_unit_ref: unitSelection?.sellingUnitRef ?? null,
                    selling_unit_code: unitSelection?.sellingUnitCode ?? product.unit,
                    base_unit_ref: unitSelection?.baseUnitRef ?? null,
                    base_unit_code: unitSelection?.baseUnitCode ?? product.unit,
                    unit_factor: sellingFactor,
                    selling_uom_id: unitSelection?.uomId.startsWith('legacy-base:') ? null : unitSelection?.uomId,
                    selling_unit_name_snapshot: unitSelection?.sellingUnitCode ?? product.unit,
                    uom_cost_price: unitSelection?.costPrice ?? effectiveCostPrice,
                    minimum_selling_price_snapshot: unitSelection?.minimumSellingPrice ?? null,
                    minimum_selling_price_currency_snapshot: unitSelection?.minimumSellingPriceCurrency ?? product.currency,
                    is_service: isNonInventoryService,
                    price_book_id: unitSelection?.priceBookId ?? priceBookPricing?.priceBookId,
                    price_book_name: unitSelection?.priceBookName ?? priceBookPricing?.priceBookName
                }
            ]
        })
        hapticTrigger('selection')
        return true
    }, [canSelectProduct, cart, currencyConversionEnabled, features, getActiveDiscountForProduct, getCartItemKey, getPriceBookPricing, getProductForStockSource, getStockSourceAvailability, hasRemoteStockAuthority, t, toast, toastInsufficientStock, hapticTrigger])

    const addFreeOnlyProductToCart = useCallback((product: PosCatalogProduct) => {
        if (!canUseOrderFreeBonus || !quickOrderEnabled || isActivitiesStorage || product.isInfiniteActivity) return false
        if (!canAddPosCartItemFromStorage(cart, product.storageId, ACTIVITIES_STORAGE_ID)) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.activitiesSeparateCart', {
                    defaultValue: 'Activities must be checked out separately from products and services.'
                })
            })
            return false
        }
        const isNonInventoryService = isService(product)
        const unitSelection = isNonInventoryService ? undefined : getDefaultPosUnitSelection(product)
        const priceBookPricing = getPriceBookPricing(product)
        const effectivePrice = unitSelection?.price ?? priceBookPricing?.price ?? product.price
        const effectiveCurrency = (unitSelection?.currency ?? priceBookPricing?.currency ?? product.currency) as CurrencyCode
        const effectiveCostPrice = unitSelection?.costPrice ?? priceBookPricing?.costPrice ?? product.costPrice
        const itemKey = buildCartItemKey(product.id, product.storageId, unitSelection?.sellingUnitRef)

        if (!canSelectProduct(product)) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('businessPartners.agent.productCategoryExcluded', { defaultValue: 'This product category is not available to this user.' })
            })
            hapticTrigger('error')
            return false
        }
        if (!hasRemoteStockAuthority && !isNonInventoryService && product.inventoryQuantity <= 0) return false
        if (cart.some((item) => getCartItemKey(item) === itemKey)) return false
        const activeDiscount = getActiveDiscountForProduct(product, effectivePrice, effectiveCurrency)

        setCart((previous) => {
            if (previous.some((item) => getCartItemKey(item) === itemKey)) return previous
            const committedInventoryQuantity = previous
                .filter((item) => item.product_id === product.id && item.storageId === product.storageId)
                .reduce((sum, item) => sum + getCartInventoryQuantity(item), 0)
            const coefficient = unitSelection?.factor ?? 1
            if (!hasRemoteStockAuthority && !isNonInventoryService && committedInventoryQuantity + coefficient > product.inventoryQuantity + 0.000001) {
                return previous
            }

            return [
                ...previous,
                {
                    product_id: product.id,
                    storageId: product.storageId,
                    sku: product.sku,
                    name: product.name,
                    price: effectivePrice,
                    effective_currency: effectiveCurrency,
                    discounted_price: activeDiscount?.discountPrice,
                    discount_type: activeDiscount?.discountType,
                    discount_value: activeDiscount?.discountValue,
                    discount_source: activeDiscount?.source,
                    discount_ends_at: activeDiscount?.endsAt,
                    quantity: 0,
                    freeBonusQuantity: 1,
                    max_stock: isNonInventoryService || hasRemoteStockAuthority
                        ? ACTIVITY_POS_QUANTITY_LIMIT
                        : inventoryQuantityToSellingAvailability(product.inventoryQuantity, unitSelection?.factor ?? 1),
                    imageUrl: product.imageUrl,
                    unit: unitSelection?.sellingUnitCode ?? product.unit,
                    selling_unit_ref: unitSelection?.sellingUnitRef ?? null,
                    selling_unit_code: unitSelection?.sellingUnitCode ?? product.unit,
                    selling_uom_id: unitSelection?.uomId.startsWith('legacy-base:') ? null : unitSelection?.uomId,
                    selling_unit_name_snapshot: unitSelection?.sellingUnitCode ?? product.unit,
                    uom_cost_price: unitSelection?.costPrice ?? effectiveCostPrice,
                    minimum_selling_price_snapshot: unitSelection?.minimumSellingPrice ?? null,
                    minimum_selling_price_currency_snapshot: unitSelection?.minimumSellingPriceCurrency ?? product.currency,
                    base_unit_ref: unitSelection?.baseUnitRef ?? null,
                    base_unit_code: unitSelection?.baseUnitCode ?? product.unit,
                    unit_factor: unitSelection?.factor ?? 1,
                    is_service: isNonInventoryService,
                    price_book_id: priceBookPricing?.priceBookId,
                    price_book_name: priceBookPricing?.priceBookName
                }
            ]
        })
        setPaymentType('order')
        setPaymentAccount(null)
        hapticTrigger('success')
        return true
    }, [canSelectProduct, canUseOrderFreeBonus, cart, getActiveDiscountForProduct, getCartItemKey, getPriceBookPricing, getDefaultPosUnitSelection, getProductForStockSource, getStockSourceAvailability, hasRemoteStockAuthority, hapticTrigger, isActivitiesStorage, quickOrderEnabled, sourceAvailabilityByPosition, sourceAvailabilityQuery.error, t, toast])

    const addToCart = useCallback((product: PosCatalogProduct, stockSource?: PosStockSourceSelection | null) => {
        const options = !product.isInfiniteActivity && !isService(product) ? getProductUomOptions(product) : []
        if (options.length > 1) {
            const committedInventoryQuantity = cart
                .filter((item) => item.product_id === product.id && item.storageId === product.storageId)
                .reduce((sum, item) => sum + getCartInventoryQuantity(item), 0)
            const availableQuantity = Math.max(0, product.inventoryQuantity - committedInventoryQuantity)
            if (!hasRemoteStockAuthority && !options.some((option) => option.coefficient <= availableQuantity + 0.000001)) {
                toastInsufficientStock(product, product.storageId)
                return false
            }
            setUnitSelectionProduct(product)
            setUnitSelectionStockSource(stockSource ?? null)
            return false
        }
        return addSelectedUnitToCart(
            product,
            options[0] ? buildPosUnitSelection(product, options[0], stockSource) : undefined,
            stockSource
        )
    }, [addSelectedUnitToCart, buildPosUnitSelection, cart, getProductUomOptions, hasRemoteStockAuthority, toastInsufficientStock])

    const selectCatalogProduct = useCallback((product: PosCatalogProduct) => {
        if (product.hasBatches && !product.isInfiniteActivity && !isService(product)) {
            setStockSourceSelectionProduct(product)
            return false
        }
        return addToCart(product)
    }, [addToCart])

    const chooseStockSource = useCallback((stockSource: PosStockSourceSelection) => {
        const product = stockSourceSelectionProduct
        if (!product) return
        setStockSourceSelectionProduct(null)
        addToCart(product, stockSource)
    }, [addToCart, stockSourceSelectionProduct])

    const addScannedProduct = useCallback((product: PosCatalogProduct, scannedCode: string) => {
        const normalized = normalizeBarcodeScannerText(scannedCode)
        const uomId = barcodeUomMap.get(normalized) ?? barcodeUomMap.get(normalized.toLowerCase())
        const uom = uomId ? getProductUomOptions(product).find((row) => row.id === uomId) : undefined
        if (uom) {
            return addSelectedUnitToCart(product, buildPosUnitSelection(product, uom))
        }
        return addToCart(product)
    }, [addSelectedUnitToCart, addToCart, barcodeUomMap, buildPosUnitSelection, getProductUomOptions])

    const openMobileFreeOnlyProduct = useCallback((product: PosCatalogProduct) => {
        const alreadyInCart = cart.some((item) => (
            item.product_id === product.id && item.storageId === product.storageId
        ))
        if (!canOfferMobileFreeOnlyOrderHold({
            canUseOrderFreeBonus,
            quickOrderEnabled,
            alreadyInCart,
            inventoryQuantity: hasRemoteStockAuthority ? Math.max(1, product.inventoryQuantity) : product.inventoryQuantity,
            isInfiniteActivity: product.isInfiniteActivity === true
        })) return

        setMobileFreeOnlyProduct(product)
    }, [canUseOrderFreeBonus, cart, hasRemoteStockAuthority, quickOrderEnabled])

    const confirmMobileFreeOnlyProduct = useCallback(async () => {
        if (!mobileFreeOnlyProduct || isAddingMobileFreeOnlyProduct) return
        setIsAddingMobileFreeOnlyProduct(true)
        try {
            if (addFreeOnlyProductToCart(mobileFreeOnlyProduct)) {
                setMobileFreeOnlyProduct(null)
            }
        } finally {
            setIsAddingMobileFreeOnlyProduct(false)
        }
    }, [addFreeOnlyProductToCart, isAddingMobileFreeOnlyProduct, mobileFreeOnlyProduct])

    useEffect(() => {
        if (!isLayoutMobile) setMobileFreeOnlyProduct(null)
    }, [isLayoutMobile])

    const chooseProductSellingUnit = useCallback((uomId: string) => {
        const product = unitSelectionProduct
        if (!product) return
        const uom = getProductUomOptions(product).find((row) => row.id === uomId)
        if (!uom) return
        const selection = buildPosUnitSelection(product, uom, unitSelectionStockSource)
        const succeeded = addSelectedUnitToCart(product, selection, unitSelectionStockSource)
        const pendingCameraAdd = pendingCameraScannerAdd.current
        if (pendingCameraAdd?.productId === product.id) {
            pendingCameraScannerAdd.current = null
            pendingCameraAdd.resolve(succeeded)
        }
        setUnitSelectionStockSource(null)
        setUnitSelectionProduct(null)
    }, [addSelectedUnitToCart, buildPosUnitSelection, getProductUomOptions, unitSelectionProduct, unitSelectionStockSource])

    const removeFromCart = (itemKey: string) => {
        setCart((prev) => prev.filter((item) => getCartItemKey(item) !== itemKey))
        hapticTrigger('warning')
    }

    const showPaidQuantityRequiresFreeBonus = () => {
        toast({
            variant: 'destructive',
            title: t('messages.error', { defaultValue: 'Error' }),
            description: t('pos.paidQuantityRequiresFreeBonus')
        })
        hapticTrigger('error')
    }

    const updateQuantity = (
        itemKey: string,
        delta: number,
        modifiers?: Pick<ReactMouseEvent<HTMLButtonElement>, 'ctrlKey' | 'shiftKey'>
    ) => {
        const step = modifiers?.ctrlKey ? 10 : modifiers?.shiftKey ? 5 : 1
        const quantityDelta = delta * step
        const currentItem = cart.find((item) => getCartItemKey(item) === itemKey)
        if (currentItem?.stock_source_type
            && (sourceAvailabilityQuery.error || !sourceAvailabilityByPosition.has(`${currentItem.product_id}:${currentItem.storageId}`))) {
            toast({ variant: 'destructive', title: t('messages.error'), description: t('stockReservations.loadFailed') })
            return
        }
        if (currentItem && quantityDelta < 0 && !canSetPosPaidQuantity(currentItem, currentItem.quantity + quantityDelta)) {
            showPaidQuantityRequiresFreeBonus()
            return
        }
        setCart((prev) => {
            const updatedCart = prev.map((item) => {
                if (getCartItemKey(item) === itemKey) {
                    const newQty = Math.max(0, item.quantity + quantityDelta)
                    if (!canSetPosPaidQuantity(item, newQty)) return item
                    const product = findStockProduct(item.product_id, item.storageId)
                    const otherItems = prev.filter((other) => other !== item)
                    const otherInventoryQuantity = otherItems
                        .filter((other) => other.product_id === item.product_id && other.storageId === item.storageId)
                        .reduce((sum, other) => sum + getCartInventoryQuantity(other), 0)
                    const sourceAvailability = product && item.stock_source_type
                        ? getStockSourceAvailability(product, otherItems)
                        : null
                    const sourceAvailableQuantity = item.stock_source_type === 'batch'
                        ? sourceAvailability?.batches.find((batch) => batch.id === item.stock_source_batch_id)?.availableQuantity ?? 0
                        : item.stock_source_type === 'regular'
                            ? sourceAvailability?.regularQuantity ?? 0
                            : product ? Math.max(0, product.inventoryQuantity - otherInventoryQuantity) : item.max_stock
                    const maxStock = hasRemoteStockAuthority && !item.stock_source_type
                        ? ACTIVITY_POS_QUANTITY_LIMIT
                        : inventoryQuantityToSellingAvailability(sourceAvailableQuantity, item.unit_factor ?? 1)
                    const nextItem = { ...item, quantity: newQty, max_stock: maxStock }
                    if (quantityDelta > 0 && (
                        (!hasRemoteStockAuthority && product
                            && otherInventoryQuantity + getCartInventoryQuantity(nextItem) > product.inventoryQuantity + 0.000001)
                        || (item.stock_source_type && getCartInventoryQuantity(nextItem) > sourceAvailableQuantity + 0.000001)
                    )) {
                        return { ...item, max_stock: maxStock }
                    }
                    return shouldRemovePosCartItem(nextItem) ? null : nextItem
                }
                return item
            }).filter((item): item is CartItem => item !== null) // Filter out nulls (removed items)
            return updatedCart
        })
        hapticTrigger('selection')
    }

    const setExactQuantity = (itemKey: string, quantity: number) => {
        const currentItem = cart.find((item) => getCartItemKey(item) === itemKey)
        if (currentItem?.stock_source_type
            && (sourceAvailabilityQuery.error || !sourceAvailabilityByPosition.has(`${currentItem.product_id}:${currentItem.storageId}`))) {
            toast({ variant: 'destructive', title: t('messages.error'), description: t('stockReservations.loadFailed') })
            return
        }
        if (currentItem && !canSetPosPaidQuantity(currentItem, quantity)) {
            showPaidQuantityRequiresFreeBonus()
            return
        }
        setCart((prev) =>
            prev.map((item) => {
                if (getCartItemKey(item) === itemKey) {
                    const product = findStockProduct(item.product_id, item.storageId)
                    const otherItems = prev.filter((other) => other !== item)
                    const otherInventoryQuantity = otherItems
                        .filter((other) => other.product_id === item.product_id && other.storageId === item.storageId)
                        .reduce((sum, other) => sum + getCartInventoryQuantity(other), 0)
                    const sourceAvailability = product && item.stock_source_type
                        ? getStockSourceAvailability(product, otherItems)
                        : null
                    const sourceAvailableQuantity = item.stock_source_type === 'batch'
                        ? sourceAvailability?.batches.find((batch) => batch.id === item.stock_source_batch_id)?.availableQuantity ?? 0
                        : item.stock_source_type === 'regular'
                            ? sourceAvailability?.regularQuantity ?? 0
                            : product ? Math.max(0, product.inventoryQuantity - otherInventoryQuantity) : 0
                    const maxStock = hasRemoteStockAuthority && !item.stock_source_type
                        ? ACTIVITY_POS_QUANTITY_LIMIT
                        : inventoryQuantityToSellingAvailability(sourceAvailableQuantity, item.unit_factor ?? 1)
                    const availableForLine = Math.max(0, maxStock - getOrderLineFreeBonusQuantity(item))
                    const nextItem = { ...item, quantity: hasRemoteStockAuthority && !item.stock_source_type ? Math.max(0, quantity) : Math.max(0, Math.min(quantity, availableForLine)), max_stock: maxStock }
                    return shouldRemovePosCartItem(nextItem) ? null : nextItem
                }
                return item
            }).filter((item): item is CartItem => item !== null)
        )
    }

    const openFreeBonusEditor = (item: CartItem) => {
        const productUnit = item.unit || findStockProduct(item.product_id, item.storageId)?.unit || ''
        setFreeBonusEditorItemKey(getCartItemKey(item))
        setFreeBonusQuantityInput(String(getOrderLineFreeBonusQuantity(item)))
        setFreeBonusUnitInput(item.freeBonusUnit || productUnit)
    }

    const saveFreeBonus = () => {
        if (!freeBonusEditorItemKey || !canUseOrderFreeBonus) return

        const enteredQuantity = Number(freeBonusQuantityInput || 0)
        if (!Number.isFinite(enteredQuantity) || enteredQuantity < 0) {
            toast({
                variant: 'destructive',
                title: t('messages.error', { defaultValue: 'Error' }),
                description: t('orders.form.errors.invalidFreeBonus', { defaultValue: 'Enter a valid free bonus quantity.' })
            })
            return
        }

        const freeBonusQuantity = getOrderLineFreeBonusQuantity({ freeBonusQuantity: enteredQuantity })
        const cartItem = cart.find((item) => getCartItemKey(item) === freeBonusEditorItemKey)
        if (!cartItem) {
            setFreeBonusEditorItemKey(null)
            return
        }

        const product = findStockProduct(cartItem.product_id, cartItem.storageId)
        if (cartItem.stock_source_type
            && (sourceAvailabilityQuery.error || !sourceAvailabilityByPosition.has(`${cartItem.product_id}:${cartItem.storageId}`))) {
            toast({ variant: 'destructive', title: t('messages.error'), description: t('stockReservations.loadFailed') })
            return
        }
        const nextItem = { ...cartItem, freeBonusQuantity }
        const otherItems = cart.filter((item) => getCartItemKey(item) !== freeBonusEditorItemKey)
        const otherInventoryQuantity = otherItems
            .filter((item) => item.product_id === cartItem.product_id && item.storageId === cartItem.storageId)
            .reduce((sum, item) => sum + getCartInventoryQuantity(item), 0)
        const availableQuantity = product?.inventoryQuantity ?? cartItem.max_stock
        const sourceAvailability = product && cartItem.stock_source_type
            ? getStockSourceAvailability(product, otherItems)
            : null
        const availableSourceQuantity = cartItem.stock_source_type === 'batch'
            ? sourceAvailability?.batches.find((batch) => batch.id === cartItem.stock_source_batch_id)?.availableQuantity ?? 0
            : cartItem.stock_source_type === 'regular'
                ? sourceAvailability?.regularQuantity ?? 0
                : availableQuantity
        if ((!hasRemoteStockAuthority && otherInventoryQuantity + getCartInventoryQuantity(nextItem) > availableQuantity + 0.000001)
            || (cartItem.stock_source_type && getCartInventoryQuantity(nextItem) > availableSourceQuantity + 0.000001)) {
            toast({
                variant: 'destructive',
                title: t('messages.error', { defaultValue: 'Error' }),
                description: t('orders.form.errors.freeBonusExceedsStock', {
                    defaultValue: 'The paid quantity and free bonus cannot exceed available stock.'
                })
            })
            return
        }

        const productUnit = cartItem.unit || product?.unit || ''
        const selectedDisplayUnit = freeBonusUnitInput.trim()
        setCart((current) => current.map((item) => {
            if (getCartItemKey(item) !== freeBonusEditorItemKey) return item

            const updatedItem = {
                ...item,
                ...(hasRemoteStockAuthority ? { max_stock: ACTIVITY_POS_QUANTITY_LIMIT } : {}),
                freeBonusQuantity: freeBonusQuantity || undefined,
                freeBonusUnit: freeBonusQuantity > 0 && selectedDisplayUnit && selectedDisplayUnit !== productUnit
                    ? selectedDisplayUnit
                    : undefined
            }
            return shouldRemovePosCartItem(updatedItem) ? null : updatedItem
        }).filter((item): item is CartItem => item !== null))
        setFreeBonusEditorItemKey(null)
        hapticTrigger('success')
    }

    const setNegotiatedPrice = (itemKey: string, price: number | undefined) => {
        setCart((prev) =>
            prev.map((item) =>
                getCartItemKey(item) === itemKey
                    ? {
                        ...item,
                        negotiated_price: price,
                        ...(price === undefined ? {
                            price_currency_override: undefined,
                            currency_converted_base_price: undefined,
                            price_currency_exchange_snapshot: undefined,
                        } : {}),
                    }
                    : item
            )
        )
    }

    const formatNumberWithCommas = (value: string) => {
        const stripped = value.replace(/,/g, '')
        if (stripped === '' || stripped === '.') return stripped
        const parts = stripped.split('.')
        parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',')
        return parts.join('.')
    }

    const parseFormattedNumber = (value: string) => {
        return parseFloat(value.replace(/,/g, ''))
    }

    const handleTotalDiscountInputChange = (value: string) => {
        const raw = value.replace(/,/g, '').replace(/[^0-9.]/g, '')
        const decimalIndex = raw.indexOf('.')
        setDiscountValue(decimalIndex < 0
            ? raw
            : `${raw.slice(0, decimalIndex + 1)}${raw.slice(decimalIndex + 1).replace(/\./g, '')}`)
    }

    const openPriceEdit = (item: CartItem) => {
        const product = findStockProduct(item.product_id, item.storageId)
        const baseCurrency = getPosCartItemCurrency(
            item,
            (item.effective_currency ?? product?.currency ?? 'usd') as CurrencyCode
        )
        const baseAmount = getCartEffectivePrice(item)
        priceEditSessionRef.current = {
            baseAmount,
            baseCurrency,
            rates: null,
            manuallyEdited: false,
        }
        setEditingPriceItemKey(getCartItemKey(item))
        setNegotiatedPriceInput(formatNumberWithCommas(baseAmount.toString()))
        setPriceEditCurrency(baseCurrency)
        setPriceEditExchangeSnapshots(item.price_currency_exchange_snapshot ?? [])
        setServiceNameSuffixInput(item.is_service ? item.service_name_suffix ?? '' : '')
        setPriceEditNoteInput(item.note ?? '')
        setIsPriceEditNoteVisible(Boolean(item.note?.trim()))
    }

    const changePriceEditCurrency = (nextCurrency: CurrencyCode) => {
        const item = cart.find((entry) => getCartItemKey(entry) === editingPriceItemKey)
        if (!item) return

        const sourceCurrency = (item.effective_currency ?? 'usd') as CurrencyCode
        const currentCurrency = priceEditCurrency ?? getPosCartItemCurrency(item, sourceCurrency)
        if (currentCurrency === nextCurrency) return

        const allowedCurrencies = new Set<CurrencyCode>([
            ...features.allowed_currencies,
            sourceCurrency,
        ])
        if (!allowedCurrencies.has(nextCurrency)) return

        const editSession = priceEditSessionRef.current
        const hasEditedAmount = !!editSession?.manuallyEdited
        const conversionFromCurrency = editSession && !hasEditedAmount
            ? editSession.baseCurrency
            : currentCurrency
        const conversionAmount = editSession && !hasEditedAmount
            ? editSession.baseAmount
            : parseFormattedNumber(negotiatedPriceInput)
        let conversionRates = editSession?.rates ?? posExchangeRates
        if (!hasPosConversionRate(conversionFromCurrency, nextCurrency, conversionRates)
            && hasPosConversionRate(conversionFromCurrency, nextCurrency, posExchangeRates)) {
            conversionRates = posExchangeRates
            if (editSession) editSession.rates = conversionRates
        }

        if (!hasPosConversionRate(conversionFromCurrency, nextCurrency, conversionRates)) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.priceCurrencyRateUnavailable', 'An exchange rate is unavailable for the selected currency.'),
            })
            return
        }
        if (editSession && !editSession.rates) editSession.rates = conversionRates

        if (Number.isFinite(conversionAmount)) {
            setNegotiatedPriceInput(formatNumberWithCommas(
                convertPosPrice(conversionAmount, conversionFromCurrency, nextCurrency, conversionRates).toString()
            ))
        }
        setPriceEditCurrency(nextCurrency)
        if (nextCurrency === sourceCurrency) {
            setPriceEditExchangeSnapshots([])
        } else {
            const nextSnapshot = buildPriceCurrencyExchangeSnapshot(conversionFromCurrency, nextCurrency, conversionRates)
            setPriceEditExchangeSnapshots((current) => {
                const byPair = new Map(current.map((snapshot) => [snapshot.pair, snapshot]))
                for (const snapshot of nextSnapshot) byPair.set(snapshot.pair, snapshot)
                return [...byPair.values()]
            })
        }
    }

    const savePriceEdit = () => {
        if (!editingPriceItemKey) return
        const editingItem = cart.find((item) => getCartItemKey(item) === editingPriceItemKey)
        if (!editingItem) return

        const serviceNameSuffix = normalizePosServiceNameSuffix(serviceNameSuffixInput)
        if (arePriceEditFieldsHidden) {
            setCart((current) => current.map((item) => {
                if (getCartItemKey(item) !== editingPriceItemKey) return item
                return {
                    ...item,
                    note: priceEditNoteInput.trim() || undefined,
                    ...(item.is_service ? { service_name_suffix: serviceNameSuffix || undefined } : {}),
                }
            }))
            setEditingPriceItemKey(null)
            setNegotiatedPriceInput('')
            setPriceEditCurrency(null)
            setPriceEditExchangeSnapshots([])
            setServiceNameSuffixInput('')
            setPriceEditNoteInput('')
            setIsPriceEditNoteVisible(false)
            priceEditSessionRef.current = null
            return
        }

        const newPrice = parseFormattedNumber(negotiatedPriceInput)
        if (!Number.isFinite(newPrice) || newPrice < 0) return

        const product = findStockProduct(editingItem.product_id, editingItem.storageId)
        const sourceCurrency = (editingItem.effective_currency
            ?? (product ? getEffectiveProductCurrency(product) : 'usd')) as CurrencyCode
        const selectedCurrency = priceEditCurrency ?? getPosCartItemCurrency(editingItem, sourceCurrency)
        const allowedCurrencies = new Set<CurrencyCode>([
            ...features.allowed_currencies,
            sourceCurrency,
        ])
        if (!allowedCurrencies.has(selectedCurrency)) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.priceCurrencyUnavailable', 'This currency is no longer available in the workspace.'),
            })
            return
        }
        const currentCurrency = getPosCartItemCurrency(editingItem, sourceCurrency)
        let editRates = priceEditSessionRef.current?.rates ?? posExchangeRates
        if (!hasPosConversionRate(currentCurrency, selectedCurrency, editRates)
            && hasPosConversionRate(currentCurrency, selectedCurrency, posExchangeRates)) {
            editRates = posExchangeRates
            if (priceEditSessionRef.current) priceEditSessionRef.current.rates = editRates
        }
        if (!hasPosConversionRate(currentCurrency, selectedCurrency, editRates)) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.priceCurrencyRateUnavailable', 'An exchange rate is unavailable for the selected currency.'),
            })
            return
        }

        setCart((current) => current.map((item) => {
            if (getCartItemKey(item) !== editingPriceItemKey) return item

            const itemSourceCurrency = (item.effective_currency ?? sourceCurrency) as CurrencyCode
            const itemCurrentCurrency = getPosCartItemCurrency(item, itemSourceCurrency)
            const isCurrencyOverride = selectedCurrency !== itemSourceCurrency
            const convertedBasePrice = isCurrencyOverride
                ? itemCurrentCurrency === selectedCurrency
                    ? getCartBasePrice(item)
                    : convertPosPrice(getCartBasePrice(item), itemCurrentCurrency, selectedCurrency, editRates)
                : (item.discounted_price ?? item.price)

            return {
                ...item,
                price_currency_override: isCurrencyOverride ? selectedCurrency : undefined,
                currency_converted_base_price: isCurrencyOverride ? convertedBasePrice : undefined,
                price_currency_exchange_snapshot: isCurrencyOverride ? priceEditExchangeSnapshots : undefined,
                negotiated_price: Math.abs(newPrice - convertedBasePrice) < 0.000001 ? undefined : newPrice,
                note: priceEditNoteInput.trim() || undefined,
                ...(item.is_service ? { service_name_suffix: serviceNameSuffix || undefined } : {}),
            }
        }))
        setEditingPriceItemKey(null)
        setNegotiatedPriceInput('')
        setPriceEditCurrency(null)
        setPriceEditExchangeSnapshots([])
        setServiceNameSuffixInput('')
        setPriceEditNoteInput('')
        setIsPriceEditNoteVisible(false)
        priceEditSessionRef.current = null
    }

    const cancelPriceEdit = () => {
        setEditingPriceItemKey(null)
        setNegotiatedPriceInput('')
        setPriceEditCurrency(null)
        setPriceEditExchangeSnapshots([])
        setServiceNameSuffixInput('')
        setPriceEditNoteInput('')
        setIsPriceEditNoteVisible(false)
        priceEditSessionRef.current = null
    }

    const clearNegotiatedPrice = (item: CartItem) => {
        setNegotiatedPrice(getCartItemKey(item), undefined)
    }

    const handleSkuSubmit = (e: React.FormEvent) => {
        e.preventDefault()
        const normalizedInput = normalizeBarcodeScannerText(skuInput)
        if (!normalizedInput) {
            return
        }

        const candidates = findPosBarcodeCandidates(normalizedInput, scannableProducts, barcodeMap)

        const exactMatch = candidates.find(p => p.storageId === selectedStorageId)
        const otherMatch = candidates.find(p => p.storageId !== selectedStorageId && p.inventoryQuantity > 0.000001)

        if (exactMatch) {
            const added = addScannedProduct(exactMatch, normalizedInput)
            setSkuInput('')
            setIsSkuModalOpen(false)
            if (added) {
                toast({
                    title: t('messages.success'),
                    description: `${exactMatch.name} ${t('common.added')}`,
                    duration: 2000,
                })
            }
        } else if (otherMatch) {
            toastInsufficientStock(otherMatch, selectedStorageId)
            setSkuInput('')
            setIsSkuModalOpen(false)
        } else {
            const outOfStockProduct = candidates[0] ?? findCatalogProductByScanCode(normalizedInput)
            if (outOfStockProduct) {
                toastInsufficientStock(outOfStockProduct, selectedStorageId)
            } else {
                toast({
                    variant: 'destructive',
                    title: t('messages.error'),
                    description: `${t('pos.skuNotFound')}: ${normalizedInput}`,
                    duration: 2000,
                })
                hapticTrigger('error')
            }
        }
    }

    const handleBarcodeDetected = useCallback((barcodes: any[], source: 'camera' | 'device') => {
        if (isCameraProductScannerOpenRef.current) return
        const isEnabled = source === 'camera' ? isCameraScannerAutoEnabled : isDeviceScannerAutoEnabled
        if (!isEnabled || barcodes.length === 0) return
        const text = normalizeBarcodeScannerText(String(barcodes[0].rawValue ?? ''))
        if (!text) return

        // Simple debounce/cooldown logic
        const now = Date.now()
        if (text === lastScannedCode.current && (now - lastScannedTime.current) < scanDelay) {
            return
        }

        lastScannedCode.current = text
        lastScannedTime.current = now

        const candidates = findPosBarcodeCandidates(text, scannableProducts, barcodeMap)

        const exactMatch = candidates.find(p => p.storageId === selectedStorageId)
        const otherMatch = candidates.find(p => p.storageId !== selectedStorageId && p.inventoryQuantity > 0.000001)

        if (exactMatch) {
            const added = addScannedProduct(exactMatch, text)
            if (added) {
                toast({
                    title: t('messages.success'),
                    description: `${exactMatch.name} ${t('common.added')}`,
                    duration: 2000,
                })
            }
        } else if (otherMatch) {
            toastInsufficientStock(otherMatch, selectedStorageId)
        } else {
            const outOfStockProduct = candidates[0] ?? findCatalogProductByScanCode(text)
            if (outOfStockProduct) {
                toastInsufficientStock(outOfStockProduct, selectedStorageId)
            } else {
                toast({
                    variant: 'destructive',
                    title: t('messages.error'),
                    description: `${t('pos.skuNotFound')}: ${text}`,
                    duration: 2000,
                })
                hapticTrigger('error')
            }
        }
    }, [isCameraScannerAutoEnabled, isDeviceScannerAutoEnabled, scanDelay, barcodeMap, scannableProducts, addScannedProduct, findCatalogProductByScanCode, t, toast, toastInsufficientStock, selectedStorageId, hapticTrigger])

    const handleCameraScannerProductScan = useCallback((scannedValue: string) => {
        const normalized = normalizeBarcodeScannerText(scannedValue)
        if (!normalized) return false

        const candidates = findPosBarcodeCandidates(normalized, scannableProducts, barcodeMap)
        const exactMatch = candidates.find((product) => product.storageId === selectedStorageId)
        const otherMatch = candidates.find((product) => product.storageId !== selectedStorageId && product.inventoryQuantity > 0.000001)

        if (!exactMatch) {
            if (otherMatch) {
                toastInsufficientStock(otherMatch, selectedStorageId)
            } else {
                const outOfStockProduct = candidates[0] ?? findCatalogProductByScanCode(normalized)
                if (outOfStockProduct) {
                    toastInsufficientStock(outOfStockProduct, selectedStorageId)
                } else {
                    toast({
                        variant: 'destructive',
                        title: t('messages.error'),
                        description: `${t('pos.skuNotFound')}: ${normalized}`,
                        duration: 2000
                    })
                    hapticTrigger('error')
                }
            }
            return false
        }

        const isInfiniteActivity = 'isInfiniteActivity' in exactMatch && exactMatch.isInfiniteActivity === true
        const options = !isInfiniteActivity && !isService(exactMatch)
            ? getProductUomOptions(exactMatch)
            : []
        if (options.length > 1) {
            const committedInventoryQuantity = cart
                .filter((item) => item.product_id === exactMatch.id && item.storageId === exactMatch.storageId)
                .reduce((sum, item) => sum + getCartInventoryQuantity(item), 0)
            const availableQuantity = Math.max(0, exactMatch.inventoryQuantity - committedInventoryQuantity)
            if (!options.some((option) => option.coefficient <= availableQuantity + 0.000001)) {
                toastInsufficientStock(exactMatch, exactMatch.storageId)
                return false
            }
        }
        const uomId = barcodeUomMap.get(normalized) ?? barcodeUomMap.get(normalized.toLowerCase())
        const scannedUom = uomId ? options.find((row) => row.id === uomId) : undefined

        const finishAdd = (succeeded: boolean) => {
            if (succeeded) {
                toast({
                    title: t('messages.success'),
                    description: `${exactMatch.name} ${t('common.added')}`,
                    duration: 2000
                })
            }
            return succeeded
        }

        if (scannedUom) {
            return finishAdd(addSelectedUnitToCart(exactMatch, buildPosUnitSelection(exactMatch, scannedUom)))
        }

        if (options.length > 1) {
            return new Promise<boolean>((resolve) => {
                pendingCameraScannerAdd.current?.resolve(false)
                pendingCameraScannerAdd.current = { productId: exactMatch.id, resolve: (succeeded) => resolve(finishAdd(succeeded)) }
                setUnitSelectionProduct(exactMatch)
            })
        }

        return finishAdd(addSelectedUnitToCart(
            exactMatch,
            options[0] ? buildPosUnitSelection(exactMatch, options[0]) : undefined
        ))
    }, [addSelectedUnitToCart, barcodeMap, barcodeUomMap, buildPosUnitSelection, cart, findCatalogProductByScanCode, getProductUomOptions, hapticTrigger, scannableProducts, selectedStorageId, t, toast, toastInsufficientStock])

    useEffect(() => {
        const clearDeviceScanTimeout = () => {
            if (deviceScanTimeout.current) {
                window.clearTimeout(deviceScanTimeout.current)
                deviceScanTimeout.current = null
            }
        }

        const resetDeviceScanState = () => {
            clearDeviceScanTimeout()
            deviceScanBuffer.current = ''
            deviceScanActive.current = false
            deviceScanFastCount.current = 0
            deviceScanLastTime.current = 0
            deviceScanEditableSnapshot.current = null
        }

        if (
            !isDeviceScannerAutoEnabled
            || isCameraProductScannerOpen
            || isSkuModalOpen
            || isLoanRegistrationModalOpen
            || editingPriceItemKey
        ) {
            resetDeviceScanState()
            return
        }

        const deviceFastKeyThreshold = isBluetoothScannerModeEnabled
            ? BARCODE_SCANNER_BLUETOOTH_FAST_KEY_THRESHOLD_MS
            : BARCODE_SCANNER_FAST_KEY_THRESHOLD_MS
        const deviceActiveKeyGrace = isBluetoothScannerModeEnabled
            ? BARCODE_SCANNER_BLUETOOTH_ACTIVE_KEY_GRACE_MS
            : BARCODE_SCANNER_ACTIVE_KEY_GRACE_MS
        const deviceAutoCommitDelay = isBluetoothScannerModeEnabled
            ? BARCODE_SCANNER_BLUETOOTH_AUTO_COMMIT_DELAY_MS
            : BARCODE_SCANNER_AUTO_COMMIT_DELAY_MS
        const deviceStaleResetDelay = isBluetoothScannerModeEnabled
            ? BARCODE_SCANNER_BLUETOOTH_STALE_RESET_MS
            : BARCODE_SCANNER_STALE_RESET_MS

        const scheduleDeviceScanReset = () => {
            clearDeviceScanTimeout()
            deviceScanTimeout.current = window.setTimeout(resetDeviceScanState, deviceStaleResetDelay)
        }

        const activateDeviceScannerCapture = () => {
            if (deviceScanActive.current) {
                return
            }

            deviceScanActive.current = true
            restoreEditableScanSnapshot(deviceScanEditableSnapshot.current)
        }

        const commitDeviceScan = (hasTerminator = false) => {
            if (!deviceScanBuffer.current) return
            const payload = normalizeBarcodeScannerText(deviceScanBuffer.current)
            if (!payload) {
                resetDeviceScanState()
                return
            }

            // Only reject scans that are still a known prefix of a longer code and
            // have not been terminated yet, so we keep waiting for the rest of it.
            // Any other complete scan is committed, matching the focused-input
            // (BarcodeScannerModal) behaviour which never whitelist-validates.
            if (!hasTerminator && hasBarcodeScannerKnownPrefix(payload, knownScannerCodeIndex)) {
                const isComplete = shouldCommitBarcodeScannerValue(payload, knownScannerCodeIndex, {
                    hasTerminator: false,
                    allowUnknown: false
                })
                if (!isComplete) {
                    scheduleDeviceScanReset()
                    return
                }
            }

            resetDeviceScanState()
            handleBarcodeDetected([{ rawValue: payload }], 'device')
        }

        const onKeyDown = (event: KeyboardEvent) => {
            if (isCameraProductScannerOpenRef.current) {
                resetDeviceScanState()
                return
            }
            if (event.ctrlKey || event.metaKey || event.altKey) return
            if (isBarcodeScannerIgnoredKey(event.key)) return

            // The modal's dedicated Scanner Input owns its complete sequence.
            // Global capture stays active for every other place in the modal.
            const eventTarget = event.target
            if (
                eventTarget instanceof Element
                && eventTarget.closest('[data-pos-barcode-scanner-input]')
            ) return

            if (isBarcodeScannerTerminatorKey(event.key)) {
                const isLikelyScan = deviceScanActive.current
                    || normalizeBarcodeScannerText(deviceScanBuffer.current).length >= BARCODE_SCANNER_MIN_SCAN_LENGTH

                if (deviceScanBuffer.current && isLikelyScan) {
                    event.preventDefault()
                    event.stopPropagation()
                    restoreEditableScanSnapshot(deviceScanEditableSnapshot.current)
                    commitDeviceScan(true)
                }
                return
            }

            const normalizedKey = getBarcodeScannerEventKey(event)
            if (normalizedKey.length !== 1) return

            const timestamp = event.timeStamp
            const wasActive = deviceScanActive.current
            const timing = classifyBarcodeScannerKeyTiming(timestamp, deviceScanLastTime.current, {
                hasBufferedValue: Boolean(deviceScanBuffer.current),
                isActive: wasActive,
                fastKeyThresholdMs: deviceFastKeyThreshold,
                activeKeyGraceMs: deviceActiveKeyGrace
            })

            if (timing.shouldReset) {
                clearDeviceScanTimeout()
                const focusedEditableElement = getFocusedEditableScanElement()
                deviceScanBuffer.current = ''
                deviceScanActive.current = false
                deviceScanFastCount.current = 0
                deviceScanEditableSnapshot.current = focusedEditableElement
                    ? createEditableScanSnapshot(focusedEditableElement)
                    : null
            }

            deviceScanLastTime.current = timestamp

            if (timing.isFast) {
                deviceScanFastCount.current += 1
            } else if (!wasActive) {
                deviceScanFastCount.current = 0
            }

            deviceScanBuffer.current += normalizedKey

            if (deviceScanFastCount.current >= BARCODE_SCANNER_ACTIVE_FAST_KEY_COUNT) {
                activateDeviceScannerCapture()
            }

            if (deviceScanActive.current) {
                event.preventDefault()
                event.stopPropagation()
                clearDeviceScanTimeout()

                if (
                    isDeviceScannerImmediateSubmitEnabled
                    && canImmediatelySubmitDeviceScan(deviceScanBuffer.current)
                ) {
                    restoreEditableScanSnapshot(deviceScanEditableSnapshot.current)
                    commitDeviceScan()
                    return
                }

                deviceScanTimeout.current = window.setTimeout(() => {
                    commitDeviceScan(false)
                }, deviceAutoCommitDelay)
            }
        }

        window.addEventListener('keydown', onKeyDown, true)
        return () => {
            window.removeEventListener('keydown', onKeyDown, true)
            clearDeviceScanTimeout()
        }
    }, [
        editingPriceItemKey,
        canImmediatelySubmitDeviceScan,
        handleBarcodeDetected,
        isBluetoothScannerModeEnabled,
        isCameraProductScannerOpen,
        isDeviceScannerAutoEnabled,
        isDeviceScannerImmediateSubmitEnabled,
        isLoanRegistrationModalOpen,
        isSkuModalOpen,
        knownScannerCodeIndex
    ])

    const handleHoldSale = () => {
        if (cart.length === 0) return

        const newHeldSale: HeldSale = {
            id: generateId(),
            items: snapshotPosCart(cart),
            rates: {
                usd_iqd: exchangeData ? exchangeData.rate / 100 : 0,
                eur_iqd: eurRates.eur_iqd ? eurRates.eur_iqd.rate / 100 : 0,
                usd_eur: eurRates.usd_eur ? eurRates.usd_eur.rate / 100 : 0,
                try_iqd: tryRates.try_iqd ? tryRates.try_iqd.rate / 100 : 0,
                sources: {
                    usd_iqd: exchangeData?.source || 'unknown',
                    eur_iqd: eurRates.eur_iqd?.source || 'unknown',
                    usd_eur: eurRates.usd_eur?.source || 'unknown',
                    try_iqd: tryRates.try_iqd?.source || 'unknown',
                }
            },
            settlementCurrency,
            paymentType,
            digitalProvider: paymentType === 'digital' ? digitalProvider : undefined,
            timestamp: new Date().toISOString(),
            total: totalAmount
        }

        setHeldSales(prev => [...prev, newHeldSale])
        setCart([])
        setRestoredSale(null)
        resetCheckoutPaymentType()

        toast({
            title: t('pos.saleHeld', 'Sale Held'),
            description: t('pos.saleHeldDesc', 'Current sale has been put on hold.'),
            duration: 3000
        })
        hapticTrigger('success')
    }

    const handleRestoreSale = (sale: HeldSale) => {
        if (cart.length > 0) {
            // Confirm with user if they want to override current cart
            if (!window.confirm(t('pos.confirmRestore', 'Restoring this sale will overwrite the current cart. Continue?'))) {
                return
            }
        }

        const normalizedItems = restorePosCart(sale.items, selectedStorageId, findStockProduct)
        const restoredStorageIds = Array.from(new Set(normalizedItems.map((item) => item.storageId).filter(Boolean)))
        if (restoredStorageIds.length === 1) {
            setSelectedStorageId(restoredStorageIds[0])
        }
        const restoredPriceBookId = normalizedItems.find((item) => item.price_book_id)?.price_book_id || ''
        if (restoredPriceBookId) {
            setSelectedPriceBookId(restoredPriceBookId)
        }

        setCart(normalizedItems)
        setRestoredSale(sale)
        // Settlement currency is handled by features.default_currency, which we already use.
        // If we needed to force it, we'd need more state, but for now we assume it matches.
        setPaymentType((sale.paymentType as any) || 'cash')
        if (sale.paymentType === 'digital') {
            setDigitalProvider((sale.digitalProvider as any) || 'fib')
        }
        setHeldSales(prev => prev.filter(s => s.id !== sale.id))
        setIsHeldSalesModalOpen(false)

        toast({
            title: t('pos.saleRestored', 'Sale Restored'),
            description: t('pos.saleRestoredDesc', 'Held sale has been restored with its original rates.'),
            duration: 3000
        })
        hapticTrigger('success')
    }

    const handleDeleteHeldSale = (id: string) => {
        setHeldSales(prev => prev.filter(s => s.id !== id))
    }

    const handleActivitiesCheckout = async () => {
        if (cart.length === 0 || !user || !canSellActivities) return

        if (paymentType === 'loan') {
            setPaymentType('cash')
            return
        }

        for (const item of cart) {
            const activity = findStockProduct(item.product_id, item.storageId)
            if (!activity || activity.storageId !== ACTIVITIES_STORAGE_ID) {
                toast({
                    variant: 'destructive',
                    title: t('messages.error'),
                    description: t('activities.messages.activityUnavailable', { defaultValue: 'One or more activities are no longer available.' })
                })
                return
            }

            if (!('isInfiniteActivity' in activity && activity.isInfiniteActivity)
                && item.quantity > activity.inventoryQuantity) {
                toast({
                    variant: 'destructive',
                    title: t('messages.error'),
                    description: t('activities.errors.availabilityInsufficient', { defaultValue: 'This activity no longer has enough availability.' })
                })
                return
            }
        }

        setIsLoading(true)
        try {
            const result = await createActivityTransaction(user.workspaceId, {
                name: t('activities.posSaleName', { defaultValue: 'POS activity sale' }),
                customerName: null,
                occurredAt: new Date().toISOString(),
                currency: settlementCurrency as CurrencyCode,
                paymentMethod: paymentType === 'digital' ? digitalProvider : 'cash',
                notes: null,
                accountId: paymentAccount?.id ?? null,
                accountNameSnapshot: paymentAccount?.name ?? null,
                lines: cart.map((item) => ({
                    activityId: item.product_id,
                    quantity: item.quantity,
                    unitPrice: getCartEffectivePrice(item)
                })),
                createdBy: user.id
            })

            setCart([])
            setDiscountValue('')
            setCompletedActivityCheckout(result)
            setCompletedSaleData(toUISaleFromActivityTransaction(result.transaction, result.lines, user.name))
            setIsSuccessModalOpen(true)
            hapticTrigger('success')
            playCheckoutSound()
            toast({
                title: t('activities.messages.transactionSaved', { defaultValue: 'Activity transaction saved' }),
                description: result.transaction.transactionNo
            })
        } catch (error) {
            const normalizedError = normalizeSupabaseActionError(error)
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: normalizedError.message || t('activities.messages.saveTransactionFailed', { defaultValue: 'Could not save activity transaction' })
            })
        } finally {
            setIsLoading(false)
        }
    }

    const handleCheckoutCore = async (loanRegistrationData?: LoanRegistrationData, trace?: CrudTraceHandle) => {
        const beginCheckout = () => {
            if (checkoutSubmissionInProgress.current || isLoading) return false
            const minimumViolation = cart.map((item) => getCartMinimumPriceViolation(item)).find(Boolean)
            if (minimumViolation) {
                toast({
                    variant: 'destructive',
                    title: t('messages.error'),
                    description: minimumViolation.currencyUnavailable
                        ? t('products.minimumSellingPrice.currencyUnavailable', { productName: minimumViolation.product.name })
                        : t('products.minimumSellingPrice.staffViolation', {
                            productName: minimumViolation.product.name,
                            minimumPrice: formatCurrency(minimumViolation.minimumSellingPrice, minimumViolation.currency, features.iqd_display_preference)
                        })
                })
                return false
            }

            checkoutSubmissionInProgress.current = true
            // Lock the visible checkout controls before any validation or network work
            // begins, preventing a second click from creating a duplicate sale.
            setIsLoading(true)
            return true
        }
        const canBeginCheckout = trace?.measureSync?.(
            'crudDebugger.stages.posCheckoutClick',
            'interaction',
            beginCheckout,
        ) ?? beginCheckout()
        if (!canBeginCheckout) return

        try {
        if (cart.length === 0 || !user) return
        if (paymentType !== 'order') {
            if (trace) {
                await trace.measure('crudDebugger.stages.posCheckoutStockDemandGuard', 'data', () => reservationGuard.assert())
            } else {
                await reservationGuard.assert()
            }
        }

        if (unavailableServiceCartItem) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('services.access.serviceUnavailable')
            })
            return
        }

        const checkoutRoute = getPosCheckoutRoute(paymentType, { isActivitiesStorage: isActivitiesCheckout, isServicesStorage, quickOrderEnabled })
        if (checkoutRoute === 'blocked') { setPaymentType('cash'); return }
        if (checkoutRoute === 'quick-order') {
            setQuickOrderProgressStage(null)
            setIsQuickOrderModalOpen(true)
            return
        }

        if (checkoutRoute === 'activity') {
            await handleActivitiesCheckout()
            return
        }

        const restrictedCartItem = cart.find((item) => {
            if (item.is_service || item.storageId === SERVICES_VIRTUAL_STORAGE_ID || item.storageId === ACTIVITIES_STORAGE_ID) return false
            const itemStorageId = item.storageId || selectedStorageId
            if (!itemStorageId || !storageAccess.canAccessStorage(itemStorageId)) return true
            const product = products.find((candidate) => candidate.id === item.product_id && candidate.storageId === itemStorageId)
            return !product || !canSelectProduct(product)
        })
        if (restrictedCartItem) {
            const itemStorageId = restrictedCartItem.storageId || selectedStorageId
            const productExistsInAccessibleStorage = !!itemStorageId
                && storageAccess.canAccessStorage(itemStorageId)
                && products.some((candidate) => candidate.id === restrictedCartItem.product_id && candidate.storageId === itemStorageId)
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: !itemStorageId || !storageAccess.canAccessStorage(itemStorageId)
                    ? t('storages.permissions.errors.accessDenied')
                    : productExistsInAccessibleStorage
                        ? t('businessPartners.agent.productCategoryExcluded', { defaultValue: 'This product category is not available to this user.' })
                        : t('orders.form.errors.productNotFound', { defaultValue: 'Selected product was not found.' })
            })
            return
        }

        // The workspace policy can be changed from another POS terminal. Check
        // the authoritative value before building a checkout payload so a stale
        // feature cache cannot submit conversion snapshots against a disabled
        // policy.
        if (!isLocalMode && isOnline(user.workspaceId)) {
            let authoritativeCurrencyConversionEnabled: boolean
            try {
                authoritativeCurrencyConversionEnabled = trace
                    ? await trace.measure('crudDebugger.stages.posCheckoutCurrencyPolicy', 'network', () => loadPosCurrencyConversionPolicy(user.workspaceId), 'crudDebugger.details.supabaseRoundTrip')
                    : await loadPosCurrencyConversionPolicy(user.workspaceId)
            }
            catch (error) {
                toast({ variant: 'destructive', title: t('messages.error'), description: normalizeSupabaseActionError(error).message })
                return
            }
            if (authoritativeCurrencyConversionEnabled !== currencyConversionEnabled) {
                await refreshFeatures()
                toast({
                    title: t('pos.currencyConversionPolicyUpdated', 'POS setting updated'),
                    description: t('pos.currencyConversionPolicyUpdatedDescription', 'Currency conversion changed for this workspace. Review the cart and checkout again.')
                })
                return
            }
        }

        if (!currencyConversionEnabled && hasMixedUnmodifiedCartCurrencies) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.currencyConversionSingleCurrencyCart', 'Currency conversion is disabled. A sale can contain products in only one currency.')
            })
            return
        }

        const unavailableOverride = cart.find((item) => item.price_currency_override
            && !features.allowed_currencies.includes(item.price_currency_override))
        if (unavailableOverride) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.priceCurrencyUnavailable', 'This currency is no longer available in the workspace.'),
            })
            return
        }

        const requestedLoanRegistration = loanRegistrationData ?? posCheckoutAttempt.current.input?.loanRegistration
        const validLoanRegistrationData = isLoanRegistrationData(requestedLoanRegistration)
            ? requestedLoanRegistration
            : undefined

        if (paymentType === 'loan' && !validLoanRegistrationData) {
            setIsLoanRegistrationModalOpen(true)
            return
        }

        if (paymentType === 'loan' && validLoanRegistrationData) {
            setIsLoanRegistrationModalOpen(false)
        }

        const missingConversionRate = cart.some(item => !hasPosConversionRate(
            getPosCartItemCurrency(item, getEffectiveProductCurrency(findStockProduct(item.product_id, item.storageId))),
            settlementCurrency,
            posExchangeRates
        ))
        if (missingConversionRate) {
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: t('pos.exchangeRateError') || 'Exchange rate unavailable. Mixed-currency checkout blocked.',
            })
            return
        }

        const stockRequestedByPosition = new Map<string, number>()
        for (const item of cart) {
            const product = findStockProduct(item.product_id, item.storageId)
            const storageId = item.storageId || selectedStorageId

            if (isService(product)) {
                continue
            }

            if (!product || !storageId) {
                toast({
                    variant: 'destructive',
                    title: t('messages.error'),
                    description: t('pos.stockMismatch') || 'One or more cart items no longer match an inventory row.'
                })
                return
            }

            const positionKey = `${item.product_id}:${storageId}`
            const requested = (stockRequestedByPosition.get(positionKey) ?? 0) + getCartInventoryQuantity(item)
            stockRequestedByPosition.set(positionKey, requested)
            if (!hasRemoteStockAuthority && requested > product.inventoryQuantity + 0.000001) {
                const storageName = storages.find((storage) => storage.id === storageId)?.name || t('pos.unknownStorage')
                toast({
                    variant: 'destructive',
                    title: t('messages.error'),
                    description: t('pos.insufficientStock', {
                        productName: product.name,
                        storageName
                    })
                })
                return
            }
        }

        setIsLoading(true)

        const saleId = generateId()
        const checkoutTimestamp = new Date().toISOString()

        // Collect actually used exchange rates for this specific checkout
        const usedCurrencies = new Set(cart.map((item) => getPosCartItemCurrency(
            item,
            getEffectiveProductCurrency(findStockProduct(item.product_id, item.storageId))
        )))

        const exchangeRatesSnapshot = currencyConversionEnabled || hasExplicitCurrencyOverrides
            ? buildPosCheckoutExchangeSnapshot(cart, settlementCurrency)
            : []
        const primary = currencyConversionEnabled || hasExplicitCurrencyOverrides
            ? getPrimaryCheckoutRate(usedCurrencies, settlementCurrency, posExchangeRates)
                ?? exchangeRatesSnapshot[0]
            : null

        const snapshotRate = primary?.rate || 0
        const snapshotSource = primary?.source || 'none'
        const hasExchangeSnapshot = exchangeRatesSnapshot.length > 0
        const exchangeRatesPayload = hasExchangeSnapshot ? exchangeRatesSnapshot : null
        const salesExchangePayload = exchangeSnapshotsToPayloads(exchangeRatesPayload)
        const currencyConversionApplied = currencyConversionEnabled
            || (hasExplicitCurrencyOverrides && hasExchangeSnapshot)

        let batchSalePlans: Awaited<ReturnType<typeof getStockBatchSalePlans>>
        const physicalCart = cart.filter((item) => !isService(findStockProduct(item.product_id, item.storageId)))
        const loadBatchPlans = () => getStockBatchSalePlansForWorkspace(user.workspaceId, physicalCart.map((item) => {
            const storageId = item.storageId || selectedStorageId
            if (!storageId) {
                throw new Error('Storage is required for batched sale items')
            }

            if (item.stock_source_type === 'batch' && !item.stock_source_batch_id) {
                throw new Error(t('pos.stockSource.changed'))
            }

            return {
                productId: item.product_id,
                storageId,
                quantity: getCartInventoryQuantity(item),
                selectedBatchAllocations: item.stock_source_type === 'regular'
                    ? []
                    : item.stock_source_type === 'batch' && item.stock_source_batch_id
                        ? [{ batchId: item.stock_source_batch_id, quantity: getCartInventoryQuantity(item) }]
                        : undefined
            }
        }))
        try {
            batchSalePlans = trace
                ? await trace.measure('crudDebugger.stages.posCheckoutBatchPlanning', 'data', loadBatchPlans)
                : await loadBatchPlans()
        } catch (error) {
            const normalized = normalizeSupabaseActionError(error)
            toast({
                variant: 'destructive',
                title: t('messages.error'),
                description: physicalCart.some((item) => item.stock_source_type)
                    ? t('pos.stockSource.changed')
                    : normalized.message || (t('pos.stockMismatch') || 'Unable to allocate stock batches for one or more items.')
            })
            setIsLoading(false)
            return
        }

        const batchPlanByCartKey = new Map(
            physicalCart.map((item, index) => [getCartItemKey(item), batchSalePlans[index]] as const)
        )

        const itemsWithMetadata = cart.map((item) => {
            const product = findStockProduct(item.product_id, item.storageId)
            const service = isService(product)
            const sourceCurrency = (item.effective_currency ?? getEffectiveProductCurrency(product)) as CurrencyCode
            const originalCurrency = getPosCartItemCurrency(item, sourceCurrency)
            const priceBookPricing = product ? getPriceBookPricing(product) : null
            const fallbackCostPrice = priceBookPricing?.costPrice ?? product?.costPrice ?? 0
            const fallbackCostCurrency = priceBookPricing?.costPrice != null
                ? priceBookPricing.currency
                : (product?.currency ?? sourceCurrency)
            const unitFactor = item.unit_factor ?? 1
            const effectivePrice = getCartEffectivePrice(item)
            const convertedUnitPrice = convertPrice(effectivePrice, originalCurrency, settlementCurrency)
            const batchPlan = batchPlanByCartKey.get(getCartItemKey(item))
            const fallbackLineCostPrice = convertPrice(fallbackCostPrice, fallbackCostCurrency, originalCurrency)
            const baseCostPrice = calculateStockBatchUnitCost(
                batchPlan?.allocations ?? [],
                fallbackLineCostPrice,
                originalCurrency,
                convertPrice,
                batchPlan?.requestedQuantity ?? getCartInventoryQuantity(item)
            )
            const baseConvertedCostPrice = calculateStockBatchUnitCost(
                batchPlan?.allocations ?? [],
                convertPrice(fallbackLineCostPrice, originalCurrency, settlementCurrency),
                settlementCurrency,
                convertPrice,
                batchPlan?.requestedQuantity ?? getCartInventoryQuantity(item)
            )
            const uomCostPrice = item.uom_cost_price == null
                ? null
                : convertPrice(item.uom_cost_price, sourceCurrency, originalCurrency)
            const soldUnitCost = uomCostPrice ?? baseCostPrice * unitFactor
            const convertedSoldUnitCost = uomCostPrice == null
                ? baseConvertedCostPrice * unitFactor
                : convertPrice(uomCostPrice, originalCurrency, settlementCurrency)
            const lineMetadata = {
                ...(service ? createPosServiceNameMetadata(product?.name || item.name, item.service_name_suffix) ?? {} : {}),
                ...(item.price_currency_override ? {
                    posPriceCurrencyOverride: {
                        sourceCurrency,
                        selectedCurrency: item.price_currency_override,
                        sourceUnitPrice: item.price,
                        validationPriceInProductCurrency: product
                            ? convertPrice(effectivePrice, originalCurrency, product.currency)
                            : effectivePrice,
                        exchangeRates: item.price_currency_exchange_snapshot ?? [],
                    }
                } : {}),
            }

            return {
                product_id: item.product_id,
                storage_id: service ? null : item.storageId || selectedStorageId || null,
                product_name: formatPosServiceName(product?.name || 'Unknown', service ? item.service_name_suffix : undefined),
                product_sku: product?.sku || '',
                created_at: checkoutTimestamp,
                updated_at: checkoutTimestamp,
                quantity: item.quantity,
                selling_unit_ref: item.selling_unit_ref ?? null,
                selling_unit_code: item.selling_unit_code ?? item.unit ?? product?.unit ?? null,
                selling_uom_id: item.selling_uom_id ?? null,
                selling_unit_name_snapshot: item.selling_unit_name_snapshot ?? item.selling_unit_code ?? item.unit ?? product?.unit ?? null,
                uom_cost_price: uomCostPrice,
                minimum_selling_price_snapshot: item.minimum_selling_price_snapshot == null || !product
                    ? null
                    : convertPrice(
                        item.minimum_selling_price_snapshot,
                        item.minimum_selling_price_currency_snapshot ?? product.currency,
                        product.currency
                    ),
                base_unit_ref: item.base_unit_ref ?? null,
                base_unit_code: item.base_unit_code ?? product?.unit ?? null,
                unit_factor: unitFactor,
                inventory_quantity: service ? item.quantity : getCartInventoryQuantity(item),
                unit_price: effectivePrice, // negotiated or original
                total_price: effectivePrice * item.quantity,
                cost_price: soldUnitCost,
                converted_cost_price: convertedSoldUnitCost,
                original_currency: originalCurrency,
                original_unit_price: convertPrice(item.price, sourceCurrency, originalCurrency),
                converted_unit_price: convertedUnitPrice,
                settlement_currency: settlementCurrency,
                negotiated_price: item.negotiated_price, // store if negotiated
                metadata: Object.keys(lineMetadata).length > 0 ? lineMetadata : null,
                price_book_id: item.price_book_id ?? null,
                total: convertedUnitPrice * item.quantity,
                // Immutable inventory snapshot at checkout time
                inventory_snapshot: service ? null : product?.inventoryQuantity ?? 0,
                stock_source_type: service ? undefined : item.stock_source_type,
                stock_source_batch_id: service ? undefined : item.stock_source_batch_id,
                batch_allocations: !service && (batchPlan?.allocations.length ?? 0) > 0
                    ? batchPlan!.allocations.map((allocation) => ({
                        batch_id: allocation.batchId,
                        batch_number: allocation.batchNumber,
                        quantity: allocation.quantity,
                        price: allocation.price ?? null,
                        cost_price: allocation.costPrice ?? null,
                        currency: allocation.currency ?? null,
                        expiry_date: allocation.expiryDate ?? null,
                        manufacturing_date: allocation.manufacturingDate ?? null
                    }))
                    : null
            }
        })

        const checkoutPayload = {
            id: saleId,
            workspace_id: user.workspaceId,
            items: itemsWithMetadata,
            total_amount: totalAmount,
            settlement_currency: settlementCurrency,
            currency_conversion_applied: currencyConversionApplied,
            sales_exchange: salesExchangePayload,
            origin: 'pos',
            payment_method: (paymentType === 'cash'
                ? 'cash'
                : paymentType === 'loan'
                    ? 'loan'
                    : digitalProvider) as 'cash' | 'fib' | 'qicard' | 'zaincash' | 'fastpay' | 'loan'
        }

        const atomicLoanPayload = paymentType === 'loan' && validLoanRegistrationData
            ? {
                id: generateId(),
                workspace_id: user.workspaceId,
                sale_id: saleId,
                source: 'pos',
                loan_category: validLoanRegistrationData.installmentCount > 1 ? 'standard' : 'simple',
                direction: 'lent',
                linked_party_type: validLoanRegistrationData.linkedPartyType || null,
                linked_party_id: validLoanRegistrationData.linkedPartyId || null,
                linked_party_name: validLoanRegistrationData.linkedPartyName || null,
                borrower_name: validLoanRegistrationData.borrowerName,
                borrower_phone: validLoanRegistrationData.borrowerPhone,
                borrower_address: validLoanRegistrationData.borrowerAddress,
                borrower_national_id: validLoanRegistrationData.borrowerNationalId,
                principal_amount: totalAmount,
                settlement_currency: settlementCurrency,
                exchange_rate_snapshot: exchangeRatesPayload,
                installment_count: Math.max(1, validLoanRegistrationData.installmentCount),
                installment_frequency: validLoanRegistrationData.installmentFrequency,
                first_due_date: validLoanRegistrationData.firstDueDate,
                notes: validLoanRegistrationData.notes || null,
                created_by: user.id,
                created_at: checkoutTimestamp,
                installments: Array.from(
                    { length: Math.max(1, validLoanRegistrationData.installmentCount) },
                    () => ({ id: generateId() })
                )
            }
            : null

        try {
            const attemptSignature = JSON.stringify({ cart, selectedStorageId, settlementCurrency,
                paymentType, digitalProvider, accountId: paymentAccount?.id ?? null, loan: validLoanRegistrationData })
            const checkoutInput = posCheckoutAttempt.current.getOrCreate(attemptSignature, () => ({
                payload: { ...checkoutPayload, origin: 'pos' }, user,
                minimumPriceValidationItems,
                timestamp: checkoutTimestamp, exchangeRates: exchangeRatesPayload,
                primaryRate: hasExchangeSnapshot ? { rate: snapshotRate, source: snapshotSource } : null,
                maxDiscountPercent: features.max_discount_percent,
                batchPlans: batchSalePlans, loanRegistration: validLoanRegistrationData,
                atomicLoanPayload, account: paymentAccount
            }))
            trace?.setEntityId(checkoutInput.payload.id)
            const result = await commitPosCheckout(checkoutInput, trace)
            if (result.pendingSync) toast({ title: t('inventory.offline.saved') })
            posCheckoutAttempt.current.clear()
            if (result.loanId && validLoanRegistrationData
                && !validLoanRegistrationData.linkedPartyType && validLoanRegistrationData.borrowerName.trim()) {
                setPosLoanSavePartnerData({
                    loanId: result.loanId, borrowerName: validLoanRegistrationData.borrowerName.trim(),
                    borrowerPhone: validLoanRegistrationData.borrowerPhone.trim(),
                    borrowerAddress: validLoanRegistrationData.borrowerAddress.trim(),
                    settlementCurrency: settlementCurrency as CurrencyCode
                })
            }
            const saleData = mapSaleToUniversal({
                ...checkoutInput.payload, sequenceId: result.sequenceId, created_at: checkoutInput.timestamp,
                cashier_id: user.id, cashier_name: user.name
            } as any, { pendingSync: result.pendingSync })
            setCart([])
            setDiscountValue('')
            setPaymentAccount(null)
            setIsLoanRegistrationModalOpen(false)
            setCompletedActivityCheckout(null)
            setCompletedSaleData(saleData)
            setIsSuccessModalOpen(true)
            hapticTrigger('success')
            playCheckoutSound()
            refreshExchangeRate()
        } catch (error) {
            // A confirmed sale stays committed even if its local projection or
            // payment posting fails. Clear the submitted cart to prevent a new
            // sale ID from charging the same cart again; recovery uses saleId.
            if (error instanceof PosCheckoutError && error.committed) {
                posCheckoutAttempt.current.clear()
                setCart([])
                setDiscountValue('')
                setPaymentAccount(null)
                setIsLoanRegistrationModalOpen(false)
            }
            if (!(error instanceof PosCheckoutPendingError)
                && !(error instanceof PosCheckoutError && isRetriableWebRequestError(error.cause))) posCheckoutAttempt.current.clear()
            toast({ variant: 'destructive', title: t('messages.error'),
                description: error instanceof PosCheckoutPendingError
                    ? t('pos.checkoutPendingRecovery', { saleId: error.saleId }) : normalizeSupabaseActionError(error).message })
            throw error
        }
        } finally {
            checkoutSubmissionInProgress.current = false
            setIsLoading(false)
        }
    }

    const handleCheckout = async (loanRegistrationData?: LoanRegistrationData) => {
        if (checkoutSubmissionInProgress.current || isLoading) return
        const checkoutRoute = getPosCheckoutRoute(paymentType, { isActivitiesStorage: isActivitiesCheckout, isServicesStorage, quickOrderEnabled })
        if (checkoutRoute !== 'sale') return handleCheckoutCore(loanRegistrationData)

        return runCrudOperation({
            action: 'create',
            entityKey: 'posSale',
            entityId: posCheckoutAttempt.current.input?.payload.id,
            workspaceId: user?.workspaceId,
        }, (trace) => handleCheckoutCore(loanRegistrationData, trace)).catch(() => undefined)
    }

    const handleQuickOrderSubmit = async (
        checkout: QuickOrderCheckoutData,
        options?: QuickOrderSubmissionOptions
    ) => {
        if (checkoutSubmissionInProgress.current || isLoading) return

        checkoutSubmissionInProgress.current = true
        setIsLoading(true)

        try {
        if (cart.length === 0 || !user) {
            throw new Error(t('pos.emptyCart', { defaultValue: 'Your cart is empty.' }))
        }
        if (checkout.orderStatus !== 'draft') await reservationGuard.assert()
        const minimumViolation = cart.map((item) => getCartMinimumPriceViolation(item)).find(Boolean)
        if (minimumViolation) {
            throw new Error(minimumViolation.currencyUnavailable
                ? t('products.minimumSellingPrice.currencyUnavailable', { productName: minimumViolation.product.name })
                : t('products.minimumSellingPrice.staffViolation', {
                    productName: minimumViolation.product.name,
                    minimumPrice: formatCurrency(minimumViolation.minimumSellingPrice, minimumViolation.currency, features.iqd_display_preference)
                }))
        }
        if (cart.some(shouldRemovePosCartItem)) {
            throw new Error(t('pos.invalidCartQuantity'))
        }
        if (!currencyConversionEnabled && hasMixedUnmodifiedCartCurrencies) {
            throw new Error(t('pos.currencyConversionSingleCurrencyCart', {
                defaultValue: 'Currency conversion is disabled. A sale can contain products in only one currency.'
            }))
        }
        if (cart.some((item) => item.price_currency_override
            && !features.allowed_currencies.includes(item.price_currency_override))) {
            throw new Error(t('pos.priceCurrencyUnavailable', {
                defaultValue: 'This currency is no longer available in the workspace.'
            }))
        }
        if (cart.some((item) => {
            const product = findStockProduct(item.product_id, item.storageId)
            const itemCurrency = getPosCartItemCurrency(item, getEffectiveProductCurrency(product))
            return itemCurrency !== settlementCurrency
                && !hasPosConversionRate(itemCurrency, settlementCurrency, posExchangeRates)
        })) {
            throw new Error(t('pos.priceCurrencyRateUnavailable', {
                defaultValue: 'An exchange rate is unavailable for the selected currency.'
            }))
        }
        if (hasFreeOrderBonus && !canUseOrderFreeBonus) {
            throw new Error(t('pos.freeBonusPermissionRequired'))
        }

        if (unavailableServiceCartItem) {
            throw new Error(t('services.access.serviceUnavailable'))
        }

        const restrictedCartItem = cart.find((item) => {
            if (item.is_service || item.storageId === SERVICES_VIRTUAL_STORAGE_ID || item.storageId === ACTIVITIES_STORAGE_ID) return false
            const itemStorageId = item.storageId || selectedStorageId
            if (!itemStorageId || !storageAccess.canAccessStorage(itemStorageId)) return true
            const product = products.find((candidate) => candidate.id === item.product_id && candidate.storageId === itemStorageId)
            return !product || !canSelectProduct(product)
        })
        if (restrictedCartItem) {
            const itemStorageId = restrictedCartItem.storageId || selectedStorageId
            const productExistsInAccessibleStorage = !!itemStorageId
                && storageAccess.canAccessStorage(itemStorageId)
                && products.some((candidate) => candidate.id === restrictedCartItem.product_id && candidate.storageId === itemStorageId)
            throw new Error(!itemStorageId || !storageAccess.canAccessStorage(itemStorageId)
                ? t('storages.permissions.errors.accessDenied')
                : productExistsInAccessibleStorage
                    ? t('businessPartners.agent.productCategoryExcluded', {
                        defaultValue: 'This product category is not available to this user.'
                    })
                    : t('orders.form.errors.productNotFound', { defaultValue: 'Selected product was not found.' }))
        }

        setQuickOrderProgressStage('preparing')
        setIsLoading(true)
        let orderSaved = false
        try {
            const checkoutTimestamp = new Date().toISOString()
            const usedCurrencies = new Set(cart.map((item) =>
                getPosCartItemCurrency(item, getEffectiveProductCurrency(findStockProduct(item.product_id, item.storageId)))
            ))
            const knownRates = {
                usdIqd: exchangeData ? { rate: exchangeData.rate, source: exchangeData.source, timestamp: exchangeData.timestamp || checkoutTimestamp } : null,
                eurIqd: eurRates.eur_iqd ? { rate: eurRates.eur_iqd.rate, source: eurRates.eur_iqd.source, timestamp: eurRates.eur_iqd.timestamp } : null,
                tryIqd: tryRates.try_iqd ? { rate: tryRates.try_iqd.rate, source: tryRates.try_iqd.source, timestamp: tryRates.try_iqd.timestamp } : null,
                usdEur: eurRates.usd_eur ? { rate: eurRates.usd_eur.rate, source: eurRates.usd_eur.source, timestamp: eurRates.usd_eur.timestamp } : null,
                usdTry: tryRates.usd_try ? { rate: tryRates.usd_try.rate, source: tryRates.usd_try.source, timestamp: tryRates.usd_try.timestamp } : null,
            }
            const exchangeRates = options?.onOrderCreated
                ? [...new Map([
                    ...(currencyConversionEnabled || hasExplicitCurrencyOverrides
                        ? buildPosCheckoutExchangeSnapshot(cart, settlementCurrency)
                        : []),
                    ...quickOrderCommissionExchangeRates,
                ].map((snapshot) => [snapshot.pair.toUpperCase(), snapshot])).values()]
                : currencyConversionEnabled || hasExplicitCurrencyOverrides
                    ? buildPosCheckoutExchangeSnapshot(cart, settlementCurrency)
                    : []
            const primaryRate = currencyConversionEnabled || hasExplicitCurrencyOverrides
                ? getPrimaryCheckoutRate(usedCurrencies, settlementCurrency, knownRates) ?? exchangeRates[0]
                : null

            const enteredTotalDiscount = Number.parseFloat(discountValue)
            const hasEnteredTotalDiscount = Number.isFinite(enteredTotalDiscount) && enteredTotalDiscount > 0
            const discountRate = !hasEnteredTotalDiscount
                ? 0
                : discountType === 'percent'
                    ? Math.min(enteredTotalDiscount, 100) / 100
                    : originalSubtotal > 0
                        ? Math.min(enteredTotalDiscount / originalSubtotal, 1)
                        : 0
            let discountedSubtotal = 0
            const orderItems: SalesOrderItem[] = cart.map((item) => {
                const product = findStockProduct(item.product_id, item.storageId)
                const storageId = item.storageId || selectedStorageId
                if (!product || !storageId) {
                    throw new Error(t('pos.stockMismatch', { defaultValue: 'One or more cart items no longer match an inventory row.' }))
                }
                const service = isService(product)

                const sourceCurrency = (item.effective_currency ?? getEffectiveProductCurrency(product)) as CurrencyCode
                const originalCurrency = getPosCartItemCurrency(item, sourceCurrency)
                const priceBookItem = item.price_book_id
                    ? priceBookCatalog.priceBookItems.find((entry) => (
                        !entry.isDeleted
                        && entry.priceBookId === item.price_book_id
                        && entry.productId === product.id
                    ))
                    : undefined
                const effectivePrice = getCartEffectivePrice(item)
                const basePrice = getCartBasePrice(item)
                const bulkDiscountMatchesPrice = discountRate > 0
                    && Math.abs(effectivePrice - basePrice * (1 - discountRate)) < 0.001
                // POS stores its total discount as a negotiated unit price. For
                // Quick Orders, restore only prices that match that bulk discount
                // so the sale order records the discount at order level instead.
                const orderUnitPrice = bulkDiscountMatchesPrice ? basePrice : effectivePrice
                const convertedUnitPrice = roundOrderValue(convertPrice(orderUnitPrice, originalCurrency, settlementCurrency))
                const convertedEffectiveUnitPrice = roundOrderValue(convertPrice(effectivePrice, originalCurrency, settlementCurrency))
                discountedSubtotal += roundOrderValue(convertedEffectiveUnitPrice * item.quantity)
                const coefficient = item.unit_factor ?? 1
                const selectedUnitCostPrice = item.uom_cost_price != null
                    ? convertPrice(item.uom_cost_price, sourceCurrency, originalCurrency)
                    : priceBookItem?.costPrice != null
                        ? convertPrice(priceBookItem.costPrice, priceBookItem.currency, originalCurrency) * coefficient
                        : convertPrice(product.costPrice ?? 0, product.currency, originalCurrency) * coefficient
                const costSnapshot = normalizeOrderLineUnitCostSnapshot(
                    selectedUnitCostPrice,
                    roundOrderValue(convertPrice(selectedUnitCostPrice, originalCurrency, settlementCurrency)),
                    coefficient
                )
                const freeBonusQuantity = getOrderLineFreeBonusQuantity(item)
                const selectedStockBatch = item.stock_source_type === 'batch'
                    ? product.stockBatches.find((batch) => batch.id === item.stock_source_batch_id)
                    : null
                if (item.stock_source_type === 'batch' && !selectedStockBatch) {
                    throw new Error(t('pos.stockSource.changed'))
                }

                return {
                    id: generateId(),
                    productId: product.id,
                    note: item.note?.trim() || null,
                    storageId: getPersistedSalesOrderItemStorageId(product, storageId),
                    productName: formatPosServiceName(product.name, service ? item.service_name_suffix : undefined),
                    stockSourceType: service ? undefined : item.stock_source_type,
                    stockSourceBatchId: service ? undefined : item.stock_source_batch_id,
                    stockSourceBatchNumber: service ? undefined : item.stock_source_batch_number,
                    stockSourceExpiryDate: service ? undefined : item.stock_source_expiry_date,
                    ...((service || item.price_currency_override)
                        ? { metadata: {
                            ...(service ? createPosServiceNameMetadata(product.name, item.service_name_suffix) ?? {} : {}),
                            ...(item.price_currency_override ? {
                                posPriceCurrencyOverride: {
                                    sourceCurrency,
                                    selectedCurrency: item.price_currency_override,
                                    sourceUnitPrice: item.price,
                                    validationPriceInProductCurrency: convertPrice(effectivePrice, originalCurrency, product.currency),
                                    exchangeRates: item.price_currency_exchange_snapshot ?? [],
                                }
                            } : {}),
                        } }
                        : {}),
                    productSku: product.sku,
                    unit: item.selling_unit_code ?? product.unit,
                    uomId: item.selling_uom_id ?? null,
                    uomNameSnapshot: item.selling_unit_name_snapshot ?? item.selling_unit_code ?? product.unit,
                    unitRef: item.selling_unit_ref as never,
                    unitNameSnapshot: item.selling_unit_name_snapshot ?? item.selling_unit_code ?? product.unit,
                    baseUnitRef: item.base_unit_ref as never,
                    baseUnitCode: item.base_unit_code ?? product.unit,
                    baseUnitNameSnapshot: item.base_unit_code ?? product.unit,
                    unitFactor: coefficient,
                    minimumSellingPriceSnapshot: item.minimum_selling_price_snapshot == null
                        ? null
                        : convertPrice(
                            item.minimum_selling_price_snapshot,
                            item.minimum_selling_price_currency_snapshot ?? product.currency,
                            product.currency
                        ),
                    quantity: item.quantity,
                    inventoryQuantity: item.quantity * coefficient,
                    ...(freeBonusQuantity > 0 ? { freeBonusQuantity } : {}),
                    ...(freeBonusQuantity > 0 ? { freeBonusInventoryQuantity: freeBonusQuantity * coefficient } : {}),
                    ...(freeBonusQuantity > 0 && item.freeBonusUnit && item.freeBonusUnit !== product.unit
                        ? { freeBonusUnit: item.freeBonusUnit }
                        : {}),
                    lineTotal: roundOrderValue(convertedUnitPrice * item.quantity),
                    originalCurrency,
                    originalUnitPrice: orderUnitPrice,
                    convertedUnitPrice,
                    settlementCurrency,
                    ...costSnapshot,
                    priceBookId: priceBookItem?.priceBookId ?? item.price_book_id ?? null,
                    priceBookItemId: priceBookItem?.id ?? null,
                    // A null list keeps the normal FEFO allocation behavior;
                    // an empty list explicitly reserves regular stock only.
                    batchAllocations: item.stock_source_type === 'regular'
                        ? []
                        : selectedStockBatch
                            ? [{
                                batchId: selectedStockBatch.id,
                                batchNumber: selectedStockBatch.batchNumber,
                                quantity: getCartInventoryQuantity(item),
                                price: selectedStockBatch.price ?? null,
                                costPrice: selectedStockBatch.costPrice ?? null,
                                currency: selectedStockBatch.currency ?? null,
                                expiryDate: selectedStockBatch.expiryDate ?? null,
                                manufacturingDate: selectedStockBatch.manufacturingDate ?? null
                            }]
                            : null
                }
            })
            const subtotal = roundOrderValue(orderItems.reduce((sum, item) => sum + item.lineTotal, 0))
            const total = roundOrderValue(Math.max(0, discountedSubtotal))
            const orderDiscount = roundOrderValue(Math.max(0, subtotal - total))
            const paymentMethod = checkout.paymentMethod as SalesOrder['paymentMethod']
            const isFinanced = isOrderFinancingMethod(paymentMethod)
            const initialPaymentAmount = isFinanced
                ? roundOrderValue(Math.max(0, checkout.initialPaymentAmount))
                : 0
            const remainingBalance = roundOrderValue(Math.max(0, total - initialPaymentAmount))
            const sourceStorageIds = Array.from(new Set(orderItems
                .map((item) => item.storageId)
                .filter((storageId): storageId is string => Boolean(storageId) && storageId !== SERVICES_VIRTUAL_STORAGE_ID)))
            const savedOrder = await createQuickSalesOrder(user.workspaceId, {
                businessPartnerId: checkout.customer.id,
                customerId: checkout.customer.id,
                customerName: checkout.customer.partnerName,
                salesAccountAgentId: checkout.salesAccountAgentId ?? null,
                commissionEnabled: checkout.commissionEnabled,
                sourceStorageId: sourceStorageIds.length === 1 ? sourceStorageIds[0] : null,
                items: orderItems,
                subtotal,
                discount: orderDiscount,
                tax: 0,
                total,
                currency: settlementCurrency,
                exchangeRate: primaryRate?.rate ?? null,
                exchangeRateSource: primaryRate?.source ?? null,
                exchangeRateTimestamp: primaryRate?.timestamp ?? null,
                exchangeRates: exchangeRates.length > 0 ? exchangeRates : null,
                status: checkout.orderStatus,
                expectedDeliveryDate: null,
                actualDeliveryDate: null,
                isPaid: !isFinanced && checkout.paymentStatus === 'paid',
                paymentStatus: checkout.paymentStatus,
                paidAmount: isFinanced
                    ? initialPaymentAmount
                    : checkout.paymentStatus === 'paid' ? total : 0,
                balanceAmount: isFinanced
                    ? remainingBalance
                    : checkout.paymentStatus === 'paid' ? 0 : total,
                paidAt: !isFinanced && checkout.paymentStatus === 'paid' ? checkoutTimestamp : null,
                paymentMethod,
                initialPaymentAmount,
                initialPaymentAccountId: checkout.paymentAccountId ?? null,
                initialPaymentAccountNameSnapshot: checkout.paymentAccountNameSnapshot ?? null,
                linkedLoanId: null,
                isInstallmentBased: paymentMethod === 'installments',
                installmentCount: paymentMethod === 'installments' ? checkout.installmentCount : 0,
                installmentFrequency: isFinanced ? checkout.installmentFrequency : null,
                firstDueDate: isFinanced ? checkout.firstDueDate : null,
                nextDueDate: isFinanced ? checkout.firstDueDate : null,
                reservedAt: null,
                notes: checkout.notes || undefined,
                // The order is deliberately a normal Sales Order, never a POS
                // sale or POS-origin record.
                sourceChannel: 'manual',
                createdAt: checkoutTimestamp
            }, user.id, {
                onProgress: (stage) => setQuickOrderProgressStage(stage),
                actingUserRole: user.role,
                minimumPriceValidationItems
            })

            let commissionAssignmentError: unknown = null
            try {
                await options?.onOrderCreated?.(savedOrder)
            } catch (error) {
                commissionAssignmentError = error
            }

            orderSaved = true
            setCart([])
            setDiscountValue('')
            setIsQuickOrderModalOpen(false)
            resetCheckoutPaymentType()
            setCompletedActivityCheckout(null)
            setCompletedQuickOrder({
                id: savedOrder.id,
                orderNumber: savedOrder.orderNumber,
                total: savedOrder.total,
                currency: savedOrder.currency,
                // createQuickSalesOrder preserves the submitted Quick Order
                // lifecycle status; retain the narrowed modal contract here.
                status: checkout.orderStatus
            })
            setIsQuickOrderSuccessModalOpen(true)
            hapticTrigger('success')
            playCheckoutSound()
            refreshExchangeRate()
            if (commissionAssignmentError) {
                console.error('[POS] Commission attribution needs attention for saved quick order:', commissionAssignmentError)
                toast({
                    title: t('salesAgentCommissions.assignmentNeedsAttention'),
                    description: t('salesAgentCommissions.assignmentNeedsAttentionDescription'),
                    variant: 'destructive'
                })
            }
        } finally {
            setIsLoading(false)
            if (!orderSaved) {
                setQuickOrderProgressStage(null)
            }
        }
        } finally {
            checkoutSubmissionInProgress.current = false
            setIsLoading(false)
        }
    }





    return (
        <div className="h-full min-w-0 flex flex-col gap-2">
            {DeveloperTestButton && <div className="flex shrink-0 justify-end"><Suspense fallback={null}><DeveloperTestButton suiteId="pos" /></Suspense></div>}
            <div className="min-h-0 flex-1 min-w-0 flex flex-col lg:flex-row gap-4 overflow-hidden lg:m-0">
            {isLayoutMobile ? (
                <div className="flex-1 flex flex-col bg-background relative overflow-hidden">
                    <MobileHeader
                        mobileView={mobileView}
                        setMobileView={setMobileView}
                        totalItems={totalItems}
                        storages={posStorages}
                        selectedStorageId={selectedStorageId}
                        setSelectedStorageId={handleStorageSelect}
                        priceBooks={isActivitiesStorage ? [] : posPriceBooks}
                        selectedPriceBookId={selectedPriceBookId}
                        setSelectedPriceBookId={handlePriceBookSelect}
                        refreshExchangeRate={refreshExchangeRate}
                        exchangeData={exchangeData}
                        heldSalesCount={heldSales.length}
                        onOpenHeldSales={() => setIsHeldSalesModalOpen(true)}
                        t={t}
                        toast={toast}
                        showExchangeTicker={!isActivitiesStorage && showExchangeTicker}
                        setShowExchangeTicker={setShowExchangeTicker}
                        showExchangeTools={!isActivitiesStorage}
                    />
                    <div className={cn(
                        "flex flex-1 min-h-0 flex-col relative no-scrollbar overflow-hidden"
                    )}>
                        {!isActivitiesStorage && showExchangeTicker && (
                            <div
                                className="shrink-0 cursor-pointer active:bg-primary/5 transition-colors border-b border-border/50 bg-background"
                                onClick={() => setShowExchangeTicker(false)}
                            >
                                <ExchangeTicker
                                    exchangeData={exchangeData}
                                    eurRates={eurRates}
                                    tryRates={tryRates}
                                    status={status}
                                    currencyStatus={currencyStatus}
                                    features={features}
                                    t={t}
                                />
                            </div>
                        )}
                        {mobileView === 'grid' ? (
                            <MobileGrid
                                workspaceId={user?.workspaceId}
                                hasRemoteStockAuthority={hasRemoteStockAuthority}
                                t={t}
                                search={search}
                                setSearch={setSearch}
                                setIsSkuModalOpen={setIsSkuModalOpen}
                                setIsBarcodeModalOpen={setIsBarcodeModalOpen}
                                setIsCameraProductScannerOpen={setIsCameraProductScannerOpen}
                                isDeviceScannerAutoEnabled={isDeviceScannerAutoEnabled}
                                filteredProducts={filteredProducts}
                                catalogColumns={catalogGridColumns}
                                gridRef={catalogGridRef}
                                cart={cart}
                                selectCatalogProduct={selectCatalogProduct}
                                getProductCardStockDisplay={getProductCardStockDisplay}
                                getCartItemKey={getCartItemKey}
                                onHoldForFreeOnlyOrder={openMobileFreeOnlyProduct}
                                canUseOrderFreeBonus={canUseOrderFreeBonus}
                                quickOrderEnabled={quickOrderEnabled && !isActivitiesStorage}
                                updateQuantity={updateQuantity}
                                features={features}
                                getDisplayImageUrl={getDisplayImageUrl}
                                categories={isActivitiesStorage ? [] : categories}
                                selectedStorageId={selectedStorageId}
                                selectedCategory={selectedCategory}
                                setSelectedCategory={setSelectedCategory}
                                getActiveDiscount={getActiveDiscountForProduct}
                                getPriceBookPricing={getPriceBookPricing}
                                showQuantityIndicator={showQuantityIndicator}
                                showCategories={showCategories}
                            />
                        ) : (
                            <MobileCart
                                cart={cart}
                                removeFromCart={removeFromCart}
                                updateQuantity={updateQuantity}
                                getCartItemKey={getCartItemKey}
                                features={features}
                                totalAmount={totalAmount}
                                settlementCurrency={settlementCurrency}
                                paymentType={paymentType}
                                setPaymentType={setPaymentType}
                                isOrderPaymentLocked={hasFreeOrderBonus}
                                workspaceId={user?.workspaceId}
                                paymentAccount={paymentAccount}
                                setPaymentAccount={setPaymentAccount}
                                digitalProvider={digitalProvider}
                                setDigitalProvider={selectDigitalProvider}
                                quickOrderEnabled={quickOrderEnabled}
                                handleCheckout={handleCheckout}
                                handleHoldSale={handleHoldSale}
                                isLoading={isLoading}
                                canPreprintReceipt={canPreprintReceipt}
                                handlePreprintReceipt={handlePreprintReceipt}
                                isPreprinting={isPreprinting}
                                isLoadingPreprintTemplate={isLoadingPreprintTemplate}
                                getDisplayImageUrl={getDisplayImageUrl}
                                products={cartLookupProducts}
                                getCartMinimumPriceViolation={getCartMinimumPriceViolation}
                                hasMinimumSellingPriceViolation={hasMinimumSellingPriceViolation}
                                convertPrice={convertPrice}
                                openPriceEdit={openPriceEdit}
                                clearNegotiatedPrice={clearNegotiatedPrice}
                                discountValue={discountValue}
                                setDiscountValue={handleTotalDiscountInputChange}
                                formatDiscountValue={formatNumberWithCommas}
                                discountType={discountType}
                                setDiscountType={setDiscountType}
                                hasTrulyMissingRates={hasTrulyMissingRates}
                                hasLoadingRates={hasLoadingRates}
                                t={t}
                                setDynamicUnitModal={setDynamicUnitModal}
                                setExactQuantity={setExactQuantity}
                                unitRegistry={unitRegistry}
                                isActivitiesCheckout={isActivitiesCheckout}
                                showCartStorageLabels={showCartStorageLabels}
                                getCartStorageName={getCartStorageName}
                                fallbackStorageId={selectedStorageId}
                                showOrderFreeBonus={showOrderFreeBonus}
                                onOpenFreeBonusEditor={openFreeBonusEditor}
                            />
                        )}
                    </div>
                </div>
            ) : (
                <>
                    {/* Desktop ... (rest of existing code) */}
                    {/* Products Grid */}
                    <div className="flex-1 min-w-0 flex flex-col gap-4">
                        <div className="flex items-center gap-4 bg-card p-4 rounded-xl border border-border shadow-sm">
                            <StorageSelector
                                storages={posStorages}
                                selectedStorageId={selectedStorageId}
                                onSelect={handleStorageSelect}
                            />

                            {priceBooksEnabled && !isActivitiesStorage && posPriceBooks.length > 0 && (
                                <PosPriceBookSelector
                                    priceBooks={posPriceBooks}
                                    selectedPriceBookId={selectedPriceBookId}
                                    onSelect={handlePriceBookSelect}
                                />
                            )}

                            <UiAccessGate>
                                <div className="flex items-center gap-2 animate-in fade-in zoom-in duration-300">
                                    <Button
                                        variant="outline"
                                        type="button"
                                        className="h-12 w-[140px] rounded-xl border-dashed border-primary/50 bg-primary/5 font-bold flex items-center gap-2"
                                        onClick={() => setIsPosAdjustOpen(true)}
                                        title={t('pos.posAdjust', 'Pos Adjust')}
                                    >
                                        <Menu className="w-4 h-4 text-primary" />
                                        {t('pos.posAdjust', 'Pos Adjust')}
                                    </Button>
                                </div>
                            </UiAccessGate>
                            <div className="relative flex-1">
                                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                                <Input
                                    placeholder={t('pos.searchPlaceholder') || "Search products..."}
                                    value={search}
                                    onChange={(e) => setSearch(e.target.value)}
                                    ref={searchInputRef}
                                    className="pl-10 h-12 text-lg"
                                    tabIndex={isPosKeyboardSelectionEnabled ? -1 : 0}
                                />
                            </div>
                            <div className="flex gap-2">
                                <Button
                                    variant="outline"
                                    className="h-12 w-12 rounded-xl relative overflow-hidden"
                                    onClick={() => setIsSkuModalOpen(true)}
                                    title="Scan SKU (Hotkey: P)"
                                    tabIndex={isPosKeyboardSelectionEnabled ? -1 : 0}
                                >
                                    <Barcode className="w-5 h-5" />
                                </Button>
                                <Button
                                    variant="outline"
                                    className="h-12 px-4 rounded-xl relative flex items-center gap-2"
                                    onClick={() => setIsBarcodeModalOpen(true)}
                                    title="Barcode Scanner (Hotkey: K)"
                                    tabIndex={isPosKeyboardSelectionEnabled ? -1 : 0}
                                >
                                    {isDeviceScannerAutoEnabled ? (
                                        <ScanBarcode className="w-5 h-5" />
                                    ) : (
                                        <Camera className="w-5 h-5" />
                                    )}
                                    <div className={`w-2.5 h-2.5 rounded-full ${isScannerAutoActive ? 'bg-emerald-500' : 'bg-red-500'} border border-background shadow-sm`} />
                                </Button>
                            </div>
                        </div>

                        <div className="flex flex-1 min-h-0 flex-col overflow-hidden pr-2">
                            {/* Categories */}
                            {showCategories && !isActivitiesStorage && categories.length > 0 && (
                                <div className="flex shrink-0 gap-2 overflow-x-auto pb-4 scrollbar-none no-scrollbar">
                                    <button
                                        key="all"
                                        onClick={() => setSelectedCategory('all')}
                                        className={cn(
                                            "whitespace-nowrap px-6 py-2.5 rounded-full text-sm font-bold transition-all",
                                            selectedCategory === 'all' ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20" : "bg-card border border-border text-muted-foreground"
                                        )}
                                    >
                                        {t('common.all') || 'All Items'}
                                    </button>
                                    {categories.map((cat) => (
                                        <button
                                            key={cat.id}
                                            onClick={() => setSelectedCategory(cat.id)}
                                            className={cn(
                                                "whitespace-nowrap px-6 py-2.5 rounded-full text-sm font-bold transition-all",
                                                selectedCategory === cat.id ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20" : "bg-card border border-border text-muted-foreground"
                                            )}
                                        >
                                            {cat.name}
                                        </button>
                                    ))}
                                </div>
                            )}
                            <Virtuoso
                                key={`${selectedStorageId}:${selectedCategory}:${search}`}
                                ref={catalogGridRef}
                                data={filteredProductRows}
                                style={{ height: '100%' }}
                                increaseViewportBy={{ top: 250, bottom: 500 }}
                                itemContent={(rowIndex, row) => (
                                    <div
                                        className="grid gap-4 pb-4"
                                        style={{ gridTemplateColumns: `repeat(${catalogGridColumns}, minmax(0, 1fr))` }}
                                    >
                                        {row.map((product, columnIndex) => {
                                    const index = rowIndex * catalogGridColumns + columnIndex
                                    const productCartItems = cart.filter((item) => item.product_id === product.id && item.storageId === product.storageId)
                                    const inCartQuantity = productCartItems.reduce((sum, item) => sum + getCartInventoryQuantity(item), 0)
                                    const cardStockDisplay = product.hasBatches
                                        ? getProductCardStockDisplay(product, cart)
                                        : null
                                    const displayBatch = cardStockDisplay?.batch ?? null
                                    const isInfiniteActivity = product.isInfiniteActivity === true
                                    const isServiceProduct = isService(product)
                                    const remainingQuantity = (isInfiniteActivity || isServiceProduct)
                                        ? ACTIVITY_POS_QUANTITY_LIMIT
                                        : cardStockDisplay?.inventoryQuantity ?? product.quantity - inCartQuantity
                                    const minStock = product.minStockLevel || 5
                                    const isLowStock = remainingQuantity <= minStock
                                    const isCriticalStock = remainingQuantity <= (minStock / 2)
                                    const isCachedOutOfStock = !hasRemoteStockAuthority && remainingQuantity <= 0
                                    const isCachedLowStock = !hasRemoteStockAuthority && isLowStock
                                    const priceBookPricing = isInfiniteActivity ? null : getPriceBookPricing(product)
                                    const basePrice = priceBookPricing?.price ?? product.price
                                    const priceCurrency = (priceBookPricing?.currency ?? product.currency) as CurrencyCode
                                    const activeDiscount = getActiveDiscountForProduct(product, basePrice, priceCurrency)
                                    const displayPrice = activeDiscount?.discountPrice ?? basePrice

                                    return (
                                        <button
                                            key={product.id}
                                            data-testid="pos-product-card"
                                            data-product-id={product.id}
                                                ref={el => productRefs.current[index] = el}
                                            onClick={() => selectCatalogProduct(product)}
                                            disabled={!hasRemoteStockAuthority && !isInfiniteActivity && !isServiceProduct && remainingQuantity <= 0}
                                            className={cn(
                                                "group relative bg-card hover:bg-accent/5 rounded-[1.5rem] border border-border/50 p-4 transition-all duration-300 hover:shadow-2xl hover:shadow-primary/5 hover:-translate-y-1 flex flex-col gap-4 overflow-hidden text-left outline-none",
                                                product.hasBatches && "border-sky-300/70 bg-gradient-to-br from-sky-50/70 via-card to-card shadow-[0_10px_30px_rgba(14,165,233,0.08)] dark:border-sky-500/25 dark:from-sky-500/10",
                                                !hasRemoteStockAuthority && !isInfiniteActivity && !isServiceProduct && remainingQuantity <= 0 ? 'opacity-60 cursor-not-allowed' : '',
                                                // Keyboard focus highlight (Electron only)
                                                (isPosKeyboardSelectionEnabled && focusedSection === 'grid' && focusedProductIndex === index) ? "ring-2 ring-primary ring-offset-2 ring-offset-background scale-[1.02] shadow-lg z-10 box-shadow-[0_0_0_2px_hsl(var(--primary))]" : ""
                                            )}
                                        >
                                            {/* Product Image Wrapper */}
                                            <div className="relative aspect-square rounded-2xl bg-muted/30 border border-border/20 overflow-hidden flex items-center justify-center">
                                                <ProductImage
                                                    url={product.imageUrl}
                                                    name={product.name}
                                                    getDisplayImageUrl={getDisplayImageUrl}
                                                    className="w-full h-full group-hover:scale-110"
                                                    fallbackIcon={<Zap className="w-10 h-10 opacity-10 text-muted-foreground group-hover:scale-110 transition-transform duration-500" />}
                                                />

                                                {/* POS Indicators (Cart & Stock) */}
                                                {inCartQuantity > 0 && (
                                                    <div className="absolute top-2 left-2 bg-emerald-500 text-white px-2.5 py-1.5 rounded-2xl text-[12px] font-black animate-pop-in border border-emerald-400 shadow-md z-10">
                                                        +{inCartQuantity}
                                                    </div>
                                                )}

                                                {isServiceProduct && <div className="absolute top-2 right-2 rounded-full bg-primary/10 px-2 py-1 text-[10px] font-black uppercase text-primary">Service</div>}
                                                {showQuantityIndicator && !isInfiniteActivity && !isServiceProduct && <div className={cn(
                                                    "absolute top-2 right-2 px-2.5 py-1.5 rounded-2xl text-[12px] font-black uppercase tracking-tighter shadow-md z-10",
                                                    isCachedOutOfStock
                                                        ? "bg-destructive text-destructive-foreground"
                                                        : isCachedLowStock
                                                            ? isCriticalStock
                                                                ? "bg-red-500 text-white shadow-[0_0_8px_rgba(239,68,68,0.4)]"
                                                                : "bg-amber-400 text-amber-950"
                                                            : "bg-emerald-500/10 text-emerald-600 border border-emerald-500/20 backdrop-blur-md"
                                                )} data-testid="pos-product-quantity">
                                                    <SellableStockQuantity workspaceId={user?.workspaceId} productId={product.id} storageId={product.storageId} inCart={inCartQuantity} /> <span className="text-[10px] opacity-70 ml-0.5">{t(`products.units.${product.unit}`, product.unit).toUpperCase()}</span>
                                                </div>}

                                                {activeDiscount && (
                                                    <div className={cn(
                                                        "absolute left-2 rounded-2xl bg-emerald-500 px-2.5 py-1 text-[11px] font-black text-white shadow-md z-10",
                                                        "bottom-2"
                                                    )}>
                                                        {formatDiscountBadge(activeDiscount, priceCurrency, features.iqd_display_preference)}
                                                    </div>
                                                )}

                                                {displayBatch?.expiryDate && (
                                                    <div className={cn(
                                                        "absolute bottom-2 right-2 rounded-2xl px-2.5 py-1 text-[9px] font-black shadow-md z-10 backdrop-blur-md truncate",
                                                        getBatchExpiryStatus(displayBatch.expiryDate) === 'expired'
                                                            ? "bg-rose-500/90 text-white border border-rose-400/50"
                                                            : getBatchExpiryStatus(displayBatch.expiryDate) === 'soon'
                                                                ? "bg-amber-400/90 text-amber-950 border border-amber-300/50"
                                                                : "bg-background/80 text-sky-700 dark:text-sky-300 border border-border/50"
                                                    )}>
                                                        EXP {formatBatchExpiryDate(displayBatch.expiryDate)}
                                                    </div>
                                                )}
                                            </div>

                                            {!isInfiniteActivity && !isServiceProduct && <StockReservationInfo workspaceId={user?.workspaceId} productId={product.id} storageId={product.storageId} interactive={false} hideWhenUnreserved />}
                                            {/* Product Info */}
                                            <div className="flex-1 space-y-2 flex flex-col">
                                                <div className="flex items-center justify-between text-[10px] font-mono font-bold text-muted-foreground uppercase tracking-widest opacity-60 gap-2">
                                                    <span className="truncate">{product.sku}</span>
                                                    {displayBatch?.batchNumber && (
                                                        <span className="text-secondary-foreground/80 shrink-0">
                                                            BATCH {displayBatch.batchNumber}
                                                        </span>
                                                    )}
                                                </div>
                                                <h3 className="font-bold text-foreground text-sm line-clamp-2 leading-snug group-hover:text-primary transition-colors">
                                                    {product.name}
                                                </h3>
                                            </div>

                                            {/* Pricing */}
                                            <div className="pt-2 border-t border-border/40">
                                                {activeDiscount ? (
                                                    <div className="space-y-0.5">
                                                        <div className="text-xs font-semibold text-muted-foreground line-through">
                                                            {formatCurrency(basePrice, priceCurrency, features.iqd_display_preference)}
                                                        </div>
                                                        <div className={cn('text-lg font-black text-emerald-600', priceBookPricing && 'flex items-center justify-between gap-2')}>
                                                            {formatCurrency(displayPrice, priceCurrency, features.iqd_display_preference)}
                                                        </div>
                                                    </div>
                                                ) : (
                                                    <div className={cn('text-lg font-black text-primary', priceBookPricing && 'flex items-center justify-between gap-2')}>
                                                        <span className={cn(priceBookPricing && 'text-amber-500')}>
                                                            {formatCurrency(displayPrice, priceCurrency, features.iqd_display_preference)}
                                                        </span>
                                                        {priceBookPricing && (
                                                            <span className="truncate text-[10px] font-bold uppercase tracking-wide text-amber-600/90">
                                                                {priceBookPricing.priceBookName}
                                                            </span>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                        </button>
                                    )
                                        })}
                                    </div>
                                )}
                            />
                        </div>
                    </div>

                    {/* Cart Sidebar */}
                    <div
                        ref={sidebarRef}
                        className={cn(
                            "bg-card border border-border rounded-xl flex shrink-0 flex-col shadow-xl relative",
                            isResizing ? "transition-none will-change-[width]" : "transition-all duration-300"
                        )}
                        style={{ width: isLayoutMobile ? '100%' : `${cartPanelWidth}px` }}
                    >
                        {/* Resize Handle - Desktop Only */}
                        {!isLayoutMobile && !isTabletLayout && (
                            <div
                                className={cn(
                                    "absolute top-0 bottom-0 w-2 cursor-col-resize z-[60] flex items-center justify-center group",
                                    isRTL ? "right-0 translate-x-1/2" : "left-0 -translate-x-1/2"
                                )}
                                onMouseDown={handleMouseDown}
                                onDoubleClick={() => setCartWidth(502)}
                                title={t('pos.resetWidth') || "Double click to reset width"}
                            >
                                <div className="w-0.5 h-8 rounded-full bg-border group-hover:bg-primary/50 transition-colors" />
                            </div>
                        )}
                        <div className="p-4 border-b border-border bg-muted/5">
                            <div className="flex items-center justify-between">
                                <h2 className="text-xl font-bold flex items-center gap-2">
                                    <ShoppingCart className="w-5 h-5" />
                                    {isAdmin && !isActivitiesStorage ? (
                                        <PressAndHoldButton
                                            variant="ghost"
                                            size="sm"
                                            onComplete={openCurrencyConversionSettings}
                                            idleLabel={t('pos.currentSale') || 'Current Sale'}
                                            holdingLabel={t('pos.openingCurrencySettings', 'Keep holding…')}
                                            loadingLabel={t('common.loading', 'Loading…')}
                                            showProgress={false}
                                            className="h-auto min-h-0 px-0 py-0 text-xl font-bold hover:bg-transparent hover:text-foreground"
                                        />
                                    ) : (
                                        <span>{t('pos.currentSale') || 'Current Sale'}</span>
                                    )}
                                </h2>
                                {heldSales.length > 0 && (
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => setIsHeldSalesModalOpen(true)}
                                        className="h-8 rounded-lg bg-primary/5 border-primary/20 text-primary font-bold flex items-center gap-2 hover:bg-primary/10 transition-all border-2"
                                    >
                                        <Archive className="w-3.5 h-3.5" />
                                        <span>{heldSales.length}</span>
                                    </Button>
                                )}
                            </div>
                            <div className="text-xs text-muted-foreground mt-1">
                                {totalItems} {totalItems === 1 ? t('common.item') : t('common.items')}
                            </div>
                        </div>

                        <div className="flex-1 min-h-0 relative flex flex-col">
                            {/* Scroll Indicators */}
                            {canScrollUp && (
                                <div className="absolute top-2 left-1/2 -translate-x-1/2 z-10 bg-background/80 backdrop-blur-sm p-1.5 rounded-full border border-border shadow-sm animate-bounce pointer-events-none">
                                    <ChevronUp className="w-4 h-4 text-primary" />
                                </div>
                            )}
                            {canScrollDown && (
                                <div className="absolute bottom-2 left-1/2 -translate-x-1/2 z-10 bg-background/80 backdrop-blur-sm p-1.5 rounded-full border border-border shadow-sm animate-bounce pointer-events-none">
                                    <ChevronDown className="w-4 h-4 text-primary" />
                                </div>
                            )}

                            <div className="flex-1 p-4 overflow-y-auto relative contents-container" ref={cartContainerRef}>
                                <div className="space-y-3">
                                    {cart.length === 0 ? (
                                        <div className="h-full flex flex-col items-center justify-center text-muted-foreground opacity-50 space-y-2 py-12">
                                            <ShoppingCart className="w-12 h-12" />
                                            <p>Cart is empty</p>
                                        </div>
                                    ) : (
                                        cart.map((item, index) => {
                                            const sourceCurrency = item.effective_currency
                                                ?? findStockProduct(item.product_id, item.storageId)?.currency
                                                ?? 'usd'
                                            const productCurrency = getPosCartItemCurrency(item, sourceCurrency as CurrencyCode)
                                            const effectivePrice = getCartEffectivePrice(item)
                                            const basePrice = getCartBasePrice(item)
                                            const convertedPrice = convertPrice(effectivePrice, productCurrency, settlementCurrency)
                                            const isConverted = productCurrency !== settlementCurrency
                                            const hasNegotiated = item.negotiated_price !== undefined
                                            const hasDiscount = hasAutomaticDiscount(item)
                                            const hasPriceCurrencyOverride = !!item.price_currency_override
                                            const hasModifiedPrice = hasNegotiated || hasDiscount || hasPriceCurrencyOverride
                                            const minimumViolation = getCartMinimumPriceViolation(item)
                                            const itemKey = getCartItemKey(item)

                                            return (
                                                <div
                                                    key={itemKey}
                                                    ref={el => cartItemRefs.current[index] = el}
                                                    className={cn(
                                                        "bg-background border border-border p-3 rounded-lg flex flex-wrap items-center gap-3 group transition-all duration-200 scroll-m-2",
                                                        (isPosKeyboardSelectionEnabled && focusedSection === 'cart' && focusedCartIndex === index) ? "ring-2 ring-primary ring-offset-2 ring-offset-background border-primary/50 shadow-md transform scale-[1.01]" : "",
                                                        minimumViolation && 'border-destructive bg-destructive/5 ring-1 ring-destructive/25'
                                                    )}
                                                >
                                                    {/* Product Image - Responsive Visibility */}
                                                    {cartPanelWidth > CART_IMAGE_VISIBILITY_THRESHOLD && (
                                                        <div className="w-12 h-12 bg-muted/30 rounded-lg overflow-hidden shrink-0 border border-border/50 shadow-sm transition-all animate-in zoom-in-95 duration-300">
                                                            <ProductImage
                                                                url={item.imageUrl}
                                                                name={item.name}
                                                                getDisplayImageUrl={getDisplayImageUrl}
                                                                className="w-full h-full"
                                                                fallbackIcon={<Zap className="w-6 h-6 opacity-10" />}
                                                            />
                                                        </div>
                                                    )}

                                                    <div className="min-w-[8rem] flex-1">
                                                        <div className="min-w-0">
                                                            <div className="font-medium truncate"><bdi>{formatPosServiceName(item.name, item.is_service ? item.service_name_suffix : undefined)}</bdi></div>
                                                            {!item.is_service && <StockReservationInfo workspaceId={user?.workspaceId} productId={item.product_id} storageId={item.storageId} required={reservationGuard.requiredByPosition.get(`${item.product_id}:${item.storageId}`)} sellingUnit={{ unitCode: item.selling_unit_name_snapshot || item.unit, baseUnitCode: item.base_unit_code, factor: item.unit_factor, isDynamic: unitRegistry.isDynamicUnit(item.unit) }} hideWhenUnreserved />}
                                                            {showCartStorageLabels && (
                                                                <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] font-medium text-muted-foreground">
                                                                    <Warehouse className="h-3 w-3 shrink-0" />
                                                                    <span className="truncate">{getCartStorageName(item.storageId || selectedStorageId)}</span>
                                                                </div>
                                                            )}
                                                            {item.stock_source_type && (
                                                                <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] font-semibold text-sky-700 dark:text-sky-300">
                                                                    {item.stock_source_type === 'batch'
                                                                        ? <Boxes className="h-3 w-3 shrink-0" />
                                                                        : <Package className="h-3 w-3 shrink-0" />}
                                                                    <span className="truncate">
                                                                        {item.stock_source_type === 'batch'
                                                                            ? t('pos.stockSource.batch', { batch: item.stock_source_batch_number ?? '' })
                                                                            : t('pos.stockSource.regular')}
                                                                    </span>
                                                                    {item.stock_source_type === 'batch' && item.stock_source_expiry_date && (
                                                                        <span className="shrink-0 text-muted-foreground">
                                                                            {t('pos.stockSource.expiry', { date: item.stock_source_expiry_date })}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            )}
                                                        </div>
                                                        <div className="flex flex-col gap-0.5">
                                                            {/* Show original price (grayed out if discounted or negotiated) */}
                                                            <div className={cn(
                                                                "text-xs",
                                                                hasModifiedPrice ? "text-muted-foreground/50 line-through" : "text-muted-foreground"
                                                            )}>
                                                                <PosCartPriceQuantity
                                                                    quantity={item.quantity}
                                                                    unitLabel={t(`products.units.${item.unit}`, { defaultValue: item.unit ?? '' }).toUpperCase()}
                                                                    priceLabel={formatCurrency(item.price, sourceCurrency, features.iqd_display_preference)}
                                                                />
                                                            </div>
                                                            {hasModifiedPrice && (
                                                                <div className="text-xs text-emerald-600 font-medium flex items-center gap-1">
                                                                    <span>{formatCurrency(effectivePrice, productCurrency, features.iqd_display_preference)} x {item.quantity} {t(`products.units.${item.unit}`, { defaultValue: item.unit ?? '' }).toUpperCase()}</span>
                                                                    {isAdmin && (
                                                                        <button
                                                                            onClick={() => clearNegotiatedPrice(item)}
                                                                            className="text-[10px] text-destructive hover:underline"
                                                                            title={t('pos.clearNegotiatedPrice') || 'Clear'}
                                                                        >
                                                                            ✕
                                                                        </button>
                                                                    )}
                                                                </div>
                                                            )}
                                                            {isConverted && (
                                                                <div className="text-[10px] text-primary/60 font-medium">
                                                                    ≈ {formatCurrency(convertedPrice, settlementCurrency, features.iqd_display_preference)} {t('common.each')}
                                                                </div>
                                                            )}
                                                            {minimumViolation && (
                                                                <p role="alert" className="mt-1 text-[11px] font-semibold text-destructive">
                                                                    {minimumViolation.currencyUnavailable
                                                                        ? t('products.minimumSellingPrice.currencyUnavailable', { productName: minimumViolation.product.name })
                                                                        : t('products.minimumSellingPrice.staffViolation', {
                                                                            productName: minimumViolation.product.name,
                                                                            minimumPrice: formatCurrency(minimumViolation.minimumSellingPrice, minimumViolation.currency, features.iqd_display_preference)
                                                                        })}
                                                                </p>
                                                            )}
                                                        </div>
                                                    </div>
                                                    <div className="flex shrink-0 flex-col items-end gap-1">
                                                        <div className="font-bold flex items-center gap-1">
                                                            <span>{formatCurrency(convertedPrice * item.quantity, settlementCurrency, features.iqd_display_preference)}</span>
                                                            <button
                                                                onClick={() => openPriceEdit(item)}
                                                                className={cn(
                                                                    'transition-opacity p-1 hover:bg-muted rounded bg-muted/30 border',
                                                                    item.note?.trim()
                                                                        ? 'border-primary ring-2 ring-primary/20'
                                                                        : 'border-border/50'
                                                                )}
                                                                title={t('pos.modifyPrice') || 'Modify Price'}
                                                            >
                                                                <Pencil className="w-3.5 h-3.5 text-primary" />
                                                            </button>
                                                            {unitRegistry.isDynamicUnit(item.unit) && (
                                                                <button
                                                                    onClick={() => {
                                                                        if (unitRegistry.isDynamicUnit(item.unit)) {
                                                                            setDynamicUnitModal({ type: item.unit, itemKey })
                                                                        }
                                                                    }}
                                                                    className="transition-opacity p-1 hover:bg-muted rounded bg-muted/30 border border-border/50"
                                                                    title={getDynamicUnitAdjustmentLabel(t, item.unit, unitRegistry.dynamicCodes)}
                                                                >
                                                                    {unitRegistry.getUnitIcon(item.unit, 'w-3.5 h-3.5 text-primary')}
                                                                </button>
                                                            )}
                                                        </div>
                                                        {isConverted && !hasNegotiated && (
                                                            <span className={cn(
                                                                "text-[10px] text-muted-foreground",
                                                                !hasDiscount && "line-through opacity-50"
                                                            )}>
                                                                {formatCurrency(basePrice * item.quantity, productCurrency, features.iqd_display_preference)}
                                                            </span>
                                                        )}
                                                    </div>
                                                    <div className="ms-auto flex shrink-0 items-center gap-1">
                                                        {showOrderFreeBonus && (
                                                            <PosFreeBonusButton
                                                                item={item}
                                                                t={t}
                                                                compact
                                                                onClick={() => openFreeBonusEditor(item)}
                                                            />
                                                        )}
                                        {isService(findStockProduct(item.product_id, item.storageId)) || unitRegistry.isDynamicUnit(item.unit) ? (
                                                            <>
                                                                <div className="flex items-center gap-1 bg-muted/30 rounded-md border border-border/50 px-1.5">
                                                                    <Input
                                                                        type="text"
                                                                        inputMode="decimal"
                                                                        value={dynamicInputBuffer[itemKey] ?? String(item.quantity)}
                                                                        onChange={(e) => {
                                                                            const raw = e.target.value
                                                                            setDynamicInputBuffer((prev) => ({ ...prev, [itemKey]: raw }))
                                                                            const parsed = parseFloat(raw)
                                                                            if (!isNaN(parsed) && parsed > 0) {
                                                                                setExactQuantity(itemKey, parsed)
                                                                            }
                                                                        }}
                                                                        onBlur={() => {
                                                                            const raw = dynamicInputBuffer[itemKey]
                                                                            if (raw !== undefined) {
                                                                            const parsed = parseFloat(raw)
                                                                            if (!isNaN(parsed) && parsed === 0) {
                                                                                setExactQuantity(itemKey, 0)
                                                                                }
                                                                            }
                                                                            setDynamicInputBuffer((prev) => {
                                                                                const { [itemKey]: _, ...rest } = prev
                                                                                return rest
                                                                            })
                                                                        }}
                                                                        className="h-7 w-14 text-xs text-center border-0 bg-transparent p-0 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                                                    />
                                                                    <span className="text-[8px] font-bold opacity-50 uppercase tracking-tighter">{t(`products.units.${item.unit}`, { defaultValue: item.unit ?? '' })}</span>
                                                                </div>
                                                                <Button
                                                                    variant="ghost"
                                                                    size="icon"
                                                                    className="h-7 w-7 rounded-md text-destructive transition-opacity ml-1 bg-destructive/10 border border-destructive/20"
                                                                    onClick={() => removeFromCart(itemKey)}
                                                                >
                                                                    <Trash2 className="w-3.5 h-3.5" />
                                                                </Button>
                                                            </>
                                                        ) : (
                                                            <>
                                                                <Button
                                                                    variant="outline"
                                                                    size="icon"
                                                                    className="h-6 w-6 rounded-md"
                                                                    onClick={(event) => updateQuantity(itemKey, -1, event)}
                                                                >
                                                                    <Minus className="w-3 h-3" />
                                                                </Button>
                                                                <span className="flex flex-col items-center justify-center min-w-[2.5rem] leading-none py-1">
                                                                    <span className="text-sm font-black">{item.quantity}</span>
                                                                    <span className="text-[8px] font-bold opacity-50 uppercase tracking-tighter">{t(`products.units.${item.unit}`, { defaultValue: item.unit ?? '' })}</span>
                                                                </span>
                                                                <Button
                                                                    variant="outline"
                                                                    size="icon"
                                                                    className="h-6 w-6 rounded-md"
                                                                    onClick={(event) => updateQuantity(itemKey, 1, event)}
                                                                    disabled={item.quantity >= item.max_stock}
                                                                >
                                                                    <Plus className="w-3 h-3" />
                                                                </Button>
                                                                <Button
                                                                    variant="ghost"
                                                                    size="icon"
                                                                    className="h-7 w-7 rounded-md text-destructive transition-opacity ml-1 bg-destructive/10 border border-destructive/20"
                                                                    onClick={() => removeFromCart(itemKey)}
                                                                >
                                                                    <Trash2 className="w-3.5 h-3.5" />
                                                                </Button>
                                                            </>
                                                        )}
                                                    </div>
                                                </div>
                                            )
                                        })
                                    )}
                                </div>
                            </div>
                        </div>

                        <div className="p-4 border-t border-border bg-muted/10 space-y-3">
                            {/* Exchange Rate Info */}
                            {/* Exchange Rate Info */}
                            {!isActivitiesStorage && (exchangeData || (features.allowed_currencies.includes('eur') && eurRates.eur_iqd)) && (
                                <div className={cn("flex gap-2 items-center", !showExchangeTicker && "flex-col items-stretch")}>
                                    <div
                                        className={cn(
                                            "bg-primary/5 rounded-lg border border-primary/10 overflow-hidden cursor-pointer transition-all hover:bg-primary/[0.07] active:scale-[0.98]",
                                            showExchangeTicker ? "flex-1" : "w-full"
                                        )}
                                        onClick={() => setShowExchangeTicker(!showExchangeTicker)}
                                    >
                                        {showExchangeTicker ? (
                                            <ExchangeTicker
                                                exchangeData={exchangeData}
                                                eurRates={eurRates}
                                                tryRates={tryRates}
                                                status={status}
                                                currencyStatus={currencyStatus}
                                                features={features}
                                                t={t}
                                            />
                                        ) : (
                                            <div className="p-2.5 space-y-2">
                                            {/* USD Rate */}
                                            {exchangeData && (
                                                <div className="flex justify-between items-center text-[11px]">
                                                    <div className="flex items-center gap-2">
                                                        <span className="font-bold text-primary/80 uppercase">USD/IQD</span>
                                                        <span className="opacity-50 text-[10px] uppercase">{exchangeData.source}</span>
                                                        {currencyStatus.usd === 'loading' && (
                                                            <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" title="Refreshing..." />
                                                        )}
                                                    </div>
                                                    <div className="flex items-center gap-2">
                                                        <span className="opacity-60">100 USD =</span>
                                                        <span className={cn("font-bold", status === 'error' && !exchangeData ? "text-destructive" : "text-primary")}>
                                                            {status === 'error' && !exchangeData ? t('common.offline') || 'Offline' : formatCurrency(exchangeData.rate, 'iqd', features.iqd_display_preference)}
                                                        </span>
                                                    </div>
                                                </div>
                                            )}

                                            {/* EUR Rate (Conditional) */}
                                            {features.allowed_currencies.includes('eur') && eurRates.eur_iqd && (
                                                <div className={cn(
                                                    "flex justify-between items-center text-[11px]",
                                                    exchangeData && "pt-1.5 border-t border-primary/5"
                                                )}>
                                                    <div className="flex items-center gap-2">
                                                        <span className="font-bold text-primary/80 uppercase">EUR/IQD</span>
                                                        <span className="opacity-50 text-[10px] uppercase leading-none">{eurRates.eur_iqd.source}</span>
                                                        {currencyStatus.eur === 'loading' && (
                                                            <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" title="Refreshing..." />
                                                        )}
                                                    </div>
                                                    <div className="flex items-center gap-2">
                                                        <span className="opacity-60">100 EUR =</span>
                                                        <span className={cn("font-bold", status === 'error' && !eurRates.eur_iqd ? "text-destructive" : "text-primary")}>
                                                            {status === 'error' && !eurRates.eur_iqd ? t('common.offline') || 'Offline' : formatCurrency(eurRates.eur_iqd.rate, 'iqd', features.iqd_display_preference)}
                                                        </span>
                                                    </div>
                                                </div>
                                            )}

                                            {/* TRY Rate (Conditional) */}
                                            {features.allowed_currencies.includes('try') && tryRates.try_iqd && (
                                                <div className={cn(
                                                    "flex justify-between items-center text-[11px]",
                                                    (exchangeData || (features.allowed_currencies.includes('eur') && eurRates.eur_iqd)) && "pt-1.5 border-t border-primary/5"
                                                )}>
                                                    <div className="flex items-center gap-2">
                                                        <span className="font-bold text-primary/80 uppercase">TRY/IQD</span>
                                                        <span className="opacity-50 text-[10px] uppercase leading-none">{tryRates.try_iqd.source}</span>
                                                        {currencyStatus.try === 'loading' && (
                                                            <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" title="Refreshing..." />
                                                        )}
                                                    </div>
                                                    <div className="flex items-center gap-2">
                                                        <span className="opacity-60">1000 TRY =</span>
                                                        <span className={cn("font-bold", status === 'error' && !tryRates.try_iqd ? "text-destructive" : "text-primary")}>
                                                            {status === 'error' && !tryRates.try_iqd ? t('common.offline') || 'Offline' : formatCurrency(tryRates.try_iqd.rate, 'iqd', features.iqd_display_preference)}
                                                        </span>
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    )}
                                    </div>
                                    {showExchangeTicker && (
                                        <PosDiscountButton
                                            discountValue={discountValue}
                                            setDiscountValue={handleTotalDiscountInputChange}
                                            formatValue={formatNumberWithCommas}
                                            discountType={discountType}
                                            setDiscountType={setDiscountType}
                                        />
                                    )}
                                </div>
                            )}

                            <div className="space-y-2">
                                <div className="flex items-center justify-between">
                                    <span className="text-muted-foreground text-sm">{t('pos.subtotal')}</span>
                                    <span className="font-semibold">
                                        {formatCurrency(totalAmount, settlementCurrency, features.iqd_display_preference)}
                                    </span>
                                </div>
                                <div className="flex items-center justify-between text-xl font-bold text-primary pt-1 border-t border-border/50">
                                    <span>{t('pos.total')}</span>
                                    <div className="flex flex-col items-end leading-tight">
                                        <div className="flex items-center gap-2">
                                            {originalSubtotal > totalAmount && (
                                                <span className="text-sm font-normal text-muted-foreground line-through opacity-50">
                                                    {formatCurrency(originalSubtotal, settlementCurrency, features.iqd_display_preference)}
                                                </span>
                                            )}
                                            <span>{formatCurrency(totalAmount, settlementCurrency, features.iqd_display_preference)}</span>
                                        </div>
                                        <span className="text-[10px] uppercase opacity-50 tracking-tighter">{settlementCurrency}</span>
                                    </div>
                                </div>
                            </div>

                            {/* Payment Method Toggle */}
                            <div className="space-y-2">
                                <div className="flex items-center justify-between">
                                    <span className="text-xs text-muted-foreground font-medium">{t('pos.paymentMethod') || 'Payment Method'}</span>
                                    <div className="flex bg-muted rounded-lg p-0.5 gap-0.5">
                                        <button
                                            onClick={() => {
                                                setPaymentType('cash')
                                                setPaymentAccount((current) => current?.accountType === 'cash_drawer' ? current : null)
                                            }}
                                            disabled={hasFreeOrderBonus}
                                            title={hasFreeOrderBonus ? t('pos.freeBonusOrderOnly') : undefined}
                                            className={cn(
                                                "px-3 py-1.5 rounded-md text-xs font-medium transition-colors flex items-center gap-1.5 border transition-all",
                                                hasFreeOrderBonus && "cursor-not-allowed opacity-45",
                                                paymentType === 'cash'
                                                    ? "bg-emerald-100 text-emerald-900 shadow-sm border-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-800"
                                                    : "bg-emerald-50/30 text-emerald-700 border-emerald-100/30 hover:bg-emerald-100/50 dark:bg-emerald-500/5 dark:text-emerald-400 dark:border-emerald-500/10 dark:hover:bg-emerald-500/10"
                                            )}
                                        >
                                            <Banknote className={cn("w-3 h-3 transition-colors", paymentType === 'cash' ? "text-emerald-600 dark:text-emerald-400" : "text-emerald-600/80")} />
                                            {t('pos.cash') || 'Cash'}
                                        </button>
                                        {quickOrderEnabled && !isActivitiesCheckout ? <button
                                            onClick={() => setPaymentType('order')}
                                            className={cn(
                                                "px-3 py-1.5 rounded-md text-xs font-medium transition-colors flex items-center gap-1.5 border transition-all",
                                                paymentType === 'order'
                                                    ? "bg-violet-100 text-violet-900 shadow-sm border-violet-200 dark:bg-violet-900/40 dark:text-violet-300 dark:border-violet-800"
                                                    : "bg-violet-50/30 text-violet-700 border-violet-100/30 hover:bg-violet-100/50 dark:bg-violet-500/5 dark:text-violet-400 dark:border-violet-500/10 dark:hover:bg-violet-500/10"
                                            )}
                                        >
                                            <ClipboardCheck className={cn("w-3 h-3 transition-colors", paymentType === 'order' ? "text-violet-600 dark:text-violet-400" : "text-violet-600/80")} />
                                            {t('orders.actions.order', { defaultValue: 'Order' })}
                                        </button> : null}
                                        <button
                                            onClick={() => {
                                                setPaymentType('digital')
                                                selectDigitalProvider(digitalProvider)
                                            }}
                                            disabled={hasFreeOrderBonus}
                                            title={hasFreeOrderBonus ? t('pos.freeBonusOrderOnly') : undefined}
                                            className={cn(
                                                "px-3 py-1.5 rounded-md text-xs font-medium transition-colors flex items-center gap-1.5 border transition-all",
                                                hasFreeOrderBonus && "cursor-not-allowed opacity-45",
                                                paymentType === 'digital'
                                                    ? "bg-blue-100 text-blue-900 shadow-sm border-blue-200 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-800"
                                                    : "bg-blue-50/30 text-blue-700 border-blue-100/30 hover:bg-blue-100/50 dark:bg-blue-500/5 dark:text-blue-400 dark:border-blue-500/10 dark:hover:bg-blue-500/10"
                                            )}
                                        >
                                            <Zap className={cn("w-3 h-3 transition-colors", paymentType === 'digital' ? "text-blue-600 dark:text-blue-400" : "text-blue-600/80")} />
                                            {t('pos.digital') || 'Digital'}
                                        </button>
                                        {shouldShowPosLoanPaymentOption(paymentType, isActivitiesCheckout) && <button
                                            onClick={() => {
                                                if (!hasFreeOrderBonus) setPaymentType('loan')
                                            }}
                                            disabled={hasFreeOrderBonus}
                                            title={hasFreeOrderBonus ? t('pos.freeBonusOrderOnly') : undefined}
                                            className={cn(
                                                "px-3 py-1.5 rounded-md text-xs font-medium transition-colors flex items-center gap-1.5 border transition-all",
                                                hasFreeOrderBonus
                                                    ? "cursor-not-allowed border-border bg-muted text-muted-foreground opacity-80"
                                                    : paymentType === 'loan'
                                                    ? "bg-rose-100 text-rose-900 shadow-sm border-rose-200 dark:bg-rose-900/40 dark:text-rose-300 dark:border-rose-800"
                                                    : "bg-rose-50/30 text-rose-700 border-rose-100/30 hover:bg-rose-100/50 dark:bg-rose-500/5 dark:text-rose-400 dark:border-rose-500/10 dark:hover:bg-rose-500/10"
                                            )}
                                        >
                                            <Coins className={cn("w-3 h-3 transition-colors", paymentType === 'loan' ? "text-rose-600 dark:text-rose-400" : "text-rose-600/80")} />
                                            {t('pos.loan') || 'Loan'}
                                        </button>}
                                    </div>
                                </div>

                                {/* Digital Provider Sub-toggle */}
                                {paymentType === 'digital' && (
                                    <div className="flex justify-end">
                                        <div className="flex bg-muted/50 rounded-lg p-0.5 gap-1">
                                            <button
                                                onClick={() => selectDigitalProvider('fib')}
                                                className={cn(
                                                    "p-1.5 rounded-md transition-colors flex items-center gap-1",
                                                    digitalProvider === 'fib'
                                                        ? "bg-background shadow-sm ring-1 ring-primary/30"
                                                        : "hover:bg-background/50 opacity-60"
                                                )}
                                                title="FIB"
                                            >
                                                <img
                                                    src="./icons/fib.svg"
                                                    alt="FIB"
                                                    className="w-6 h-6 rounded"
                                                />
                                            </button>
                                            <button
                                                onClick={() => selectDigitalProvider('qicard')}
                                                className={cn(
                                                    "p-1.5 rounded-md transition-colors flex items-center gap-1",
                                                    digitalProvider === 'qicard'
                                                        ? "bg-background shadow-sm ring-1 ring-primary/30"
                                                        : "hover:bg-background/50 opacity-60"
                                                )}
                                                title="QiCard"
                                            >
                                                <img
                                                    src="./icons/qi.svg"
                                                    alt="QiCard"
                                                    className="w-6 h-6 rounded"
                                                />
                                            </button>

                                            <button
                                                onClick={() => selectDigitalProvider('zaincash')}
                                                className={cn(
                                                    "p-1.5 rounded-md transition-colors flex items-center gap-1",
                                                    digitalProvider === 'zaincash'
                                                        ? "bg-background shadow-sm ring-1 ring-primary/30"
                                                        : "hover:bg-background/50 opacity-60"
                                                )}
                                                title="ZainCash"
                                            >
                                                <img
                                                    src="./icons/zain.svg"
                                                    alt="ZainCash"
                                                    className="w-6 h-6 rounded"
                                                />
                                            </button>

                                            <button
                                                onClick={() => selectDigitalProvider('fastpay')}
                                                className={cn(
                                                    "p-1.5 rounded-md transition-colors flex items-center gap-1",
                                                    digitalProvider === 'fastpay'
                                                        ? "bg-background shadow-sm ring-1 ring-primary/30"
                                                        : "hover:bg-background/50 opacity-60"
                                                )}
                                                title="FastPay"
                                            >
                                                <img
                                                    src="./icons/fastpay.svg"
                                                    alt="FastPay"
                                                    className="w-6 h-6 rounded"
                                                />
                                            </button>
                                        </div>
                                    </div>
                                )}
                                {paymentType !== 'loan' && paymentType !== 'order' ? (
                                    <PaymentAccountSelector
                                        workspaceId={user?.workspaceId}
                                        value={paymentAccount?.id ?? null}
                                        onValueChange={setPaymentAccount}
                                        disabled={isLoading}
                                        cashDrawerOnly={paymentType === 'cash'}
                                    />
                                ) : null}
                            </div>

                            {hasTrulyMissingRates ? (
                                <div className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-xl px-3 py-2 flex items-center gap-2 animate-in fade-in duration-300">
                                    <RefreshCw className="w-3.5 h-3.5 flex-shrink-0" />
                                    <span>Exchange rate unavailable for some currencies in cart. Set a manual rate or wait for live rates.</span>
                                </div>
                            ) : hasLoadingRates && (
                                <div className="text-xs text-amber-500 bg-amber-500/10 border border-amber-500/20 rounded-xl px-3 py-2 flex items-center gap-2 animate-in fade-in duration-300">
                                    <RefreshCw className="w-3.5 h-3.5 flex-shrink-0 animate-spin" />
                                    <span>Refreshing exchange rates... You can still checkout.</span>
                                </div>
                            )}

                            <div className="space-y-2">
                                <StockDemandNotice workspaceId={user?.workspaceId} guard={reservationGuard} />
                                <div className="flex min-w-0 items-center gap-2">
                                    <Button
                                        size="lg"
                                        className="flex-[3] h-14 text-xl shadow-lg shadow-primary/20 rounded-2xl"
                                        onClick={() => handleCheckout()}
                                        disabled={cart.length === 0 || cart.some(shouldRemovePosCartItem) || isLoading || hasTrulyMissingRates || hasMinimumSellingPriceViolation || (paymentType !== 'order' && reservationGuard.blocked)}
                                    >
                                        {isLoading ? (
                                            <Loader2 className="w-6 h-6 animate-spin mr-2" />
                                        ) : (
                                            paymentType === 'order' ? (
                                                <ClipboardCheck className="w-6 h-6 mr-2" />
                                            ) : paymentType === 'digital' ? (
                                                <Zap className="w-6 h-6 mr-2" />
                                            ) : paymentType === 'loan' ? (
                                                <Coins className="w-6 h-6 mr-2" />
                                            ) : (
                                                <Banknote className="w-6 h-6 mr-2" />
                                            )
                                        )}
                                        {paymentType === 'order'
                                            ? t('orders.actions.order', { defaultValue: 'Order' })
                                            : paymentType === 'digital'
                                            ? t('pos.digitalCheckout') || 'Digital Checkout'
                                            : paymentType === 'loan'
                                                ? t('pos.processLoan') || 'Process Loan'
                                                : t('pos.checkout') || 'Checkout'}
                                    </Button>
                                    {canPreprintReceipt && (
                                        <Button
                                            variant="outline"
                                            size="lg"
                                            className="w-14 h-14 rounded-2xl border-2 hover:bg-primary/5 hover:text-primary transition-all group flex-none px-0"
                                            onClick={handlePreprintReceipt}
                                            disabled={cart.length === 0 || isLoading || isPreprinting || isLoadingPreprintTemplate}
                                            title={t('pos.preprintReceipt', { defaultValue: 'Pre-print receipt' })}
                                            aria-label={t('pos.preprintReceipt', { defaultValue: 'Pre-print receipt' })}
                                        >
                                            {isPreprinting || isLoadingPreprintTemplate
                                                ? <Loader2 className="w-5 h-5 animate-spin" />
                                                : <Receipt className="w-5 h-5 group-hover:scale-110 transition-transform" />}
                                        </Button>
                                    )}
                                    {!showExchangeTicker && (
                                        <PosDiscountButton
                                            discountValue={discountValue}
                                            setDiscountValue={handleTotalDiscountInputChange}
                                            formatValue={formatNumberWithCommas}
                                            discountType={discountType}
                                            setDiscountType={setDiscountType}
                                        />
                                    )}
                                    <Button
                                        variant="outline"
                                        size="lg"
                                        className="w-14 h-14 rounded-2xl border-2 hover:bg-primary/5 hover:text-primary transition-all group flex-none px-0"
                                        onClick={handleHoldSale}
                                        disabled={cart.length === 0 || isLoading}
                                        title={t('pos.holdDescription', 'Put current sale on hold')}
                                    >
                                        <Archive className="w-6 h-6 group-hover:scale-110 transition-transform" />
                                    </Button>
                                </div>
                            </div>
                        </div>
                    </div>
                </>
            )
            }

            {/* --- Shared Modals (Available in both Mobile & Desktop) --- */}
            {isCameraScannerAutoEnabled && !isBarcodeModalOpen && !isCameraProductScannerOpen && (
                <div className="fixed left-2 top-2 h-2 w-2 opacity-0 pointer-events-none">
                    <CameraBarcodeScanner
                        selectedCameraId={selectedCameraId}
                        onCapture={(barcodes) => handleBarcodeDetected(barcodes, 'camera')}
                    />
                </div>
            )}
            {/* Barcode Scanner Modal */}
            <BarcodeScannerModal
                open={isBarcodeModalOpen}
                onOpenChange={setIsBarcodeModalOpen}
                isCameraScannerAutoEnabled={isCameraScannerAutoEnabled}
                setIsCameraScannerAutoEnabled={updateCameraScannerAutoEnabled}
                isDeviceScannerAutoEnabled={isDeviceScannerAutoEnabled}
                setIsDeviceScannerAutoEnabled={updateDeviceScannerAutoEnabled}
                isBluetoothScannerModeEnabled={isBluetoothScannerModeEnabled}
                setIsBluetoothScannerModeEnabled={updateBluetoothScannerModeEnabled}
                isDeviceScannerImmediateSubmitEnabled={isDeviceScannerImmediateSubmitEnabled}
                setIsDeviceScannerImmediateSubmitEnabled={updateDeviceScannerImmediateSubmitEnabled}
                canImmediatelySubmitDeviceScan={canImmediatelySubmitDeviceScan}
                handleBarcodeDetected={handleBarcodeDetected}
                selectedCameraId={selectedCameraId}
                setSelectedCameraId={setSelectedCameraId}
                scanDelay={scanDelay}
                setScanDelay={setScanDelay}
                cameras={cameras}
            />

            <CameraBarcodeScannerModal
                open={isCameraProductScannerOpen}
                onOpenChange={setIsCameraProductScannerOpen}
                modes={['single', 'multiple']}
                defaultMode="single"
                onScan={handleCameraScannerProductScan}
                selectedCameraId={selectedCameraId}
                cameras={cameras}
                onCameraChange={(cameraId) => {
                    setSelectedCameraId(cameraId)
                    localStorage.setItem('scanner_camera_id', cameraId)
                }}
            />

            <PosAdjust
                open={isPosAdjustOpen}
                onOpenChange={setIsPosAdjustOpen}
                productsPerRow={productsPerRow}
                onProductsPerRowChange={setProductsPerRow}
                showQuantityIndicator={showQuantityIndicator}
                onShowQuantityIndicatorChange={setShowQuantityIndicator}
                showCategories={showCategories}
                onShowCategoriesChange={setShowCategories}
                showPreprintReceipt={showPreprintReceipt}
                onShowPreprintReceiptChange={setShowPreprintReceipt}
            />

            <Dialog
                open={isCurrencyConversionDialogOpen}
                onOpenChange={(open) => {
                    if (!isSavingCurrencyConversion) setIsCurrencyConversionDialogOpen(open)
                }}
            >
                <DialogContent className="max-w-md">
                    <DialogHeader>
                        <DialogTitle>{t('pos.currencyConversionSettings', 'POS currency conversion')}</DialogTitle>
                        <DialogDescription>
                            {t('pos.currencyConversionSettingsDescription', 'This workspace-wide setting applies to every POS terminal. Only workspace admins can change it.')}
                        </DialogDescription>
                    </DialogHeader>
                    <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-muted/30 p-4">
                        <div className="space-y-1">
                            <Label htmlFor="pos-convert-to-workspace-currency" className="font-semibold">
                                {t('pos.convertToWorkspaceCurrency', 'Convert to workspace currency')}
                            </Label>
                            <p className="text-xs text-muted-foreground">
                                {currencyConversionDraft
                                    ? t('pos.convertToWorkspaceCurrencyEnabledDescription', 'Apply exchange rates and record a rate snapshot for different-currency products.')
                                    : t('pos.convertToWorkspaceCurrencyDisabledDescription', 'Record POS sales in the product currency. Each sale can contain products in only one currency.')}
                            </p>
                        </div>
                        <Switch
                            id="pos-convert-to-workspace-currency"
                            checked={currencyConversionDraft}
                            disabled={isSavingCurrencyConversion}
                            onCheckedChange={setCurrencyConversionDraft}
                        />
                    </div>
                    <DialogFooter>
                        <Button
                            type="button"
                            variant="outline"
                            disabled={isSavingCurrencyConversion}
                            onClick={() => setIsCurrencyConversionDialogOpen(false)}
                        >
                            {t('common.cancel')}
                        </Button>
                        <Button
                            type="button"
                            disabled={isSavingCurrencyConversion}
                            onClick={() => void saveCurrencyConversionSettings()}
                        >
                            {isSavingCurrencyConversion ? t('common.saving', 'Saving…') : t('common.save')}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog
                open={freeBonusEditorItemKey !== null}
                onOpenChange={(open) => {
                    if (!open) setFreeBonusEditorItemKey(null)
                }}
            >
                <DialogContent className="max-w-md rounded-2xl">
                    {(() => {
                        const item = cart.find((entry) => getCartItemKey(entry) === freeBonusEditorItemKey)
                        if (!item) return null

                        const productUnit = item.unit || findStockProduct(item.product_id, item.storageId)?.unit || ''
                        const displayUnit = freeBonusUnitInput || productUnit
                        const isDynamicUnit = unitRegistry.isDynamicUnit(productUnit)

                        return (
                            <form
                                className="space-y-5"
                                onSubmit={(event) => {
                                    event.preventDefault()
                                    saveFreeBonus()
                                }}
                            >
                                <DialogHeader>
                                    <DialogTitle className="flex items-center gap-2">
                                        <span className="rounded-xl bg-emerald-500/10 p-2 text-emerald-600 dark:text-emerald-400">
                                            <Gift className="h-5 w-5" />
                                        </span>
                                        {t('orders.form.freeBonus', { defaultValue: 'Free Bonus' })}
                                    </DialogTitle>
                                    <DialogDescription>
                                        {item.name}
                                    </DialogDescription>
                                </DialogHeader>

                                <div className="space-y-2">
                                    <Label htmlFor="pos-free-bonus-quantity">
                                        {t('orders.form.freeBonus', { defaultValue: 'Free Bonus' })}
                                    </Label>
                                    <div className="flex items-center gap-2">
                                        <Input
                                            id="pos-free-bonus-quantity"
                                            type="number"
                                            min="0"
                                            step={isDynamicUnit ? '0.01' : '1'}
                                            inputMode="decimal"
                                            value={freeBonusQuantityInput}
                                            onChange={(event) => setFreeBonusQuantityInput(event.target.value)}
                                            className="h-11 text-base font-semibold"
                                            autoFocus
                                        />
                                        {displayUnit ? (
                                            <span className="shrink-0 text-sm font-bold text-muted-foreground">
                                                {t(`products.units.${displayUnit}`, { defaultValue: displayUnit })}
                                            </span>
                                        ) : null}
                                    </div>
                                </div>

                                <FreeBonusUnitSelect
                                    value={freeBonusUnitInput}
                                    productUnit={productUnit}
                                    units={unitRegistry.options}
                                    onValueChange={setFreeBonusUnitInput}
                                />

                                <DialogFooter>
                                    <Button type="button" variant="outline" onClick={() => setFreeBonusEditorItemKey(null)}>
                                        {t('common.cancel', { defaultValue: 'Cancel' })}
                                    </Button>
                                    <Button type="submit">
                                        {t('common.save', { defaultValue: 'Save' })}
                                    </Button>
                                </DialogFooter>
                            </form>
                        )
                    })()}
                </DialogContent>
            </Dialog>

            <SmallDialog open={unitSelectionProduct !== null} onOpenChange={(open) => {
                if (!open) {
                    const pending = pendingCameraScannerAdd.current
                    if (pending && pending.productId === unitSelectionProduct?.id) {
                        pendingCameraScannerAdd.current = null
                        pending.resolve(false)
                    }
                    setUnitSelectionStockSource(null)
                    setUnitSelectionProduct(null)
                }
            }}>
                <SmallDialogContent>
                    <SmallDialogHeader>
                        <SmallDialogTitle className="flex items-center gap-2">
                            <Package className="h-5 w-5 text-primary" />
                            {t('pos.unitSelection.title')}
                        </SmallDialogTitle>
                        <SmallDialogDescription>
                            {t('pos.unitSelection.description', { product: unitSelectionProduct?.name ?? '' })}
                            {unitSelectionStockSource && (
                                <span className="mt-1 block font-semibold text-primary">
                                    {unitSelectionStockSource.type === 'batch'
                                        ? t('pos.stockSource.batch', { batch: unitSelectionStockSource.batch.batchNumber })
                                        : t('pos.stockSource.regular')}
                                </span>
                            )}
                        </SmallDialogDescription>
                    </SmallDialogHeader>
                    <SmallDialogBody>
                        <div onKeyDownCapture={(event) => {
                            if (event.key === 'Enter') {
                                event.preventDefault()
                                event.stopPropagation()
                            }
                        }}>
                            {(() => {
                                if (!unitSelectionProduct) return null
                                const options = getProductUomOptions(unitSelectionProduct)
                                const requiresSourceAvailability = Boolean(unitSelectionStockSource && unitSelectionProduct.hasBatches)
                                const sourceAvailability = getStockSourceAvailability(
                                    unitSelectionProduct,
                                    cart,
                                    sourceAvailabilityForSelection
                                )
                                const sourceRemainingQuantity = unitSelectionStockSource?.type === 'batch'
                                    ? sourceAvailability.batches.find((batch) => batch.id === unitSelectionStockSource.batch.id)?.availableQuantity ?? 0
                                    : unitSelectionStockSource?.type === 'regular'
                                        ? sourceAvailability.regularQuantity
                                        : sourceAvailability.inventoryQuantity
                                const stock = unitSelectionStock.data?.find(row => row.productId === unitSelectionProduct.id && row.storageId === unitSelectionProduct.storageId)
                                const inCart = cart.filter(item => item.product_id === unitSelectionProduct.id && item.storageId === unitSelectionProduct.storageId)
                                    .reduce((sum, item) => sum + getCartInventoryQuantity(item), 0)
                                const remainingInventoryQuantity = stock && !unitSelectionStock.error
                                    && (!requiresSourceAvailability || (sourceAvailabilityForSelection && !sourceAvailabilityQuery.error))
                                    ? Math.min(sourceRemainingQuantity, Math.max(0, stock.available - inCart))
                                    : 0
                                return (
                                    <div className="space-y-3">
                                      <StockReservationInfo workspaceId={user?.workspaceId} productId={unitSelectionProduct.id} storageId={unitSelectionProduct.storageId} />
                                      {requiresSourceAvailability && sourceAvailabilityQuery.error && (
                                          <p className="text-sm text-destructive" role="status">{t('stockReservations.loadFailed')}</p>
                                      )}
                                      <div className="grid gap-3 sm:grid-cols-2">
                                        {options.map((uom) => {
                                            const selection = buildPosUnitSelection(unitSelectionProduct, uom, unitSelectionStockSource)
                                            const canSell = remainingInventoryQuantity + 0.000001 >= uom.coefficient
                                            return (
                                                <button
                                                    key={uom.id}
                                                    type="button"
                                                    disabled={!canSell}
                                                    onClick={() => chooseProductSellingUnit(uom.id)}
                                                    className="rounded-2xl border bg-background p-5 text-start transition hover:border-primary hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-45"
                                                >
                                                    {uom.isBase ? <Package className="mb-3 h-7 w-7 text-primary" /> : <Boxes className="mb-3 h-7 w-7 text-primary" />}
                                                    <div className="font-black">{t(`products.units.${uom.unitCode}`, { defaultValue: uom.unitCode })}</div>
                                                    <div className="mt-1 text-sm font-bold text-primary">{formatCurrency(selection.price, selection.currency, features.iqd_display_preference)}</div>
                                                    <div className="mt-2 text-xs text-muted-foreground">{t('pos.unitSelection.stockEffect', { count: uom.coefficient, unit: t(`products.units.${options.find((row) => row.isBase)?.unitCode ?? unitSelectionProduct.unit}`, { defaultValue: options.find((row) => row.isBase)?.unitCode ?? unitSelectionProduct.unit }) })}</div>
                                                    {uom.isDefaultSelling && <div className="mt-2 text-xs font-semibold text-primary">{t('products.uom.defaultSelling')}</div>}
                                                </button>
                                            )
                                        })}
                                      </div>
                                    </div>
                                )
                            })()}
                        </div>
                    </SmallDialogBody>
                </SmallDialogContent>
            </SmallDialog>

            <SmallDialog open={stockSourceSelectionProduct !== null} onOpenChange={(open) => {
                if (!open) setStockSourceSelectionProduct(null)
            }}>
                <SmallDialogContent>
                    <SmallDialogHeader>
                        <SmallDialogTitle className="flex items-center gap-2">
                            <Boxes className="h-5 w-5 text-primary" />
                            {t('pos.stockSource.title')}
                        </SmallDialogTitle>
                        <SmallDialogDescription>
                            {t('pos.stockSource.description', { product: stockSourceSelectionProduct?.name ?? '' })}
                        </SmallDialogDescription>
                    </SmallDialogHeader>
                    <SmallDialogBody>
                        {stockSourceSelectionProduct && (() => {
                            const product = stockSourceSelectionProduct
                            const sourcePosition = sourceAvailabilityForSelection
                            const availability = getStockSourceAvailability(product, cart, sourcePosition)
                            const sourceAvailabilityReady = Boolean(sourcePosition) && !sourceAvailabilityQuery.error
                            const regularReservedQuantity = sourcePosition?.regularReservedQuantity ?? 0
                            const regularSource: PosStockSourceSelection = { type: 'regular' }
                            const sources: Array<{
                                key: string
                                selection: PosStockSourceSelection
                                quantity: number
                                reservedQuantity: number
                                label: string
                            }> = [
                                {
                                    key: 'regular',
                                    selection: regularSource,
                                    quantity: availability.regularQuantity,
                                    reservedQuantity: regularReservedQuantity,
                                    label: t('pos.stockSource.regular')
                                },
                                ...availability.batches.map((batch) => ({
                                    key: batch.id,
                                    selection: { type: 'batch' as const, batch },
                                    quantity: batch.availableQuantity,
                                    reservedQuantity: sourcePosition?.batches.find((source) => source.id === batch.id)?.reservedQuantity ?? 0,
                                    label: t('pos.stockSource.batch', { batch: batch.batchNumber })
                                }))
                            ]

                            return (
                                <div className="space-y-3">
                                    {!sourceAvailabilityReady && (
                                        <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 p-3 text-sm text-muted-foreground" role="status">
                                            {sourceAvailabilityQuery.error
                                                ? <span className="flex-1">{t('stockReservations.loadFailed')}</span>
                                                : <span className="flex-1">{t('stockReservations.checking')}</span>}
                                            {sourceAvailabilityQuery.error && (
                                                <Button type="button" variant="outline" size="sm" onClick={() => void sourceAvailabilityQuery.refetch()}>
                                                    {t('stockReservations.retry')}
                                                </Button>
                                            )}
                                        </div>
                                    )}
                                    <div className="grid gap-3 sm:grid-cols-2">
                                    {sources.map(({ key, selection, quantity, reservedQuantity, label }) => {
                                        const unitSelection = getDefaultPosUnitSelection(product, selection)
                                        const pricingProduct = getProductForStockSource(product, selection)
                                        const priceBookPricing = getPriceBookPricing(product)
                                        const unitCode = unitSelection?.sellingUnitCode ?? product.unit
                                        const unitFactor = unitSelection?.factor ?? 1
                                        const price = unitSelection?.price ?? priceBookPricing?.price ?? pricingProduct.price
                                        const currency = unitSelection?.currency ?? priceBookPricing?.currency ?? pricingProduct.currency
                                        const displayQuantity = inventoryQuantityToSellingAvailability(quantity, unitFactor)
                                        const displayReservedQuantity = inventoryQuantityToSellingAvailability(reservedQuantity, unitFactor)
                                        const canSelect = sourceAvailabilityReady && quantity > 0.000001
                                        const batch = selection.type === 'batch' ? selection.batch : null

                                        return (
                                            <button
                                                key={key}
                                                type="button"
                                                disabled={!canSelect}
                                                onClick={() => chooseStockSource(selection)}
                                                className="rounded-2xl border bg-background p-4 text-start transition hover:border-primary hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-45"
                                            >
                                                {batch ? <Boxes className="mb-3 h-6 w-6 text-primary" /> : <Package className="mb-3 h-6 w-6 text-primary" />}
                                                <div className="font-black">{label}</div>
                                                <div className="mt-1 text-sm font-bold text-primary">
                                                    {formatCurrency(price, currency, features.iqd_display_preference)}
                                                </div>
                                                <div className="mt-2 text-xs text-muted-foreground">
                                                    {sourceAvailabilityReady
                                                        ? t('pos.stockSource.availableQuantity', {
                                                            quantity: new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 6 }).format(displayQuantity),
                                                            unit: t(`products.units.${unitCode}`, { defaultValue: unitCode })
                                                        })
                                                        : sourceAvailabilityQuery.error
                                                            ? t('stockReservations.loadFailed')
                                                            : t('stockReservations.checking')}
                                                </div>
                                                {sourceAvailabilityReady && reservedQuantity > 0.000001 && (
                                                    <div className="mt-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                                                        {t('stockReservations.reservedQuantity', {
                                                            quantity: `${new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 6 }).format(displayReservedQuantity)} ${t(`products.units.${unitCode}`, { defaultValue: unitCode })}`
                                                        })}
                                                    </div>
                                                )}
                                                {batch?.expiryDate && (
                                                    <div className="mt-1 text-xs text-muted-foreground">
                                                        {t('pos.stockSource.expiry', {
                                                            date: new Intl.DateTimeFormat(i18n.language).format(new Date(`${batch.expiryDate}T00:00:00`))
                                                        })}
                                                    </div>
                                                )}
                                            </button>
                                        )
                                    })}
                                    </div>
                                </div>
                            )
                        })()}
                    </SmallDialogBody>
                </SmallDialogContent>
            </SmallDialog>

            {/* SKU Modal */}
            <Dialog open={isSkuModalOpen} onOpenChange={setIsSkuModalOpen}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>{t('pos.enterSku') || 'Enter SKU'}</DialogTitle>
                    </DialogHeader>
                    <form onSubmit={handleSkuSubmit} className="space-y-4">
                        <Input
                            ref={skuInputRef}
                            placeholder="Scan or type SKU..."
                            value={skuInput}
                            onChange={(e) => setSkuInput(e.target.value)}
                            className="text-lg py-6 font-mono"
                        />
                        <DialogFooter>
                            <Button type="button" variant="outline" onClick={() => setIsSkuModalOpen(false)}>
                                {t('common.cancel')}
                            </Button>
                            <Button type="submit">
                                {t('common.add')}
                            </Button>
                        </DialogFooter>
                    </form>
                </DialogContent>
            </Dialog>

            {/* Negotiated Price Edit Dialog */}
            <AppDialog open={editingPriceItemKey !== null} onOpenChange={(open) => { if (!open) cancelPriceEdit() }}>
                <AppDialogContent className="max-w-md">
                    {(() => {
                        const editingItem = cart.find((item) => getCartItemKey(item) === editingPriceItemKey)
                        const editingProduct = editingItem ? findStockProduct(editingItem.product_id, editingItem.storageId) : undefined
                        if (!editingItem) return null
                        const editedPrice = parseFormattedNumber(negotiatedPriceInput)
                        const sourceCurrency = (editingItem.effective_currency
                            ?? (editingProduct ? getEffectiveProductCurrency(editingProduct) : 'usd')) as CurrencyCode
                        const effectiveCurrency = priceEditCurrency ?? getPosCartItemCurrency(editingItem, sourceCurrency)
                        const allowedPriceCurrencies = Array.from(new Set<CurrencyCode>([
                            ...features.allowed_currencies,
                            sourceCurrency,
                            effectiveCurrency,
                        ]))
                        const minimumPriceForLine = editingItem.minimum_selling_price_snapshot
                            ?? (editingProduct?.minimumSellingPrice == null
                                ? null
                                : editingProduct.minimumSellingPrice * (editingItem.unit_factor ?? 1))
                        const minimumPriceCurrency = editingItem.minimum_selling_price_currency_snapshot
                            ?? editingProduct?.currency
                        const editingPriceRates = priceEditSessionRef.current?.rates ?? posExchangeRates
                        const convertEditingPrice = (amount: number, from: CurrencyCode, to: CurrencyCode) =>
                            convertPosPrice(amount, from, to, editingPriceRates)
                        const selectedCurrencyAllowed = features.allowed_currencies.includes(effectiveCurrency)
                            || effectiveCurrency === sourceCurrency
                        const priceCurrencyRateUnavailable = !hasPosConversionRate(
                            getPosCartItemCurrency(editingItem, sourceCurrency),
                            effectiveCurrency,
                            editingPriceRates
                        )
                        const minimumPriceCurrencyUnavailable = minimumPriceForLine != null
                            && !!editingProduct
                            && (!hasPosConversionRate(effectiveCurrency, editingProduct.currency, editingPriceRates)
                                || !hasPosConversionRate(minimumPriceCurrency ?? editingProduct.currency, editingProduct.currency, editingPriceRates))
                        const hasMinimumPriceError = user?.role === 'staff'
                            && minimumPriceForLine != null
                            && isBelowMinimumSellingPrice(
                                user?.role,
                                convertEditingPrice(editedPrice, effectiveCurrency, editingProduct?.currency || effectiveCurrency),
                                minimumPriceCurrency && editingProduct
                                    ? convertEditingPrice(minimumPriceForLine, minimumPriceCurrency, editingProduct.currency)
                                    : minimumPriceForLine
                            )
                        const shouldShowMinimumPriceError = user?.role === 'staff'
                            && minimumPriceForLine != null
                            && (minimumPriceCurrencyUnavailable || hasMinimumPriceError)

                        const canSavePrice = arePriceEditFieldsHidden || (selectedCurrencyAllowed
                            && !priceCurrencyRateUnavailable
                            && Number.isFinite(editedPrice)
                            && editedPrice >= 0
                            && !shouldShowMinimumPriceError)

                        return (
                            <>
                                <AppDialogHeader>
                                    <div className="flex items-center justify-center gap-2">
                                        <AppDialogTitle className="flex min-w-0 items-center gap-2 text-center">
                                            <Pencil className="h-4 w-4 shrink-0 text-primary" />
                                            {editingItem.is_service
                                                ? t('pos.modifyPriceAndServiceName')
                                                : t('pos.modifyPrice') || 'Modify Price'}
                                        </AppDialogTitle>
                                        {paymentType === 'order' ? (
                                            <Button
                                                type="button"
                                                variant={isPriceEditNoteVisible || Boolean(priceEditNoteInput.trim()) ? 'secondary' : 'ghost'}
                                                size="icon"
                                                className={cn(
                                                    'shrink-0',
                                                    (isPriceEditNoteVisible || Boolean(priceEditNoteInput.trim()))
                                                        && 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary'
                                                )}
                                                onClick={() => setIsPriceEditNoteVisible((visible) => !visible)}
                                                aria-label={t('orders.form.lineItemNote', { defaultValue: 'Line item note' })}
                                                aria-pressed={isPriceEditNoteVisible}
                                                aria-expanded={isPriceEditNoteVisible}
                                                aria-controls="pos-price-edit-line-note"
                                                title={t('orders.form.lineItemNote', { defaultValue: 'Line item note' })}
                                            >
                                                <NotebookPen className="h-4 w-4" />
                                            </Button>
                                        ) : null}
                                    </div>
                                </AppDialogHeader>
                                <AppDialogBody className="space-y-4">
                                    {editingItem.is_service ? (
                                        <div className="space-y-2">
                                            <Label htmlFor="pos-service-name-suffix">{t('pos.serviceNameAddition')}</Label>
                                            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1.2fr)] items-center gap-2 rounded border border-border bg-muted/30 p-2 text-sm font-medium">
                                                <bdi className="truncate" title={editingItem.name}>{editingItem.name}</bdi>
                                                <span aria-hidden="true">-</span>
                                                <Input
                                                    id="pos-service-name-suffix"
                                                    value={serviceNameSuffixInput}
                                                    onChange={(event) => setServiceNameSuffixInput(event.target.value)}
                                                    maxLength={120}
                                                    placeholder={t('pos.serviceNameAdditionPlaceholder')}
                                                    aria-label={t('pos.serviceNameAddition')}
                                                    className="min-w-0 bg-background text-sm font-normal"
                                                />
                                            </div>
                                        </div>
                                    ) : (
                                        <div className="text-sm font-medium text-center p-2 bg-muted/30 rounded">
                                            {editingItem.name}
                                        </div>
                                    )}

                                    {/* Original Price - Readonly */}
                                    <div>
                                        <Label className="text-muted-foreground">{t('pos.originalPriceLabel') || 'Original Price'}</Label>
                                        <div className="text-lg font-mono font-bold mt-1 p-3 bg-muted/50 rounded border border-border">
                                            {formatCurrency(editingItem.price, sourceCurrency, features.iqd_display_preference)}
                                        </div>
                                    </div>

                                    {!arePriceEditFieldsHidden && !isActivitiesCheckout && (
                                        <CurrencySelector
                                            value={effectiveCurrency}
                                            onChange={changePriceEditCurrency}
                                            label={`${t('pos.priceCurrency', 'Price currency')} *`}
                                            iqdDisplayPreference={features.iqd_display_preference}
                                            allowedCurrencies={allowedPriceCurrencies}
                                        />
                                    )}
                                    {!arePriceEditFieldsHidden && priceCurrencyRateUnavailable && (
                                        <p role="alert" className="text-sm font-medium text-destructive">
                                            {t('pos.priceCurrencyRateUnavailable', 'An exchange rate is unavailable for the selected currency.')}
                                        </p>
                                    )}
                                    {!arePriceEditFieldsHidden && !selectedCurrencyAllowed && (
                                        <p role="alert" className="text-sm font-medium text-destructive">
                                            {t('pos.priceCurrencyUnavailable', 'This currency is no longer available in the workspace.')}
                                        </p>
                                    )}

                                    {/* Negotiated Price - Editable */}
                                    <div>
                                        {!arePriceEditFieldsHidden && (
                                            <>
                                                <Label htmlFor="pos-negotiated-price">
                                                    {t('pos.negotiatedPrice') || 'Negotiated Price'} <span className="text-destructive">*</span>
                                                </Label>
                                                <div className="relative mt-1">
                                                    <Input
                                                        id="pos-negotiated-price"
                                                        type="text"
                                                        inputMode="decimal"
                                                        value={negotiatedPriceInput}
                                                        onChange={(e) => {
                                                            const raw = e.target.value.replace(/[^0-9.,]/g, '')
                                                            if (priceEditSessionRef.current) priceEditSessionRef.current.manuallyEdited = true
                                                            setNegotiatedPriceInput(formatNumberWithCommas(raw))
                                                        }}
                                                        placeholder="0"
                                                        aria-invalid={shouldShowMinimumPriceError}
                                                        className={cn(
                                                            'text-lg py-5 font-mono pr-14',
                                                            shouldShowMinimumPriceError && 'border-destructive bg-destructive/5 text-destructive focus-visible:ring-destructive/25'
                                                        )}
                                                        autoFocus
                                                    />
                                                    <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold uppercase tracking-wider text-muted-foreground/60">
                                                        {effectiveCurrency === 'iqd' ? features.iqd_display_preference : effectiveCurrency === 'usd' ? '$' : effectiveCurrency.toUpperCase()}
                                                    </span>
                                                </div>
                                            </>
                                        )}
                                        {/* Live Conversion Display */}
                                        {editingProduct && effectiveCurrency !== features.default_currency && negotiatedPriceInput && !isNaN(parseFormattedNumber(negotiatedPriceInput)) && (
                                            <div className="mt-2 p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/20 animate-in fade-in slide-in-from-top-1 duration-200">
                                                <div className="flex items-center justify-between">
                                                    <span className="text-xs font-medium text-emerald-600/80 uppercase tracking-wider">
                                                        {t('pos.convertedValue') || 'Converted Value'}
                                                    </span>
                                                    <div className="flex items-center gap-1.5 text-xs text-emerald-600/70 font-mono">
                                                        <TrendingUp className="w-3 h-3" />
                                                        <span>1 {effectiveCurrency.toUpperCase()} = {formatCurrency(convertEditingPrice(1, effectiveCurrency, features.default_currency), features.default_currency, features.iqd_display_preference)}</span>
                                                    </div>
                                                </div>
                                                <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                                                    <bdi className="text-sm font-semibold font-mono text-emerald-700/80">
                                                        {formatCurrency(editedPrice, effectiveCurrency, features.iqd_display_preference)}
                                                    </bdi>
                                                    <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-emerald-600/60 rtl:rotate-180" />
                                                    <bdi className="text-xl font-mono font-black text-emerald-500">
                                                        {formatCurrency(convertEditingPrice(editedPrice, effectiveCurrency, features.default_currency), features.default_currency, features.iqd_display_preference)}
                                                    </bdi>
                                                </div>
                                            </div>
                                        )}
                                        {paymentType === 'order' && isPriceEditNoteVisible ? (
                                            <div id="pos-price-edit-line-note" className="mt-3 space-y-2">
                                                <Label htmlFor="pos-price-edit-line-note-input">
                                                    {t('orders.form.lineItemNote', { defaultValue: 'Line item note' })}
                                                </Label>
                                                <Textarea
                                                    id="pos-price-edit-line-note-input"
                                                    value={priceEditNoteInput}
                                                    onChange={(event) => setPriceEditNoteInput(event.target.value)}
                                                    className="min-h-24 resize-y"
                                                />
                                            </div>
                                        ) : null}
                                        <p className="text-xs text-muted-foreground mt-1">
                                            {t('pos.originalPriceDesc') || 'Original price will be preserved in records.'}
                                        </p>
                                        {shouldShowMinimumPriceError && editingProduct && minimumPriceForLine != null && (
                                            <p role="alert" className="mt-2 text-sm font-semibold text-destructive">
                                                {minimumPriceCurrencyUnavailable
                                                    ? t('products.minimumSellingPrice.currencyUnavailable', { productName: editingProduct.name })
                                                    : t('products.minimumSellingPrice.staffViolation', {
                                                        productName: editingProduct.name,
                                                        minimumPrice: formatCurrency(minimumPriceForLine, minimumPriceCurrency ?? editingProduct.currency, features.iqd_display_preference)
                                                    })}
                                            </p>
                                        )}
                                        {!isPriceBelowCostHidden && (() => {
                                            const parsedPrice = parseFormattedNumber(negotiatedPriceInput)
                                            const costPrice = editingItem.uom_cost_price
                                                ?? (editingProduct?.costPrice == null
                                                    ? null
                                                    : editingProduct.costPrice * (editingItem.unit_factor ?? 1))
                                            const costCurrency = editingItem.uom_cost_price == null
                                                ? editingProduct?.currency || effectiveCurrency
                                                : sourceCurrency
                                            const costPriceInSaleCurrency = costPrice == null
                                                ? null
                                                : convertPrice(costPrice, costCurrency, effectiveCurrency)
                                            if (costPriceInSaleCurrency != null && costPriceInSaleCurrency > 0 && !isNaN(parsedPrice) && parsedPrice < costPriceInSaleCurrency) {
                                                return (
                                                    <div className="mt-2 p-3 rounded-lg bg-red-500/10 border border-red-500/20 animate-in fade-in slide-in-from-top-1 duration-200">
                                                        <div className="flex items-center gap-2 text-red-600">
                                                            <span className="text-sm font-semibold">
                                                                {t('pos.priceBelowCost') || '⚠️ Price is below cost!'}
                                                            </span>
                                                        </div>
                                                        <div className="text-xs text-red-500/80 mt-0.5">
                                                                    {formatCurrency(costPriceInSaleCurrency, effectiveCurrency, features.iqd_display_preference)}
                                                        </div>
                                                    </div>
                                                )
                                            }
                                            return null
                                        })()}
                                    </div>

                                </AppDialogBody>
                                    <AppDialogFooter>
                                        <Button type="button" variant="outline" className="w-full sm:w-auto" onClick={cancelPriceEdit}>
                                            {t('common.cancel')}
                                        </Button>
                                        <Button type="button" className="w-full sm:w-auto" onClick={savePriceEdit} disabled={!canSavePrice}>
                                            {t('common.save')}
                                        </Button>
                                </AppDialogFooter>
                            </>
                        )
                    })()}
                </AppDialogContent>
            </AppDialog>

            {/* Dynamic Unit Slider Modal */}
            <Dialog open={dynamicUnitModal !== null} onOpenChange={(open) => { if (!open) setDynamicUnitModal(null) }}>
                <DialogContent className="max-w-sm">
                    {dynamicUnitModal && (() => {
                        const item = cart.find((i) => getCartItemKey(i) === dynamicUnitModal.itemKey)
                        const product = item ? findStockProduct(item.product_id, item.storageId) : undefined
                        if (!item) return null
                        const unitLabel = dynamicUnitModal.type
                        const effectivePrice = getCartEffectivePrice(item)
                        const currency = getPosCartItemCurrency(item, (product?.currency || 'usd') as CurrencyCode)
                        const sliderMax = item.max_stock || 1000
                        const sliderStep = 0.01

                        return (
                            <div className="space-y-6 py-4">
                                <DialogHeader>
                                    <DialogTitle className="flex items-center gap-2">
                                        {unitRegistry.getUnitIcon(dynamicUnitModal.type, 'w-5 h-5 text-primary')}
                                        {getDynamicUnitAdjustmentLabel(t, dynamicUnitModal.type, unitRegistry.dynamicCodes)}
                                    </DialogTitle>
                                </DialogHeader>

                                <div className="text-sm font-medium text-center p-3 bg-muted/30 rounded-lg">
                                    {item.name}
                                </div>

                                <div className="space-y-4">
                                    <div className="text-center">
                                        <span className="text-4xl font-black text-primary">{item.quantity}</span>
                                        <span className="text-lg font-bold text-muted-foreground ml-1">{unitLabel}</span>
                                    </div>

                                    <div className="px-1">
                                        <input
                                            type="range"
                                            min="0.01"
                                            max={sliderMax}
                                            step={sliderStep}
                                            value={Math.min(item.quantity, sliderMax)}
                                            onChange={(e) => {
                                                const val = parseFloat(e.target.value)
                                                if (!isNaN(val)) setExactQuantity(dynamicUnitModal.itemKey, val)
                                            }}
                                            className="w-full h-2 bg-muted rounded-full appearance-none cursor-pointer accent-primary [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:h-5 [&::-webkit-slider-thumb]:w-5 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-primary [&::-webkit-slider-thumb]:shadow-md [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-background"
                                        />
                                    </div>

                                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                                        <span>0.01 {unitLabel}</span>
                                        <span>{sliderMax} {unitLabel}</span>
                                    </div>

                                    <div className="text-center p-4 bg-primary/5 rounded-xl border border-primary/10">
                                        <div className="text-xs text-muted-foreground mb-1">{t('pos.total') || 'Total'}</div>
                                        <div className="text-2xl font-black text-primary">
                                            {formatCurrency(effectivePrice * item.quantity, currency, features.iqd_display_preference)}
                                        </div>
                                        <div className="text-xs text-muted-foreground mt-1">
                                            {formatCurrency(effectivePrice, currency, features.iqd_display_preference)} / {unitLabel}
                                        </div>
                                    </div>

                                    <div className="flex items-center gap-2 bg-muted/30 rounded-lg p-2">
                                        <span className="text-xs text-muted-foreground">{t('pos.quantity') || 'Quantity'}:</span>
                                        <Input
                                            type="text"
                                            inputMode="decimal"
                                            value={dynamicInputBuffer[dynamicUnitModal.itemKey] ?? String(item.quantity)}
                                            onChange={(e) => {
                                                const raw = e.target.value
                                                setDynamicInputBuffer((prev) => ({ ...prev, [dynamicUnitModal.itemKey]: raw }))
                                                const parsed = parseFloat(raw)
                                                if (!isNaN(parsed) && parsed > 0) {
                                                    setExactQuantity(dynamicUnitModal.itemKey, parsed)
                                                }
                                            }}
                                            onBlur={() => {
                                                const raw = dynamicInputBuffer[dynamicUnitModal.itemKey]
                                                if (raw !== undefined) {
                                                    const parsed = parseFloat(raw)
                                                    if (!isNaN(parsed) && parsed === 0) {
                                                        setExactQuantity(dynamicUnitModal.itemKey, 0)
                                                        setDynamicUnitModal(null)
                                                    }
                                                }
                                                setDynamicInputBuffer((prev) => {
                                                    const { [dynamicUnitModal.itemKey]: _, ...rest } = prev
                                                    return rest
                                                })
                                            }}
                                            className="h-8 w-20 text-xs text-center"
                                        />
                                        <span className="text-xs font-bold opacity-50 uppercase">{unitLabel}</span>
                                    </div>
                                </div>
                            </div>
                        )
                    })()}
                </DialogContent>
            </Dialog>

            <HeldSalesModal
                isOpen={isHeldSalesModalOpen}
                onOpenChange={setIsHeldSalesModalOpen}
                heldSales={heldSales}
                onRestore={handleRestoreSale}
                onDelete={handleDeleteHeldSale}
                iqdPreference={features.iqd_display_preference}
            />

            <LoanRegistrationModal
                isOpen={isLoanRegistrationModalOpen}
                onOpenChange={setIsLoanRegistrationModalOpen}
                workspaceId={user?.workspaceId ?? ''}
                settlementCurrency={settlementCurrency as CurrencyCode}
                principalAmount={totalAmount}
                isSubmitting={isLoading}
                onSubmit={(data) => handleCheckout(data)}
            />

            {isLayoutMobile ? (
                <AppDialog
                    open={mobileFreeOnlyProduct !== null}
                    onOpenChange={(open) => {
                        if (!open && !isAddingMobileFreeOnlyProduct) setMobileFreeOnlyProduct(null)
                    }}
                >
                    <AppDialogContent className="max-w-md">
                        <AppDialogHeader>
                            <AppDialogTitle className="flex items-center gap-2">
                                <span className="rounded-xl bg-emerald-500/10 p-2 text-emerald-600 dark:text-emerald-400">
                                    <Gift className="h-5 w-5" />
                                </span>
                                {t('pos.freeOnlyOrder.title')}
                            </AppDialogTitle>
                        </AppDialogHeader>
                        <AppDialogBody className="space-y-4">
                            <div className="rounded-2xl border bg-muted/30 p-4">
                                <p className="font-semibold">{mobileFreeOnlyProduct?.name}</p>
                                <p className="mt-1 text-sm text-muted-foreground">
                                    {t('pos.freeOnlyOrder.description')}
                                </p>
                            </div>
                            <div className="flex items-center gap-3 rounded-2xl border border-emerald-500/25 bg-emerald-500/[0.06] p-4 text-emerald-900 dark:text-emerald-100">
                                <Gift className="h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                                <span className="font-black">{t('pos.freeOnlyOrder.line')}</span>
                            </div>
                        </AppDialogBody>
                        <AppDialogFooter>
                            <Button
                                type="button"
                                variant="outline"
                                disabled={isAddingMobileFreeOnlyProduct}
                                onClick={() => setMobileFreeOnlyProduct(null)}
                            >
                                {t('common.cancel')}
                            </Button>
                            <Button
                                type="button"
                                disabled={isAddingMobileFreeOnlyProduct || mobileFreeOnlyProduct === null}
                                onClick={() => void confirmMobileFreeOnlyProduct()}
                            >
                                {isAddingMobileFreeOnlyProduct ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Gift className="mr-2 h-4 w-4" />}
                                {t('pos.freeOnlyOrder.add')}
                            </Button>
                        </AppDialogFooter>
                    </AppDialogContent>
                </AppDialog>
            ) : null}

            <QuickOrderModal
                isOpen={isQuickOrderModalOpen && quickOrderEnabled}
                onOpenChange={(open) => {
                    setIsQuickOrderModalOpen(open)
                    if (!open) setQuickOrderProgressStage(null)
                }}
                workspaceId={user?.workspaceId ?? ''}
                cart={cart}
                showStorageLabels={showCartStorageLabels}
                getStorageName={getCartStorageName}
                fallbackStorageId={selectedStorageId}
                totalAmount={totalAmount}
                settlementCurrency={settlementCurrency as CurrencyCode}
                defaultCurrency={features.default_currency}
                availableCurrencies={Array.from(new Set([features.default_currency, ...features.allowed_currencies])) as CurrencyCode[]}
                iqdPreference={features.iqd_display_preference}
                loansEnabled={hasFeature('loans')}
                installmentsEnabled={hasFeature('installments')}
                agentSalesAccountsEnabled={hasFeature('agent_sales_accounts')}
                productCommissionsEnabled={hasFeature('sales_agent_commissions')}
                commissionAssignmentsEnabled={canAssignQuickOrderCommissions}
                commissionMode={features.sales_agent_commission_mode}
                commissionExchangeRates={quickOrderCommissionExchangeRates}
                commissionCurrencies={Array.from(new Set([features.default_currency, ...features.allowed_currencies])) as CurrencyCode[]}
                commissionAssignedBy={user?.id}
                isFreeOnlyOrder={isFreeOnlyQuickOrder}
                isSubmitting={isLoading}
                progressStage={quickOrderProgressStage}
                onSubmit={handleQuickOrderSubmit}
            />

            <CheckoutSuccessModal
                isOpen={isSuccessModalOpen}
                onClose={() => {
                    setIsSuccessModalOpen(false)
                    setCompletedSaleData(null)
                    setCompletedActivityCheckout(null)
                    // Reset POS focus if needed
                    if (isPosKeyboardSelectionEnabled) searchInputRef.current?.focus()
                }}
                saleData={completedSaleData}
                features={features}
                receiptPdfBuilder={completedActivityCheckout ? buildActivityCheckoutReceiptPdf : undefined}
                onSaveNote={completedActivityCheckout ? saveCompletedActivityNote : undefined}
            />

            <QuickOrderSuccessModal
                isOpen={isQuickOrderSuccessModalOpen}
                order={completedQuickOrder}
                iqdPreference={features.iqd_display_preference}
                onClose={() => {
                    setIsQuickOrderSuccessModalOpen(false)
                    setCompletedQuickOrder(null)
                    if (isPosKeyboardSelectionEnabled) searchInputRef.current?.focus()
                }}
                onOpenOrderDetails={() => {
                    if (!completedQuickOrder) return
                    const orderId = completedQuickOrder.id
                    setIsQuickOrderSuccessModalOpen(false)
                    setCompletedQuickOrder(null)
                    navigate(`/orders/${orderId}`)
                }}
            />

            <SaveBorrowerAsPartnerDialog
                isOpen={posLoanSavePartnerData !== null && !isSuccessModalOpen}
                onOpenChange={(open) => { if (!open) setPosLoanSavePartnerData(null) }}
                workspaceId={user?.workspaceId ?? ''}
                data={posLoanSavePartnerData}
                onComplete={() => setPosLoanSavePartnerData(null)}
            />

            </div>
        </div>
    )
}
// --- Shared Components ---

const ExchangeTicker = ({
    exchangeData,
    eurRates,
    tryRates,
    status,
    currencyStatus,
    features,
    t
}: any) => {
    return (
        <div
            className="flex items-center bg-background/50 backdrop-blur-sm border-y border-primary/5 overflow-hidden"
            style={{ '--duration': '7s' } as React.CSSProperties}
        >
            <div className="flex animate-marquee whitespace-nowrap min-w-full items-center py-1">
                {[...Array(4)].map((_, groupIdx) => (
                    <div key={groupIdx} className="flex items-center">
                        {/* USD */}
                        {exchangeData && (
                            <div className="flex items-center gap-2 px-6">
                                <div className={cn(
                                    "w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)]",
                                    currencyStatus?.usd === 'loading' && "animate-pulse"
                                )} />
                                <span className="text-[11px] font-bold text-primary/80 uppercase tracking-tight">USD/IQD:</span>
                                <span className="text-[11px] font-black text-primary">
                                    {status === 'error' && !exchangeData ? t('common.offline') || 'Offline' : formatCurrency(exchangeData.rate, 'iqd', features.iqd_display_preference)}
                                </span>
                            </div>
                        )}
                        {/* EUR */}
                        {features.allowed_currencies.includes('eur') && eurRates.eur_iqd && (
                            <div className="flex items-center gap-2 px-6 border-l border-primary/10">
                                <div className={cn(
                                    "w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)]",
                                    currencyStatus?.eur === 'loading' && "animate-pulse"
                                )} />
                                <span className="text-[11px] font-bold text-primary/80 uppercase tracking-tight">EUR/IQD:</span>
                                <span className="text-[11px] font-black text-primary">
                                    {status === 'error' && !eurRates.eur_iqd ? t('common.offline') || 'Offline' : formatCurrency(eurRates.eur_iqd.rate, 'iqd', features.iqd_display_preference)}
                                </span>
                            </div>
                        )}
                        {/* TRY */}
                        {features.allowed_currencies.includes('try') && tryRates.try_iqd && (
                            <div className="flex items-center gap-2 px-6 border-l border-primary/10">
                                <div className={cn(
                                    "w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)]",
                                    currencyStatus?.try === 'loading' && "animate-pulse"
                                )} />
                                <span className="text-[11px] font-bold text-primary/80 uppercase tracking-tight">TRY/IQD:</span>
                                <span className="text-[11px] font-black text-primary">
                                    {status === 'error' && !tryRates.try_iqd ? t('common.offline') || 'Offline' : formatCurrency(tryRates.try_iqd.rate, 'iqd', features.iqd_display_preference)}
                                </span>
                            </div>
                        )}
                    </div>
                ))}
            </div>
        </div>
    )
}

interface PosDiscountButtonProps {
    discountValue: string
    setDiscountValue: (val: string) => void
    formatValue: (val: string) => string
    discountType: 'percent' | 'amount'
    setDiscountType: (type: 'percent' | 'amount') => void
}

function PosDiscountButton({ discountValue, setDiscountValue, formatValue, discountType, setDiscountType }: PosDiscountButtonProps) {
    const { t } = useTranslation()
    const hasDiscount = discountValue.trim() !== '' && parseFloat(discountValue) > 0

    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button
                    variant="outline"
                    className={cn(
                        "w-14 h-14 rounded-2xl border-2 hover:bg-primary/5 hover:text-primary transition-all group flex-none px-0",
                        hasDiscount && "border-primary/70 bg-primary/10 text-primary"
                    )}
                    title={t('pos.totalDiscount') || 'Total Discount'}
                >
                    <BadgePercent className="w-6 h-6 group-hover:scale-110 transition-transform" />
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-64 rounded-2xl border-none shadow-2xl p-2" align="end">
                <div className="flex items-center gap-2 bg-white dark:bg-black/20 p-1 rounded-xl border border-border/80 shadow-sm transition-all hover:border-primary/30">
                    <div className="flex-1 relative">
                        <Input
                            type="text"
                            inputMode="decimal"
                            value={formatValue(discountValue)}
                            onChange={(e) => setDiscountValue(e.target.value)}
                            onFocus={(e) => e.target.select()}
                            className="h-8 bg-transparent border-none shadow-none focus-visible:ring-0 text-xs font-medium placeholder:text-muted-foreground/60"
                            placeholder="0"
                        />
                    </div>
                    <div className="flex bg-muted/40 dark:bg-white/5 p-1 rounded-lg gap-1 border border-border/10">
                        <button
                            onClick={() => setDiscountType('percent')}
                            className={cn(
                                "w-9 h-7 rounded-md flex items-center justify-center text-xs font-bold transition-all duration-200",
                                discountType === 'percent'
                                    ? "bg-white text-slate-900 shadow-sm ring-1 ring-black/5"
                                    : "text-muted-foreground/50 hover:text-muted-foreground"
                            )}
                        >
                            %
                        </button>
                        <button
                            onClick={() => setDiscountType('amount')}
                            className={cn(
                                "w-9 h-7 rounded-md flex items-center justify-center text-xs font-bold transition-all duration-200",
                                discountType === 'amount'
                                    ? "bg-white text-slate-900 shadow-sm ring-1 ring-black/5"
                                    : "text-muted-foreground/50 hover:text-muted-foreground"
                        )}
                        >
                            $
                        </button>
                    </div>
                </div>
            </PopoverContent>
        </Popover>
    )
}

interface PosFreeBonusButtonProps {
    item: CartItem
    t: any
    onClick: () => void
    compact?: boolean
}

function PosFreeBonusButton({ item, t, onClick, compact = false }: PosFreeBonusButtonProps) {
    const freeBonusQuantity = getOrderLineFreeBonusQuantity(item)
    const displayUnit = item.freeBonusUnit || item.unit || ''
    const label = freeBonusQuantity > 0
        ? `${freeBonusQuantity}${displayUnit ? ` ${t(`products.units.${displayUnit}`, { defaultValue: displayUnit }).toUpperCase()}` : ''}`
        : t('pos.freeBonusAction', { defaultValue: 'Free' })

    return (
        <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn(
                'shrink-0 border-emerald-500/20 bg-emerald-500/10 font-bold text-emerald-700 shadow-none hover:bg-emerald-500/15 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200',
                compact ? 'h-7 gap-1 rounded-md px-2 text-[10px]' : 'h-9 gap-1.5 rounded-xl px-3 text-xs'
            )}
            onClick={onClick}
            aria-label={t('orders.form.freeBonus', { defaultValue: 'Free Bonus' })}
        >
            <Gift className={compact ? 'h-3 w-3' : 'h-4 w-4'} />
            <span className="whitespace-nowrap">{label}</span>
        </Button>
    )
}

interface ProductImageProps {
    url?: string
    name: string
    getDisplayImageUrl: (url?: string) => string
    className?: string
    fallbackIcon?: React.ReactNode
}

const ProductImage = ({ url, name, getDisplayImageUrl, className, fallbackIcon }: ProductImageProps) => {
    const [error, setError] = useState(false)
    const [isLoaded, setIsLoaded] = useState(false)

    // Reset state when URL changes
    useEffect(() => {
        setError(false)
        setIsLoaded(false)
    }, [url])

    if (!url) {
        return <div className={cn("flex items-center justify-center bg-muted/30", className)}>
            {fallbackIcon || <Zap className="w-10 h-10 opacity-10 text-muted-foreground" />}
        </div>
    }

    if (error) {
        return <div className={cn("flex flex-col items-center justify-center bg-muted/50 p-2 text-center gap-1", className)}>
            <Zap className="w-6 h-6 opacity-20 text-destructive" />
            <span className="text-[10px] font-bold text-destructive/60 line-clamp-2 leading-tight uppercase font-mono">{name}</span>
        </div>
    }

    return (
        <div className={cn("relative overflow-hidden transition-all ease-in-out", className)}>
            <img
                src={getDisplayImageUrl(url)}
                alt={name}
                loading="lazy"
                decoding="async"
                className={cn(
                    "object-cover transition-all w-full h-full",
                    isLoaded ? "opacity-100 scale-100 blur-0" : "opacity-0 scale-105 blur-sm"
                )}
                onLoad={() => setIsLoaded(true)}
                onError={() => setError(true)}
            />
            {!isLoaded && (
                <div className="absolute inset-0 flex items-center justify-center bg-muted/10 animate-pulse">
                    {fallbackIcon || <Zap className="w-6 h-6 opacity-5" />}
                </div>
            )}
        </div>
    )
}


// --- Mobile UI Components ---

interface MobileHeaderProps {
    mobileView: 'grid' | 'cart'
    setMobileView: (view: 'grid' | 'cart') => void
    totalItems: number
    storages: StorageSelectorOption[]
    selectedStorageId: string
    setSelectedStorageId: (storageId: string) => void
    priceBooks: PriceBook[]
    selectedPriceBookId: string
    setSelectedPriceBookId: (priceBookId: string) => void
    refreshExchangeRate: () => void
    exchangeData: ExchangeRateResult | null
    heldSalesCount: number
    onOpenHeldSales: () => void
    t: any
    toast: any
    showExchangeTicker: boolean
    setShowExchangeTicker: (s: boolean) => void
    showExchangeTools: boolean
}

function MobileHeader({
    mobileView,
    setMobileView,
    totalItems,
    storages,
    selectedStorageId,
    setSelectedStorageId,
    priceBooks,
    selectedPriceBookId,
    setSelectedPriceBookId,
    refreshExchangeRate,
    exchangeData,
    heldSalesCount,
    onOpenHeldSales,
    t,
    toast,
    showExchangeTicker,
    setShowExchangeTicker,
    showExchangeTools
}: MobileHeaderProps) {
    return (
        <div className="lg:hidden sticky top-0 z-50">
            <div className="border-b border-border bg-card">
                <div className={cn(
                    "flex items-center justify-between px-2.5 min-[380px]:px-4 py-2.5 min-[380px]:py-3 gap-1",
                    "pt-[calc(0.625rem+var(--safe-area-top))] min-[380px]:pt-[calc(0.75rem+var(--safe-area-top))]"
                )}>
                    {/* Left Group */}
                    <div className="flex-1 flex items-center justify-start gap-1">
                        <button
                            className="p-2 rounded-xl hover:bg-secondary transition-colors shrink-0"
                            onClick={() => window.dispatchEvent(new CustomEvent('open-mobile-sidebar'))}
                        >
                            <Menu className="w-6 h-6 text-muted-foreground" />
                        </button>

                        <Dialog>
                            <DialogTrigger asChild>
                                <button className="p-2 rounded-xl hover:bg-secondary transition-colors cursor-pointer text-muted-foreground relative" title={t('storages.selectStorage') || "Select Storage"}>
                                    <Warehouse className="w-6 h-6" />
                                </button>
                            </DialogTrigger>
                            <DialogContent className="max-w-[calc(100vw-2rem)] rounded-2xl p-0 overflow-hidden border-border z-[60]">
                                <DialogHeader className="p-6 border-b bg-muted/5 items-start rtl:items-start text-start rtl:text-start">
                                    <DialogTitle className="flex items-center gap-2">
                                        <Warehouse className="w-5 h-5 text-primary" />
                                        {t('storages.selectStorage') || 'Select Storage'}
                                    </DialogTitle>
                                </DialogHeader>
                                <div className="p-4 space-y-2 max-h-[60vh] overflow-y-auto">
                                    {storages.map(storage => (
                                        <DialogClose asChild key={storage.id}>
                                            <button
                                                onClick={() => setSelectedStorageId(storage.id)}
                                                className={cn(
                                                    "w-full flex items-center gap-3 p-3 rounded-xl border transition-all text-left",
                                                    selectedStorageId === storage.id
                                                        ? "bg-primary/10 border-primary/30 text-primary"
                                                        : "bg-card border-border hover:bg-secondary/50"
                                                )}
                                            >
                                                <Warehouse className={cn("w-5 h-5", selectedStorageId === storage.id ? "text-primary" : "text-muted-foreground")} />
                                                <span className="font-medium flex-1 truncate">
                                                    {storage.isSystem ? (t(`storages.${storage.name.toLowerCase()}`) || storage.name) : storage.name}
                                                    {storage.isSystem && (
                                                        <span className="text-[10px] text-muted-foreground ml-2">({t('storages.system') || 'System'})</span>
                                                    )}
                                                </span>
                                                {selectedStorageId === storage.id && (
                                                    <Check className="w-4 h-4 text-primary shrink-0" />
                                                )}
                                            </button>
                                        </DialogClose>
                                    ))}
                                </div>
                            </DialogContent>
                        </Dialog>

                        {priceBooks.length > 0 && (
                            <Dialog>
                                <DialogTrigger asChild>
                                    <button
                                        className={cn(
                                            "p-2 rounded-xl hover:bg-secondary transition-colors cursor-pointer relative",
                                            selectedPriceBookId ? "text-amber-500" : "text-muted-foreground"
                                        )}
                                        title={t('pos.priceBookSelect') || "Price Book"}
                                    >
                                        <BookOpen className="w-6 h-6" />
                                        {selectedPriceBookId && (
                                            <span className="absolute top-1 right-1 w-2 h-2 bg-amber-500 rounded-full border border-background shadow-sm" />
                                        )}
                                    </button>
                                </DialogTrigger>
                                <DialogContent className="max-w-[calc(100vw-2rem)] rounded-2xl p-0 overflow-hidden border-border z-[60]">
                                    <DialogHeader className="p-6 border-b bg-muted/5 items-start rtl:items-start text-start rtl:text-start">
                                        <DialogTitle className="flex items-center gap-2">
                                            <BookOpen className="w-5 h-5 text-amber-500" />
                                            {t('priceBooks.title', { defaultValue: 'Price Books' })}
                                        </DialogTitle>
                                    </DialogHeader>
                                    <div className="p-4 space-y-2 max-h-[60vh] overflow-y-auto">
                                        <DialogClose asChild>
                                            <button
                                                onClick={() => setSelectedPriceBookId('')}
                                                className={cn(
                                                    "w-full flex items-center gap-3 p-3 rounded-xl border transition-all text-left",
                                                    selectedPriceBookId === ''
                                                        ? "bg-primary/10 border-primary/30 text-primary"
                                                        : "bg-card border-border hover:bg-secondary/50"
                                                )}
                                            >
                                                <BookOpen className={cn("w-5 h-5", selectedPriceBookId === '' ? "text-primary" : "text-muted-foreground")} />
                                                <span className="font-medium flex-1 truncate">
                                                    {t('pos.priceBookNone', { defaultValue: 'Default pricing' })}
                                                </span>
                                                {selectedPriceBookId === '' && (
                                                    <Check className="w-4 h-4 text-primary shrink-0" />
                                                )}
                                            </button>
                                        </DialogClose>
                                        {priceBooks.map(priceBook => (
                                            <DialogClose asChild key={priceBook.id}>
                                                <button
                                                    onClick={() => setSelectedPriceBookId(priceBook.id)}
                                                    className={cn(
                                                        "w-full flex items-center gap-3 p-3 rounded-xl border transition-all text-left",
                                                        selectedPriceBookId === priceBook.id
                                                            ? "bg-amber-500/10 border-amber-500/30 text-amber-600"
                                                            : "bg-card border-border hover:bg-secondary/50"
                                                    )}
                                                >
                                                    <BookOpen className={cn("w-5 h-5", selectedPriceBookId === priceBook.id ? "text-amber-500" : "text-muted-foreground")} />
                                                    <PriceBookName
                                                        name={priceBook.name}
                                                        color={priceBook.color}
                                                        className="min-w-0 flex-1"
                                                        nameClassName="truncate font-medium"
                                                    />
                                                    {selectedPriceBookId === priceBook.id && (
                                                        <Check className="w-4 h-4 text-amber-500 shrink-0" />
                                                    )}
                                                </button>
                                            </DialogClose>
                                        ))}
                                    </div>
                                </DialogContent>
                            </Dialog>
                        )}
                    </div>

                    <button
                        className="bg-secondary/80 backdrop-blur-md px-3 min-[380px]:px-5 py-2 min-[380px]:py-2.5 rounded-full flex items-center gap-1.5 min-[380px]:gap-2 shadow-sm border border-border/50 relative active:scale-95 transition-all shrink-0"
                        onClick={() => setMobileView(mobileView === 'grid' ? 'cart' : 'grid')}
                        aria-label={t(mobileView === 'grid' ? 'pos.mobileTabs.cart' : 'pos.mobileTabs.catalog')}
                    >
                        <ShoppingCart className="w-5 h-5" />
                        <span className="font-bold text-sm tracking-tight hidden min-[380px]:inline">{t(mobileView === 'grid' ? 'pos.mobileTabs.cart' : 'pos.mobileTabs.catalog')}</span>
                        {totalItems > 0 && (
                            <span className="absolute -top-1.5 -right-1.5 bg-emerald-500 text-white text-[10px] w-5 h-5 flex items-center justify-center rounded-full border-2 border-background font-bold shadow-lg animate-in zoom-in">
                                {totalItems}
                            </span>
                        )}
                    </button>

                    {/* Actions Area - Right Group */}
                    <div className="flex-1 flex items-center justify-end gap-1">
                        {/* Held Sales Button (Mobile) */}
                        {heldSalesCount > 0 && (
                            <button
                                className="p-2 rounded-xl hover:bg-secondary transition-colors relative"
                                onClick={onOpenHeldSales}
                            >
                                <Archive className="w-5 h-5 text-primary" />
                                <span className="absolute top-1.5 right-1.5 w-2 h-2 bg-primary rounded-full border border-background shadow-sm" />
                            </button>
                        )}

                        {/* Live Rate Modal (Mobile) */}
                        {showExchangeTools && <Dialog>
                            <DialogTrigger asChild>
                                <button className="p-2 rounded-xl hover:bg-secondary transition-colors cursor-pointer text-muted-foreground">
                                    <TrendingUp className="w-6 h-6" />
                                </button>
                            </DialogTrigger>
                            <DialogContent className="max-w-[calc(100vw-2rem)] rounded-2xl p-0 overflow-hidden border-emerald-500/20">

                                <DialogHeader className="p-6 border-b bg-emerald-500/5 items-start rtl:items-start text-start rtl:text-start">
                                    <DialogTitle className="flex items-center gap-2 text-emerald-600">
                                        <Coins className="w-5 h-5" />
                                        {t('common.exchangeRates')}
                                    </DialogTitle>
                                </DialogHeader>

                                <div className="p-2">
                                    <ExchangeRateList isMobile={true} />
                                </div>

                                <div className="p-4 bg-secondary/30 flex flex-col gap-2">
                                    <div className="flex gap-2 w-full">
                                        {!showExchangeTicker && (
                                            <Button
                                                variant="outline"
                                                className="flex-1 border-primary/20 text-primary hover:bg-primary/5 h-11 rounded-xl font-bold"
                                                onClick={() => setShowExchangeTicker(true)}
                                            >
                                                <TrendingUp className="w-4 h-4 mr-2" />
                                                {t('pos.showTicker') || 'Show Ticker'}
                                            </Button>
                                        )}
                                        {showExchangeTicker && <div className="flex-1" />}
                                        <Button
                                            className="flex-1 h-11 rounded-xl font-bold"
                                            onClick={() => {
                                                refreshExchangeRate();
                                                toast({
                                                    title: t('pos.ratesUpdated') || 'Rates Updated',
                                                    description: `USD/IQD: ${exchangeData?.rate || '...'}`,
                                                    duration: 2000
                                                });
                                            }}
                                        >
                                            <RefreshCw className="w-4 h-4 mr-2" />
                                            {t('common.refresh')}
                                        </Button>
                                    </div>
                                </div>
                            </DialogContent>
                        </Dialog>}
                    </div>
                </div>
            </div>
        </div>
    )
}

interface MobileGridProps {
    workspaceId?: string
    hasRemoteStockAuthority: boolean
    t: any
    search: string
    setSearch: (s: string) => void
    setIsSkuModalOpen: (o: boolean) => void
    setIsBarcodeModalOpen: (o: boolean) => void
    setIsCameraProductScannerOpen: (o: boolean) => void
    isDeviceScannerAutoEnabled: boolean
    filteredProducts: PosCatalogProduct[]
    catalogColumns: number
    gridRef: { current: VirtuosoHandle | null }
    cart: CartItem[]
    selectCatalogProduct: (p: PosCatalogProduct) => boolean
    getProductCardStockDisplay: (product: PosCatalogProduct, cartItems: CartItem[]) => PosProductCardStockDisplay
    getCartItemKey: (item: Pick<CartItem, 'product_id' | 'storageId' | 'selling_unit_ref' | 'stock_source_type' | 'stock_source_batch_id'>) => string
    onHoldForFreeOnlyOrder: (p: PosCatalogProduct) => void
    canUseOrderFreeBonus: boolean
    quickOrderEnabled: boolean
    updateQuantity: (itemKey: string, d: number) => void
    features: WorkspaceFeatures
    getDisplayImageUrl: (url?: string) => string
    categories: Category[]
    selectedStorageId: string
    selectedCategory: string
    setSelectedCategory: (id: string) => void
    getActiveDiscount: (product: PosCatalogProduct, basePrice: number, currency: CurrencyCode) => ResolvedActiveDiscount | null
    getPriceBookPricing: (product: Pick<PosCatalogProduct, 'id'>) => {
        price: number
        costPrice: number | null
        currency: CurrencyCode
        priceBookId: string
        priceBookName: string
    } | null
    showQuantityIndicator: boolean
    showCategories: boolean
}

function MobileGrid({ workspaceId, hasRemoteStockAuthority, t, search, setSearch, setIsSkuModalOpen, setIsBarcodeModalOpen, setIsCameraProductScannerOpen, isDeviceScannerAutoEnabled, filteredProducts, catalogColumns, gridRef, cart, selectCatalogProduct, getProductCardStockDisplay, getCartItemKey, onHoldForFreeOnlyOrder, canUseOrderFreeBonus, quickOrderEnabled, updateQuantity, features, getDisplayImageUrl, categories, selectedStorageId, selectedCategory, setSelectedCategory, getActiveDiscount, getPriceBookPricing, showQuantityIndicator, showCategories }: MobileGridProps) {
    const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const suppressCatalogClickRef = useRef(false)
    const productRows = useMemo(() => {
        const columns = Math.max(1, catalogColumns)
        const rows: PosCatalogProduct[][] = []
        for (let index = 0; index < filteredProducts.length; index += columns) {
            rows.push(filteredProducts.slice(index, index + columns))
        }
        return rows
    }, [catalogColumns, filteredProducts])

    const clearCatalogHold = () => {
        if (holdTimerRef.current !== null) {
            clearTimeout(holdTimerRef.current)
            holdTimerRef.current = null
        }
    }

    useEffect(() => () => {
        if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current)
    }, [])

    return (
        <div className="flex flex-1 min-h-0 flex-col gap-4 animate-in fade-in slide-in-from-right-4 duration-300">
            {/* Search & Tool Bar */}
            <div className="flex items-center gap-2 p-4 pb-0">
                <div className="relative flex-1">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <Input
                        placeholder={t('pos.searchPlaceholder') || "Search products..."}
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        className="pl-10 h-12 rounded-2xl bg-muted/30 border-none shadow-inner text-base"
                    />
                </div>
                <Button
                    variant="outline"
                    size="icon"
                    className="h-12 w-12 rounded-2xl border-none bg-muted/30"
                    onClick={() => setIsSkuModalOpen(true)}
                    title="Enter SKU"
                >
                    <Barcode className="w-5 h-5 text-muted-foreground" />
                </Button>
                <Button
                    variant="outline"
                    size="icon"
                    className="h-12 w-12 rounded-2xl border-none bg-muted/30"
                    onClick={() => setIsBarcodeModalOpen(true)}
                    title={t('pos.barcodeScanner', { defaultValue: 'Barcode Scanner' })}
                    aria-label={t('pos.barcodeScanner', { defaultValue: 'Barcode Scanner' })}
                >
                    {isDeviceScannerAutoEnabled ? (
                        <ScanBarcode className="w-5 h-5 text-muted-foreground" />
                    ) : (
                        <Camera className="w-5 h-5 text-muted-foreground" />
                    )}
                </Button>
                <Button
                    variant="outline"
                    size="icon"
                    className="h-12 w-12 rounded-2xl border-none bg-primary/10 text-primary hover:bg-primary/15"
                    onClick={() => setIsCameraProductScannerOpen(true)}
                    title={t('pos.cameraScanner.title', { defaultValue: 'Camera Barcode Scanner' })}
                    aria-label={t('pos.cameraScanner.title', { defaultValue: 'Camera Barcode Scanner' })}
                >
                    <ScanLine className="h-5 w-5" />
                </Button>
            </div>

            {/* Categories */}
            {showCategories && (
                <div className="flex shrink-0 gap-2 overflow-x-auto px-4 py-2 scrollbar-none no-scrollbar">
                    <button
                        key="all"
                        onClick={() => setSelectedCategory('all')}
                        className={cn(
                            "whitespace-nowrap px-6 py-2.5 rounded-full text-sm font-bold transition-all",
                            selectedCategory === 'all' ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20" : "bg-card border border-border text-muted-foreground"
                        )}
                    >
                        {t('common.all') || 'All Items'}
                    </button>
                    {categories.map((cat) => (
                    <button
                        key={cat.id}
                        onClick={() => setSelectedCategory(cat.id)}
                        className={cn(
                            "whitespace-nowrap px-6 py-2.5 rounded-full text-sm font-bold transition-all",
                            selectedCategory === cat.id ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20" : "bg-card border border-border text-muted-foreground"
                        )}
                    >
                        {cat.name}
                    </button>
                ))}
            </div>
            )}

            {/* Products Grid */}
            {filteredProducts.length === 0 ? (
                <div className="px-4 text-sm text-muted-foreground">
                    {t('instantPos.noProducts') || 'No products match your search.'}
                </div>
            ) : (
                <Virtuoso
                    key={`${selectedStorageId}:${selectedCategory}:${search}`}
                    ref={gridRef}
                    data={productRows}
                    className="flex-1 min-h-0"
                    style={{ height: '100%' }}
                    increaseViewportBy={{ top: 250, bottom: 500 }}
                    itemContent={(_rowIndex, row) => (
                        <div
                            className="grid gap-4 px-4 pt-0 pb-4"
                            style={{ gridTemplateColumns: `repeat(${Math.max(1, catalogColumns)}, minmax(0, 1fr))` }}
                        >
                            {row.map((product) => {
                    const productCartItems = cart.filter((item) => item.product_id === product.id && item.storageId === product.storageId)
                    const cartItem = productCartItems.at(-1)
                    const inCartQuantity = productCartItems.reduce((sum, item) => sum + getCartInventoryQuantity(item), 0)
                    const cardStockDisplay = product.hasBatches
                        ? getProductCardStockDisplay(product, cart)
                        : null
                    const displayBatch = cardStockDisplay?.batch ?? null
                    const isInfiniteActivity = product.isInfiniteActivity === true
                    const isServiceProduct = isService(product)
                    const remainingQuantity = (isInfiniteActivity || isServiceProduct)
                        ? ACTIVITY_POS_QUANTITY_LIMIT
                        : cardStockDisplay?.inventoryQuantity ?? product.quantity - inCartQuantity
                    const minStock = product.minStockLevel || 5
                    const isLowStock = remainingQuantity <= minStock
                    const isCriticalStock = remainingQuantity <= (minStock / 2)
                    const isCachedOutOfStock = !hasRemoteStockAuthority && remainingQuantity <= 0
                    const isCachedLowStock = !hasRemoteStockAuthority && isLowStock
                    const priceBookPricing = isInfiniteActivity ? null : getPriceBookPricing(product)
                    const basePrice = priceBookPricing?.price ?? product.price
                    const priceCurrency = (priceBookPricing?.currency ?? product.currency) as CurrencyCode
                    const activeDiscount = getActiveDiscount(product, basePrice, priceCurrency)
                    const displayPrice = activeDiscount?.discountPrice ?? basePrice
                    const canHoldForFreeOnlyOrder = canOfferMobileFreeOnlyOrderHold({
                        canUseOrderFreeBonus,
                        quickOrderEnabled,
                        alreadyInCart: productCartItems.length > 0,
                        inventoryQuantity: product.inventoryQuantity,
                        isInfiniteActivity
                    })

                    return (
                        <div
                            key={product.id}
                            data-testid="pos-product-card"
                            data-product-id={product.id}
                            className={cn(
                                "bg-card rounded-[2rem] border border-border p-3 shadow-sm flex flex-col gap-3 group active:scale-[0.98] transition-all",
                                product.hasBatches && "border-sky-300/70 bg-gradient-to-br from-sky-50/70 via-card to-card shadow-[0_10px_30px_rgba(14,165,233,0.08)] dark:border-sky-500/25 dark:from-sky-500/10"
                            )}
                            onClick={(e) => {
                                if ((e.target as HTMLElement).closest('button')) return;
                                if (suppressCatalogClickRef.current) {
                                    suppressCatalogClickRef.current = false
                                    e.preventDefault()
                                    return
                                }
                                if (hasRemoteStockAuthority || isInfiniteActivity || isServiceProduct || remainingQuantity > 0) selectCatalogProduct(product);
                            }}
                            onPointerDown={(event) => {
                                if (event.pointerType !== 'touch'
                                    || !canHoldForFreeOnlyOrder
                                    || (event.target as HTMLElement).closest('button')) return
                                clearCatalogHold()
                                holdTimerRef.current = setTimeout(() => {
                                    holdTimerRef.current = null
                                    suppressCatalogClickRef.current = true
                                    onHoldForFreeOnlyOrder(product)
                                }, 600)
                            }}
                            onPointerMove={clearCatalogHold}
                            onPointerUp={clearCatalogHold}
                            onPointerCancel={clearCatalogHold}
                            onPointerLeave={clearCatalogHold}
                            onContextMenu={(event) => {
                                if (canHoldForFreeOnlyOrder) event.preventDefault()
                            }}
                        >
                            {!isInfiniteActivity && !isServiceProduct && <StockReservationInfo workspaceId={workspaceId} productId={product.id} storageId={product.storageId} interactive={false} hideWhenUnreserved />}
                            <div className="aspect-square bg-muted/30 rounded-[1.5rem] overflow-hidden relative">
                                <ProductImage
                                    url={product.imageUrl}
                                    name={product.name}
                                    getDisplayImageUrl={getDisplayImageUrl}
                                    className="w-full h-full"
                                    fallbackIcon={<Zap className="w-10 h-10 absolute inset-0 m-auto opacity-10" />}
                                />

                                {inCartQuantity > 0 && (
                                    <div className="absolute top-2 left-2 bg-emerald-500 text-white px-2 py-1 rounded-xl text-[10px] font-black animate-pop-in border border-emerald-400 shadow-sm z-10">
                                        +{inCartQuantity}
                                    </div>
                                )}

                                {isServiceProduct && (
                                    <div className="absolute top-2 right-2 rounded-full bg-primary/10 px-2 py-1 text-[10px] font-black uppercase text-primary">
                                        {t('services.badge', { defaultValue: 'Service' })}
                                    </div>
                                )}

                                {/* Stock Badge */}
                                {showQuantityIndicator && !isInfiniteActivity && !isServiceProduct && <div data-testid="pos-product-quantity" className={cn(
                                    "absolute top-2 right-2 backdrop-blur-md px-2.5 py-1 rounded-xl text-[10px] font-black border transition-colors duration-300",
                                    isCachedOutOfStock
                                        ? "bg-destructive text-destructive-foreground border-destructive/20"
                                        : isCachedLowStock
                                            ? isCriticalStock
                                                ? "bg-red-500 text-white border-red-400 shadow-[0_0_8px_rgba(239,68,68,0.4)]"
                                                : "bg-amber-400 text-amber-950 border-amber-300/50"
                                            : "bg-primary/20 text-primary border-primary/20"
                                )}>
                                    <SellableStockQuantity workspaceId={workspaceId} productId={product.id} storageId={product.storageId} inCart={inCartQuantity} /> <span className="text-[9px] opacity-70 ml-0.5">{t(`products.units.${product.unit}`, product.unit).toUpperCase()}</span>
                                </div>}

                                {activeDiscount && (
                                    <div className={cn(
                                        "absolute left-2 rounded-xl bg-emerald-500 px-2 py-1 text-[10px] font-black text-white shadow-sm z-10",
                                        "bottom-2"
                                    )}>
                                        {formatDiscountBadge(activeDiscount, priceCurrency, features.iqd_display_preference)}
                                    </div>
                                )}

                                {displayBatch?.expiryDate && (
                                    <div className={cn(
                                        "absolute bottom-2 right-2 rounded-xl px-2 py-1 text-[9px] font-black shadow-sm z-10 backdrop-blur-md truncate",
                                        getBatchExpiryStatus(displayBatch.expiryDate) === 'expired'
                                            ? "bg-rose-500/90 text-white border border-rose-400/50"
                                            : getBatchExpiryStatus(displayBatch.expiryDate) === 'soon'
                                                ? "bg-amber-400/90 text-amber-950 border border-amber-300/50"
                                                : "bg-background/80 text-sky-700 dark:text-sky-300 border border-border/50"
                                    )}>
                                        EXP {formatBatchExpiryDate(displayBatch.expiryDate)}
                                    </div>
                                )}

                                {!hasRemoteStockAuthority && !isInfiniteActivity && remainingQuantity <= 0 && (
                                    <div className="absolute inset-0 bg-background/60 backdrop-blur-[2px] flex items-center justify-center text-xs font-bold text-destructive">
                                        {t('pos.outOfStock') || 'Out of stock'}
                                    </div>
                                )}
                            </div>
                            <div className="flex flex-col gap-2 px-1">
                                <h3 className="font-bold text-sm line-clamp-1">{product.name}</h3>
                                {displayBatch?.batchNumber && (
                                    <div className="text-[10px] font-mono font-bold text-secondary-foreground/80 uppercase tracking-widest truncate -mt-1">
                                        BATCH {displayBatch.batchNumber}
                                    </div>
                                )}
                                {activeDiscount ? (
                                    <div className="space-y-0.5">
                                        <div className="text-[11px] font-semibold text-muted-foreground line-through">
                                            {formatCurrency(basePrice, priceCurrency, features.iqd_display_preference)}
                                        </div>
                                        <div className={cn('font-black text-sm text-emerald-600', priceBookPricing && 'flex items-center justify-between gap-2')}>
                                            {formatCurrency(displayPrice, priceCurrency, features.iqd_display_preference)}
                                        </div>
                                    </div>
                                ) : (
                                    <div className={cn('text-primary font-black text-sm', priceBookPricing && 'flex items-center justify-between gap-2')}>
                                        <span className={cn(priceBookPricing && 'text-amber-500')}>
                                            {formatCurrency(displayPrice, priceCurrency, features.iqd_display_preference)}
                                        </span>
                                        {priceBookPricing && (
                                            <span className="truncate text-[9px] font-bold uppercase tracking-wide text-amber-600/90">
                                                {priceBookPricing.priceBookName}
                                            </span>
                                        )}
                                    </div>
                                )}
                            </div>
                            <div
                                className="flex items-center justify-between bg-muted/30 rounded-2xl p-1 mt-auto"
                                onClick={(e) => e.stopPropagation()}
                            >
                                <MobileCatalogQuantityButton
                                    ariaLabel={t('pos.removeOne')}
                                    disabled={!cartItem}
                                    onAdjust={() => { if (cartItem) updateQuantity(getCartItemKey(cartItem), -1) }}
                                >
                                    <Minus className="w-3 h-3" />
                                </MobileCatalogQuantityButton>
                                <span className="font-bold text-sm min-w-4 text-center">{inCartQuantity}</span>
                                <MobileCatalogQuantityButton
                                    ariaLabel={t('pos.addOne')}
                                    className="text-primary"
                                    disabled={!hasRemoteStockAuthority && !isInfiniteActivity && remainingQuantity <= 0}
                                    onAdjust={() => selectCatalogProduct(product)}
                                >
                                    <Plus className="w-3 h-3" />
                                </MobileCatalogQuantityButton>
                            </div>
                        </div>
                    )
                            })}
                        </div>
                    )}
                />
            )}
        </div>
    )
}

type PosMinimumPriceViolation = {
    product: InventoryProduct
    minimumSellingPrice: number
    currency: CurrencyCode
    currencyUnavailable?: boolean
}

function PosCartPriceQuantity({
    quantity,
    unitLabel,
    priceLabel,
}: {
    quantity: number
    unitLabel: string
    priceLabel: string
}) {
    return (
        <span dir="ltr" className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1 text-left leading-tight">
            <span className="shrink-0 tabular-nums">{quantity}</span>
            {unitLabel && <bdi dir="auto" className="shrink-0">{unitLabel}</bdi>}
            <span aria-hidden="true" className="shrink-0">×</span>
            <bdi dir="ltr" className="min-w-0">{priceLabel}</bdi>
        </span>
    )
}

interface MobileCartProps {
    cart: CartItem[]
    removeFromCart: (itemKey: string) => void
    updateQuantity: (itemKey: string, d: number) => void
    getCartItemKey: (item: Pick<CartItem, 'product_id' | 'storageId' | 'selling_unit_ref' | 'stock_source_type' | 'stock_source_batch_id'>) => string
    features: WorkspaceFeatures
    totalAmount: number
    settlementCurrency: string
    paymentType: PosPaymentType
    setPaymentType: (t: PosPaymentType) => void
    isOrderPaymentLocked: boolean
    workspaceId?: string
    paymentAccount: PaymentAccount | null
    setPaymentAccount: (account: PaymentAccount | null) => void
    digitalProvider: 'fib' | 'qicard' | 'zaincash' | 'fastpay'
    setDigitalProvider: (p: 'fib' | 'qicard' | 'zaincash' | 'fastpay') => void
    quickOrderEnabled: boolean
    handleCheckout: (loanRegistrationData?: LoanRegistrationData) => void
    handleHoldSale: () => void
    isLoading: boolean
    canPreprintReceipt: boolean
    handlePreprintReceipt: () => Promise<void>
    isPreprinting: boolean
    isLoadingPreprintTemplate: boolean
    getDisplayImageUrl: (url?: string) => string
    products: PosCatalogProduct[]
    showCartStorageLabels: boolean
    getCartStorageName: (storageId?: string | null) => string
    fallbackStorageId: string
    getCartMinimumPriceViolation: (item: CartItem) => PosMinimumPriceViolation | null
    hasMinimumSellingPriceViolation: boolean
    convertPrice: (amount: number, from: CurrencyCode, to: CurrencyCode) => number
    openPriceEdit: (item: CartItem) => void
    clearNegotiatedPrice: (item: CartItem) => void
    discountValue: string
    setDiscountValue: (val: string) => void
    formatDiscountValue: (val: string) => string
    discountType: 'percent' | 'amount'
    setDiscountType: (type: 'percent' | 'amount') => void
    hasTrulyMissingRates: boolean
    hasLoadingRates: boolean
    isActivitiesCheckout: boolean
    t: any
    setDynamicUnitModal: (modal: { type: string; itemKey: string } | null) => void
    setExactQuantity: (itemKey: string, quantity: number) => void
    unitRegistry: UnitRegistry
    showOrderFreeBonus: boolean
    onOpenFreeBonusEditor: (item: CartItem) => void
}

function MobileCart({
    cart, removeFromCart, updateQuantity, getCartItemKey, features, totalAmount,
    settlementCurrency, paymentType, setPaymentType, isOrderPaymentLocked, digitalProvider,
    setDigitalProvider, workspaceId, paymentAccount, setPaymentAccount, quickOrderEnabled, handleCheckout, handleHoldSale, isLoading,
    canPreprintReceipt, handlePreprintReceipt, isPreprinting, isLoadingPreprintTemplate,
    getDisplayImageUrl, products, showCartStorageLabels, getCartStorageName, fallbackStorageId,
    getCartMinimumPriceViolation, hasMinimumSellingPriceViolation, convertPrice, openPriceEdit,
    clearNegotiatedPrice,
    discountValue, setDiscountValue, formatDiscountValue, discountType, setDiscountType,
    hasTrulyMissingRates, hasLoadingRates, isActivitiesCheckout, t,
    setDynamicUnitModal, setExactQuantity, unitRegistry,
    showOrderFreeBonus, onOpenFreeBonusEditor
}: MobileCartProps) {
    const reservationGuard = useStockDemandGuard(workspaceId, cart.filter(item => !item.is_service && item.storageId && ![ACTIVITIES_VIRTUAL_STORAGE_ID, SERVICES_VIRTUAL_STORAGE_ID].includes(item.storageId)).map(item => ({ productId: item.product_id, storageId: item.storageId!, quantity: getCartInventoryQuantity(item) })))
    const [isExpanded, setIsExpanded] = useState(false)
    const [isDragging, setIsDragging] = useState(false)
    const [startY, setStartY] = useState<number | null>(null)
    const [currentY, setCurrentY] = useState(0)
    const [mobileInputBuffer, setMobileInputBuffer] = useState<Record<string, string>>({})
    const panelRef = useRef<HTMLDivElement>(null)
    const scrollContainerRef = useRef<HTMLDivElement>(null)
    const [canScrollUp, setCanScrollUp] = useState(false)
    const [canScrollDown, setCanScrollDown] = useState(false)

    const checkScroll = useCallback(() => {
        if (!scrollContainerRef.current) return
        const { scrollTop, scrollHeight, clientHeight } = scrollContainerRef.current
        setCanScrollUp(scrollTop > 10)
        setCanScrollDown(scrollTop + clientHeight < scrollHeight - 10)
    }, [])

    useEffect(() => {
        const container = scrollContainerRef.current
        if (!container) return

        const handleScroll = () => checkScroll()
        container.addEventListener('scroll', handleScroll)

        const observer = new ResizeObserver(() => checkScroll())
        observer.observe(container)

        // Initial and on cart change
        checkScroll()

        return () => {
            container.removeEventListener('scroll', handleScroll)
            observer.disconnect()
        }
    }, [cart.length, checkScroll])

    const handleTouchStart = (e: React.TouchEvent) => {
        setStartY(e.touches[0].clientY)
        setIsDragging(true)
    }

    const handleTouchMove = (e: React.TouchEvent) => {
        if (startY === null) return
        const touchY = e.touches[0].clientY
        let deltaY = touchY - startY

        // Rubber-banding logic
        if (isExpanded) {
            // Dragging down is normal, dragging up rubber-bands
            if (deltaY < 0) deltaY = deltaY * 0.2
            setCurrentY(deltaY)
        } else {
            // Dragging up is normal, dragging down rubber-bands
            if (deltaY > 0) deltaY = deltaY * 0.2
            setCurrentY(deltaY)
        }
    }

    const handleTouchEnd = () => {
        // Snap threshold: 60px
        if (Math.abs(currentY) > 60) {
            if (isExpanded && currentY > 0) setIsExpanded(false)
            else if (!isExpanded && currentY < 0) setIsExpanded(true)
        }
        setIsDragging(false)
        setStartY(null)
        setCurrentY(0)
    }

    const collapsedHeight = 120
    // Derive progress (0 = collapsed, 1 = expanded)
    // We use a 100px "active zone" for the cross-fade
    const progress = isDragging
        ? Math.min(1, Math.max(0, isExpanded ? 1 - (currentY / 100) : (-currentY / 100)))
        : isExpanded ? 1 : 0

    return (
        <div className="flex flex-col h-full animate-in fade-in slide-in-from-left-4 duration-300 relative overflow-hidden overscroll-none">
            {/* Scroll Indicators (Mobile) */}
            {isExpanded && canScrollUp && (
                <div className="absolute top-2 left-1/2 -translate-x-1/2 z-10 bg-background/80 backdrop-blur-sm p-1.5 rounded-full border border-border shadow-sm animate-bounce pointer-events-none">
                    <ChevronUp className="w-4 h-4 text-primary" />
                </div>
            )}
            {isExpanded && canScrollDown && (
                <div className="absolute bottom-40 left-1/2 -translate-x-1/2 z-10 bg-background/80 backdrop-blur-sm p-1.5 rounded-full border border-border shadow-sm animate-bounce pointer-events-none">
                    <ChevronDown className="w-4 h-4 text-primary" />
                </div>
            )}

            <div
                ref={scrollContainerRef}
                className={cn(
                    "flex-1 overflow-y-auto p-4 space-y-4 transition-all duration-300 overscroll-contain relative",
                    "pb-40 text-sm" // Increased padding to clear the 120px fixed checkout bar
                )}
            >

                {cart.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-20 opacity-30 gap-4">
                        <ShoppingCart className="w-20 h-20" />
                        <p className="font-bold text-lg">{t('pos.emptyCart')}</p>
                    </div>
                ) : (
                    cart.map((item) => {
                        const product = products.find((candidate) => (
                            candidate.id === item.product_id
                            && (!item.storageId || candidate.storageId === item.storageId)
                        ))
                        const sourceCurrency = (item.effective_currency ?? product?.currency ?? 'usd') as CurrencyCode
                        const originalCurrency = getPosCartItemCurrency(item, sourceCurrency)
                        const settlementCurr = settlementCurrency as CurrencyCode
                        const unitPrice = getCartEffectivePrice(item)
                        const convertedUnitPrice = convertPrice(unitPrice, originalCurrency, settlementCurr)
                        const isExchanged = originalCurrency !== settlementCurr
                        const hasDiscount = hasAutomaticDiscount(item)
                        const hasPriceCurrencyOverride = !!item.price_currency_override
                        const hasModifiedPrice = item.negotiated_price !== undefined || hasDiscount || hasPriceCurrencyOverride
                        const minimumViolation = getCartMinimumPriceViolation(item)
                        const itemKey = getCartItemKey(item)

                        return (
                            <div
                                key={itemKey}
                                className={cn(
                                    'flex gap-4 bg-card p-4 rounded-[2rem] border border-border shadow-sm group',
                                    minimumViolation && 'border-destructive bg-destructive/5 ring-1 ring-destructive/25'
                                )}
                            >
                                <div className="w-20 h-20 bg-muted/30 rounded-2xl overflow-hidden shrink-0">
                                    <ProductImage
                                        url={item.imageUrl}
                                        name={item.name}
                                        getDisplayImageUrl={getDisplayImageUrl}
                                        className="w-full h-full"
                                        fallbackIcon={<Zap className="w-8 h-8 opacity-10" />}
                                    />
                                </div>
                                <div className="flex-1 min-w-0 flex flex-col justify-between py-0.5">
                                    <div className="flex justify-between items-start gap-2">
                                        <div className="flex flex-col min-w-0 flex-1">
                                            <div className="flex items-center justify-between gap-2">
                                                <div className="min-w-0 flex-1">
                                                    <h3 className="font-bold text-sm truncate"><bdi>{formatPosServiceName(item.name, item.is_service ? item.service_name_suffix : undefined)}</bdi></h3>
                                                    {!item.is_service && <StockReservationInfo workspaceId={workspaceId} productId={item.product_id} storageId={item.storageId} required={reservationGuard.requiredByPosition.get(`${item.product_id}:${item.storageId}`)} sellingUnit={{ unitCode: item.selling_unit_name_snapshot || item.unit, baseUnitCode: item.base_unit_code, factor: item.unit_factor, isDynamic: unitRegistry.isDynamicUnit(item.unit) }} hideWhenUnreserved />}
                                                    {showCartStorageLabels && (
                                                        <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] font-medium text-muted-foreground">
                                                            <Warehouse className="h-3 w-3 shrink-0" />
                                                            <span className="truncate">{getCartStorageName(item.storageId || fallbackStorageId)}</span>
                                                        </div>
                                                    )}
                                                    {item.stock_source_type && (
                                                        <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] font-semibold text-sky-700 dark:text-sky-300">
                                                            {item.stock_source_type === 'batch'
                                                                ? <Boxes className="h-3 w-3 shrink-0" />
                                                                : <Package className="h-3 w-3 shrink-0" />}
                                                            <span className="truncate">
                                                                {item.stock_source_type === 'batch'
                                                                    ? t('pos.stockSource.batch', { batch: item.stock_source_batch_number ?? '' })
                                                                    : t('pos.stockSource.regular')}
                                                            </span>
                                                            {item.stock_source_type === 'batch' && item.stock_source_expiry_date && (
                                                                <span className="shrink-0 text-muted-foreground">
                                                                    {t('pos.stockSource.expiry', { date: item.stock_source_expiry_date })}
                                                                </span>
                                                            )}
                                                        </div>
                                                    )}
                                                </div>
                                                <div className="text-primary font-black text-sm whitespace-nowrap flex items-center gap-1">
                                                    {formatCurrency(convertedUnitPrice * item.quantity, settlementCurr, features.iqd_display_preference)}
                                                    <button
                                                        onClick={() => openPriceEdit(item)}
                                                        className={cn(
                                                            'p-1.5 rounded-lg bg-primary/10 text-primary border transition-colors',
                                                            item.note?.trim()
                                                                ? 'border-primary ring-2 ring-primary/20'
                                                                : 'border-primary/20'
                                                        )}
                                                    >
                                                        <Pencil className="w-3.5 h-3.5" />
                                                    </button>
                                                    {unitRegistry.isDynamicUnit(item.unit) && (
                                                        <button
                                                            onClick={() => {
                                                                if (unitRegistry.isDynamicUnit(item.unit)) {
                                                                    setDynamicUnitModal({ type: item.unit, itemKey })
                                                                }
                                                            }}
                                                            className="p-1.5 rounded-lg bg-primary/10 text-primary border border-primary/20 transition-colors"
                                                            title={getDynamicUnitAdjustmentLabel(t, item.unit, unitRegistry.dynamicCodes)}
                                                        >
                                                            {unitRegistry.getUnitIcon(item.unit, 'w-3.5 h-3.5')}
                                                        </button>
                                                    )}
                                                </div>
                                            </div>

                                            <div className="text-[10px] space-y-0.5 mt-1">
                                                <div className={cn(
                                                    "text-muted-foreground transition-all duration-300",
                                                    hasModifiedPrice ? "line-through opacity-50" : ""
                                                )}>
                                                    <PosCartPriceQuantity
                                                        quantity={item.quantity}
                                                        unitLabel={t(`products.units.${item.unit}`, { defaultValue: item.unit ?? '' }).toUpperCase()}
                                                        priceLabel={formatCurrency(item.price, sourceCurrency, features.iqd_display_preference)}
                                                    />
                                                </div>

                                                {hasModifiedPrice && (
                                                    <div className="text-emerald-500 font-bold flex items-center gap-1 animate-in slide-in-from-left-2 duration-300">
                                                        <PosCartPriceQuantity
                                                            quantity={item.quantity}
                                                            unitLabel={t(`products.units.${item.unit}`, { defaultValue: item.unit ?? '' }).toUpperCase()}
                                                            priceLabel={formatCurrency(unitPrice, originalCurrency, features.iqd_display_preference)}
                                                        />
                                                        <button
                                                            onClick={() => clearNegotiatedPrice(item)}
                                                            className="p-0.5 rounded-full hover:bg-destructive/10 text-destructive transition-colors"
                                                        >
                                                            <X className="w-2.5 h-2.5" />
                                                        </button>
                                                    </div>
                                                )}

                                                {isExchanged && (
                                                    <div className="text-primary/40 font-medium">
                                                        ≈ {formatCurrency(convertedUnitPrice, settlementCurr, features.iqd_display_preference)} each
                                                    </div>
                                                )}
                                                {minimumViolation && (
                                                    <p role="alert" className="mt-1 text-[11px] font-semibold text-destructive">
                                                            {minimumViolation.currencyUnavailable
                                                                ? t('products.minimumSellingPrice.currencyUnavailable', { productName: minimumViolation.product.name })
                                                                : t('products.minimumSellingPrice.staffViolation', {
                                                                    productName: minimumViolation.product.name,
                                                                    minimumPrice: formatCurrency(minimumViolation.minimumSellingPrice, minimumViolation.currency, features.iqd_display_preference)
                                                                })}
                                                    </p>
                                                )}
                                            </div>
                                        </div>
                                        <button
                                            onClick={() => removeFromCart(itemKey)}
                                            className="p-2 -me-1 bg-destructive/10 text-destructive border border-destructive/20 rounded-xl transition-colors shrink-0"
                                        >
                                            <Trash2 className="w-4 h-4" />
                                        </button>
                                    </div>

                                    <div className="flex justify-end items-center gap-2 mt-2">
                                        {showOrderFreeBonus && (
                                            <PosFreeBonusButton
                                                item={item}
                                                t={t}
                                                onClick={() => onOpenFreeBonusEditor(item)}
                                            />
                                        )}
                                        {isService(product) || unitRegistry.isDynamicUnit(item.unit) ? (
                                            <div className="flex items-center gap-2 bg-muted/50 rounded-xl p-1.5 border border-border/50">
                                                <Input
                                                    type="text"
                                                    inputMode="decimal"
                                                    value={mobileInputBuffer[itemKey] ?? String(item.quantity)}
                                                    onChange={(e) => {
                                                        const raw = e.target.value
                                                        setMobileInputBuffer((prev) => ({ ...prev, [itemKey]: raw }))
                                                        const parsed = parseFloat(raw)
                                                        if (!isNaN(parsed) && parsed > 0) {
                                                            setExactQuantity(itemKey, parsed)
                                                        }
                                                    }}
                                                    onBlur={() => {
                                                        const raw = mobileInputBuffer[itemKey]
                                                        if (raw !== undefined) {
                                                            const parsed = parseFloat(raw)
                                                            if (!isNaN(parsed) && parsed === 0) {
                                                                setExactQuantity(itemKey, 0)
                                                            }
                                                        }
                                                        setMobileInputBuffer((prev) => {
                                                            const { [itemKey]: _, ...rest } = prev
                                                            return rest
                                                        })
                                                    }}
                                                    className="h-8 w-16 text-xs text-center rounded-lg border-border/50 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                                />
                                                <span className="text-[10px] font-bold opacity-50 uppercase tracking-tighter pr-1">{t(`products.units.${item.unit}`, item.unit)}</span>
                                            </div>
                                        ) : (
                                            <div className="flex items-center gap-3 bg-muted/50 rounded-xl p-0.5 border border-border/50 h-fit">
                                                <MobileCatalogQuantityButton
                                                    ariaLabel={t('pos.removeOne')}
                                                    className="h-6 w-6 rounded-lg p-1.5"
                                                    onAdjust={() => updateQuantity(itemKey, -1)}
                                                >
                                                    <Minus className="w-3 h-3" />
                                                </MobileCatalogQuantityButton>
                                                <span className="flex flex-col items-center justify-center min-w-[2.5rem] leading-none py-1">
                                                    <span className="text-sm font-black">{item.quantity}</span>
                                                    <span className="text-[8px] font-bold opacity-50 uppercase tracking-tighter">{t(`products.units.${item.unit}`, item.unit)}</span>
                                                </span>
                                                <MobileCatalogQuantityButton
                                                    ariaLabel={t('pos.addOne')}
                                                    className="h-6 w-6 rounded-lg p-1.5 text-primary"
                                                    disabled={item.quantity >= item.max_stock}
                                                    onAdjust={() => updateQuantity(itemKey, 1)}
                                                >
                                                    <Plus className="w-3 h-3" />
                                                </MobileCatalogQuantityButton>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>
                        )
                    })
                )}
            </div>

            {/* Collapsible Bottom Panel */}
            <div
                ref={panelRef}
                className={cn(
                    "pos-mobile-cart-sheet absolute bottom-0 left-0 right-0 bg-card border-t border-border shadow-[0_-10px_40px_rgba(0,0,0,0.1)] z-40 transition-all duration-500 ease-in-out px-6 pt-2 overscroll-none touch-none flex flex-col",
                    isExpanded ? "rounded-t-[2.5rem]" : "rounded-t-[2rem]",
                    isDragging && "duration-0 transition-none will-change-transform"
                )}
                style={{
                    transform: isDragging
                        ? `translateY(calc(${isExpanded ? '0px' : `var(--pos-mobile-cart-sheet-height) - ${collapsedHeight}px`} + ${currentY}px))`
                        : isExpanded ? 'none' : `translateY(calc(var(--pos-mobile-cart-sheet-height) - ${collapsedHeight}px))`
                }}
            >

                {/* Drag Handle - Larger touch area */}
                <div
                    className="flex flex-col items-center gap-1.5 cursor-grab active:cursor-grabbing py-4 -mt-3 group touch-none"
                    onTouchStart={handleTouchStart}
                    onTouchMove={handleTouchMove}
                    onTouchEnd={handleTouchEnd}
                    onClick={() => setIsExpanded(!isExpanded)}
                >
                    <div className="w-12 h-1.5 bg-muted-foreground/20 rounded-full group-hover:bg-primary/30 transition-colors" />
                </div>

                {/* Collapsed/Header View - touch-none to prevent background scroll */}
                <div className="flex items-center justify-between py-2 touch-none">
                    <div className="flex flex-col cursor-pointer" onClick={() => setIsExpanded(true)}>
                        <div className="flex items-baseline gap-1.5">
                            <span className="text-2xl font-black text-primary">
                                {formatCurrency(totalAmount, settlementCurrency, features.iqd_display_preference)}
                            </span>
                            <span className="text-[10px] font-bold text-muted-foreground uppercase">{settlementCurrency}</span>
                        </div>
                        <span className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider -mt-1">
                            {cart.length} {cart.length === 1 ? t('common.item') : t('common.items')} • {t(`pos.${paymentType}`)}
                        </span>
                    </div>

                    <div
                        className="transition-opacity duration-300"
                        style={{
                            opacity: Math.max(0, 1 - progress * 2), // Fade out faster
                            pointerEvents: progress > 0.3 ? 'none' : 'auto'
                        }}
                    >
                        <div className="flex items-center gap-2">
                            {canPreprintReceipt && (
                                <Button
                                    variant="outline"
                                    size="icon"
                                    className="h-12 w-12 rounded-2xl border-2 hover:bg-primary/5 hover:text-primary transition-all group flex-none"
                                    onClick={(event) => {
                                        event.stopPropagation()
                                        void handlePreprintReceipt()
                                    }}
                                    disabled={cart.length === 0 || isLoading || isPreprinting || isLoadingPreprintTemplate}
                                    title={t('pos.preprintReceipt', { defaultValue: 'Pre-print receipt' })}
                                    aria-label={t('pos.preprintReceipt', { defaultValue: 'Pre-print receipt' })}
                                >
                                    {isPreprinting || isLoadingPreprintTemplate
                                        ? <Loader2 className="w-5 h-5 animate-spin" />
                                        : <Receipt className="w-5 h-5 group-hover:scale-110 transition-transform" />}
                                </Button>
                            )}
                            <StockDemandNotice workspaceId={workspaceId} guard={reservationGuard} />
                            <Button
                                className="h-12 px-6 rounded-2xl font-black shadow-lg shadow-primary/20 active:scale-95 transition-all text-primary-foreground"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    handleCheckout();
                                }}
                                disabled={cart.length === 0 || cart.some(shouldRemovePosCartItem) || isLoading || hasTrulyMissingRates || hasMinimumSellingPriceViolation || (paymentType !== 'order' && reservationGuard.blocked)}
                            >
                                {isLoading ? <Loader2 className="animate-spin w-5 h-5" /> : (
                                    <div className="flex items-center gap-2">
                                        {paymentType === 'order' ? (
                                            <ClipboardCheck className="w-5 h-5" />
                                        ) : paymentType === 'digital' ? (
                                            <Zap className="w-5 h-5" />
                                        ) : paymentType === 'loan' ? (
                                            <Coins className="w-5 h-5" />
                                        ) : (
                                            <Banknote className="w-5 h-5" />
                                        )}
                                        <span>
                                            {paymentType === 'order'
                                                ? t('orders.actions.order', { defaultValue: 'Order' })
                                                : paymentType === 'digital'
                                                ? t('pos.digitalCheckout') || 'Digital Checkout'
                                                : paymentType === 'loan'
                                                    ? t('pos.processLoan') || 'Process Loan'
                                                    : t('pos.checkout') || 'Checkout'}
                                        </span>
                                        <ChevronRight className="w-4 h-4" />
                                    </div>
                                )}
                            </Button>
                        </div>
                    </div>
                </div>

                {/* Expanded Content View - Scrollable area */}
                <div
                    className={cn(
                        "flex-1 overflow-y-auto overscroll-contain touch-auto mt-4 transition-all duration-300",
                        !isDragging && !isExpanded && "pointer-events-none"
                    )}
                    style={{
                        opacity: progress,
                        transform: `translateY(${(1 - progress) * 20}px)` // Subtle slide up
                    }}
                >
                    <div className="space-y-6 pb-8">
                        {/* Payment Method Toggle */}
                        <div className="flex bg-muted p-1 rounded-2xl gap-1">
                            <button
                                onClick={() => {
                                    setPaymentType('cash')
                                    setPaymentAccount(paymentAccount?.accountType === 'cash_drawer' ? paymentAccount : null)
                                }}
                                disabled={isOrderPaymentLocked}
                                title={isOrderPaymentLocked ? t('pos.freeBonusOrderOnly') : undefined}
                                className={cn(
                                    "flex-1 py-3.5 rounded-xl text-sm font-bold flex items-center justify-center gap-2 transition-all border",
                                    isOrderPaymentLocked && "cursor-not-allowed opacity-45",
                                    paymentType === 'cash'
                                        ? "bg-emerald-100 text-emerald-900 shadow-lg border-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-800"
                                        : "bg-emerald-50/30 text-emerald-700 border-emerald-100/30 dark:bg-emerald-500/5 dark:text-emerald-400 dark:border-emerald-500/10"
                                )}
                            >
                                <Banknote className={cn("w-4 h-4 transition-colors", paymentType === 'cash' ? "text-emerald-600 dark:text-emerald-400" : "text-emerald-600/80")} /> {t('pos.cash') || 'Cash'}
                            </button>
                            {quickOrderEnabled && !isActivitiesCheckout ? <button
                                onClick={() => setPaymentType('order')}
                                className={cn(
                                    "flex-1 py-3.5 rounded-xl text-sm font-bold flex items-center justify-center gap-2 transition-all border",
                                    paymentType === 'order'
                                        ? "bg-violet-100 text-violet-900 shadow-lg border-violet-200 dark:bg-violet-900/40 dark:text-violet-300 dark:border-violet-800"
                                        : "bg-violet-50/30 text-violet-700 border-violet-100/30 dark:bg-violet-500/5 dark:text-violet-400 dark:border-violet-500/10"
                                )}
                            >
                                <ClipboardCheck className={cn("w-4 h-4 transition-colors", paymentType === 'order' ? "text-violet-600 dark:text-violet-400" : "text-violet-600/80")} /> {t('orders.actions.order', { defaultValue: 'Order' })}
                            </button> : null}
                            <button
                                onClick={() => {
                                    setPaymentType('digital')
                                    setDigitalProvider(digitalProvider)
                                }}
                                disabled={isOrderPaymentLocked}
                                title={isOrderPaymentLocked ? t('pos.freeBonusOrderOnly') : undefined}
                                className={cn(
                                    "flex-1 py-3.5 rounded-xl text-sm font-bold flex items-center justify-center gap-2 transition-all border",
                                    isOrderPaymentLocked && "cursor-not-allowed opacity-45",
                                    paymentType === 'digital'
                                        ? "bg-blue-100 text-blue-900 shadow-lg border-blue-200 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-800"
                                        : "bg-blue-50/30 text-blue-700 border-blue-100/30 dark:bg-blue-500/5 dark:text-blue-400 dark:border-blue-500/10"
                                )}
                            >
                                <Zap className={cn("w-4 h-4 transition-colors", paymentType === 'digital' ? "text-blue-600 dark:text-blue-400" : "text-blue-600/80")} /> {t('pos.digital') || 'Digital'}
                            </button>
                            {shouldShowPosLoanPaymentOption(paymentType, isActivitiesCheckout) && <button
                                onClick={() => {
                                    if (!isOrderPaymentLocked) setPaymentType('loan')
                                }}
                                disabled={isOrderPaymentLocked}
                                title={isOrderPaymentLocked ? t('pos.freeBonusOrderOnly') : undefined}
                                className={cn(
                                    "flex-1 py-3.5 rounded-xl text-sm font-bold flex items-center justify-center gap-2 transition-all border",
                                    isOrderPaymentLocked
                                        ? "cursor-not-allowed border-border bg-muted text-muted-foreground opacity-80"
                                        : paymentType === 'loan'
                                        ? "bg-rose-100 text-rose-900 shadow-lg border-rose-200 dark:bg-rose-900/40 dark:text-rose-300 dark:border-rose-800"
                                        : "bg-rose-50/30 text-rose-700 border-rose-100/30 dark:bg-rose-500/5 dark:text-rose-400 dark:border-rose-500/10"
                                )}
                            >
                                <Coins className={cn("w-4 h-4 transition-colors", paymentType === 'loan' ? "text-rose-600 dark:text-rose-400" : "text-rose-600/80")} /> {t('pos.loan') || 'Loan'}
                            </button>}
                        </div>

                        {/* Digital Provider Sub-toggle */}
                        {paymentType === 'digital' && (
                            <div className="flex justify-center gap-3 animate-in zoom-in duration-200">
                                {['fib', 'qicard', 'zaincash', 'fastpay'].map((provider) => (
                                    <button
                                        key={provider}
                                        onClick={() => setDigitalProvider(provider as 'fib' | 'qicard' | 'zaincash' | 'fastpay')}
                                        className={cn(
                                            "p-1 rounded-xl transition-all border-2",
                                            digitalProvider === provider ? "border-primary scale-110 shadow-lg" : "border-transparent opacity-40 grayscale"
                                        )}
                                    >
                                        <img
                                            src={`./icons/${provider === 'fib' ? 'fib.svg' : provider === 'qicard' ? 'qi.svg' : provider === 'zaincash' ? 'zain.svg' : 'fastpay.svg'}`}
                                            className="w-10 h-10 rounded-lg object-contain"
                                        />
                                    </button>
                                ))}
                            </div>
                        )}

                        {paymentType !== 'loan' && paymentType !== 'order' ? (
                            <PaymentAccountSelector
                                workspaceId={workspaceId}
                                value={paymentAccount?.id ?? null}
                                onValueChange={setPaymentAccount}
                                disabled={isLoading}
                                cashDrawerOnly={paymentType === 'cash'}
                            />
                        ) : null}

                        {/* Total Discount Input - Mobile Optimized */}
                        <div className="flex flex-col gap-3">
                            <label className="text-xs font-bold text-muted-foreground uppercase tracking-wider ml-1">{t('pos.totalDiscount')}</label>
                            <div className="flex items-center gap-3 bg-muted/30 p-2 rounded-2xl border border-border/50 transition-all focus-within:border-primary/50 focus-within:bg-background">
                                <div className="flex-1 relative">
                                    <Input
                                        type="text"
                                        inputMode="decimal"
                                        onChange={(e) => setDiscountValue(e.target.value)}
                                        onFocus={(e) => e.target.select()}
                                        value={formatDiscountValue(discountValue)}
                                        className="h-12 bg-transparent border-none shadow-none focus-visible:ring-0 text-lg font-black placeholder:text-muted-foreground/40"
                                        placeholder="0"
                                    />
                                </div>
                                <div className="flex bg-muted p-1 rounded-xl gap-1 border border-border/10">
                                    <button
                                        onClick={() => setDiscountType('percent')}
                                        className={cn(
                                            "w-12 h-10 rounded-lg flex items-center justify-center text-sm font-black transition-all duration-200",
                                            discountType === 'percent'
                                                ? "bg-background text-foreground shadow-sm ring-1 ring-black/5"
                                                : "text-muted-foreground/40 hover:text-muted-foreground"
                                        )}
                                    >
                                        %
                                    </button>
                                    <button
                                        onClick={() => setDiscountType('amount')}
                                        className={cn(
                                            "w-12 h-10 rounded-lg flex items-center justify-center text-sm font-black transition-all duration-200",
                                            discountType === 'amount'
                                                ? "bg-background text-foreground shadow-sm ring-1 ring-black/5"
                                                : "text-muted-foreground/40 hover:text-muted-foreground"
                                        )}
                                    >
                                        $
                                    </button>
                                </div>
                            </div>
                            {hasTrulyMissingRates ? (
                                <div className="mx-1 text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-xl px-3 py-2.5 flex items-center gap-2 animate-in fade-in duration-300">
                                    <RefreshCw className="w-3.5 h-3.5 flex-shrink-0" />
                                    <span>Exchange rates unavailable. Check your connection or set manual rates.</span>
                                </div>
                            ) : hasLoadingRates && (
                                <div className="mx-1 text-xs text-amber-500 bg-amber-500/10 border border-amber-500/20 rounded-xl px-3 py-2.5 flex items-center gap-2 animate-in fade-in duration-300">
                                    <RefreshCw className="w-3.5 h-3.5 flex-shrink-0 animate-spin" />
                                    <span>Refreshing rates... You can still checkout.</span>
                                </div>
                            )}

                            <div className="space-y-3">
                                <div className="flex justify-between items-center text-muted-foreground text-sm font-medium">
                                    <span>{t('pos.subtotal')}</span>
                                    <span>{formatCurrency(totalAmount, settlementCurrency, features.iqd_display_preference)}</span>
                                </div>
                                <div className="flex justify-between items-center pt-2 border-t border-border/50">
                                    <span className="font-bold text-lg text-foreground">{t('pos.total')}</span>
                                    <div className="flex flex-col items-end">
                                        <span className="font-black text-2xl text-primary leading-none">
                                            {formatCurrency(totalAmount, settlementCurrency, features.iqd_display_preference)}
                                        </span>
                                        <span className="text-[10px] uppercase font-bold text-primary/40 tracking-widest mt-1">{settlementCurrency}</span>
                                    </div>
                                </div>
                            </div>

                            <div className="space-y-2 pt-2">
                                <StockDemandNotice workspaceId={workspaceId} guard={reservationGuard} />
                                <div className="flex min-w-0 items-center gap-2">
                                    <Button
                                        className="flex-[4] h-14 rounded-2xl text-lg font-black shadow-xl shadow-primary/20 active:scale-95 transition-all text-primary-foreground"
                                        onClick={() => handleCheckout()}
                                    disabled={cart.length === 0 || cart.some(shouldRemovePosCartItem) || isLoading || hasTrulyMissingRates || hasMinimumSellingPriceViolation || (paymentType !== 'order' && reservationGuard.blocked)}
                                    >
                                        {isLoading ? <Loader2 className="animate-spin w-6 h-6" /> : (
                                            <div className="flex items-center gap-2">
                                                {paymentType === 'order' ? (
                                                    <ClipboardCheck className="w-6 h-6" />
                                                ) : paymentType === 'digital' ? (
                                                    <Zap className="w-6 h-6" />
                                                ) : paymentType === 'loan' ? (
                                                    <Coins className="w-6 h-6" />
                                                ) : (
                                                    <Banknote className="w-6 h-6" />
                                                )}
                                                <span>
                                                    {paymentType === 'order'
                                                        ? t('orders.actions.order', { defaultValue: 'Order' })
                                                        : paymentType === 'digital'
                                                        ? t('pos.digitalCheckout') || 'Digital Checkout'
                                                        : paymentType === 'loan'
                                                            ? t('pos.processLoan') || 'Process Loan'
                                                            : t('pos.checkout') || 'Checkout'}
                                                </span>
                                            </div>
                                        )}
                                    </Button>
                                    {canPreprintReceipt && (
                                        <Button
                                            variant="outline"
                                            className="h-14 w-14 rounded-2xl border-2 hover:bg-primary/5 hover:text-primary transition-all group flex-none px-0"
                                            onClick={handlePreprintReceipt}
                                            disabled={cart.length === 0 || isLoading || isPreprinting || isLoadingPreprintTemplate}
                                            title={t('pos.preprintReceipt', { defaultValue: 'Pre-print receipt' })}
                                            aria-label={t('pos.preprintReceipt', { defaultValue: 'Pre-print receipt' })}
                                        >
                                            {isPreprinting || isLoadingPreprintTemplate
                                                ? <Loader2 className="w-5 h-5 animate-spin" />
                                                : <Receipt className="w-5 h-5 group-hover:scale-110 transition-transform" />}
                                        </Button>
                                    )}
                                    <Button
                                        variant="outline"
                                        className="flex-1 h-14 rounded-2xl border-2 hover:bg-primary/5 hover:text-primary transition-all group px-0"
                                        onClick={handleHoldSale}
                                        disabled={cart.length === 0 || isLoading}
                                    >
                                        <Archive className="w-6 h-6 group-hover:scale-110 transition-transform" />
                                    </Button>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {/* Backdrop for expanded state */}
            {isExpanded && (
                <div
                    className="fixed inset-0 bg-black/20 backdrop-blur-[2px] z-30 animate-in fade-in duration-300"
                    onClick={() => setIsExpanded(false)}
                />
            )}
        </div>
    )
}
