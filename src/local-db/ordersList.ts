import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import Dexie, { type Table } from 'dexie'
import { useLiveQuery } from 'dexie-react-hooks'

import { useOptionalAuth } from '@/auth'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { getActiveBusinessUserRole, isOnline } from '@/lib/network'
import type {
  OrderAnalyticsBucket,
  OrderAnalyticsData,
  OrderAnalyticsPeriodData,
  OrderAnalyticsPeriodQuery
} from '@/lib/orderPeriodAnalytics'
import { getSupabaseClientForTable } from '@/lib/supabaseSchema'
import { normalizeSupabaseActionError, runSupabaseAction } from '@/lib/supabaseRequest'
import { toCamelCase } from '@/lib/utils'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'
import { useViewOwnRecordScope } from '@/permissions/useViewOwnRecordScope'
import { useOptionalWorkspacePermissions } from '@/permissions/workspacePermissionsState'

import { db } from './database'
import { localOrderWorkspace, pageVisibleLocalOrders, readLocalOrdersById, scanLocalOrders } from './orderSqlite'
import { fetchCommerceOrderAttributions, findCommerceOrderIdsMatchingSearch, type CommerceOrderAttribution } from './commerceOperations'
import { getAccessibleBusinessPartnerFacetIdsInLocalCache, getAccessibleBusinessPartnerIdsInLocalCache } from './businessPartnerAccess'
import { getOrderBalanceAmount, getOrderPaymentStatus } from './orderInstallments'
import { matchesAdvancedSalesOrderFilters } from './ordersListFilterRules'
import { getCurrentStorageAccess, redactPurchaseOrderForStorageAccess, redactSalesOrderForStorageAccess, useStorageAccess } from './storagePermissions'
import {
  getCommissionAssignedOrderAccess,
  getLinkedSalesAccountAgentIdsForOwnOrders,
  getSalesOrderIdsAssignedToLinkedFieldAgent
} from './orders'
import { getAppliedCurrencyConversion } from '@/lib/orderCurrency'
import { activeProductCommissionRule } from './productCommissions'
import { useWorkspace } from '@/workspace/WorkspaceContext'
import { queryKeys } from '@/query/queryKeys'
import { isCrudDebuggerEnabled, runCrudOperation, type CrudTraceHandle } from '@/dev/crud-debugger/trace'
import type {
  Agent,
  CurrencyCode,
  ProductCommissionRule,
  ProductCommissionRuleAgent,
  PurchaseOrder,
  SalesOrder,
  SalesOrderAgentAssignment
} from './models'
import { supportsSalesAgentWorkflows } from './models'

export type OrdersListType = 'sales' | 'purchase'
export type OrdersListSort = 'created_desc' | 'created_asc' | 'total_desc' | 'total_asc' | 'delivery_asc' | 'delivery_desc' | 'fulfilled_asc' | 'fulfilled_desc' | 'order_number_asc' | 'order_number_desc'
export type OrdersListInstallmentFilter = 'all' | 'installments' | 'nonInstallments'

export interface OrdersListAdvancedFilters {
  customerId?: string
  productId?: string
  sourceStorageId?: string
  approvalStatus?: string
  returnStatus?: string
  paymentMethod?: string
  currencies?: CurrencyCode[]
  minTotal?: number
  maxTotal?: number
  minBalance?: number
  maxBalance?: number
  installmentFilter?: OrdersListInstallmentFilter
  sort?: OrdersListSort
}

export interface OrdersListPageQuery extends OrdersListAdvancedFilters {
  workspaceId?: string
  orderType: OrdersListType
  createdFrom?: string
  createdTo?: string
  fulfilledFrom?: string
  fulfilledTo?: string
  status?: string
  paymentStatus?: string
  ecommerceFilter?: string
  commissionMode?: string
  search?: string
  includeArchived?: boolean
  includeCommerceAttribution?: boolean
  page: number
  pageSize: number
  refreshToken?: number
  enabled?: boolean
}

const DEFAULT_ORDERS_LIST_SORT: OrdersListSort = 'created_desc'

function compareOrderListRows(
  left: SalesOrder | PurchaseOrder,
  right: SalesOrder | PurchaseOrder,
  sort: OrdersListSort
) {
  let comparison = 0
  switch (sort) {
    case 'created_asc':
      comparison = left.createdAt.localeCompare(right.createdAt)
      break
    case 'total_desc':
      comparison = right.total - left.total
      break
    case 'total_asc':
      comparison = left.total - right.total
      break
    case 'delivery_asc':
    case 'delivery_desc': {
      const leftDate = left.actualDeliveryDate || left.expectedDeliveryDate || null
      const rightDate = right.actualDeliveryDate || right.expectedDeliveryDate || null
      if (leftDate === null && rightDate !== null) comparison = 1
      else if (leftDate !== null && rightDate === null) comparison = -1
      else if (leftDate && rightDate) {
        comparison = leftDate.localeCompare(rightDate) * (sort === 'delivery_asc' ? 1 : -1)
      }
      break
    }
    case 'fulfilled_asc':
    case 'fulfilled_desc': {
      const leftDate = left.actualDeliveryDate || null
      const rightDate = right.actualDeliveryDate || null
      if (leftDate === null && rightDate !== null) comparison = 1
      else if (leftDate !== null && rightDate === null) comparison = -1
      else if (leftDate && rightDate) {
        comparison = leftDate.localeCompare(rightDate) * (sort === 'fulfilled_asc' ? 1 : -1)
      }
      break
    }
    case 'order_number_asc':
      comparison = left.orderNumber.localeCompare(right.orderNumber, undefined, { numeric: true, sensitivity: 'base' })
      break
    case 'order_number_desc':
      comparison = right.orderNumber.localeCompare(left.orderNumber, undefined, { numeric: true, sensitivity: 'base' })
      break
    case 'created_desc':
    default:
      comparison = right.createdAt.localeCompare(left.createdAt)
  }
  return comparison || right.id.localeCompare(left.id)
}

export interface OrdersListPage {
  rows: Array<SalesOrder | PurchaseOrder>
  totalCount: number
  pageCount: number
  pendingCount: number
  minCreatedAt: string | null
  maxCreatedAt: string | null
  totalsByCurrency: Array<{ currency: string; total: number }>
  outstandingByCurrency: Array<{ currency: string; total: number; unpaidCount: number; partialCount: number }>
  productCommissionPreviewByCurrency: Array<{ currency: string; total: number; unavailableConversion: boolean }>
  commerceAttributionByOrderId?: Record<string, CommerceOrderAttribution>
  productCommissionPreviewIsLoading?: boolean
  productCommissionPreviewError?: unknown | null
}

export interface OrdersProductCommissionPreviewContext {
  agents: readonly Agent[]
  rules: readonly ProductCommissionRule[]
  recipients: readonly ProductCommissionRuleAgent[]
  userId?: string
  canAssignSalesAgents: boolean
  canViewAllAgentCommissions: boolean
  canViewOwnAgentCommissions: boolean
}

