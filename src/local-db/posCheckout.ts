import { productRow, productRows } from '@/local-db/productSqlite'
import { awaitStockDependency } from './offlineStockContext'
import { currentStockOperation, usesLocalStockExecution } from './offlineStockContext'
import { needsOfflineStockOperation, runOfflineStockOperation } from './offlineStockOperations'
import i18n from '@/i18n/config'
import { assertLocalStockDemands } from './stockReservationData'
import { supabase } from '@/auth/supabase'
import { generateId } from '@/lib/utils'
import { getActiveBusinessUserId, isOnline } from '@/lib/network'
import { normalizeSupabaseActionError, isRetriableWebRequestError, runSupabaseAction } from '@/lib/supabaseRequest'
import { createVerificationSale, verifySale } from '@/lib/saleVerification'
import { isService } from '@/lib/catalogItem'
import type { SalesExchangePayload } from '@/lib/salesExchange'
import { db } from './database'
import type { CurrencyCode, ExchangeRateSnapshot, StockBatchAllocation, UserRole } from './models'
import { assertStaffMinimumSellingPrices } from './minimumSellingPrice'
import type { MinimumSellingPriceCheckItem } from './minimumSellingPrice'
import {
    createLoanFromPosSale,
    generateLocalSaleSequenceId,
    type LoanBusinessPartnerDependencies
} from './hooks'
import { appendPaymentTransaction, cacheConfirmedPaymentTransaction } from './payments'
import { assertCurrentUserCanAccessStorage } from './storagePermissions'
import { adjustInventoryQuantity } from './inventory'
import { commitStockBatchAllocations, refreshStockBatchesFromSupabase } from './stockBatches'
import { applyOfflinePosStockEffects } from './offlinePosStock'
import { hydrateInventoryTransactionsForReferences } from './inventoryTransactions'
import { persistLoanAggregateRpcResult } from './loanTransactions'
import { getLocalAccessibleServiceIdsInCurrentTransaction } from './serviceAccess'
import { runCrudOperation, type CrudTraceHandle, type CrudStageLayer } from '@/dev/crud-debugger/trace'

export interface PosCheckoutItem {
    id?: string
    product_id: string
    storage_id: string | null
    product_name: string
    product_sku: string
    created_at: string
    updated_at: string
    quantity: number
    selling_unit_ref?: string | null
    selling_unit_code?: string | null
    selling_uom_id?: string | null
    selling_unit_name_snapshot?: string | null
    uom_cost_price?: number | null
    minimum_selling_price_snapshot?: number | null
    base_unit_ref?: string | null
    base_unit_code?: string | null
    unit_factor?: number
    inventory_quantity?: number
    unit_price: number
    total_price: number
    cost_price: number
    converted_cost_price: number
    original_currency: CurrencyCode
    original_unit_price: number
    converted_unit_price: number
    settlement_currency: CurrencyCode
    negotiated_price?: number
    metadata?: Record<string, unknown> | null
    price_book_id: string | null
    total: number
    inventory_snapshot: number | null
    stock_source_type?: 'regular' | 'batch'
    stock_source_batch_id?: string
    batch_allocations: {
        batch_id: string; batch_number: string; quantity: number
        price: number | null; cost_price: number | null; currency: CurrencyCode | null
        expiry_date: string | null; manufacturing_date: string | null
    }[] | null
}

export interface PosCheckoutPayload {
    id: string
    workspace_id: string
    items: PosCheckoutItem[]
    total_amount: number
    settlement_currency: CurrencyCode
    currency_conversion_applied: boolean
    sales_exchange: SalesExchangePayload[]
    origin: 'pos'
    payment_method: 'cash' | 'fib' | 'qicard' | 'zaincash' | 'fastpay' | 'loan'
}

export interface PosLoanRegistration {
    linkedPartyType?: 'business_partner' | null
    linkedPartyId?: string | null
    linkedPartyName?: string | null
    borrowerName: string; borrowerPhone: string; borrowerAddress: string; borrowerNationalId: string
    installmentCount: number
    installmentFrequency: 'daily' | 'weekly' | 'biweekly' | 'monthly'
    firstDueDate: string | null
    notes?: string
}

