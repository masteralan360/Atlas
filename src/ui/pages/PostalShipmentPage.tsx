import { usePostalScope, usePostalAction } from '@/postal/usePostalAccess'
import { useEffect, useState } from 'react'
import { useLocation } from 'wouter'
import { useTranslation } from 'react-i18next'
import {
  ArrowDownLeft,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Archive,
  Ban,
  CheckCircle2,
  ChevronDown,
  CircleDollarSign,
  CircleX,
  CalendarClock,
  Clock3,
  Copy,
  Loader2,
  MapPin,
  Images,
  PackageCheck,
  Pencil,
  Phone,
  Printer,
  QrCode,
  Receipt,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Truck,
  Wallet,
  Warehouse,
} from 'lucide-react'
import { Badge, Button, Card, CardContent, useToast } from '@/ui/components'
import {
  SmallDialog,
  SmallDialogContent,
  SmallDialogBody,
  SmallDialogHeader,
  SmallDialogTitle,
} from '@/ui/components/small-dialog'
import { DeleteConfirmationDialog } from '@/ui/components/ui/delete-confirmation-dialog'
import { ModulePageFreshness } from '@/ui/components/ModulePageFreshness'
import { PrintSelectionModal } from '@/ui/components/PrintSelectionModal'
import {
  getCustomTemplateTarget,
  readCustomTemplateLayout,
  getStoredCustomTemplateLabel,
  type StoredCustomTemplateRow,
} from '@/lib/customTemplates'
import { loadPostalShipmentLabelTemplates } from '@/lib/postalShipmentLabelTemplates'
import { useWorkspacePermissions } from '@/permissions'
import { useWorkspace } from '@/workspace'
import {
  usePostalDetail,
  usePostalEvents,
  usePostalCodHistory,
  usePostalDeliveryFeeHistory,
  usePostalLocationCatalog,
  postalCommand,
} from '@/local-db/postal'
import {
  availableOperations,
  formatPostalShipmentId,
  locationLabel,
  postalShipmentSizeTranslationKey,
  emptyPostalLocationCatalog,
} from '@/postal/domain'
import { PostalError, PostalLoading } from '@/postal/shared'
import {
  preparePostalCustomLabel,
  preparePostalLabel,
  type PostalShipmentLabelSize,
} from '@/postal/printing'
import { RecipientContactFlow } from '@/postal/RecipientContactFlow'
import { ShipmentForm } from '@/postal/ShipmentForm'
import { CreateShipmentFlow } from '@/postal/CreateShipmentFlow'
import { ShipmentTimeline } from '@/postal/ShipmentTimeline'
import { ShipmentArchiveDialog } from '@/postal/ShipmentArchiveDialog'
import { ShipmentRestoreDialog } from '@/postal/ShipmentRestoreDialog'
import { OperationDialog } from '@/postal/OperationDialog'
import { CodPaymentDialog } from '@/postal/CodPaymentDialog'
import { usePostalInternalExpense, type PostalInternalExpense } from '@/local-db/postalInternalExpenses'
import { canReadPostalStatement } from '@/local-db/postalStatementData'
import { ShipmentQr } from '@/postal/ShipmentLabel'
import { ShipmentAttachmentsDialog } from '@/ui/components/postal/ShipmentAttachmentsDialog'
import { cleanupDeletedShipmentAttachments } from '@/postal/shipmentAttachments'

function PostalAmountMetric({
  label,
  value,
  language,
  currency,
  highlighted = false,
}: {
  label: string
  value: number
  language: string
  currency: string
  highlighted?: boolean
}) {
  return (
    <div
      className={`rounded-lg border p-3 ${highlighted ? 'border-primary/30 bg-primary/5' : 'bg-muted/20'}`}
    >
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-1 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className="text-lg font-semibold tabular-nums">
          {value.toLocaleString(language)}
        </span>
        <span className="text-xs font-medium text-muted-foreground">
          {currency}
        </span>
      </dd>
    </div>
  )
}

