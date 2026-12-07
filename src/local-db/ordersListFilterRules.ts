import { getOrderBalanceAmount } from './orderInstallments'
import type { OrdersListAdvancedFilters } from './ordersList'
import type { SalesOrder } from './models'

/** Shared local predicate for the Sales Orders filters; remote paging mirrors it in SQL. */
export function matchesAdvancedSalesOrderFilters(order: SalesOrder, filters: OrdersListAdvancedFilters) {
  if (filters.customerId && order.businessPartnerId !== filters.customerId && order.customerId !== filters.customerId) return false
  if (filters.productId && !order.items.some((item) => item.productId === filters.productId)) return false
  if (filters.sourceStorageId && order.sourceStorageId !== filters.sourceStorageId) return false
  if (filters.approvalStatus && (order.approvalStatus || 'none') !== filters.approvalStatus) return false

  const returnStatus = order.returnStatus || (order.status === 'returned' ? 'full' : 'none')
  if (filters.returnStatus && returnStatus !== filters.returnStatus) return false
  if (filters.paymentMethod && order.paymentMethod !== filters.paymentMethod) return false
  if (filters.currencies?.length && !filters.currencies.includes(order.currency)) return false
  if (filters.minTotal !== undefined && order.total < filters.minTotal) return false
  if (filters.maxTotal !== undefined && order.total > filters.maxTotal) return false

  const balance = getOrderBalanceAmount(order)
  if (filters.minBalance !== undefined && balance < filters.minBalance) return false
  if (filters.maxBalance !== undefined && balance > filters.maxBalance) return false
  if (filters.installmentFilter === 'installments' && !order.isInstallmentBased) return false
  if (filters.installmentFilter === 'nonInstallments' && order.isInstallmentBased) return false
  return true
}