export interface PosCheckoutInput {
    payload: PosCheckoutPayload
    user: { id: string; name: string; role?: UserRole }
    minimumPriceValidationItems?: MinimumSellingPriceCheckItem[]
    timestamp: string
    exchangeRates: ExchangeRateSnapshot[] | null
    primaryRate: { rate: number; source: string } | null
    maxDiscountPercent: number
    batchPlans: { productId: string; storageId: string; allocations: StockBatchAllocation[] }[]
    loanRegistration?: PosLoanRegistration
    atomicLoanPayload: Record<string, unknown> | null
    account: { id: string; name: string } | null
}

/** A confirmed remote commit must never be resubmitted as a new sale. */
export class PosCheckoutError extends Error {
    readonly cause: unknown
    constructor(public readonly committed: boolean, public readonly saleId: string, cause: unknown) {
        super(committed ? i18n.t('pos.checkoutCommittedRecovery', { saleId }) : normalizeSupabaseActionError(cause).message)
        this.cause = cause
        this.name = 'PosCheckoutError'
    }
}

export async function loadPosCurrencyConversionPolicy(workspaceId: string): Promise<boolean> {
    const { data, error } = await runSupabaseAction('pos.getCurrencyConversionPolicy', () => supabase
        .from('workspaces').select('pos_convert_to_workspace_currency').eq('id', workspaceId).maybeSingle())
    if (error || !data) throw normalizeSupabaseActionError(error ?? new Error(i18n.t('pos.currencyConversionSaveFailed')))
    return data.pos_convert_to_workspace_currency !== false
}

function validate(input: PosCheckoutInput) {
    const { payload: p } = input
    if (!p.id || !p.workspace_id || p.origin !== 'pos' || !p.items.length
        || !['cash', 'fib', 'qicard', 'zaincash', 'fastpay', 'loan'].includes(p.payment_method)
        || !['usd', 'iqd', 'eur', 'try'].includes(p.settlement_currency)
        || !Number.isFinite(p.total_amount) || p.total_amount < 0) {
        throw new Error(i18n.t('messages.checkoutFailed'))
    }
    for (const item of p.items) {
        const unitFactor = item.unit_factor ?? 1
        const inventoryQuantity = item.inventory_quantity ?? item.quantity
        if (!item.product_id || !Number.isFinite(item.quantity) || item.quantity <= 0
            || !Number.isFinite(unitFactor) || unitFactor <= 0
            || !Number.isFinite(inventoryQuantity) || inventoryQuantity <= 0
            || Math.abs(inventoryQuantity - item.quantity * unitFactor) > 0.000001
            || !Number.isFinite(item.unit_price) || item.unit_price < 0
            || !Number.isFinite(item.converted_unit_price) || item.converted_unit_price < 0
            || !Number.isFinite(item.total) || !Number.isFinite(item.cost_price) || item.cost_price < 0
            || !Number.isFinite(item.converted_cost_price) || item.converted_cost_price < 0
            || item.settlement_currency !== p.settlement_currency
            || Math.abs(item.total - item.converted_unit_price * item.quantity) > 0.001) {
            throw new Error(i18n.t('pos.stockMismatch'))
        }
    }
    if (Math.abs(p.items.reduce((sum, item) => sum + item.total, 0) - p.total_amount) > 0.001) {
        throw new Error(i18n.t('messages.checkoutFailed'))
    }
    if (!p.currency_conversion_applied && (new Set(p.items.map(item => item.original_currency)).size !== 1
        || p.items[0].original_currency !== p.settlement_currency || p.sales_exchange.length)) {
        throw new Error(i18n.t('pos.currencyConversionSingleCurrencyCart'))
    }
    if (p.payment_method === 'loan' && (!input.loanRegistration || !input.atomicLoanPayload
        || !Number.isInteger(input.loanRegistration.installmentCount) || input.loanRegistration.installmentCount < 1
        || input.loanRegistration.installmentCount > 120)) {
        throw new Error(i18n.t('loans.messages.loanCreateFailed'))
    }
}

