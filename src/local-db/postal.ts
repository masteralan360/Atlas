import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { supabase } from '@/auth/supabase'
import { fetchPostalShipmentAttachmentMosaics } from './postalAttachments'
import { db } from './database'
import { toCamelCase } from '@/lib/utils'
import type { PaymentTransaction, BusinessPartner } from './models'
import { queryKeys } from '@/query/queryKeys'
import { queryClient } from '@/query/queryClient'
import {
  normalizePostalDashboardSummary,
  sanitizePostalSearch,
} from './postalSummary'
import type { PostalDashboardSummary } from './postalSummary'
import {
  startWorkspaceDataHydration,
  updateWorkspaceDataHydrationProgress,
  completeWorkspaceDataHydration,
  failWorkspaceDataHydration,
  cancelWorkspaceDataHydration,
  recordWorkspaceDataFetch,
} from '@/workspace/workspaceDataFreshness'
import {
  parseShipmentQr,
  parsePostalShipmentId,
  postalStates,
  type PostalShipment,
  type PostalOrganization,
  type PostalBranch,
  type PostalRole,
  type PostalEvent,
  type PostalTransfer,
  type PostalCodRecord,
  type PostalDeliveryFeeRecord,
  normalizePostalLocationCatalog,
  type PostalLocationCatalog,
} from '@/postal/domain'

export const postalTables = {
  shipments: 'postal_shipments',
  branches: 'postal_branches',
  organizations: 'postal_organizations',
  cod: 'postal_cod_records',
} as const
export const postalSummaryTables = [
  'postal_shipments',
  'postal_cod_records',
] as const
export interface PostalScope {
  workspaceId: string
  userId: string
  role: PostalRole
  permissionScope: string
}
export interface PostalPageInput extends PostalScope {
  kind: keyof typeof postalTables
  includeArchived?: boolean
  internalExpenseBranchFilter?: 'active' | 'all' | 'not-tracked'
  branchId?: string
  page: number
  pageSize: number
  search: string
  status?: string
  codKind?: 'all' | 'collection' | 'settlement'
  start?: string
  end?: string
}
export interface PostalCodSummary {
  collection_total: string
  settlement_total: string
  net_total: string
}
export interface PostalPage<T> {
  rows: T[]
  total: number
  summary?: PostalCodSummary
}
export interface PostalSummaryInput extends PostalScope {
  search: string
  status?: string
  start?: string
  end?: string
}

function postalLocationCatalogCacheId(scope: PostalScope) {
  return `${scope.workspaceId}:${scope.userId}:${scope.role}:${scope.permissionScope}:postal_locations:postal-location-catalog`
}

async function readCachedPostalLocationCatalog(scope: PostalScope) {
  const cached = await db.table('postal_cache').get(postalLocationCatalogCacheId(scope)) as
    | { data?: { catalog?: unknown } }
    | undefined
  const value = cached?.data?.catalog
  if (!value || typeof value !== 'object') return null
  const catalog = value as Partial<PostalLocationCatalog>
  return Array.isArray(catalog.governorates) && Array.isArray(catalog.tariffs)
    ? catalog as PostalLocationCatalog
    : null
}

export function usePostalLocationCatalog(scope: PostalScope, enabled = true) {
  return useQuery({
    queryKey: queryKeys.postal.locationCatalog(scope),
    enabled: enabled && Boolean(scope.workspaceId && scope.userId),
    staleTime: 5 * 60_000,
    queryFn: async ({ signal }): Promise<PostalLocationCatalog> => {
      try {
        const result = await tracked(
          scope,
          ['postal_locations', 'postal_governorates', 'postal_shipment_tariffs'],
          signal,
          async () => {
            const [governorates, areas, tariffs] = await Promise.all([
              supabase.from('postal_governorates')
                .select('id, label_en, label_ar, label_ku, display_order, tariff_profile, is_active')
                .order('display_order', { ascending: true })
                .abortSignal(signal),
              supabase.from('postal_locations')
                .select('governorate, area, label_en, label_ar, label_ku, display_order, is_active, tariff_zone')
                .order('governorate', { ascending: true })
                .order('display_order', { ascending: true })
                .abortSignal(signal),
              supabase.from('postal_shipment_tariffs')
                .select('tariff_profile, shipment_size, tariff_zone, fee, label_key, display_order, is_active')
                .order('display_order', { ascending: true })
                .abortSignal(signal),
            ])
            const error = governorates.error ?? areas.error ?? tariffs.error
            if (error) return { data: null, error }
            const catalog = normalizePostalLocationCatalog(
              governorates.data,
              areas.data,
              tariffs.data,
            )
            return { data: { id: 'postal-location-catalog', catalog }, error: null }
          },
          (result, table) => table === 'postal_locations'
            ? result.catalog.governorates.reduce((count, governorate) => count + governorate.areas.length, 0)
            : table === 'postal_governorates'
              ? result.catalog.governorates.length
              : result.catalog.tariffs.length,
        )
        return result.catalog
      } catch (error) {
        if (signal.aborted) throw error
        const cached = await readCachedPostalLocationCatalog(scope)
        if (cached) return cached
        throw error
      }
    },
  })
}