export interface OrdersListPageOptions {
  /** Trace this hook's primary page read in the development CRUD debugger. */
  debugTraceRead?: boolean
}

function toRemoteAdvancedOrderFilters(query: OrdersListPageQuery) {
  return {
    customerId: query.customerId || null,
    productId: query.productId || null,
    sourceStorageId: query.sourceStorageId || null,
    approvalStatus: query.approvalStatus || null,
    returnStatus: query.returnStatus || null,
    paymentMethod: query.paymentMethod || null,
    currencies: query.currencies || [],
    minTotal: query.minTotal ?? null,
    maxTotal: query.maxTotal ?? null,
    minBalance: query.minBalance ?? null,
    maxBalance: query.maxBalance ?? null,
    installmentFilter: query.installmentFilter || 'all',
    sort: query.sort || DEFAULT_ORDERS_LIST_SORT,
  }
}

const EMPTY_ORDERS_PAGE: OrdersListPage = {
  rows: [],
  totalCount: 0,
  pageCount: 1,
  pendingCount: 0,
  minCreatedAt: null,
  maxCreatedAt: null,
  totalsByCurrency: [],
  outstandingByCurrency: [],
  productCommissionPreviewByCurrency: [],
  commerceAttributionByOrderId: {}
}

type OrderListAccess = ReturnType<typeof useStorageAccess>
type LocalOrdersListContext = {
  storageAccess: OrderListAccess
  viewOwn: { isRestricted: boolean; isCoachOwnOnly?: boolean; userId?: string }
  permissionKeys?: readonly string[]
  agentSalesAccountsFeatureEnabled?: boolean
}

function normalizeOrder(value: unknown, workspaceId: string): SalesOrder | PurchaseOrder {
  const order = toCamelCase(value as Record<string, unknown>) as unknown as SalesOrder | PurchaseOrder
  order.workspaceId = workspaceId
  order.syncStatus = 'synced'
  order.lastSyncedAt = new Date().toISOString()
  order.isDeleted = false
  order.isArchived = order.isArchived === true
  order.items = Array.isArray(order.items) ? order.items : []
  order.total = Number(order.total ?? 0)
  order.subtotal = Number(order.subtotal ?? 0)
  order.discount = Number(order.discount ?? 0)
  order.paidAmount = Number(order.paidAmount ?? 0)
  order.balanceAmount = Number(order.balanceAmount ?? 0)
  return order
}

function matchesOrderFilters(
  order: SalesOrder | PurchaseOrder,
  query: OrdersListPageQuery,
  searchAgentOrderIds: ReadonlySet<string>,
  searchCreatorUserIds: ReadonlySet<string>,
  searchCommerceOrderIds: ReadonlySet<string>
) {
  if (order.isDeleted) return false
  if (query.includeArchived ? !order.isArchived : order.isArchived) return false
  if (query.createdFrom && order.createdAt < query.createdFrom) return false
  if (query.createdTo && order.createdAt >= query.createdTo) return false
  if (query.fulfilledFrom && (!order.actualDeliveryDate || order.actualDeliveryDate < query.fulfilledFrom)) return false
  if (query.fulfilledTo && (!order.actualDeliveryDate || order.actualDeliveryDate >= query.fulfilledTo)) return false
  if (query.status && query.status !== 'all' && order.status !== query.status) return false

  if (query.orderType === 'sales' && !matchesAdvancedSalesOrderFilters(order as SalesOrder, query)) return false

  const paymentStatus = getOrderPaymentStatus(order)
  if (query.paymentStatus === 'returned') {
    if (query.orderType !== 'sales' || (order as SalesOrder).returnStatus !== 'full') return false
  } else if (query.paymentStatus && query.paymentStatus !== 'all' && paymentStatus !== query.paymentStatus) {
    return false
  }

  if (query.orderType === 'sales') {
    const salesOrder = order as SalesOrder
    if (query.ecommerceFilter === 'ecommerce' && salesOrder.sourceChannel !== 'marketplace') return false
    if (query.ecommerceFilter === 'nonEcommerce' && salesOrder.sourceChannel === 'marketplace') return false
    if (query.commissionMode && query.commissionMode !== 'all') {
      const effectiveMode = salesOrder.commissionMode ?? (salesOrder.commissionEnabled === false ? null : 'payable')
      if (effectiveMode !== query.commissionMode) return false
    }
  }

  const search = query.search?.trim().toLocaleLowerCase() || ''
  if (!search) return true
  const counterparty = query.orderType === 'sales'
    ? (order as SalesOrder).customerName
    : (order as PurchaseOrder).supplierName
  return order.orderNumber.toLocaleLowerCase().includes(search)
    || counterparty.toLocaleLowerCase().includes(search)
    || Boolean(order.createdBy && searchCreatorUserIds.has(order.createdBy))
    || order.items.some((item) => String(item.productName ?? '').toLocaleLowerCase().includes(search)
      || String(item.productSku ?? '').toLocaleLowerCase().includes(search))
    || searchAgentOrderIds.has(order.id)
    || searchCommerceOrderIds.has(order.id)
}

async function getCreatorIdsMatchingSearch(workspaceId: string, search: string) {
  if (!search) return new Set<string>()

  const matchesName = (name: string | undefined) => Boolean(name?.toLocaleLowerCase().includes(search))
  const [sourceWorkspaceProfileIds, currentWorkspaceProfileIds, userIds] = await Promise.all([
    db.profiles.where('workspaceId').equals(workspaceId)
      .filter((profile) => matchesName(profile.name))
      .primaryKeys(),
    db.profiles.where('currentWorkspaceId').equals(workspaceId)
      .filter((profile) => matchesName(profile.name))
      .primaryKeys(),
    db.users.where('workspaceId').equals(workspaceId)
      .filter((user) => !user.isDeleted && matchesName(user.name))
      .primaryKeys()
  ])

  return new Set([...sourceWorkspaceProfileIds, ...currentWorkspaceProfileIds, ...userIds])
}

