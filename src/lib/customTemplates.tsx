import { generateTemplatePdf } from '@/services/pdfGenerator'
import type { PosReceiptPrintQuality } from '@/services/posReceiptPrintQuality'
import i18n from '@/i18n/config'
import type {
    CustomTemplateBackground,
    CustomTemplateLayout,
    CustomTemplatePrintLanguage,
    TemplatePreview,
    TemplatePreviewDataKey
} from '@/lib/printPreviewEditorStore'
import {
    getCustomTemplateLayoutHeightMm,
    getCustomTemplateLayoutOverflowHeightMm,
    getCustomTemplateLayoutPageCount,
    isTemplateTextFlowEnabled
} from '@/lib/printPreviewEditorStore'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'
import {
    ATLAS_STANDARD_HEADER_DIVIDER_OFFSET_MAX_MM,
    ATLAS_STANDARD_HEADER_DIVIDER_OFFSET_MIN_MM
} from '@/lib/atlasStandardOrderTablePagination'
import { CustomTemplateLayoutOverlay } from '@/ui/components/CustomTemplateLayoutOverlay'
import {
    getRealEstateNativeFieldPlaceholders,
    getRealEstateNativeTemplateFieldLabels,
    getRealEstateTemplateKeyLabels,
    getRealEstateTransactionTypeFromModuleTypeKey
} from '@/lib/realEstateParties'
import {
    RealEstateBuyPrintTemplate,
    type WorkspaceFooterContacts
} from '@/ui/components/real-estate/RealEstateBuyPrintTemplate'
import type {
    BusinessPartner,
    OrderInstallment,
    PurchaseOrder,
    RealEstateTransactionType,
    SalesOrder,
    TravelBooking,
    TravelPassenger
} from '@/local-db'
import type { WorkspaceFeatures } from '@/workspace'
import type { Sale, UniversalInvoice } from '@/types'
import {
    SaleReceiptBase,
    SALE_RECEIPT_TEMPLATE_FIELD_KEYS,
    RECEIPT_MOVABLE_COMPONENT_KEYS
} from '@/ui/components/SaleReceipt'
import {
    PartnerDetailsPrintTemplate,
    PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS,
    type PartnerDetailsPrintData
} from '@/ui/components/crm/PartnerDetailsPrintTemplate'
import {
    PartnerOrderItemsPrintTemplate,
    PARTNER_ORDER_ITEMS_MOVABLE_COMPONENT_KEYS,
    type PartnerOrderItemsPrintData
} from '@/ui/components/crm/PartnerOrderItemsPrintTemplate'
import {
    PartnerAccountStatementPrintTemplate,
    type PartnerAccountStatementPrintData
} from '@/ui/components/crm/PartnerAccountStatementPrintTemplate'
import { PartnerProductMovementsPrintTemplate, type PartnerProductMovementsPrintData } from '@/ui/components/crm/PartnerProductMovementsPrintTemplate'
import { SalesOrdersProductsReportPrintTemplate } from '@/ui/components/orders/SalesOrdersProductsReportPrintTemplate'
import type { SalesOrdersProductsReportData } from '@/lib/salesOrdersProductsReport'
import { LoanAccountStatementPrintTemplate } from '@/ui/components/loans/LoanAccountStatementPrintTemplate'
import type { LoanAccountStatementPrintData } from '@/lib/loanAccountStatement'
import {
    ORDER_DETAILS_MOVABLE_COMPONENT_KEYS,
    ORDER_PRINT_COMMON_FIELD_KEYS,
    ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS,
    ORDER_RECEIPT_TEMPLATE_FIELD_KEYS,
    OrderReceiptPrintTemplate,
    OrderDetailsPrintTemplate
} from '@/ui/components/orders/OrderPrintTemplates'
import {
    AtlasStandardOrderInvoiceTemplate,
    ATLAS_STANDARD_ORDER_PARTNER_BALANCE_FIELD_KEYS,
    ATLAS_STANDARD_ORDER_MOVABLE_COMPONENT_KEYS,
    ATLAS_STANDARD_ORDER_TEMPLATE_FIELD_KEYS
} from '@/ui/components/orders/AtlasStandardOrderInvoiceTemplate'
import {
    createAtlasStandardPartnerBalancePrintState,
    resetAtlasStandardPartnerBalancePrintState,
    type AtlasStandardPartnerBalancePrintState
} from '@/lib/atlasStandardPartnerBalancePrintState'
import {
    SalesHistoryAtlasStandardInvoiceTemplate,
    SALES_HISTORY_ATLAS_STANDARD_MOVABLE_COMPONENT_KEYS,
    SALES_HISTORY_ATLAS_STANDARD_TEMPLATE_FIELD_KEYS
} from '@/ui/components/sales/SalesHistoryAtlasStandardInvoiceTemplate'
import type { PartnerAccountStatementClosingBalance } from '@/lib/partnerAccountStatement'
import {
    createSampleSalesOrderReturnPrintData,
    type SalesOrderReturnPrintData
} from '@/lib/orderReturnPrintData'
import type { OrderPrintVersion } from '@/lib/orderPrintReturnState'
import type { ProductPrintImageUrls } from '@/ui/components/print/ProductPrintImage'
import { LabelPrintTemplate } from '@/ui/components/LabelPrintTemplate'
import type { BarcodeLabelData } from '@/lib/barcodeLabel'
import { LABEL_PRINT_TEMPLATE_KEY, type LabelPrintPageSize } from '@/lib/labelPrint'
import { EmptyShipmentLabel, EmptyShipmentQrLabel } from '@/postal/EmptyShipmentLabel'
import { ShipmentLabel, SmallShipmentLabel } from '@/postal/ShipmentLabel'
import type { PostalLocationCatalog, PostalShipment } from '@/postal/domain'
import {
    PostalAccountStatementPrintTemplate,
    POSTAL_ACCOUNT_STATEMENT_VISIBILITY_FIELDS,
    paginatePostalStatementPrintData
} from '@/postal/OrganizationAccountStatementPrintTemplate'
import type { PostalStatementPrintData, PostalStatementPrintPageData } from '@/local-db/postalStatementPrint'
import type { PostalBranchExpensePrintData } from '@/local-db/postalInternalExpenses'
import {
    BranchExpenseStatementPrintTemplate, POSTAL_BRANCH_EXPENSE_VISIBILITY_FIELDS, paginateBranchExpenseStatement,
    type PostalBranchExpensePrintPageData,
} from '@/postal/BranchExpenseStatementPrintTemplate'
import { postalStatementPrintSize } from '@/postal/PostalStatementPrintLayout'
import { ModernA4InvoiceTemplate, MODERN_A4_MOVABLE_COMPONENT_KEYS } from '@/ui/components/ModernA4InvoiceTemplate'
import {
    ProfessionalA4InvoiceTemplate,
    PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS,
    PROFESSIONAL_A4_TABLE_ROW_COUNT
} from '@/ui/components/ProfessionalA4InvoiceTemplate'
import { TravelBookingPrintTemplate } from '@/ui/components/travel/TravelBookingPrintTemplate'
import {
    InventoryTransferBatchPrintTemplate,
    getInventoryTransferBatchPrintTokenValues,
    type InventoryTransferBatchPrintData
} from '@/ui/components/inventory/InventoryTransferBatchPrintTemplate'

export const SALES_HISTORY_RECEIPT_TEMPLATE_KEY = 'salesHistory.Receipt'
export const INSTANT_HISTORY_RECEIPT_TEMPLATE_KEY = 'instantHistory.Receipt'
export const SALES_HISTORY_MODERN_A4_TEMPLATE_KEY = 'salesHistory.ModernA4'
export const SALES_HISTORY_PROFESSIONAL_A4_TEMPLATE_KEY = 'salesHistory.ProfessionalA4'
export const SALES_HISTORY_ATLAS_STANDARD_TEMPLATE_KEY = 'salesHistory.AtlasStandard'
export const SALES_HISTORY_ATLAS_STANDARD_RETURN_TEMPLATE_KEY = 'salesHistory.AtlasStandardReturn'
export const SALES_HISTORY_A4_TEMPLATE_KEYS = [
    SALES_HISTORY_MODERN_A4_TEMPLATE_KEY,
    SALES_HISTORY_PROFESSIONAL_A4_TEMPLATE_KEY,
    SALES_HISTORY_ATLAS_STANDARD_TEMPLATE_KEY,
    SALES_HISTORY_ATLAS_STANDARD_RETURN_TEMPLATE_KEY
] as const
export const PARTNER_DETAILS_TEMPLATE_KEY = 'businessPartners.Details'
export const PARTNER_ORDER_ITEMS_TEMPLATE_KEY = 'businessPartners.OrderItems'
export const PARTNER_ACCOUNT_STATEMENT_TEMPLATE_KEY = 'businessPartners.AccountStatement'
export const PARTNER_PRODUCT_MOVEMENTS_TEMPLATE_KEY = 'businessPartners.ProductMovements'
export const LOAN_ACCOUNT_STATEMENT_TEMPLATE_KEY = 'loans.AccountStatement'
export const ORDER_ATLAS_STANDARD_TEMPLATE_KEY = 'orders.AtlasStandard'
export const ORDER_ATLAS_STANDARD_RETURN_TEMPLATE_KEY = 'orders.AtlasStandardReturn'
export const ORDER_DETAILS_TEMPLATE_KEY = 'orders.Details'
export const ORDER_RECEIPT_TEMPLATE_KEY = 'orders.Receipt'
export const SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY = 'orders.SalesProductsReport'
export const TRAVEL_BOOKING_TEMPLATE_KEY = 'travelTransportation.Booking'
export const INVENTORY_TRANSFER_BATCH_TEMPLATE_KEY = 'inventoryTransfer.Batch'
export const POSTAL_SHIPMENT_LABEL_TEMPLATE_KEY = 'postal.ShipmentLabel'
export const POSTAL_SMALL_SHIPMENT_LABEL_TEMPLATE_KEY = 'postal.SmallShipmentLabel'
export const POSTAL_EMPTY_SHIPMENT_LABEL_TEMPLATE_KEY = 'postal.EmptyShipmentLabel'
export const POSTAL_EMPTY_SHIPMENT_LABEL_NATIVE_KEY = 'postal-empty-shipment-label'
export const POSTAL_SMALL_SHIPMENT_QR_LABEL_TEMPLATE_KEY = 'postal.SmallShipmentQrLabel'
export const POSTAL_ACCOUNT_STATEMENT_TEMPLATE_KEY = 'postal.AccountStatement'
export const POSTAL_BRANCH_EXPENSE_STATEMENT_TEMPLATE_KEY = 'postal.BranchExpenseStatement'
export const PARTNER_DETAILS_TEMPLATE_FIELD_KEYS = {
    showWhoOwesWhom: 'showWhoOwesWhom',
    showOrders: 'showOrders'
} as const
export const ORDER_DETAILS_TEMPLATE_FIELD_KEYS = {
    hideUnit: 'hideUnit',
    hideDiscount: 'hideDiscount',
    showOrderAdjustments: ORDER_PRINT_COMMON_FIELD_KEYS.showOrderAdjustments,
    boldAllText: 'boldAllText',
    labelOpacity: 'labelOpacity'
} as const
export const PARTNER_ORDER_ITEMS_TEMPLATE_FIELD_KEYS = {
    showPaidAmount: 'showPaidAmount',
    showRemainingAmount: 'showRemainingAmount',
    showSettlementActivity: 'showSettlementActivity'
} as const

export type CustomTemplateTarget = {
    moduleTypeKey: string
    workspaceModuleKey: 'instant_pos' | 'real_estate' | 'sales_history' | 'crm' | 'loans' | 'products' | 'travel_transportation' | 'inventory_transfer' | 'postal_service'
    moduleLabel: string
    typeLabel: string
    description: string
    nativeTemplateKey: string
    nativeTemplateAvailable: boolean
    printFormat: 'a4' | 'receipt' | 'label'
    page?: {
        widthMm: number
        heightMm: number
    }
}

const REAL_ESTATE_CONTRACT_TARGETS: Array<Pick<CustomTemplateTarget, 'moduleTypeKey' | 'typeLabel' | 'description' | 'nativeTemplateKey' | 'nativeTemplateAvailable' | 'printFormat' | 'page'>> = [
    {
        moduleTypeKey: 'realEstate.Sell',
        typeLabel: 'Sell',
        description: 'Real estate sell transaction print layout.',
        nativeTemplateKey: 'realEstate.Sell',
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: 'realEstate.Buy',
        typeLabel: 'Buy',
        description: 'Real estate buy transaction print layout.',
        nativeTemplateKey: 'realEstate.Buy',
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: 'realEstate.Rent',
        typeLabel: 'Rent',
        description: 'Real estate rent transaction print layout.',
        nativeTemplateKey: 'realEstate.Rent',
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: 'realEstate.Lease',
        typeLabel: 'Lease',
        description: 'Real estate lease transaction print layout.',
        nativeTemplateKey: 'realEstate.Lease',
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: 'realEstate.Exchange',
        typeLabel: 'Exchange',
        description: 'Real estate exchange transaction print layout.',
        nativeTemplateKey: 'realEstate.Exchange',
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    }
]

const REAL_ESTATE_CONTRACT_MODULE_TYPE_KEYS = new Set(
    REAL_ESTATE_CONTRACT_TARGETS.map((target) => target.moduleTypeKey)
)

