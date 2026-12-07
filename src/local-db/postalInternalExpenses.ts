import { useQuery } from '@tanstack/react-query'
import { supabase } from '@/auth/supabase'
import { queryKeys } from '@/query/queryKeys'
import { tracked, type PostalScope } from './postal'
import { canReadPostalStatement } from './postalStatementData'
import type { PostalBranch } from '@/postal/domain'

export const postalInternalExpenseTable = 'postal_internal_delivery_expenses'

export interface PostalInternalExpense {
  id: string
  workspace_id: string
  shipment_id: string
  branch_id: string
  branch_name: string
  organization_name: string
  payee: string
  amount: number
  delivery_fee: number | null
  paid: number
  received: number
  amount_due: number
  payable_due: number
  receivable_due: number
  shipment_number: number
  shipment_created_at: string
  governorate: string
  area: string
  created_at: string
  updated_at: string
}

export interface PostalInternalExpenseStatementInput extends PostalScope {
  branchId: string
  page: number
  pageSize: number
  search: string
  start?: string
  end?: string
}

export type PostalBranchExpensePrintInput = Omit<PostalInternalExpenseStatementInput, 'page' | 'pageSize'>

export interface PostalBranchExpensePrintData {
  branch: Pick<PostalBranch, 'id' | 'name' | 'governorate' | 'address'>
  entries: Array<PostalInternalExpense & { qr_id: string }>
  amount: bigint
  deliveryFee: bigint
  paid: bigint
  received: bigint
  payableDue: bigint
  receivableDue: bigint
  start?: string
  end?: string
  generatedAt: string
}

function normalizeExpense(value: unknown, workspaceId: string): PostalInternalExpense {
  const row = value as PostalInternalExpense | null
  if (!row || row.workspace_id !== workspaceId
    || [row.id, row.shipment_id, row.branch_id, row.branch_name, row.organization_name,
      row.payee, row.governorate, row.area].some((field) => typeof field !== 'string' || !field)
    || [row.shipment_created_at, row.created_at, row.updated_at].some((field) =>
      typeof field !== 'string' || !Number.isFinite(Date.parse(field)))
    || !Number.isSafeInteger(row.amount) || row.amount <= 0 || row.amount > 999999999999
    || (row.delivery_fee !== null && (!Number.isSafeInteger(row.delivery_fee) || row.delivery_fee < 0 || row.delivery_fee > 999999999999))
    || !Number.isSafeInteger(row.paid) || row.paid < 0 || row.paid > 999999999999
    || !Number.isSafeInteger(row.received) || row.received < 0
    || !Number.isSafeInteger(row.amount_due)
    || !Number.isSafeInteger(row.payable_due) || row.payable_due !== Math.max(row.amount_due, 0)
    || !Number.isSafeInteger(row.receivable_due) || row.receivable_due !== Math.max(-row.amount_due, 0)
    || row.amount_due !== (row.delivery_fee ?? 0) - row.amount - row.paid + row.received
    || !Number.isSafeInteger(row.shipment_number) || row.shipment_number < 1) {
    throw new Error('postal_invalid_result')
  }
  return row
}

export function usePostalInternalExpense(scope: PostalScope, shipmentId: string) {
  return useQuery({
    queryKey: queryKeys.postal.internalExpense(scope, shipmentId),
    enabled: canReadPostalStatement(scope) && Boolean(shipmentId),
    queryFn: ({ signal }) => tracked(scope, postalInternalExpenseTable, signal, async () => {
      const { data, error } = await supabase.from('postal_internal_expense_details')
        .select('*')
        .eq('workspace_id', scope.workspaceId)
        .eq('shipment_id', shipmentId)
        .abortSignal(signal)
        .maybeSingle()
      if (error) return { data: null, error }
      const expense = data ? normalizeExpense(data, scope.workspaceId) : null
      if (expense && expense.shipment_id !== shipmentId) throw new Error('postal_invalid_result')
      return { data: { expense }, error: null }
    }, ({ expense }) => expense ? 1 : 0),
  })
}

export function usePostalInternalExpenseStatement(input: PostalInternalExpenseStatementInput) {
  return useQuery({
    queryKey: queryKeys.postal.internalExpenseStatement(input),
    enabled: canReadPostalStatement(input) && Boolean(input.branchId),
    queryFn: ({ signal }) => tracked(input, postalInternalExpenseTable, signal,
      async () => ({ data: await fetchStatementPage(input, signal), error: null }),
      (statement) => statement.entries.length),
  })
}