async function postPayment(input: PosCheckoutInput, referenceLabel: string) {
    const { payload: p } = input
    if (p.payment_method === 'loan' || p.total_amount === 0) return
    await appendPaymentTransaction(p.workspace_id, {
        // Stable even when a committed sale's payment posting is retried.
        id: p.id,
        idempotent: true, requireRemoteConfirmation: true,
        sourceModule: 'sales', sourceType: 'pos_sale', sourceRecordId: p.id,
        sourceSubrecordId: null, direction: 'incoming', amount: p.total_amount,
        currency: p.settlement_currency, paymentMethod: p.payment_method,
        paidAt: input.timestamp, counterpartyName: null, referenceLabel, note: null,
        createdBy: input.user.id, accountId: input.account?.id ?? null,
        accountNameSnapshot: input.account?.name ?? null, metadata: { saleId: p.id, origin: 'pos' }
    })
}

async function saveLocal(input: PosCheckoutInput, loanDependencies?: LoanBusinessPartnerDependencies) {
    const { payload: p } = input
    // Include nested stock, payment-account and loan writes in the same commit.
    // SQLite's existing transaction hook receives the complete write set.
    return db.transaction('rw', db.tables, async () => {
        const existing = await db.sales.get(p.id)
        if (existing) {
            if (existing.workspaceId !== p.workspace_id || existing.totalAmount !== p.total_amount
                || existing.settlementCurrency !== p.settlement_currency || existing.payment_method !== p.payment_method) {
                throw new Error(i18n.t('messages.checkoutFailed'))
            }
            const loan = await db.loans.where('saleId').equals(p.id).first()
            return { sequenceId: existing.sequenceId, loanId: loan?.id ?? null }
        }
        const accessibleServiceIds = await getLocalAccessibleServiceIdsInCurrentTransaction(p.workspace_id)
        const sequenceId = await generateLocalSaleSequenceId(p.workspace_id)
        for (const item of p.items) {
            const product = await productRow(db.products, item.product_id, p.workspace_id)
            if (!product || product.isDeleted || product.workspaceId !== p.workspace_id
                || (isService(product) ? item.storage_id !== null : !item.storage_id)) {
                throw new Error(i18n.t('pos.stockMismatch'))
            }
            if (isService(product)) {
                if (accessibleServiceIds !== null && !accessibleServiceIds.has(product.id)) {
                    throw new Error(i18n.t('services.access.serviceUnavailable'))
                }
                if ((item.unit_factor ?? 1) !== 1
                    || Math.abs((item.inventory_quantity ?? item.quantity) - item.quantity) > 0.000001) {
                    throw new Error(i18n.t('pos.stockMismatch'))
                }
                continue
            }
            const unitFactor = item.unit_factor ?? 1
            const inventoryQuantity = item.inventory_quantity ?? item.quantity
            const configuredUoms = await productRows(db.product_uoms, p.workspace_id, { productId: item.product_id, isDeleted: false, isActive: true },
                () => db.product_uoms
                .where('[workspaceId+productId]')
                .equals([p.workspace_id, item.product_id])
                .and((row) => !row.isDeleted && row.isActive)
                .toArray())
            const selectedUom = item.selling_uom_id
                ? configuredUoms.find((row) => row.id === item.selling_uom_id)
                : configuredUoms.find((row) => row.unitRef === item.selling_unit_ref)
                    ?? configuredUoms.find((row) => row.isBase)
            const baseUom = configuredUoms.find((row) => row.isBase)
            const sellingUnitRef = item.selling_unit_ref ?? baseUom?.unitRef ?? null
            if (!selectedUom || !baseUom
                || selectedUom.unitRef !== sellingUnitRef
                || selectedUom.unitCode !== (item.selling_unit_code ?? product.unit)
                || item.base_unit_ref !== baseUom.unitRef
                || item.base_unit_code !== baseUom.unitCode
                || Math.abs(unitFactor - selectedUom.coefficient) > 0.000001
                || Math.abs(inventoryQuantity - item.quantity * selectedUom.coefficient) > 0.000001
                || product.unit.trim().toLocaleLowerCase() !== baseUom.unitCode.trim().toLocaleLowerCase()) {
                throw new Error(i18n.t('pos.stockMismatch'))
            }
        }
        const verification = verifySale(createVerificationSale(
            p.total_amount, p.settlement_currency, input.primaryRate?.rate ?? null,
            input.primaryRate?.source ?? null, p.items, input.exchangeRates
        ), { maxDiscountPercent: input.maxDiscountPercent })
        await assertLocalStockDemands(p.workspace_id, p.items.filter(item => item.storage_id).map(item => ({
            productId: item.product_id, storageId: item.storage_id!, quantity: item.inventory_quantity ?? item.quantity,
        })))
        await db.sales.add({
            id: p.id, workspaceId: p.workspace_id, cashierId: input.user.id,
            totalAmount: p.total_amount, originalTotalAmount: p.total_amount, returnedAmount: 0,
            returnStatus: 'none', settlementCurrency: p.settlement_currency,
            currencyConversionApplied: p.currency_conversion_applied, origin: 'pos', payment_method: p.payment_method,
            sequenceId: currentStockOperation(p.workspace_id) ? undefined : sequenceId, createdAt: input.timestamp, updatedAt: input.timestamp,
            syncStatus: 'synced', lastSyncedAt: input.timestamp, version: 1, isDeleted: false,
            systemVerified: verification.verified, systemReviewStatus: verification.status, systemReviewReason: verification.reason
        })
        await db.sale_items.bulkAdd(p.items.map(item => {
            const allocations = item.batch_allocations?.map(a => ({
                batchId: a.batch_id, batchNumber: a.batch_number, quantity: a.quantity,
                price: a.price, costPrice: a.cost_price, currency: a.currency,
                expiryDate: a.expiry_date, manufacturingDate: a.manufacturing_date
            })) ?? null
            return {
                id: item.id ?? generateId(), workspaceId: p.workspace_id, saleId: p.id,
                createdAt: input.timestamp, updatedAt: input.timestamp,
                productId: item.product_id, storageId: item.storage_id, quantity: item.quantity,
                sellingUnitRef: item.selling_unit_ref as never, sellingUnitCode: item.selling_unit_code,
                sellingUomId: item.selling_uom_id ?? null,
                sellingUnitNameSnapshot: item.selling_unit_name_snapshot
                    ?? item.selling_unit_code
                    ?? item.base_unit_code
                    ?? '',
                uomCostPrice: item.uom_cost_price ?? item.cost_price,
                minimumSellingPriceSnapshot: item.minimum_selling_price_snapshot ?? null,
                baseUnitRef: item.base_unit_ref as never, baseUnitCode: item.base_unit_code,
                unitFactor: item.unit_factor ?? 1, inventoryQuantity: item.inventory_quantity ?? item.quantity,
                unitPrice: item.unit_price, totalPrice: item.total_price, costPrice: item.cost_price,
                convertedCostPrice: item.converted_cost_price, originalCurrency: item.original_currency,
                originalUnitPrice: item.original_unit_price, convertedUnitPrice: item.converted_unit_price,
                settlementCurrency: item.settlement_currency, negotiatedPrice: item.negotiated_price,
                metadata: item.metadata ?? null,
                priceBookId: item.price_book_id, inventorySnapshot: item.inventory_snapshot,
                batchAllocations: allocations, originalBatchAllocations: allocations
            }
        }))
        if (p.sales_exchange.length) await db.sales_exchange.bulkAdd(p.sales_exchange.map(row => ({
            id: generateId(), saleId: p.id, workspaceId: p.workspace_id,
            baseCurrency: row.base_currency, quoteCurrency: row.quote_currency,
            baseAmount: row.base_amount, quoteAmount: row.quote_amount, source: row.source,
            capturedAt: row.captured_at, rateSide: row.rate_side, sourcePriceId: row.source_price_id,
            sourcePriceUpdatedAt: row.source_price_updated_at, createdAt: input.timestamp
        })))
        await applyOfflinePosStockEffects({
            workspaceId: p.workspace_id,
            saleId: p.id,
            items: p.items.flatMap(item => item.storage_id ? [{ productId: item.product_id, storageId: item.storage_id, quantity: item.inventory_quantity ?? item.quantity }] : []),
            batchPlans: input.batchPlans,
            timestamp: input.timestamp,
            skipReorderCheck: true,
            storageAccessPrevalidated: true
        })
        await postPayment(input, currentStockOperation(p.workspace_id) ? `LOCAL-${p.id}` : `#${String(sequenceId).padStart(5, '0')}`)
        const r = input.loanRegistration
        const loan = p.payment_method === 'loan' && r ? await createLoanFromPosSale(p.workspace_id, {
            id: typeof input.atomicLoanPayload?.id === 'string' ? input.atomicLoanPayload.id : undefined,
            installmentIds: Array.isArray(input.atomicLoanPayload?.installments)
                ? (input.atomicLoanPayload.installments as { id: string }[]).map(row => row.id) : undefined,
            saleId: p.id, ...r, principalAmount: p.total_amount, settlementCurrency: p.settlement_currency,
            exchangeRateSnapshot: input.exchangeRates, createdBy: input.user.id, createdAt: input.timestamp
        }, loanDependencies) : null
        return { sequenceId: currentStockOperation(p.workspace_id) ? undefined : sequenceId, loanId: loan?.loan.id ?? null }
    })
}