async function readLocalOrdersListPage(
  query: OrdersListPageQuery,
  access: OrderListAccess,
  viewOwn: LocalOrdersListContext['viewOwn'],
  permissionKeys: readonly string[] = [],
  commissionPreview?: OrdersProductCommissionPreviewContext,
  agentSalesAccountsFeatureEnabled?: boolean,
  includeCommerceAttribution = query.includeCommerceAttribution === true,
  onMatchedOrder?: (order: SalesOrder | PurchaseOrder) => void
): Promise<OrdersListPage> {
  const workspaceId = query.workspaceId
  if (!workspaceId || !access.isReady) return EMPTY_ORDERS_PAGE

  const isSales = query.orderType === 'sales'
  const table = isSales ? db.sales_orders : db.purchase_orders
  const lower = query.createdFrom || Dexie.minKey
  const upper = query.createdTo || Dexie.maxKey
  const getBase = () => table.where('[workspaceId+createdAt]').between(
    [workspaceId, lower],
    [workspaceId, upper],
    true,
    Boolean(query.createdTo)
  )
  const sqliteWorkspace = localOrderWorkspace(workspaceId)
  const orderTable = isSales ? 'sales_orders' : 'purchase_orders'
  const readBase = async function* () {
    if (sqliteWorkspace) {
      yield* scanLocalOrders(orderTable, sqliteWorkspace, query.createdFrom, query.createdTo, undefined, query)
    } else {
      // The offline Cloud/Hybrid cache remains reactive through the existing caller.
      for (let offset = 0; ; offset += 250) {
        const rows = await getBase().reverse().offset(offset).limit(250).toArray()
        yield* rows
        if (rows.length < 250) return
      }
    }
  }

  const search = query.search?.trim().toLocaleLowerCase() || ''
  const searchCreatorUserIds = await getCreatorIdsMatchingSearch(workspaceId, search)
  const assignedOrderAccess = isSales && viewOwn.isRestricted
    && !viewOwn.isCoachOwnOnly
    ? getCommissionAssignedOrderAccess(workspaceId, permissionKeys)
    : 'none'
  const canViewAllSalesOrders = assignedOrderAccess === 'all'
  const canSearchAllAgentNames = permissionKeys.includes('salesAgentCommissions.viewAll')
    || permissionKeys.includes('salesAgentCommissions.assignOrders')
    || getActiveBusinessUserRole(workspaceId) === 'admin'
  const canSearchOwnAgentNames = permissionKeys.includes('salesAgentCommissions.viewOwn') && Boolean(viewOwn.userId)
  const needsAgentSearch = isSales && Boolean(search) && (canSearchAllAgentNames || canSearchOwnAgentNames)
  let assignedOrderIds = new Set<string>()
  let searchAgentOrderIds = new Set<string>()
  const searchCommerceOrderIds = isSales && includeCommerceAttribution && search
    ? await findCommerceOrderIdsMatchingSearch(workspaceId, search)
    : new Set<string>()
  const linkedSalesAccountAgentIds = isSales && viewOwn.isRestricted && !viewOwn.isCoachOwnOnly
    ? await getLinkedSalesAccountAgentIdsForOwnOrders(
      workspaceId,
      viewOwn.userId,
      agentSalesAccountsFeatureEnabled
    )
    : new Set<string>()

  if (assignedOrderAccess === 'own' || assignedOrderAccess === 'assigned') {
    assignedOrderIds = await getSalesOrderIdsAssignedToLinkedFieldAgent(workspaceId, viewOwn.userId, assignedOrderAccess)
  }

  if (needsAgentSearch) {
    const agents = await db.agents.where('workspaceId').equals(workspaceId)
      .filter((agent) => !agent.isDeleted && supportsSalesAgentWorkflows(agent.agentType))
      .toArray()
    let matchingAgentIds: string[] = []
    const partnerIds = [...new Set(agents.map((agent) => agent.businessPartnerId))]
    const partners = await db.business_partners.bulkGet(partnerIds)
    const partnerNameById = new Map(partners
      .filter((partner) => Boolean(partner && !partner.isDeleted))
      .map((partner) => [partner!.id, partner!.partnerName.toLocaleLowerCase()] as const))
    matchingAgentIds = agents
      .filter((agent) => (canSearchAllAgentNames
        || (permissionKeys.includes('salesAgentCommissions.viewOwn') && agent.linkedUserId === viewOwn.userId))
        && (partnerNameById.get(agent.businessPartnerId) || '').includes(search))
      .map((agent) => agent.id)

    if (matchingAgentIds.length > 0) {
      const agentKeys = matchingAgentIds.map((agentId) => [workspaceId, agentId])
      const assignments = await db.sales_order_agent_assignments
        .where('[workspaceId+agentId]')
        .anyOf(agentKeys)
        .and((assignment) => !assignment.isDeleted)
        .toArray()
      const matchingAgentIdSet = new Set(matchingAgentIds)
      searchAgentOrderIds = new Set(assignments
        .filter((assignment) => matchingAgentIdSet.has(assignment.agentId) && !assignment.unassignedAt)
        .map((assignment) => assignment.orderId))
    }
  }

  const isInViewOwnScope = (order: SalesOrder | PurchaseOrder) => (
    !viewOwn.isRestricted
    || order.createdBy === viewOwn.userId
    || (!viewOwn.isCoachOwnOnly && (
      (isSales && canViewAllSalesOrders)
      || (isSales && assignedOrderIds.has(order.id))
      || (isSales && Boolean(
        (order as SalesOrder).salesAccountAgentId
        && linkedSalesAccountAgentIds.has((order as SalesOrder).salesAccountAgentId as string)
      ))
    ))
  )
  const getVisibleMatchingOrder = (rawOrder: SalesOrder | PurchaseOrder) => {
    if (rawOrder.isDeleted || !isInViewOwnScope(rawOrder)) return null
    const order = isSales
      ? redactSalesOrderForStorageAccess(rawOrder as SalesOrder, access)
      : redactPurchaseOrderForStorageAccess(rawOrder as PurchaseOrder, access)
    return order && matchesOrderFilters(order, query, searchAgentOrderIds, searchCreatorUserIds, searchCommerceOrderIds) ? order : null
  }

  // Resolve access only for partners referenced by matching orders. This keeps
  // privacy checks from loading every partner and facet in a large workspace.
  const candidatePartnerIds = new Set<string>()
  const candidateFacetIds = new Set<string>()
  for await (const rawOrder of readBase()) {
    const order = getVisibleMatchingOrder(rawOrder as SalesOrder | PurchaseOrder)
    if (!order) continue
    if (order.businessPartnerId) candidatePartnerIds.add(order.businessPartnerId)
    else {
      const facetId = isSales ? (order as SalesOrder).customerId : (order as PurchaseOrder).supplierId
      if (facetId) candidateFacetIds.add(facetId)
    }
  }
  const [accessiblePartners, accessibleFacets] = await Promise.all([
    getAccessibleBusinessPartnerIdsInLocalCache(workspaceId, [...candidatePartnerIds], isSales ? 'customer' : 'supplier'),
    getAccessibleBusinessPartnerFacetIdsInLocalCache(workspaceId, [...candidateFacetIds], isSales ? 'customer' : 'supplier')
  ])

  const totalsByCurrency = new Map<string, number>()
  const outstandingByCurrency = new Map<string, { total: number; unpaidCount: number; partialCount: number }>()
  const pageRows: Array<SalesOrder | PurchaseOrder> = []
  const commissionOrderIds: string[] = []
  let totalCount = 0
  let pendingCount = 0
  let minCreatedAt: string | null = null
  let maxCreatedAt: string | null = null
  const pageSize = Math.max(1, query.pageSize)
  const offset = (Math.max(1, query.page) - 1) * pageSize
  const retainedRows: Array<SalesOrder | PurchaseOrder> = []
  const retainedRowLimit = offset + pageSize
  const visibleIds: string[] = []
  const sort = query.sort || DEFAULT_ORDERS_LIST_SORT
  const visibleTotals = sqliteWorkspace && !access.isAdmin && access.excludedStorageIds.size > 0
    && (sort === 'total_asc' || sort === 'total_desc') ? new Map<string, number>() : undefined

  const retainOrderForPage = (order: SalesOrder | PurchaseOrder) => {
    let low = 0
    let high = retainedRows.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (compareOrderListRows(retainedRows[middle], order, sort) <= 0) low = middle + 1
      else high = middle
    }
    if (low >= retainedRowLimit) return
    retainedRows.splice(low, 0, order)
    if (retainedRows.length > retainedRowLimit) retainedRows.pop()
  }

  for await (const rawOrder of readBase()) {
    const order = getVisibleMatchingOrder(rawOrder as SalesOrder | PurchaseOrder)
    if (!order) continue

    const businessPartnerId = order.businessPartnerId
    const facetId = isSales ? (order as SalesOrder).customerId : (order as PurchaseOrder).supplierId
    if (!viewOwn.isCoachOwnOnly && businessPartnerId && !accessiblePartners.has(businessPartnerId)) continue
    if (!viewOwn.isCoachOwnOnly && !businessPartnerId && facetId && !accessibleFacets.has(facetId)) continue

    onMatchedOrder?.(order)
    if (isSales && commissionPreview) commissionOrderIds.push(order.id)

    if (minCreatedAt === null || order.createdAt < minCreatedAt) minCreatedAt = order.createdAt
    if (maxCreatedAt === null || order.createdAt > maxCreatedAt) maxCreatedAt = order.createdAt
    totalCount += 1
    if (isSales && order.status === 'pending') pendingCount += 1
    if (order.status !== 'cancelled') {
      totalsByCurrency.set(order.currency, (totalsByCurrency.get(order.currency) || 0) + order.total)
    }

    const paymentStatus = getOrderPaymentStatus(order)
    if (order.status !== 'draft' && order.status !== 'cancelled' && order.status !== 'returned'
      && (!('returnStatus' in order) || order.returnStatus !== 'full')
      && paymentStatus !== 'paid') {
      const balance = getOrderBalanceAmount(order)
      if (balance > 0) {
        const summary = outstandingByCurrency.get(order.currency) || { total: 0, unpaidCount: 0, partialCount: 0 }
        summary.total += balance
        if (paymentStatus === 'partial') summary.partialCount += 1
        else summary.unpaidCount += 1
        outstandingByCurrency.set(order.currency, summary)
      }
    }

    if (sqliteWorkspace) {
      visibleIds.push(order.id)
      visibleTotals?.set(order.id, order.total)
    }
    else retainOrderForPage(order)
  }

  if (sqliteWorkspace) {
    const rows = await pageVisibleLocalOrders(orderTable, sqliteWorkspace, visibleIds, sort, pageSize, offset, visibleTotals)
    for (const row of rows) {
      const visible = getVisibleMatchingOrder(row)
      if (visible) pageRows.push(visible)
    }
  } else pageRows.push(...retainedRows.slice(offset))

  const productCommissionPreviewByCurrency = isSales && commissionPreview
    ? await summarizeLocalProductCommissions(commissionOrderIds, workspaceId, access, commissionPreview)
    : []
  const commerceAttributionByOrderId = isSales && includeCommerceAttribution
    ? await fetchCommerceOrderAttributions(workspaceId, pageRows.map((order) => order.id), { online: false })
    : {}

  const pageCount = Math.max(1, Math.ceil(totalCount / pageSize))
  return {
    rows: pageRows,
    totalCount,
    pageCount,
    pendingCount,
    minCreatedAt,
    maxCreatedAt,
    totalsByCurrency: Array.from(totalsByCurrency, ([currency, total]) => ({ currency, total })),
    outstandingByCurrency: Array.from(outstandingByCurrency, ([currency, summary]) => ({ currency, ...summary })),
    productCommissionPreviewByCurrency,
    commerceAttributionByOrderId
  }
}

