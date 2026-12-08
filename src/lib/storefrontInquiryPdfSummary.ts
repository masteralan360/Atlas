export type StorefrontInquiryPdfTotalLabel =
  | 'orderTotal'
  | 'orderTotalWithDeliveryFee'
  | 'orderTotalAfterDiscount'
  | 'orderTotalWithDeliveryFeeAfterDiscount'
  | 'orderTotalWithPackagingFee'
  | 'orderTotalWithPackagingFeeAfterDiscount'
  | 'orderTotalWithDeliveryAndPackagingFees'
  | 'orderTotalWithDeliveryAndPackagingFeesAfterDiscount'

export type StorefrontInquiryPdfSummaryInput = {
  subtotal: number
  deliveryFee: number
  packagingFee?: number
  discountAmount: number
  orderCurrency: string
  deliveryCurrency: string
  packagingCurrency?: string
}

export function calculateStorefrontInquiryPdfSummary(input: StorefrontInquiryPdfSummaryInput) {
  const roundAmount = (value: number) => Math.round((value + Number.EPSILON) * 1_000) / 1_000
  const nonNegative = (value: number) => Number.isFinite(value) ? Math.max(0, value) : 0
  const subtotal = roundAmount(nonNegative(input.subtotal))
  const deliveryFee = roundAmount(nonNegative(input.deliveryFee))
  const packagingFee = roundAmount(nonNegative(input.packagingFee ?? 0))
  const discountAmount = roundAmount(Math.min(subtotal, nonNegative(input.discountAmount)))
  const deliveryCanBeIncluded = deliveryFee > 0
    && input.orderCurrency.trim().toLowerCase() === input.deliveryCurrency.trim().toLowerCase()
  const packagingCanBeIncluded = packagingFee > 0
    && input.orderCurrency.trim().toLowerCase() === (input.packagingCurrency ?? 'iqd').trim().toLowerCase()
  const total = roundAmount(Math.max(0, subtotal - discountAmount)
    + (deliveryCanBeIncluded ? deliveryFee : 0)
    + (packagingCanBeIncluded ? packagingFee : 0))
  const totalLabel: StorefrontInquiryPdfTotalLabel = deliveryCanBeIncluded && packagingCanBeIncluded
    ? discountAmount > 0 ? 'orderTotalWithDeliveryAndPackagingFeesAfterDiscount' : 'orderTotalWithDeliveryAndPackagingFees'
    : packagingCanBeIncluded
      ? discountAmount > 0 ? 'orderTotalWithPackagingFeeAfterDiscount' : 'orderTotalWithPackagingFee'
      : deliveryCanBeIncluded
        ? discountAmount > 0 ? 'orderTotalWithDeliveryFeeAfterDiscount' : 'orderTotalWithDeliveryFee'
        : discountAmount > 0 ? 'orderTotalAfterDiscount' : 'orderTotal'

  const summary = { subtotal, deliveryFee, discountAmount, deliveryCanBeIncluded, total, totalLabel }
  return input.packagingFee === undefined
    ? summary
    : { ...summary, packagingFee, packagingCanBeIncluded }
}