export async function tracked<T>(
  scope: PostalScope,
  table: string | readonly string[],
  signal: AbortSignal | undefined,
  read: () => PromiseLike<{ data: T | null; error: unknown }>,
  count: (data: T, table: string) => number,
): Promise<T> {
  const op = crypto.randomUUID()
  const tables = typeof table === 'string' ? [table] : table
  const cacheTable = tables[0]
  for (const name of tables)
    startWorkspaceDataHydration(scope.workspaceId, 'supabase', name, op)
  try {
    const { data, error } = await read()
    if (error) throw error
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    if (data === null) throw new Error('postal_unavailable')
    for (const name of tables)
      updateWorkspaceDataHydrationProgress(
        scope.workspaceId,
        'supabase',
        name,
        count(data, name),
        op,
      )
    // Cache canonical server rows, rather than duplicating a snapshot on every
    // refetch. There are no offline/optimistic rows in this transaction-only cache.
    const body = data as Record<string, unknown>
    const rows: unknown[] = Array.isArray(data)
      ? data
      : Array.isArray(body.rows)
        ? body.rows
        : [data]
    const snapshots = rows.flatMap((row) => {
      if (!row || typeof row !== 'object') return []
      const record = row as Record<string, unknown>
      const id =
        typeof record.id === 'string'
          ? record.id
          : typeof record.user_id === 'string'
            ? record.user_id
            : null
      if (!id) return []
      return [
        {
          id: `${scope.workspaceId}:${scope.userId}:${scope.role}:${scope.permissionScope}:${cacheTable}:${id}`,
          workspaceId: scope.workspaceId,
          viewerId: scope.userId,
          table: cacheTable,
          fetchedAt: Date.now(),
          data: record,
        },
      ]
    })
    if (snapshots.length) await db.table('postal_cache').bulkPut(snapshots)
    const stale = await db
      .table('postal_cache')
      .where('fetchedAt')
      .below(Date.now() - 86400000)
      .limit(200)
      .primaryKeys()
    if (stale.length) await db.table('postal_cache').bulkDelete(stale)
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    for (const name of tables) {
      recordWorkspaceDataFetch(scope.workspaceId, 'supabase', undefined, name)
      completeWorkspaceDataHydration(
        scope.workspaceId,
        'supabase',
        name,
        undefined,
        op,
      )
    }
    return data
  } catch (error) {
    for (const name of tables) {
      if (signal?.aborted)
        cancelWorkspaceDataHydration(scope.workspaceId, 'supabase', name, op)
      else
        failWorkspaceDataHydration(
          scope.workspaceId,
          'supabase',
          name,
          undefined,
          op,
        )
    }
    throw error
  }
}
function normalizeShipment(row: PostalShipment): PostalShipment {
  const deliveryFee =
    row.delivery_fee === null || row.delivery_fee === undefined
      ? null
      : Number(row.delivery_fee)
  const deliveryFeeTariff =
    row.delivery_fee_tariff === null || row.delivery_fee_tariff === undefined
      ? row.shipment_size == null ? null : deliveryFee
      : Number(row.delivery_fee_tariff)
  const deliveryFeeAddon =
    row.delivery_fee_addon === null || row.delivery_fee_addon === undefined
      ? row.shipment_size == null ? deliveryFee ?? 0 : 0
      : Number(row.delivery_fee_addon)
  if (
    !row.id ||
    !row.qr_id ||
    !Number.isSafeInteger(Number(row.shipment_number)) ||
    Number(row.shipment_number) <= 0 ||
    !postalStates.includes(row.state) ||
    !Number.isSafeInteger(Number(row.cod_amount)) ||
    (deliveryFee !== null &&
      (!Number.isSafeInteger(deliveryFee) || deliveryFee <= 0)) ||
    (deliveryFeeTariff !== null &&
      (!Number.isSafeInteger(deliveryFeeTariff) || deliveryFeeTariff < 0)) ||
    !Number.isSafeInteger(deliveryFeeAddon) ||
    deliveryFeeAddon < 0 ||
    (deliveryFee !== null &&
      deliveryFee !== (deliveryFeeTariff ?? 0) + deliveryFeeAddon) ||
    (deliveryFee === null &&
      (deliveryFeeTariff !== null || deliveryFeeAddon !== 0)) ||
    (row.shipment_size != null &&
      !['carton', 'ship', 'small_package'].includes(row.shipment_size)) ||
    (row.tariff_zone != null && !['center', 'outside'].includes(row.tariff_zone)) ||
    (row.is_archive !== undefined && typeof row.is_archive !== 'boolean')
  )
    throw new Error('postal_invalid_result')
  return {
    ...row,
    is_archive: row.is_archive === true,
    shipment_number: Number(row.shipment_number),
    cod_amount: Number(row.cod_amount),
    delivery_fee: deliveryFee,
    delivery_fee_tariff: deliveryFeeTariff,
    delivery_fee_addon: deliveryFeeAddon,
  }
}

export interface PostalShipmentTransitionContext {
  shipment: PostalShipment
  transfer?: PostalTransfer
}