async function summarizeLocalProductCommissions(
  orderIds: readonly string[],
  workspaceId: string,
  access: OrderListAccess,
  context: OrdersProductCommissionPreviewContext
) {
  const totals = new Map<string, { total: number; unavailableConversion: boolean }>()
  const agentById = new Map(context.agents.map((agent) => [agent.id, agent]))
  const recipientsByRuleId = new Map<string, Set<string>>()
  for (const recipient of context.recipients) {
    if (recipient.isDeleted) continue
    const eligibleAgents = recipientsByRuleId.get(recipient.ruleId) || new Set<string>()
    eligibleAgents.add(recipient.agentId)
    recipientsByRuleId.set(recipient.ruleId, eligibleAgents)
  }
  const now = new Date().toISOString()
  for (let offset = 0; offset < orderIds.length; offset += 100) {
    const batchIds = orderIds.slice(offset, offset + 100)
    const assignmentKeys = batchIds.map((orderId) => [workspaceId, orderId])
    const [rawOrders, assignments] = await Promise.all([
      localOrderWorkspace(workspaceId)
        ? readLocalOrdersById('sales_orders', workspaceId, batchIds) as Promise<Array<SalesOrder | undefined>>
        : db.sales_orders.bulkGet(batchIds),
      db.sales_order_agent_assignments.where('[workspaceId+orderId]').anyOf(assignmentKeys).toArray()
    ])
    const assignmentsByOrderId = new Map<string, SalesOrderAgentAssignment[]>()
    for (const assignment of assignments) {
      if (assignment.isDeleted || assignment.unassignedAt) continue
      const current = assignmentsByOrderId.get(assignment.orderId) || []
      current.push(assignment)
      assignmentsByOrderId.set(assignment.orderId, current)
    }

    for (const rawOrder of rawOrders) {
      if (!rawOrder || rawOrder.workspaceId !== workspaceId) continue
      const order = redactSalesOrderForStorageAccess(rawOrder, access)
      if (!order) continue
      const agentIds = new Set((assignmentsByOrderId.get(order.id) || [])
        .filter((assignment) => {
          if (context.canAssignSalesAgents || context.canViewAllAgentCommissions) return true
          return context.canViewOwnAgentCommissions
            && Boolean(context.userId)
            && agentById.get(assignment.agentId)?.linkedUserId === context.userId
        })
        .map((assignment) => assignment.agentId))
      if ((Boolean(order.createdBy) && context.userId === order.createdBy)
        || context.canAssignSalesAgents || context.canViewAllAgentCommissions) {
        const creatorAgent = context.agents.find((agent) => (
          !agent.isDeleted
          && agent.status === 'active'
          && supportsSalesAgentWorkflows(agent.agentType)
          && agent.linkedUserId === order.createdBy
        ))
        if (creatorAgent) agentIds.add(creatorAgent.id)
      }

      const summary = totals.get(order.currency) || { total: 0, unavailableConversion: false }
      for (const item of order.items) {
        if (!(Number(item.quantity || 0) > 0)) continue
        const rule = activeProductCommissionRule(context.rules, item.productId, now, item.priceBookId)
        if (!rule) continue
        const eligibleAgentCount = rule.recipientScope === 'all_assigned'
          ? agentIds.size
          : [...agentIds].filter((agentId) => recipientsByRuleId.get(rule.id)?.has(agentId)).length
        if (eligibleAgentCount === 0) continue

        let perUnit = Math.max(0, Number(item.convertedUnitPrice || 0)) * Number(rule.ratePercent || 0) / 100
        if (rule.commissionType === 'fixed_amount') {
          const converted = rule.fixedCurrency
            ? getAppliedCurrencyConversion(
              Number(rule.fixedAmount || 0),
              rule.fixedCurrency,
              order.currency,
              order.exchangeRates || []
            )
            : null
          if (!converted) summary.unavailableConversion = true
          perUnit = converted?.convertedAmount || 0
        }
        summary.total += perUnit * Number(item.quantity || 0) * eligibleAgentCount
      }
      totals.set(order.currency, summary)
    }
  }

  return [...totals.entries()].map(([currency, summary]) => ({ currency, ...summary }))
}

