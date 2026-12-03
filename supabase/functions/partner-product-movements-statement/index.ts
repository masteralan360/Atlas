import "@supabase/functions-js/edge-runtime.d.ts"

import {
  buildPartnerProductMovements,
  type PartnerProductMovementsData,
  type PartnerProductMovementsStatement
} from "../../../src/lib/partnerProductMovements.ts"
import type {
  AgentCommissionEntry,
  AgentProductCommissionEntry,
  BusinessPartner,
  InventoryTransaction,
  Loan,
  OrderReturn,
  OrderReturnItem,
  Product,
  PurchaseOrder,
  Sale,
  SaleItem,
  SaleProductExchange,
  SaleReturn,
  SaleReturnItem,
  SalesOrder,
  SalesOrderAgentAssignment
} from "../../../src/local-db/models.ts"
import type { PartnerAccountStatementPeriod } from "../../../src/lib/partnerAccountStatement.ts"
import { corsHeaders, errorResponse, jsonResponse, readJson } from "../_shared/http.ts"
import { createRequestClient, getAuthenticatedUser } from "../_shared/supabase.ts"

const PAGE_SIZE = 1000
const ID_BATCH_SIZE = 100
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type StatementRequest = {
  workspaceId?: unknown
  partnerId?: unknown
  period?: unknown
  accumulateProducts?: unknown
}

type SupabaseClient = ReturnType<typeof createRequestClient>
type Query = any

function isUuid(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value)
}

function camelKey(value: string) {
  return value.replace(/_([a-z0-9])/g, (_match, character: string) => character.toUpperCase())
}

function camelize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelize)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [camelKey(key), camelize(nested)]))
}

function asRows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
    : []
}

function remoteTable(client: SupabaseClient, schema: string, table: string) {
  return schema === "public" ? client.from(table) : client.schema(schema).from(table)
}

async function readAll(
  client: SupabaseClient,
  schema: string,
  table: string,
  workspaceId: string,
  configure: (query: Query) => Query = (query) => query,
  columns = "*"
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await configure(
      remoteTable(client, schema, table).select(columns).eq("workspace_id", workspaceId)
    )
      .order("id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)
    if (error) throw error
    if (!data) throw new Error(`No rows returned from ${schema}.${table}`)
    rows.push(...data as Record<string, unknown>[])
    if (data.length < PAGE_SIZE) return rows
  }
}

async function readIds(
  client: SupabaseClient,
  schema: string,
  table: string,
  workspaceId: string,
  column: string,
  ids: string[],
  configure: (query: Query) => Query = (query) => query,
  columns = "*"
): Promise<Record<string, unknown>[]> {
  const uniqueIds = [...new Set(ids.filter(isUuid))]
  const batches: string[][] = []
  for (let offset = 0; offset < uniqueIds.length; offset += ID_BATCH_SIZE) {
    batches.push(uniqueIds.slice(offset, offset + ID_BATCH_SIZE))
  }
  const result: Record<string, unknown>[] = []
  for (let offset = 0; offset < batches.length; offset += 4) {
    const batchRows = await Promise.all(batches.slice(offset, offset + 4).map((batch) => readAll(
      client,
      schema,
      table,
      workspaceId,
      (query) => configure(query.in(column, batch)),
      columns
    )))
    result.push(...batchRows.flat())
  }
  return result
}

function applyPeriodBounds(query: Query, column: string, period: PartnerAccountStatementPeriod) {
  const end = periodEndExclusive(period)
  let filtered = query
  if (period.start) filtered = filtered.gte(column, period.start)
  if (end) filtered = filtered.lt(column, end)
  return filtered
}