/** Production checkout persistence, shared by /pos and isolated developer tests. */
function measureCheckoutStage<T>(
    trace: CrudTraceHandle | undefined,
    labelKey: string,
    layer: CrudStageLayer,
    work: () => Promise<T> | T,
    detailsKey?: string,
): Promise<T> | T {
    return trace ? trace.measure(labelKey, layer, work, detailsKey) : work()
}

async function queuePosCheckout(input: PosCheckoutInput, trace?: CrudTraceHandle): Promise<{ sequenceId: number | undefined; loanId: string | null; pendingSync?: boolean }> {
    const p = input.payload
    const result = await runOfflineStockOperation(p.workspace_id, 'checkout', () => commitPosCheckoutInternal(input, trace), {
        id: p.id,
        rpc: input.atomicLoanPayload
            ? { name: 'complete_sale_with_loan', args: { payload: p, p_loan: input.atomicLoanPayload } }
            : { name: 'complete_pos_checkout', args: { payload: p, p_account_id: input.account?.id ?? null, p_account_name_snapshot: input.account?.name ?? null } },
    })
    return { ...result, pendingSync: true }
}

export function commitPosCheckout(
    input: PosCheckoutInput,
    trace?: CrudTraceHandle,
): Promise<{ sequenceId: number | undefined; loanId: string | null; pendingSync?: boolean }> {
    if (trace) {
        trace.setEntityId(input.payload.id)
        return commitPosCheckoutInternal(input, trace)
    }
    return runCrudOperation({
        action: 'create',
        entityKey: 'posSale',
        entityId: input.payload.id,
        workspaceId: input.payload.workspace_id,
    }, (trace) => commitPosCheckoutInternal(input, trace))
}