export async function fetchOrdersListPage(
  query: OrdersListPageQuery,
  localContext?: LocalOrdersListContext,
  commissionPreview?: OrdersProductCommissionPreviewContext,
  signal?: AbortSignal,
  trace?: CrudTraceHandle
): Promise<OrdersListPage> {
  const workspaceId = query.workspaceId
  if (!workspaceId || query.enabled === false) return EMPTY_ORDERS_PAGE

  if (isOnline(workspaceId) && !isLocalWorkspaceMode(workspaceId)) {
    const fetchPage = async () => {
      const result = await runSupabaseAction('orders.listPage', () => {
        const client = getSupabaseClientForTable(
          query.orderType === 'sales' ? 'sales_orders' : 'purchase_orders'
        )
        const rpcArgs = {
          p_workspace_id: workspaceId,
          p_order_type: query.orderType,
          p_created_from: query.createdFrom ?? null,
          p_created_to: query.createdTo ?? null,
          p_fulfilled_from: query.fulfilledFrom ?? null,
          p_fulfilled_to: query.fulfilledTo ?? null,
          p_status: query.status ?? 'all',
          p_payment_status: query.paymentStatus ?? 'all',
          p_ecommerce_filter: query.ecommerceFilter ?? 'all',
          p_commission_mode: query.commissionMode ?? 'all',
          p_search: query.search ?? '',
          p_include_archived: query.includeArchived ?? false,
          p_page: query.page,
          p_page_size: query.pageSize,
          p_include_product_commission_preview: false
        }
        const request = query.orderType === 'sales'
          ? client.rpc('get_sales_orders_list_page_filtered', {
            ...rpcArgs,
            p_advanced_filters: toRemoteAdvancedOrderFilters(query),
          })
          : client.rpc('get_orders_list_page_optimized', rpcArgs)
        return signal ? request.abortSignal(signal) : request
      })
      if (result.error) throw normalizeSupabaseActionError(result.error)
      return result
    }
    const response = trace
      ? await trace.measure('crudDebugger.stages.salesOrdersListRemote', 'network', fetchPage, 'crudDebugger.details.supabaseRoundTrip')
      : await fetchPage()

    const normalizeResponse = () => {
      const payload = response.data as Record<string, unknown> | null
      if (!payload || !Array.isArray(payload.orders)) throw new Error('Invalid orders list response.')
      const fetchedAt = new Date().toISOString()
      const rows = payload.orders.map((value) => {
        const row = normalizeOrder(value, workspaceId)
        row.lastSyncedAt = fetchedAt
        return row
      })
      return { payload, rows }
    }
    const { payload, rows } = trace
      ? await trace.measure('crudDebugger.stages.salesOrdersListResponse', 'response', normalizeResponse)
      : normalizeResponse()
    const commerceAttributionByOrderId = query.orderType === 'sales' && query.includeCommerceAttribution
      ? trace
        ? await trace.measure(
          'crudDebugger.stages.salesOrdersListAttribution',
          'network',
          () => fetchCommerceOrderAttributions(workspaceId, rows.map((row) => row.id), { signal }),
          'crudDebugger.details.supabaseRoundTrip'
        )
        : await fetchCommerceOrderAttributions(workspaceId, rows.map((row) => row.id), { signal })
      : {}
    const table = (query.orderType === 'sales' ? db.sales_orders : db.purchase_orders) as unknown as Table<SalesOrder | PurchaseOrder, string>
    const syncPageCache = async () => {
      if (rows.length === 0) return
      const existingRows = await table.bulkGet(rows.map((row) => row.id))
      const cacheRows = rows.filter((row, index) => {
        const existing = existingRows[index]
        if (!existing) return true
        if (existing.syncStatus === 'pending' || existing.syncStatus === 'conflict') return false
        const existingUpdatedAt = Date.parse(existing.updatedAt || '')
        const remoteUpdatedAt = Date.parse(row.updatedAt || '')
        return !Number.isFinite(existingUpdatedAt) || !Number.isFinite(remoteUpdatedAt) || remoteUpdatedAt >= existingUpdatedAt
      })
      if (cacheRows.length > 0) await table.bulkPut(cacheRows as never[])
    }
    if (trace) {
      await trace.measure('crudDebugger.stages.salesOrdersListCache', 'persistence', syncPageCache, 'crudDebugger.details.dexiePersistence')
    } else {
      await syncPageCache()
    }

    const asNumber = (value: unknown) => Number(value) || 0
    const totals = Array.isArray(payload.totals_by_currency) ? payload.totals_by_currency as Array<Record<string, unknown>> : []
    const outstanding = Array.isArray(payload.outstanding_by_currency) ? payload.outstanding_by_currency as Array<Record<string, unknown>> : []
    const commissionPreviewTotals = Array.isArray(payload.product_commission_preview_by_currency)
      ? payload.product_commission_preview_by_currency as Array<Record<string, unknown>>
      : []
    return {
      rows,
      totalCount: asNumber(payload.total_count),
      pageCount: Math.max(1, asNumber(payload.page_count)),
      pendingCount: asNumber(payload.pending_count),
      minCreatedAt: typeof payload.min_created_at === 'string' ? payload.min_created_at : null,
      maxCreatedAt: typeof payload.max_created_at === 'string' ? payload.max_created_at : null,
      totalsByCurrency: totals.map((entry) => ({ currency: String(entry.currency || 'usd'), total: asNumber(entry.total) })),
      outstandingByCurrency: outstanding.map((entry) => ({
        currency: String(entry.currency || 'usd'),
        total: asNumber(entry.total),
        unpaidCount: asNumber(entry.unpaid_count),
        partialCount: asNumber(entry.partial_count)
      })),
      productCommissionPreviewByCurrency: commissionPreviewTotals.map((entry) => ({
        currency: String(entry.currency || 'usd'),
        total: asNumber(entry.total),
        unavailableConversion: entry.unavailable_conversion === true
      })),
      commerceAttributionByOrderId
    }
  }

  const readLocalPage = async () => {
    const storageAccess = localContext?.storageAccess ?? await getLocalStorageAccessSnapshot(workspaceId)
    const viewOwn = localContext?.viewOwn ?? { isRestricted: false }
    return readLocalOrdersListPage(
      query,
      storageAccess,
      viewOwn,
      localContext?.permissionKeys,
      commissionPreview,
      localContext?.agentSalesAccountsFeatureEnabled
    )
  }
  return trace
    ? trace.measure('crudDebugger.stages.salesOrdersListLocal', 'data', readLocalPage)
    : readLocalPage()
}