async function readAllForPeriod(
  client: SupabaseClient,
  schema: string,
  table: string,
  workspaceId: string,
  period: PartnerAccountStatementPeriod,
  dateColumn: string,
  configure: (query: Query) => Query = (query) => query,
  includeUndated = false,
  columns = "*"
) {
  if (period.type === "allTime") return readAll(client, schema, table, workspaceId, configure, columns)
  const datedRows = readAll(client, schema, table, workspaceId,
    (query) => applyPeriodBounds(configure(query), dateColumn, period), columns)
  if (!includeUndated) return datedRows
  const [dated, undated] = await Promise.all([
    datedRows,
    readAll(client, schema, table, workspaceId, (query) => configure(query.is(dateColumn, null)), columns)
  ])
  return uniqueRows(dated, undated)
}

async function readIdsForPeriod(
  client: SupabaseClient,
  schema: string,
  table: string,
  workspaceId: string,
  idColumn: string,
  ids: string[],
  period: PartnerAccountStatementPeriod,
  dateColumn: string,
  configure: (query: Query) => Query = (query) => query,
  includeUndated = false,
  columns = "*"
) {
  if (period.type === "allTime") {
    return readIds(client, schema, table, workspaceId, idColumn, ids, configure, columns)
  }
  const datedRows = readIds(client, schema, table, workspaceId, idColumn, ids,
    (query) => applyPeriodBounds(configure(query), dateColumn, period), columns)
  if (!includeUndated) return datedRows
  const [dated, undated] = await Promise.all([
    datedRows,
    readIds(client, schema, table, workspaceId, idColumn, ids,
      (query) => configure(query.is(dateColumn, null)), columns)
  ])
  return uniqueRows(dated, undated)
}

function uniqueRows(...collections: Record<string, unknown>[][]) {
  const unique = new Map<string, Record<string, unknown>>()
  for (const row of collections.flat()) {
    const id = typeof row.id === "string" ? row.id : null
    if (id) unique.set(id, row)
  }
  return [...unique.values()]
}

function periodEndExclusive(period: PartnerAccountStatementPeriod) {
  if (!period.end) return null
  const end = new Date(period.end)
  if (!Number.isFinite(end.getTime())) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(period.end)) end.setDate(end.getDate() + 1)
  else end.setTime(end.getTime() + 1)
  return end.toISOString()
}

function parsePeriod(value: unknown): PartnerAccountStatementPeriod | null {
  if (!value || typeof value !== "object") return null
  const period = value as Record<string, unknown>
  const allowedTypes = new Set(["today", "month", "lastMonth", "allTime", "custom"])
  if (typeof period.type !== "string" || !allowedTypes.has(period.type)) return null
  if (period.start != null && (typeof period.start !== "string" || !Number.isFinite(new Date(period.start).getTime()))) return null
  if (period.end != null && (typeof period.end !== "string" || !Number.isFinite(new Date(period.end).getTime()))) return null
  return {
    type: period.type as PartnerAccountStatementPeriod["type"],
    ...(typeof period.start === "string" ? { start: period.start } : {}),
    ...(typeof period.end === "string" ? { end: period.end } : {})
  }
}

async function loadStorageAccess(client: SupabaseClient, workspaceId: string) {
  const [{ data: role, error: roleError }, { data: exclusionRows, error: exclusionsError }] = await Promise.all([
    client.rpc("current_user_role"),
    client.from("storage_member_exclusions").select("storage_id")
      .eq("workspace_id", workspaceId).eq("is_deleted", false)
  ])
  if (roleError) throw roleError
  if (exclusionsError) throw exclusionsError
  return {
    isAdmin: role === "admin",
    excludedStorageIds: new Set<string>(role === "admin"
      ? []
      : (exclusionRows || []).map((row: Record<string, unknown>) => String(row.storage_id)))
  }
}

function canAccessStorage(storageId: string | null | undefined, access: { isAdmin: boolean; excludedStorageIds: Set<string> }) {
  return access.isAdmin || !storageId || !access.excludedStorageIds.has(storageId)
}