async function fetchStatementPage(input: PostalInternalExpenseStatementInput, signal: AbortSignal) {
  const { data, error } = await supabase.rpc('postal_internal_expense_statement', {
    p_workspace_id: input.workspaceId,
    p_branch_id: input.branchId,
    p_page: input.page,
    p_page_size: input.pageSize,
    p_start: input.start ?? null,
    p_end: input.end ?? null,
    p_search: input.search,
  }).abortSignal(signal)
  if (error) throw error
  if (!data || !Array.isArray(data.rows) || data.rows.length > input.pageSize
    || !Number.isSafeInteger(data.total) || data.total < data.rows.length
    || typeof data.amount !== 'string' || !/^\d+$/.test(data.amount)
    || typeof data.delivery_fee !== 'string' || !/^\d+$/.test(data.delivery_fee)
    || typeof data.paid !== 'string' || !/^\d+$/.test(data.paid)
    || typeof data.received !== 'string' || !/^\d+$/.test(data.received)
    || typeof data.payable_due !== 'string' || !/^\d+$/.test(data.payable_due)
    || typeof data.receivable_due !== 'string' || !/^\d+$/.test(data.receivable_due)) {
    throw new Error('postal_invalid_result')
  }
  const entries: PostalInternalExpense[] = data.rows.map((row: unknown) => normalizeExpense(row, input.workspaceId))
  if (entries.some((row) => row.branch_id !== input.branchId)) throw new Error('postal_invalid_result')
  return {
    entries,
    total: Number(data.total),
    amount: BigInt(data.amount),
    deliveryFee: BigInt(data.delivery_fee),
    paid: BigInt(data.paid),
    received: BigInt(data.received),
    payableDue: BigInt(data.payable_due),
    receivableDue: BigInt(data.receivable_due),
  }
}

export async function fetchPostalBranchExpensePrint(input: PostalBranchExpensePrintInput, signal: AbortSignal) {
  if (!canReadPostalStatement(input) || !input.branchId) throw new Error('postal_not_authorized')
  return tracked<PostalBranchExpensePrintData>(input, [postalInternalExpenseTable, 'postal_branches', 'postal_shipments'], signal, async () => {
    const batchSize = 100
    const [first, branchResult] = await Promise.all([
      fetchStatementPage({ ...input, page: 1, pageSize: batchSize }, signal),
      supabase.from('postal_branches').select('id,name,governorate,address')
        .eq('workspace_id', input.workspaceId).eq('id', input.branchId).abortSignal(signal).single(),
    ])
    if (branchResult.error) throw branchResult.error
    const branch = branchResult.data
    if (!branch || branch.id !== input.branchId || typeof branch.name !== 'string'
      || typeof branch.governorate !== 'string' || (branch.address !== null && typeof branch.address !== 'string')) {
      throw new Error('postal_invalid_result')
    }

    const entries = [...first.entries]
    for (let page = 2; page <= Math.ceil(first.total / batchSize); page++) {
      const next = await fetchStatementPage({ ...input, page, pageSize: batchSize }, signal)
      if (next.total !== first.total || next.amount !== first.amount || next.deliveryFee !== first.deliveryFee
        || next.paid !== first.paid || next.received !== first.received
        || next.payableDue !== first.payableDue || next.receivableDue !== first.receivableDue) {
        throw new Error('postal_statement_changed')
      }
      entries.push(...next.entries)
    }
    const shipmentIds = [...new Set(entries.map((entry) => entry.shipment_id))]
    const totals = entries.reduce((sum, entry) => ({
      amount: sum.amount + BigInt(entry.amount),
      deliveryFee: sum.deliveryFee + BigInt(entry.delivery_fee ?? 0),
      paid: sum.paid + BigInt(entry.paid),
      received: sum.received + BigInt(entry.received),
      payableDue: sum.payableDue + BigInt(entry.payable_due),
      receivableDue: sum.receivableDue + BigInt(entry.receivable_due),
    }), { amount: 0n, deliveryFee: 0n, paid: 0n, received: 0n, payableDue: 0n, receivableDue: 0n })
    if (entries.length !== first.total || shipmentIds.length !== first.total
      || totals.amount !== first.amount || totals.deliveryFee !== first.deliveryFee || totals.paid !== first.paid
      || totals.received !== first.received || totals.payableDue !== first.payableDue
      || totals.receivableDue !== first.receivableDue) throw new Error('postal_statement_changed')

    const shipmentDetails = new Map<string, { qr_id: string }>()
    for (let offset = 0; offset < shipmentIds.length; offset += batchSize) {
      const batch = shipmentIds.slice(offset, offset + batchSize)
      const { data, error } = await supabase.from('postal_shipments').select('id,qr_id')
        .eq('workspace_id', input.workspaceId).is('deleted_at', null)
        .in('id', batch).abortSignal(signal)
      if (error) throw error
      for (const row of data ?? []) {
        if (!batch.includes(row.id) || typeof row.qr_id !== 'string' || !row.qr_id) {
          throw new Error('postal_invalid_result')
        }
        shipmentDetails.set(row.id, { qr_id: row.qr_id })
      }
    }
    const printEntries = entries.map((entry) => {
      const shipment = shipmentDetails.get(entry.shipment_id)
      if (!shipment) throw new Error('postal_statement_changed')
      return { ...entry, ...shipment }
    })
    return {
      data: { branch, entries: printEntries, ...totals, start: input.start, end: input.end, generatedAt: new Date().toISOString() },
      error: null,
    }
  }, (data, table) => table === 'postal_branches' ? 1 : data.entries.length)
}