async function fetchRemoteProductCommissionPreview(query: OrdersListPageQuery, signal?: AbortSignal) {
  const workspaceId = query.workspaceId
  if (!workspaceId) return []

  const response = await runSupabaseAction('orders.productCommissionPreview', () => {
    const request = getSupabaseClientForTable('sales_orders')
    .rpc('get_sales_orders_list_page_filtered', {
      p_workspace_id: workspaceId,
      p_order_type: 'sales',
      p_created_from: query.createdFrom ?? null,
      p_created_to: query.createdTo ?? null,
      p_fulfilled_from: query.fulfilledFrom ?? null,
      p_fulfilled_to: query.fulfilledTo ?? null,
      p_status: query.status ?? 'all',
      p_payment_status: query.paymentStatus ?? 'all',
      p_ecommerce_filter: query.ecommerceFilter ?? 'all',
      p_commission_mode: query.commissionMode ?? 'all',
      p_search: query.search ?? '',
      p_include_archived: query.includeArchived ?? false,
      p_page: 1,
      p_page_size: 1,
      p_include_product_commission_preview: true,
      p_advanced_filters: toRemoteAdvancedOrderFilters(query),
    })
    return signal ? request.abortSignal(signal) : request
  })

  if (response.error) throw normalizeSupabaseActionError(response.error)
  const payload = response.data as Record<string, unknown> | null
  if (!payload) throw new Error('Invalid commission preview response.')
  const totals = Array.isArray(payload.product_commission_preview_by_currency)
    ? payload.product_commission_preview_by_currency as Array<Record<string, unknown>>
    : []
  return totals.map((entry) => ({
    currency: String(entry.currency || 'usd'),
    total: Number(entry.total) || 0,
    unavailableConversion: entry.unavailable_conversion === true
  }))
}

async function getLocalStorageAccessSnapshot(workspaceId: string): Promise<OrderListAccess> {
  const access = await getCurrentStorageAccess(workspaceId)
  return {
    ...access,
    unavailable: false,
    signature: `${access.isReady === false ? 'resolving' : access.isAdmin ? 'admin' : 'member'}:${Array.from(access.excludedStorageIds).sort().join('|')}`,
    canAccessStorage: (storageId) => !storageId || access.isAdmin || !access.excludedStorageIds.has(storageId),
    filterStorageScopedRows: (rows) => access.isAdmin ? [...rows] : rows.filter((row) => !row.storageId || !access.excludedStorageIds.has(row.storageId)),
    filterProducts: (products) => [...products]
  }
}

