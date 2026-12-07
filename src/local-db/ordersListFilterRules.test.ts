import { describe, expect, it } from 'vitest'

import type { SalesOrder } from './models'
import { matchesAdvancedSalesOrderFilters } from './ordersListFilterRules'

const order = {
  id: 'order-1',
  businessPartnerId: 'customer-1',
  customerId: 'customer-1',
  customerName: 'Customer One',
  sourceStorageId: 'storage-1',
  items: [{ id: 'item-1', productId: 'product-1', productName: 'Product One' }],
  approvalStatus: 'approved',
  returnStatus: 'partial',
  paymentMethod: 'cash',
  currency: 'usd',
  total: 150,
  paidAmount: 50,
  balanceAmount: 100,
  isPaid: false,
  isInstallmentBased: true,
  status: 'completed',
} as unknown as SalesOrder

describe('matchesAdvancedSalesOrderFilters', () => {
  it('matches customer, item, source storage, and approval filters together', () => {
    expect(matchesAdvancedSalesOrderFilters(order, {
      customerId: 'customer-1',
      productId: 'product-1',
      sourceStorageId: 'storage-1',
      approvalStatus: 'approved',
    })).toBe(true)

    expect(matchesAdvancedSalesOrderFilters(order, { productId: 'product-2' })).toBe(false)
  })

  it('uses the legacy returned order status as a full return', () => {
    expect(matchesAdvancedSalesOrderFilters({ ...order, returnStatus: undefined, status: 'returned' }, {
      returnStatus: 'full',
    })).toBe(true)
    expect(matchesAdvancedSalesOrderFilters(order, { returnStatus: 'full' })).toBe(false)
  })

  it('applies currency, amount, balance, payment method, and installment filters', () => {
    expect(matchesAdvancedSalesOrderFilters(order, {
      paymentMethod: 'cash',
      currencies: ['usd'],
      minTotal: 100,
      maxTotal: 200,
      minBalance: 50,
      maxBalance: 100,
      installmentFilter: 'installments',
    })).toBe(true)

    expect(matchesAdvancedSalesOrderFilters(order, { minBalance: 101 })).toBe(false)
    expect(matchesAdvancedSalesOrderFilters(order, { installmentFilter: 'nonInstallments' })).toBe(false)
  })
})
