import { usePostalScope, usePostalAction } from '@/postal/usePostalAccess'
import { LoginLandingProbe } from '@/dev/crud-debugger/LoginWorkspaceProbe'
import { useAuth } from '@/auth'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from 'wouter'
import { useTranslation } from 'react-i18next'
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from '@tanstack/react-table'
import {
  ArrowDownLeft,
  ArrowUpRight,
  PackageCheck,
  Plus,
  ScanLine,
  Search,
  Eye,
  Building2,
  MapPin,
  Users,
  Wallet,
  HandCoins,
  Scale,
  Loader2,
  CircleDollarSign,
  FileText,
  QrCode,
  Printer,
  Star,
  Archive,
  RotateCcw,
  Trash2,
  ListChecks,
  X,
  ArrowRight,
  ShieldCheck,
  CircleAlert,
  CheckCircle2,
  LayoutGrid,
  List as ListIcon,
  Phone,
} from 'lucide-react'
import {
  AppDialog,
  AppDialogBody,
  AppDialogContent,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
  Button,
  Input,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  Checkbox,
  Label,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useToast,
} from '@/ui/components'
import { AppPagination } from '@/ui/components/AppPagination'
import { DateRangeFilters } from '@/ui/components/DateRangeFilters'
import { ModulePageFreshness } from '@/ui/components/ModulePageFreshness'
import { WorkspaceAccountCreation } from '@/ui/components/workspace/WorkspaceAccountCreation'
import { CameraBarcodeScannerModal } from '@/ui/components/pos/CameraBarcodeScannerModal'
import { DeleteConfirmationDialog } from '@/ui/components/ui/delete-confirmation-dialog'
import {
  usePaginationState,
  usePaginationBounds,
} from '@/hooks/usePaginationState'
import { useDateRange } from '@/context/DateRangeContext'
import {
  usePostalPage,
  usePostalSummary,
  usePostalLocationCatalog,
  fetchPostalShipmentsForPrint,
  postalSummaryTables,
  postalTables,
  resolvePostalQr,
  getPostalOrganization,
  postalCommand,
  postalBulkAdvanceCommand,
  fetchPostalShipmentTransitionContext,
  refreshPostalRecipientPaymentCache,
  refreshPostalData,
} from '@/local-db/postal'
import type { PostalSummaryInput } from '@/local-db/postal'
import type { PostalShipmentTransitionContext } from '@/local-db/postal'
import { PostalDashboardCards } from '@/postal/PostalDashboardCards'
import { ShipmentArchiveDialog } from '@/postal/ShipmentArchiveDialog'
import { ShipmentRestoreDialog } from '@/postal/ShipmentRestoreDialog'
import { OperationDialog } from '@/postal/OperationDialog'
import { ShipmentAttachmentMosaic } from '@/ui/components/postal/ShipmentAttachmentMosaic'
import type { PostalShipmentAttachment } from '@/local-db/postalAttachments'
import {
  postalStates,
  locationLabel,
  emptyPostalLocationCatalog,
  formatPostalShipmentId,
  parseShipmentQr,
  type PostalShipment,
  type PostalState,
  type PostalBranch,
  type PostalOrganization,
  type PostalCodRecord,
  type PostalTariffOption,
  type PostalTransfer,
} from '@/postal/domain'
import { BranchPicker, PostalLoading, PostalError } from '@/postal/shared'
import { CreateShipmentFlow } from '@/postal/CreateShipmentFlow'
import {
  AddAllGovernoratesDialog,
  BranchDialog,
  OrganizationDialog,
} from '@/postal/ManagementDialogs'
import { getDateRangeBounds } from '@/lib/dateRangeFilters'
import { getPaymentMethodLabel } from '@/lib/paymentMethods'
import type { PaymentMethodOption } from '@/lib/paymentMethods'
import { OrganizationAccountStatement } from '@/postal/OrganizationAccountStatement'
import { canReadPostalStatement } from '@/local-db/postalStatement'
import { CreateOrganizationDialog } from '@/postal/CreateOrganizationDialog'
import { QRBatches } from '@/postal/QRBatches'
import { useWorkspace } from '@/workspace'
import { AutoScanPrinterDialog } from '@/postal/AutoScanPrinterDialog'
import { AddAreasPanel } from '@/postal/AddAreasPanel'
import {
  getPostalAutoScanEnabled,
  getPostalAutoScanPrinter,
  savePostalAutoScanEnabled,
} from '@/postal/autoScanSettings'
import { loadPostalShipmentLabelTemplates } from '@/lib/postalShipmentLabelTemplates'
import {
  findPrimaryPostalShipmentLabelTemplate,
  printPostalLabelToSystemPrinter,
} from '@/postal/printing'
import { createPostalShipmentListTemplatePreview } from '@/postal/ShipmentListPrintTemplate'
import { PrintSelectionModal } from '@/ui/components/PrintSelectionModal'
import { setPrintPreviewEditorSource } from '@/lib/printPreviewEditorStore'
import { printPdfBlob } from '@/services/pdfPrintService'
import {
  printService,
  AutoScanNativePrintingUnavailableError,
  AutoScanPrinterPaperSizeUnsupportedError,
  AutoScanPrinterUnavailableError,
} from '@/services/printService'
import type { StoredCustomTemplateRow } from '@/lib/customTemplates'
import { useWorkspacePermissions } from '@/permissions'
import { loadPostalShipmentSearch, savePostalShipmentSearch } from '@/postal/shipmentSearch'

type PostalShipmentPageRow = PostalShipment & {
  organization_name?: string | null
  arrived_branch_name?: string | null
  attachmentMosaic?: PostalShipmentAttachment[]
}
type Row = PostalShipmentPageRow | PostalBranch | PostalOrganization | PostalCodRecord
type PostalServiceTab = keyof typeof postalTables | 'addAreas'
const SINGLE = ['single'] as const
const postalStatusClasses: Record<PostalState, string> = {
  draft: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  received: 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300',
  in_transit: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300',
  arrived: 'bg-cyan-100 text-cyan-800 dark:bg-cyan-950 dark:text-cyan-300',
  out_for_delivery: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  postponed: 'bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300',
  delivered: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  cancelled: 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300',
}

function formatCodIqd(value: string, language: string, currency: string) {
  return `${new Intl.NumberFormat(language).format(BigInt(value))} ${currency}`
}

const bulkAdvanceTargets: Partial<Record<PostalState, PostalState[]>> = {
  draft: ['received', 'in_transit', 'arrived', 'out_for_delivery', 'postponed', 'delivered'],
  received: ['in_transit', 'arrived', 'out_for_delivery', 'postponed', 'delivered'],
  in_transit: ['arrived', 'out_for_delivery', 'postponed', 'delivered'],
  arrived: ['out_for_delivery', 'postponed', 'delivered'],
  out_for_delivery: ['postponed', 'delivered'],
  postponed: ['out_for_delivery', 'delivered'],
}

type BulkAdvancePlan = {
  shipments: PostalShipmentPageRow[]
  sourceState: PostalState
  targetState: PostalState
  destinationBranch: PostalBranch | null
  printerName: string
}
type BulkAdvanceFailure = {
  shipment: PostalShipment
  lastState: PostalState
  reasonKey: string
}
type BulkAdvanceSummary = {
  targetState: PostalState
  successful: PostalShipment[]
  failed: BulkAdvanceFailure[]
  labelsSubmitted: number
  labelPrintFailures: Array<{ shipment: PostalShipment; reasonKey: string }>
}
type BulkAdvanceProgress = {
  completed: number
  total: number
  currentShipment: string | null
  phase: 'receiving' | 'advancing' | 'printing'
}

function postalLabelPrintErrorKey(error: unknown) {
  if (error instanceof AutoScanPrinterUnavailableError) return 'printerUnavailable'
  if (error instanceof AutoScanPrinterPaperSizeUnsupportedError) return 'paperSizeUnsupported'
  if (error instanceof AutoScanNativePrintingUnavailableError) return 'nativeUnavailable'
  return 'printFailed'
}

function postalBulkErrorKey(error: unknown) {
  const message = error && typeof error === 'object' && 'message' in error
    ? String(error.message)
    : ''
  if (message.includes('stale_shipment')) return 'stale'
  if (message.includes('invalid_transition')) return 'invalidTransition'
  if (message.includes('invalid_tariff') || message.includes('tariff_required')) return 'invalidTariff'
  if (message.includes('branch_unavailable')) return 'failed'
  return 'failed'
}

function bulkTargetNeedsDestination(
  source: PostalState | null,
  target: PostalState | '',
  hasShipmentWithoutAuthorizedTransfer: boolean,
) {
  return (source === 'draft' && (target === 'in_transit' || target === 'arrived')) ||
    (source === 'received' && hasShipmentWithoutAuthorizedTransfer &&
      (target === 'in_transit' || target === 'arrived'))
}