export const CUSTOM_TEMPLATE_TARGETS: CustomTemplateTarget[] = [
    {
        moduleTypeKey: SALES_HISTORY_RECEIPT_TEMPLATE_KEY,
        workspaceModuleKey: 'sales_history',
        moduleLabel: 'Sales History',
        typeLabel: 'Receipt Print',
        description: 'Sales History thermal receipt print layout.',
        nativeTemplateKey: SALES_HISTORY_RECEIPT_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'receipt',
        page: { widthMm: 80, heightMm: 200 }
    },
    {
        moduleTypeKey: INSTANT_HISTORY_RECEIPT_TEMPLATE_KEY,
        workspaceModuleKey: 'instant_pos',
        moduleLabel: 'Instant History',
        typeLabel: 'Receipt Print',
        description: 'Instant History thermal receipt print layout.',
        nativeTemplateKey: INSTANT_HISTORY_RECEIPT_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'receipt',
        page: { widthMm: 80, heightMm: 200 }
    },
    {
        moduleTypeKey: SALES_HISTORY_MODERN_A4_TEMPLATE_KEY,
        workspaceModuleKey: 'sales_history',
        moduleLabel: 'Sales History',
        typeLabel: 'Modern A4 Print',
        description: 'Sales History modern A4 print layout.',
        nativeTemplateKey: SALES_HISTORY_MODERN_A4_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: SALES_HISTORY_PROFESSIONAL_A4_TEMPLATE_KEY,
        workspaceModuleKey: 'sales_history',
        moduleLabel: 'Sales History',
        typeLabel: 'Professional A4 Print',
        description: 'Sales History professional A4 print layout.',
        nativeTemplateKey: SALES_HISTORY_PROFESSIONAL_A4_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: SALES_HISTORY_ATLAS_STANDARD_TEMPLATE_KEY,
        workspaceModuleKey: 'sales_history',
        moduleLabel: 'Sales History',
        typeLabel: 'Atlas Standard Print',
        description: 'Sales History Atlas Standard A4 sale print layout.',
        nativeTemplateKey: SALES_HISTORY_ATLAS_STANDARD_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: SALES_HISTORY_ATLAS_STANDARD_RETURN_TEMPLATE_KEY,
        workspaceModuleKey: 'sales_history',
        moduleLabel: 'Sales History',
        typeLabel: 'Atlas Standard Return Print',
        description: 'Sales History Atlas Standard A4 return-only print layout.',
        nativeTemplateKey: SALES_HISTORY_ATLAS_STANDARD_RETURN_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: PARTNER_DETAILS_TEMPLATE_KEY,
        workspaceModuleKey: 'crm',
        moduleLabel: 'Business Partners',
        typeLabel: 'Partner Details',
        description: 'Business partner details A4 print layout.',
        nativeTemplateKey: PARTNER_DETAILS_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: PARTNER_ORDER_ITEMS_TEMPLATE_KEY,
        workspaceModuleKey: 'crm',
        moduleLabel: 'Business Partners',
        typeLabel: 'Order Items Statement',
        description: 'Date-filtered business partner sales and purchase order item statement.',
        nativeTemplateKey: PARTNER_ORDER_ITEMS_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: ORDER_ATLAS_STANDARD_TEMPLATE_KEY,
        workspaceModuleKey: 'crm',
        moduleLabel: 'Orders',
        typeLabel: 'Orders Atlas Standard',
        description: 'Orders Atlas Standard order invoice A4 print layout.',
        nativeTemplateKey: ORDER_ATLAS_STANDARD_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: ORDER_ATLAS_STANDARD_RETURN_TEMPLATE_KEY,
        workspaceModuleKey: 'crm',
        moduleLabel: 'Orders',
        typeLabel: 'Orders Atlas Standard Return',
        description: 'Orders Atlas Standard partial and fully returned sales-order A4 print layout.',
        nativeTemplateKey: ORDER_ATLAS_STANDARD_RETURN_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: PARTNER_ACCOUNT_STATEMENT_TEMPLATE_KEY,
        workspaceModuleKey: 'crm',
        moduleLabel: 'Business Partners',
        typeLabel: 'Account Statement',
        description: 'Chronological debit, credit, and running-balance partner account statement.',
        nativeTemplateKey: PARTNER_ACCOUNT_STATEMENT_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: PARTNER_PRODUCT_MOVEMENTS_TEMPLATE_KEY,
        workspaceModuleKey: 'crm',
        get moduleLabel() { return i18n.t('businessPartners.title') },
        get typeLabel() { return i18n.t('businessPartners.productMovements.title') },
        get description() { return i18n.t('businessPartners.productMovements.accountStatementA4TemplateDescription') },
        nativeTemplateKey: PARTNER_PRODUCT_MOVEMENTS_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY,
        workspaceModuleKey: 'crm',
        get moduleLabel() { return i18n.t('orders.title', { defaultValue: 'Orders' }) },
        get typeLabel() { return i18n.t('orders.productsReport.title', { defaultValue: 'Sales Orders Products Report' }) },
        get description() { return i18n.t('orders.productsReport.templateDescription', { defaultValue: 'Aggregated product quantities from the current Sales Orders list.' }) },
        nativeTemplateKey: SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: LOAN_ACCOUNT_STATEMENT_TEMPLATE_KEY,
        workspaceModuleKey: 'loans',
        moduleLabel: 'Loans',
        typeLabel: 'Loan Account Statement',
        description: 'Partner account summary through one selected loan repayment.',
        nativeTemplateKey: LOAN_ACCOUNT_STATEMENT_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: TRAVEL_BOOKING_TEMPLATE_KEY,
        workspaceModuleKey: 'travel_transportation',
        get moduleLabel() { return i18n.t('travelTransportation.title') },
        get typeLabel() { return i18n.t('travelTransportation.print.title') },
        get description() { return i18n.t('travelTransportation.print.a4Description') },
        nativeTemplateKey: TRAVEL_BOOKING_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: INVENTORY_TRANSFER_BATCH_TEMPLATE_KEY,
        workspaceModuleKey: 'inventory_transfer',
        get moduleLabel() { return i18n.t('inventoryTransfer.title', { defaultValue: 'Inventory Transfer' }) },
        get typeLabel() { return i18n.t('inventoryTransfer.batch.template', { defaultValue: 'Inventory Transfer Batch' }) },
        get description() { return i18n.t('inventoryTransfer.batch.templateDescription', { defaultValue: 'Inventory transfer batch A4 print layout.' }) },
        nativeTemplateKey: INVENTORY_TRANSFER_BATCH_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: ORDER_DETAILS_TEMPLATE_KEY,
        workspaceModuleKey: 'crm',
        moduleLabel: 'Orders',
        typeLabel: 'old',
        description: 'Legacy sales and purchase order details A4 print layout.',
        nativeTemplateKey: ORDER_DETAILS_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: { widthMm: 210, heightMm: 297 }
    },
    {
        moduleTypeKey: ORDER_RECEIPT_TEMPLATE_KEY,
        workspaceModuleKey: 'crm',
        moduleLabel: 'Orders',
        typeLabel: 'Receipt Print',
        description: 'Sales and purchase order thermal receipt print layout.',
        nativeTemplateKey: ORDER_RECEIPT_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'receipt',
        page: { widthMm: 80, heightMm: 200 }
    },
    {
        moduleTypeKey: LABEL_PRINT_TEMPLATE_KEY,
        workspaceModuleKey: 'products',
        get moduleLabel() { return i18n.t('products.title', { defaultValue: 'Products' }) },
        // Keep this non-technical label in English; do not translate it into other languages.
        get typeLabel() { return i18n.t('customTemplates.labelPrint.title', { defaultValue: 'Label Print' }) },
        get description() {
            return i18n.t('customTemplates.labelPrint.description', {
                defaultValue: 'Design a product label using a custom width and height in millimeters.'
            })
        },
        nativeTemplateKey: LABEL_PRINT_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'label'
    },
    {
        moduleTypeKey: POSTAL_SHIPMENT_LABEL_TEMPLATE_KEY,
        workspaceModuleKey: 'postal_service',
        get moduleLabel() { return i18n.t('postal.title', { defaultValue: 'Post Service' }) },
        get typeLabel() { return i18n.t('postal.shipmentLabel', { defaultValue: 'Shipment Label' }) },
        get description() { return i18n.t('postal.labelSize', { defaultValue: '100 × 100 mm shipment label' }) },
        nativeTemplateKey: POSTAL_SHIPMENT_LABEL_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'label',
        page: { widthMm: 100, heightMm: 100 }
    },
    {
        moduleTypeKey: POSTAL_SMALL_SHIPMENT_LABEL_TEMPLATE_KEY,
        workspaceModuleKey: 'postal_service',
        get moduleLabel() { return i18n.t('postal.title', { defaultValue: 'Post Service' }) },
        get typeLabel() { return i18n.t('postal.smallShipmentLabel', { defaultValue: 'Small Shipment Label' }) },
        get description() { return i18n.t('postal.smallShipmentLabelSize', { defaultValue: '40 × 58 mm compact shipment label' }) },
        nativeTemplateKey: POSTAL_SMALL_SHIPMENT_LABEL_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'label',
        page: { widthMm: 40, heightMm: 58 }
    },
    {
        moduleTypeKey: POSTAL_EMPTY_SHIPMENT_LABEL_TEMPLATE_KEY,
        workspaceModuleKey: 'postal_service',
        get moduleLabel() { return i18n.t('postal.title', { defaultValue: 'Post Service' }) },
        get typeLabel() { return i18n.t('postal.emptyShipmentLabel', { defaultValue: 'Empty Shipment Label' }) },
        get description() { return i18n.t('postal.labelSize', { defaultValue: '100 × 100 mm shipment label' }) },
        nativeTemplateKey: POSTAL_EMPTY_SHIPMENT_LABEL_NATIVE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'label',
        page: { widthMm: 100, heightMm: 100 }
    },
    {
        moduleTypeKey: POSTAL_SMALL_SHIPMENT_QR_LABEL_TEMPLATE_KEY,
        workspaceModuleKey: 'postal_service',
        get moduleLabel() { return i18n.t('postal.title', { defaultValue: 'Post Service' }) },
        get typeLabel() { return i18n.t('postal.smallShipmentQrLabel', { defaultValue: 'Small Shipment QR Label' }) },
        get description() { return i18n.t('postal.smallShipmentQrLabelSize', { defaultValue: '40 × 58 mm label with only the QR code' }) },
        nativeTemplateKey: POSTAL_SMALL_SHIPMENT_QR_LABEL_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'label',
        page: { widthMm: 40, heightMm: 58 }
    },
    {
        moduleTypeKey: POSTAL_ACCOUNT_STATEMENT_TEMPLATE_KEY,
        workspaceModuleKey: 'postal_service',
        get moduleLabel() { return i18n.t('postal.title', { defaultValue: 'Post Service' }) },
        get typeLabel() { return i18n.t('postal.statement.printTemplateName', { defaultValue: 'Organization Account Statement' }) },
        get description() { return i18n.t('postal.statement.printTemplateDescription', { defaultValue: 'Landscape account statement with shipment QR codes and signature lines.' }) },
        nativeTemplateKey: POSTAL_ACCOUNT_STATEMENT_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: postalStatementPrintSize
    },
    {
        moduleTypeKey: POSTAL_BRANCH_EXPENSE_STATEMENT_TEMPLATE_KEY,
        workspaceModuleKey: 'postal_service',
        get moduleLabel() { return i18n.t('postal.title') },
        get typeLabel() { return i18n.t('postal.internalExpense.printTitle') },
        get description() { return i18n.t('postal.internalExpense.printTemplateDescription') },
        nativeTemplateKey: POSTAL_BRANCH_EXPENSE_STATEMENT_TEMPLATE_KEY,
        nativeTemplateAvailable: true,
        printFormat: 'a4',
        page: postalStatementPrintSize
    },
    ...REAL_ESTATE_CONTRACT_TARGETS.map((target) => ({
        ...target,
        workspaceModuleKey: 'real_estate' as const,
        moduleLabel: 'Real Estate'
    }))
]

export function getCustomTemplateTarget(moduleTypeKey: string) {
    return CUSTOM_TEMPLATE_TARGETS.find((target) => target.moduleTypeKey === moduleTypeKey)
}

export function getCustomTemplateDisplayName(moduleTypeKey: string) {
    const target = getCustomTemplateTarget(moduleTypeKey)
    if (target) {
        if (moduleTypeKey === LABEL_PRINT_TEMPLATE_KEY) {
            return target.typeLabel
        }
        if (moduleTypeKey === POSTAL_SMALL_SHIPMENT_QR_LABEL_TEMPLATE_KEY
            || moduleTypeKey === POSTAL_EMPTY_SHIPMENT_LABEL_TEMPLATE_KEY) {
            return target.typeLabel
        }
        if (moduleTypeKey === ORDER_ATLAS_STANDARD_TEMPLATE_KEY
            || moduleTypeKey === ORDER_ATLAS_STANDARD_RETURN_TEMPLATE_KEY
            || moduleTypeKey === ORDER_DETAILS_TEMPLATE_KEY) {
            return target.typeLabel
        }
        return `${target.moduleLabel} - ${target.typeLabel}`
    }

    return moduleTypeKey
}

export function resolveCustomTemplatePrintLanguage(
    configuredPrintLanguage?: string | null,
    fallbackLanguage = 'en'
): CustomTemplatePrintLanguage {
    const candidate = configuredPrintLanguage && configuredPrintLanguage !== 'auto'
        ? configuredPrintLanguage
        : fallbackLanguage
    const baseLanguage = candidate.toLowerCase().split('-')[0]

    if (baseLanguage === 'ar' || baseLanguage === 'ku') {
        return baseLanguage
    }

    return 'en'
}

export function stampCustomTemplatePrintLanguage(
    layout: CustomTemplateLayout,
    configuredPrintLanguage?: string | null,
    fallbackLanguage = 'en'
): CustomTemplateLayout {
    return {
        ...layout,
        printLanguage: resolveCustomTemplatePrintLanguage(configuredPrintLanguage, fallbackLanguage)
    }
}

export type StoredCustomTemplateRow = {
    id: string
    module_type_key: string
    label?: string | null
    layout_json: unknown
    active?: boolean
    primary?: boolean
    version?: number
    updated_at?: string | null
}

function sanitizeLayoutBackground(
    value: unknown
): CustomTemplateBackground | undefined {
    if (!value || typeof value !== 'object') return undefined
    const candidate = value as Partial<CustomTemplateBackground>
    const path = typeof candidate.path === 'string' ? candidate.path.trim() : ''
    if (!path) return undefined
    const opacity = Number(candidate.opacity)
    const size = Number(candidate.size)
    return {
        path,
        opacity: Number.isFinite(opacity) ? Math.min(100, Math.max(1, Math.round(opacity))) : 15,
        size: Number.isFinite(size) ? Math.min(100, Math.max(10, Math.round(size))) : 100
    }
}

export function readCustomTemplateLayout(row?: StoredCustomTemplateRow | null): CustomTemplateLayout | null {
    if (!row || !row.layout_json || typeof row.layout_json !== 'object') return null

    const layout = row.layout_json as Partial<CustomTemplateLayout>
    const targetPage = getCustomTemplateTarget(row.module_type_key)?.page
    const hiddenFields = layout.hiddenFields && typeof layout.hiddenFields === 'object'
        ? Object.fromEntries(
            Object.entries(layout.hiddenFields).filter(([, value]) => typeof value === 'boolean')
        )
        : {}
    if (row.module_type_key === POSTAL_ACCOUNT_STATEMENT_TEMPLATE_KEY && hiddenFields.recipient_address === true) {
        hiddenFields.recipient = true
        hiddenFields.destination = true
        delete hiddenFields.recipient_address
    }
    const fieldOrders = layout.fieldOrders && typeof layout.fieldOrders === 'object'
        ? Object.fromEntries(
            Object.entries(layout.fieldOrders)
                .filter(([, value]) => Array.isArray(value))
                .map(([key, value]) => [key, value.filter((fieldKey): fieldKey is string => typeof fieldKey === 'string')])
        )
        : {}
    const fieldLabelOverrides = layout.fieldLabelOverrides && typeof layout.fieldLabelOverrides === 'object'
        ? Object.fromEntries(
            Object.entries(layout.fieldLabelOverrides)
                .filter(([, value]) => typeof value === 'string' && Boolean(value.trim()))
                .map(([key, value]) => [key, (value as string).trim()])
        )
        : {}
    const fieldValueOverrides = layout.fieldValueOverrides && typeof layout.fieldValueOverrides === 'object'
        ? Object.fromEntries(
            Object.entries(layout.fieldValueOverrides)
                .filter(([, value]) => typeof value === 'string' && Boolean(value.trim()))
                .map(([key, value]) => [key, (value as string).trim()])
        )
        : {}
    const fieldDisplayModes = layout.fieldDisplayModes && typeof layout.fieldDisplayModes === 'object'
        ? Object.fromEntries(
            Object.entries(layout.fieldDisplayModes)
                .filter(([, value]) => typeof value === 'string' && Boolean(value.trim()))
                .map(([key, value]) => [key, (value as string).trim()])
        )
        : {}
    const background = sanitizeLayoutBackground(layout.background)

    return {
        version: 1,
        label: row.label?.trim() || (typeof layout.label === 'string' ? layout.label : undefined),
        moduleTypeKey: typeof layout.moduleTypeKey === 'string' ? layout.moduleTypeKey : row.module_type_key,
        nativeTemplateKey: typeof layout.nativeTemplateKey === 'string' ? layout.nativeTemplateKey : undefined,
        printLanguage: layout.printLanguage === 'ar' || layout.printLanguage === 'ku' || layout.printLanguage === 'en'
            ? layout.printLanguage
            : undefined,
        page: {
            widthMm: targetPage?.widthMm || layout.page?.widthMm || (row.module_type_key === LABEL_PRINT_TEMPLATE_KEY ? 0 : 210),
            heightMm: targetPage?.heightMm || layout.page?.heightMm || (row.module_type_key === LABEL_PRINT_TEMPLATE_KEY ? 0 : 297)
        },
        fields: layout.fields || {},
        hiddenFields,
        fieldOrders,
        fieldLabelOverrides,
        fieldValueOverrides,
        fieldDisplayModes,
        background,
        componentPositions: layout.componentPositions || {},
        annotations: layout.annotations || [],
        texts: layout.texts || [],
        images: layout.images || [],
        shapes: layout.shapes || [],
        updatedAt: typeof layout.updatedAt === 'string' ? layout.updatedAt : row.updated_at || new Date().toISOString()
    }
}

