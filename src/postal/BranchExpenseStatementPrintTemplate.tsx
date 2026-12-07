import { useTranslation } from 'react-i18next'
import type { PostalBranchExpensePrintData } from '@/local-db/postalInternalExpenses'
import { emptyPostalLocationCatalog, formatPostalShipmentId, locationLabel, type PostalLocationCatalog } from './domain'
import { ShipmentQr } from './ShipmentLabel'
import {
  paginatePostalStatementRows, PostalStatementPrintLayout, PostalStatementPrintTable,
  postalStatementCell as cell, postalStatementNumericCell as numericCell,
  type PostalStatementPrintPagination,
} from './PostalStatementPrintLayout'

const printColumns = [
  { key: 'row_number', label: '#', width: 3 },
  { key: 'receipt_number', label: 'postal.statement.receiptNumber', width: 10 },
  { key: 'organization', label: 'postal.organizationName', width: 10 },
  { key: 'payee', label: 'postal.internalExpense.payee', width: 11 },
  { key: 'destination', label: 'postal.destination', width: 11 },
  { key: 'expense_date', label: 'postal.internalExpense.expenseDate', width: 8 },
  { key: 'delivery_fee', label: 'postal.internalExpense.deliveryFee', width: 7 },
  { key: 'amount', label: 'postal.internalExpense.amount', width: 7 },
  { key: 'paid', label: 'postal.internalExpense.paid', width: 7 },
  { key: 'received', label: 'postal.internalExpense.received', width: 7 },
  { key: 'company_owes', label: 'postal.internalExpense.companyOwes', width: 9 },
  { key: 'payee_owes', label: 'postal.internalExpense.payeeOwes', width: 10 },
] as const

export const POSTAL_BRANCH_EXPENSE_VISIBILITY_FIELDS = printColumns.map(({ key, label }) => ({ key, label }))

export interface PostalBranchExpensePrintPageData extends PostalBranchExpensePrintData, PostalStatementPrintPagination {
  shipmentCount: number
  baghdadCount: number
}

export function paginateBranchExpenseStatement(data: PostalBranchExpensePrintData): PostalBranchExpensePrintPageData[] {
  const baghdadCount = data.entries.filter((entry) => entry.governorate === 'baghdad').length
  return paginatePostalStatementRows(data.entries).map(({ rows, ...page }) => ({
    ...data, ...page, entries: rows, shipmentCount: data.entries.length, baghdadCount,
  }))
}

type PrintProps = {
  workspaceName?: string | null
  printLang: string
  logoUrl?: string | null
  locationCatalog?: PostalLocationCatalog
  hiddenFields?: Record<string, boolean>
}