export async function fetchPostalShipmentTransitionContext(
  scope: PostalScope,
  shipmentId: string,
  signal?: AbortSignal,
): Promise<PostalShipmentTransitionContext> {
  return tracked(
    scope,
    ['postal_shipments', 'postal_transfers'],
    signal,
    async () => {
      const { data: shipmentRow, error: shipmentError } = await supabase
        .from('postal_shipments')
        .select('*')
        .eq('workspace_id', scope.workspaceId)
        .eq('id', shipmentId)
        .is('deleted_at', null)
        .abortSignal(signal ?? new AbortController().signal)
        .maybeSingle()
      if (shipmentError) return { data: null, error: shipmentError }
      if (!shipmentRow) return { data: null, error: new Error('postal_unavailable') }

      const { data: transferRows, error: transferError } = await supabase
        .from('postal_transfers')
        .select('*')
        .eq('workspace_id', scope.workspaceId)
        .eq('shipment_id', shipmentId)
        .in('status', ['authorized', 'dispatched'])
        .abortSignal(signal ?? new AbortController().signal)
      if (transferError) return { data: null, error: transferError }
      const activeTransfer = transferRows?.[0] as PostalTransfer | undefined
      return {
        data: {
          shipment: normalizeShipment(shipmentRow as PostalShipment),
          ...(activeTransfer ? { transfer: activeTransfer } : {}),
        },
        error: null,
      }
    },
    () => 1,
  )
}
function normalizePostalCodActivityPage(value: unknown): PostalPage<PostalCodRecord> {
  if (!value || typeof value !== 'object')
    throw new Error('postal_invalid_result')
  const result = value as Record<string, unknown>
  const summary = result.summary
  if (!Array.isArray(result.rows) || !Number.isSafeInteger(result.total) || Number(result.total) < 0 || !summary || typeof summary !== 'object')
    throw new Error('postal_invalid_result')
  const totals = summary as Record<string, unknown>
  for (const field of ['collection_total', 'settlement_total', 'net_total']) {
    if (typeof totals[field] !== 'string' || !/^-?\d+$/.test(totals[field]))
      throw new Error('postal_invalid_result')
  }
  const rows = result.rows.map((value) => {
    if (!value || typeof value !== 'object')
      throw new Error('postal_invalid_result')
    const row = value as Record<string, unknown>
    const shipment = row.postal_shipments
    if (
      typeof row.id !== 'string' ||
      typeof row.shipment_id !== 'string' ||
      typeof row.organization_id !== 'string' ||
      (row.kind !== 'collection' && row.kind !== 'settlement') ||
      !Number.isSafeInteger(Number(row.signed_amount)) ||
      Number(row.signed_amount) === 0 ||
      typeof row.created_at !== 'string' ||
      !shipment || typeof shipment !== 'object'
    ) throw new Error('postal_invalid_result')
    const shipmentRow = shipment as Record<string, unknown>
    if (
      !Number.isSafeInteger(Number(shipmentRow.shipment_number)) ||
      Number(shipmentRow.shipment_number) <= 0 ||
      typeof shipmentRow.created_at !== 'string' ||
      typeof shipmentRow.recipient_name !== 'string' ||
      typeof shipmentRow.primary_phone !== 'string'
    ) throw new Error('postal_invalid_result')
    return {
      ...row,
      signed_amount: Number(row.signed_amount),
      postal_shipments: {
        shipment_number: Number(shipmentRow.shipment_number),
        created_at: shipmentRow.created_at,
        recipient_name: shipmentRow.recipient_name,
        primary_phone: shipmentRow.primary_phone,
      },
    } as PostalCodRecord
  })
  return {
    rows,
    total: Number(result.total),
    summary: {
      collection_total: totals.collection_total as string,
      settlement_total: totals.settlement_total as string,
      net_total: totals.net_total as string,
    },
  }
}
function normalizePostalShipmentPage(
  value: unknown,
): PostalPage<PostalShipment & { organization_name: string | null }> {
  if (!value || typeof value !== 'object')
    throw new Error('postal_invalid_result')
  const result = value as Record<string, unknown>
  if (
    !Array.isArray(result.rows) ||
    !Number.isSafeInteger(result.total) ||
    Number(result.total) < 0
  ) throw new Error('postal_invalid_result')
  const rows = result.rows.map((value) => {
    if (!value || typeof value !== 'object')
      throw new Error('postal_invalid_result')
    const row = value as PostalShipment & { organization_name?: unknown }
    if (
      row.organization_name !== undefined &&
      row.organization_name !== null &&
      typeof row.organization_name !== 'string'
    )
      throw new Error('postal_invalid_result')
    return {
      ...normalizeShipment(row),
      organization_name: typeof row.organization_name === 'string' ? row.organization_name : null,
    }
  })
  return { rows, total: Number(result.total) }
}
export function usePostalPage<T>(input: PostalPageInput, enabled = true) {
  return useQuery({
    queryKey: queryKeys.postal.page(input),
    enabled: enabled && !!input.workspaceId,
    queryFn: async ({ signal }): Promise<PostalPage<T>> => {
      const table = postalTables[input.kind]
      if (input.kind === 'cod') {
        return tracked(
          input,
          [table, 'postal_shipments', 'postal_organizations'],
          signal,
          async () => {
            const { data, error } = await supabase.rpc('postal_cod_activity_page', {
              p_workspace_id: input.workspaceId,
              p_page: input.page,
              p_page_size: input.pageSize,
              p_search: sanitizePostalSearch(input.search),
              p_kind: input.codKind ?? 'all',
              p_start: input.start ?? null,
              p_end: input.end ?? null,
            }).abortSignal(signal)
            if (error) return { data: null, error }
            return {
              data: normalizePostalCodActivityPage(data) as PostalPage<T>,
              error: null,
            }
          },
          (result) => result.rows.length,
        )
      }
      if (input.kind === 'shipments') {
        return tracked(
          input,
          [table, 'postal_organizations'],
          signal,
          async () => {
            const { data, error } = input.includeArchived
              ? await supabase.rpc('postal_archived_shipment_page', {
                  p_workspace_id: input.workspaceId,
                  p_page: input.page,
                  p_page_size: input.pageSize,
                }).abortSignal(signal)
              : await supabase.rpc('postal_shipment_page', {
                  p_workspace_id: input.workspaceId,
                  p_page: input.page,
                  p_page_size: input.pageSize,
                  p_search: sanitizePostalSearch(input.search),
                  p_status: input.status ?? 'all',
                  p_start: input.start ?? null,
                  p_end: input.end ?? null,
                }).abortSignal(signal)
            if (error) return { data: null, error }
            const page = normalizePostalShipmentPage(data) as PostalPage<T>
            const shipmentRows = page.rows as Array<T & PostalShipment>
            const arrivedShipments = input.includeArchived
              ? []
              : shipmentRows.filter(
                  (shipment) => shipment.state === 'arrived' && shipment.current_branch_id,
                )
            const arrivedBranchNames = new Map<string, string>()
            if (arrivedShipments.length) {
              const arrivedTransfers = await tracked<Array<
                Pick<PostalTransfer, 'destination_id' | 'destination_name'> & {
                  id: string
                  shipment_id: string
                  authorized_at: string
                }
              >>(
                input,
                'postal_transfers',
                signal,
                () => supabase
                  .from('postal_transfers')
                  .select('id,shipment_id,destination_id,destination_name,authorized_at')
                  .eq('workspace_id', input.workspaceId)
                  .eq('status', 'arrived')
                  .in('shipment_id', arrivedShipments.map((shipment) => shipment.id))
                  .order('authorized_at', { ascending: false })
                  .order('id', { ascending: false })
                  .abortSignal(signal),
                (rows) => rows.length,
              )
              for (const shipment of arrivedShipments) {
                const transfer = arrivedTransfers.find(
                  (candidate) =>
                    candidate.shipment_id === shipment.id &&
                    candidate.destination_id === shipment.current_branch_id,
                )
                if (transfer?.destination_name) {
                  arrivedBranchNames.set(shipment.id, transfer.destination_name)
                }
              }
            }
            let attachmentMosaics: Record<string, import('./postalAttachments').PostalShipmentAttachment[]> = {}
            try {
              attachmentMosaics = await fetchPostalShipmentAttachmentMosaics(
                input.workspaceId,
                shipmentRows.map((shipment) => shipment.id),
                signal,
              )
            } catch (attachmentError) {
              if (signal.aborted) throw attachmentError
            }
            return {
              data: {
                ...page,
                rows: shipmentRows.map((shipment) => ({
                  ...shipment,
                  arrived_branch_name: arrivedBranchNames.get(shipment.id) ?? null,
                  attachmentMosaic: attachmentMosaics[shipment.id] ?? [],
                })),
              },
              error: null,
            }
          },
          (result, trackedTable) => trackedTable === 'postal_organizations'
            ? new Set(
                (result.rows as Array<Pick<PostalShipment, 'organization_id'>>)
                  .map((shipment) => shipment.organization_id),
              ).size
            : result.rows.length,
        )
      }
      return tracked(
        input,
        table,
        signal,
        async () => {
          let query = supabase
            .from(table)
            .select('*', { count: 'exact' })
            .eq('workspace_id', input.workspaceId)
          if (input.kind === 'branches' && input.branchId) {
            query = query.eq('id', input.branchId)
          }
          const search = sanitizePostalSearch(input.search)
          if (search) query = query.ilike('name', `%${search}%`)
          if (input.kind === 'branches' && input.internalExpenseBranchFilter) {
            if (input.internalExpenseBranchFilter === 'not-tracked') {
              query = query.eq('track_internal_delivery_expenses', false)
            } else {
              query = query.eq('track_internal_delivery_expenses', true)
              if (input.internalExpenseBranchFilter === 'active') {
                query = query.eq('active', true)
              }
            }
          }
          if (input.start) query = query.gte('created_at', input.start)
          if (input.end) query = query.lt('created_at', input.end)
          query =
            input.kind === 'branches' || input.kind === 'organizations'
              ? query.order('name').order('id')
              : query
                  .order('created_at', { ascending: false })
                  .order('id', { ascending: false })
          const { data, count, error } = await query
            .range(
              (input.page - 1) * input.pageSize,
              input.page * input.pageSize - 1,
            )
            .abortSignal(signal)
          if (error) return { data: null, error }
          const rows: unknown[] = data ?? []
          const normalizedRows =
            input.kind === 'shipments'
              ? rows.map((row) => {
                  const shipment = row as PostalShipment & {
                    postal_organizations?: { name?: unknown } | null
                  }
                  const { postal_organizations, ...shipmentFields } = shipment
                  return {
                    ...normalizeShipment(shipmentFields),
                    ...(input.role === 'admin'
                      ? {
                          organization_name:
                            typeof postal_organizations?.name === 'string'
                              ? postal_organizations.name
                              : null,
                        }
                      : {}),
                  }
                })
              : rows
          return {
            data: { rows: normalizedRows as T[], total: count ?? 0 },
            error: null,
          }
        },
        (result, trackedTable) => {
          if (
            trackedTable === 'postal_organizations' &&
            input.kind === 'shipments'
          ) {
            const shipmentRows = result.rows as PostalShipment[]
            return new Set(
              shipmentRows.map((shipment) => shipment.organization_id),
            ).size
          }
          return result.rows.length
        },
      )
    },
  })
}