/**
 * Starts a Sales Return template from an Atlas Standard order layout without
 * carrying sale-specific labels or field values into the new document type.
 */
export function cloneAtlasStandardOrderLayoutForReturn(
    source: StoredCustomTemplateRow
): CustomTemplateLayout | null {
    if (source.module_type_key !== ORDER_ATLAS_STANDARD_TEMPLATE_KEY) return null

    const layout = readCustomTemplateLayout(source)
    if (!layout) return null

    const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
    const copiedTableSettings = Object.fromEntries(
        Object.entries(layout.fieldDisplayModes || {}).filter(([key]) =>
            key.startsWith('atlasStandard.table.')
        )
    )

    return {
        version: layout.version,
        label: getCustomTemplateDisplayName(ORDER_ATLAS_STANDARD_RETURN_TEMPLATE_KEY),
        moduleTypeKey: ORDER_ATLAS_STANDARD_RETURN_TEMPLATE_KEY,
        nativeTemplateKey: ORDER_ATLAS_STANDARD_RETURN_TEMPLATE_KEY,
        printLanguage: layout.printLanguage,
        page: { ...layout.page },
        // Return documents start with native labels and field values.
        fields: {},
        hiddenFields: clone(layout.hiddenFields || {}),
        fieldOrders: clone(layout.fieldOrders || {}),
        fieldLabelOverrides: {},
        fieldValueOverrides: {},
        fieldDisplayModes: copiedTableSettings,
        background: layout.background ? clone(layout.background) : undefined,
        componentPositions: clone(layout.componentPositions || {}),
        annotations: clone(layout.annotations || []),
        texts: clone(layout.texts || []),
        images: clone(layout.images || []),
        shapes: clone(layout.shapes || []),
        updatedAt: new Date().toISOString()
    }
}

export function getStoredCustomTemplatePrintLanguage(
    row?: StoredCustomTemplateRow | null
): CustomTemplatePrintLanguage | null {
    return readCustomTemplateLayout(row)?.printLanguage || null
}

export function isCustomTemplatePrintLanguageCompatible(
    row: StoredCustomTemplateRow | null | undefined,
    currentPrintLanguage: string
) {
    const storedPrintLanguage = getStoredCustomTemplatePrintLanguage(row)
    return storedPrintLanguage !== null
        && storedPrintLanguage === resolveCustomTemplatePrintLanguage(currentPrintLanguage)
}

export function getCustomTemplatePrintLanguageWarning(
    row: StoredCustomTemplateRow,
    currentPrintLanguage: string,
    t: (key: string, options?: Record<string, unknown>) => string
) {
    const storedPrintLanguage = getStoredCustomTemplatePrintLanguage(row)
    if (!storedPrintLanguage) {
        return t('customTemplates.languageMissingWarning', {
            defaultValue: 'No print language is saved in this template. Open and save it again before printing.'
        })
    }

    const normalizedCurrentPrintLanguage = resolveCustomTemplatePrintLanguage(currentPrintLanguage)
    if (storedPrintLanguage === normalizedCurrentPrintLanguage) {
        return undefined
    }

    return t('customTemplates.languageMismatchWarning', {
        defaultValue: 'Saved for {{templateLanguage}}, but workspace printing is {{workspaceLanguage}}. Change the print language or save this template again.',
        templateLanguage: storedPrintLanguage.toUpperCase(),
        workspaceLanguage: normalizedCurrentPrintLanguage.toUpperCase()
    })
}

export function countCustomTemplateLayoutItems(row: StoredCustomTemplateRow) {
    const layout = readCustomTemplateLayout(row)
    if (!layout) return 0
    return layout.annotations.length
        + layout.texts.length
        + layout.images.length
        + layout.shapes.length
        + Object.keys(layout.fields).length
        + Object.keys(layout.componentPositions || {}).length
}

export function getStoredCustomTemplateLabel(row: StoredCustomTemplateRow) {
    const layout = readCustomTemplateLayout(row)
    return row.label?.trim() || layout?.label || getCustomTemplateDisplayName(row.module_type_key)
}

export type CustomTemplatePreviewOptions = {
    workspaceId?: string
    workspaceName?: string | null
    features?: WorkspaceFeatures
    workspaceFooterContacts?: WorkspaceFooterContacts
    receiptData?: UniversalInvoice
    sale?: Sale
    salesHistoryPrintVersion?: OrderPrintVersion
    partnerDetailsData?: PartnerDetailsPrintData
    partnerOrderItemsData?: PartnerOrderItemsPrintData
    partnerAccountStatementData?: PartnerAccountStatementPrintData
    partnerProductMovementsData?: PartnerProductMovementsPrintData
    salesOrdersProductsReportData?: SalesOrdersProductsReportData
    loanAccountStatementData?: LoanAccountStatementPrintData
    travelBookingData?: {
        booking: TravelBooking
        passengers: TravelPassenger[]
    }
    order?: SalesOrder | PurchaseOrder
    orderKind?: 'sales' | 'purchase'
    orderReturnPrintData?: SalesOrderReturnPrintData | null
    orderPrintVersion?: OrderPrintVersion
    orderInstallments?: OrderInstallment[]
    businessPartner?: BusinessPartner | null
    partnerAccountStatementBalances?: PartnerAccountStatementClosingBalance[]
    partnerBalancePrintState?: AtlasStandardPartnerBalancePrintState
    productUnits?: Record<string, string | null | undefined>
    productImageUrls?: ProductPrintImageUrls
    counterpartyPhone?: string
    counterpartyAddress?: string
    printedBy?: string | null
    printLang?: string
    barcodeLabel?: BarcodeLabelData
    labelPageSizeMm?: LabelPrintPageSize
    inventoryTransferBatchData?: InventoryTransferBatchPrintData
    postalShipment?: PostalShipment
    postalLocationCatalog?: PostalLocationCatalog
    postalOrganizationName?: string
    postalOrganizationPhoneNumber?: string
    postalQrBatchLabel?: boolean
    postalQrId?: string
    postalQrIds?: string[]
    postalAccountStatementData?: PostalStatementPrintData | PostalStatementPrintPageData
    postalAccountStatementLayout?: CustomTemplateLayout
    postalBranchExpenseStatementData?: PostalBranchExpensePrintData | PostalBranchExpensePrintPageData
}

const SAMPLE_POSTAL_SHIPMENT: PostalShipment = {
    id: 'sample-postal-shipment',
    shipment_number: 7,
    workspace_id: 'sample-workspace',
    organization_id: 'sample-organization',
    qr_id: '00000000-0000-4000-8000-000000000007',
    recipient_name: 'Sample Recipient',
    primary_phone: '07701234567',
    backup_phone: '',
    governorate: 'sulaymaniyah',
    area: 'sulaymaniyah-centre',
    address: 'Sample destination address',
    cod_amount: 20000,
    shipment_size: 'small_package',
    tariff_zone: 'center',
    delivery_fee: 5000,
    tariff_assigned_by: null,
    tariff_assigned_at: '2026-10-28T00:00:00.000Z',
    pieces: 5,
    fragile: false,
    delivery_notes: null,
    state: 'draft',
    current_branch_id: null,
    revision: 1,
    driver_id: null,
    driver_name: null,
    created_at: '2026-10-28T00:00:00.000Z',
    updated_at: '2026-10-28T00:00:00.000Z',
    deleted_at: null
}

const SAMPLE_TRAVEL_BOOKING_DATA = {
    booking: {
        id: 'sample-travel-booking',
        workspaceId: 'sample-workspace',
        createdAt: '2026-09-01T10:00:00.000Z',
        updatedAt: '2026-09-01T10:00:00.000Z',
        syncStatus: 'synced',
        lastSyncedAt: null,
        version: 1,
        isDeleted: false,
        bookingNumber: 'TB-2026-0042',
        currency: 'iqd',
        travelDate: '2026-09-30',
        passengerTotal: 360000,
        bookingTotal: 360000,
        adjustedBookingTotal: 380000,
        bookingAdjustments: [],
        profitAmount: 40000,
        paidProfitAmount: 0,
        outstandingProfitAmount: 40000,
        paymentMethod: 'cash',
        status: 'booked',
        notes: 'Sample booking notes appear here when provided.'
    } satisfies TravelBooking,
    passengers: [
        {
            id: 'sample-travel-passenger-1',
            workspaceId: 'sample-workspace',
            createdAt: '2026-09-01T10:00:00.000Z',
            updatedAt: '2026-09-01T10:00:00.000Z',
            syncStatus: 'synced',
            lastSyncedAt: null,
            version: 1,
            isDeleted: false,
            bookingId: 'sample-travel-booking',
            name: 'Sample Passenger One',
            transportationType: 'flight',
            price: 180000
        },
        {
            id: 'sample-travel-passenger-2',
            workspaceId: 'sample-workspace',
            createdAt: '2026-09-01T10:00:00.000Z',
            updatedAt: '2026-09-01T10:00:00.000Z',
            syncStatus: 'synced',
            lastSyncedAt: null,
            version: 1,
            isDeleted: false,
            bookingId: 'sample-travel-booking',
            name: 'Sample Passenger Two',
            transportationType: 'bus',
            price: 180000
        }
    ] satisfies TravelPassenger[]
}

const SAMPLE_RECEIPT_DATA: UniversalInvoice = {
    id: 'custom-template-receipt',
    sequenceId: 1,
    invoiceid: '#00636',
    created_at: new Date().toISOString(),
    cashier_name: 'Demo',
    items: [
        {
            product_id: 'sample-product',
            product_name: 'Sample Product',
            product_sku: '42432423423',
            quantity: 1,
            unit_price: 100000,
            total_price: 100000,
            original_unit_price: 64,
            original_currency: 'usd',
            settlement_currency: 'iqd'
        }
    ],
    total_amount: 100000,
    settlement_currency: 'iqd',
    payment_method: 'cash',
    exchange_rates: [
        {
            pair: 'USD/IQD',
            rate: 155700,
            source: 'XEIQD',
            timestamp: new Date().toISOString()
        }
    ],
    status: 'paid',
    notes: 'This is a sample sale note. It will appear when "Show notes" is enabled.'
}

// Keep enough rows here to demonstrate both the first A4 page and a continuation page.
const SAMPLE_SALES_HISTORY_ATLAS_STANDARD_ITEMS = Array.from({ length: 30 }, (_, index) => {
    const productNumber = index + 1
    const unitPrice = productNumber * 1000

    return {
        id: `sales-history-atlas-standard-item-${productNumber}`,
        sale_id: 'sales-history-atlas-standard-sample',
        product_id: `sample-product-${productNumber}`,
        product_name: `Sample Product ${String(productNumber).padStart(2, '0')}`,
        product_sku: `SKU-${String(productNumber).padStart(4, '0')}`,
        quantity: 1,
        unit_price: unitPrice,
        total_price: unitPrice,
        original_currency: 'iqd',
        original_unit_price: unitPrice,
        converted_unit_price: unitPrice,
        settlement_currency: 'iqd',
        batch_allocations: [{
            batch_id: `sample-batch-${productNumber}`,
            batch_number: `B-2026-${String(productNumber).padStart(2, '0')}`,
            quantity: 1,
            expiry_date: '2027-09-05'
        }]
    }
})

const SAMPLE_SALES_HISTORY_ATLAS_STANDARD_SALE: Sale = {
    id: 'sales-history-atlas-standard-sample',
    workspace_id: 'sample-workspace',
    cashier_id: 'sample-cashier',
    cashier_name: 'Demo Cashier',
    sequenceId: 636,
    total_amount: 465000,
    original_total_amount: 465000,
    returned_amount: 0,
    return_status: 'none',
    settlement_currency: 'iqd',
    created_at: '2026-09-05T09:30:00.000Z',
    origin: 'pos',
    payment_method: 'cash',
    notes: 'This is a sample sale note.',
    items: SAMPLE_SALES_HISTORY_ATLAS_STANDARD_ITEMS
}

const SAMPLE_SALES_HISTORY_ATLAS_STANDARD_RETURN_SALE: Sale = {
    ...SAMPLE_SALES_HISTORY_ATLAS_STANDARD_SALE,
    id: 'sales-history-atlas-standard-return-sample',
    sequenceId: 637,
    returned_amount: 465000,
    return_status: 'full',
    is_returned: true,
    returned_at: '2026-09-05T10:30:00.000Z',
    items: SAMPLE_SALES_HISTORY_ATLAS_STANDARD_SALE.items?.map((item) => ({
        ...item,
        id: item.id.replace('sales-history-atlas-standard-item', 'sales-history-atlas-standard-return-item'),
        sale_id: 'sales-history-atlas-standard-return-sample',
        returned_quantity: item.quantity,
        is_returned: true,
        returned_at: '2026-09-05T10:30:00.000Z'
    }))
}

const SAMPLE_PARTNER_DETAILS_DATA: PartnerDetailsPrintData = {
    partner: {
        partnerName: 'Sample Business Partner',
        role: 'both',
        phone: '+964 750 000 0000',
        address: 'Business District',
        city: 'Erbil',
        defaultCurrency: 'usd',
        createdAt: new Date().toISOString(),
        notes: 'Partner notes appear here.'
    },
    period: {
        type: 'allTime'
    },
    generatedAt: new Date().toISOString(),
    loanSummary: {
        remainingReceivable: 2500,
        remainingPayable: 1200,
        paymentsReceived: 8000,
        paymentsMade: 3200
    },
    metrics: {
        moneyIn: 42000,
        moneyOut: 18500
    },
    relationshipSummary: {
        receivable: 2500,
        payable: 1200
    },
    providedByYou: [
        {
            id: 'sample-sales-order',
            source: 'sales_order',
            reference: 'SO-00042',
            displayDate: new Date().toISOString(),
            status: 'completed',
            statusLabel: 'Completed',
            summary: 'Sample product order',
            originalAmount: 12000,
            paidAmount: 12000,
            remainingAmount: 0,
            currency: 'usd'
        }
    ],
    providedByPartner: [
        {
            id: 'sample-loan',
            source: 'loan',
            reference: 'LN-00007',
            displayDate: new Date().toISOString(),
            status: 'active',
            statusLabel: 'Active',
            summary: 'Installment loan',
            originalAmount: 5000,
            paidAmount: 2500,
            remainingAmount: 2500,
            currency: 'usd'
        }
    ],
    salesOrders: [
        {
            id: 'sample-sales-order',
            source: 'sales_order',
            reference: 'SO-00042',
            displayDate: new Date().toISOString(),
            status: 'completed',
            statusLabel: 'Completed',
            summary: 'Sample product order',
            originalAmount: 12000,
            paidAmount: 12000,
            remainingAmount: 0,
            currency: 'usd'
        }
    ],
    purchaseOrders: [
        {
            id: 'sample-purchase-order',
            source: 'purchase_order',
            reference: 'PO-00019',
            displayDate: new Date().toISOString(),
            status: 'received',
            statusLabel: 'Received',
            summary: 'Sample supply order',
            originalAmount: 7200,
            paidAmount: 3000,
            remainingAmount: 4200,
            currency: 'usd'
        }
    ],
    topProducts: [
        {
            id: 'sample-product',
            name: 'Sample Product',
            quantity: 48,
            amount: 24000
        }
    ]
}