function BranchExpenseStatementPrintPage({
  data, workspaceName, printLang, logoUrl, locationCatalog = emptyPostalLocationCatalog, hiddenFields = {},
}: PrintProps & { data: PostalBranchExpensePrintPageData }) {
  const { i18n } = useTranslation()
  const t = i18n.getFixedT(printLang)
  const number = new Intl.NumberFormat(printLang)
  const date = (value: string | number) => new Date(value).toLocaleDateString(printLang)
  const periodLabel = data.start || data.end
    ? `${data.start ? date(data.start) : '…'} - ${data.end ? date(Date.parse(data.end) - 1) : '…'}`
    : t('postal.statement.allDates')
  const currency = t('postal.iqd')
  const totals = {
    amount: data.amount,
    delivery_fee: data.deliveryFee,
    paid: data.paid,
    received: data.received,
    company_owes: data.payableDue,
    payee_owes: data.receivableDue,
  }
  const visibleColumns = printColumns.filter((column) => !hiddenFields[column.key])

  const renderCell = (key: typeof printColumns[number]['key'], entry: PostalBranchExpensePrintData['entries'][number], index: number) => {
    switch (key) {
      case 'row_number':
        return <td key={key} className={numericCell}>{number.format(data.rowOffset + index + 1)}</td>
      case 'receipt_number':
        return <td key={key} className={cell}>
          <bdi dir="ltr" className="block break-all font-mono font-semibold">
            {formatPostalShipmentId({ shipment_number: entry.shipment_number, created_at: entry.shipment_created_at })}
          </bdi>
          <div className="mx-auto mt-0.5 h-[9mm] w-[9mm] bg-white p-0.5"><ShipmentQr qrId={entry.qr_id} size={160} /></div>
        </td>
      case 'organization':
      case 'payee':
        return <td key={key} className={cell}>
          <div className="line-clamp-2 font-semibold"><bdi>{key === 'organization' ? entry.organization_name : entry.payee}</bdi></div>
        </td>
      case 'destination':
        return <td key={key} className={cell}><div className="line-clamp-2 font-semibold"><bdi>
          {[locationLabel(entry.governorate, printLang, undefined, locationCatalog),
            locationLabel(entry.area, printLang, entry.governorate, locationCatalog)].join(' · ')}
        </bdi></div></td>
      case 'expense_date':
        return <td key={key} className={cell}><bdi dir="ltr">{date(entry.created_at)}</bdi></td>
      case 'delivery_fee':
        return <td key={key} className={numericCell}>
          {entry.delivery_fee === null ? '—' : number.format(entry.delivery_fee)}
        </td>
      case 'amount':
        return <td key={key} className={numericCell}>{number.format(entry.amount)}</td>
      case 'paid':
        return <td key={key} className={numericCell}>{number.format(entry.paid)}</td>
      case 'received':
        return <td key={key} className={numericCell}>{number.format(entry.received)}</td>
      case 'company_owes':
        return <td key={key} className={`${numericCell} font-semibold`}>{number.format(entry.payable_due)}</td>
      case 'payee_owes':
        return <td key={key} className={`${numericCell} font-semibold`}>{number.format(entry.receivable_due)}</td>
    }
  }

  return (
    <PostalStatementPrintLayout
      printLang={printLang} workspaceName={workspaceName} logoUrl={logoUrl}
      pageNumber={data.pageNumber} pageCount={data.pageCount} isLastPage={data.isLastPage}
      title={t('postal.internalExpense.printTitle')}
      partySignature={t('postal.internalExpense.branchSignature')}
      party={<>
        <p className="line-clamp-2 break-words font-bold">{t('postal.internalExpense.branch')}: <bdi>{data.branch.name}</bdi></p>
        <p><b>{t('postal.governorate')}:</b> <bdi>{locationLabel(data.branch.governorate, printLang, undefined, locationCatalog)}</bdi></p>
        {data.branch.address && <p className="line-clamp-2 break-words"><b>{t('postal.address')}:</b> <bdi>{data.branch.address}</bdi></p>}
      </>}
      summaryStart={<>
        <p><b>{t('postal.statement.printed')}:</b> <bdi dir="ltr">{new Date(data.generatedAt).toLocaleString(printLang, { dateStyle: 'medium', timeStyle: 'short' })}</bdi></p>
        <p><b>{t('postal.statement.period')}:</b> <bdi dir="ltr">{periodLabel}</bdi></p>
        <p><b>{t('postal.internalExpense.companyOwes')}:</b> <bdi dir="ltr">{number.format(totals.company_owes)} {currency}</bdi></p>
        <p><b>{t('postal.internalExpense.payeeOwes')}:</b> <bdi dir="ltr">{number.format(totals.payee_owes)} {currency}</bdi></p>
      </>}
      summaryMiddle={<>
        <p><b>{t('postal.statement.shipmentCount')}:</b> <bdi dir="ltr">{number.format(data.shipmentCount)}</bdi></p>
        <p><b>{t('postal.statement.baghdadShipments')}:</b> <bdi dir="ltr">{number.format(data.baghdadCount)}</bdi></p>
        <p><b>{t('postal.statement.provinceShipments')}:</b> <bdi dir="ltr">{number.format(data.shipmentCount - data.baghdadCount)}</bdi></p>
      </>}
      summaryEnd={<>
        <p><b>{t('postal.internalExpense.amount')}:</b> <bdi dir="ltr">{number.format(totals.amount)} {currency}</bdi></p>
        <p><b>{t('postal.internalExpense.deliveryFee')}:</b> <bdi dir="ltr">{number.format(totals.delivery_fee)} {currency}</bdi></p>
        <p><b>{t('postal.internalExpense.paid')}:</b> <bdi dir="ltr">{number.format(totals.paid)} {currency}</bdi></p>
        <p><b>{t('postal.internalExpense.received')}:</b> <bdi dir="ltr">{number.format(totals.received)} {currency}</bdi></p>
      </>}
      summaryHint={t('postal.internalExpense.printSummaryHint')}
    >
      <PostalStatementPrintTable columns={visibleColumns} printLang={printLang} rowCount={data.entries.length}>
        {data.entries.length === 0 && <tr><td className={`${cell} py-4 text-center text-slate-500`} colSpan={visibleColumns.length}>{t('postal.internalExpense.empty')}</td></tr>}
        {data.entries.map((entry, index) => (
          <tr key={entry.id} className={index % 2 === 0 ? 'bg-white' : 'bg-slate-50/70'} data-pdf-keep-together>
            {visibleColumns.map(({ key }) => renderCell(key, entry, index))}
          </tr>
        ))}
        {data.isLastPage && <tr className="bg-slate-200 font-bold" data-pdf-keep-together>
          {visibleColumns.map(({ key }, index) => <td key={key} className={numericCell}>
            {index === 0 && <span className="block text-[7px]">{t('postal.statement.periodTotals')}</span>}
            {key in totals && <bdi>{number.format(totals[key as keyof typeof totals])}{key === 'row_number' ? '' : ` ${currency}`}</bdi>}
          </td>)}
        </tr>}
      </PostalStatementPrintTable>
    </PostalStatementPrintLayout>
  )
}

export function BranchExpenseStatementPrintTemplate({
  data, ...props
}: PrintProps & { data: PostalBranchExpensePrintData | PostalBranchExpensePrintPageData }) {
  const pages = 'pageNumber' in data ? [data] : paginateBranchExpenseStatement(data)
  return <>{pages.map((page) => <BranchExpenseStatementPrintPage key={page.pageNumber} data={page} {...props} />)}</>
}