async function commitPosCheckoutInternal(
    input: PosCheckoutInput,
    trace?: CrudTraceHandle,
): Promise<{ sequenceId: number | undefined; loanId: string | null; pendingSync?: boolean }> {
    input = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutPreparation', 'application', () => ({
        ...input,
        payload: { ...input.payload, items: input.payload.items.map(item => ({ ...item, id: item.id ?? generateId() })) },
    }))
    if (!currentStockOperation(input.payload.workspace_id)) {
        const recorded = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutOperationLookup', 'data', () => db.offline_mutations.get(input.payload.id))
        if (recorded?.entityType === 'stock_operations') {
            const previous = (recorded.payload.rpc as { args?: { payload?: PosCheckoutPayload } } | undefined)?.args?.payload
            const terms = (p: PosCheckoutPayload) => JSON.stringify({ ...p, items: p.items.map(({ id: _id, ...item }) => item) })
            const args = (recorded.payload.rpc as { args?: Record<string, unknown> } | undefined)?.args
            if (recorded.payload.actorId !== getActiveBusinessUserId() || recorded.workspaceId !== input.payload.workspace_id
                || args?.p_account_id !== (input.account?.id ?? null) && !input.atomicLoanPayload
                || JSON.stringify(args?.p_loan ?? null) !== JSON.stringify(input.atomicLoanPayload ?? null)
                || !previous || terms(previous) !== terms(input.payload)) throw new Error(i18n.t('messages.checkoutFailed'))
            const saved = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutExistingSaleLookup', 'data', () => db.sales.get(input.payload.id))
            if (saved) {
                const loan = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutExistingLoanLookup', 'data', () => db.loans.where('saleId').equals(saved.id).first())
                const pendingSync = recorded.status !== 'synced'
                if (pendingSync) trace?.addPendingStage('crudDebugger.stages.posCheckoutSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
                return { sequenceId: saved.sequenceId, loanId: loan?.id ?? null, pendingSync }
            }
        }
    }
    if (await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutQueueCheck', 'data', () => needsOfflineStockOperation(input.payload.workspace_id))) {
        const queued = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutOfflineQueue', 'persistence', () => queuePosCheckout(input, trace), 'crudDebugger.details.queuedForSync')
        trace?.addPendingStage('crudDebugger.stages.posCheckoutSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
        return queued
    }
    let committed = false
    try {
        await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutValidation', 'application', () => validate(input))
        const { payload: p } = input
        if (usesLocalStockExecution(p.workspace_id)) {
            const minimumPriceValidationItems = input.minimumPriceValidationItems ?? p.items.map((item) => ({
                productId: item.product_id,
                effectiveSellingPrice: item.unit_price,
                unitFactor: item.unit_factor ?? 1,
                currency: item.original_currency
            }))
            await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutMinimumPriceValidation', 'application', () => assertStaffMinimumSellingPrices({
                workspaceId: p.workspace_id,
                actingUserRole: input.user.role,
                items: minimumPriceValidationItems
            }))
            const storageIds = [...new Set([
                ...p.items.flatMap((item) => item.storage_id ? [item.storage_id] : []),
                ...input.batchPlans.map((plan) => plan.storageId)
            ])]
            await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutStorageValidation', 'application', () => Promise.all(storageIds.map((storageId) =>
                assertCurrentUserCanAccessStorage(p.workspace_id, storageId)
            )))
            let loanDependencies: LoanBusinessPartnerDependencies | undefined
            if (input.loanRegistration?.linkedPartyType === 'business_partner'
                && input.loanRegistration.linkedPartyId) {
                const businessPartners = await awaitStockDependency(import('./businessPartners'))
                loanDependencies = {
                    getBusinessPartnerByAnyId: businessPartners.getBusinessPartnerByAnyId,
                    recalculateBusinessPartnerSummary: businessPartners.recalculateBusinessPartnerSummary
                }
            }
            const result = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutLocalCommit', 'persistence', () => saveLocal(input, loanDependencies))
            if (currentStockOperation(p.workspace_id)) return result
            // Automatic reorder transfers are follow-up work, outside the sale.
            const { evaluateReorderTransferRulesForProduct } = await awaitStockDependency(import('./reorderTransferRules'))
            await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutReorderEvaluation', 'application', () => Promise.allSettled([...new Set(p.items.filter(item => item.storage_id).map(item => item.product_id))]
                .map(id => evaluateReorderTransferRulesForProduct(p.workspace_id, id))))
            return result
        }
        if (!isOnline(p.workspace_id)) throw new Error(i18n.t('inventory.errors.onlineRequired'))
        const call = () => input.atomicLoanPayload
            ? supabase.rpc('complete_sale_with_loan', { payload: p, p_loan: input.atomicLoanPayload })
            : p.payment_method === 'loan'
                ? supabase.rpc('complete_sale', { payload: p })
                : supabase.rpc('complete_pos_checkout', {
                    payload: p,
                    p_account_id: input.account?.id ?? null,
                    p_account_name_snapshot: input.account?.name ?? null
                })
        const response = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutRemoteCommit', 'network', async () => {
            let result = await runSupabaseAction('pos.completeSale', call)
            if (result.error && isRetriableWebRequestError(result.error)) {
                result = await runSupabaseAction('pos.completeSale.verify', call)
            }
            if (result.error) throw result.error
            return result
        }, 'crudDebugger.details.supabaseRoundTrip')
        // A transport success with an invalid result is also an uncertain commit.
        committed = true
        const result = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutResponseValidation', 'response', () => {
            const data = response.data as {
                sequence_id?: number
                loan_aggregate?: unknown
                payment_transaction?: Record<string, unknown> | null
            } | null
            if (!data || !Number.isInteger(data.sequence_id) || Number(data.sequence_id) < 1
                || (p.payment_method === 'loan' && !data.loan_aggregate)) throw new Error('Invalid checkout result')
            return data
        })
        if (p.payment_method !== 'loan' && p.total_amount > 0) {
            const paymentRow = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutPaymentValidation', 'response', () => {
                const row = result.payment_transaction
                if (!row
                    || row.id !== p.id || row.workspace_id !== p.workspace_id
                    || row.source_type !== 'pos_sale' || row.source_record_id !== p.id
                    || row.direction !== 'incoming' || Number(row.amount) !== p.total_amount
                    || row.currency !== p.settlement_currency || row.payment_method !== p.payment_method
                    || row.account_id !== (input.account?.id ?? null)) {
                    throw new Error('Invalid checkout payment result')
                }
                return row
            })
            try {
                await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutPaymentCache', 'persistence', () => cacheConfirmedPaymentTransaction(paymentRow, p.workspace_id), 'crudDebugger.details.dexiePersistence')
            } catch (cacheError) {
                // The atomic RPC is authoritative; a local cache failure must
                // not turn a completed sale into a retryable checkout error.
                console.warn('[POS] Confirmed payment cache update failed:', cacheError)
            }
        }
        const scheduleReconciliation = () => {
            void hydrateInventoryTransactionsForReferences(p.workspace_id, [p.id])
                .catch(error => console.warn('[POS] Inventory movement reconciliation failed:', error))
            void refreshStockBatchesFromSupabase(p.workspace_id)
                .catch(error => console.warn('[POS] Stock batch reconciliation failed:', error))
        }
        // A completed projection is safe to reattach after an idempotent replay.
        const existingInvoice = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutProjectionLookup', 'data', () => db.invoices.get(p.id))
        if (existingInvoice?.workspaceId === p.workspace_id) {
            const loan = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutExistingLoanLookup', 'data', () => db.loans.where('saleId').equals(p.id).first())
            scheduleReconciliation()
            return { sequenceId: result.sequence_id, loanId: loan?.id ?? null }
        }
        const aggregate = result.loan_aggregate
            ? await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutLoanProjection', 'persistence', () => persistLoanAggregateRpcResult(result.loan_aggregate), 'crudDebugger.details.dexiePersistence')
            : null
        await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutLocalProjection', 'persistence', () => db.transaction('rw', db.tables, async () => {
            if (await db.invoices.get(p.id)) return
            for (const item of p.items) if (item.storage_id) await adjustInventoryQuantity({
                workspaceId: p.workspace_id, productId: item.product_id, storageId: item.storage_id,
                quantityDelta: -(item.inventory_quantity ?? item.quantity), timestamp: input.timestamp, syncSource: 'remote', skipRemoteSync: true,
                movement: null
            })
            for (const plan of input.batchPlans) await commitStockBatchAllocations(
                p.workspace_id, plan.productId, plan.storageId, plan.allocations,
                { timestamp: input.timestamp, syncSource: 'remote', skipRemoteSync: true }
            )
            await db.invoices.put({
                id: p.id, invoiceid: `#${String(result.sequence_id).padStart(5, '0')}`, sequenceId: result.sequence_id,
                workspaceId: p.workspace_id, customerId: '', status: 'paid', totalAmount: p.total_amount,
                settlementCurrency: p.settlement_currency, origin: 'pos', cashierName: input.user.name,
                createdByName: input.user.name, createdAt: input.timestamp, updatedAt: input.timestamp,
                syncStatus: 'synced', lastSyncedAt: input.timestamp, version: 1, isDeleted: false
            })
        }), 'crudDebugger.details.dexiePersistence')
        // Remote hydration is follow-up work; the local invoice checkpoint is
        // written before checkout returns, preventing duplicate stock effects.
        scheduleReconciliation()
        return { sequenceId: result.sequence_id, loanId: aggregate?.loan.id ?? null }
    } catch (cause) {
        if (!committed && !usesLocalStockExecution(input.payload.workspace_id) && isRetriableWebRequestError(cause)) {
            const queued = await measureCheckoutStage(trace, 'crudDebugger.stages.posCheckoutOfflineQueue', 'persistence', () => queuePosCheckout(input, trace), 'crudDebugger.details.queuedForSync')
            trace?.addPendingStage('crudDebugger.stages.posCheckoutSyncQueued', 'network', 'crudDebugger.details.queuedForSync')
            return queued
        }
        throw new PosCheckoutError(committed, input.payload.id, cause)
    }
}