/** Fetches the complete filtered shipment list in one database snapshot for printing. */
export async function fetchPostalShipmentsForPrint(
  input: PostalSummaryInput,
  signal: AbortSignal,
): Promise<PostalPage<PostalShipment & { organization_name: string | null }>> {
  return tracked(
    input,
    ['postal_shipments', 'postal_organizations'],
    signal,
    async () => {
      const { data, error } = await supabase.rpc('postal_shipment_print_snapshot', {
        p_workspace_id: input.workspaceId,
        p_search: sanitizePostalSearch(input.search),
        p_status: input.status ?? 'all',
        p_start: input.start ?? null,
        p_end: input.end ?? null,
      }).abortSignal(signal)
      if (error) return { data: null, error }

      const result = normalizePostalShipmentPage(data)
      const uniqueIds = new Set(result.rows.map((shipment) => shipment.id))
      if (result.rows.length !== result.total || uniqueIds.size !== result.rows.length) {
        throw new Error('postal_results_changed')
      }
      return { data: result, error: null }
    },
    (result, table) => table === 'postal_organizations'
      ? new Set(result.rows.map((shipment) => shipment.organization_id)).size
      : result.rows.length,
  )
}

export function usePrimaryPostalBranch(scope: PostalScope, enabled = true) {
  return useQuery({
    queryKey: queryKeys.postal.primaryBranch(scope),
    enabled: enabled && !!scope.workspaceId,
    queryFn: async ({ signal }): Promise<PostalBranch | null> => {
      const rows = await tracked<PostalBranch[]>(
        scope,
        'postal_branches',
        signal,
        () =>
          supabase
            .from('postal_branches')
            .select('*')
            .eq('workspace_id', scope.workspaceId)
            .eq('is_primary', true)
            .eq('active', true)
            .limit(1)
            .abortSignal(signal),
        (data) => data.length,
      )
      return rows[0] ?? null
    },
  })
}
export function usePostalSummary(input: PostalSummaryInput, enabled = true) {
  return useQuery({
    queryKey: queryKeys.postal.summary(input),
    enabled: enabled && !!input.workspaceId && !!input.userId,
    queryFn: ({ signal }): Promise<PostalDashboardSummary> =>
      tracked(
        input,
        postalSummaryTables,
        signal,
        async () => {
          const { data, error } = await supabase
            .rpc('postal_dashboard_summary', {
              p_workspace_id: input.workspaceId,
              p_search: sanitizePostalSearch(input.search),
              p_status: input.status ?? 'all',
              p_start: input.start ?? null,
              p_end: input.end ?? null,
            })
            .abortSignal(signal)
          if (error) throw error
          return { data: normalizePostalDashboardSummary(data), error: null }
        },
        (summary, table) =>
          table === 'postal_cod_records'
            ? summary.collection_records
            : summary.total_shipments,
      ),
  })
}
export function usePostalDetail(scope: PostalScope, shipmentId: string) {
  return useQuery({
    queryKey: queryKeys.postal.detail(scope, shipmentId),
    enabled: !!shipmentId && !!scope.workspaceId,
    queryFn: async ({ signal }) => {
      const parsedId = parsePostalShipmentId(shipmentId)
      if (!parsedId) throw new Error('postal_unavailable')
      const yearStart = `${String(parsedId.year).padStart(4, '0')}-01-01T00:00:00.000Z`
      const nextYearStart = `${String(parsedId.year + 1).padStart(4, '0')}-01-01T00:00:00.000Z`
      const shipment = await tracked<PostalShipment>(
        scope,
        'postal_shipments',
        signal,
        () =>
          supabase
            .from('postal_shipments')
            .select('*')
            .eq('workspace_id', scope.workspaceId)
            .eq('shipment_number', parsedId.shipmentNumber)
            .gte('created_at', yearStart)
            .lt('created_at', nextYearStart)
            .is('deleted_at', null)
            .abortSignal(signal)
            .single(),
        () => 1,
      )
      const [organization, transfers, summary, attachmentCount] = await Promise.all([
        tracked<{ id: string; name: string; phone: string | null }>(
          scope,
          'postal_organizations',
          signal,
          () =>
            supabase
              .from('postal_organizations')
              .select('id,name,phone')
              .eq('workspace_id', scope.workspaceId)
              .eq('id', shipment.organization_id)
              .abortSignal(signal)
              .single(),
          () => 1,
        ),
        tracked<PostalTransfer[]>(
          scope,
          'postal_transfers',
          signal,
          () =>
            supabase
              .from('postal_transfers')
              .select('*')
              .eq('workspace_id', scope.workspaceId)
              .eq('shipment_id', shipment.id)
              .in('status', ['authorized', 'dispatched', 'arrived'])
              .order('authorized_at', { ascending: false })
              .order('id', { ascending: false })
              .limit(2)
              .abortSignal(signal),
          (x) => x.length,
        ),
        tracked<{
          collected: number
          settled: number
          record_count: number
          delivery_fee_collected: number
          delivery_fee_record_count: number
        }>(
          scope,
          'postal_cod_records',
          signal,
          () =>
            supabase
            .rpc('postal_financial_summary', { p_shipment_id: shipment.id })
              .abortSignal(signal),
          () => 1,
        ),
        tracked<number>(
          scope,
          'postal_shipment_attachments',
          signal,
          async () => {
            const { count, error } = await supabase
              .from('postal_shipment_attachments')
              .select('id', { count: 'exact', head: true })
              .eq('workspace_id', scope.workspaceId)
              .eq('shipment_id', shipment.id)
              .abortSignal(signal)
            return { data: count ?? 0, error }
          },
          () => 1,
        ),
      ])
      return {
        shipment: normalizeShipment(shipment as PostalShipment),
        organizationName: organization.name,
        organizationPhoneNumber: organization.phone ?? '',
        transfer: transfers.find(
          (candidate) => candidate.status === 'authorized' || candidate.status === 'dispatched',
        ),
        arrivedBranchName: shipment.state === 'arrived'
          ? transfers.find(
              (candidate) =>
                candidate.status === 'arrived' &&
                candidate.destination_id === shipment.current_branch_id,
            )?.destination_name ?? null
          : null,
        summary: {
          collected: Number(summary.collected),
          settled: Number(summary.settled),
          deliveryFeeCollected: Number(summary.delivery_fee_collected ?? 0),
        },
        attachmentCount,
      }
    },
  })
}
export function usePostalDeliveryFeeHistory(scope: PostalScope, id: string) {
  return useInfiniteQuery({
    queryKey: [...queryKeys.postal.detail(scope, id), 'delivery-fee-history'],
    enabled: !!id,
    initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => {
      const rows = await tracked<PostalDeliveryFeeRecord[]>(
        scope,
        'postal_delivery_fee_records',
        signal,
        () =>
          supabase
            .from('postal_delivery_fee_records')
            .select('*')
            .eq('workspace_id', scope.workspaceId)
            .eq('shipment_id', id)
            .order('created_at')
            .order('id')
            .range(pageParam, pageParam + 99)
            .abortSignal(signal),
        (rows) => rows.length,
      )
      return rows.map((row) => {
        const amount = Number(row.signed_amount)
        if (
          !row.id ||
          !row.shipment_id ||
          !Number.isSafeInteger(amount) ||
          amount <= 0 ||
          !row.created_at
        )
          throw new Error('postal_invalid_result')
        return { ...row, signed_amount: amount }
      })
    },
    getNextPageParam: (last, pages) =>
      last.length === 100 ? pages.length * 100 : undefined,
  })
}
export function usePostalCodHistory(scope: PostalScope, id: string) {
  return useInfiniteQuery({
    queryKey: [...queryKeys.postal.detail(scope, id), 'cod-history'],
    enabled: !!id,
    initialPageParam: 0,
    queryFn: ({ signal, pageParam }) =>
      tracked<PostalCodRecord[]>(
        scope,
        'postal_cod_records',
        signal,
        () =>
          supabase
            .from('postal_cod_records')
            .select('*')
            .eq('workspace_id', scope.workspaceId)
            .eq('shipment_id', id)
            .order('created_at')
            .order('id')
            .range(pageParam, pageParam + 99)
            .abortSignal(signal),
        (x) => x.length,
      ),
    getNextPageParam: (last, pages) =>
      last.length === 100 ? pages.length * 100 : undefined,
  })
}
export function usePostalEvents(scope: PostalScope, id: string) {
  return useInfiniteQuery({
    queryKey: queryKeys.postal.events(scope, id),
    enabled: !!id,
    initialPageParam: 0,
    queryFn: ({ signal, pageParam }) =>
      tracked<PostalEvent[]>(
        scope,
        'postal_events',
        signal,
        () =>
          supabase
            .from('postal_events')
            .select('*')
            .eq('workspace_id', scope.workspaceId)
            .eq('shipment_id', id)
            .gt('sequence', pageParam)
            .order('sequence')
            .limit(100)
            .abortSignal(signal),
        (x) => x.length,
      ),
    getNextPageParam: (last) =>
      last.length === 100 ? last[last.length - 1].sequence : undefined,
  })
}
export function usePostalMembers(scope: PostalScope, organizationId: string) {
  return useInfiniteQuery({
    queryKey: queryKeys.postal.members(scope, organizationId),
    enabled: !!organizationId && scope.role === 'admin',
    initialPageParam: '',
    queryFn: ({ signal, pageParam }) =>
      tracked<
        Array<{
          user_id: string
          organization_id: string
          profiles: { name: string } | null
        }>
      >(
        scope,
        'postal_memberships',
        signal,
        () => {
          let q = supabase
            .from('postal_memberships')
            .select(
              'user_id,organization_id,profiles!postal_memberships_user_id_fkey(name)',
            )
            .eq('workspace_id', scope.workspaceId)
            .eq('organization_id', organizationId)
            .order('user_id')
            .limit(50)
          if (pageParam) q = q.gt('user_id', pageParam)
          return q.abortSignal(signal).returns<
            Array<{
              user_id: string
              organization_id: string
              profiles: { name: string } | null
            }>
          >()
        },
        (x) => x.length,
      ),
    getNextPageParam: (last) =>
      last.length === 50 ? last[last.length - 1].user_id : undefined,
  })
}
export async function resolvePostalQr(scope: PostalScope, raw: string) {
  const qr = parseShipmentQr(raw)
  if (!qr) throw new Error('postal_invalid_qr')
  const data = await tracked<PostalShipment>(
    scope,
    'postal_shipments',
    undefined,
    () =>
      supabase
        .from('postal_shipments')
        .select('*')
        .eq('workspace_id', scope.workspaceId)
        .eq('qr_id', qr)
        .is('deleted_at', null)
        .single(),
    () => 1,
  )
  return normalizeShipment(data)
}

