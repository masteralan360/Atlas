import { useMemo, useState } from 'react'
import { BadgeCheck, BadgeDollarSign, BadgePercent, CircleDollarSign, Eye, ReceiptText, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useDateRange } from '@/context/DateRangeContext'
import { DateRangeFilters } from '@/ui/components/DateRangeFilters'

import {
    useAgentCommissionEntries,
    usePaymentObligations,
    usePriceBooks,
    useSalesOrderAgentAssignments,
    useSalesOrders,
    type IQDDisplayPreference,
    type PaymentObligation
} from '@/local-db'
import {
    Badge,
    Button,
    Card,
    CardContent,
    CardHeader,
    CardTitle,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow
} from '@/ui/components'
import { CommissionCurrencyTotalsView } from './CommissionCurrencyTotals'
import { formatCommissionPlanTerms, summarizeCommissionEntries } from './agentCommissionPresentation'
import { useCommissionAgentDirectory } from './useCommissionAgentDirectory'
import { AgentCommissionSettlementDialog } from './AgentCommissionSettlementDialog'
import { filterAgentCommissionPeriod } from './agentCommissionDateRange'
import { sumTrackedCommissionEntriesByCurrency } from '@/lib/partnerAccountStatement'
import { createPartnerAccountStatementPeriod } from '@/lib/partnerAccountStatementPeriod'

type SalesOrderPricingLine = {
    priceBookId?: string | null
    price_book_id?: string | null
    lineTotal?: number | null
    convertedUnitPrice?: number | null
    quantity?: number | null
}

type SalesOrderPricingSnapshot = {
    items?: SalesOrderPricingLine[] | null
    total?: number | null
    createdAt?: string | null
}

type SavedPriceSource =
    | { kind: 'native' }
    | { kind: 'priceBook'; priceBookId: string }
    | { kind: 'unknown' }

// Matches the price_books table's introduction in 20260718150000_add_price_books.sql.
const PRICE_BOOKS_AVAILABLE_AT = Date.parse('2026-07-18T15:00:00.000Z')

function getSavedPriceSource(line: SalesOrderPricingLine): SavedPriceSource {
    const record = line as SalesOrderPricingLine & Record<string, unknown>
    const hasCamelCaseSnapshot = Object.prototype.hasOwnProperty.call(record, 'priceBookId')
    const hasSnakeCaseSnapshot = Object.prototype.hasOwnProperty.call(record, 'price_book_id')
    if (!hasCamelCaseSnapshot && !hasSnakeCaseSnapshot) return { kind: 'unknown' }

    const value = hasCamelCaseSnapshot ? record.priceBookId : record.price_book_id
    if (value === null || value === '') return { kind: 'native' }
    return typeof value === 'string' ? { kind: 'priceBook', priceBookId: value } : { kind: 'unknown' }
}

function getOrderLineValue(line: SalesOrderPricingLine) {
    const storedLineTotal = line.lineTotal == null ? Number.NaN : Number(line.lineTotal)
    if (Number.isFinite(storedLineTotal)) return Math.max(0, storedLineTotal)

    const calculatedLineTotal = Number(line.convertedUnitPrice) * Number(line.quantity)
    return Number.isFinite(calculatedLineTotal) ? Math.max(0, calculatedLineTotal) : 0
}

/** Split an order's final total by the saved line-value proportions. */
function splitOrderValueByPriceSource(order: SalesOrderPricingSnapshot, oldestPriceBookId: string | null) {
    const lines = Array.isArray(order.items) ? order.items : []
    const lineValues = lines.map((line) => {
        let source = getSavedPriceSource(line)
        const orderCreatedAt = order.createdAt ? Date.parse(order.createdAt) : Number.NaN
        // Before Price Books existed, a line without a source snapshot could only use native pricing.
        if (source.kind === 'unknown'
            && Number.isFinite(orderCreatedAt)
            && orderCreatedAt < PRICE_BOOKS_AVAILABLE_AT) {
            source = { kind: 'native' }
        }
        return { amount: getOrderLineValue(line), source }
    })
    const merchandiseValue = lineValues.reduce((sum, line) => sum + line.amount, 0)
    const orderTotal = Number(order.total ?? 0)
    if (!Number.isFinite(orderTotal) || merchandiseValue <= 0) {
        return { nativePriceSales: 0, oldestPriceBookSales: 0 }
    }

    return lineValues.reduce((totals, line) => {
        const allocatedOrderValue = orderTotal * line.amount / merchandiseValue
        if (line.source.kind === 'native') totals.nativePriceSales += allocatedOrderValue
        if (line.source.kind === 'priceBook' && line.source.priceBookId === oldestPriceBookId) {
            totals.oldestPriceBookSales += allocatedOrderValue
        }
        return totals
    }, { nativePriceSales: 0, oldestPriceBookSales: 0 })
}