export default function PostalShipmentPage({
  shipmentId,
}: {
  shipmentId: string
}) {
  const { t, i18n } = useTranslation()
  const { toast } = useToast()
  const scope = usePostalScope()
  const locationCatalogQuery = usePostalLocationCatalog(scope)
  const locationCatalog = locationCatalogQuery.data ?? emptyPostalLocationCatalog
  const { workspaceName } = useWorkspace()
  const { permissionKeys } = useWorkspacePermissions()
  const canPrint = !permissionKeys.includes('global.NOprint')
  const [, navigate] = useLocation()
  const detail = usePostalDetail(scope, shipmentId)
  const shipmentUuid = detail.data?.shipment.id ?? ''
  const history = usePostalEvents(scope, shipmentUuid)
  const codHistory = usePostalCodHistory(scope, shipmentUuid)
  const deliveryFeeHistory = usePostalDeliveryFeeHistory(scope, shipmentUuid)
  const canAccessInternalExpense = canReadPostalStatement(scope)
  const internalExpenseQuery = usePostalInternalExpense(scope, shipmentUuid)
  const internalExpense = canAccessInternalExpense ? internalExpenseQuery.data?.expense : null
  const [payout, setPayout] = useState<PostalInternalExpense | null>(null)
  const [edit, setEdit] = useState(false)
  const [copy, setCopy] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [print, setPrint] = useState(false)
  const [qr, setQr] = useState(false)
  const [attachmentsOpen, setAttachmentsOpen] = useState(false)
  const [contact, setContact] = useState(false)
  const [archiveTarget, setArchiveTarget] = useState<boolean | null>(null)
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [operation, setOperation] = useState('')
  const [payment, setPayment] = useState<
    'collection' | 'settlement' | 'delivery_fee' | null
  >(null)
  const [shipmentLabelTemplates, setShipmentLabelTemplates] = useState<StoredCustomTemplateRow[]>([])
  const action = usePostalAction()
  useEffect(() => {
    let isCurrent = true
    setShipmentLabelTemplates([])
    void loadPostalShipmentLabelTemplates(scope.workspaceId).then((result) => {
      if (isCurrent && !result.failed) setShipmentLabelTemplates(result.templates)
    })
    return () => {
      isCurrent = false
    }
  }, [scope.workspaceId])
  if (detail.isPending) return <PostalLoading />
  if (detail.error || !detail.data)
    return <PostalError retry={() => void detail.refetch()} />
  const { shipment, transfer, arrivedBranchName, summary, organizationName, organizationPhoneNumber, attachmentCount } = detail.data
  const cod = codHistory.data?.pages.flat() ?? []
  const deliveryFeeRecords = deliveryFeeHistory.data?.pages.flat() ?? []
  const operations = availableOperations(shipment, transfer, scope.role)
  const operationIcons: Record<string, typeof PackageCheck> = {
    receive: PackageCheck,
    dispatch: Truck,
    out_for_delivery: Truck,
    postpone_delivery: CalendarClock,
    arrive: Warehouse,
    deliver: CheckCircle2,
    authorize_transfer: ShieldCheck,
    cancel_transfer: CircleX,
    cancel: Ban,
  }
  const canEdit =
    shipment.state !== 'cancelled' &&
    (scope.role === 'admin' ||
      (scope.role === 'merchant' && shipment.state === 'draft'))
  const collected = summary.collected
  const settled = summary.settled
  const deliveryFeeCollected = summary.deliveryFeeCollected
  const deliveryFeeRemaining = Math.max(
    0,
    Number(shipment.delivery_fee ?? 0) - deliveryFeeCollected,
  )
  const events = history.data?.pages.flat() ?? []
  const shipmentLabelTemplateOptions = shipmentLabelTemplates.flatMap((template) => {
    const target = getCustomTemplateTarget(template.module_type_key)
    const layout = readCustomTemplateLayout(template)
    if (!target?.page || !layout) return []
    return [{
      format: 'label' as const,
      template,
      label: getStoredCustomTemplateLabel(template),
      description: t('postal.customLabelTemplateDescription', {
        width: target.page.widthMm,
        height: target.page.heightMm,
      }),
      primary: template.primary,
    }]
  })
  const openPrint = (labelSize: PostalShipmentLabelSize) => {
    setPrint(false)
    preparePostalLabel(shipment, scope.workspaceId, t, {
      organizationName,
      organizationPhoneNumber,
      workspaceName: workspaceName || 'Atlas',
    }, labelSize, locationCatalog)
    navigate('/print-preview-editor')
  }
  const openCustomLabelPrint = (template: StoredCustomTemplateRow) => {
    preparePostalCustomLabel(shipment, scope.workspaceId, {
      organizationName,
      organizationPhoneNumber,
      workspaceName: workspaceName || 'Atlas',
    }, template, i18n.language, locationCatalog)
    setPrint(false)
    navigate('/print-preview-editor')
  }
  return (
    <div className="w-full min-w-0 space-y-5 p-3 sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <Button
            variant="outline"
            size="icon"
            aria-label={t('postal.back')}
            onClick={() => navigate('/post-service')}
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <h1 className="flex items-center gap-2 text-xl font-bold sm:text-2xl">
              <PackageCheck className="h-6 w-6 text-primary" />
              {t('postal.shipmentDetails')}
            </h1>
            <ModulePageFreshness
              tableNames={[
                'postal_shipments',
                'postal_events',
                'postal_cod_records',
                'postal_delivery_fee_records',
                'postal_transfers',
                'postal_locations',
                'postal_governorates',
                'postal_shipment_tariffs',
              ]}
            />
          </div>
        </div>
        <Button
          size="lg"
          className="w-full gap-2 shadow-sm sm:w-auto"
          disabled={!canPrint}
          onClick={() => setPrint(true)}
        >
          <Printer className="h-5 w-5" />
          {t('postal.printQr')}
        </Button>
      </header>
      <div className="flex flex-wrap gap-2">
        <span className="inline-flex items-center rounded-full bg-primary/10 px-3 text-sm font-semibold">
          {shipment.state === 'arrived' && arrivedBranchName
            ? t('postal.states.arrivedWithBranch', { branch: arrivedBranchName })
            : t(`postal.states.${shipment.state}`)}
        </span>
        {scope.role === 'admin' && (shipment.state === 'cancelled' || shipment.is_archive) && (
          <Button
            variant="outline"
            onClick={() => setArchiveTarget(!shipment.is_archive)}
          >
            {shipment.is_archive ? (
              <RotateCcw className="me-2 h-4 w-4" />
            ) : (
              <Archive className="me-2 h-4 w-4" />
            )}
            {t(`postal.archive.${shipment.is_archive ? 'unarchiveAction' : 'archiveAction'}`)}
          </Button>
        )}
        {scope.role === 'admin' && shipment.state === 'cancelled' && (
          <Button variant="outline" onClick={() => setRestoreOpen(true)}>
            <RotateCcw className="me-2 h-4 w-4" aria-hidden="true" />
            {t('postal.restoreDraft.action')}
          </Button>
        )}
        {canEdit && (
          <Button variant="outline" onClick={() => setEdit(true)}>
            <Pencil className="me-2 h-4 w-4" />
            {t('postal.editShipment')}
          </Button>
        )}
        {shipment.state === 'draft' && scope.role !== 'office' && (
          <Button
            variant="outline"
            disabled={action.busy}
            onClick={() => setDeleting(true)}
          >
            <Trash2 className="me-2 h-4 w-4" />
            {t('common.delete')}
          </Button>
        )}
        <Button variant="outline" onClick={() => setQr(true)}>
          <QrCode className="me-2 h-4 w-4" />
          {t('postal.shipmentQr')}
        </Button>
        <Button
          variant="outline"
          className="gap-2"
          disabled={attachmentCount === 0}
          onClick={() => setAttachmentsOpen(true)}
        >
          <Images className="h-4 w-4" aria-hidden="true" />
          {t('postal.attachments.view')}
          <Badge variant="secondary" className="tabular-nums">{attachmentCount}</Badge>
        </Button>
        <Button
          variant="outline"
          size="icon"
          aria-label={t('postal.contactRecipient')}
          title={t('postal.contactRecipient')}
          onClick={() => setContact(true)}
        >
          <Phone className="h-4 w-4" />
        </Button>
        {scope.role === 'merchant' && (
          <Button variant="outline" onClick={() => setCopy(true)}>
            <Copy className="me-2 h-4 w-4" />
            {t('postal.createShipment')}
          </Button>
        )}
      </div>
      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_300px] lg:items-start">
        <div className="space-y-4">
          <Card>
            <CardContent className="grid gap-5 p-5 sm:grid-cols-2">
              {[
                ['shipmentId', formatPostalShipmentId(shipment)],
                ['recipient_name', shipment.recipient_name],
                ['primary_phone', shipment.primary_phone],
                ['backup_phone', shipment.backup_phone],
                [
                  'governorate',
                  locationLabel(shipment.governorate, i18n.language, undefined, locationCatalog),
                ],
                [
                  'area',
                  locationLabel(
                    shipment.area,
                    i18n.language,
                    shipment.governorate,
                    locationCatalog,
                  ),
                ],
                ['address', shipment.address],
                ...(shipment.shipment_size
                  ? [[
                      'shipmentSize',
                      t(postalShipmentSizeTranslationKey(
                        shipment.governorate,
                        shipment.shipment_size,
                        shipment.delivery_fee_tariff ?? shipment.delivery_fee,
                        shipment.tariff_zone,
                        locationCatalog,
                      )),
                    ]]
                  : []),
                ...(shipment.tariff_zone
                  ? [[
                      'tariffZone',
                      t(`postal.tariffZones.${shipment.tariff_zone}`),
                    ]]
                  : []),
                [
                  'codAmount',
                  `${shipment.cod_amount.toLocaleString(i18n.language)} ${t('postal.iqd')}`,
                ],
                ...(shipment.delivery_fee !== null &&
                shipment.delivery_fee !== undefined
                  ? [
                      [
                        'deliveryFee',
                        `${shipment.delivery_fee.toLocaleString(i18n.language)} ${t('postal.iqd')}`,
                      ],
                      [
                        'totalAtDelivery',
                        `${(shipment.cod_amount + shipment.delivery_fee).toLocaleString(i18n.language)} ${t('postal.iqd')}`,
                      ],
                    ]
                  : []),
                ['pieces', shipment.pieces?.toLocaleString(i18n.language)],
                [
                  'fragility',
                  t(shipment.fragile ? 'postal.fragile' : 'postal.nonFragile'),
                ],
                ['driver', shipment.driver_name],
                ['deliveryNotes', shipment.delivery_notes],
                [
                  'createdAt',
                  new Date(shipment.created_at).toLocaleString(i18n.language),
                ],
              ]
                .filter(
                  ([, value]) =>
                    value !== null && value !== undefined && value !== '',
                )
                .map(([key, value]) => (
                  <div className="min-w-0" key={key}>
                    <p className="text-xs font-medium text-muted-foreground">
                      {t(`postal.${key}`)}
                    </p>
                    <p
                      className="mt-1 break-words text-sm font-semibold"
                      dir={
                        key?.includes('phone') || key === 'shipmentId'
                          ? 'ltr'
                          : undefined
                      }
                    >
                      {value}
                    </p>
                  </div>
                ))}
            </CardContent>
          </Card>
          <section className="overflow-hidden rounded-xl border bg-card shadow-sm">
            <div className="flex items-center gap-3 border-b bg-muted/30 px-4 py-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Wallet className="h-5 w-5" />
              </span>
              <h2 className="font-semibold">{t('postal.cod')}</h2>
            </div>
            <div className="space-y-4 p-4">
              <dl className="grid gap-3 sm:grid-cols-3">
                <PostalAmountMetric
                  label={t('postal.collected')}
                  value={collected}
                  language={i18n.language}
                  currency={t('postal.iqd')}
                />
                <PostalAmountMetric
                  label={t('postal.settled')}
                  value={settled}
                  language={i18n.language}
                  currency={t('postal.iqd')}
                />
                <PostalAmountMetric
                  label={t('postal.remaining')}
                  value={shipment.cod_amount - settled}
                  language={i18n.language}
                  currency={t('postal.iqd')}
                  highlighted
                />
              </dl>
              {shipment.state === 'delivered' && scope.role !== 'merchant' && (
                <div className="flex flex-wrap justify-end gap-2 border-t pt-4">
                  <Button
                    className="w-full gap-2 shadow-sm sm:w-auto"
                    disabled={collected === shipment.cod_amount}
                    onClick={() => setPayment('collection')}
                  >
                    <ArrowDownLeft className="h-4 w-4" />
                    {t('postal.collection')}
                  </Button>
                  {scope.role === 'admin' && (
                    <Button
                      variant="outline"
                      className="w-full gap-2 sm:w-auto"
                      disabled={collected === settled}
                      onClick={() => setPayment('settlement')}
                    >
                      <ArrowUpRight className="h-4 w-4" />
                      {t('postal.settlement')}
                    </Button>
                  )}
                </div>
              )}
              {cod.length > 0 && (
                <div className="divide-y rounded-lg border">
                  {cod.map((record) => {
                    const Icon =
                      record.kind === 'collection' ? ArrowDownLeft : ArrowUpRight
                    return (
                      <div
                        key={record.id}
                        className="flex flex-wrap items-center justify-between gap-3 p-3"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                            <Icon className="h-4 w-4" />
                          </span>
                          <div className="min-w-0">
                            <p className="text-sm font-medium">
                              {t(`postal.${record.kind}`)}
                            </p>
                            <time
                              className="text-xs text-muted-foreground"
                              dateTime={record.created_at}
                            >
                              {new Date(record.created_at).toLocaleString(
                                i18n.language,
                              )}
                            </time>
                          </div>
                        </div>
                        <strong className="text-sm tabular-nums">
                          {Number(record.signed_amount).toLocaleString(
                            i18n.language,
                          )}{' '}
                          <span className="font-medium text-muted-foreground">
                            {t('postal.iqd')}
                          </span>
                        </strong>
                      </div>
                    )
                  })}
                </div>
              )}
              {codHistory.isLoading && <PostalLoading />}
              {codHistory.error && (
                <PostalError retry={() => void codHistory.refetch()} />
              )}
              {codHistory.hasNextPage && (
                <Button
                  variant="outline"
                  className="gap-2"
                  disabled={codHistory.isFetchingNextPage}
                  onClick={() => void codHistory.fetchNextPage()}
                >
                  {codHistory.isFetchingNextPage ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ChevronDown className="h-4 w-4" />
                  )}
                  {t('postal.loadMore')}
                </Button>
              )}
            </div>
          </section>
        </div>
        <aside className="space-y-4">
          {!!operations.length && (
            <section
              aria-labelledby="shipment-operations-heading"
              className="overflow-hidden rounded-xl border bg-card shadow-sm"
            >
              <div className="flex items-center gap-3 border-b bg-muted/30 p-4">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <MapPin className="h-5 w-5" />
                </span>
                <h2
                  id="shipment-operations-heading"
                  className="font-semibold"
                >
                  {t('postal.operationsTitle')}
                </h2>
              </div>
              <div className="grid gap-2 p-3">
                {operations.map((op, index) => {
                  const Icon = operationIcons[op] ?? ShieldCheck
                  const destructive = ['cancel', 'cancel_transfer'].includes(op)
                  const postponed = op === 'postpone_delivery'
                  return (
                    <Button
                      key={op}
                      variant={
                        postponed
                          ? 'outline'
                          : destructive
                            ? 'destructive'
                            : index === 0
                              ? 'default'
                              : 'outline'
                      }
                      className={`group h-auto min-h-12 w-full justify-start gap-3 whitespace-normal px-3 py-2.5 text-start ${postponed ? 'border-yellow-400 bg-yellow-400 text-yellow-950 hover:bg-yellow-500 hover:text-yellow-950 dark:border-yellow-400 dark:bg-yellow-400 dark:text-yellow-950 dark:hover:bg-yellow-500' : ''}`}
                      onClick={() => setOperation(op)}
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      <span className="min-w-0 flex-1">
                        {t(`postal.operations.${op}`)}
                      </span>
                      <ArrowRight className="h-4 w-4 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5 rtl:rotate-180 rtl:group-hover:-translate-x-0.5" />
                    </Button>
                  )
                })}
              </div>
            </section>
          )}
          <Card>
            <CardContent className="flex flex-col items-center justify-center gap-3 p-4">
              <ShipmentQr qrId={shipment.qr_id} />
              <p className="text-center text-xs text-muted-foreground">
                {t('postal.qrHint')}
              </p>
            </CardContent>
          </Card>
        </aside>
      </div>
      {shipment.delivery_fee !== null && shipment.delivery_fee !== undefined && (
        <section className="overflow-hidden rounded-xl border bg-card shadow-sm">
          <div className="flex items-center gap-3 border-b bg-muted/30 px-4 py-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Receipt className="h-5 w-5" />
            </span>
            <h2 className="font-semibold">{t('postal.deliveryFeeTitle')}</h2>
          </div>
          <div className="space-y-4 p-4">
            <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <PostalAmountMetric
                label={t('postal.deliveryFee')}
                value={shipment.delivery_fee}
                language={i18n.language}
                currency={t('postal.iqd')}
              />
              <PostalAmountMetric
                label={t('postal.deliveryFeeCollected')}
                value={deliveryFeeCollected}
                language={i18n.language}
                currency={t('postal.iqd')}
              />
              <PostalAmountMetric
                label={t('postal.deliveryFeeRemaining')}
                value={deliveryFeeRemaining}
                language={i18n.language}
                currency={t('postal.iqd')}
                highlighted
              />
              <PostalAmountMetric
                label={t('postal.totalAtDelivery')}
                value={shipment.cod_amount + shipment.delivery_fee}
                language={i18n.language}
                currency={t('postal.iqd')}
              />
            </dl>
            {shipment.state !== 'delivered' && (
              <div className="flex items-start gap-2 rounded-lg bg-muted/40 p-3 text-sm text-muted-foreground">
                <Clock3 className="mt-0.5 h-4 w-4 shrink-0" />
                <p>{t('postal.deliveryFeeCollectedOnDelivery')}</p>
              </div>
            )}
            {shipment.state === 'delivered' &&
              scope.role !== 'merchant' &&
              deliveryFeeRemaining > 0 && (
                <div className="flex justify-end border-t pt-4">
                  <Button
                    className="w-full gap-2 shadow-sm sm:w-auto"
                    onClick={() => setPayment('delivery_fee')}
                  >
                    <CircleDollarSign className="h-4 w-4" />
                    {t('postal.recordDeliveryFee')}
                  </Button>
                </div>
              )}
            {deliveryFeeRecords.length > 0 && (
              <div className="divide-y rounded-lg border">
                {deliveryFeeRecords.map((record) => (
                  <div
                    key={record.id}
                    className="flex flex-wrap items-center justify-between gap-3 p-3"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                        <ArrowDownLeft className="h-4 w-4" />
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-medium">
                          {t('postal.deliveryFeeCollection')}
                        </p>
                        <time
                          className="text-xs text-muted-foreground"
                          dateTime={record.created_at}
                        >
                          {new Date(record.created_at).toLocaleString(
                            i18n.language,
                          )}
                        </time>
                      </div>
                    </div>
                    <strong className="text-sm tabular-nums">
                      {record.signed_amount.toLocaleString(i18n.language)}{' '}
                      <span className="font-medium text-muted-foreground">
                        {t('postal.iqd')}
                      </span>
                    </strong>
                  </div>
                ))}
              </div>
            )}
            {deliveryFeeHistory.isLoading && <PostalLoading />}
            {deliveryFeeHistory.error && (
              <PostalError retry={() => void deliveryFeeHistory.refetch()} />
            )}
            {deliveryFeeHistory.hasNextPage && (
              <Button
                variant="outline"
                className="gap-2"
                disabled={deliveryFeeHistory.isFetchingNextPage}
                onClick={() => void deliveryFeeHistory.fetchNextPage()}
              >
                {deliveryFeeHistory.isFetchingNextPage ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ChevronDown className="h-4 w-4" />
                )}
                {t('postal.loadMore')}
              </Button>
            )}
          </div>
        </section>
      )}
      {canAccessInternalExpense && (
        internalExpenseQuery.isPending ? <PostalLoading />
          : internalExpenseQuery.error ? <PostalError retry={() => void internalExpenseQuery.refetch()} />
            : internalExpense && (
              <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-5">
                <h2 className="flex items-center gap-2 font-semibold">
                  <Truck className="h-5 w-5 text-primary" aria-hidden="true" />
                  {t('postal.internalExpense.title')}
                </h2>
                <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="min-w-0">
                    <dt className="text-sm text-muted-foreground">{t('postal.internalExpense.branch')}</dt>
                    <dd className="break-words font-medium">{internalExpense.branch_name}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-sm text-muted-foreground">{t('postal.internalExpense.payee')}</dt>
                    <dd className="break-words font-medium">{internalExpense.payee}</dd>
                  </div>
                  {([
                    ['deliveryFee', internalExpense.delivery_fee ?? 0],
                    ['amount', internalExpense.amount],
                    ['paid', internalExpense.paid],
                    ['received', internalExpense.received],
                    ['companyOwes', internalExpense.payable_due],
                    ['payeeOwes', internalExpense.receivable_due],
                  ] as const).map(([label, amount]) => (
                    <div key={label}>
                      <dt className="text-sm text-muted-foreground">{t(`postal.internalExpense.${label}`)}</dt>
                      <dd className="font-medium tabular-nums">
                        <bdi>{amount.toLocaleString(i18n.language)} {t('postal.iqd')}</bdi>
                      </dd>
                    </div>
                  ))}
                </dl>
                {internalExpense.amount_due === 0 && (
                  <p className="rounded-lg bg-muted/50 p-3 text-sm font-medium text-muted-foreground">
                    {t('postal.internalExpense.settled')}
                  </p>
                )}
                {internalExpense.amount_due !== 0 && (
                  <div className="flex justify-end border-t pt-4">
                    <Button className="w-full gap-2 sm:w-auto" disabled={internalExpenseQuery.isFetching}
                      onClick={() => setPayout(internalExpense)}>
                      <CircleDollarSign className="h-4 w-4" aria-hidden="true" />
                      {t(internalExpense.amount_due > 0
                        ? 'postal.internalExpense.recordPayout'
                        : 'postal.internalExpense.recordCollection')}
                    </Button>
                  </div>
                )}
              </section>
            )
      )}
      {history.isLoading ? (
        <PostalLoading />
      ) : history.error ? (
        <PostalError retry={() => void history.refetch()} />
      ) : (
        <>
          <ShipmentTimeline
            events={events}
            state={shipment.state}
            complete={!history.hasNextPage}
            showActor={scope.role === 'admin'}
          />
          {history.hasNextPage && (
            <Button
              variant="outline"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              {t('postal.loadMore')}
            </Button>
          )}
        </>
      )}
      {edit && (
        <ShipmentForm
          scope={scope}
          editing
          source={shipment}
          financialAmountsLocked={
            shipment.state === 'delivered' ||
            shipment.state === 'cancelled' ||
            summary.collected !== 0 ||
            summary.settled !== 0 ||
            deliveryFeeCollected !== 0
          }
          onClose={() => setEdit(false)}
          onSaved={() => setEdit(false)}
        />
      )}
      {copy && (
        <CreateShipmentFlow
          scope={scope}
          onClose={() => setCopy(false)}
          onSaved={(s) => {
            setCopy(false)
            navigate(`/post-service/shipments/${formatPostalShipmentId(s)}`)
          }}
        />
      )}
      {operation && (
        <OperationDialog
          key={operation}
          scope={scope}
          shipment={shipment}
          transfer={transfer}
          operation={operation}
          onSuccess={operation === 'receive' ? () => setOperation('authorize_transfer') : undefined}
          onClose={() => setOperation('')}
        />
      )}
      {payment && (
        <CodPaymentDialog
          scope={scope}
          shipment={shipment}
          summary={summary}
          kind={payment}
          onClose={() => setPayment(null)}
        />
      )}
      {canAccessInternalExpense && payout?.shipment_id === shipment.id && (
        <CodPaymentDialog
          scope={scope}
          shipment={shipment}
          summary={summary}
          kind="internal_delivery_expense"
          internalExpense={payout}
          onClose={() => setPayout(null)}
        />
      )}
      <DeleteConfirmationDialog
        isOpen={deleting}
        isLoading={action.busy}
        onClose={() => {
          if (!action.busy) setDeleting(false)
        }}
        itemName={shipment.recipient_name}
        onConfirm={() =>
          void action.run(
            `delete:${shipment.id}:${shipment.revision}`,
            async (request) => {
              await postalCommand(
                scope,
                'delete_draft',
                { id: shipment.id, revision: shipment.revision },
                request,
              )
              const cleaned = await cleanupDeletedShipmentAttachments(scope.workspaceId, shipment.id)
              if (!cleaned) {
                toast({
                  title: t('common.error'),
                  description: t('postal.attachments.errors.cleanupFailed'),
                  variant: 'destructive',
                })
              }
              navigate('/post-service')
            },
          )
        }
      />
      <ShipmentAttachmentsDialog
        open={attachmentsOpen}
        onOpenChange={setAttachmentsOpen}
        workspaceId={scope.workspaceId}
        shipmentId={shipment.id}
      />
      {scope.role === 'admin' && (
        <ShipmentArchiveDialog
          scope={scope}
          shipment={archiveTarget !== null ? shipment : null}
          isArchive={archiveTarget ?? true}
          onClose={() => setArchiveTarget(null)}
        />
      )}
      {scope.role === 'admin' && (
        <ShipmentRestoreDialog
          scope={scope}
          shipment={restoreOpen ? shipment : null}
          onClose={() => setRestoreOpen(false)}
        />
      )}
      <PrintSelectionModal
        isOpen={print}
        onClose={() => setPrint(false)}
        nativeOptions={[
          {
            format: 'label',
            label: t('postal.shipmentLabel'),
            description: t('postal.labelSize'),
            nativeTemplateKey: 'postal-standard-shipment-label',
          },
          {
            format: 'label',
            label: t('postal.smallShipmentLabel'),
            description: t('postal.smallShipmentLabelSize'),
            nativeTemplateKey: 'postal-small-shipment-label',
          },
        ]}
        templateOptions={shipmentLabelTemplateOptions}
        onSelect={(_, template, nativeTemplateKey) => {
          if (template) {
            openCustomLabelPrint(template)
            return
          }
          openPrint(
            nativeTemplateKey === 'postal-small-shipment-label'
              ? 'small'
              : 'standard',
          )
        }}
      />
      <SmallDialog open={qr} onOpenChange={setQr}>
        <SmallDialogContent>
          <SmallDialogHeader>
            <SmallDialogTitle>{t('postal.shipmentQr')}</SmallDialogTitle>
          </SmallDialogHeader>
          <SmallDialogBody className="flex flex-col items-center gap-4">
            <ShipmentQr qrId={shipment.qr_id} />
            <Button
              className="w-full"
              disabled={!canPrint}
              onClick={() => {
                setQr(false)
                setPrint(true)
              }}
            >
              <Printer className="me-2 h-4 w-4" />
              {t('postal.printQr')}
            </Button>
          </SmallDialogBody>
        </SmallDialogContent>
      </SmallDialog>
      {contact && (
        <RecipientContactFlow
          primary={shipment.primary_phone}
          backup={shipment.backup_phone}
          onClose={() => setContact(false)}
        />
      )}
    </div>
  )
}