const SAMPLE_ORDER_DATA: SalesOrder = {
    id: 'sample-sales-order',
    workspaceId: 'sample-workspace',
    isArchived: false,
    orderNumber: 'SO-00042',
    customerId: 'sample-customer',
    customerName: 'Sample Customer',
    items: [
        {
            id: 'sample-order-item',
            productId: 'sample-product',
            productName: 'Sample Product',
            productSku: 'SKU-0001',
            note: 'Sample line item note.',
            unit: 'pcs',
            quantity: 2,
            lineTotal: 200,
            originalCurrency: 'usd',
            originalUnitPrice: 100,
            convertedUnitPrice: 100,
            settlementCurrency: 'usd',
            costPrice: 70,
            convertedCostPrice: 70
        }
    ],
    subtotal: 200,
    discount: 10,
    tax: 9.5,
    total: 199.5,
    currency: 'usd',
    exchangeRate: null,
    exchangeRateSource: null,
    exchangeRateTimestamp: null,
    status: 'pending',
    expectedDeliveryDate: new Date().toISOString(),
    isPaid: false,
    paymentStatus: 'partial',
    paidAmount: 50,
    balanceAmount: 149.5,
    paymentMethod: 'cash',
    initialPaymentAmount: 0,
    linkedLoanId: null,
    isInstallmentBased: false,
    installmentCount: 0,
    shippingAddress: 'Business District, Erbil',
    notes: 'Order notes appear here.',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    syncStatus: 'synced',
    lastSyncedAt: null,
    version: 1,
    isDeleted: false
}

const SAMPLE_PURCHASE_ORDER_DATA: PurchaseOrder = {
    id: 'sample-purchase-order',
    workspaceId: 'sample-workspace',
    isArchived: false,
    orderNumber: 'PO-00019',
    supplierId: 'sample-supplier',
    supplierName: 'Sample Supplier',
    items: [
        {
            id: 'sample-purchase-order-item',
            productId: 'sample-purchase-product',
            productName: 'Sample Supply',
            productSku: 'SKU-0002',
            note: 'Sample purchase item note.',
            unit: 'box',
            quantity: 4,
            lineTotal: 320,
            originalCurrency: 'usd',
            originalUnitPrice: 80,
            convertedUnitPrice: 80,
            settlementCurrency: 'usd'
        }
    ],
    subtotal: 320,
    discount: 20,
    total: 308,
    currency: 'usd',
    orderAdjustments: [{
        id: 'sample-purchase-adjustment',
        type: 'addition',
        name: 'Freight',
        currency: 'usd',
        amount: 8,
        orderCurrency: 'usd',
        convertedAmount: 8,
        exchangeRate: 1,
        exchangeRateSource: 'native',
        exchangeRateTimestamp: new Date().toISOString(),
        exchangeRates: []
    }],
    exchangeRate: null,
    exchangeRateSource: null,
    exchangeRateTimestamp: null,
    status: 'received',
    isPaid: false,
    paymentStatus: 'partial',
    paidAmount: 100,
    balanceAmount: 208,
    paymentMethod: 'bank_transfer',
    initialPaymentAmount: 0,
    linkedLoanId: null,
    isInstallmentBased: false,
    installmentCount: 0,
    notes: 'Purchase order notes appear here.',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    syncStatus: 'synced',
    lastSyncedAt: null,
    version: 1,
    isDeleted: false
}

const SAMPLE_PARTNER_ORDER_ITEMS_DATA: PartnerOrderItemsPrintData = {
    partner: {
        partnerName: 'Sample Business Partner',
        phone: '+964 750 000 0000',
        address: 'Business District',
        city: 'Erbil'
    },
    period: { type: 'allTime' },
    generatedAt: new Date().toISOString(),
    balanceSummary: {
        receivable: [{ currency: 'usd', amount: 450 }],
        payable: [{ currency: 'usd', amount: 120 }]
    },
    salesOrders: [{
        ...SAMPLE_ORDER_DATA,
        orderAdjustments: [{
            id: 'sample-sales-adjustment',
            type: 'addition',
            name: 'Delivery',
            currency: 'usd',
            amount: 5,
            orderCurrency: 'usd',
            convertedAmount: 5,
            exchangeRate: 1,
            exchangeRateSource: 'native',
            exchangeRateTimestamp: new Date().toISOString(),
            exchangeRates: []
        }]
    }],
    purchaseOrders: [SAMPLE_PURCHASE_ORDER_DATA]
}

const PARTNER_DETAILS_FIELDS = [
    {
        key: PARTNER_DETAILS_TEMPLATE_FIELD_KEYS.showWhoOwesWhom,
        label: 'Show the "Who owes whom" section',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: PARTNER_DETAILS_TEMPLATE_FIELD_KEYS.showOrders,
        label: 'Show the orders',
        value: 'false',
        type: 'boolean' as const
    }
]

const PARTNER_ORDER_ITEMS_FIELDS = [
    {
        key: PARTNER_ORDER_ITEMS_TEMPLATE_FIELD_KEYS.showPaidAmount,
        label: 'Show paid amount in the order total row',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: PARTNER_ORDER_ITEMS_TEMPLATE_FIELD_KEYS.showRemainingAmount,
        label: 'Show remaining amount in the order total row',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: PARTNER_ORDER_ITEMS_TEMPLATE_FIELD_KEYS.showSettlementActivity,
        label: 'Show partner settlement activity',
        value: 'true',
        type: 'boolean' as const
    }
]

const ORDER_DETAILS_FIELDS = [
    {
        key: ORDER_DETAILS_TEMPLATE_FIELD_KEYS.hideUnit,
        label: 'Hide item units',
        value: 'false',
        type: 'boolean' as const
    },
    {
        key: ORDER_DETAILS_TEMPLATE_FIELD_KEYS.hideDiscount,
        label: 'Hide discounts',
        value: 'false',
        type: 'boolean' as const
    },
    {
        key: ORDER_DETAILS_TEMPLATE_FIELD_KEYS.showOrderAdjustments,
        label: 'Show order adjustments',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: ORDER_DETAILS_TEMPLATE_FIELD_KEYS.boldAllText,
        label: 'Bold all text',
        value: 'false',
        type: 'boolean' as const
    },
    {
        key: 'tableRowCount',
        label: 'Table row count',
        value: '10',
        type: 'number' as const
    },
    {
        key: ORDER_DETAILS_TEMPLATE_FIELD_KEYS.labelOpacity,
        label: 'Labels opacity',
        value: '50',
        type: 'number' as const
    }
]

const ATLAS_STANDARD_ORDER_FIELDS = [
    {
        key: ATLAS_STANDARD_ORDER_TEMPLATE_FIELD_KEYS.showOrderAdjustments,
        label: 'Show order adjustments',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: ATLAS_STANDARD_ORDER_TEMPLATE_FIELD_KEYS.headerDividerOffsetMm,
        label: 'printPreviewEditor.headerDividerPosition',
        value: String(ATLAS_STANDARD_HEADER_DIVIDER_OFFSET_MIN_MM),
        type: 'range' as const,
        min: ATLAS_STANDARD_HEADER_DIVIDER_OFFSET_MIN_MM,
        max: ATLAS_STANDARD_HEADER_DIVIDER_OFFSET_MAX_MM,
        step: 1,
        unit: ' mm'
    },
    {
        key: ATLAS_STANDARD_ORDER_TEMPLATE_FIELD_KEYS.showPrintFooter,
        label: 'printPreviewEditor.showAtlasStandardFooter',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: ATLAS_STANDARD_ORDER_TEMPLATE_FIELD_KEYS.enableTextPositionAnchor,
        label: 'printPreviewEditor.enableTextPositionAnchor',
        value: 'true',
        type: 'boolean' as const
    }
]

const ATLAS_STANDARD_PRINT_FOOTER_FIELDS = [{
    key: SALES_HISTORY_ATLAS_STANDARD_TEMPLATE_FIELD_KEYS.showPrintFooter,
    label: 'printPreviewEditor.showAtlasStandardFooter',
    value: 'true',
    type: 'boolean' as const
}]

const ORDER_RECEIPT_FIELDS = [
    {
        key: ORDER_RECEIPT_TEMPLATE_FIELD_KEYS.showExchangeRateSnapshots,
        label: 'Exchange rate source snapshot',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: ORDER_RECEIPT_TEMPLATE_FIELD_KEYS.showOriginalCurrencyPrice,
        label: 'Original currency price',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: ORDER_RECEIPT_TEMPLATE_FIELD_KEYS.hideUnit,
        label: 'Hide item units',
        value: 'false',
        type: 'boolean' as const
    },
    {
        key: ORDER_RECEIPT_TEMPLATE_FIELD_KEYS.hideDiscount,
        label: 'Hide discounts',
        value: 'false',
        type: 'boolean' as const
    },
    {
        key: ORDER_RECEIPT_TEMPLATE_FIELD_KEYS.showOrderAdjustments,
        label: 'Show order adjustments',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: ORDER_RECEIPT_TEMPLATE_FIELD_KEYS.showNotes,
        label: 'Show notes',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: ORDER_RECEIPT_TEMPLATE_FIELD_KEYS.showContacts,
        label: 'Show contacts',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: ORDER_RECEIPT_TEMPLATE_FIELD_KEYS.thankYou,
        label: 'Thank-you text',
        value: '',
        type: 'text' as const,
        placeholder: 'Thank you for your order!'
    },
    {
        key: ORDER_RECEIPT_TEMPLATE_FIELD_KEYS.keepRecord,
        label: 'Keep-record text',
        value: '',
        type: 'text' as const,
        placeholder: 'Please keep this receipt for your records.'
    },
    {
        key: ORDER_RECEIPT_TEMPLATE_FIELD_KEYS.labelOpacity,
        label: 'Labels opacity',
        value: '100',
        type: 'number' as const
    }
]

const SALES_HISTORY_MODERN_A4_FIELDS = [
    {
        key: 'hideUnit',
        label: 'Hide item units',
        value: 'false',
        type: 'boolean' as const
    },
    {
        key: 'hideDiscount',
        label: 'Hide discounts',
        value: 'false',
        type: 'boolean' as const
    }
]

const SALES_HISTORY_PROFESSIONAL_A4_FIELDS = [
    ...SALES_HISTORY_MODERN_A4_FIELDS,
    {
        key: 'showProductImages',
        label: 'Show product images',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: 'productImageSizeMm',
        label: 'Product image size',
        value: '5',
        type: 'range' as const,
        min: 5,
        max: 16,
        step: 0.5,
        unit: ' mm'
    },
    {
        key: 'showNotes',
        label: 'Show notes',
        value: 'false',
        type: 'boolean' as const
    },
    {
        key: 'tableRowCount',
        label: 'Table row count',
        value: String(PROFESSIONAL_A4_TABLE_ROW_COUNT),
        type: 'number' as const
    }
]

const SALES_HISTORY_RECEIPT_FIELDS = [
    {
        key: SALE_RECEIPT_TEMPLATE_FIELD_KEYS.showExchangeRateSnapshots,
        label: 'Exchange rate source snapshot',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: SALE_RECEIPT_TEMPLATE_FIELD_KEYS.showOriginalCurrencyPrice,
        label: 'Original currency price',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: SALE_RECEIPT_TEMPLATE_FIELD_KEYS.thankYou,
        label: 'Thank-you text',
        value: '',
        type: 'text' as const,
        placeholder: 'Thank you for shopping with us!'
    },
    {
        key: SALE_RECEIPT_TEMPLATE_FIELD_KEYS.keepRecord,
        label: 'Keep-record text',
        value: '',
        type: 'text' as const,
        placeholder: 'Please keep this receipt for your records.'
    },
    {
        key: SALE_RECEIPT_TEMPLATE_FIELD_KEYS.labelOpacity,
        label: 'Labels opacity',
        value: '100',
        type: 'number' as const
    },
    {
        key: SALE_RECEIPT_TEMPLATE_FIELD_KEYS.showNotes,
        label: 'customTemplates.fields.showNotes',
        value: 'false',
        type: 'boolean' as const
    },
    {
        key: SALE_RECEIPT_TEMPLATE_FIELD_KEYS.notesFontSize,
        label: 'customTemplates.fields.notesFontSize',
        value: '12',
        type: 'range' as const,
        min: 8,
        max: 24,
        step: 1,
        unit: ' px'
    }
]

const INSTANT_HISTORY_RECEIPT_FIELDS = [
    ...SALES_HISTORY_RECEIPT_FIELDS.filter((field) => (
        field.key !== SALE_RECEIPT_TEMPLATE_FIELD_KEYS.showNotes
        && field.key !== SALE_RECEIPT_TEMPLATE_FIELD_KEYS.notesFontSize
    )),
    {
        key: SALE_RECEIPT_TEMPLATE_FIELD_KEYS.showTableNumber,
        label: 'Show table number',
        value: 'true',
        type: 'boolean' as const
    },
    {
        key: SALE_RECEIPT_TEMPLATE_FIELD_KEYS.showNotes,
        label: 'customTemplates.fields.showNotes',
        value: 'true',
        type: 'boolean' as const
    }
]

const REAL_ESTATE_BUY_FIELD_PLACEHOLDERS = {
    sellerWitnessName: 'ناوی شاهیدی فرۆشیار بنووسە',
    sellerWitnessAddress: 'ناونیشانی شاهیدی فرۆشیار بنووسە',
    sellerWitnessPhone: 'ژمارەی تەلەفۆنی شاهیدی فرۆشیار بنووسە',
    sellerSignatureName: 'ناوی فرۆشیار بنووسە',
    sellerSignatureAddress: 'ناونیشانی فرۆشیار بنووسە',
    sellerSignaturePhone: 'ژمارەی تەلەفۆنی فرۆشیار بنووسە',
    buyerSignatureName: 'ناوی کڕیار بنووسە',
    buyerSignatureAddress: 'ناونیشانی کڕیار بنووسە',
    buyerSignaturePhone: 'ژمارەی تەلەفۆنی کڕیار بنووسە',
    buyerWitnessName: 'ناوی شاهیدی کڕیار بنووسە',
    buyerWitnessAddress: 'ناونیشانی شاهیدی کڕیار بنووسە',
    buyerWitnessPhone: 'ژمارەی تەلەفۆنی شاهیدی کڕیار بنووسە'
}

export const REAL_ESTATE_BUY_TRANSACTION_KEYS: TemplatePreviewDataKey[] = [
    { key: 'transactionNo', label: '', group: 'Deal' },
    { key: 'transactionType', label: '', group: 'Deal' },
    { key: 'status', label: '', group: 'Deal' },
    { key: 'location', label: '', group: 'Property' },
    { key: 'propertyType', label: '', group: 'Property' },
    { key: 'landAreaM2', label: '', group: 'Property' },
    { key: 'currency', label: '', group: 'Amounts' },
    { key: 'totalAmount', label: '', group: 'Amounts' },
    { key: 'paidAmount', label: '', group: 'Amounts' },
    { key: 'balanceAmount', label: '', group: 'Amounts' },
    { key: 'profitAmount', label: '', group: 'Amounts' },
    { key: 'buyerName', label: '', group: 'Buyer' },
    { key: 'buyerPhone', label: '', group: 'Buyer' },
    { key: 'buyerBusinessPartnerId', label: '', group: 'Buyer' },
    { key: 'buyerWitnessName', label: '', group: 'Buyer' },
    { key: 'buyerWitnessAddress', label: '', group: 'Buyer' },
    { key: 'buyerWitnessPhone', label: '', group: 'Buyer' },
    { key: 'sellerName', label: '', group: 'Seller' },
    { key: 'sellerPhone', label: '', group: 'Seller' },
    { key: 'sellerBusinessPartnerId', label: '', group: 'Seller' },
    { key: 'sellerWitnessName', label: '', group: 'Seller' },
    { key: 'sellerWitnessAddress', label: '', group: 'Seller' },
    { key: 'sellerWitnessPhone', label: '', group: 'Seller' },
    { key: 'isInstallmentBased', label: '', group: 'Installments' },
    { key: 'installmentCount', label: '', group: 'Installments' },
    { key: 'installmentFrequency', label: '', group: 'Installments' },
    { key: 'firstDueDate', label: '', group: 'Installments' },
    { key: 'nextDueDate', label: '', group: 'Installments' },
    { key: 'notes', label: '', group: 'Deal' },
    { key: 'createdAt', label: '', group: 'System' },
    { key: 'updatedAt', label: '', group: 'System' }
]