export async function getPostalOrganization(
  scope: PostalScope,
  organizationId: string,
): Promise<Pick<PostalOrganization, 'name' | 'phone'>> {
  const organization = await tracked<Pick<PostalOrganization, 'id' | 'name' | 'phone'>>(
    scope,
    'postal_organizations',
    undefined,
    () =>
      supabase
        .from('postal_organizations')
        .select('id,name,phone')
        .eq('workspace_id', scope.workspaceId)
        .eq('id', organizationId)
        .single(),
    () => 1,
  )
  return { name: organization.name, phone: organization.phone }
}

export async function searchPostalDrivers(
  scope: PostalScope,
  search: string,
): Promise<BusinessPartner[]> {
  const { data, error } = await supabase
    .schema('crm')
    .from('agents')
    .select('id,business_partners!inner(*)')
    .eq('workspace_id', scope.workspaceId)
    .eq('agent_type', 'driver')
    .eq('status', 'active')
    .eq('is_deleted', false)
    .eq('business_partners.is_deleted', false)
    .ilike(
      'business_partners.partner_name',
      `%${search.trim().replace(/[%_]/g, '')}%`,
    )
    .order('id')
    .limit(20)
    .returns<
      Array<{ id: string; business_partners: Record<string, unknown> }>
    >()
  if (error) throw error
  return (data ?? []).map(
    (row) =>
      ({
        ...toCamelCase(row.business_partners),
        agentFacetId: row.id,
        syncStatus: 'synced',
      }) as unknown as BusinessPartner,
  )
}
export async function postalCommand<T>(
  scope: PostalScope,
  command: string,
  payload: object,
  requestId: string,
): Promise<T> {
  const { data, error } = await supabase.rpc('postal_command', {
    p_command: command,
    p_payload: { ...payload, workspace_id: scope.workspaceId },
    p_request_id: requestId,
  })
  if (error) throw error
  if (data?.payment_transaction) {
    try {
      await db.payment_transactions.put({
        ...toCamelCase(data.payment_transaction),
        syncStatus: 'synced',
        lastSyncedAt: new Date().toISOString(),
      } as unknown as PaymentTransaction)
    } catch (cacheError) {
      console.warn(
        '[Postal] Payment committed; local cache refresh failed',
        cacheError,
      )
    }
  }
  if (command === 'deliver') {
    const shipmentId = (payload as { id?: unknown }).id
    if (typeof shipmentId === 'string') {
      await refreshPostalRecipientPaymentCache(scope, [shipmentId])
    }
  }
  await queryClient.invalidateQueries({
    queryKey: ['generate_qr_batch', 'set_qr_batch_active', 'delete_qr_batch'].includes(command)
      ? queryKeys.postal.qrBatches(scope.workspaceId)
      : command === 'internal_delivery_expense_payment'
        ? queryKeys.postal.internalExpenses(scope.workspaceId)
        : queryKeys.postal.all(scope.workspaceId),
  })
  if (
    command === 'collection' ||
    command === 'settlement' ||
    command === 'delivery_fee_collection' ||
    command === 'internal_delivery_expense_payment'
  ) {
    window.dispatchEvent(new CustomEvent('payment-transactions:changed'))
  }
  return data as T
}