export default function PostalServicePage({ accountStatement = false, qrBatches = false }: { accountStatement?: boolean; qrBatches?: boolean }) {
  const { t, i18n } = useTranslation()
  const scope = usePostalScope()
  const locationCatalogQuery = usePostalLocationCatalog(scope)
  const locationCatalog = locationCatalogQuery.data ?? emptyPostalLocationCatalog
  const { user } = useAuth()
  const [, navigate] = useLocation()
  const { toast } = useToast()
  const { workspaceName, features } = useWorkspace()
  const { permissionKeys } = useWorkspacePermissions()
  const canPrintShipments = !permissionKeys.includes('global.NOprint')
  const shipmentAction = usePostalAction()
  const canAccessAutoScan = user?.role === 'admin'
    || (user?.role === 'staff' && permissionKeys.includes('postService.officeEmployee'))
  const canAutoPrint = canAccessAutoScan && !permissionKeys.includes('global.NOprint')
  const canAutoPrintRef = useRef(canAutoPrint)
  canAutoPrintRef.current = canAutoPrint
  const autoScanContextRef = useRef({
    scope,
    workspaceName,
    language: i18n.language,
    t,
    toast,
    locationCatalog,
  })
  autoScanContextRef.current = { scope, workspaceName, language: i18n.language, t, toast, locationCatalog }
  const [tab, setTab] = useState<PostalServiceTab>('shipments')
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches,
  )
  const [mobileShipmentViewMode, setMobileShipmentViewMode] = useState<'details' | 'grid'>(() => {
    const savedMode = localStorage.getItem('postal_shipments_view_mode_mobile')
    return savedMode === 'details' || savedMode === 'grid' ? savedMode : 'grid'
  })
  const [desktopShipmentViewMode, setDesktopShipmentViewMode] = useState<'details' | 'grid'>(() => {
    const savedMode = localStorage.getItem('postal_shipments_view_mode_desktop')
      ?? localStorage.getItem('postal_shipments_view_mode')
    return savedMode === 'grid' ? 'grid' : 'details'
  })
  const shipmentViewMode = isMobileViewport ? mobileShipmentViewMode : desktopShipmentViewMode
  const setShipmentViewMode = useCallback((mode: 'details' | 'grid') => {
    if (isMobileViewport) setMobileShipmentViewMode(mode)
    else setDesktopShipmentViewMode(mode)
  }, [isMobileViewport])
  const [shipmentPrintOpen, setShipmentPrintOpen] = useState(false)
  const [preparingShipmentPrint, setPreparingShipmentPrint] = useState(false)
  const preparingShipmentPrintRef = useRef(false)
  const searchStorageKey = `${scope.workspaceId}:${scope.userId}`
  const [storedSearch, setStoredSearch] = useState(() => ({
    key: searchStorageKey,
    value: loadPostalShipmentSearch(scope.workspaceId, scope.userId),
  }))
  const search = storedSearch.key === searchStorageKey
    ? storedSearch.value
    : loadPostalShipmentSearch(scope.workspaceId, scope.userId)
  const setSearch = useCallback((value: string) => {
    savePostalShipmentSearch(scope.workspaceId, scope.userId, value)
    setStoredSearch({ key: searchStorageKey, value })
  }, [scope.workspaceId, scope.userId, searchStorageKey])
  const [status, setStatus] = useState('all')
  const [codKind, setCodKind] = useState<
    'all' | 'collection' | 'settlement'
  >('all')
  const [creating, setCreating] = useState(false)
  const [archivesOpen, setArchivesOpen] = useState(false)
  const [archiveTarget, setArchiveTarget] = useState<{
    shipment: PostalShipment
    isArchive: boolean
  } | null>(null)
  const [restoreTarget, setRestoreTarget] = useState<PostalShipment | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<PostalShipment | null>(null)
  const [bulkSelectionMode, setBulkSelectionMode] = useState(false)
  const [bulkShipmentsById, setBulkShipmentsById] = useState<Record<string, PostalShipmentPageRow>>({})
  const [bulkAdvanceOpen, setBulkAdvanceOpen] = useState(false)
  const [bulkTargetState, setBulkTargetState] = useState<PostalState | ''>('')
  const [bulkDestinationBranch, setBulkDestinationBranch] = useState<PostalBranch | null>(null)
  const [bulkPreflightContexts, setBulkPreflightContexts] = useState<Record<string, PostalShipmentTransitionContext>>({})
  const [bulkPreflightLoading, setBulkPreflightLoading] = useState(false)
  const [bulkPrinterChecking, setBulkPrinterChecking] = useState(false)
  const bulkPrinterCheckingRef = useRef(false)
  const [bulkPlan, setBulkPlan] = useState<BulkAdvancePlan | null>(null)
  const [bulkReceiveOpen, setBulkReceiveOpen] = useState(false)
  const [bulkProgressOpen, setBulkProgressOpen] = useState(false)
  const [bulkProgress, setBulkProgress] = useState<BulkAdvanceProgress | null>(null)
  const [bulkSummary, setBulkSummary] = useState<BulkAdvanceSummary | null>(null)
  const bulkRunRef = useRef(false)
  const selectedBulkShipments = Object.values(bulkShipmentsById)
  const selectedBulkState = selectedBulkShipments[0]?.state ?? null
  const setBulkShipmentSelected = useCallback((shipment: PostalShipmentPageRow, selected: boolean) => {
    setBulkPreflightContexts({})
    setBulkShipmentsById((current) => {
      if (selected) {
        const first = Object.values(current)[0]
        if (first && first.state !== shipment.state) return current
        return { ...current, [shipment.id]: shipment }
      }
      const next = { ...current }
      delete next[shipment.id]
      return next
    })
  }, [])
  const bulkNeedsNewTransfer = selectedBulkShipments.some(
    (shipment) => bulkPreflightContexts[shipment.id]?.transfer?.status !== 'authorized',
  )
  const [scanner, setScanner] = useState(false)
  const scannedId = useRef<string | null>(null)
  const [autoScanReceiveShipment, setAutoScanReceiveShipment] = useState<
    PostalShipment | null
  >(null)
  const autoScanReceiveResolveRef = useRef<(() => void) | null>(null)
  const [autoScanEnabled, setAutoScanEnabled] = useState(false)
  const autoScanEnabledRef = useRef(false)
  const [autoScanStarting, setAutoScanStarting] = useState(false)
  const [autoScanPrinter, setAutoScanPrinter] = useState<string | null>(null)
  const autoScanPrinterRef = useRef<string | null>(null)
  const [autoScanPrinterUnavailable, setAutoScanPrinterUnavailable] = useState(false)
  const autoScanPrinterUnavailableRef = useRef(false)
  const [autoScanPrinterDialogOpen, setAutoScanPrinterDialogOpen] = useState(false)
  const resumeAutoScanAfterPrinterSaveRef = useRef(false)
  const autoScanQueueRef = useRef<Promise<void>>(Promise.resolve())
  const labelTemplatesPromiseRef = useRef<Promise<StoredCustomTemplateRow[]> | null>(null)
  const [branch, setBranch] = useState<PostalBranch | 'new' | null>(null)
  const [addAllGovernoratesOpen, setAddAllGovernoratesOpen] = useState(false)
  const [createOrganizationOpen, setCreateOrganizationOpen] = useState(false)
  const [organization, setOrganization] = useState<PostalOrganization | null>(
    null,
  )
  useEffect(() => {
    if (tab === 'shipments') return
    setBulkSelectionMode(false)
    setBulkShipmentsById({})
    setBulkPreflightContexts({})
    setBulkAdvanceOpen(false)
  }, [tab])
  useEffect(() => {
    let current = true
    autoScanEnabledRef.current = false
    setAutoScanEnabled(false)
    autoScanPrinterRef.current = null
    setAutoScanPrinter(null)
    autoScanPrinterUnavailableRef.current = false
    setAutoScanPrinterUnavailable(false)

    void Promise.all([
      getPostalAutoScanPrinter(scope.workspaceId),
      getPostalAutoScanEnabled(scope.workspaceId),
    ]).then(async ([printerName, shouldResume]) => {
      if (!current) return
      autoScanPrinterRef.current = printerName
      setAutoScanPrinter(printerName)
      labelTemplatesPromiseRef.current = loadPostalShipmentLabelTemplates(scope.workspaceId)
        .then((result) => result.failed ? [] : result.templates)

      if (!shouldResume || !printerName || !canAutoPrintRef.current) return

      // Keep scans blocked until the saved printer's current status is known.
      autoScanPrinterUnavailableRef.current = true
      let printerAvailable = false
      try {
        printerAvailable = await printService.isSystemPrinterAvailable(printerName)
      } catch {
        printerAvailable = false
      }
      if (!current) return

      autoScanPrinterUnavailableRef.current = !printerAvailable
      setAutoScanPrinterUnavailable(!printerAvailable)
      autoScanEnabledRef.current = true
      setAutoScanEnabled(true)
      if (!printerAvailable) {
        const { t, toast } = autoScanContextRef.current
        toast({
          title: t('common.error'),
          description: t('postal.autoScan.printerUnavailable'),
          variant: 'destructive',
        })
      }
    }).catch(() => undefined)
    return () => {
      current = false
    }
  }, [scope.workspaceId, canAutoPrint])

  const processAutoScan = useCallback(async (
    raw: string,
    context = autoScanContextRef.current,
    configuredPrinter = autoScanPrinterRef.current,
    templatesPromise = labelTemplatesPromiseRef.current,
  ) => {
    if (!canAutoPrintRef.current) return
    if (autoScanPrinterUnavailableRef.current) return
    const { scope, workspaceName, language, t, toast, locationCatalog } = context
    const qrId = parseShipmentQr(raw.trim())
    if (!qrId) {
      toast({
        title: t('common.error'),
        description: t('postal.autoScan.invalidQr'),
        variant: 'destructive',
      })
      return
    }

    let shipment: PostalShipment
    try {
      shipment = await resolvePostalQr(scope, raw.trim())
    } catch (error) {
      const errorCode = (error as { code?: unknown } | null)?.code
      toast({
        title: t('common.error'),
        description: errorCode === 'PGRST116'
          ? t('postal.autoScan.shipmentNotFound')
          : t('postal.autoScan.lookupFailed'),
        variant: 'destructive',
      })
      return
    }

    if (shipment.state !== 'draft') {
      navigate(`/post-service/shipments/${formatPostalShipmentId(shipment)}`)
      return
    }

    const receiveDialogPromise = new Promise<void>((resolve) => {
      autoScanReceiveResolveRef.current = resolve
      setAutoScanReceiveShipment(shipment)
    })

    try {
      let organization: { name: string; phone: string | null }
      try {
        organization = await getPostalOrganization(scope, shipment.organization_id)
      } catch {
        toast({
          title: t('common.error'),
          description: t('postal.autoScan.lookupFailed'),
          variant: 'destructive',
        })
        return
      }

      const templates = await templatesPromise?.catch(() => []) ?? []
      const primaryTemplate = findPrimaryPostalShipmentLabelTemplate(templates)
      if (!canAutoPrintRef.current) return
      if (autoScanPrinterUnavailableRef.current) return
      const printerName = configuredPrinter
      if (!printerName) {
        toast({
          title: t('common.error'),
          description: t('postal.autoScan.printerRequired'),
          variant: 'destructive',
        })
        return
      }
      const destinationPath = await printPostalLabelToSystemPrinter(
        shipment,
        scope.workspaceId,
        {
          organizationName: organization.name,
          organizationPhoneNumber: organization.phone ?? '',
          workspaceName: workspaceName || 'Atlas',
        },
        language,
        printerName,
        t,
        primaryTemplate,
        locationCatalog,
      )
      if (destinationPath) {
        const shipmentReference = formatPostalShipmentId(shipment)
        console.info('[Auto Scan dev print] status=saved', {
          shipment: shipmentReference,
          destination_path: destinationPath,
        })
        toast({
          title: t('postal.autoScan.devLabelSaved'),
          description: t('postal.autoScan.devLabelSavedDescription', {
            shipment: shipmentReference,
            path: destinationPath,
          }),
        })
        return
      }
      toast({
        title: t('postal.autoScan.labelSubmitted'),
        description: t('postal.autoScan.labelSubmittedDescription', {
          shipment: formatPostalShipmentId(shipment),
          printer: printerName,
        }),
      })
    } catch (error) {
      toast({
        title: t('common.error'),
        description: error instanceof AutoScanPrinterUnavailableError
          ? t('postal.autoScan.printerUnavailable')
          : error instanceof AutoScanPrinterPaperSizeUnsupportedError
            ? t('postal.autoScan.paperSizeUnsupported')
            : error instanceof AutoScanNativePrintingUnavailableError
              ? t('postal.autoScan.nativeUnavailable')
              : t('postal.autoScan.printFailed'),
        variant: 'destructive',
      })
    } finally {
      if (receiveDialogPromise) await receiveDialogPromise
    }
  }, [navigate])

  const enqueueAutoScan = useCallback((raw: string) => {
    if (!autoScanEnabledRef.current) return
    const context = autoScanContextRef.current
    const configuredPrinter = autoScanPrinterRef.current
    const templatesPromise = labelTemplatesPromiseRef.current
    autoScanQueueRef.current = autoScanQueueRef.current
      .then(() => processAutoScan(raw, context, configuredPrinter, templatesPromise))
      .catch(() => undefined)
  }, [processAutoScan])

  useEffect(() => {
    if (canAutoPrint) return
    autoScanEnabledRef.current = false
    setAutoScanEnabled(false)
  }, [canAutoPrint])

  useEffect(() => {
    if (!autoScanEnabled || !autoScanPrinter) return
    let current = true
    let stopWatching: (() => void) | undefined
    autoScanPrinterUnavailableRef.current = false
    setAutoScanPrinterUnavailable(false)
    const reportAvailability = (available: boolean) => {
      if (!current) return
      const unavailable = !available
      if (unavailable && !autoScanPrinterUnavailableRef.current) {
        const { t, toast } = autoScanContextRef.current
        toast({
          title: t('common.error'),
          description: t('postal.autoScan.printerUnavailable'),
          variant: 'destructive',
        })
      }
      autoScanPrinterUnavailableRef.current = unavailable
      setAutoScanPrinterUnavailable(unavailable)
    }
    void printService.watchSystemPrinterStatus(autoScanPrinter, reportAvailability)
      .then((stop) => {
        if (!current) {
          stop()
          return
        }
        stopWatching = stop
      })
      .catch((error) => {
        if (error instanceof AutoScanPrinterUnavailableError) reportAvailability(false)
      })
    return () => {
      current = false
      stopWatching?.()
    }
  }, [autoScanEnabled, autoScanPrinter])

  useEffect(() => {
    if (
      !autoScanEnabled ||
      autoScanPrinterDialogOpen ||
      scanner ||
      autoScanReceiveShipment
    ) return

    let buffer = ''
    let startedAt = 0
    let lastKeyAt = 0
    let largestGap = 0
    let idleTimer: number | undefined
    let lastCompleted: { value: string; at: number } | null = null

    const reset = () => {
      buffer = ''
      startedAt = 0
      lastKeyAt = 0
      largestGap = 0
      if (idleTimer !== undefined) window.clearTimeout(idleTimer)
      idleTimer = undefined
    }
    const finish = (): boolean => {
      const value = buffer.trim()
      const endedAt = lastKeyAt
      const duration = endedAt - startedAt
      const scannerLike = value.length >= 12
        && duration <= Math.max(1800, value.length * 80)
        && largestGap <= 120
      reset()
      if (!scannerLike) return false

      const now = Date.now()
      if (lastCompleted?.value === value && now - lastCompleted.at < 300) return true
      lastCompleted = { value, at: now }
      enqueueAutoScan(value)
      return true
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return
      // Keyboard-wedge scanners and the dev simulator emit Shift as a
      // standalone keydown before characters such as the QR payload's colons.
      // Ignore that modifier event without discarding the buffered scan.
      if (event.key === 'Shift') return
      const target = event.target
      if (target instanceof HTMLElement && (
        target.isContentEditable
        || target.closest('input, textarea, select, [role="textbox"], [role="combobox"]')
      )) {
        reset()
        return
      }

      if (event.key === 'Enter' || event.key === 'Tab') {
        if (buffer && finish()) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }
      if (event.key.length !== 1) {
        reset()
        return
      }

      const now = Date.now()
      const gap = lastKeyAt ? now - lastKeyAt : 0
      if (buffer && gap > 120) reset()
      if (!buffer) startedAt = now
      else largestGap = Math.max(largestGap, gap)
      buffer += event.key
      lastKeyAt = now
      if (idleTimer !== undefined) window.clearTimeout(idleTimer)
      idleTimer = window.setTimeout(finish, 130)
    }

    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      reset()
    }
  }, [autoScanEnabled, autoScanPrinterDialogOpen, scanner, autoScanReceiveShipment, enqueueAutoScan])

  const openAutoScanPrinterDialog = (resumeAfterSave: boolean) => {
    resumeAutoScanAfterPrinterSaveRef.current = resumeAfterSave
    setAutoScanPrinterDialogOpen(true)
  }
  const ensureBulkLabelPrinterReady = async (): Promise<string | null> => {
    if (!canPrintShipments || !canAutoPrint) {
      toast({
        title: t('common.error'),
        description: t('postal.autoScan.printPermissionRequired'),
        variant: 'destructive',
      })
      return null
    }
    let printerName = autoScanPrinterRef.current
    if (!printerName) {
      try {
        printerName = await getPostalAutoScanPrinter(scope.workspaceId)
      } catch {
        printerName = null
      }
      if (printerName) {
        autoScanPrinterRef.current = printerName
        setAutoScanPrinter(printerName)
      }
    }
    if (!printerName) {
      toast({
        title: t('common.error'),
        description: t('postal.autoScan.printerRequired'),
        variant: 'destructive',
      })
      openAutoScanPrinterDialog(false)
      return null
    }
    try {
      if (!await printService.isSystemPrinterAvailable(printerName)) {
        throw new AutoScanPrinterUnavailableError()
      }
      return printerName
    } catch (error) {
      toast({
        title: t('common.error'),
        description: t(`postal.autoScan.${postalLabelPrintErrorKey(error)}`),
        variant: 'destructive',
      })
      openAutoScanPrinterDialog(false)
      return null
    }
  }
  const onAutoScanPrinterDialogOpenChange = (open: boolean) => {
    if (!open) resumeAutoScanAfterPrinterSaveRef.current = false
    setAutoScanPrinterDialogOpen(open)
  }
  const onAutoScanPrinterSaved = async (printerName: string) => {
    autoScanPrinterRef.current = printerName
    setAutoScanPrinter(printerName)
    const resume = resumeAutoScanAfterPrinterSaveRef.current
    resumeAutoScanAfterPrinterSaveRef.current = false
    setAutoScanPrinterDialogOpen(false)
    toast({ title: t('postal.autoScan.printerSaved') })
    if (resume && canAutoPrintRef.current) {
      try {
        await savePostalAutoScanEnabled(scope.workspaceId, true)
      } catch {
        toast({
          title: t('common.error'),
          description: t('postal.autoScan.settingSaveFailed'),
          variant: 'destructive',
        })
        return
      }
      autoScanPrinterUnavailableRef.current = false
      setAutoScanPrinterUnavailable(false)
      autoScanEnabledRef.current = true
      setAutoScanEnabled(true)
      toast({ title: t('postal.autoScan.enabled') })
    }
  }
  const toggleAutoScan = async () => {
    if (autoScanEnabledRef.current) {
      autoScanEnabledRef.current = false
      setAutoScanEnabled(false)
      setAutoScanStarting(true)
      try {
        await savePostalAutoScanEnabled(scope.workspaceId, false)
        toast({ title: t('postal.autoScan.disabled') })
      } catch {
        toast({
          title: t('common.error'),
          description: t('postal.autoScan.settingSaveFailed'),
          variant: 'destructive',
        })
      } finally {
        setAutoScanStarting(false)
      }
      return
    }
    if (!canAutoPrint) {
      toast({
        title: t('common.error'),
        description: t('postal.autoScan.printPermissionRequired'),
        variant: 'destructive',
      })
      return
    }
    if (!autoScanPrinterRef.current) {
      openAutoScanPrinterDialog(true)
      return
    }

    setAutoScanStarting(true)
    try {
      const printers = await printService.listSystemPrinters()
      if (!printers.some((printer) => printer.name === autoScanPrinterRef.current)) {
        toast({
          title: t('common.error'),
          description: t('postal.autoScan.printerUnavailable'),
          variant: 'destructive',
        })
        openAutoScanPrinterDialog(false)
        return
      }
      try {
        await savePostalAutoScanEnabled(scope.workspaceId, true)
      } catch {
        toast({
          title: t('common.error'),
          description: t('postal.autoScan.settingSaveFailed'),
          variant: 'destructive',
        })
        return
      }
      autoScanEnabledRef.current = true
      autoScanPrinterUnavailableRef.current = false
      setAutoScanPrinterUnavailable(false)
      setAutoScanEnabled(true)
      toast({ title: t('postal.autoScan.enabled') })
    } catch {
      openAutoScanPrinterDialog(false)
    } finally {
      setAutoScanStarting(false)
    }
  }
  const { dateRange, customDates } = useDateRange()
  const dates = getDateRangeBounds(dateRange, customDates)
  const pagination = usePaginationState({
    initialPageSize: (() => {
      const saved = Number(localStorage.getItem('postal_page_size'))
      return [20, 50, 100].includes(saved) ? saved : 20
    })(),
    resetOn: [
      tab,
      search,
      status,
      codKind,
      dateRange,
      customDates.start,
      customDates.end,
    ],
    onPageSizeChange: (size) =>
      localStorage.setItem('postal_page_size', String(size)),
  })
  const archivePagination = usePaginationState({
    initialPageSize: 20,
    resetOn: [archivesOpen],
  })
  const query = usePostalPage<Row>({
    ...scope,
    kind: tab === 'addAreas' ? 'shipments' : tab,
    page: pagination.currentPage,
    pageSize: pagination.pageSize,
    search,
    status,
    codKind,
    ...(tab === 'shipments' || tab === 'cod'
      ? { start: dates.start?.toISOString(), end: dates.end?.toISOString() }
      : {}),
  }, !accountStatement && !qrBatches && tab !== 'addAreas')
  const archivedShipmentsQuery = usePostalPage<PostalShipmentPageRow>({
    ...scope,
    kind: 'shipments',
    includeArchived: true,
    page: archivePagination.currentPage,
    pageSize: archivePagination.pageSize,
    search: '',
    status: 'all',
  }, archivesOpen && scope.role === 'admin')
  const archiveBounds = usePaginationBounds({
    ...archivePagination,
    totalCount: archivedShipmentsQuery.data?.total,
    isLoading: archivedShipmentsQuery.isFetching,
    error: archivedShipmentsQuery.error,
  })
  useEffect(() => {
    const mobileViewportQuery = window.matchMedia('(max-width: 767px)')
    const updateViewport = (event: MediaQueryListEvent) => setIsMobileViewport(event.matches)
    mobileViewportQuery.addEventListener('change', updateViewport)
    return () => mobileViewportQuery.removeEventListener('change', updateViewport)
  }, [])
  useEffect(() => {
    localStorage.setItem('postal_shipments_view_mode_mobile', mobileShipmentViewMode)
  }, [mobileShipmentViewMode])
  useEffect(() => {
    localStorage.setItem('postal_shipments_view_mode_desktop', desktopShipmentViewMode)
    localStorage.setItem('postal_shipments_view_mode', desktopShipmentViewMode)
  }, [desktopShipmentViewMode])
  const summary = usePostalSummary(
    {
      ...scope,
      search,
      status,
      start: dates.start?.toISOString(),
      end: dates.end?.toISOString(),
    },
    !accountStatement && !qrBatches && tab === 'shipments',
  )
  const shipmentPrintInput: PostalSummaryInput = {
    ...scope,
    search,
    status,
    start: dates.start?.toISOString(),
    end: dates.end?.toISOString(),
  }
  const prepareShipmentPrint = async () => {
    if (preparingShipmentPrintRef.current || !canPrintShipments) return
    preparingShipmentPrintRef.current = true
    setPreparingShipmentPrint(true)
    try {
      const controller = new AbortController()
      const [summaryResult, locationResult, shipmentPage] = await Promise.all([
        summary.refetch(),
        locationCatalogQuery.refetch(),
        fetchPostalShipmentsForPrint(shipmentPrintInput, controller.signal),
      ])
      if (summaryResult.error || !summaryResult.data) throw summaryResult.error || new Error('postal_summary_unavailable')
      if (shipmentPage.rows.length !== shipmentPage.total) throw new Error('postal_results_incomplete')

      const title = t(scope.role === 'merchant' ? 'postal.myShipments' : 'postal.shipments')
      const templatePreview = createPostalShipmentListTemplatePreview({
        rows: shipmentPage.rows,
        summary: summaryResult.data,
        isAdmin: scope.role === 'admin',
        titleKey: scope.role === 'merchant' ? 'postal.myShipments' : 'postal.shipments',
        status,
        start: shipmentPrintInput.start,
        end: shipmentPrintInput.end,
        generatedAt: new Date().toISOString(),
        locationCatalog: locationResult.data ?? locationCatalog,
      }, workspaceName, i18n.language, features.logo_url)

      setPrintPreviewEditorSource({
        title,
        workspaceId: scope.workspaceId,
        printFormat: 'a4',
        effectiveId: `postal-shipments-${Date.now()}`,
        templatePreview,
        showStandardPdfActions: true,
        onPrint: (blob) => printPdfBlob(blob, { title }),
      })
      setShipmentPrintOpen(false)
      navigate('/print-preview-editor')
    } catch (error) {
      console.error('[PostalServicePage] Could not prepare shipment print:', error)
      toast({
        title: t('postal.shipmentsPrintErrorTitle'),
        description: t('postal.shipmentsPrintFailed'),
        variant: 'destructive',
      })
    } finally {
      preparingShipmentPrintRef.current = false
      setPreparingShipmentPrint(false)
    }
  }
  const executeBulkAdvance = async (
    plan: BulkAdvancePlan,
    receiveInput?: { branch: PostalBranch; tariffs: Record<string, PostalTariffOption | null>; notes: string },
  ) => {
    if (bulkRunRef.current) return
    bulkRunRef.current = true
    const successful: PostalShipment[] = []
    const failed: BulkAdvanceFailure[] = []
    const labelPrintFailures: Array<{ shipment: PostalShipment; reasonKey: string }> = []
    let labelsSubmitted = 0
    const pendingAdvance: Array<{
      selectedShipment: PostalShipmentPageRow
      cursor: { shipment: PostalShipment; transfer?: PostalTransfer }
    }> = []
    setBulkProgress({
      completed: 0,
      total: plan.shipments.length,
      currentShipment: null,
      phase: plan.sourceState === 'draft' ? 'receiving' : 'advancing',
    })
    const recordFailure = async (
      selectedShipment: PostalShipmentPageRow,
      cursor: { shipment: PostalShipment; transfer?: PostalTransfer },
      error: unknown,
    ) => {
      try {
        cursor.shipment = (await fetchPostalShipmentTransitionContext(scope, selectedShipment.id)).shipment
      } catch {
        // Keep the last confirmed shipment snapshot when the status cannot be reloaded.
      }
      failed.push({
        shipment: selectedShipment,
        lastState: cursor.shipment.state,
        reasonKey: postalBulkErrorKey(error),
      })
    }
    const applyStep = async (
      cursor: { shipment: PostalShipment; transfer?: PostalTransfer },
      command: string,
      expectedState: PostalState,
      fields: Record<string, unknown> = {},
    ) => {
      if (cursor.shipment.state !== expectedState) {
        throw new Error('postal_invalid_transition')
      }
      const updatedShipment = await postalBulkAdvanceCommand<PostalShipment>(
        scope,
        command,
        {
          id: cursor.shipment.id,
          revision: cursor.shipment.revision,
          expected_state: cursor.shipment.state,
          ...fields,
        },
        crypto.randomUUID(),
      )
      if (!updatedShipment || typeof updatedShipment.state !== 'string') {
        throw new Error('postal_invalid_result')
      }
      cursor.shipment = updatedShipment
    }
    const advanceRemainder = async (cursor: { shipment: PostalShipment; transfer?: PostalTransfer }) => {
      while (cursor.shipment.state !== plan.targetState) {
        if (cursor.shipment.state === 'received') {
          if (!cursor.transfer) {
            if (plan.targetState !== 'in_transit' && plan.targetState !== 'arrived') {
              await applyStep(cursor, 'out_for_delivery', 'received', { notes: '' })
              continue
            }
            const branchId = plan.destinationBranch?.id
            if (!branchId) throw new Error('postal_invalid_transition')
            await applyStep(cursor, 'authorize_transfer', 'received', { branch_id: branchId })
            cursor.transfer = { status: 'authorized', destination_id: branchId } as PostalTransfer
            continue
          }
          if (cursor.transfer.status !== 'authorized') throw new Error('postal_invalid_transition')
          await applyStep(cursor, 'dispatch', 'received')
          cursor.transfer = { ...cursor.transfer, status: 'dispatched' }
          continue
        }
        if (cursor.shipment.state === 'in_transit') {
          const branchId = cursor.transfer?.destination_id
          if (!branchId || cursor.transfer?.status !== 'dispatched') {
            throw new Error('postal_invalid_transition')
          }
          await applyStep(cursor, 'arrive', 'in_transit', { branch_id: branchId, notes: '' })
          cursor.transfer = { ...cursor.transfer, status: 'arrived' }
          continue
        }
        if (cursor.shipment.state === 'arrived') {
          await applyStep(cursor, 'out_for_delivery', 'arrived', { notes: '' })
          continue
        }
        if (cursor.shipment.state === 'postponed') {
          if (cursor.transfer?.status === 'authorized') {
            await applyStep(cursor, 'dispatch', 'postponed')
            cursor.transfer = { ...cursor.transfer, status: 'dispatched' }
            continue
          }
          await applyStep(cursor, 'out_for_delivery', 'postponed', { notes: '' })
          continue
        }
        if (cursor.shipment.state === 'out_for_delivery') {
          await applyStep(
            cursor,
            plan.targetState === 'postponed' ? 'postpone_delivery' : 'deliver',
            'out_for_delivery',
            { notes: '' },
          )
          continue
        }
        throw new Error('postal_invalid_transition')
      }
      return cursor.shipment
    }
    try {
      if (plan.sourceState === 'draft') {
        for (let index = 0; index < plan.shipments.length; index += 1) {
          const selectedShipment = plan.shipments[index]
          const cursor: { shipment: PostalShipment; transfer?: PostalTransfer } = {
            shipment: selectedShipment,
          }
          setBulkProgress({
            completed: index,
            total: plan.shipments.length,
            currentShipment: formatPostalShipmentId(selectedShipment),
            phase: 'receiving',
          })
          try {
            const context = await fetchPostalShipmentTransitionContext(scope, selectedShipment.id)
            cursor.shipment = context.shipment
            cursor.transfer = context.transfer
            if (cursor.shipment.state !== plan.sourceState) throw new Error('postal_stale_shipment')
            if (!receiveInput) throw new Error('postal_invalid_transition')
            const selectedTariff = receiveInput.tariffs[cursor.shipment.id] ?? null
            await applyStep(cursor, 'receive', 'draft', {
              branch_id: receiveInput.branch.id,
              tariff_size: selectedTariff?.size,
              delivery_fee: selectedTariff?.fee,
              delivery_fee_addon: cursor.shipment.delivery_fee_addon ?? 0,
              notes: receiveInput.notes,
            })
            if (plan.targetState === 'received') successful.push(cursor.shipment)
            else pendingAdvance.push({ selectedShipment, cursor })
          } catch (error) {
            await recordFailure(selectedShipment, cursor, error)
          }
          setBulkProgress({
            completed: index + 1,
            total: plan.shipments.length,
            currentShipment: index + 1 < plan.shipments.length
              ? formatPostalShipmentId(plan.shipments[index + 1])
              : null,
            phase: 'receiving',
          })
        }
      }

      const advancementShipments = plan.sourceState === 'draft'
        ? pendingAdvance
        : plan.shipments.map((selectedShipment) => ({ selectedShipment, cursor: null }))
      for (let index = 0; index < advancementShipments.length; index += 1) {
        const entry = advancementShipments[index]
        const selectedShipment = entry.selectedShipment
        const cursor: { shipment: PostalShipment; transfer?: PostalTransfer } = entry.cursor ?? {
          shipment: selectedShipment,
        }
        setBulkProgress({
          completed: index,
          total: advancementShipments.length,
          currentShipment: formatPostalShipmentId(selectedShipment),
          phase: 'advancing',
        })
        try {
          const context = await fetchPostalShipmentTransitionContext(scope, selectedShipment.id)
          const expectedState = entry.cursor ? 'received' : plan.sourceState
          if (context.shipment.state !== expectedState) throw new Error('postal_stale_shipment')
          cursor.shipment = context.shipment
          cursor.transfer = context.transfer
          successful.push(await advanceRemainder(cursor))
        } catch (error) {
          await recordFailure(selectedShipment, cursor, error)
        }
        setBulkProgress({
          completed: index + 1,
          total: advancementShipments.length,
          currentShipment: index + 1 < advancementShipments.length
            ? formatPostalShipmentId(advancementShipments[index + 1].selectedShipment)
            : null,
          phase: 'advancing',
        })
      }

      if (successful.length > 0) {
        const printContext = autoScanContextRef.current
        setBulkProgress({
          completed: 0,
          total: successful.length,
          currentShipment: formatPostalShipmentId(successful[0]),
          phase: 'printing',
        })
        try {
          let templatesPromise = labelTemplatesPromiseRef.current
          if (!templatesPromise) {
            templatesPromise = loadPostalShipmentLabelTemplates(scope.workspaceId)
              .then((result) => result.failed ? [] : result.templates)
            labelTemplatesPromiseRef.current = templatesPromise
          }
          const templates = await templatesPromise.catch(() => [])
          const primaryTemplate = findPrimaryPostalShipmentLabelTemplate(templates)
          const printSuccessfulShipments = async () => {
            for (let index = 0; index < successful.length; index += 1) {
              const shipment = successful[index]
              setBulkProgress({
                completed: index,
                total: successful.length,
                currentShipment: formatPostalShipmentId(shipment),
                phase: 'printing',
              })
              try {
                const organization = await getPostalOrganization(scope, shipment.organization_id)
                const destinationPath = await printPostalLabelToSystemPrinter(
                  shipment,
                  scope.workspaceId,
                  {
                    organizationName: organization.name,
                    organizationPhoneNumber: organization.phone ?? '',
                    workspaceName: printContext.workspaceName || 'Atlas',
                  },
                  printContext.language,
                  plan.printerName,
                  printContext.t,
                  primaryTemplate,
                  printContext.locationCatalog,
                )
                labelsSubmitted += 1
                if (destinationPath) {
                  console.info('[Bulk shipment label dev print] status=saved', {
                    shipment: formatPostalShipmentId(shipment),
                    destination_path: destinationPath,
                  })
                }
              } catch (error) {
                labelPrintFailures.push({ shipment, reasonKey: postalLabelPrintErrorKey(error) })
              }
              setBulkProgress({
                completed: index + 1,
                total: successful.length,
                currentShipment: index + 1 < successful.length
                  ? formatPostalShipmentId(successful[index + 1])
                  : null,
                phase: 'printing',
              })
            }
          }
          const printJob = autoScanQueueRef.current.then(printSuccessfulShipments)
          autoScanQueueRef.current = printJob.catch(() => undefined)
          await printJob
        } catch {
          for (const shipment of successful) {
            if (!labelPrintFailures.some((failure) => failure.shipment.id === shipment.id)) {
              labelPrintFailures.push({ shipment, reasonKey: 'printFailed' })
            }
          }
        }
      }
    } finally {
      bulkRunRef.current = false
      await refreshPostalRecipientPaymentCache(
        scope,
        [
          ...successful
            .filter((currentShipment) => currentShipment.state === 'delivered')
            .map((currentShipment) => currentShipment.id),
          ...failed
            .filter((failure) => failure.lastState === 'delivered')
            .map((failure) => failure.shipment.id),
        ],
      )
      try {
        await refreshPostalData(scope)
      } catch {
        // The transition calls already invalidate per-step server state;
        // retain the completion summary if the final list refresh is delayed.
      }
      setBulkProgressOpen(false)
      setBulkSummary({
        targetState: plan.targetState,
        successful,
        failed,
        labelsSubmitted,
        labelPrintFailures,
      })
      setBulkShipmentsById({})
      setBulkSelectionMode(false)
      setBulkPlan(null)
      setBulkTargetState('')
      setBulkDestinationBranch(null)
      setBulkPreflightContexts({})
    }
  }
  const openBulkAdvanceDialog = async () => {
    if (bulkPreflightLoading || !selectedBulkShipments.length || !selectedBulkState) return
    setBulkPreflightLoading(true)
    try {
      const fetched: Array<{
        selected: PostalShipmentPageRow
        context: PostalShipmentTransitionContext
      }> = []
      for (let start = 0; start < selectedBulkShipments.length; start += 10) {
        const batch = await Promise.all(selectedBulkShipments.slice(start, start + 10).map(async (shipment) => ({
          selected: shipment,
          context: await fetchPostalShipmentTransitionContext(scope, shipment.id),
        })))
        fetched.push(...batch)
      }
      if (fetched.some(({ context }) => context.shipment.state !== selectedBulkState)) {
        toast({
          title: t('common.error'),
          description: t('postal.errors.stale'),
          variant: 'destructive',
        })
        setBulkSelectionMode(false)
        setBulkShipmentsById({})
        setBulkPreflightContexts({})
        await refreshPostalData(scope)
        return
      }
      setBulkPreflightContexts(Object.fromEntries(
        fetched.map(({ context }) => [context.shipment.id, context]),
      ))
      setBulkShipmentsById(Object.fromEntries(
        fetched.map(({ selected, context }) => [selected.id, {
          ...selected,
          ...context.shipment,
        }]),
      ))
      setBulkTargetState('')
      setBulkDestinationBranch(null)
      setBulkAdvanceOpen(true)
    } catch {
      toast({
        title: t('common.error'),
        description: t('postal.errors.failed'),
        variant: 'destructive',
      })
    } finally {
      setBulkPreflightLoading(false)
    }
  }
  const bounds = usePaginationBounds({
    ...pagination,
    totalCount: query.data?.total,
    isLoading: query.isFetching,
    error: query.error,
  })
  const columns = useMemo<ColumnDef<Row>[]>(() => {
    if (tab === 'addAreas') return []
    if (tab === 'shipments')
      return [
        ...(bulkSelectionMode
          ? [{
              id: 'bulkSelection',
              header: t('postal.bulk.selection'),
              cell: ({ row }) => {
                const shipment = row.original as PostalShipmentPageRow
                const checked = Object.prototype.hasOwnProperty.call(bulkShipmentsById, shipment.id)
                const lockedToDifferentState = selectedBulkState !== null && selectedBulkState !== shipment.state
                return (
                  <Checkbox
                    checked={checked}
                    disabled={(!checked && lockedToDifferentState) || query.isFetching}
                    aria-label={t('postal.bulk.selectShipment', { shipment: formatPostalShipmentId(shipment) })}
                    onCheckedChange={(value) => {
                      setBulkShipmentSelected(shipment, value === true)
                    }}
                  />
                )
              },
            } satisfies ColumnDef<Row>]
          : []),
        {
          id: 'rowNumber',
          header: t('postal.rowNumber'),
          cell: ({ row }) => (
            <span className="tabular-nums text-muted-foreground" dir="ltr">
              {(pagination.currentPage - 1) * pagination.pageSize + row.index + 1}
            </span>
          ),
        },
        {
          id: 'shipmentId',
          header: t('postal.shipmentId'),
          cell: ({ row }) => {
            const shipment = row.original as PostalShipmentPageRow
            return (
              <div className="flex min-w-[11rem] items-center gap-3">
                <ShipmentAttachmentMosaic
                  workspaceId={scope.workspaceId}
                  shipmentId={shipment.id}
                  attachments={shipment.attachmentMosaic ?? []}
                />
                <span className="font-mono" dir="ltr">
                  {formatPostalShipmentId(shipment)}
                </span>
              </div>
            )
          },
        },
        ...(scope.role === 'admin'
          ? [
              {
                id: 'organization',
                header: t('postal.organizationName'),
                cell: ({ row }) => (
                  <span className="inline-flex items-center gap-2 whitespace-nowrap">
                    <Building2 className="h-4 w-4 text-muted-foreground" />
                    {(row.original as PostalShipmentPageRow).organization_name ?? '—'}
                  </span>
                ),
              } satisfies ColumnDef<Row>,
            ]
          : []),
        {
          id: 'recipient',
          header: t('postal.recipient_name'),
          cell: ({ row }) => {
            const s = row.original as PostalShipment
            return (
              <Button
                variant="link"
                className="h-auto p-0 font-semibold"
                onClick={() =>
                  navigate(`/post-service/shipments/${formatPostalShipmentId(s)}`)
                }
              >
                {s.recipient_name}
              </Button>
            )
          },
        },
        {
          accessorKey: 'primary_phone',
          header: t('postal.recipientPhoneNumber'),
          cell: ({ row }) => (
            <bdi className="whitespace-nowrap" dir="ltr">
              {(row.original as PostalShipment).primary_phone}
            </bdi>
          ),
        },
        {
          id: 'status',
          header: t('postal.status'),
          cell: ({ row }) => {
            const shipment = row.original as PostalShipmentPageRow
            const state = shipment.state
            return (
              <span className={`whitespace-nowrap rounded-full px-3 py-1 text-xs font-semibold ${postalStatusClasses[state]}`}>
                {state === 'arrived' && shipment.arrived_branch_name
                  ? t('postal.states.arrivedWithBranch', { branch: shipment.arrived_branch_name })
                  : t(`postal.states.${state}`)}
              </span>
            )
          },
        },
        {
          id: 'destination',
          header: t('postal.destination'),
          cell: ({ row }) => {
            const s = row.original as PostalShipment
            return `${locationLabel(s.governorate, i18n.language, undefined, locationCatalog)} / ${locationLabel(s.area, i18n.language, s.governorate, locationCatalog)}`
          },
        },
        {
          id: 'pieces',
          header: t('postal.piecesColumn'),
          cell: ({ row }) => {
            const pieces = (row.original as PostalShipment).pieces
            return pieces === null ? '—' : pieces.toLocaleString(i18n.language)
          },
        },
        {
          id: 'cod',
          header: t('postal.codAmount'),
          cell: ({ row }) =>
            `${Number((row.original as PostalShipment).cod_amount).toLocaleString(i18n.language)} ${t('postal.iqd')}`,
        },
        {
          id: 'view',
          header: t('postal.view'),
          cell: ({ row }) => {
            const shipment = row.original as PostalShipment
            return (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    navigate(
                      `/post-service/shipments/${formatPostalShipmentId(shipment)}`,
                    )
                  }
                >
                  <Eye className="me-2 h-4 w-4" />
                  {t('postal.view')}
                </Button>
                {scope.role === 'admin' && shipment.state === 'cancelled' && !shipment.is_archive && (
                  <Button
                    variant="outline"
                    size="icon"
                    className="shrink-0"
                    aria-label={t('postal.restoreDraft.action')}
                    title={t('postal.restoreDraft.action')}
                    onClick={() => setRestoreTarget(shipment)}
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden="true" />
                  </Button>
                )}
                {scope.role === 'admin' && shipment.state === 'cancelled' && !shipment.is_archive && (
                  <Button
                    variant="outline"
                    size="icon"
                    className="shrink-0"
                    aria-label={t('postal.archive.archiveAction')}
                    title={t('postal.archive.archiveAction')}
                    onClick={() => setArchiveTarget({ shipment, isArchive: true })}
                  >
                    <Archive className="h-4 w-4" aria-hidden="true" />
                  </Button>
                )}
                {(scope.role === 'admin' || scope.role === 'merchant') &&
                  shipment.state === 'draft' && (
                    <Button
                      variant="destructive"
                      size="icon"
                      className="shrink-0"
                      aria-label={t('postal.deleteDraftAction')}
                      title={t('postal.deleteDraftAction')}
                      disabled={shipmentAction.busy}
                      onClick={() => setDeleteTarget(shipment)}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  )}
              </div>
            )
          },
        },
      ]
    if (tab === 'branches')
      return [
        {
          accessorKey: 'name',
          header: t('postal.branchName'),
          cell: ({ row }) => {
            const branch = row.original as PostalBranch
            return (
              <span className="flex flex-wrap items-center gap-2">
                <span>{branch.name}</span>
                {branch.is_primary && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
                    <Star className="h-3 w-3" />
                    {t('postal.primary')}
                  </span>
                )}
              </span>
            )
          },
        },
        {
          id: 'active',
          header: t('postal.status'),
          cell: ({ row }) =>
            t(
              (row.original as PostalBranch).active
                ? 'postal.active'
                : 'postal.inactive',
            ),
        },
        {
          id: 'edit',
          header: t('postal.manage'),
          cell: ({ row }) => (
            <Button
              variant="outline"
              onClick={() => setBranch(row.original as PostalBranch)}
            >
              {t('postal.manage')}
            </Button>
          ),
        },
      ]
    if (tab === 'organizations')
      return [
        { accessorKey: 'name', header: t('postal.organizationName') },
        {
          id: 'code',
          header: t('postal.organizationCode'),
          cell: ({ row }) => {
            const code = (row.original as PostalOrganization).code
            return (
              <span className="font-mono" dir="ltr">
                {code.slice(0, 4)}-{code.slice(4)}
              </span>
            )
          },
        },
        {
          id: 'edit',
          header: t('postal.manage'),
          cell: ({ row }) => (
            <Button
              variant="outline"
              onClick={() =>
                setOrganization(row.original as PostalOrganization)
              }
            >
              {t('postal.manage')}
            </Button>
          ),
        },
      ]
    if (tab === 'cod')
      return [
        {
          id: 'shipment',
          header: t('postal.shipmentAndRecipient'),
          cell: ({ row }) => {
            const record = row.original as PostalCodRecord
            const shipment = record.postal_shipments
            return (
              <div className="min-w-52 space-y-1">
                <span className="font-mono text-xs text-muted-foreground" dir="ltr">
                  {shipment ? formatPostalShipmentId(shipment) : '—'}
                </span>
                <p className="font-semibold">{shipment?.recipient_name ?? '—'}</p>
                {shipment?.primary_phone && (
                  <p className="text-xs text-muted-foreground" dir="ltr">
                    {shipment.primary_phone}
                  </p>
                )}
              </div>
            )
          },
        },
        {
          id: 'merchant',
          header: t('postal.merchantOrganization'),
          cell: ({ row }) => (
            <span className="inline-flex items-center gap-2 whitespace-nowrap">
              <Building2 className="h-4 w-4 text-muted-foreground" />
              {(row.original as PostalCodRecord).organization_name ?? '—'}
            </span>
          ),
        },
        {
          id: 'activity',
          header: t('postal.financialEvent'),
          cell: ({ row }) => {
            const record = row.original as PostalCodRecord
            const isCollection = record.kind === 'collection'
            const DirectionIcon = record.payment_direction === 'outgoing' ? ArrowUpRight : ArrowDownLeft
            return (
              <div className="space-y-1.5">
                <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${isCollection ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-blue-500/10 text-blue-700 dark:text-blue-300'}`}>
                  {isCollection ? <ArrowDownLeft className="h-3.5 w-3.5" /> : <HandCoins className="h-3.5 w-3.5" />}
                  {t(`postal.${isCollection ? 'collectionEvent' : 'settlementEvent'}`)}
                </span>
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <DirectionIcon className="h-3.5 w-3.5" />
                  {record.payment_direction ? t(`postal.${record.payment_direction}`) : '—'}
                </p>
              </div>
            )
          },
        },
        {
          id: 'amount',
          header: t('postal.codAmount'),
          cell: ({ row }) => {
            const amount = (row.original as PostalCodRecord).signed_amount
            return (
              <span className={`whitespace-nowrap font-semibold tabular-nums ${amount < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-300'}`} dir="ltr">
                {amount > 0 ? '+' : ''}{amount.toLocaleString(i18n.language)} {t('postal.iqd')}
              </span>
            )
          },
        },
        {
          id: 'method',
          header: t('postal.paymentMethod'),
          cell: ({ row }) => {
            const record = row.original as PostalCodRecord
            return (
              <div className="min-w-36 space-y-1">
                <p className="font-medium">
                  {record.payment_method
                    ? getPaymentMethodLabel(record.payment_method as PaymentMethodOption, t)
                    : '—'}
                </p>
                {record.account_name_snapshot && (
                  <p className="text-xs text-muted-foreground">
                    {record.account_name_snapshot}
                  </p>
                )}
                {record.reference_label && (
                  <p className="text-xs text-muted-foreground" dir="auto">
                    {record.reference_label}
                  </p>
                )}
                {record.notes && (
                  <p className="line-clamp-2 max-w-56 text-xs text-muted-foreground" title={record.notes}>
                    {record.notes}
                  </p>
                )}
              </div>
            )
          },
        },
        {
          accessorKey: 'created_at',
          header: t('postal.createdAt'),
          cell: ({ row }) => (
            <span className="whitespace-nowrap text-sm text-muted-foreground">
              {new Date((row.original as PostalCodRecord).created_at).toLocaleString(i18n.language)}
            </span>
          ),
        },
        {
          id: 'view',
          header: t('postal.view'),
          cell: ({ row }) => {
            const shipment = (row.original as PostalCodRecord).postal_shipments
            return (
              <Button
                variant="outline"
                size="sm"
                disabled={!shipment}
                onClick={() => shipment && navigate(`/post-service/shipments/${formatPostalShipmentId(shipment)}`)}
              >
                <Eye className="me-2 h-4 w-4" />
                {t('postal.shipmentDetails')}
              </Button>
            )
          },
        },
      ]
    return []
  }, [
    tab,
    t,
    i18n.language,
    locationCatalog,
    scope.workspaceId,
    navigate,
    scope.role,
    shipmentAction.busy,
    bulkSelectionMode,
    bulkShipmentsById,
    selectedBulkState,
    setBulkShipmentSelected,
    query.isFetching,
    pagination.currentPage,
    pagination.pageSize,
  ])
  const table = useReactTable({
    data: query.data?.rows ?? [],
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    manualFiltering: true,
    manualSorting: true,
    rowCount: query.data?.total ?? 0,
    state: {
      pagination: {
        pageIndex: bounds.currentPage - 1,
        pageSize: pagination.pageSize,
      },
    },
  })
  const tabs = [
    { key: 'shipments', icon: PackageCheck },
    ...(scope.role === 'admin'
      ? [
          { key: 'branches', icon: Building2 },
          { key: 'organizations', icon: Users },
          { key: 'qrBatches', icon: QrCode },
          { key: 'addAreas', icon: MapPin },
        ]
      : []),
    { key: 'cod', icon: Wallet },
    ...(canReadPostalStatement(scope) ? [{ key: 'accountStatement', icon: FileText }] : []),
  ] as const
  const renderBulkSummaryShipment = (
    shipment: PostalShipment,
    failure?: { lastState: PostalState; reasonKey: string },
  ) => {
    const shipmentId = formatPostalShipmentId(shipment)
    const displayState = failure?.lastState ?? shipment.state
    const destination = [
      locationLabel(shipment.governorate, i18n.language, undefined, locationCatalog),
      locationLabel(shipment.area, i18n.language, shipment.governorate, locationCatalog),
    ].filter(Boolean).join(', ')

    return (
      <li key={shipment.id} className="grid gap-3 rounded-lg border bg-card p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold" dir="ltr">{shipmentId}</span>
            <span className={`rounded-full px-2 py-1 text-xs font-medium ${postalStatusClasses[displayState]}`}>
              {t(`postal.states.${displayState}`)}
            </span>
          </div>
          <p className="break-words font-medium">{shipment.recipient_name}</p>
          {failure && (
            <p className="text-xs text-destructive">
              {t('postal.bulk.failedAtStatus', { status: t(`postal.states.${failure.lastState}`) })}
              {' · '}{t(`postal.errors.${failure.reasonKey}`)}
            </p>
          )}
          <dl className="grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-muted-foreground">{t('postal.recipientPhoneNumber')}</dt>
              <dd className="mt-0.5 break-all font-medium" dir="ltr">{shipment.primary_phone}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">{t('postal.destination')}</dt>
              <dd className="mt-0.5 break-words font-medium">{destination}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">{t('postal.codAmount')}</dt>
              <dd className="mt-0.5 font-medium tabular-nums" dir="ltr">
                {new Intl.NumberFormat(i18n.language).format(shipment.cod_amount)}
              </dd>
            </div>
            {shipment.delivery_fee !== null && shipment.delivery_fee !== undefined && (
              <div className="min-w-0">
                <dt className="text-muted-foreground">{t('postal.deliveryFee')}</dt>
                <dd className="mt-0.5 font-medium tabular-nums" dir="ltr">
                  {new Intl.NumberFormat(i18n.language).format(shipment.delivery_fee)} {t('postal.iqd')}
                </dd>
              </div>
            )}
            {shipment.address && (
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-muted-foreground">{t('postal.address')}</dt>
                <dd className="mt-0.5 break-words font-medium">{shipment.address}</dd>
              </div>
            )}
          </dl>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-full gap-2 sm:w-auto"
          aria-label={`${t('postal.shipmentDetails')} ${shipmentId}`}
          onClick={() => {
            setBulkSummary(null)
            navigate(`/post-service/shipments/${shipmentId}`)
          }}
        >
          <Eye className="h-4 w-4" aria-hidden="true" />
          {t('postal.view')}
        </Button>
      </li>
    )
  }
  return (
    <div className="w-full min-w-0 space-y-5 p-3 sm:p-6">
      {import.meta.env.DEV && !accountStatement && !qrBatches && !locationCatalogQuery.isPending
        && !query.isPending && !query.isFetching && (tab !== 'shipments' || (!summary.isPending && !summary.isFetching)) && (
        <LoginLandingProbe page="postal" outcome={locationCatalogQuery.isError || query.isError || (tab === 'shipments' && summary.isError) ? 'failure' : 'success'} />
      )}
      <header className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold">
            <PackageCheck className="h-7 w-7 text-primary" />
            {t(
              scope.role === 'merchant' ? 'postal.myShipments' : 'postal.title',
            )}
          </h1>
          {!accountStatement && !qrBatches && <ModulePageFreshness
            tableNames={
              tab === 'shipments'
                ? scope.role === 'admin'
                  ? [...postalSummaryTables, 'postal_organizations', 'postal_locations', 'postal_governorates', 'postal_shipment_tariffs']
                  : [...postalSummaryTables, 'postal_locations', 'postal_governorates', 'postal_shipment_tariffs']
              : tab === 'addAreas'
                ? ['postal_locations', 'postal_governorates']
                : tab === 'cod'
                  ? ['postal_cod_records', 'postal_shipments', 'postal_organizations']
                  : [postalTables[tab]]
            }
          />}
        </div>
        <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
          {(
            scope.role === 'merchant' ||
            scope.role === 'admin' ||
            scope.role === 'office'
          ) && (
            <Button className="w-full justify-center sm:w-auto" onClick={() => setCreating(true)}>
              <Plus className="me-2 h-4 w-4" />
              {t('postal.createShipment')}
            </Button>
          )}
          <Button
            variant="outline"
            className="w-full justify-center sm:w-auto"
            onClick={() => {
              scannedId.current = null
              setScanner(true)
            }}
          >
            <ScanLine className="me-2 h-4 w-4" />
            {t('postal.trackShipment')}
          </Button>
          {canAccessAutoScan && (
            <Button
              type="button"
              variant={autoScanEnabled ? 'default' : 'outline'}
              className="col-span-2 w-full justify-center sm:col-span-1 sm:w-auto"
              aria-pressed={autoScanEnabled}
              disabled={autoScanStarting || !canAutoPrint}
              title={!canAutoPrint
                ? t('postal.autoScan.printPermissionRequired')
                : autoScanPrinterUnavailable
                  ? t('postal.autoScan.printerUnavailable')
                  : t('postal.autoScan.contextHint')}
              onContextMenu={(event) => {
                event.preventDefault()
                openAutoScanPrinterDialog(autoScanEnabledRef.current)
              }}
              onClick={(event) => {
                event.currentTarget.blur()
                void toggleAutoScan()
              }}
            >
              {autoScanStarting
                ? <Loader2 className="me-2 h-4 w-4 animate-spin" />
                : <Printer className="me-2 h-4 w-4" />}
              {t('postal.autoScan.title')}
            </Button>
          )}
        </div>
      </header>
      <div
        className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap"
        role="tablist"
        aria-label={t('postal.title')}
      >
        {tabs.map(({ key, icon: Icon }) => (
          <Button
            role="tab"
            aria-selected={qrBatches ? key === 'qrBatches' : accountStatement ? key === 'accountStatement' : tab === key}
            key={key}
            variant={(qrBatches ? key === 'qrBatches' : accountStatement ? key === 'accountStatement' : tab === key) ? 'default' : 'outline'}
            className="h-auto min-h-10 w-full min-w-0 justify-start whitespace-normal px-3 py-2 text-start sm:w-auto sm:justify-center"
            onClick={() => {
              if (key === 'qrBatches') navigate('/post-service/qr-batches')
              else if (key === 'accountStatement') navigate('/post-service/account-statement')
              else {
                setTab(key as PostalServiceTab)
                if (accountStatement || qrBatches) navigate('/post-service')
              }
            }}
          >
            <Icon className="me-2 h-4 w-4 shrink-0" />
            {t(`postal.${key}`)}
          </Button>
        ))}
      </div>
      {qrBatches ? scope.role === 'admin' && <QRBatches key={JSON.stringify(scope)} scope={scope} /> : accountStatement ? canReadPostalStatement(scope) && <OrganizationAccountStatement scope={scope} /> : tab === 'addAreas' ? (
        <AddAreasPanel
          scope={scope}
          catalog={locationCatalog}
          catalogLoading={locationCatalogQuery.isPending}
          catalogError={locationCatalogQuery.error}
          onRetry={() => void locationCatalogQuery.refetch()}
        />
      ) : <div className="space-y-4 rounded-xl border bg-card p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-3">
          {(tab === 'shipments' || tab === 'cod') && (
            <div className="relative min-w-40 flex-1">
              <Search className="absolute start-3 top-3 h-4 w-4 text-muted-foreground" />
              <Input
                className="ps-9"
                aria-label={t('common.search')}
                placeholder={tab === 'cod' ? t('postal.codSearchPlaceholder') : t('common.search')}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          )}
          {tab === 'shipments' && !accountStatement && !qrBatches && (
            <>
              {scope.role === 'admin' && !bulkSelectionMode && (
                <Button
                  variant="outline"
                  disabled={query.isFetching || bulkRunRef.current}
                  onClick={() => {
                    setBulkShipmentsById({})
                    setBulkPreflightContexts({})
                    setBulkSelectionMode(true)
                  }}
                >
                  <ListChecks className="me-2 h-4 w-4" />
                  {t('postal.bulk.start')}
                </Button>
              )}
              {scope.role === 'admin' && bulkSelectionMode && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 p-2">
                  <span className="px-2 text-sm font-semibold tabular-nums" aria-live="polite">
                    {t('postal.bulk.selectedCount', { count: selectedBulkShipments.length })}
                  </span>
                  <Button
                    disabled={selectedBulkShipments.length === 0 || query.isFetching || bulkPreflightLoading}
                    onClick={() => void openBulkAdvanceDialog()}
                  >
                    {bulkPreflightLoading
                      ? <Loader2 className="me-2 h-4 w-4 animate-spin" />
                      : <ArrowRight className="me-2 h-4 w-4" />}
                    {t('postal.bulk.advance')}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setBulkSelectionMode(false)
                      setBulkShipmentsById({})
                      setBulkPreflightContexts({})
                    }}
                  >
                    <X className="me-2 h-4 w-4" />
                    {t('postal.bulk.exit')}
                  </Button>
                </div>
              )}
              {scope.role === 'admin' && (
                <Button variant="outline" onClick={() => setArchivesOpen(true)}>
                  <Archive className="me-2 h-4 w-4" />
                  {t('postal.archive.open')}
                </Button>
              )}
              <Button
                variant="outline"
                disabled={!canPrintShipments || preparingShipmentPrint}
                onClick={() => setShipmentPrintOpen(true)}
              >
                {preparingShipmentPrint
                  ? <Loader2 className="me-2 h-4 w-4 animate-spin" />
                  : <Printer className="me-2 h-4 w-4" />}
                {t('common.print')}
              </Button>
            </>
          )}
          {tab === 'shipments' && user?.role !== 'staff' && (
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger className="w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('postal.allStatuses')}</SelectItem>
                {postalStates.map((s) => (
                  <SelectItem key={s} value={s}>
                    {t(`postal.states.${s}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {tab === 'shipments' && (
            <div
              className="flex w-full items-center rounded-xl border border-border/50 bg-muted/50 p-1 sm:w-auto"
              role="group"
              aria-label={t('postal.shipmentViewMode')}
            >
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={shipmentViewMode === 'details'}
                className={`h-8 flex-1 gap-2 rounded-lg px-3 font-bold transition-all sm:flex-none ${shipmentViewMode === 'details' ? 'bg-background shadow-sm' : 'text-muted-foreground'}`}
                onClick={() => setShipmentViewMode('details')}
              >
                <ListIcon className="h-3.5 w-3.5" />
                {t('postal.shipmentDetails')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={shipmentViewMode === 'grid'}
                className={`h-8 flex-1 gap-2 rounded-lg px-3 font-bold transition-all sm:flex-none ${shipmentViewMode === 'grid' ? 'bg-background shadow-sm' : 'text-muted-foreground'}`}
                onClick={() => setShipmentViewMode('grid')}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
                {t('postal.shipmentGrid')}
              </Button>
            </div>
          )}
          {tab === 'cod' && (
            <Select value={codKind} onValueChange={(value) => setCodKind(value as typeof codKind)}>
              <SelectTrigger className="w-full sm:w-56" aria-label={t('postal.codEventFilter')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('postal.allCodEvents')}</SelectItem>
                <SelectItem value="collection">{t('postal.collectionEvent')}</SelectItem>
                <SelectItem value="settlement">{t('postal.settlementEvent')}</SelectItem>
              </SelectContent>
            </Select>
          )}
          {tab === 'branches' && (
            <>
              <Button onClick={() => setBranch('new')}>
                <Plus className="me-2 h-4 w-4" />
                {t('postal.createBranch')}
              </Button>
              <Button
                variant="outline"
                onClick={() => setAddAllGovernoratesOpen(true)}
              >
                <MapPin className="me-2 h-4 w-4" />
                {t('postal.addAllGovernorates')}
              </Button>
            </>
          )}
          {tab === 'organizations' && scope.role === 'admin' && (
            <>
              <WorkspaceAccountCreation accountType="postalMerchant" />
              <Button onClick={() => setCreateOrganizationOpen(true)}>
                <Plus className="me-2 h-4 w-4" />
                {t('postal.createOrganization')}
              </Button>
            </>
          )}
        </div>
        {(tab === 'shipments' || tab === 'cod') && <DateRangeFilters />}
        {tab === 'shipments' && (
          <PostalDashboardCards
            summary={summary.data}
            loading={summary.isFetching || (!summary.data && !summary.error)}
            error={summary.error}
            onRetry={() => void summary.refetch()}
          />
        )}
        {tab === 'cod' && (
          <section
            aria-label={t('postal.codActivitySummary')}
            aria-busy={query.isFetching}
            className="grid min-w-0 gap-3 md:grid-cols-3"
          >
            {([
              { key: 'collectionsInRange', value: query.data?.summary?.collection_total, icon: ArrowDownLeft, tone: 'emerald' },
              { key: 'settlementsInRange', value: query.data?.summary?.settlement_total, icon: HandCoins, tone: 'blue' },
              { key: 'netCodActivity', value: query.data?.summary?.net_total, icon: Scale, tone: 'violet' },
            ] as const).map(({ key, value, icon: Icon, tone }) => (
              <article key={key} className="flex min-w-0 items-center gap-3 rounded-xl border bg-gradient-to-br from-card to-muted/40 p-4">
                <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${tone === 'emerald' ? 'bg-emerald-500/10 text-emerald-600' : tone === 'blue' ? 'bg-blue-500/10 text-blue-600' : 'bg-violet-500/10 text-violet-600'}`}>
                  <Icon className="h-5 w-5" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs font-medium text-muted-foreground">{t(`postal.${key}`)}</p>
                  <p className="mt-1 break-words text-lg font-bold tabular-nums" dir="ltr">
                    {query.isFetching
                      ? <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-label={t('common.loading')} />
                      : value === undefined
                        ? '—'
                        : formatCodIqd(value, i18n.language, t('postal.iqd'))}
                  </p>
                </div>
              </article>
            ))}
            <p className="text-xs text-muted-foreground md:col-span-3">
              <CircleDollarSign className="me-1 inline h-3.5 w-3.5" />
              {t('postal.codSummaryHint')}
            </p>
          </section>
        )}
        <AppPagination
          currentPage={bounds.currentPage}
          pageCount={bounds.pageCount}
          totalCount={query.data?.total ?? 0}
          pageSize={pagination.pageSize}
          pageSizeOptions={[20, 50, 100]}
          onPageChange={pagination.setCurrentPage}
          onPageSizeChange={pagination.setPageSize}
        />
        {query.isFetching ? (
          <PostalLoading />
        ) : query.error ? (
          <PostalError retry={() => void query.refetch()} />
        ) : !query.data?.rows.length ? (
          <div className="flex min-h-48 flex-col items-center justify-center gap-3 text-muted-foreground">
            <PackageCheck className="h-10 w-10" />
            <p>{t('postal.empty')}</p>
          </div>
        ) : tab === 'shipments' && shipmentViewMode === 'grid' ? (
          <div className="grid min-w-0 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
            {query.data.rows.map((row) => {
              const shipment = row as PostalShipmentPageRow
              const shipmentId = formatPostalShipmentId(shipment)
              const destination = [
                locationLabel(shipment.governorate, i18n.language, undefined, locationCatalog),
                locationLabel(shipment.area, i18n.language, shipment.governorate, locationCatalog),
              ].filter(Boolean).join(' / ')
              const checked = Object.prototype.hasOwnProperty.call(bulkShipmentsById, shipment.id)
              const lockedToDifferentState = selectedBulkState !== null && selectedBulkState !== shipment.state

              return (
                <article
                  key={shipment.id}
                  className="group flex min-w-0 flex-col overflow-hidden rounded-2xl border bg-gradient-to-br from-card via-card to-muted/30 shadow-sm transition-all hover:-translate-y-0.5 hover:border-primary/30 hover:shadow-md"
                >
                  <div className="flex items-start justify-between gap-3 border-b border-border/60 p-4">
                    <div className="flex min-w-0 items-center gap-3">
                      {bulkSelectionMode && (
                        <Checkbox
                          checked={checked}
                          disabled={(!checked && lockedToDifferentState) || query.isFetching}
                          aria-label={t('postal.bulk.selectShipment', { shipment: shipmentId })}
                          onCheckedChange={(value) => setBulkShipmentSelected(shipment, value === true)}
                        />
                      )}
                      <ShipmentAttachmentMosaic
                        workspaceId={scope.workspaceId}
                        shipmentId={shipment.id}
                        attachments={shipment.attachmentMosaic ?? []}
                      />
                      <div className="min-w-0">
                        <p className="truncate font-mono text-xs text-muted-foreground" dir="ltr">
                          {shipmentId}
                        </p>
                        <h3 className="mt-1 line-clamp-2 break-words font-semibold leading-snug text-foreground group-hover:text-primary">
                          {shipment.recipient_name}
                        </h3>
                      </div>
                    </div>
                    <span className={`max-w-[45%] shrink-0 whitespace-normal rounded-full px-2.5 py-1 text-center text-[11px] font-semibold ${postalStatusClasses[shipment.state]}`}>
                      {shipment.state === 'arrived' && shipment.arrived_branch_name
                        ? t('postal.states.arrivedWithBranch', { branch: shipment.arrived_branch_name })
                        : t(`postal.states.${shipment.state}`)}
                    </span>
                  </div>

                  <div className="flex-1 space-y-3 p-4">
                    <dl className="grid gap-3 text-sm">
                      {scope.role === 'admin' && (
                        <div className="flex min-w-0 items-start gap-2">
                          <Building2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <div className="min-w-0">
                            <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('postal.organizationName')}</dt>
                            <dd className="truncate">{shipment.organization_name || '—'}</dd>
                          </div>
                        </div>
                      )}
                      <div className="flex min-w-0 items-start gap-2">
                        <Phone className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <div className="min-w-0">
                          <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('postal.recipientPhoneNumber')}</dt>
                          <dd className="truncate" dir="ltr">{shipment.primary_phone}</dd>
                        </div>
                      </div>
                      <div className="flex min-w-0 items-start gap-2">
                        <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <div className="min-w-0">
                          <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('postal.destination')}</dt>
                          <dd className="line-clamp-2">{destination || '—'}</dd>
                        </div>
                      </div>
                      <div className="flex min-w-0 items-start gap-2">
                        <PackageCheck className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <div className="min-w-0">
                          <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('postal.piecesColumn')}</dt>
                          <dd className="tabular-nums">{shipment.pieces === null ? '—' : shipment.pieces.toLocaleString(i18n.language)}</dd>
                        </div>
                      </div>
                    </dl>
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-primary/15 bg-primary/5 px-3 py-2.5">
                      <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
                        <CircleDollarSign className="h-4 w-4 shrink-0 text-primary" />
                        <span>{t('postal.codAmount')}</span>
                      </span>
                      <span className="shrink-0 font-bold tabular-nums text-primary" dir="ltr">
                        {Number(shipment.cod_amount).toLocaleString(i18n.language)} {t('postal.iqd')}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 border-t border-border/60 bg-muted/20 p-3">
                    <Button
                      variant="default"
                      size="sm"
                      className="flex-1 gap-2"
                      onClick={() => navigate(`/post-service/shipments/${shipmentId}`)}
                    >
                      <Eye className="h-4 w-4" />
                      {t('postal.view')}
                    </Button>
                    {scope.role === 'admin' && shipment.state === 'cancelled' && !shipment.is_archive && (
                      <Button
                        variant="outline"
                        size="icon"
                        className="shrink-0"
                        aria-label={t('postal.restoreDraft.action')}
                        title={t('postal.restoreDraft.action')}
                        onClick={() => setRestoreTarget(shipment)}
                      >
                        <RotateCcw className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    )}
                    {scope.role === 'admin' && shipment.state === 'cancelled' && !shipment.is_archive && (
                      <Button
                        variant="outline"
                        size="icon"
                        className="shrink-0"
                        aria-label={t('postal.archive.archiveAction')}
                        title={t('postal.archive.archiveAction')}
                        onClick={() => setArchiveTarget({ shipment, isArchive: true })}
                      >
                        <Archive className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    )}
                    {(scope.role === 'admin' || scope.role === 'merchant') && shipment.state === 'draft' && (
                      <Button
                        variant="destructive"
                        size="icon"
                        className="shrink-0"
                        aria-label={t('postal.deleteDraftAction')}
                        title={t('postal.deleteDraftAction')}
                        disabled={shipmentAction.busy}
                        onClick={() => setDeleteTarget(shipment)}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                </article>
              )
            })}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id}>
                    {group.headers.map((header) => (
                      <TableHead key={header.id}>
                        {flexRender(
                          header.column.columnDef.header,
                          header.getContext(),
                        )}
                      </TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {table.getRowModel().rows.map((row) => (
                  <TableRow key={row.original.id}>
                    {row.getVisibleCells().map((cell) => (
                      <TableCell key={cell.id}>
                        {flexRender(
                          cell.column.columnDef.cell,
                          cell.getContext(),
                        )}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>}
      {scope.role === 'admin' && (
        <AppDialog
          open={bulkAdvanceOpen}
          onOpenChange={(open) => {
            if (!open && !bulkRunRef.current && !bulkPrinterCheckingRef.current) setBulkAdvanceOpen(false)
          }}
        >
          <AppDialogContent
            className="max-w-xl"
            showCloseButton={!bulkPrinterChecking}
            onEscapeKeyDown={(event) => {
              if (bulkPrinterChecking) event.preventDefault()
            }}
            onInteractOutside={(event) => {
              if (bulkPrinterChecking) event.preventDefault()
            }}
          >
            <AppDialogHeader>
              <AppDialogTitle className="flex items-center gap-2">
                <ShieldCheck className="h-5 w-5 text-primary" />
                {t('postal.bulk.dialogTitle')}
              </AppDialogTitle>
            </AppDialogHeader>
            <AppDialogBody className="space-y-4" aria-busy={bulkPrinterChecking}>
              <div className="rounded-lg border bg-muted/30 p-3">
                <p className="text-sm font-semibold">
                  {t('postal.bulk.selectedCount', { count: selectedBulkShipments.length })}
                </p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {selectedBulkState
                    ? t('postal.bulk.currentStatus', { status: t(`postal.states.${selectedBulkState}`) })
                    : t('postal.bulk.noSelection')}
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="postal-bulk-target">{t('postal.bulk.targetStatus')} *</Label>
                <Select
                  value={bulkTargetState}
                  onValueChange={(value) => {
                    setBulkTargetState(value as PostalState)
                    setBulkDestinationBranch(null)
                  }}
                  disabled={!selectedBulkState}
                >
                  <SelectTrigger id="postal-bulk-target" aria-label={t('postal.bulk.targetStatus')}>
                    <SelectValue placeholder={t('postal.bulk.selectTarget')} />
                  </SelectTrigger>
                  <SelectContent>
                    {(selectedBulkState ? bulkAdvanceTargets[selectedBulkState] ?? [] : []).map((target) => (
                      <SelectItem key={target} value={target}>
                        {t(`postal.states.${target}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedBulkState && !(bulkAdvanceTargets[selectedBulkState]?.length) && (
                  <p className="text-sm text-muted-foreground">{t('postal.bulk.noTargets')}</p>
                )}
              </div>
              {bulkTargetNeedsDestination(selectedBulkState, bulkTargetState, bulkNeedsNewTransfer) && (
                <BranchPicker
                  scope={scope}
                  value={bulkDestinationBranch}
                  label={t('postal.bulk.destinationBranch')}
                  excludedBranchIds={selectedBulkShipments
                    .filter((currentShipment) => bulkPreflightContexts[currentShipment.id]?.transfer?.status !== 'authorized')
                    .map((currentShipment) => currentShipment.current_branch_id)
                    .filter((branchId): branchId is string => !!branchId)}
                  onChange={setBulkDestinationBranch}
                />
              )}
              <p className="flex items-start gap-2 rounded-lg border border-primary/20 bg-primary/5 p-3 text-sm text-muted-foreground">
                <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                {t('postal.bulk.sequentialHint')}
              </p>
            </AppDialogBody>
            <AppDialogFooter>
              <Button variant="outline" className="w-full sm:w-auto" disabled={bulkPrinterChecking} onClick={() => setBulkAdvanceOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                className="w-full sm:w-auto"
                disabled={
                  bulkPrinterChecking ||
                  !selectedBulkState ||
                  !bulkTargetState ||
                  !(bulkAdvanceTargets[selectedBulkState]?.includes(bulkTargetState)) ||
                  (bulkTargetNeedsDestination(selectedBulkState, bulkTargetState, bulkNeedsNewTransfer) && !bulkDestinationBranch)
                }
                onClick={() => {
                  if (!selectedBulkState || !bulkTargetState || bulkPrinterCheckingRef.current) return
                  bulkPrinterCheckingRef.current = true
                  setBulkPrinterChecking(true)
                  void (async () => {
                    try {
                      const printerName = await ensureBulkLabelPrinterReady()
                      if (!printerName) return
                      const plan: BulkAdvancePlan = {
                        shipments: [...selectedBulkShipments],
                        sourceState: selectedBulkState,
                        targetState: bulkTargetState,
                        destinationBranch: bulkDestinationBranch,
                        printerName,
                      }
                      setBulkPlan(plan)
                      setBulkAdvanceOpen(false)
                      if (selectedBulkState === 'draft') {
                        setBulkReceiveOpen(true)
                      } else {
                        setBulkProgressOpen(true)
                        void executeBulkAdvance(plan)
                      }
                    } finally {
                      bulkPrinterCheckingRef.current = false
                      setBulkPrinterChecking(false)
                    }
                  })()
                }}
              >
                {bulkPrinterChecking
                  ? <Loader2 className="me-2 h-4 w-4 animate-spin" />
                  : <ArrowRight className="me-2 h-4 w-4" />}
                {bulkPrinterChecking ? t('common.loading') : t('postal.bulk.confirmAdvance')}
              </Button>
            </AppDialogFooter>
          </AppDialogContent>
        </AppDialog>
      )}
      {scope.role === 'admin' && bulkReceiveOpen && bulkPlan && bulkPlan.shipments[0] && (
        <OperationDialog
          scope={scope}
          shipment={bulkPlan.shipments[0]}
          operation="receive"
          bulkShipments={bulkPlan.shipments}
          bulkDestinationBranchId={bulkPlan.destinationBranch?.id}
          bulkProgress={bulkProgress}
          onBulkConfirm={(input) => executeBulkAdvance(bulkPlan, input)}
          onClose={() => {
            setBulkReceiveOpen(false)
            if (!bulkRunRef.current && !bulkSummary) setBulkPlan(null)
          }}
        />
      )}
      {scope.role === 'admin' && (
        <AppDialog
          open={bulkProgressOpen}
          onOpenChange={(open) => {
            if (!open && !bulkRunRef.current) setBulkProgressOpen(false)
          }}
        >
          <AppDialogContent className="max-w-lg" showCloseButton={!bulkRunRef.current}>
            <AppDialogHeader>
              <AppDialogTitle className="flex items-center gap-2">
                <Loader2 className="h-5 w-5 animate-spin text-primary" />
                {t('postal.bulk.runningTitle')}
              </AppDialogTitle>
            </AppDialogHeader>
            <AppDialogBody className="space-y-3">
              <p className="text-sm text-muted-foreground">
                {t(`postal.bulk.${bulkProgress?.phase ?? 'advancing'}Progress`, {
                  completed: bulkProgress?.completed ?? 0,
                  total: bulkProgress?.total ?? bulkPlan?.shipments.length ?? 0,
                })}
              </p>
              {bulkProgress?.currentShipment && (
                <p className="text-sm font-semibold" dir="ltr">{bulkProgress.currentShipment}</p>
              )}
              <div className="h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                <div
                  className="h-full rounded-full bg-primary transition-[width]"
                  style={{ width: `${bulkProgress?.total ? Math.min(100, (bulkProgress.completed / bulkProgress.total) * 100) : 0}%` }}
                />
              </div>
            </AppDialogBody>
          </AppDialogContent>
        </AppDialog>
      )}
      {scope.role === 'admin' && (
        <AppDialog
          open={bulkSummary !== null}
          onOpenChange={(open) => {
            if (!open) setBulkSummary(null)
          }}
        >
          <AppDialogContent className="max-w-4xl">
            <AppDialogHeader>
              <AppDialogTitle className="flex items-center gap-2">
                <CheckCircle2 className="h-5 w-5 text-primary" />
                {t('postal.bulk.summaryTitle')}
              </AppDialogTitle>
            </AppDialogHeader>
            <AppDialogBody className="space-y-4">
              {bulkSummary && (
                <>
                  <p className="text-sm text-muted-foreground">
                    {t('postal.bulk.summaryDescription', {
                      successful: bulkSummary.successful.length,
                      failed: bulkSummary.failed.length,
                      status: t(`postal.states.${bulkSummary.targetState}`),
                    })}
                  </p>
                  {bulkSummary.successful.length > 0 && (
                    <p className="text-sm text-muted-foreground">
                      {t('postal.bulk.labelsSubmitted', { count: bulkSummary.labelsSubmitted })}
                    </p>
                  )}
                  {bulkSummary.successful.length > 0 && (
                    <section className="space-y-2">
                      <h3 className="font-semibold">{t('postal.bulk.successful', { count: bulkSummary.successful.length })}</h3>
                      <ul className="max-h-80 space-y-2 overflow-auto pe-1 text-sm">
                        {bulkSummary.successful.map((shipment) => renderBulkSummaryShipment(shipment))}
                      </ul>
                    </section>
                  )}
                  {bulkSummary.failed.length > 0 && (
                    <section className="space-y-2">
                      <h3 className="font-semibold text-destructive">{t('postal.bulk.failed', { count: bulkSummary.failed.length })}</h3>
                      <ul className="max-h-80 space-y-2 overflow-auto pe-1 text-sm">
                        {bulkSummary.failed.map(({ shipment, lastState, reasonKey }) =>
                          renderBulkSummaryShipment(shipment, { lastState, reasonKey }),
                        )}
                      </ul>
                    </section>
                  )}
                  {bulkSummary.labelPrintFailures.length > 0 && (
                    <section className="space-y-2">
                      <h3 className="font-semibold text-destructive">
                        {t('postal.bulk.labelPrintFailures', { count: bulkSummary.labelPrintFailures.length })}
                      </h3>
                      <ul className="max-h-48 space-y-2 overflow-auto pe-1 text-sm">
                        {bulkSummary.labelPrintFailures.map(({ shipment, reasonKey }) => (
                          <li key={shipment.id} className="rounded-lg border border-destructive/30 p-3">
                            <span className="font-semibold" dir="ltr">{formatPostalShipmentId(shipment)}</span>
                            <span className="text-muted-foreground">{' · '}{t(`postal.autoScan.${reasonKey}`)}</span>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                </>
              )}
            </AppDialogBody>
            <AppDialogFooter>
              <Button className="w-full sm:w-auto" onClick={() => setBulkSummary(null)}>{t('common.close')}</Button>
            </AppDialogFooter>
          </AppDialogContent>
        </AppDialog>
      )}
      {scope.role === 'admin' && (
        <AppDialog open={archivesOpen} onOpenChange={setArchivesOpen}>
          <AppDialogContent className="max-w-4xl">
            <AppDialogHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <AppDialogTitle className="flex items-center gap-2">
                <Archive className="h-5 w-5 text-primary" />
                {t('postal.archive.title')}
              </AppDialogTitle>
              {(archivedShipmentsQuery.data?.total ?? 0) > 0 && (
                <AppPagination
                  currentPage={archiveBounds.currentPage}
                  totalCount={archivedShipmentsQuery.data?.total ?? 0}
                  pageCount={archiveBounds.pageCount}
                  pageSize={archivePagination.pageSize}
                  pageSizeOptions={[20, 50, 100]}
                  onPageChange={archivePagination.setCurrentPage}
                  onPageSizeChange={archivePagination.setPageSize}
                  className="w-auto"
                />
              )}
            </AppDialogHeader>
            <AppDialogBody className="space-y-3" aria-busy={archivedShipmentsQuery.isFetching}>
              {archivedShipmentsQuery.isFetching ? (
                <div className="flex min-h-60 items-center justify-center gap-2 text-center text-muted-foreground" aria-live="polite">
                  <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                  {t('postal.archive.loading')}
                </div>
              ) : archivedShipmentsQuery.error ? (
                <div className="rounded-xl border border-dashed px-4 py-10 text-center text-sm text-destructive">
                  {t('postal.archive.loadError')}
                </div>
              ) : !archivedShipmentsQuery.data?.rows.length ? (
                <div className="rounded-xl border border-dashed px-4 py-10 text-center text-sm text-muted-foreground">
                  {t('postal.archive.empty')}
                </div>
              ) : archivedShipmentsQuery.data.rows.map((shipment) => (
                <div key={shipment.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-border/70 bg-background p-3 sm:p-4">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <bdi className="font-semibold" dir="ltr">{formatPostalShipmentId(shipment)}</bdi>
                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                        <Archive className="h-3 w-3" aria-hidden="true" />
                        {t('postal.archive.archivedBadge')}
                      </span>
                      <span className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ${postalStatusClasses[shipment.state]}`}>
                        {t(`postal.states.${shipment.state}`)}
                      </span>
                    </div>
                    <div className="truncate text-sm text-muted-foreground">
                      {shipment.recipient_name}
                      {shipment.organization_name ? ` · ${shipment.organization_name}` : ''}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {new Date(shipment.created_at).toLocaleString(i18n.language)} · {locationLabel(shipment.governorate, i18n.language, undefined, locationCatalog)} / {locationLabel(shipment.area, i18n.language, shipment.governorate, locationCatalog)}
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    className="shrink-0 gap-2"
                    onClick={() => {
                      setArchivesOpen(false)
                      navigate(`/post-service/shipments/${formatPostalShipmentId(shipment)}`)
                    }}
                  >
                    <Eye className="h-4 w-4" />
                    {t('postal.archive.view')}
                  </Button>
                  <Button
                    variant="outline"
                    className="shrink-0 gap-2"
                    onClick={() => setArchiveTarget({ shipment, isArchive: false })}
                  >
                    <RotateCcw className="h-4 w-4" />
                    {t('postal.archive.unarchiveAction')}
                  </Button>
                  <Button
                    variant="outline"
                    className="shrink-0 gap-2"
                    onClick={() => setRestoreTarget(shipment)}
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden="true" />
                    {t('postal.restoreDraft.action')}
                  </Button>
                </div>
              ))}
            </AppDialogBody>
            <AppDialogFooter>
              <Button variant="outline" onClick={() => setArchivesOpen(false)}>
                {t('common.cancel')}
              </Button>
            </AppDialogFooter>
          </AppDialogContent>
        </AppDialog>
      )}
      <ShipmentArchiveDialog
        scope={scope}
        shipment={archiveTarget?.shipment ?? null}
        isArchive={archiveTarget?.isArchive ?? true}
        onClose={() => setArchiveTarget(null)}
      />
      {scope.role === 'admin' && (
        <ShipmentRestoreDialog
          scope={scope}
          shipment={restoreTarget}
          onClose={() => setRestoreTarget(null)}
        />
      )}
      <DeleteConfirmationDialog
        isOpen={deleteTarget !== null}
        isLoading={shipmentAction.busy}
        itemName={deleteTarget?.recipient_name ?? ''}
        title={t('postal.deleteDraftConfirmTitle')}
        description={t('postal.deleteDraftConfirmDescription')}
        onClose={() => {
          if (!shipmentAction.busy) setDeleteTarget(null)
        }}
        onConfirm={() => {
          const shipment = deleteTarget
          if (!shipment) return
          void shipmentAction.run(
            `delete:${shipment.id}:${shipment.revision}`,
            async (request) => {
              await postalCommand(
                scope,
                'delete_draft',
                { id: shipment.id, revision: shipment.revision },
                request,
              )
              setDeleteTarget(null)
            },
          )
        }}
      />
      {creating && (
        <CreateShipmentFlow
          scope={scope}
          onClose={() => setCreating(false)}
          onSaved={(s) => {
            setCreating(false)
            navigate(`/post-service/shipments/${formatPostalShipmentId(s)}`)
          }}
        />
      )}
      {branch && (
        <BranchDialog
          scope={scope}
          branch={branch === 'new' ? undefined : branch}
          onClose={() => setBranch(null)}
        />
      )}
      {addAllGovernoratesOpen && (
        <AddAllGovernoratesDialog
          scope={scope}
          onClose={() => setAddAllGovernoratesOpen(false)}
        />
      )}
      {createOrganizationOpen && (
        <CreateOrganizationDialog
          open={createOrganizationOpen}
          scope={scope}
          onClose={() => setCreateOrganizationOpen(false)}
        />
      )}
      {organization && (
        <OrganizationDialog
          scope={scope}
          organization={organization}
          onClose={() => setOrganization(null)}
        />
      )}
      {canAccessAutoScan && (
        <AutoScanPrinterDialog
          open={autoScanPrinterDialogOpen}
          onOpenChange={onAutoScanPrinterDialogOpenChange}
          workspaceId={scope.workspaceId}
          selectedPrinterName={autoScanPrinter}
          onSaved={onAutoScanPrinterSaved}
        />
      )}
      {autoScanReceiveShipment && (
        <OperationDialog
          scope={scope}
          shipment={autoScanReceiveShipment}
          operation="receive"
          titleShipmentId={formatPostalShipmentId(autoScanReceiveShipment)}
          onClose={() => {
            setAutoScanReceiveShipment(null)
            const resolve = autoScanReceiveResolveRef.current
            autoScanReceiveResolveRef.current = null
            resolve?.()
          }}
        />
      )}
      <PrintSelectionModal
        isOpen={shipmentPrintOpen}
        onClose={() => {
          if (!preparingShipmentPrint) setShipmentPrintOpen(false)
        }}
        nativeOptions={[
          {
            format: 'a4',
            label: t(scope.role === 'merchant' ? 'postal.myShipments' : 'postal.shipments'),
            description: t('postal.shipmentsPrintDescription'),
            nativeTemplateKey: 'postal-shipment-list-a4',
            allowA4Document: true,
          },
        ]}
        allowA4Document
        isLoading={preparingShipmentPrint}
        loadingMessage={t('postal.shipmentsPrintPreparing')}
        onSelect={() => void prepareShipmentPrint()}
      />
      {scanner && (
        <CameraBarcodeScannerModal
          open
          qrMode
          allowImageUpload
          modes={SINGLE}
          title={t('postal.trackShipment')}
          onScan={async (raw) => {
            try {
              scannedId.current = formatPostalShipmentId(
                await resolvePostalQr(scope, raw),
              )
              return true
            } catch {
              toast({
                title: t('common.error'),
                description: t('postal.errors.qrUnavailable'),
                variant: 'destructive',
              })
              return false
            }
          }}
          onOpenChange={(open) => {
            if (!open) {
              setScanner(false)
              if (scannedId.current !== null)
                navigate(`/post-service/shipments/${scannedId.current}`)
            }
          }}
        />
      )}
    </div>
  )
}