export function useOrdersListPage(
  query: OrdersListPageQuery,
  commissionPreview?: OrdersProductCommissionPreviewContext,
  options: OrdersListPageOptions = {}
) {
  const online = useNetworkStatus()
  const queryClient = useQueryClient()
  const { features, activeWorkspace } = useWorkspace()
  const queryKey = useMemo(() => JSON.stringify(query), [query])
  const request = useMemo(() => JSON.parse(queryKey) as OrdersListPageQuery, [queryKey])
  const workspaceId = request.workspaceId
  const commissionSummaryQueryKey = useMemo(() => JSON.stringify({ ...request, page: 1, pageSize: 100 }), [
    request.workspaceId,
    request.orderType,
    request.createdFrom,
    request.createdTo,
    request.fulfilledFrom,
    request.fulfilledTo,
    request.status,
    request.paymentStatus,
    request.ecommerceFilter,
    request.commissionMode,
    request.customerId,
    request.productId,
    request.sourceStorageId,
    request.approvalStatus,
    request.returnStatus,
    request.paymentMethod,
    request.currencies,
    request.minTotal,
    request.maxTotal,
    request.minBalance,
    request.maxBalance,
    request.installmentFilter,
    request.sort,
    request.search,
    request.includeArchived,
    request.includeCommerceAttribution,
    request.refreshToken,
    request.enabled
  ])
  const commissionSummaryRequest = useMemo(
    () => JSON.parse(commissionSummaryQueryKey) as OrdersListPageQuery,
    [commissionSummaryQueryKey]
  )
  const storageAccess = useStorageAccess(workspaceId)
  const viewOwn = useViewOwnRecordScope('orders.view_own', query.orderType)
  const permissions = useOptionalWorkspacePermissions()
  const agentSalesAccountsFeatureEnabled = Boolean(
    activeWorkspace?.id === workspaceId && features.agent_sales_accounts
  )
  const shouldTraceRead = options.debugTraceRead === true
  const lastTracedLocalPageKey = useRef<string | null>(null)
  const localTraceKey = JSON.stringify([
    queryKey,
    storageAccess.signature,
    viewOwn.isRestricted,
    viewOwn.isCoachOwnOnly,
    viewOwn.userId,
    permissions?.permissionKeys,
    agentSalesAccountsFeatureEnabled
  ])
  const usesRemote = Boolean(workspaceId && online && !isLocalWorkspaceMode(workspaceId))
  const sqliteWorkspace = localOrderWorkspace(workspaceId)
  const localPage = useLiveQuery(
    async () => {
      const readPage = () => request.enabled === false || usesRemote || sqliteWorkspace
        ? EMPTY_ORDERS_PAGE
        : readLocalOrdersListPage(
          request,
          storageAccess,
          viewOwn,
          permissions?.permissionKeys,
          undefined,
          agentSalesAccountsFeatureEnabled,
          request.includeCommerceAttribution === true
        )
      if (!shouldTraceRead || request.orderType !== 'sales' || !isCrudDebuggerEnabled()
        || request.enabled === false || usesRemote || !storageAccess.isReady
        || lastTracedLocalPageKey.current === localTraceKey) {
        return readPage()
      }

      lastTracedLocalPageKey.current = localTraceKey
      try {
        return await runCrudOperation(
          { action: 'read', entityKey: 'salesOrder', workspaceId },
          (trace) => trace
            ? trace.measure('crudDebugger.stages.salesOrdersListLocal', 'data', readPage)
            : readPage()
        )
      } catch (error) {
        if (lastTracedLocalPageKey.current === localTraceKey) lastTracedLocalPageKey.current = null
        throw error
      }
    },
    [request, localTraceKey, storageAccess.signature, viewOwn.isRestricted, viewOwn.isCoachOwnOnly, viewOwn.userId, permissions?.permissionKeys, usesRemote, sqliteWorkspace, agentSalesAccountsFeatureEnabled, shouldTraceRead],
    EMPTY_ORDERS_PAGE
  )
  const localCommissionPreview = useLiveQuery(
    () => request.enabled === false || usesRemote || sqliteWorkspace || !commissionPreview
      ? []
      : readLocalOrdersListPage(
        commissionSummaryRequest,
        storageAccess,
        viewOwn,
        permissions?.permissionKeys,
        commissionPreview,
        agentSalesAccountsFeatureEnabled,
        commissionSummaryRequest.includeCommerceAttribution === true
      ).then((page) => page.productCommissionPreviewByCurrency),
    [
      commissionSummaryQueryKey,
      storageAccess.signature,
      viewOwn.isRestricted,
      viewOwn.isCoachOwnOnly,
      viewOwn.userId,
      permissions?.permissionKeys,
      usesRemote,
      sqliteWorkspace,
      commissionPreview,
      agentSalesAccountsFeatureEnabled
    ],
    []
  )
  const remotePageQuery = useQuery({
    queryKey: queryKeys.orders.page(request, viewOwn),
    queryFn: ({ signal }) => {
      const fetchPage = (trace?: CrudTraceHandle) => fetchOrdersListPage(request, undefined, undefined, signal, trace)
      if (!shouldTraceRead || request.orderType !== 'sales' || !isCrudDebuggerEnabled()) return fetchPage()
      return runCrudOperation(
        { action: 'read', entityKey: 'salesOrder', workspaceId },
        (trace) => fetchPage(trace)
      )
    },
    enabled: request.enabled !== false && Boolean(workspaceId) && usesRemote,
  })
  const sqlitePage = useQuery({
    queryKey: [...queryKeys.orders.page(request, viewOwn), 'sqlite', storageAccess.signature, permissions?.permissionKeys, agentSalesAccountsFeatureEnabled],
    queryFn: () => readLocalOrdersListPage(request, storageAccess, viewOwn, permissions?.permissionKeys, undefined, agentSalesAccountsFeatureEnabled),
    enabled: request.enabled !== false && Boolean(sqliteWorkspace) && storageAccess.isReady,
    networkMode: 'always',
    placeholderData: undefined,
  })
  const sqliteCommission = useQuery({
    queryKey: [...queryKeys.orders.commissionPreview(commissionSummaryRequest, viewOwn), 'sqlite', storageAccess.signature, permissions?.permissionKeys],
    queryFn: () => readLocalOrdersListPage(commissionSummaryRequest, storageAccess, viewOwn, permissions?.permissionKeys, commissionPreview, agentSalesAccountsFeatureEnabled),
    enabled: request.enabled !== false && Boolean(sqliteWorkspace && commissionPreview) && storageAccess.isReady,
    networkMode: 'always',
  })
  const remoteCommissionPreviewQuery = useQuery({
    queryKey: queryKeys.orders.commissionPreview(commissionSummaryRequest, viewOwn),
    queryFn: ({ signal }) => fetchRemoteProductCommissionPreview(commissionSummaryRequest, signal),
    enabled: request.enabled !== false
      && Boolean(workspaceId)
      && usesRemote
      && request.orderType === 'sales'
      && Boolean(commissionPreview),
  })
  const previousRefreshToken = useRef(request.refreshToken)

  useEffect(() => {
    if (previousRefreshToken.current === request.refreshToken) return
    previousRefreshToken.current = request.refreshToken
    void queryClient.invalidateQueries({
      queryKey: queryKeys.orders.all(workspaceId, request.orderType),
    })
  }, [queryClient, request.orderType, request.refreshToken, workspaceId])

  const fetchAllMatches = () => fetchAllOrdersListMatches(request, {
    storageAccess,
    viewOwn,
    permissionKeys: permissions?.permissionKeys,
    agentSalesAccountsFeatureEnabled
  })

  if (request.enabled === false) return {
    ...EMPTY_ORDERS_PAGE,
    isLoading: false,
    error: null,
    productCommissionPreviewIsLoading: false,
    productCommissionPreviewError: null,
    fetchAllMatches
  }
  if (usesRemote) {
    const page = remotePageQuery.data ?? EMPTY_ORDERS_PAGE
    return {
      ...page,
      productCommissionPreviewByCurrency: remoteCommissionPreviewQuery.data ?? [],
      productCommissionPreviewIsLoading: Boolean(commissionPreview)
        && remoteCommissionPreviewQuery.isPending,
      productCommissionPreviewError: remoteCommissionPreviewQuery.error,
      isLoading: remotePageQuery.isPending,
      error: remotePageQuery.error,
      fetchAllMatches
    }
  }

  if (sqliteWorkspace) return {
    ...(sqlitePage.data ?? EMPTY_ORDERS_PAGE),
    productCommissionPreviewByCurrency: sqliteCommission.data?.productCommissionPreviewByCurrency ?? [],
    productCommissionPreviewIsLoading: Boolean(commissionPreview) && sqliteCommission.isPending,
    productCommissionPreviewError: sqliteCommission.error,
    isLoading: !storageAccess.isReady || sqlitePage.isPending,
    error: sqlitePage.error,
    fetchAllMatches
  }

  return {
    ...(localPage || EMPTY_ORDERS_PAGE),
    productCommissionPreviewByCurrency: localCommissionPreview || [],
    productCommissionPreviewIsLoading: false,
    productCommissionPreviewError: null,
    isLoading: localPage === undefined,
    error: null,
    fetchAllMatches
  }
}

export async function fetchAllOrdersListMatches(
  query: Omit<OrdersListPageQuery, 'page' | 'pageSize'>,
  localContext?: LocalOrdersListContext
) {
  const pageSize = 100
  const firstPage = await fetchOrdersListPage({ ...query, page: 1, pageSize }, localContext)
  const rows = [...firstPage.rows]
  for (let page = 2; page <= firstPage.pageCount; page += 1) {
    const next = await fetchOrdersListPage({ ...query, page, pageSize }, localContext)
    rows.push(...next.rows)
  }
  return rows
}

export type OrdersListAnalyticsPeriodQuery = OrderAnalyticsPeriodQuery
export type OrdersListAnalyticsBucket = OrderAnalyticsBucket
export type OrdersListAnalyticsPeriodData = OrderAnalyticsPeriodData
export type OrdersListAnalyticsData = OrderAnalyticsData