export async function refreshPostalRecipientPaymentCache(
  scope: PostalScope,
  shipmentIds: string[],
) {
  const ids = [...new Set(shipmentIds.filter(Boolean))]
  if (!ids.length) return

  try {
    for (let start = 0; start < ids.length; start += 100) {
      const batch = ids.slice(start, start + 100)
      const { data, error } = await supabase
        .from('payment_transactions')
        .select('*')
        .eq('workspace_id', scope.workspaceId)
        .eq('source_module', 'postal_service')
        .eq('source_type', 'postal_cod')
        .in('source_record_id', batch)
      if (error) throw error
      if (!data?.length) continue

      const syncedAt = new Date().toISOString()
      const transactions = data.map((row) => ({
        ...toCamelCase(row as Record<string, unknown>),
        syncStatus: 'synced',
        lastSyncedAt: syncedAt,
      })) as unknown as PaymentTransaction[]
      await db.transaction('rw', db.payment_transactions, async () => {
        for (const transaction of transactions) {
          const cached = await db.payment_transactions.get(transaction.id)
          if (
            cached?.syncStatus === 'pending' ||
            cached?.syncStatus === 'conflict' ||
            (cached && cached.version > transaction.version)
          ) continue
          await db.payment_transactions.put(transaction)
        }
      })
    }
  } catch (cacheError) {
    console.warn(
      '[Postal] Recipient payments committed; local cache refresh failed',
      cacheError,
    )
  }

  window.dispatchEvent(new CustomEvent('payment-transactions:changed'))
}

