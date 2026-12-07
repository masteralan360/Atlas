import { usePostalAction } from './usePostalAccess'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowDownLeft, ArrowUpRight, Check, Loader2, ShieldCheck } from 'lucide-react'
import {
  AppDialog,
  AppDialogBody,
  AppDialogContent,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
  Button,
  Input,
  Label,
  Textarea,
} from '@/ui/components'
import {
  postalCommand,
  usePrimaryPostalBranch,
  usePostalPage,
  usePostalLocationCatalog,
  type PostalScope,
} from '@/local-db/postal'
/* Driver selection is temporarily disabled together with its field below.
import { searchPostalDrivers } from '@/local-db/postal'
import type { BusinessPartner } from '@/local-db/models'
import { PartnerAutocompleteInput } from '@/ui/components/crm/PartnerAutocompleteInput'
import { useWorkspace } from '@/workspace'
import { useWorkspacePermissions } from '@/permissions'
*/
import type { PostalShipment, PostalBranch, PostalTransfer } from './domain'
import {
  emptyPostalLocationCatalog,
  findPostalTariff,
  formatPostalShipmentId,
  postalTariffOptions,
  type PostalTariffOption,
} from './domain'
import { BranchPicker } from './shared'
import { ShipmentTariffSelector } from './ShipmentTariffSelector'