export function AgentCommissionAdminOverview({
    workspaceId,
    iqdPreference,
    canReview = false,
    canPay = false,
    onSettleCommission
}: {
    workspaceId: string
    iqdPreference: IQDDisplayPreference
    canReview?: boolean
    canPay?: boolean
    onSettleCommission?: (obligation: PaymentObligation) => void
}) {
    const { t } = useTranslation()
    const { dateRange, customDates, dateFilterDayBoundary } = useDateRange()
    const allEntries = useAgentCommissionEntries(workspaceId)
    const allAssignments = useSalesOrderAgentAssignments(workspaceId)
    const allSalesOrders = useSalesOrders(workspaceId)
    const priceBooks = usePriceBooks(workspaceId)
    const oldestPriceBook = useMemo(
        () => [...priceBooks].sort((left, right) => (
            left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
        ))[0] ?? null,
        [priceBooks]
    )
    const statementPeriod = useMemo(
        () => createPartnerAccountStatementPeriod(dateRange, customDates),
        [dateRange, customDates, dateFilterDayBoundary]
    )
    const { entries, assignments, salesOrders, isScoped } = useMemo(
        () => filterAgentCommissionPeriod(allEntries, allAssignments, allSalesOrders, dateRange, customDates),
        [allEntries, allAssignments, allSalesOrders, dateRange, customDates, dateFilterDayBoundary],
    )
    const directory = useCommissionAgentDirectory(workspaceId)
    const paymentObligations = usePaymentObligations(workspaceId)
    const [settlementAgentId, setSettlementAgentId] = useState<string | null>(null)
    const summary = useMemo(() => summarizeCommissionEntries(entries), [entries])
    const trackedCommissionTotals = useMemo(
        () => sumTrackedCommissionEntriesByCurrency(allEntries, undefined, statementPeriod),
        [allEntries, statementPeriod]
    )
    const currentAssignments = useMemo(
        () => assignments.filter((assignment) => !assignment.isDeleted && !assignment.unassignedAt),
        [assignments]
    )
    const assignedAssignments = useMemo(
        () => assignments.filter((assignment) => !assignment.isDeleted),
        [assignments]
    )
    const salesOrderById = useMemo(() => new Map(salesOrders.map((order) => [order.id, order])), [salesOrders])
    const rows = useMemo(() => directory.agents
        .map((entry) => {
            const agentOrders = Array.from(new Map(assignedAssignments
                .filter((assignment) => assignment.agentId === entry.agent.id)
                .flatMap((assignment) => {
                    const order = salesOrderById.get(assignment.orderId)
                    return order ? [order] : []
                })
                .map((order) => [order.id, order] as const)).values())
            const orderValues = agentOrders.reduce((totals, order) => {
                const currency = order.currency
                const orderTotal = Number(order.total || 0)
                const sourceSplit = splitOrderValueByPriceSource(order, oldestPriceBook?.id ?? null)
                totals.totalOrderValue[currency] = (totals.totalOrderValue[currency] || 0) + orderTotal
                totals.nativePriceSales[currency] = (totals.nativePriceSales[currency] || 0) + sourceSplit.nativePriceSales
                totals.oldestPriceBookSales[currency] = (totals.oldestPriceBookSales[currency] || 0) + sourceSplit.oldestPriceBookSales
                return totals
            }, {
                totalOrderValue: {} as Record<string, number>,
                nativePriceSales: {} as Record<string, number>,
                oldestPriceBookSales: {} as Record<string, number>
            })
            return {
                entry,
                summary: summarizeCommissionEntries(entries.filter((ledgerEntry) => ledgerEntry.agentId === entry.agent.id)),
                trackedSummary: {
                    ...summarizeCommissionEntries(entries.filter((ledgerEntry) => ledgerEntry.agentId === entry.agent.id), 'tracked'),
                    earned: sumTrackedCommissionEntriesByCurrency(allEntries, [entry.agent.id], statementPeriod)
                },
                assignedOrders: agentOrders.length,
                openOrders: agentOrders.filter((order) => order.status === 'draft' || order.status === 'pending').length,
                cancelledOrders: agentOrders.filter((order) => order.status === 'cancelled').length,
                returnedOrders: agentOrders.filter((order) => order.returnStatus === 'partial' || order.returnStatus === 'full').length,
                zeroValueOrders: agentOrders.filter((order) => order.total <= 0).length,
                ...orderValues
            }
        })
        .filter((row) => (!isScoped && row.entry.membership) || row.summary.entryCount > 0 || row.trackedSummary.entryCount > 0 || row.assignedOrders > 0)
        .sort((left, right) => right.assignedOrders - left.assignedOrders || left.entry.name.localeCompare(right.entry.name)),
    [allEntries, assignedAssignments, directory.agents, entries, isScoped, oldestPriceBook?.id, salesOrderById, statementPeriod])
    const settlementByAgentId = useMemo(() => {
        const result = new Map<string, PaymentObligation>()
        paymentObligations
            .filter((obligation) => (
                obligation.sourceType === 'agent_commission_payout'
                || obligation.sourceType === 'agent_commission_recovery'
            ))
            .sort((left, right) => (left.createdAt || '').localeCompare(right.createdAt || ''))
            .forEach((obligation) => {
                const agentId = typeof obligation.metadata?.agentId === 'string' ? obligation.metadata.agentId : null
                if (agentId && !result.has(agentId)) result.set(agentId, obligation)
            })
        return result
    }, [paymentObligations])

    return (
        <Card className="border-violet-500/20 bg-violet-500/[0.02]">
            <CardHeader className="space-y-1">
                <CardTitle className="flex items-center gap-2">
                    <BadgePercent className="h-5 w-5 text-violet-600" />
                    {t('salesAgentCommissions.title')}
                </CardTitle>
                <p className="text-sm text-muted-foreground">
                    {t('salesAgentCommissions.overviewDescription')}
                </p>
            </CardHeader>
            <CardContent className="space-y-5">
                <DateRangeFilters showYesterday className="[&>div>div]:flex-wrap" />
                <p className="text-xs text-muted-foreground">{t('salesAgentCommissions.periodDescription')}</p>
                <p className="text-xs text-muted-foreground">{t('salesAgentCommissions.priceSourceSalesDescription')}</p>
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-7">
                    <OverviewMetric
                        label={t('salesAgentCommissions.assignedOrders')}
                        icon={ReceiptText}
                        value={String(currentAssignments.length)}
                    />
                    <OverviewMetric
                        label={t('salesAgentCommissions.payableCommission')}
                        icon={BadgeCheck}
                        value={<CommissionCurrencyTotalsView totals={summary.earned} iqdPreference={iqdPreference} />}
                    />
                    <OverviewMetric
                        label={t('salesAgentCommissions.netPaid')}
                        icon={CircleDollarSign}
                        value={<CommissionCurrencyTotalsView totals={summary.netPaid} iqdPreference={iqdPreference} />}
                    />
                    <OverviewMetric
                        label={t('salesAgentCommissions.trackedTotal')}
                        icon={BadgeDollarSign}
                        value={<CommissionCurrencyTotalsView totals={trackedCommissionTotals} iqdPreference={iqdPreference} />}
                    />
                    <OverviewMetric
                        label={t('salesAgentCommissions.recovered')}
                        icon={RotateCcw}
                        value={<CommissionCurrencyTotalsView totals={summary.recovered} iqdPreference={iqdPreference} />}
                    />
                    <OverviewMetric
                        label={t('salesAgentCommissions.reversed')}
                        icon={RotateCcw}
                        value={<CommissionCurrencyTotalsView totals={summary.reversed} iqdPreference={iqdPreference} />}
                    />
                    <OverviewMetric
                        label={t('salesAgentCommissions.due')}
                        icon={CircleDollarSign}
                        value={<CommissionCurrencyTotalsView totals={summary.due} iqdPreference={iqdPreference} />}
                    />
                </div>

                {rows.length === 0 ? (
                    <div className="rounded-2xl border border-dashed py-8 text-center text-sm text-muted-foreground">
                        {t(isScoped ? 'salesAgentCommissions.periodEmpty' : 'salesAgentCommissions.overviewEmpty')}
                    </div>
                ) : (
                    <div className="overflow-x-auto rounded-2xl border bg-background">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>{t('salesAgentCommissions.agent')}</TableHead>
                                    <TableHead>{t('salesAgentCommissions.plan')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.orders')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.open')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.returned')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.cancelledZero')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.totalOrderValue')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.nativePriceSales')}</TableHead>
                                    {oldestPriceBook ? (
                                        <TableHead className="text-end">
                                            {t('salesAgentCommissions.priceBookSales', { name: oldestPriceBook.name })}
                                        </TableHead>
                                    ) : null}
                                    <TableHead className="text-end">{t('salesAgentCommissions.payableCommission')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.trackedTotal')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.netPaid')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.recovered')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.reversed')}</TableHead>
                                    <TableHead className="text-end">{t('salesAgentCommissions.outstanding')}</TableHead>
                                    {canReview || canPay ? <TableHead className="text-end">{t('salesAgentCommissions.action')}</TableHead> : null}
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {rows.map(({ entry, summary: agentSummary, trackedSummary: agentTrackedSummary, assignedOrders, openOrders, returnedOrders, cancelledOrders, zeroValueOrders, totalOrderValue, nativePriceSales, oldestPriceBookSales }) => {
                                    const settlement = settlementByAgentId.get(entry.agent.id)
                                    return (
                                    <TableRow key={entry.agent.id}>
                                        <TableCell>
                                            <div className="font-semibold">{entry.name}</div>
                                            <div className="text-xs text-muted-foreground">{entry.agent.zone}</div>
                                        </TableCell>
                                        <TableCell>
                                            {entry.plan ? (
                                                <Badge variant="outline" className="border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300">
                                                    {entry.plan.name} · {formatCommissionPlanTerms(entry.plan, iqdPreference)}
                                                </Badge>
                                            ) : <span className="text-sm text-muted-foreground">{t('salesAgentCommissions.noPlan')}</span>}
                                        </TableCell>
                                        <TableCell className="text-end font-semibold">{assignedOrders}</TableCell>
                                        <TableCell className="text-end font-semibold text-amber-600">{openOrders}</TableCell>
                                        <TableCell className="text-end font-semibold text-orange-600">{returnedOrders}</TableCell>
                                        <TableCell className="text-end font-semibold text-rose-600">{cancelledOrders} / {zeroValueOrders}</TableCell>
                                        <TableCell className="text-end font-semibold"><CommissionCurrencyTotalsView totals={totalOrderValue} iqdPreference={iqdPreference} /></TableCell>
                                        <TableCell className="text-end font-semibold"><CommissionCurrencyTotalsView totals={nativePriceSales} iqdPreference={iqdPreference} /></TableCell>
                                        {oldestPriceBook ? (
                                            <TableCell className="text-end font-semibold"><CommissionCurrencyTotalsView totals={oldestPriceBookSales} iqdPreference={iqdPreference} /></TableCell>
                                        ) : null}
                                        <TableCell className="text-end font-semibold"><CommissionCurrencyTotalsView totals={agentSummary.earned} iqdPreference={iqdPreference} /></TableCell>
                                        <TableCell className="text-end font-semibold text-sky-700 dark:text-sky-300"><CommissionCurrencyTotalsView totals={agentTrackedSummary.earned} iqdPreference={iqdPreference} /></TableCell>
                                        <TableCell className="text-end font-semibold text-emerald-600"><CommissionCurrencyTotalsView totals={agentSummary.netPaid} iqdPreference={iqdPreference} /></TableCell>
                                        <TableCell className="text-end font-semibold text-sky-600"><CommissionCurrencyTotalsView totals={agentSummary.recovered} iqdPreference={iqdPreference} /></TableCell>
                                        <TableCell className="text-end font-semibold text-rose-600"><CommissionCurrencyTotalsView totals={agentSummary.reversed} iqdPreference={iqdPreference} /></TableCell>
                                        <TableCell className="text-end font-black"><CommissionCurrencyTotalsView totals={agentSummary.due} iqdPreference={iqdPreference} /></TableCell>
                                        {canReview || canPay ? (
                                            <TableCell className="text-end">
                                                {canReview ? (
                                                    <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setSettlementAgentId(entry.agent.id)}>
                                                        <Eye className="h-3.5 w-3.5" /> {t('salesAgentCommissions.review')}
                                                    </Button>
                                                ) : null}
                                                {canPay && settlement && onSettleCommission ? (
                                                    <Button size="sm" className="ms-2 gap-1.5" onClick={() => onSettleCommission(settlement)}>
                                                        <CircleDollarSign className="h-3.5 w-3.5" />
                                                        {settlement.direction === 'incoming'
                                                            ? t('salesAgentCommissions.collectRecovery')
                                                            : t('salesAgentCommissions.payCommission')}
                                                    </Button>
                                                ) : null}
                                            </TableCell>
                                        ) : null}
                                    </TableRow>
                                    )
                                })}
                            </TableBody>
                        </Table>
                    </div>
                )}
            </CardContent>
            {settlementAgentId ? (
                <AgentCommissionSettlementDialog
                    open={true}
                    onOpenChange={(open) => { if (!open) setSettlementAgentId(null) }}
                    workspaceId={workspaceId}
                    agentName={directory.agentById.get(settlementAgentId)?.name || t('salesAgentCommissions.agent')}
                    entries={entries.filter((entry) => entry.agentId === settlementAgentId && !entry.isDeleted)}
                    iqdPreference={iqdPreference}
                    description={isScoped ? t('salesAgentCommissions.periodReviewDescription') : undefined}
                />
            ) : null}
        </Card>
    )
}

function OverviewMetric({
    label,
    icon: Icon,
    value
}: {
    label: string
    icon: typeof ReceiptText
    value: React.ReactNode
}) {
    return (
        <div className="rounded-2xl border bg-background/80 p-4">
            <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
                <Icon className="h-4 w-4" />
                {label}
            </div>
            <div className="mt-2 text-lg font-black">{value}</div>
        </div>
    )
}