export async function postalBulkAdvanceCommand<T>(
  scope: PostalScope,
  command: string,
  payload: object,
  requestId: string,
): Promise<T> {
  const { data, error } = await supabase.rpc('postal_bulk_advance_step', {
    p_command: command,
    p_payload: { ...payload, workspace_id: scope.workspaceId },
    p_request_id: requestId,
  })
  if (error) throw error
  return data as T
}

export async function refreshPostalData(scope: PostalScope) {
  await queryClient.invalidateQueries({
    queryKey: queryKeys.postal.all(scope.workspaceId),
  })
}

export async function setPostalShipmentArchived(
  scope: PostalScope,
  shipmentId: string,
  isArchive: boolean,
  requestId: string,
): Promise<PostalShipment> {
  const { data, error } = await supabase.rpc('postal_set_shipment_archive', {
    p_workspace_id: scope.workspaceId,
    p_shipment_id: shipmentId,
    p_is_archive: isArchive,
    p_request_id: requestId,
  })
  if (error) throw error
  if (!data || typeof data !== 'object') throw new Error('postal_invalid_result')
  const shipment = normalizeShipment(data as PostalShipment)
  if (shipment.id !== shipmentId || shipment.is_archive !== isArchive) {
    throw new Error('postal_archive_conflict')
  }
  await queryClient.invalidateQueries({
    queryKey: queryKeys.postal.all(scope.workspaceId),
  })
  return shipment
}