const REAL_ESTATE_BUY_FIELDS = [
    { key: 'receiptNumber', label: 'ژمارەی وصل', value: '3', type: 'text' as const },
    { key: 'sellerName', label: 'ناوی فرۆشیار', value: '', type: 'text' as const },
    { key: 'sellerPhone', label: 'پەیاسی فرۆشیار', value: 'ناسراوه', type: 'text' as const },
    { key: 'buyerName', label: 'ناوی کڕیار', value: '', type: 'text' as const },
    { key: 'buyerPhone', label: 'پەیاسی کڕیار', value: 'ناسراوه', type: 'text' as const },
    { key: 'contractRow1', label: 'Row 1', value: '', type: 'text' as const },
    { key: 'contractRow2', label: 'Row 2', value: '', type: 'text' as const },
    { key: 'contractRow3', label: 'Row 3', value: '', type: 'text' as const },
    { key: 'contractRow4', label: 'Row 4', value: '', type: 'text' as const },
    { key: 'contractRow5', label: 'Row 5', value: '', type: 'text' as const },
    { key: 'contractRow6', label: 'Row 6', value: '', type: 'text' as const },
    { key: 'contractRow7', label: 'Row 7', value: '', type: 'text' as const },
    { key: 'contractRow8', label: 'Row 8', value: '', type: 'text' as const },
    { key: 'contractRow9', label: 'Row 9', value: '', type: 'text' as const },
    { key: 'contractRow10', label: 'Row 10', value: '', type: 'text' as const },
    { key: 'contractRow11', label: 'Row 11', value: '', type: 'text' as const },
    { key: 'sellerWitnessName', label: 'شاهیدی فرۆشیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.sellerWitnessName },
    { key: 'sellerWitnessAddress', label: 'ناونیشانی شاهیدی فرۆشیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.sellerWitnessAddress },
    { key: 'sellerWitnessPhone', label: 'ژمارەی شاهیدی فرۆشیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.sellerWitnessPhone },
    { key: 'sellerSignatureName', label: 'واژۆی فرۆشیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.sellerSignatureName },
    { key: 'sellerSignatureAddress', label: 'ناونیشانی فرۆشیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.sellerSignatureAddress },
    { key: 'sellerSignaturePhone', label: 'ژمارەی فرۆشیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.sellerSignaturePhone },
    { key: 'buyerSignatureName', label: 'واژۆی کڕیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.buyerSignatureName },
    { key: 'buyerSignatureAddress', label: 'ناونیشانی کڕیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.buyerSignatureAddress },
    { key: 'buyerSignaturePhone', label: 'ژمارەی کڕیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.buyerSignaturePhone },
    { key: 'buyerWitnessName', label: 'شاهیدی کڕیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.buyerWitnessName },
    { key: 'buyerWitnessAddress', label: 'ناونیشانی شاهیدی کڕیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.buyerWitnessAddress },
    { key: 'buyerWitnessPhone', label: 'ژمارەی شاهیدی کڕیار', value: '', type: 'text' as const, placeholder: REAL_ESTATE_BUY_FIELD_PLACEHOLDERS.buyerWitnessPhone },
    { key: 'note', label: 'تێبینی', value: 'Note', type: 'text' as const }
]

const REAL_ESTATE_BUY_FIELD_TYPES = Object.fromEntries(
    REAL_ESTATE_BUY_FIELDS.map((field) => [field.key, field.type])
)

function createRealEstateFieldsForTransactionType(transactionType: RealEstateTransactionType) {
    const labels = getRealEstateNativeTemplateFieldLabels(transactionType)
    const placeholders = getRealEstateNativeFieldPlaceholders(transactionType)

    return REAL_ESTATE_BUY_FIELDS.map((field) => ({
        ...field,
        label: labels[field.key as keyof typeof labels] || field.label,
        placeholder: placeholders[field.key as keyof typeof placeholders] || field.placeholder
    }))
}

function createRealEstateDataKeysForTransactionType(transactionType: RealEstateTransactionType) {
    const labels = getRealEstateTemplateKeyLabels(transactionType)

    return REAL_ESTATE_BUY_TRANSACTION_KEYS.map((key) => ({
        ...key,
        label: labels[key.key as keyof typeof labels] || key.label,
        group: key.group === 'Buyer'
            ? labels.buyerGroup
            : key.group === 'Seller'
                ? labels.sellerGroup
                : key.group
    }))
}

function buildQrValue(
    workspaceId?: string,
    effectiveId?: string,
    features?: WorkspaceFeatures,
    format: 'a4' | 'receipt' = 'a4'
) {
    if (!features?.print_qr || !workspaceId || !effectiveId || isLocalWorkspaceMode(workspaceId)) {
        return null
    }

    const folder = format === 'receipt' ? 'receipts' : 'A4'
    return `https://asaas-r2-proxy.alanepic360.workers.dev/${workspaceId}/printed-invoices/${folder}/${effectiveId}.pdf`
}

function createRealEstateContractPreview(
    options: CustomTemplatePreviewOptions,
    moduleTypeKey = 'realEstate.Sell'
): TemplatePreview {
    const transactionType = getRealEstateTransactionTypeFromModuleTypeKey(moduleTypeKey)
    const fields = createRealEstateFieldsForTransactionType(transactionType)
    const dataKeys = createRealEstateDataKeysForTransactionType(transactionType)
    const fieldPlaceholders = getRealEstateNativeFieldPlaceholders(transactionType)

    return {
        fields,
        dataKeys,
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang: 'ku',
        createElement: (data, effectiveId, _printLangOverride, renderOptions) => (
            <RealEstateBuyPrintTemplate
                values={data}
                workspaceName={options.workspaceName}
                logoUrl={options.features?.logo_url}
                qrValue={buildQrValue(options.workspaceId, effectiveId, options.features)}
                workspaceFooterContacts={options.workspaceFooterContacts}
                editableFields={renderOptions?.editableFields}
                fieldTypes={REAL_ESTATE_BUY_FIELD_TYPES}
                fieldPlaceholders={fieldPlaceholders}
                transactionKeys={renderOptions?.dataKeys || dataKeys}
                tokenFieldTemplates={renderOptions?.tokenFieldTemplates}
                transactionType={transactionType}
                printLang={options.features?.print_lang}
                onFieldChange={renderOptions?.onFieldChange}
            />
        ),
        buildPdf: (element) => generateTemplatePdf({
            element,
            printLang: 'ku',
        })
    }
}

function createSalesHistoryModernA4Preview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const receiptData = options.receiptData || SAMPLE_RECEIPT_DATA
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: SALES_HISTORY_MODERN_A4_FIELDS,
        movableComponents: [
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.logo, label: 'Logo' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.workspaceName, label: 'Workspace Name' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.qrCode, label: 'QR Code' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.date, label: 'Date' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.time, label: 'Time' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.invoiceNumber, label: 'Invoice #' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.soldTo, label: 'Sold To' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.soldBy, label: 'Sold By' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.itemsTable, label: 'Table' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.terms, label: 'Terms & Conditions' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.exchangeRate, label: 'Exchange Rate' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.totalSummary, label: 'Total Summary' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.generatedBy, label: 'Generated By' },
            { key: MODERN_A4_MOVABLE_COMPONENT_KEYS.contacts, label: 'Contacts' }
        ],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (data, _effectiveId, _printLangOverride, renderOptions) => (
            <ModernA4InvoiceTemplate
                data={receiptData}
                features={options.features || {}}
                workspaceId={options.workspaceId}
                workspaceName={options.workspaceName ?? undefined}
                workspaceFooterContacts={renderOptions?.workspaceFooterContacts || options.workspaceFooterContacts}
                hideUnit={data.hideUnit === 'true'}
                hideDiscount={data.hideDiscount === 'true'}
                componentPositions={renderOptions?.componentPositions}
                editableComponents={renderOptions?.editableComponents}
                onComponentPositionChange={renderOptions?.onComponentPositionChange}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createSalesHistoryProfessionalA4Preview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const receiptData = options.receiptData || SAMPLE_RECEIPT_DATA
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: SALES_HISTORY_PROFESSIONAL_A4_FIELDS,
        supportsBackgroundEdit: true,
        movableComponents: [
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.logo, label: 'Logo' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.qrCode, label: 'QR Code' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.workspaceName, label: 'Workspace Name' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.title, label: 'Title' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.subtitle, label: 'Subtitle' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.customer, label: 'Customer' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.saleSummary, label: 'Sale Summary' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.created, label: 'Created' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.payment, label: 'Payment' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.itemsTable, label: 'Items Table' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.totals, label: 'Totals' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.terms, label: 'Terms & Conditions' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.exchangeRates, label: 'Exchange Rates' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.contacts, label: 'Contacts' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.generatedBy, label: 'Generated By' },
            { key: PROFESSIONAL_A4_MOVABLE_COMPONENT_KEYS.notes, label: 'Notes' }
        ],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (data, _effectiveId, _printLangOverride, renderOptions) => (
            <ProfessionalA4InvoiceTemplate
                data={receiptData}
                features={options.features || {}}
                workspaceId={options.workspaceId}
                workspaceName={options.workspaceName ?? undefined}
                workspaceFooterContacts={renderOptions?.workspaceFooterContacts || options.workspaceFooterContacts}
                hideUnit={data.hideUnit === 'true'}
                hideDiscount={data.hideDiscount === 'true'}
                showProductImages={data.showProductImages !== 'false'}
                productImageSizeMm={Number(data.productImageSizeMm) || 5}
                productImageUrls={options.productImageUrls}
                showNotes={data.showNotes === 'true'}
                tableRowCount={Number(data.tableRowCount) || PROFESSIONAL_A4_TABLE_ROW_COUNT}
                componentPositions={renderOptions?.componentPositions}
                hiddenFields={renderOptions?.hiddenFields}
                editableComponents={renderOptions?.editableComponents}
                onComponentPositionChange={renderOptions?.onComponentPositionChange}
                onHiddenFieldChange={renderOptions?.onHiddenFieldChange}
                background={renderOptions?.background}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createSalesHistoryAtlasStandardPreview(
    options: CustomTemplatePreviewOptions,
    printMode: 'sale' | 'return' = 'sale'
): TemplatePreview {
    const sale = options.sale || (printMode === 'return'
        ? SAMPLE_SALES_HISTORY_ATLAS_STANDARD_RETURN_SALE
        : SAMPLE_SALES_HISTORY_ATLAS_STANDARD_SALE)
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'
    const printVersion: OrderPrintVersion = printMode === 'return'
        ? 'returned'
        : options.salesHistoryPrintVersion || 'adjusted'

    return {
        fields: ATLAS_STANDARD_PRINT_FOOTER_FIELDS,
        reflowLowerPageText: true,
        supportsBackgroundEdit: true,
        movableComponents: [
            { key: SALES_HISTORY_ATLAS_STANDARD_MOVABLE_COMPONENT_KEYS.logo, label: 'Workspace Logo' },
            { key: SALES_HISTORY_ATLAS_STANDARD_MOVABLE_COMPONENT_KEYS.workspaceName, label: 'Workspace Name' }
        ],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (data, _effectiveId, printLangOverride, renderOptions) => (
            <SalesHistoryAtlasStandardInvoiceTemplate
                workspaceName={options.workspaceName}
                printLang={printLangOverride || fixedPrintLang}
                sale={sale}
                iqdPreference={options.features?.iqd_display_preference}
                logoUrl={options.features?.logo_url}
                workspaceFooterContacts={renderOptions?.workspaceFooterContacts || options.workspaceFooterContacts}
                printedBy={options.printedBy}
                productImageUrls={options.productImageUrls}
                componentPositions={renderOptions?.componentPositions}
                editableComponents={renderOptions?.editableComponents}
                onComponentPositionChange={renderOptions?.onComponentPositionChange}
                hiddenFields={renderOptions?.hiddenFields}
                onHiddenFieldChange={renderOptions?.onHiddenFieldChange}
                fieldOrders={renderOptions?.fieldOrders}
                onFieldOrderChange={renderOptions?.onFieldOrderChange}
                fieldLabelOverrides={renderOptions?.fieldLabelOverrides}
                onFieldLabelChange={renderOptions?.onFieldLabelChange}
                fieldDisplayModes={renderOptions?.fieldDisplayModes}
                onFieldDisplayModeChange={renderOptions?.onFieldDisplayModeChange}
                background={renderOptions?.background}
                templateFields={data}
                printVersion={printVersion}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createSalesHistoryReceiptPreview(options: CustomTemplatePreviewOptions, includeTableNumber = false): TemplatePreview {
    const receiptData = options.receiptData || (includeTableNumber
        ? { ...SAMPLE_RECEIPT_DATA, origin: 'instant_pos', table_number: '12' }
        : SAMPLE_RECEIPT_DATA)

    return {
        fields: includeTableNumber ? INSTANT_HISTORY_RECEIPT_FIELDS : SALES_HISTORY_RECEIPT_FIELDS,
        movableComponents: [
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.logo, label: 'Logo' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.workspaceName, label: 'Workspace Name' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.qrCode, label: 'QR Code' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.date, label: 'Date' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.saleId, label: 'Sale ID' },
            ...(includeTableNumber ? [{ key: RECEIPT_MOVABLE_COMPONENT_KEYS.tableNumber, label: 'Table Number' }] : []),
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.cashier, label: 'Cashier' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.paymentMethod, label: 'Payment Method' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.exchangeRateSnapshots, label: 'Exchange Rate Snapshots' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.itemsTable, label: 'Items Table' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.total, label: 'Total' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.notes, label: 'Notes' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.thankYou, label: 'Thank You' },
            { key: RECEIPT_MOVABLE_COMPONENT_KEYS.keepRecord, label: 'Keep Record' },
        ],
        page: { widthMm: 80, heightMm: 200 },
        createElement: (data, _effectiveId, _printLangOverride, renderOptions) => (
            <div className="mx-auto w-[80mm] bg-white text-black">
                <SaleReceiptBase
                    data={receiptData}
                    features={options.features || {}}
                    workspaceName={options.workspaceName || 'Atlas'}
                    workspaceId={options.workspaceId}
                    templateFields={data}
                    defaultShowNotes={includeTableNumber}
                    editableFields={renderOptions?.editableFields}
                    onTemplateFieldChange={renderOptions?.onFieldChange}
                    componentPositions={renderOptions?.componentPositions}
                    editableComponents={renderOptions?.editableComponents}
                    onComponentPositionChange={renderOptions?.onComponentPositionChange}
                />
            </div>
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'receipt',
            printLang: printLangOverride
        })
    }
}

function createPartnerDetailsPreview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const partnerDetailsData = options.partnerDetailsData || SAMPLE_PARTNER_DETAILS_DATA
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: PARTNER_DETAILS_FIELDS,
        movableComponents: [
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.logo, label: 'Workspace Logo' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.workspaceName, label: 'Workspace Name' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.printType, label: 'Print Type' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.printInfo, label: 'Print Information and Date Range' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.businessPartnerCard, label: 'Business Partner Card' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.financialSummary, label: 'Financial Summary' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.incomingCash, label: 'Incoming Cash' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.outgoingCash, label: 'Outgoing Cash' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.netFlow, label: 'Net Flow' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.whoOwesWhom, label: 'Who Owes Whom?' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.providedByYou, label: 'Provided by You Table' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.providedByPartner, label: 'Provided by Partner Table' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.topProducts, label: 'Top Products Table' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.notes, label: 'Notes' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.ordersHeader, label: 'Show the Orders Header' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.salesOrders, label: 'Sales Orders Table' },
            { key: PARTNER_DETAILS_MOVABLE_COMPONENT_KEYS.purchaseOrders, label: 'Purchases Table' }
        ],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (data, _effectiveId, printLangOverride, renderOptions) => (
            <PartnerDetailsPrintTemplate
                workspaceName={options.workspaceName}
                printLang={printLangOverride || fixedPrintLang}
                data={partnerDetailsData}
                iqdPreference={options.features?.iqd_display_preference}
                logoUrl={options.features?.logo_url}
                showWhoOwesWhom={data[PARTNER_DETAILS_TEMPLATE_FIELD_KEYS.showWhoOwesWhom] !== 'false'}
                showOrders={data[PARTNER_DETAILS_TEMPLATE_FIELD_KEYS.showOrders] === 'true'}
                componentPositions={renderOptions?.componentPositions}
                hiddenFields={renderOptions?.hiddenFields}
                editableComponents={renderOptions?.editableComponents}
                onComponentPositionChange={renderOptions?.onComponentPositionChange}
                onHiddenFieldChange={renderOptions?.onHiddenFieldChange}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createTravelBookingPreview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const travelBookingData = options.travelBookingData || SAMPLE_TRAVEL_BOOKING_DATA
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'
    const t = i18n.getFixedT(fixedPrintLang)

    return {
        fields: [
            {
                key: 'travelerSignatureTitle',
                label: 'travelTransportation.print.travelerSignatureTitleField',
                value: t('travelTransportation.print.travelerSignatureTitle'),
                type: 'text' as const
            },
            {
                key: 'agencyRepresentativeSignatureTitle',
                label: 'travelTransportation.print.agencyRepresentativeSignatureTitleField',
                value: t('travelTransportation.print.agencyRepresentativeSignatureTitle'),
                type: 'text' as const
            },
            {
                key: 'signatureNameLabel',
                label: 'travelTransportation.print.signatureNameLabelField',
                value: t('travelTransportation.print.signatureNameLabel'),
                type: 'text' as const
            },
            {
                key: 'signatureDateLabel',
                label: 'travelTransportation.print.signatureDateLabelField',
                value: t('travelTransportation.print.signatureDateLabel'),
                type: 'text' as const
            }
        ],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (data, _effectiveId, printLangOverride) => {
            const renderT = i18n.getFixedT(printLangOverride || fixedPrintLang)
            const resolveSignatureLabel = (key: string, translationKey: string) => {
                const value = data[key]
                const defaultValue = t(translationKey)
                return value === undefined || value === defaultValue ? renderT(translationKey) : value
            }

            return (
                <TravelBookingPrintTemplate
                    workspaceName={options.workspaceName}
                    printLang={printLangOverride || fixedPrintLang}
                    booking={travelBookingData.booking}
                    passengers={travelBookingData.passengers}
                    iqdPreference={options.features?.iqd_display_preference || 'IQD'}
                    logoUrl={options.features?.logo_url}
                    signatureLabels={{
                        traveler: resolveSignatureLabel('travelerSignatureTitle', 'travelTransportation.print.travelerSignatureTitle'),
                        agencyRepresentative: resolveSignatureLabel(
                            'agencyRepresentativeSignatureTitle',
                            'travelTransportation.print.agencyRepresentativeSignatureTitle'
                        ),
                        name: resolveSignatureLabel('signatureNameLabel', 'travelTransportation.print.signatureNameLabel'),
                        date: resolveSignatureLabel('signatureDateLabel', 'travelTransportation.print.signatureDateLabel')
                    }}
                />
            )
        },
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createPartnerOrderItemsPreview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const partnerOrderItemsData = options.partnerOrderItemsData || SAMPLE_PARTNER_ORDER_ITEMS_DATA
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: PARTNER_ORDER_ITEMS_FIELDS,
        movableComponents: [
            { key: PARTNER_ORDER_ITEMS_MOVABLE_COMPONENT_KEYS.workspaceName, label: 'Workspace Name' }
        ],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (data, _effectiveId, printLangOverride, renderOptions) => (
            <PartnerOrderItemsPrintTemplate
                workspaceName={options.workspaceName}
                workspaceDescription={options.features?.store_description}
                printLang={printLangOverride || fixedPrintLang}
                data={partnerOrderItemsData}
                iqdPreference={options.features?.iqd_display_preference}
                logoUrl={options.features?.logo_url}
                showPaidAmount={data[PARTNER_ORDER_ITEMS_TEMPLATE_FIELD_KEYS.showPaidAmount] !== 'false'}
                showRemainingAmount={data[PARTNER_ORDER_ITEMS_TEMPLATE_FIELD_KEYS.showRemainingAmount] !== 'false'}
                showSettlementActivity={data[PARTNER_ORDER_ITEMS_TEMPLATE_FIELD_KEYS.showSettlementActivity] !== 'false'}
                componentPositions={renderOptions?.componentPositions}
                editableComponents={renderOptions?.editableComponents}
                onComponentPositionChange={renderOptions?.onComponentPositionChange}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createPartnerAccountStatementPreview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const partnerAccountStatementData = options.partnerAccountStatementData || SAMPLE_PARTNER_ORDER_ITEMS_DATA
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: [],
        movableComponents: [],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (_data, _effectiveId, printLangOverride) => (
            <PartnerAccountStatementPrintTemplate
                workspaceName={options.workspaceName}
                workspaceDescription={options.features?.store_description}
                printLang={printLangOverride || fixedPrintLang}
                data={partnerAccountStatementData}
                iqdPreference={options.features?.iqd_display_preference}
                logoUrl={options.features?.logo_url}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createInventoryTransferBatchPreview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const sampleProductCount = 50
    const inventoryTransferBatchData = options.inventoryTransferBatchData || ({
        batch: {
            id: 'sample-transfer-batch',
            workspaceId: 'sample-workspace',
            transferNumber: 'TRF-00001',
            sourceWorkspaceId: 'sample-workspace',
            sourceWorkspaceName: 'Sample Workspace',
            sourceStorageId: 'sample-main-storage',
            sourceStorageName: 'Main Storage',
            destinationWorkspaceId: 'sample-workspace',
            destinationWorkspaceName: 'Sample Workspace',
            destinationStorageId: 'sample-reserve-storage',
            destinationStorageName: 'Reserve Storage',
            performedBy: null,
            transferredAt: '2026-10-01T10:30:00.000Z',
            status: 'completed',
            notes: 'Sample transfer',
            createdAt: '2026-10-01T10:30:00.000Z',
            updatedAt: '2026-10-01T10:30:00.000Z',
            version: 1,
            isDeleted: false,
            syncStatus: 'synced',
            lastSyncedAt: null,
        },
        productCount: sampleProductCount,
        performedByName: 'Sample User',
        sourceIsBranch: true,
        destinationIsBranch: true,
        products: Array.from({ length: sampleProductCount }, (_, index) => {
            const row = index + 1
            return {
                transactionId: `sample-transfer-row-${row}`,
                productId: `sample-product-${row}`,
                productName: `Product ${row}`,
                sku: `SKU-${String(row).padStart(3, '0')}`,
                quantity: row * 3,
                unit: 'pcs',
                batchAllocations: [],
            }
        }),
        printedAt: '2026-10-01T10:32:00.000Z',
    } satisfies InventoryTransferBatchPrintData)
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'
    const printT = i18n.getFixedT(fixedPrintLang)
    const tokenValues = getInventoryTransferBatchPrintTokenValues(
        inventoryTransferBatchData,
        options.workspaceName,
        (key, translationOptions) => printT(key, translationOptions),
    )
    const fixedKeys: Array<[string, string]> = [
        ['workspaceName', i18n.t('inventoryTransfer.batch.workspace', { defaultValue: 'Workspace' })],
        ['transferNumber', i18n.t('inventoryTransfer.batch.transferNumber', { defaultValue: 'Transfer Number' })],
        ['transferDate', i18n.t('inventoryTransfer.batch.date', { defaultValue: 'Transfer Date / Time' })],
        ['sourceWorkspace', i18n.t('inventoryTransfer.batch.fromWorkspace', { defaultValue: 'From Workspace' })],
        ['sourceStorage', i18n.t('inventoryTransfer.batch.fromStorage', { defaultValue: 'From Storage' })],
        ['destinationWorkspace', i18n.t('inventoryTransfer.batch.toWorkspace', { defaultValue: 'To Workspace' })],
        ['destinationStorage', i18n.t('inventoryTransfer.batch.toStorage', { defaultValue: 'To Storage' })],
        ['performedBy', i18n.t('inventoryTransfer.batch.performedBy', { defaultValue: 'Performed By' })],
        ['status', i18n.t('inventoryTransfer.batch.statusLabel', { defaultValue: 'Status' })],
        ['notes', i18n.t('inventoryTransfer.batch.notes', { defaultValue: 'Notes' })],
        ['productCount', i18n.t('inventoryTransfer.batch.productCount', { defaultValue: 'Number of Products' })],
        ['printedAt', i18n.t('inventoryTransfer.batch.printedAt', { defaultValue: 'Printed' })],
        ['sharedWorkspace', i18n.t(
            inventoryTransferBatchData.sourceIsBranch || inventoryTransferBatchData.destinationIsBranch
                ? 'inventoryTransfer.batch.branch'
                : 'inventoryTransfer.batch.workspace',
            { defaultValue: inventoryTransferBatchData.sourceIsBranch || inventoryTransferBatchData.destinationIsBranch ? 'Branch' : 'Workspace' },
        )],
    ]
    const productKeys = inventoryTransferBatchData.products.flatMap((_, index) => {
        const row = index + 1
        const label = i18n.t('inventoryTransfer.batch.productToken', { defaultValue: 'Product {{number}}', number: row })
        return [
            [`product${row}Name`, `${label} · ${i18n.t('inventoryTransfer.batch.product', { defaultValue: 'Product' })}`],
            [`product${row}Sku`, `${label} · SKU`],
            [`product${row}Quantity`, `${label} · ${i18n.t('inventoryTransfer.batch.quantity', { defaultValue: 'Quantity' })}`],
            [`product${row}Unit`, `${label} · ${i18n.t('inventoryTransfer.batch.unit', { defaultValue: 'Unit' })}`],
            [`product${row}Batch`, `${label} · ${i18n.t('inventoryTransfer.batch.batchLot', { defaultValue: 'Batch / Lot' })}`],
        ] as Array<[string, string]>
    })
    const dataKeys: TemplatePreview['dataKeys'] = [...fixedKeys, ...productKeys].map(([key, label]) => ({
        key,
        label,
        token: `{{${key}}}`,
        group: key.startsWith('product') ? i18n.t('inventoryTransfer.batch.products', { defaultValue: 'Products' })
            : i18n.t('inventoryTransfer.batch.template', { defaultValue: 'Inventory Transfer Batch' }),
    }))

    return {
        fields: [],
        dataKeys,
        movableComponents: [],
        supportsBackgroundEdit: true,
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        resolveLayoutText: (text) => text.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (token, key: string) => tokenValues[key] ?? token),
        createElement: (_values, _effectiveId, printLangOverride) => (
            <InventoryTransferBatchPrintTemplate
                data={inventoryTransferBatchData}
                workspaceName={options.workspaceName}
                workspaceDescription={options.features?.store_description}
                logoUrl={options.features?.logo_url}
                printLang={printLangOverride || fixedPrintLang}
                sourceIsBranch={inventoryTransferBatchData.sourceIsBranch}
                destinationIsBranch={inventoryTransferBatchData.destinationIsBranch}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang,
        }),
    }
}

function createPartnerProductMovementsPreview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const partnerProductMovementsData = options.partnerProductMovementsData || {
        statement: { entries: [{ id: 'sample-product-movement', date: '2026-09-01T10:00:00Z', productId: 'sample-product', item: 'Product A', unit: 'Box', quantity: 5,
            direction: 'sold', kind: 'sale', note: null, currency: 'usd', commissionPerProduct: 2, totalProductCommission: 10,
            references: [{ label: 'SO-2026-0006 - SO-2026-0003', path: '/orders/sample' }] }],
            quantityTotals: [{ direction: 'sold', unit: 'Box', quantity: 5 }], commissionTotals: [{ currency: 'usd', amount: 10 }], undatedCount: 0, hasCommission: true },
        period: { type: 'allTime' }, partner: { partnerName: 'Sample Partner' }, generatedAt: '2026-09-01T10:00:00Z'
    } satisfies PartnerProductMovementsPrintData
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: [],
        movableComponents: [],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (_data, _effectiveId, printLangOverride) => (
            <PartnerProductMovementsPrintTemplate
                workspaceName={options.workspaceName}
                workspaceDescription={options.features?.store_description}
                printLang={printLangOverride || fixedPrintLang}
                data={partnerProductMovementsData}
                iqdPreference={options.features?.iqd_display_preference}
                logoUrl={options.features?.logo_url}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createSalesOrdersProductsReportPreview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const data = options.salesOrdersProductsReportData || {
        rows: [{ key: 'sample-product-pcs', item: 'Product A', quantity: 5, unit: 'pcs' }],
        unitTotals: [{ unit: 'pcs', quantity: 5 }],
        generatedAt: '2026-09-01T10:00:00Z'
    } satisfies SalesOrdersProductsReportData
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: [],
        movableComponents: [],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (_values, _effectiveId, printLangOverride) => (
            <SalesOrdersProductsReportPrintTemplate
                workspaceName={options.workspaceName}
                printLang={printLangOverride || fixedPrintLang}
                data={data}
                logoUrl={options.features?.logo_url}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createLoanAccountStatementPreview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const loanAccountStatementData = options.loanAccountStatementData || {
        partner: { partnerName: 'Sample Partner', phone: '', address: '' },
        loan: { id: 'sample-loan', loanNo: 'LOAN-001', direction: 'lent' as const, settlementCurrency: 'iqd' as const },
        selectedPayment: { id: 'sample-payment', amount: 200000, paymentMethod: 'cash' as const, paidAt: '2026-08-28T10:00:00.000Z', note: '' },
        currency: 'iqd' as const,
        previous: { debit: 1000000, credit: 300000, balance: 700000, entryCount: 5 },
        repayment: { debit: 0, credit: 200000, balance: 500000, date: '2026-08-28T10:00:00.000Z', reference: 'LOAN-001' },
        totals: { debit: 1000000, credit: 500000, balance: 500000 },
        generatedAt: '2026-08-28T10:00:00.000Z'
    } satisfies LoanAccountStatementPrintData
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: [],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (_data, _effectiveId, printLangOverride) => (
            <LoanAccountStatementPrintTemplate
                workspaceName={options.workspaceName}
                printLang={printLangOverride || fixedPrintLang}
                data={loanAccountStatementData}
                iqdPreference={options.features?.iqd_display_preference}
                logoUrl={options.features?.logo_url}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

const SAMPLE_POSTAL_ACCOUNT_STATEMENT_DATA: PostalStatementPrintData = {
    organization: {
        id: 'sample-postal-organization',
        workspace_id: 'sample-workspace',
        name: 'Sample Merchant',
        phone: '07501234567',
        code: 'POST-0001',
        leader_id: null
    },
    entries: [{
        id: 'sample-postal-statement-entry',
        kind: 'delivery_accrual',
        created_at: '2026-10-19T12:04:00.000Z',
        shipment_id: 'sample-postal-shipment',
        shipment_number: 7,
        shipment_created_at: '2026-10-19T10:00:00.000Z',
        recipient_name: 'Sample Recipient',
        primary_phone: '07701234567',
        shipment_state: 'delivered',
        signed_amount: '170000',
        debit: '0',
        credit: '170000',
        balance: '170000',
        payment_transaction_id: null,
        payment_direction: null,
        payment_method: null,
        account_name_snapshot: null,
        notes: null,
        shipment: {
            qr_id: '00000000-0000-4000-8000-000000000007',
            governorate: 'baghdad',
            area: 'baghdad-centre',
            address: 'Sample destination address',
            cod_amount: '170000',
            delivery_fee: '5000',
            pieces: 2
        }
    }],
    total: 1,
    shipment_counts: { total: 1, baghdad: 1, provinces: 0 },
    summary: {
        opening_balance: '0', debit_total: '0', credit_total: '170000', closing_balance: '170000',
        collections: '0', settlements: '0', delivery_fees: '5000', cod_amount_total: '170000',
        delivery_fee_total: '5000', current_due_to: '170000',
        current_due_from: '0', recipient_due: '170000', recipient_refund_due: '0', missing_tariffs: 0
    },
    search: '',
    kind: 'all',
    generated_at: '2026-10-19T12:04:00.000Z'
}

const SAMPLE_POSTAL_BRANCH_EXPENSE_DATA: PostalBranchExpensePrintData = {
    branch: { id: 'sample-postal-branch', name: 'Sample Distribution Branch', governorate: 'baghdad', address: null },
    entries: [{
        id: 'sample-postal-branch-expense', workspace_id: 'sample-workspace', shipment_id: 'sample-postal-shipment',
        branch_id: 'sample-postal-branch', branch_name: 'Sample Distribution Branch', organization_name: 'Sample Merchant',
        payee: 'Sample Distributor', governorate: 'basra', area: 'al-zubair', amount: 5000, paid: 2000,
        received: 0, amount_due: -2000, payable_due: 0, receivable_due: 2000,
        shipment_number: SAMPLE_POSTAL_SHIPMENT.shipment_number, shipment_created_at: SAMPLE_POSTAL_SHIPMENT.created_at,
        created_at: SAMPLE_POSTAL_SHIPMENT.created_at, updated_at: SAMPLE_POSTAL_SHIPMENT.updated_at,
        qr_id: SAMPLE_POSTAL_SHIPMENT.qr_id, delivery_fee: SAMPLE_POSTAL_SHIPMENT.delivery_fee ?? null,
    }],
    amount: 5000n,
    deliveryFee: 5000n,
    paid: 2000n,
    received: 0n,
    payableDue: 0n,
    receivableDue: 2000n,
    generatedAt: SAMPLE_POSTAL_SHIPMENT.created_at,
}

function createPostalAccountStatementPreview(
    target: CustomTemplateTarget,
    options: CustomTemplatePreviewOptions
): TemplatePreview {
    const isBranchExpense = target.moduleTypeKey === POSTAL_BRANCH_EXPENSE_STATEMENT_TEMPLATE_KEY
    const configuredLanguage = options.printLang
        || (options.features?.print_lang && options.features.print_lang !== 'auto'
            ? options.features.print_lang
            : i18n.language)
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = configuredLanguage.startsWith('ar')
        ? 'ar'
        : configuredLanguage.startsWith('ku')
            ? 'ku'
            : 'en'
    const defaultLayout: CustomTemplateLayout = options.postalAccountStatementLayout || {
        version: 1,
        label: target.typeLabel,
        moduleTypeKey: target.moduleTypeKey,
        nativeTemplateKey: target.nativeTemplateKey,
        page: target.page || postalStatementPrintSize,
        fields: {},
        fieldOrders: {},
        fieldLabelOverrides: {},
        annotations: [],
        texts: [],
        images: [],
        shapes: [],
        updatedAt: new Date().toISOString()
    }

    return {
        fields: [],
        visibilityFields: isBranchExpense ? POSTAL_BRANCH_EXPENSE_VISIBILITY_FIELDS : POSTAL_ACCOUNT_STATEMENT_VISIBILITY_FIELDS,
        visibilityFieldsTitle: 'postal.statement.printColumns',
        movableComponents: [],
        page: target.page,
        fixedPrintLang,
        createElement: (_values, _effectiveId, printLangOverride, renderOptions) => {
            const props = {
                workspaceName: options.workspaceName,
                printLang: printLangOverride || fixedPrintLang,
                logoUrl: options.features?.logo_url,
                locationCatalog: options.postalLocationCatalog,
                hiddenFields: renderOptions?.hiddenFields,
            }
            return isBranchExpense
                ? <BranchExpenseStatementPrintTemplate data={options.postalBranchExpenseStatementData || SAMPLE_POSTAL_BRANCH_EXPENSE_DATA} {...props} />
                : <PostalAccountStatementPrintTemplate data={options.postalAccountStatementData || SAMPLE_POSTAL_ACCOUNT_STATEMENT_DATA} {...props} />
        },
        buildPdf: (_element, printLangOverride) => buildCustomTemplateLayoutPdf({
            target,
            layout: defaultLayout,
            values: {},
            options: { ...options, printLang: printLangOverride || fixedPrintLang },
            fieldMode: 'layoutOverrides'
        })
    }
}

function createOrderDetailsPreview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const order = options.order || SAMPLE_ORDER_DATA
    const kind = options.orderKind || 'sales'
    const counterpartyPhone = options.counterpartyPhone || (order === SAMPLE_ORDER_DATA ? '+964 750 000 0000' : '')
    const counterpartyAddress = options.counterpartyAddress || (order === SAMPLE_ORDER_DATA ? 'Business District, Erbil' : '')
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: ORDER_DETAILS_FIELDS,
        movableComponents: [
            {
                key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.customer,
                label: kind === 'sales' ? 'Customer' : 'Supplier'
            },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.commercials, label: 'Commercials' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.created, label: 'Created' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.expectedDelivery, label: 'Expected Delivery' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.orderItems, label: 'Order Items and Table' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.totals, label: 'Subtotal, Discount, Tax and Total' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.logo, label: 'Logo' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.qrCode, label: 'QR Code' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.workspaceName, label: 'Workspace Name' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.title, label: 'Title' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.subtitle, label: 'Subtitle' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.contacts, label: 'Contacts' },
            { key: ORDER_DETAILS_MOVABLE_COMPONENT_KEYS.notes, label: 'Notes' }
        ],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        createElement: (data, effectiveId, printLangOverride, renderOptions) => (
            <OrderDetailsPrintTemplate
                workspaceName={options.workspaceName}
                printLang={printLangOverride || fixedPrintLang}
                order={order}
                installments={options.orderInstallments || []}
                kind={kind}
                iqdPreference={options.features?.iqd_display_preference}
                logoUrl={options.features?.logo_url}
                qrValue={buildQrValue(options.workspaceId, effectiveId, options.features)}
                hideUnit={data[ORDER_DETAILS_TEMPLATE_FIELD_KEYS.hideUnit] === 'true'}
                productUnits={options.productUnits}
                hideDiscount={data[ORDER_DETAILS_TEMPLATE_FIELD_KEYS.hideDiscount] === 'true'}
                templateFields={data}
                counterpartyPhone={counterpartyPhone}
                counterpartyAddress={counterpartyAddress}
                tableRowCount={Number(data.tableRowCount) || 10}
                componentPositions={renderOptions?.componentPositions}
                hiddenFields={renderOptions?.hiddenFields}
                editableComponents={renderOptions?.editableComponents}
                onComponentPositionChange={renderOptions?.onComponentPositionChange}
                onHiddenFieldChange={renderOptions?.onHiddenFieldChange}
                workspaceFooterContacts={renderOptions?.workspaceFooterContacts || options.workspaceFooterContacts}
                printVersion={options.orderPrintVersion}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createAtlasStandardOrderInvoicePreview(
    options: CustomTemplatePreviewOptions,
    printMode: 'order' | 'return' = 'order'
): TemplatePreview {
    const order = printMode === 'return' && options.orderKind !== 'sales'
        ? SAMPLE_ORDER_DATA
        : options.order || SAMPLE_ORDER_DATA
    const kind = printMode === 'return' ? 'sales' : options.orderKind || 'sales'
    const usesRealOrder = Boolean(options.order) && order === options.order
    const partnerId = order.businessPartnerId
        || (kind === 'sales' ? (order as SalesOrder).customerId : (order as PurchaseOrder).supplierId)
    // The Custom Templates page renders sample documents with the active
    // workspace. A sample must never trigger a real partner refresh or block
    // saving a layout; only an actual order print requires verified balances.
    const requiresFreshPartnerBalance = Boolean(usesRealOrder && options.workspaceId && partnerId)
    const partnerBalancePrintState = options.partnerBalancePrintState
        || createAtlasStandardPartnerBalancePrintState(requiresFreshPartnerBalance)
    const effectivePrintVersion: OrderPrintVersion = printMode === 'return'
        ? 'returned'
        : options.orderPrintVersion || 'adjusted'
    const returnPrintData = effectivePrintVersion === 'returned'
        ? options.orderReturnPrintData || createSampleSalesOrderReturnPrintData(order as SalesOrder)
        : undefined
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: printMode === 'order'
            ? ATLAS_STANDARD_ORDER_FIELDS
            : ATLAS_STANDARD_ORDER_FIELDS.filter((field) => field.key !== ATLAS_STANDARD_ORDER_TEMPLATE_FIELD_KEYS.showOrderAdjustments),
        supportsDevPreviewOrderRows: printMode === 'order',
        reflowLowerPageText: true,
        textFlowAnchorField: ATLAS_STANDARD_ORDER_TEMPLATE_FIELD_KEYS.enableTextPositionAnchor,
        supportsBackgroundEdit: true,
        movableComponents: [
            { key: ATLAS_STANDARD_ORDER_MOVABLE_COMPONENT_KEYS.logo, label: 'Workspace Logo' },
            { key: ATLAS_STANDARD_ORDER_MOVABLE_COMPONENT_KEYS.workspaceName, label: 'Workspace Name' }
        ],
        page: { widthMm: 210, heightMm: 297 },
        fixedPrintLang,
        requiresFreshPartnerBalance,
        partnerBalanceFieldKeys: ATLAS_STANDARD_ORDER_PARTNER_BALANCE_FIELD_KEYS,
        resetFreshPartnerBalance: () => resetAtlasStandardPartnerBalancePrintState(
            partnerBalancePrintState,
            requiresFreshPartnerBalance
        ),
        freshPartnerBalanceRequest: requiresFreshPartnerBalance && options.workspaceId && partnerId
            ? { workspaceId: options.workspaceId, partnerId, order }
            : undefined,
        onFreshPartnerBalanceStateChange: (status, balances, orderBalanceAtPosting, progress) => {
            partnerBalancePrintState.status = status
            partnerBalancePrintState.balances = balances
            partnerBalancePrintState.orderBalanceAtPosting = orderBalanceAtPosting
            partnerBalancePrintState.progress = progress
        },
        createElement: (data, _effectiveId, printLangOverride, renderOptions) => (
            <AtlasStandardOrderInvoiceTemplate
                workspaceName={options.workspaceName}
                printLang={printLangOverride || fixedPrintLang}
                order={order}
                installments={options.orderInstallments || []}
                kind={kind}
                iqdPreference={options.features?.iqd_display_preference}
                logoUrl={options.features?.logo_url}
                workspaceFooterContacts={renderOptions?.workspaceFooterContacts || options.workspaceFooterContacts}
                businessPartner={options.businessPartner}
                partnerAccountStatementBalances={options.partnerAccountStatementBalances}
                partnerBalancePrintState={partnerBalancePrintState}
                partnerBalanceProgress={renderOptions?.partnerBalanceProgress}
                printedBy={options.printedBy}
                productImageUrls={options.productImageUrls}
                componentPositions={renderOptions?.componentPositions}
                editableComponents={renderOptions?.editableComponents}
                onComponentPositionChange={renderOptions?.onComponentPositionChange}
                hiddenFields={renderOptions?.hiddenFields}
                onHiddenFieldChange={renderOptions?.onHiddenFieldChange}
                fieldOrders={renderOptions?.fieldOrders}
                onFieldOrderChange={renderOptions?.onFieldOrderChange}
                fieldLabelOverrides={renderOptions?.fieldLabelOverrides}
                onFieldLabelChange={renderOptions?.onFieldLabelChange}
                fieldValueOverrides={renderOptions?.fieldValueOverrides}
                onFieldValueChange={renderOptions?.onFieldValueChange}
                fieldDisplayModes={renderOptions?.fieldDisplayModes}
                onFieldDisplayModeChange={renderOptions?.onFieldDisplayModeChange}
                background={renderOptions?.background}
                templateFields={data}
                returnPrintData={returnPrintData}
                printVersion={effectivePrintVersion}
                devPreviewAdditionalRows={renderOptions?.devPreviewAdditionalRows}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'a4',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

function createOrderReceiptPreview(options: CustomTemplatePreviewOptions): TemplatePreview {
    const order = options.order || SAMPLE_ORDER_DATA
    const kind = options.orderKind || 'sales'
    const counterpartyPhone = options.counterpartyPhone || (order === SAMPLE_ORDER_DATA ? '+964 750 000 0000' : '')
    const configuredPrintLang = options.features?.print_lang
    const printLang = options.printLang
        || (configuredPrintLang && configuredPrintLang !== 'auto' ? configuredPrintLang : 'en')
    const fixedPrintLang: TemplatePreview['fixedPrintLang'] = printLang.startsWith('ar')
        ? 'ar'
        : printLang.startsWith('ku')
            ? 'ku'
            : 'en'

    return {
        fields: ORDER_RECEIPT_FIELDS,
        movableComponents: [
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.logo, label: 'Logo' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.workspaceName, label: 'Workspace Name' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.qrCode, label: 'QR Code' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.orderMeta, label: 'Order Details' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.counterparty, label: kind === 'sales' ? 'Customer' : 'Supplier' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.payment, label: 'Payment' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.exchangeRateSnapshots, label: 'Exchange Rate Snapshots' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.itemsTable, label: 'Items Table' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.totals, label: 'Totals and Balance' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.notes, label: 'Notes' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.contacts, label: 'Contacts' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.thankYou, label: 'Thank You' },
            { key: ORDER_RECEIPT_MOVABLE_COMPONENT_KEYS.keepRecord, label: 'Keep Record' }
        ],
        page: { widthMm: 80, heightMm: 200 },
        fixedPrintLang,
        createElement: (data, effectiveId, printLangOverride, renderOptions) => (
            <OrderReceiptPrintTemplate
                workspaceName={options.workspaceName}
                printLang={printLangOverride || fixedPrintLang}
                order={order}
                installments={options.orderInstallments || []}
                kind={kind}
                iqdPreference={options.features?.iqd_display_preference}
                logoUrl={options.features?.logo_url}
                qrValue={buildQrValue(options.workspaceId, effectiveId, options.features, 'receipt')}
                productUnits={options.productUnits}
                counterpartyPhone={counterpartyPhone}
                workspaceFooterContacts={renderOptions?.workspaceFooterContacts || options.workspaceFooterContacts}
                templateFields={data}
                editableFields={renderOptions?.editableFields}
                onTemplateFieldChange={renderOptions?.onFieldChange}
                componentPositions={renderOptions?.componentPositions}
                editableComponents={renderOptions?.editableComponents}
                onComponentPositionChange={renderOptions?.onComponentPositionChange}
                printVersion={options.orderPrintVersion}
            />
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({
            element,
            format: 'receipt',
            printLang: printLangOverride || fixedPrintLang
        })
    }
}

export function createCustomTemplatePreview(
    target: CustomTemplateTarget,
    options: CustomTemplatePreviewOptions = {}
): TemplatePreview {
    if (target.moduleTypeKey === POSTAL_SHIPMENT_LABEL_TEMPLATE_KEY
        || target.moduleTypeKey === POSTAL_SMALL_SHIPMENT_LABEL_TEMPLATE_KEY
        || target.moduleTypeKey === POSTAL_EMPTY_SHIPMENT_LABEL_TEMPLATE_KEY
        || target.moduleTypeKey === POSTAL_SMALL_SHIPMENT_QR_LABEL_TEMPLATE_KEY) {
        const configuredLanguage = options.printLang
            || (options.features?.print_lang && options.features.print_lang !== 'auto'
                ? options.features.print_lang
                : i18n.language)
        const fixedPrintLang: TemplatePreview['fixedPrintLang'] = configuredLanguage.startsWith('ar')
            ? 'ar'
            : configuredLanguage.startsWith('ku')
                ? 'ku'
                : 'en'
        const isSmallLabel = target.moduleTypeKey === POSTAL_SMALL_SHIPMENT_LABEL_TEMPLATE_KEY
        const isEmptyShipmentLabel = target.moduleTypeKey === POSTAL_EMPTY_SHIPMENT_LABEL_TEMPLATE_KEY
        const isQrOnlyLabel = target.moduleTypeKey === POSTAL_SMALL_SHIPMENT_QR_LABEL_TEMPLATE_KEY

        return {
            fields: isSmallLabel || isEmptyShipmentLabel || isQrOnlyLabel ? [] : [{
                key: 'note',
                label: i18n.t('postal.notes', { defaultValue: 'Notes' }),
                value: '',
                type: 'text'
            }],
            page: target.page,
            bulkPageIds: options.postalQrBatchLabel ? options.postalQrIds : undefined,
            fixedPrintLang,
            measurementRoundingToleranceMm: 0.5,
            createElement: (fields, effectiveId) => {
                const shipment = options.postalShipment || SAMPLE_POSTAL_SHIPMENT
                const workspaceName = options.workspaceName || 'Atlas'

                if (isEmptyShipmentLabel) {
                    return (
                        <EmptyShipmentLabel
                            qrId={options.postalQrId || effectiveId || shipment.qr_id}
                            workspaceName={workspaceName}
                            organizationPhoneNumber={options.postalOrganizationPhoneNumber}
                        />
                    )
                }

                if (isQrOnlyLabel) {
                    return <EmptyShipmentQrLabel qrId={options.postalQrId || effectiveId || shipment.qr_id} />
                }

                return isSmallLabel ? (
                    <SmallShipmentLabel shipment={shipment} workspaceName={workspaceName} locationCatalog={options.postalLocationCatalog} />
                ) : (
                    <ShipmentLabel
                        shipment={shipment}
                        organizationName={options.postalOrganizationName || i18n.t('postal.title', { defaultValue: 'Post Service' })}
                        organizationPhoneNumber={options.postalOrganizationPhoneNumber}
                        workspaceName={workspaceName}
                        note={fields.note || ''}
                        locationCatalog={options.postalLocationCatalog}
                    />
                )
            },
            buildPdf: (element, printLangOverride) => {
                if (!target.page) {
                    return Promise.reject(new Error('The shipment label size is unavailable.'))
                }
                return generateTemplatePdf({
                    element,
                    format: 'label',
                    pageSizeMm: target.page,
                    printLang: printLangOverride || fixedPrintLang
                })
            }
        }
    }

    if (target.moduleTypeKey === POSTAL_ACCOUNT_STATEMENT_TEMPLATE_KEY || target.moduleTypeKey === POSTAL_BRANCH_EXPENSE_STATEMENT_TEMPLATE_KEY) {
        return createPostalAccountStatementPreview(target, options)
    }

    if (target.moduleTypeKey === LABEL_PRINT_TEMPLATE_KEY) {
        const configuredLanguage = options.printLang
            || (options.features?.print_lang && options.features.print_lang !== 'auto'
                ? options.features.print_lang
                : 'en')
        const fixedPrintLang: TemplatePreview['fixedPrintLang'] = configuredLanguage.startsWith('ar')
            ? 'ar'
            : configuredLanguage.startsWith('ku')
                ? 'ku'
                : 'en'

        return {
            fields: [],
            page: options.labelPageSizeMm,
            fixedPrintLang,
            createElement: () => <LabelPrintTemplate label={options.barcodeLabel} />,
            buildPdf: (element, printLangOverride) => {
                if (!options.labelPageSizeMm) {
                    return Promise.reject(new Error('Enter the label width and height before printing.'))
                }
                return generateTemplatePdf({
                    element,
                    format: 'label',
                    pageSizeMm: options.labelPageSizeMm,
                    printLang: printLangOverride || fixedPrintLang
                })
            }
        }
    }

    if (target.moduleTypeKey === SALES_HISTORY_RECEIPT_TEMPLATE_KEY) {
        return createSalesHistoryReceiptPreview(options)
    }

    if (target.moduleTypeKey === INSTANT_HISTORY_RECEIPT_TEMPLATE_KEY) {
        return createSalesHistoryReceiptPreview(options, true)
    }

    if (target.moduleTypeKey === SALES_HISTORY_MODERN_A4_TEMPLATE_KEY) {
        return createSalesHistoryModernA4Preview(options)
    }

    if (target.moduleTypeKey === SALES_HISTORY_PROFESSIONAL_A4_TEMPLATE_KEY) {
        return createSalesHistoryProfessionalA4Preview(options)
    }

    if (target.moduleTypeKey === SALES_HISTORY_ATLAS_STANDARD_TEMPLATE_KEY) {
        return createSalesHistoryAtlasStandardPreview(options)
    }

    if (target.moduleTypeKey === SALES_HISTORY_ATLAS_STANDARD_RETURN_TEMPLATE_KEY) {
        return createSalesHistoryAtlasStandardPreview(options, 'return')
    }

    if (target.moduleTypeKey === PARTNER_DETAILS_TEMPLATE_KEY) {
        return createPartnerDetailsPreview(options)
    }

    if (target.moduleTypeKey === TRAVEL_BOOKING_TEMPLATE_KEY) {
        return createTravelBookingPreview(options)
    }

    if (target.moduleTypeKey === PARTNER_ORDER_ITEMS_TEMPLATE_KEY) {
        return createPartnerOrderItemsPreview(options)
    }

    if (target.moduleTypeKey === PARTNER_ACCOUNT_STATEMENT_TEMPLATE_KEY) {
        return createPartnerAccountStatementPreview(options)
    }

    if (target.moduleTypeKey === INVENTORY_TRANSFER_BATCH_TEMPLATE_KEY) {
        return createInventoryTransferBatchPreview(options)
    }

    if (target.moduleTypeKey === PARTNER_PRODUCT_MOVEMENTS_TEMPLATE_KEY) {
        return createPartnerProductMovementsPreview(options)
    }

    if (target.moduleTypeKey === SALES_ORDERS_PRODUCTS_REPORT_TEMPLATE_KEY) {
        return createSalesOrdersProductsReportPreview(options)
    }

    if (target.moduleTypeKey === LOAN_ACCOUNT_STATEMENT_TEMPLATE_KEY) {
        return createLoanAccountStatementPreview(options)
    }

    if (target.moduleTypeKey === ORDER_ATLAS_STANDARD_TEMPLATE_KEY) {
        return createAtlasStandardOrderInvoicePreview(options)
    }

    if (target.moduleTypeKey === ORDER_ATLAS_STANDARD_RETURN_TEMPLATE_KEY) {
        return createAtlasStandardOrderInvoicePreview(options, 'return')
    }

    if (target.moduleTypeKey === ORDER_DETAILS_TEMPLATE_KEY) {
        return createOrderDetailsPreview(options)
    }

    if (target.moduleTypeKey === ORDER_RECEIPT_TEMPLATE_KEY) {
        return createOrderReceiptPreview(options)
    }

    if (REAL_ESTATE_CONTRACT_MODULE_TYPE_KEYS.has(target.moduleTypeKey)) {
        return createRealEstateContractPreview(options, target.moduleTypeKey)
    }

    return {
        fields: [],
        page: target.page,
        createElement: () => (
            <div
                className="mx-auto border border-slate-200 bg-white px-10 py-9 text-slate-950 shadow-sm"
                style={{ width: '210mm', minHeight: '297mm' }}
            >
                <div className="flex items-start justify-between border-b border-slate-200 pb-6">
                    <div>
                        <div className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                            {target.moduleLabel}
                        </div>
                        <h2 className="mt-2 text-2xl font-semibold">{target.typeLabel} Print Template</h2>
                    </div>
                    <div className="rounded border border-slate-200 px-3 py-2 text-xs font-medium text-slate-500">
                        {target.moduleTypeKey}
                    </div>
                </div>

                <div className="mt-16 rounded-md border border-dashed border-slate-300 bg-slate-50 px-6 py-8 text-center">
                    <p className="text-sm font-medium text-slate-800">Native template is not configured yet.</p>
                    <p className="mt-2 text-xs leading-5 text-slate-500">
                        Custom text, images, and annotations can be positioned here and saved as the workspace custom layout.
                    </p>
                </div>
            </div>
        ),
        buildPdf: (element, printLangOverride) => generateTemplatePdf({ element, printLang: printLangOverride })
    }
}

function nonBlankFields(fields: Record<string, string>) {
    return Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value.trim().length > 0)
    )
}

export function renderCustomTemplateLayoutElement({
    target,
    layout,
    values,
    options,
    effectiveId,
    fieldMode = 'nonBlankLayoutOverrides'
}: {
    target: CustomTemplateTarget
    layout: CustomTemplateLayout
    values: Record<string, string>
    options?: CustomTemplatePreviewOptions
    effectiveId?: string
    fieldMode?: 'nonBlankLayoutOverrides' | 'layoutOverrides'
}) {
    const preview = createCustomTemplatePreview(target, options)
    const fieldValues = {
        ...values,
        ...(fieldMode === 'layoutOverrides' ? layout.fields || {} : nonBlankFields(layout.fields || {}))
    }
    const isReceiptTemplate = target.printFormat === 'receipt'
    const isFixedLabelTemplate = target.printFormat === 'label'
    const pageHeight = isFixedLabelTemplate ? layout.page.heightMm : layout.page.heightMm || 297
    const layoutPageCount = isReceiptTemplate || isFixedLabelTemplate ? 1 : getCustomTemplateLayoutPageCount(layout)
    const layoutOverflowHeight = getCustomTemplateLayoutOverflowHeightMm(layout)
    const layoutHeight = isReceiptTemplate
        ? Math.max(1, layoutOverflowHeight)
        : isFixedLabelTemplate
            ? pageHeight
        : layoutPageCount * pageHeight

    return (
        <div
            data-custom-template-export-root=""
            data-template-layout-root=""
            className="relative mx-auto overflow-visible bg-white text-black"
            style={{
                width: `${isFixedLabelTemplate ? layout.page.widthMm : layout.page.widthMm || 210}mm`,
                height: isFixedLabelTemplate ? `${layoutHeight}mm` : undefined,
                minHeight: `${layoutHeight}mm`,
                overflow: isFixedLabelTemplate ? 'hidden' : 'visible'
            }}
        >
            <style
                dangerouslySetInnerHTML={{
                    __html: `
[data-custom-template-export-root] [data-order-print-page] {
    min-height: ${layoutHeight}mm !important;
    overflow: visible !important;
}
`
                }}
            />
            {Array.from({ length: layoutPageCount }).map((_, pageIndex) => (
                <div
                    key={`template-page-bg-${pageIndex}`}
                    className="absolute left-0 top-0 z-0 bg-white"
                    style={{
                        width: '100%',
                        height: `${isReceiptTemplate ? layoutHeight : pageHeight}mm`,
                        transform: `translateY(${isReceiptTemplate ? 0 : pageIndex * pageHeight}mm)`
                    }}
                />
            ))}
            <div className="relative" style={isFixedLabelTemplate ? { height: `${layoutHeight}mm` } : undefined}>
                {preview.createElement(fieldValues, effectiveId, preview.fixedPrintLang, {
                    tokenFieldTemplates: layout.fieldTokenTemplates,
                    componentPositions: layout.componentPositions,
                    hiddenFields: layout.hiddenFields,
                    fieldOrders: layout.fieldOrders,
                    fieldLabelOverrides: layout.fieldLabelOverrides,
                    fieldValueOverrides: layout.fieldValueOverrides,
                    fieldDisplayModes: layout.fieldDisplayModes,
                    background: layout.background
                })}
            </div>
            <CustomTemplateLayoutOverlay
                layout={layout}
                heightMm={isReceiptTemplate
                    ? layoutHeight
                    : isFixedLabelTemplate
                        ? pageHeight
                    : Math.max(layoutHeight, getCustomTemplateLayoutHeightMm(layout))}
                reflowLowerPageText={isTemplateTextFlowEnabled(preview, fieldValues)}
                resolveLayoutText={preview.resolveLayoutText}
            />
        </div>
    )
}

export async function buildCustomTemplateLayoutPdf({
    target,
    layout,
    values,
    options,
    effectiveId,
    barcodeLabels,
    postalQrIds,
    fieldMode = 'nonBlankLayoutOverrides',
    receiptQuality
}: {
    target: CustomTemplateTarget
    layout: CustomTemplateLayout
    values: Record<string, string>
    options?: CustomTemplatePreviewOptions
    effectiveId?: string
    barcodeLabels?: BarcodeLabelData[]
    postalQrIds?: string[]
    fieldMode?: 'nonBlankLayoutOverrides' | 'layoutOverrides'
    receiptQuality?: PosReceiptPrintQuality
}) {
    const preview = createCustomTemplatePreview(target, options)
    const printableLayout = fieldMode === 'layoutOverrides'
        ? layout
        : {
            ...layout,
            fields: nonBlankFields(layout.fields || {})
        }
    if (target.moduleTypeKey === POSTAL_ACCOUNT_STATEMENT_TEMPLATE_KEY || target.moduleTypeKey === POSTAL_BRANCH_EXPENSE_STATEMENT_TEMPLATE_KEY) {
        const statementData = options?.postalAccountStatementData || SAMPLE_POSTAL_ACCOUNT_STATEMENT_DATA
        const branchData = options?.postalBranchExpenseStatementData || SAMPLE_POSTAL_BRANCH_EXPENSE_DATA
        const statementPages = target.moduleTypeKey === POSTAL_BRANCH_EXPENSE_STATEMENT_TEMPLATE_KEY
            ? ('pageNumber' in branchData ? [branchData] : paginateBranchExpenseStatement(branchData))
                .map((page) => ({ ...options, postalBranchExpenseStatementData: page }))
            : ('pageNumber' in statementData ? [statementData] : paginatePostalStatementPrintData(statementData))
                .map((page) => ({ ...options, postalAccountStatementData: page }))
        const pageElements = statementPages.map((pageOptions) => renderCustomTemplateLayoutElement({
            target,
            layout: printableLayout,
            values,
            options: pageOptions,
            effectiveId,
            fieldMode
        }))
        return generateTemplatePdf({
            pages: pageElements,
            format: 'a4',
            printLang: preview.fixedPrintLang,
            pageSizeMm: printableLayout.page,
            receiptQuality
        })
    }
    const pages = target.printFormat === 'label' && postalQrIds?.length
        ? postalQrIds.map((postalQrId) => renderCustomTemplateLayoutElement({
            target,
            layout: printableLayout,
            values,
            options: { ...options, postalQrBatchLabel: true, postalQrId, labelPageSizeMm: printableLayout.page },
            effectiveId,
            fieldMode
        }))
        : target.printFormat === 'label' && barcodeLabels?.length
        ? barcodeLabels.map((barcodeLabel) => renderCustomTemplateLayoutElement({
            target,
            layout: printableLayout,
            values,
            options: { ...options, barcodeLabel, labelPageSizeMm: printableLayout.page },
            effectiveId,
            fieldMode
        }))
        : [renderCustomTemplateLayoutElement({
            target,
            layout: printableLayout,
            values,
            options: { ...options, labelPageSizeMm: target.printFormat === 'label' ? printableLayout.page : options?.labelPageSizeMm },
            effectiveId,
            fieldMode
        })]

    return generateTemplatePdf({
        pages,
        format: target.printFormat,
        printLang: preview.fixedPrintLang,
        pageSizeMm: target.printFormat === 'label' ? printableLayout.page : undefined,
        receiptQuality
    })
}