function visibleOrderForStorage<T extends Record<string, unknown>>(
  order: T,
  isSalesOrder: boolean,
  access: { isAdmin: boolean; excludedStorageIds: Set<string> }
): T | null {
  if (access.isAdmin || access.excludedStorageIds.size === 0) return order
  const items = Array.isArray(order.items) ? order.items as Record<string, unknown>[] : []
  const fallbackStorageId = String(isSalesOrder ? order.sourceStorageId || "" : order.destinationStorageId || "")
  const visibleItems = items.filter((item) => {
    const storageId = String(item.storageId || fallbackStorageId || "")
    return !storageId || !access.excludedStorageIds.has(storageId)
  })
  if (items.length > 0 && visibleItems.length === 0) return null
  return { ...order, items: visibleItems } as T
}

function readAgentCommissionEntries(
  client: SupabaseClient,
  workspaceId: string,
  agentIds: string[],
  period: PartnerAccountStatementPeriod
) {
  if (!agentIds.length) return Promise.resolve([] as Record<string, unknown>[])
  const end = periodEndExclusive(period)
  return readAll(client, "crm", "agent_commission_entries", workspaceId, (query) => {
    let filtered = query.in("agent_id", agentIds).eq("is_deleted", false).eq("commission_mode", "tracked")
    if (period.start) filtered = filtered.gte("occurred_at", period.start)
    if (end) filtered = filtered.lt("occurred_at", end)
    return filtered
  })
}