export async function restorePostalShipmentToDraft(
  scope: PostalScope,
  shipmentId: string,
  expectedRevision: number,
  requestId: string,
): Promise<PostalShipment> {
  const { data, error } = await supabase.rpc('postal_restore_shipment_to_draft', {
    p_workspace_id: scope.workspaceId,
    p_shipment_id: shipmentId,
    p_expected_revision: expectedRevision,
    p_request_id: requestId,
  })
  if (error) throw error
  if (!data || typeof data !== 'object') throw new Error('postal_invalid_result')
  const shipment = normalizeShipment(data as PostalShipment)
  if (
    shipment.id !== shipmentId ||
    shipment.state !== 'draft' ||
    shipment.is_archive
  ) {
    throw new Error('postal_restore_conflict')
  }
  await queryClient.invalidateQueries({
    queryKey: queryKeys.postal.all(scope.workspaceId),
  })
  return shipment
}

export async function postalSaveBranch(
  scope: PostalScope,
  payload: object,
  requestId: string,
): Promise<PostalBranch> {
  const { data, error } = await supabase.rpc('postal_save_branch', {
    p_payload: { ...payload, workspace_id: scope.workspaceId },
    p_request_id: requestId,
  })
  if (error) throw error
  await queryClient.invalidateQueries({
    queryKey: queryKeys.postal.all(scope.workspaceId),
  })
  if (!data || typeof data !== 'object' || !('id' in data))
    throw new Error('postal_invalid_result')
  return data as PostalBranch
}

export async function postalAddGovernorateBranches(
  scope: PostalScope,
  locale: 'en' | 'ar' | 'ku',
  branches: Array<{ name: string; governorate: string }>,
  requestId: string,
): Promise<{ count: number }> {
  const { data, error } = await supabase.rpc(
    'postal_add_governorate_branches',
    {
      p_locale: locale,
      p_branches: branches,
      p_request_id: requestId,
    },
  )
  if (error) throw error
  await queryClient.invalidateQueries({
    queryKey: queryKeys.postal.all(scope.workspaceId),
  })
  if (
    !data ||
    typeof data !== 'object' ||
    !('count' in data) ||
    typeof data.count !== 'number' ||
    !Number.isSafeInteger(data.count) ||
    data.count !== branches.length
  )
    throw new Error('postal_invalid_result')
  return data as { count: number }
}

export interface PostalAreaCreateInput {
  governorate: string
  area: string
  label_en: string | null
  label_ar: string | null
  label_ku: string | null
  tariff_zone: 'center' | 'outside' | null
}

export async function postalAddArea(
  scope: PostalScope,
  input: PostalAreaCreateInput,
): Promise<void> {
  const { error } = await supabase.rpc('postal_admin_add_area', {
    p_governorate: input.governorate,
    p_area: input.area,
    p_label_en: input.label_en,
    p_label_ar: input.label_ar,
    p_label_ku: input.label_ku,
    p_tariff_zone: input.tariff_zone,
  })
  if (error) throw error
  const catalogKey = queryKeys.postal.locationCatalog(scope)
  await queryClient.invalidateQueries({
    predicate: (query) =>
      query.queryKey[0] === catalogKey[0] &&
      query.queryKey[1] === catalogKey[1] &&
      query.queryKey[3] === catalogKey[3] &&
      query.queryKey[4] === catalogKey[4],
  })
}