export function OperationDialog({
  scope,
  shipment,
  transfer,
  operation,
  titleShipmentId,
  bulkShipments,
  bulkDestinationBranchId,
  bulkProgress,
  onBulkConfirm,
  onSuccess,
  onClose,
}: {
  scope: PostalScope
  shipment: PostalShipment
  transfer?: PostalTransfer
  operation: string
  titleShipmentId?: string
  bulkShipments?: PostalShipment[]
  bulkDestinationBranchId?: string | null
  bulkProgress?: {
    completed: number
    total: number
    currentShipment: string | null
    phase: 'receiving' | 'advancing' | 'printing'
  } | null
  onBulkConfirm?: (input: {
    branch: PostalBranch
    tariffs: Record<string, PostalTariffOption | null>
    notes: string
  }) => Promise<void>
  onSuccess?: () => void
  onClose: () => void
}) {
  const { t, i18n } = useTranslation()
  const locationCatalogQuery = usePostalLocationCatalog(scope)
  const locationCatalog = locationCatalogQuery.data ?? emptyPostalLocationCatalog
  const needsBranch =
    operation === 'receive' ||
    operation === 'authorize_transfer' ||
    operation === 'arrive'
  const destinationId = transfer?.destination_id
  const [branch, setBranch] = useState<PostalBranch | null>(null)
  const branchWasManuallySelected = useRef(false)
  const [internalExpenseDigits, setInternalExpenseDigits] = useState('')
  const arrivalDestinationQuery = usePostalPage<PostalBranch>(
    {
      ...scope,
      kind: 'branches',
      branchId: destinationId,
      search: '',
      page: 1,
      pageSize: 1,
    },
    operation === 'arrive' && !!destinationId,
  )
  const primaryBranch = usePrimaryPostalBranch(
    scope,
    needsBranch && operation !== 'arrive',
  )
  const [selectedTariff, setSelectedTariff] = useState<PostalTariffOption | null>(null)
  const [bulkTariffs, setBulkTariffs] = useState<Record<string, PostalTariffOption | null>>({})
  const isBulkReceive = operation === 'receive' && !!bulkShipments?.length && !!onBulkConfirm
  const receiveShipments = isBulkReceive ? bulkShipments ?? [shipment] : [shipment]
  const tariffInitialized = useRef(false)
  useEffect(() => {
    if (!locationCatalogQuery.data || tariffInitialized.current) return
    tariffInitialized.current = true
    setSelectedTariff(
      findPostalTariff(
        shipment.governorate,
        shipment.area,
        shipment.shipment_size,
        shipment.delivery_fee_tariff ?? shipment.delivery_fee,
        locationCatalogQuery.data,
        true,
      ),
    )
  }, [locationCatalogQuery.data, shipment])
  useEffect(() => {
    if (!isBulkReceive || !locationCatalogQuery.data) return
    setBulkTariffs((current) => {
      const next = { ...current }
      for (const currentShipment of receiveShipments) {
        if (Object.prototype.hasOwnProperty.call(next, currentShipment.id)) continue
        next[currentShipment.id] = findPostalTariff(
          currentShipment.governorate,
          currentShipment.area,
          currentShipment.shipment_size,
          currentShipment.delivery_fee_tariff ?? currentShipment.delivery_fee,
          locationCatalogQuery.data,
          true,
        )
      }
      return next
    })
  }, [isBulkReceive, receiveShipments, locationCatalogQuery.data])
  useEffect(() => {
    branchWasManuallySelected.current = false
    setBranch(null)
  }, [operation, destinationId])
  useEffect(() => {
    if (
      !needsBranch ||
      branchWasManuallySelected.current
    )
      return
    if (operation === 'arrive') {
      const destination = arrivalDestinationQuery.data?.rows[0]
      if (destination) setBranch(destination)
      return
    }
    if (!primaryBranch.isFetched) return
    if (primaryBranch.data) {
      setBranch(primaryBranch.data)
    }
  }, [
    needsBranch,
    operation,
    primaryBranch.data,
    primaryBranch.isFetched,
    arrivalDestinationQuery.data,
  ])
  const [notes, setNotes] = useState('')
  /* Restore with the driver selector when driver assignment is enabled again.
  const [driver, setDriver] = useState<BusinessPartner | null>(null)
  const [driverText, setDriverText] = useState('')
  const { hasFeature } = useWorkspace()
  const { hasPermission } = useWorkspacePermissions()
  const canAssignDriver =
    operation === 'out_for_delivery' &&
    hasFeature('agents') &&
    hasPermission('agents.access')
  */
  const action = usePostalAction()
  const persistedTariff = locationCatalogQuery.data
    ? findPostalTariff(
        shipment.governorate,
        shipment.area,
        shipment.shipment_size,
        shipment.delivery_fee_tariff ?? shipment.delivery_fee,
        locationCatalogQuery.data,
        true,
      )
    : null
  const tariffs = operation === 'receive'
    ? postalTariffOptions(shipment.governorate, shipment.area, locationCatalog)
    : []
  if (
    operation === 'receive' && persistedTariff &&
    !tariffs.some((option) => option.size === persistedTariff.size && option.fee === persistedTariff.fee)
  ) tariffs.push(persistedTariff)
  const tariff = findPostalTariff(
    shipment.governorate,
    shipment.area,
    selectedTariff?.size,
    selectedTariff?.fee,
    locationCatalog,
  ) ?? (
    persistedTariff &&
      selectedTariff?.size === persistedTariff.size &&
      selectedTariff?.fee === persistedTariff.fee
      ? persistedTariff
      : null
  )
  const validBranch =
    !!branch &&
    (operation === 'arrive' || branch.active) &&
    !(operation === 'receive' && isBulkReceive && bulkDestinationBranchId === branch.id) &&
    (operation !== 'authorize_transfer' ||
      branch.id !== shipment.current_branch_id) &&
    (operation !== 'arrive' || branch.id === transfer?.destination_id)
  const requiresInternalExpense =
    operation === 'authorize_transfer' &&
    branch?.track_internal_delivery_expenses === true
  const internalExpenseAmount =
    internalExpenseDigits === '' ? null : Number(internalExpenseDigits)
  const validInternalExpenseAmount =
    !requiresInternalExpense ||
    (internalExpenseAmount !== null &&
      Number.isSafeInteger(internalExpenseAmount) &&
      internalExpenseAmount > 0 &&
      internalExpenseAmount <= 999999999999)
  const deliveryExpenseBalance =
    Number(shipment.delivery_fee ?? 0) - (internalExpenseAmount ?? 0)
  const deliveryExpenseBalanceLabel = deliveryExpenseBalance > 0
    ? 'postal.internalExpense.companyOwes'
    : deliveryExpenseBalance < 0
      ? 'postal.internalExpense.payeeOwes'
      : 'postal.internalExpense.settled'
  const validReceiveFee =
    !!tariff || (shipment.delivery_fee_addon ?? 0) > 0
  const receiveTariffFor = (currentShipment: PostalShipment) => {
    const selected = isBulkReceive ? bulkTariffs[currentShipment.id] : selectedTariff
    const existing = findPostalTariff(
      currentShipment.governorate,
      currentShipment.area,
      currentShipment.shipment_size,
      currentShipment.delivery_fee_tariff ?? currentShipment.delivery_fee,
      locationCatalog,
      true,
    )
    const options = postalTariffOptions(
      currentShipment.governorate,
      currentShipment.area,
      locationCatalog,
    )
    if (existing && !options.some((option) => option.size === existing.size && option.fee === existing.fee)) {
      options.push(existing)
    }
    return findPostalTariff(
      currentShipment.governorate,
      currentShipment.area,
      selected?.size,
      selected?.fee,
      locationCatalog,
      true,
    ) ?? (selected === null ? null : existing)
  }
  const validBulkReceiveFees = receiveShipments.every((currentShipment) =>
    !!receiveTariffFor(currentShipment) || (currentShipment.delivery_fee_addon ?? 0) > 0,
  )
  const valid =
    // Driver selection is disabled and must not block confirmation.
    // (!driverText || !!driver) &&
    (!needsBranch || validBranch) &&
    validInternalExpenseAmount &&
    (operation !== 'receive' || (isBulkReceive ? validBulkReceiveFees : validReceiveFee)) &&
    (operation !== 'cancel' || notes.trim().length > 0)
  const payload = {
    id: shipment.id,
    revision: shipment.revision,
    expected_state: shipment.state,
    branch_id: branch?.id,
    tariff_size: tariff?.size,
    delivery_fee: tariff?.fee,
    delivery_fee_addon: shipment.delivery_fee_addon ?? 0,
    notes: notes.trim(),
    ...(requiresInternalExpense && internalExpenseAmount !== null
      ? { internal_delivery_expense: { amount: internalExpenseAmount } }
      : {}),
    // driver_id: driver?.agentFacetId,
  }
  return (
    <AppDialog
      open
      onOpenChange={(open) => {
        if (!open && !action.busy) onClose()
      }}
    >
      <AppDialogContent className={isBulkReceive ? 'max-w-4xl' : 'max-w-xl'} showCloseButton={!action.busy}>
        <AppDialogHeader>
          <AppDialogTitle>
            {isBulkReceive ? t('postal.bulk.receiveTitle') : t(`postal.operations.${operation}`)}
            {titleShipmentId ? ` (${titleShipmentId})` : ''}
          </AppDialogTitle>
        </AppDialogHeader>
        <AppDialogBody className="space-y-4" aria-busy={action.busy}>
          <p className="text-sm text-muted-foreground">
            {isBulkReceive
              ? t('postal.bulk.receiveDescription', { count: receiveShipments.length })
              : t('postal.operationHint')}
          </p>
          {bulkProgress && (
            <div className="space-y-2 rounded-lg border bg-muted/20 p-3" role="status" aria-live="polite">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Loader2 className="h-4 w-4 animate-spin text-primary" />
                {t(`postal.bulk.${bulkProgress.phase}Progress`, {
                  completed: bulkProgress.completed,
                  total: bulkProgress.total,
                })}
              </div>
              {bulkProgress.currentShipment && (
                <p className="text-xs text-muted-foreground" dir="ltr">
                  {bulkProgress.currentShipment}
                </p>
              )}
              <div className="h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                <div
                  className="h-full rounded-full bg-primary transition-[width]"
                  style={{ width: `${bulkProgress.total ? Math.min(100, (bulkProgress.completed / bulkProgress.total) * 100) : 0}%` }}
                />
              </div>
            </div>
          )}
          {operation === 'receive' && locationCatalogQuery.isPending && (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t('common.loading')}
            </p>
          )}
          {operation === 'receive' && locationCatalogQuery.error && !locationCatalogQuery.data && (
            <p className="text-sm text-destructive" role="alert">
              {t('postal.errors.locationsUnavailable')}
            </p>
          )}
          {needsBranch && (!action.busy || !isBulkReceive) && (
            <BranchPicker
              scope={scope}
              value={branch}
              label={t('postal.branch')}
              disabled={action.busy}
              fixedBranchId={operation === 'arrive' ? destinationId : undefined}
              groupInternalExpenseBranches={operation === 'authorize_transfer'}
              allowInactive={operation === 'arrive'}
              excludedBranchIds={[
                ...(operation === 'receive' && bulkDestinationBranchId ? [bulkDestinationBranchId] : []),
              ]}
              onChange={(value) => {
                branchWasManuallySelected.current = true
                if (branch?.id !== value.id) setInternalExpenseDigits('')
                setBranch(value)
              }}
            />
          )}
          {requiresInternalExpense && (
            <div className="space-y-2">
              <Label htmlFor="postal-transfer-internal-expense">
                {t('postal.internalExpense.amount')} ({t('postal.iqd')}) *
              </Label>
              <Input
                id="postal-transfer-internal-expense"
                required
                inputMode="numeric"
                dir="ltr"
                placeholder="0"
                value={
                  internalExpenseDigits
                    ? Number(internalExpenseDigits).toLocaleString('en-US')
                    : ''
                }
                disabled={action.busy}
                aria-invalid={!validInternalExpenseAmount}
                aria-describedby={
                  !validInternalExpenseAmount
                    ? 'postal-transfer-internal-expense-error'
                    : undefined
                }
                onChange={(event) => {
                  const digits = event.target.value.replace(/,/g, '')
                  if (/^\d{0,12}$/.test(digits)) setInternalExpenseDigits(digits)
                }}
              />
              {!validInternalExpenseAmount && (
                <p
                  id="postal-transfer-internal-expense-error"
                  className="text-sm text-destructive"
                  role="alert"
                >
                  {t('postal.errors.internalExpenseRequired')}
                </p>
              )}
              {validInternalExpenseAmount && internalExpenseAmount !== null && (
                <div className="rounded-xl border bg-muted/30 p-3 text-sm" aria-live="polite">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">{t('postal.internalExpense.deliveryFee')}</span>
                    <bdi className="font-medium tabular-nums">{Number(shipment.delivery_fee ?? 0).toLocaleString(i18n.language)} {t('postal.iqd')}</bdi>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">{t('postal.internalExpense.amount')}</span>
                    <bdi className="font-medium tabular-nums">{internalExpenseAmount.toLocaleString(i18n.language)} {t('postal.iqd')}</bdi>
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-3 border-t pt-2 font-semibold">
                    <span className="flex items-center gap-2">
                      {deliveryExpenseBalance > 0 ? <ArrowUpRight className="h-4 w-4 text-amber-600" aria-hidden="true" />
                        : deliveryExpenseBalance < 0 ? <ArrowDownLeft className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                          : <Check className="h-4 w-4 text-muted-foreground" aria-hidden="true" />}
                      {deliveryExpenseBalance === 0
                        ? t(deliveryExpenseBalanceLabel)
                        : `${t('postal.internalExpense.amountDue')} · ${t(deliveryExpenseBalanceLabel)}`}
                    </span>
                    <bdi className="tabular-nums">
                      {Math.abs(deliveryExpenseBalance).toLocaleString(i18n.language)} {t('postal.iqd')}
                    </bdi>
                  </div>
                </div>
              )}
            </div>
          )}
          {operation === 'receive' && isBulkReceive && !action.busy && bulkDestinationBranchId === branch?.id && (
            <p className="text-sm text-destructive" role="alert">
              {t('postal.bulk.unavailableBranch')}
            </p>
          )}
          {operation === 'receive' && (!isBulkReceive || !action.busy) && (
            isBulkReceive ? (
              <div className="space-y-4">
                {receiveShipments.map((currentShipment) => {
                  const currentTariff = receiveTariffFor(currentShipment)
                  let options = postalTariffOptions(currentShipment.governorate, currentShipment.area, locationCatalog)
                  const existing = findPostalTariff(
                    currentShipment.governorate,
                    currentShipment.area,
                    currentShipment.shipment_size,
                    currentShipment.delivery_fee_tariff ?? currentShipment.delivery_fee,
                    locationCatalog,
                    true,
                  )
                  if (existing && !options.some((option) => option.size === existing.size && option.fee === existing.fee)) options = [...options, existing]
                  return (
                    <section key={currentShipment.id} className="space-y-3 rounded-xl border p-3 sm:p-4">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <p className="font-semibold" dir="ltr">{formatPostalShipmentId(currentShipment)}</p>
                        <p className="text-sm text-muted-foreground">{currentShipment.recipient_name}</p>
                      </div>
                      <ShipmentTariffSelector
                        id={`receive-shipment-tariff-${currentShipment.id}`}
                        options={options}
                        value={currentTariff}
                        reviewing
                        required={false}
                        allowDeselect
                        disabled={action.busy || !locationCatalogQuery.data}
                        onChange={(value) => setBulkTariffs((current) => ({ ...current, [currentShipment.id]: value }))}
                      />
                      {!currentTariff && (currentShipment.delivery_fee_addon ?? 0) <= 0 && (
                        <p className="text-sm text-destructive" role="alert">
                          {t('postal.validation.receiveFeeOrSizeRequired')}
                        </p>
                      )}
                    </section>
                  )
                })}
              </div>
            ) : (
              <ShipmentTariffSelector
                id="receive-shipment-tariff"
                options={tariffs}
                value={tariff}
                reviewing
                required={false}
                allowDeselect
                disabled={action.busy || !locationCatalogQuery.data}
                onChange={setSelectedTariff}
              />
            )
          )}
          {operation === 'receive' && !isBulkReceive && !validReceiveFee && (
            <p className="text-sm text-destructive" role="alert">
              {t('postal.validation.receiveFeeOrSizeRequired')}
            </p>
          )}
          {operation === 'arrive' && (
            <p className="break-all text-sm">
              {t('postal.authorizedDestination')}:{' '}
              {transfer?.destination_name ?? transfer?.destination_id}
            </p>
          )}
          {/* Driver selection is temporarily hidden.
          {canAssignDriver && (
            <div className="space-y-2">
              <Label htmlFor="postal-driver">{t('postal.driver')}</Label>
              <PartnerAutocompleteInput
                id="postal-driver"
                workspaceId={scope.workspaceId}
                value={driverText}
                disabled={action.busy}
                onChange={(value) => {
                  setDriverText(value)
                  setDriver(null)
                }}
                onSelectPartner={(value) => {
                  setDriver(value)
                  setDriverText(value.partnerName)
                }}
                includeAgentRoles
                searchProvider={(search) => searchPostalDrivers(scope, search)}
              />
              {driver && (
                <div className="flex items-center gap-2">
                  <span className="rounded-full bg-primary/10 px-2 py-1 text-xs">
                    {t('postal.linked')}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={action.busy}
                    onClick={() => {
                      setDriver(null)
                      setDriverText('')
                    }}
                  >
                    {t('postal.unlink')}
                  </Button>
                </div>
              )}
            </div>
          )}
          */}
          <Label htmlFor="postal-operation-notes">
            {t(
              operation === 'cancel'
                ? 'postal.correctionReason'
                : 'postal.notes',
            )}
            {operation === 'cancel' && ' *'}
          </Label>
          <Textarea
            id="postal-operation-notes"
            maxLength={2000}
            value={notes}
            disabled={action.busy}
            onChange={(e) => setNotes(e.target.value)}
          />
        </AppDialogBody>
        <AppDialogFooter>
          <Button variant="outline" className="w-full sm:w-auto" disabled={action.busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            className="w-full sm:w-auto"
            disabled={action.busy || !valid}
            onClick={() =>
              void action.run(
                isBulkReceive
                  ? `bulk-receive:${receiveShipments.map((currentShipment) => `${currentShipment.id}:${currentShipment.revision}`).join(',')}`
                  : operation + JSON.stringify(payload),
                async (id) => {
                  if (isBulkReceive && onBulkConfirm) {
                    if (!branch) return
                    await onBulkConfirm({ branch, tariffs: bulkTariffs, notes: notes.trim() })
                  } else {
                    await postalCommand(scope, operation, payload, id)
                  }
                  if (onSuccess) onSuccess()
                  else onClose()
                },
              )
            }
          >
            {action.busy ? (
              <Loader2 className="me-2 h-4 w-4 animate-spin" />
            ) : (
              <ShieldCheck className="me-2 h-4 w-4" />
            )}
            {t('postal.confirm')}
          </Button>
        </AppDialogFooter>
      </AppDialogContent>
    </AppDialog>
  )
}