async function loadPartnerProductMovements(
  client: SupabaseClient,
  workspaceId: string,
  partnerId: string,
  period: PartnerAccountStatementPeriod,
  accumulateProducts: boolean
) {
  const [partnerResult, agentsRaw, salesByPartner, salesByCustomer, salesByPartnerRefs, salesByCustomerRefs,
    purchasesByPartner, purchasesBySupplier, loansRaw, storageAccess] = await Promise.all([
    client.schema("crm").rpc("read_business_partner_summaries", { p_workspace_id: workspaceId, p_partner_ids: [partnerId] }),
    readAll(client, "crm", "agents", workspaceId, (query) => query
      .eq("business_partner_id", partnerId).in("agent_type", ["field_agent", "seller"]).eq("is_deleted", false)),
    readAllForPeriod(client, "crm", "sales_orders", workspaceId, period, "actual_delivery_date", (query) => query
      .eq("business_partner_id", partnerId).eq("is_deleted", false), true),
    readAllForPeriod(client, "crm", "sales_orders", workspaceId, period, "actual_delivery_date", (query) => query
      .eq("customer_id", partnerId).eq("is_deleted", false), true),
    readAll(client, "crm", "sales_orders", workspaceId, (query) => query
      .eq("business_partner_id", partnerId).eq("is_deleted", false), "id"),
    readAll(client, "crm", "sales_orders", workspaceId, (query) => query
      .eq("customer_id", partnerId).eq("is_deleted", false), "id"),
    readAllForPeriod(client, "crm", "purchase_orders", workspaceId, period, "actual_delivery_date", (query) => query
      .eq("business_partner_id", partnerId).eq("is_deleted", false), true),
    readAllForPeriod(client, "crm", "purchase_orders", workspaceId, period, "actual_delivery_date", (query) => query
      .eq("supplier_id", partnerId).eq("is_deleted", false), true),
    readAll(client, "public", "loans", workspaceId, (query) => query
      .eq("linked_party_type", "business_partner").eq("linked_party_id", partnerId).eq("is_deleted", false)),
    loadStorageAccess(client, workspaceId)
  ])
  if (partnerResult.error) throw partnerResult.error
  const partnerRaw = asRows(partnerResult.data).find((row) => row.id === partnerId)
  if (!partnerRaw) return null

  const agentIds = agentsRaw.map((row) => String(row.id)).filter(isUuid)
  const [assignmentsRaw, commissionOrderRefs, trackedCommissionRows, trackedAgentHistoryResult, salesAccountOrderRefs, salesByAgent] = await Promise.all([
    agentIds.length
      ? readAll(client, "crm", "sales_order_agent_assignments", workspaceId, (query) => query
        .in("agent_id", agentIds).eq("is_deleted", false), "id,order_id,agent_id")
      : Promise.resolve([]),
    agentIds.length
      ? readAll(client, "crm", "agent_product_commission_entries", workspaceId, (query) => query
        .in("agent_id", agentIds).eq("is_deleted", false).not("order_id", "is", null), "id,order_id,commission_mode")
      : Promise.resolve([]),
    readAgentCommissionEntries(client, workspaceId, agentIds, period),
    agentIds.length
      ? remoteTable(client, "crm", "agent_commission_entries").select("id")
        .eq("workspace_id", workspaceId).in("agent_id", agentIds).eq("is_deleted", false)
        .eq("commission_mode", "tracked").limit(1).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    agentIds.length
      ? readAll(client, "crm", "sales_orders", workspaceId, (query) => query
        .in("sales_account_agent_id", agentIds).eq("is_deleted", false), "id")
      : Promise.resolve([]),
    agentIds.length
      ? readAllForPeriod(client, "crm", "sales_orders", workspaceId, period, "actual_delivery_date", (query) => query
        .in("sales_account_agent_id", agentIds).eq("is_deleted", false), true)
      : Promise.resolve([])
  ])
  if (trackedAgentHistoryResult.error) throw trackedAgentHistoryResult.error
  const hasTrackedCommissionHistory = Boolean(trackedAgentHistoryResult.data)
    || commissionOrderRefs.some((row) => row.commission_mode === "tracked")

  const salesOrderIds = [...new Set([
    ...salesByPartner.map((row) => String(row.id)),
    ...salesByCustomer.map((row) => String(row.id)),
    ...salesByPartnerRefs.map((row) => String(row.id)),
    ...salesByCustomerRefs.map((row) => String(row.id)),
    ...salesAccountOrderRefs.map((row) => String(row.id)),
    ...salesByAgent.map((row) => String(row.id)),
    ...assignmentsRaw.map((row) => String(row.order_id || "")),
    ...commissionOrderRefs.map((row) => String(row.order_id || ""))
  ].filter(isUuid))]
  const [salesById, periodOrderReturnsRaw] = await Promise.all([
    readIdsForPeriod(client, "crm", "sales_orders", workspaceId, "id", salesOrderIds, period, "actual_delivery_date",
      (query) => query.eq("is_deleted", false), true),
    salesOrderIds.length
      ? readIdsForPeriod(client, "public", "order_returns", workspaceId, "order_id", salesOrderIds, period, "returned_at",
        (query) => query.eq("is_deleted", false).eq("status", "posted"))
      : Promise.resolve([])
  ])
  const returnParentOrderIds = [...new Set(periodOrderReturnsRaw.map((row) => String(row.order_id || "")).filter(isUuid))]
  const returnedParentOrdersRaw = returnParentOrderIds.length
    ? await readIds(client, "crm", "sales_orders", workspaceId, "id", returnParentOrderIds, (query) => query.eq("is_deleted", false))
    : []
  const allSalesOrders = uniqueRows(salesByPartner, salesByCustomer, salesByAgent, salesById, returnedParentOrdersRaw)
  const visibleSalesOrders = allSalesOrders
    .map((row) => visibleOrderForStorage(camelize(row) as Record<string, unknown>, true, storageAccess))
    .filter((row): row is Record<string, unknown> => Boolean(row))
  const purchaseOrders = uniqueRows(purchasesByPartner, purchasesBySupplier)
    .map((row) => visibleOrderForStorage(camelize(row) as Record<string, unknown>, false, storageAccess))
    .filter((row): row is Record<string, unknown> => Boolean(row))
  const visibleOrderIds = visibleSalesOrders.map((row) => String(row.id)).filter(isUuid)
  const purchaseOrderIds = purchaseOrders.map((row) => String(row.id)).filter(isUuid)
  const orderIds = [...new Set([...visibleOrderIds, ...purchaseOrderIds])]
  const visibleOrderIdSet = new Set(visibleOrderIds)
  const orderReturnsRaw = periodOrderReturnsRaw.filter((row) => visibleOrderIdSet.has(String(row.order_id || "")))
  const saleIds = [...new Set(loansRaw.map((row) => String(row.sale_id || "")).filter(isUuid))]

  const [productCommissionsRaw, inventoryTransactionsRaw,
    salesInPeriodRaw, saleItemsInPeriodRaw, saleReturnsRaw, exchangesRaw] = await Promise.all([
    agentIds.length && visibleOrderIds.length
      ? readIds(client, "crm", "agent_product_commission_entries", workspaceId, "order_id", visibleOrderIds,
        (query) => query.in("agent_id", agentIds).eq("is_deleted", false))
      : Promise.resolve([]),
    orderIds.length
      ? readIds(client, "public", "inventory_transactions", workspaceId, "reference_id", orderIds,
        (query) => query.in("reference_type", ["sales_order", "purchase_order"]).eq("is_deleted", false))
      : Promise.resolve([]),
    saleIds.length
      ? readIdsForPeriod(client, "public", "sales", workspaceId, "id", saleIds, period, "created_at", undefined, true)
      : Promise.resolve([]),
    saleIds.length
      ? readAllForPeriod(client, "public", "sale_items", workspaceId, period, "created_at",
        (query) => query.in("sale_id", saleIds), true)
      : Promise.resolve([]),
    saleIds.length
      ? readAllForPeriod(client, "public", "sale_returns", workspaceId, period, "returned_at",
        (query) => query.in("sale_id", saleIds).eq("is_deleted", false).eq("status", "posted"))
      : Promise.resolve([]),
    saleIds.length
      ? readAllForPeriod(client, "public", "sale_product_exchanges", workspaceId, period, "exchanged_at",
        (query) => query.in("sale_id", saleIds).eq("is_deleted", false).eq("status", "posted"))
      : Promise.resolve([])
  ])

  const neededSaleIds = [...new Set([
    ...salesInPeriodRaw.map((row) => String(row.id)),
    ...saleItemsInPeriodRaw.map((row) => String(row.sale_id || "")),
    ...saleReturnsRaw.map((row) => String(row.sale_id || "")),
    ...exchangesRaw.map((row) => String(row.sale_id || ""))
  ].filter(isUuid))]
  const periodReturnIds = saleReturnsRaw.map((row) => String(row.id)).filter(isUuid)
  const [salesRaw, saleItemsRaw, saleReturnItemsRaw, orderReturnItemsRaw] = await Promise.all([
    period.type === "allTime"
      ? Promise.resolve(salesInPeriodRaw)
      : readIds(client, "public", "sales", workspaceId, "id", neededSaleIds),
    period.type === "allTime"
      ? Promise.resolve(saleItemsInPeriodRaw)
      : readAll(client, "public", "sale_items", workspaceId, (query) => query.in("sale_id", neededSaleIds)),
    periodReturnIds.length
      ? readIds(client, "public", "sale_return_items", workspaceId, "return_id", periodReturnIds, (query) => query.eq("is_deleted", false))
      : Promise.resolve([]),
    orderReturnsRaw.length
      ? readIds(client, "public", "order_return_items", workspaceId, "return_id", orderReturnsRaw.map((row) => String(row.id)),
        (query) => query.eq("is_deleted", false))
      : Promise.resolve([])
  ])
  const saleItemsBySaleId = new Map<string, Record<string, unknown>[]>()
  for (const row of saleItemsRaw.map((item) => camelize(item) as Record<string, unknown>)) {
    const saleId = String(row.saleId || "")
    if (!saleId || !canAccessStorage(typeof row.storageId === "string" ? row.storageId : null, storageAccess)) continue
    const items = saleItemsBySaleId.get(saleId) || []
    items.push(row)
    saleItemsBySaleId.set(saleId, items)
  }
  const saleItems = saleItemsRaw.map((row) => camelize(row) as Record<string, unknown>)
  const sales = salesRaw.map((row) => {
    const sale = camelize(row) as Record<string, unknown>
    const visibleItems = saleItemsBySaleId.get(String(sale.id)) || []
    return { ...sale, _enrichedItems: visibleItems.map((item) => ({ id: item.id })) }
  })
  const productIds = [...new Set([
    ...saleItems.map((item) => String(item.productId || "")),
    ...exchangesRaw.map((row) => String(row.replacement_product_id || ""))
  ].filter(isUuid))]
  const productsRaw = productIds.length
    ? await readIds(client, "public", "products", workspaceId, "id", productIds, (query) => query.eq("is_deleted", false))
    : []

  const partner = camelize(partnerRaw) as Record<string, unknown>
  const data: PartnerProductMovementsData = {
    workspaceId,
    partnerId,
    agentIds,
    period,
    salesOrders: visibleSalesOrders as unknown as SalesOrder[],
    purchaseOrders: purchaseOrders as unknown as PurchaseOrder[],
    assignments: assignmentsRaw.map((row) => camelize(row)) as unknown as SalesOrderAgentAssignment[],
    commissions: productCommissionsRaw.map((row) => camelize(row)) as unknown as AgentProductCommissionEntry[],
    commissionEntries: trackedCommissionRows.map((row) => camelize(row)) as unknown as AgentCommissionEntry[],
    hasTrackedCommissionHistory,
    orderReturns: orderReturnsRaw.map((row) => camelize(row)) as unknown as OrderReturn[],
    orderReturnItems: orderReturnItemsRaw.map((row) => camelize(row)) as unknown as OrderReturnItem[],
    loans: loansRaw.map((row) => camelize(row)) as unknown as Loan[],
    sales: sales as unknown as Sale[],
    saleItems: saleItems as unknown as SaleItem[],
    saleReturns: saleReturnsRaw.map((row) => camelize(row)) as unknown as SaleReturn[],
    saleReturnItems: saleReturnItemsRaw.map((row) => camelize(row)) as unknown as SaleReturnItem[],
    exchanges: exchangesRaw.map((row) => camelize(row)) as unknown as SaleProductExchange[],
    products: productsRaw.map((row) => camelize(row)) as unknown as Product[],
    inventoryTransactions: inventoryTransactionsRaw.map((row) => camelize(row)) as unknown as InventoryTransaction[],
    canAccessStorage: (storageId) => canAccessStorage(storageId, storageAccess)
  }

  const statement: PartnerProductMovementsStatement = buildPartnerProductMovements(data, accumulateProducts)
  return {
    partner: {
      id: partner.id,
      workspaceId: partner.workspaceId,
      partnerName: partner.partnerName,
      phone: partner.phone,
      address: partner.address,
      city: partner.city,
      defaultCurrency: partner.defaultCurrency
    } as Pick<BusinessPartner, "id" | "workspaceId" | "partnerName" | "phone" | "address" | "city" | "defaultCurrency">,
    statement
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders })
  if (req.method !== "POST") return errorResponse("Method not allowed", 405)

  try {
    const authHeader = req.headers.get("Authorization")
    const { user, error: authError } = await getAuthenticatedUser(req)
    if (!user || authError) return errorResponse("Authentication required", 401)

    const input = await readJson<StatementRequest>(req)
    if (!input || !isUuid(input.workspaceId) || !isUuid(input.partnerId)) {
      return errorResponse("A valid workspace and business partner are required")
    }
    const period = parsePeriod(input.period)
    if (!period) return errorResponse("A valid statement date range is required")
    if (period.type === "allTime" && (period.start || period.end)) {
      return errorResponse("All Time cannot include date boundaries")
    }

    const client = createRequestClient(authHeader || "")
    const result = await loadPartnerProductMovements(
      client,
      input.workspaceId,
      input.partnerId,
      period,
      input.accumulateProducts === true
    )
    if (!result) return errorResponse("Business partner was not found or is not visible", 404)
    return jsonResponse(result)
  } catch (error) {
    console.error("Partner product movements statement read failed", error)
    return errorResponse("Partner product movements statement could not be loaded", 500)
  }
})