async function fetchOrdersListAnalyticsPeriod(
  baseQuery: OrdersListPageQuery,
  period: OrdersListAnalyticsPeriodQuery,
  localContext: LocalOrdersListContext,
  signal?: AbortSignal,
  forceLocal = false
): Promise<OrdersListAnalyticsPeriodData> {
  const pageSize = 100
  const startTime = Date.parse(period.startDate)
  const endTime = Date.parse(period.endDate)
  const stepMilliseconds = period.granularity === 'hour' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000
  const buckets = Array.from({ length: period.bucketCount }, () => ({
    orderCount: 0,
    orderValueByCurrency: {} as Record<string, number>
  }))
  const makePageQuery = (page: number): OrdersListPageQuery => ({
    ...baseQuery,
    orderType: 'sales',
    createdFrom: period.startDate,
    createdTo: period.endDate,
    page,
    pageSize,
    enabled: true
  })
  const addOrderToBucket = (order: SalesOrder | PurchaseOrder) => {
    if (signal?.aborted) throw new DOMException('The request was aborted.', 'AbortError')
    const createdAt = Date.parse(order.createdAt)
    if (!Number.isFinite(createdAt) || createdAt < startTime || createdAt >= endTime) return
    const index = Math.floor((createdAt - startTime) / stepMilliseconds)
    const bucket = buckets[index]
    if (!bucket) return

    bucket.orderCount += 1
    if (order.status === 'cancelled') return
    const currency = String((order as SalesOrder).currency || 'usd').toLowerCase()
    bucket.orderValueByCurrency[currency] = (bucket.orderValueByCurrency[currency] || 0) + Number(order.total || 0)
  }
  const addRowsToBuckets = (rows: Array<SalesOrder | PurchaseOrder>) => rows.forEach(addOrderToBucket)

  const workspaceId = baseQuery.workspaceId
  if (forceLocal || (workspaceId && (!isOnline(workspaceId) || isLocalWorkspaceMode(workspaceId)))) {
    const localPage = await readLocalOrdersListPage(
      makePageQuery(1),
      localContext.storageAccess,
      localContext.viewOwn,
      localContext.permissionKeys,
      undefined,
      localContext.agentSalesAccountsFeatureEnabled,
      baseQuery.includeCommerceAttribution === true,
      addOrderToBucket
    )
    return {
      totalCount: localPage.totalCount,
      totalValueByCurrency: Object.fromEntries(localPage.totalsByCurrency.map(({ currency, total }) => [currency.toLowerCase(), total])),
      buckets
    }
  }

  const firstPage = await fetchOrdersListPage(makePageQuery(1), localContext, undefined, signal)
  addRowsToBuckets(firstPage.rows)
  for (let page = 2; page <= firstPage.pageCount; page += 1) {
    if (signal?.aborted) throw new DOMException('The request was aborted.', 'AbortError')
    const nextPage = await fetchOrdersListPage(makePageQuery(page), localContext, undefined, signal)
    addRowsToBuckets(nextPage.rows)
  }

  return {
    totalCount: firstPage.totalCount,
    totalValueByCurrency: Object.fromEntries(firstPage.totalsByCurrency.map(({ currency, total }) => [currency.toLowerCase(), total])),
    buckets
  }
}

export function useOrdersListAnalyticsData(
  query: OrdersListPageQuery,
  periods: readonly [OrdersListAnalyticsPeriodQuery, OrdersListAnalyticsPeriodQuery] | null,
  enabled: boolean
) {
  const online = useNetworkStatus()
  const auth = useOptionalAuth()
  const workspaceId = query.workspaceId
  const storageAccess = useStorageAccess(workspaceId)
  const viewOwn = useViewOwnRecordScope('orders.view_own', 'sales')
  const permissions = useOptionalWorkspacePermissions()
  const { features, activeWorkspace } = useWorkspace()
  const permissionKeys = permissions?.permissionKeys ?? []
  const sourceMode = online && Boolean(workspaceId) && !isLocalWorkspaceMode(workspaceId) ? 'remote' : 'local'
  const localContext: LocalOrdersListContext = {
    storageAccess,
    viewOwn,
    permissionKeys,
    agentSalesAccountsFeatureEnabled: Boolean(activeWorkspace?.id === workspaceId && features.agent_sales_accounts)
  }
  const analyticsPermissionScope = [...permissionKeys, `agentSalesAccounts:${localContext.agentSalesAccountsFeatureEnabled}`]
  const queryKey = queryKeys.orders.analytics(
    { ...query, orderType: 'sales' },
    periods ?? [],
    { ...viewOwn, role: auth?.user?.role },
    analyticsPermissionScope,
    storageAccess.signature,
    sourceMode
  )
  const [localRefreshToken, setLocalRefreshToken] = useState(0)
  const {
    createdFrom: _createdFrom,
    createdTo: _createdTo,
    page: _page,
    pageSize: _pageSize,
    refreshToken: _refreshToken,
    enabled: _queryEnabled,
    ...analyticsFilters
  } = query
  const localQueryDependencyKey = JSON.stringify([
    analyticsFilters,
    periods,
    enabled,
    sourceMode,
    storageAccess.signature,
    storageAccess.isReady,
    viewOwn,
    analyticsPermissionScope,
    localRefreshToken
  ])
  const localAnalyticsResult = useLiveQuery(async () => {
    if (!enabled || sourceMode !== 'local' || !workspaceId || !storageAccess.isReady || !periods) return null
    try {
      const baseQuery = { ...query, orderType: 'sales' as const, page: 1, pageSize: 100, enabled: true }
      const [selected, comparison] = await Promise.all([
        fetchOrdersListAnalyticsPeriod(baseQuery, periods[0], localContext, undefined, true),
        fetchOrdersListAnalyticsPeriod(baseQuery, periods[1], localContext, undefined, true)
      ])
      return { key: localQueryDependencyKey, data: { selected, comparison }, error: null as unknown | null }
    } catch (error) {
      return { key: localQueryDependencyKey, data: null, error }
    }
  }, [localQueryDependencyKey], undefined)

  const queryResult = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      if (!periods) throw new Error('Analytics periods are unavailable.')
      const baseQuery = { ...query, orderType: 'sales' as const, page: 1, pageSize: 100, enabled: true }
      const [selected, comparison] = await Promise.all([
        fetchOrdersListAnalyticsPeriod(baseQuery, periods[0], localContext, signal),
        fetchOrdersListAnalyticsPeriod(baseQuery, periods[1], localContext, signal)
      ])
      return { selected, comparison }
    },
    enabled: enabled && sourceMode === 'remote' && Boolean(workspaceId) && storageAccess.isReady && periods !== null,
    refetchOnMount: true
  })
  const isLocalSource = sourceMode === 'local'
  const currentLocalResult = localAnalyticsResult?.key === localQueryDependencyKey ? localAnalyticsResult : undefined
  const refetchLocal = async () => {
    setLocalRefreshToken((current) => current + 1)
  }

  return {
    data: isLocalSource ? currentLocalResult?.data ?? undefined : queryResult.data,
    error: isLocalSource ? currentLocalResult?.error ?? null : queryResult.error,
    isPending: enabled && (isLocalSource ? currentLocalResult === undefined : queryResult.isPending),
    isFetching: enabled && (isLocalSource ? currentLocalResult === undefined : queryResult.isFetching),
    refetch: isLocalSource ? refetchLocal : queryResult.refetch,
    isOfflineCache: !online && Boolean(workspaceId) && !isLocalWorkspaceMode(workspaceId)
  }
}

