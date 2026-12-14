import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'
import { emptyPostalLocationCatalog, formatPostalShipmentId, locationLabel, type PostalLocationCatalog } from './domain'
import { ShipmentQr } from './ShipmentLabel'
import type {
  PostalStatementPrintData,
  PostalStatementPrintPageData,
} from '@/local-db/postalStatementPrint'
import type { TemplatePreviewVisibilityField } from '@/lib/printPreviewEditorStore'
import {
  paginatePostalStatementRows, PostalStatementPrintLayout, PostalStatementPrintTable,
  postalStatementCell as cell, postalStatementNumericCell as numericCell,
} from './PostalStatementPrintLayout'

type PostalStatementPrintEntry = PostalStatementPrintData['entries'][number]
type PostalStatementPrintRow = {
  shipmentId: string
  entries: PostalStatementPrintEntry[]
}

function groupPostalStatementEntries(entries: PostalStatementPrintEntry[]): PostalStatementPrintRow[] {
  const groups = new Map<string, PostalStatementPrintRow>()
  for (const entry of entries) {
    let group = groups.get(entry.shipment_id)
    if (!group) {
      group = { shipmentId: entry.shipment_id, entries: [] }
      groups.set(entry.shipment_id, group)
    }
    group.entries.push(entry)
  }
  return [...groups.values()]
}

export const POSTAL_ACCOUNT_STATEMENT_PRINT_COLUMNS = [
  { key: 'row_number', label: '#', width: 3 },
  { key: 'organization', label: 'postal.statement.partyLabel', width: 7 },
  { key: 'recipient_phone', label: 'postal.recipientPhoneNumber', width: 6 },
  { key: 'recipient', label: 'directTransactions.voucher.recipient', width: 5 },
  { key: 'destination', label: 'postal.destination', width: 8 },
  { key: 'receipt_number', label: 'postal.statement.receiptNumber', width: 8 },
  { key: 'cod_amount', label: 'postal.codAmount', width: 7 },
  { key: 'delivery_fee', label: 'postal.deliveryFee', width: 5 },
  { key: 'net_cod', label: 'postal.statement.netCod', width: 6 },
  { key: 'cash_movement', label: 'postal.statement.cashMovement', width: 8 },
  { key: 'debit', label: 'postal.statement.debit', width: 6 },
  { key: 'credit', label: 'postal.statement.credit', width: 6 },
  { key: 'balance', label: 'postal.statement.balance', width: 7 },
  { key: 'pieces', label: 'postal.pieces', width: 4 },
  { key: 'status', label: 'postal.status', width: 7 },
  { key: 'notes', label: 'postal.notes', width: 7 },
  { key: 'transaction_date', label: 'postal.statement.transactionDate', width: 6 },
] as const

export const POSTAL_ACCOUNT_STATEMENT_VISIBILITY_FIELDS: TemplatePreviewVisibilityField[] =
  POSTAL_ACCOUNT_STATEMENT_PRINT_COLUMNS.map(({ key, label }) => ({ key, label }))

export function paginatePostalStatementPrintData(data: PostalStatementPrintData): PostalStatementPrintPageData[] {
  return paginatePostalStatementRows(groupPostalStatementEntries(data.entries)).map(({ rows, ...page }) => ({
    ...data, ...page, entries: rows.flatMap((row) => row.entries),
  }))
}

function money(value: string, language: string) {
  return new Intl.NumberFormat(language).format(BigInt(value))
}

function netCodAmount(codAmount: string, deliveryFee: string | null) {
  return deliveryFee === null ? null : BigInt(codAmount) - BigInt(deliveryFee)
}

function dateTime(value: string, language: string) {
  return new Date(value).toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' })
}

function dateOnly(value: string | undefined, language: string) {
  return value ? new Date(value).toLocaleDateString(language) : null
}

export function PostalStatementPrintPage({
  data,
  workspaceName,
  printLang,
  logoUrl,
  locationCatalog = emptyPostalLocationCatalog,
  hiddenFields = {},
}: {
  data: PostalStatementPrintPageData
  workspaceName?: string | null
  printLang: string
  logoUrl?: string | null
  locationCatalog?: PostalLocationCatalog
  hiddenFields?: Record<string, boolean>
}) {
  const { i18n } = useTranslation()
  const t = i18n.getFixedT(printLang)
  const counts = data.shipment_counts
  const startDate = dateOnly(data.start, printLang)
  const endDate = dateOnly(data.end, printLang)
  const periodLabel = startDate || endDate
    ? `${startDate || '…'} - ${endDate || '…'}`
    : t('postal.statement.allDates')
  const groupedEntries = groupPostalStatementEntries(data.entries)
  const visibleColumns = POSTAL_ACCOUNT_STATEMENT_PRINT_COLUMNS.filter((column) => !hiddenFields[column.key])
  const columnCell = (key: typeof POSTAL_ACCOUNT_STATEMENT_PRINT_COLUMNS[number]['key'], row: PostalStatementPrintRow, index: number) => {
    const entry = row.entries[0]
    const shipmentId = formatPostalShipmentId({ shipment_number: entry.shipment_number, created_at: entry.shipment_created_at })
    const destination = [
      locationLabel(entry.shipment.governorate, printLang, undefined, locationCatalog),
      locationLabel(entry.shipment.area, printLang, entry.shipment.governorate, locationCatalog),
      entry.shipment.address,
    ].filter(Boolean).join(' · ')
    const sum = (values: Iterable<string>) => {
      let total = 0n
      for (const value of values) total += BigInt(value)
      return total
    }
    const cashMovements = row.entries.filter((movement) => movement.kind !== 'delivery_accrual')
    const totalDebit = sum(row.entries.map((movement) => movement.debit))
    const totalCredit = sum(row.entries.map((movement) => movement.credit))
    const latestMovement = row.entries.at(-1) ?? entry
    const notes = [...new Set(row.entries.map((movement) => movement.notes).filter((note): note is string => !!note))]

    switch (key) {
      case 'row_number':
        return <td className={`${cell} tabular-nums`}>{new Intl.NumberFormat(printLang).format(data.rowOffset + index + 1)}</td>
      case 'organization':
        return <td className={`${cell} font-medium`}><bdi>{data.organization.name}</bdi></td>
      case 'recipient_phone':
        return <td className={`${cell} whitespace-nowrap`}><bdi dir="ltr">{entry.primary_phone}</bdi></td>
      case 'recipient':
        return <td className={cell}>
          <div className="line-clamp-2 font-semibold"><bdi>{entry.recipient_name}</bdi></div>
        </td>
      case 'destination':
        return <td className={cell}>
          <div className="line-clamp-2 font-semibold"><bdi>{destination || '—'}</bdi></div>
        </td>
      case 'receipt_number':
        return <td className={cell}>
          <bdi dir="ltr" className="block break-all font-mono font-semibold">{shipmentId}</bdi>
          <div className="mx-auto mt-0.5 h-[9mm] w-[9mm] bg-white p-0.5"><ShipmentQr qrId={entry.shipment.qr_id} size={160} /></div>
        </td>
      case 'cod_amount':
        return <td className={numericCell}>{money(entry.shipment.cod_amount, printLang)}</td>
      case 'delivery_fee':
        return <td className={numericCell}>{entry.shipment.delivery_fee === null ? '—' : money(entry.shipment.delivery_fee, printLang)}</td>
      case 'net_cod': {
        const amount = netCodAmount(entry.shipment.cod_amount, entry.shipment.delivery_fee)
        return <td className={numericCell}>{amount === null ? '—' : money(amount.toString(), printLang)}</td>
      }
      case 'cash_movement':
        return <td className={`${numericCell} whitespace-normal`}>
          {cashMovements.length === 0 ? <span className="font-normal text-slate-500">{t('postal.statement.noCashMovement')}</span>
            : cashMovements.map((movement) => money(movement.signed_amount, printLang)).join(' + ')}
        </td>
      case 'debit':
        return <td className={numericCell}>{totalDebit === 0n ? '—' : money(totalDebit.toString(), printLang)}</td>
      case 'credit':
        return <td className={numericCell}>{totalCredit === 0n ? '—' : money(totalCredit.toString(), printLang)}</td>
      case 'balance':
        return <td className={`${numericCell} font-semibold`}>{money(latestMovement.balance, printLang)}</td>
      case 'pieces':
        return <td className={`${cell} tabular-nums`}>{entry.shipment.pieces === null ? '—' : new Intl.NumberFormat(printLang).format(entry.shipment.pieces)}</td>
      case 'status':
        return <td className={cell}>
          <div className="line-clamp-2 font-medium">{t(`postal.states.${latestMovement.shipment_state}`)}</div>
        </td>
      case 'notes':
        return <td className={`${cell} text-slate-600`}><div className="line-clamp-2"><bdi>{notes.join(' · ') || '—'}</bdi></div></td>
      case 'transaction_date':
        return <td className={cell}><bdi dir="ltr">{dateOnly(latestMovement.created_at, printLang)}</bdi></td>
    }
  }
  const renderSummaryCells = (kind: 'opening' | 'closing') => {
    const netCodTotal = groupedEntries.reduce<bigint | null>((total, row) => {
      const shipment = row.entries[0].shipment
      const amount = netCodAmount(shipment.cod_amount, shipment.delivery_fee)
      return total === null || amount === null ? null : total + amount
    }, 0n)
    return visibleColumns.map((column, index) => {
      let value: string | null = null
      if (kind === 'closing' && column.key === 'cod_amount') value = money(data.summary.cod_amount_total, printLang)
      else if (kind === 'closing' && column.key === 'delivery_fee') value = money(data.summary.delivery_fee_total, printLang)
      else if (kind === 'closing' && column.key === 'net_cod' && netCodTotal !== null) value = money(netCodTotal.toString(), printLang)
      else if (column.key === 'debit') value = money(data.summary.debit_total, printLang)
      else if (column.key === 'credit') value = money(data.summary.credit_total, printLang)
      else if (column.key === 'balance') value = money(kind === 'opening' ? data.summary.opening_balance : data.summary.closing_balance, printLang)
      const isBalance = column.key === 'balance'
      const isFirst = index === 0
      const label = kind === 'opening' ? t('postal.statement.openingBalanceShort') : t('postal.statement.periodTotals')
      const content = value
        ? <>{isFirst ? <span className="mb-0.5 block text-[7px]">{label}</span> : null}{value}{isBalance ? ` ${t('postal.iqd')}` : null}</>
        : isFirst ? <span className="text-[7px]">{label}</span> : null
      return <td key={column.key} className={value ? numericCell : cell}>{content}</td>
    })
  }

  return (
    <PostalStatementPrintLayout
      printLang={printLang} workspaceName={workspaceName} logoUrl={logoUrl}
      pageNumber={data.pageNumber} pageCount={data.pageCount} isLastPage={data.isLastPage}
      title={t('postal.statement.printTitle')}
      partySignature={t('postal.statement.partySignature')}
      party={<>
        <p className="font-bold">{t('postal.statement.partyName')}: <bdi>{data.organization.name}</bdi></p>
        {data.organization.phone ? <p><span className="font-semibold">{t('postal.statement.partyPhone')}:</span> <bdi dir="ltr">{data.organization.phone}</bdi></p> : null}
        <p><span className="font-semibold">{t('postal.statement.partyCode')}:</span> <bdi dir="ltr">{data.organization.code}</bdi></p>
      </>}
      summaryStart={<>
        <p><b>{t('postal.statement.printed')}:</b> <bdi dir="ltr">{dateTime(data.generated_at, printLang)}</bdi></p>
        <p><b>{t('postal.statement.period')}:</b> <bdi dir="ltr">{periodLabel}</bdi></p>
        <p><b>{t('postal.iqd')} · {t('postal.statement.closingBalance')}:</b> <bdi dir="ltr">{money(data.summary.closing_balance, printLang)}</bdi></p>
      </>}
      summaryMiddle={<>
        <p><b>{t('postal.statement.shipmentCount')}:</b> <bdi dir="ltr">{new Intl.NumberFormat(printLang).format(counts.total)}</bdi></p>
        <p><b>{t('postal.statement.baghdadShipments')}:</b> <bdi dir="ltr">{new Intl.NumberFormat(printLang).format(counts.baghdad)}</bdi></p>
        <p><b>{t('postal.statement.provinceShipments')}:</b> <bdi dir="ltr">{new Intl.NumberFormat(printLang).format(counts.provinces)}</bdi></p>
      </>}
      summaryEnd={<>
        <p><b>{t('postal.statement.openingBalance')}:</b> <bdi dir="ltr">{money(data.summary.opening_balance, printLang)} {t('postal.iqd')}</bdi></p>
        <p><b>{t('postal.statement.periodTotals')}:</b> <span>{t('postal.statement.debit')} {money(data.summary.debit_total, printLang)} · {t('postal.statement.credit')} {money(data.summary.credit_total, printLang)}</span></p>
      </>}
      summaryHint={t('postal.statement.printSummaryHint')}
    >
      <PostalStatementPrintTable columns={visibleColumns} printLang={printLang} rowCount={groupedEntries.length}>
          {data.isFirstPage ? <tr className="bg-slate-50 font-semibold" data-pdf-keep-together>{renderSummaryCells('opening')}</tr> : null}
          {groupedEntries.length === 0 ? <tr><td className={`${cell} py-4 text-center text-slate-500`} colSpan={visibleColumns.length}>{t('postal.empty')}</td></tr> : null}
          {groupedEntries.map((row, index) => <tr key={row.shipmentId} className={index % 2 === 0 ? 'bg-white' : 'bg-slate-50/70'} data-pdf-keep-together>
            {visibleColumns.map((column) => <Fragment key={column.key}>{columnCell(column.key, row, index)}</Fragment>)}
          </tr>)}
          {data.isLastPage ? <tr className="bg-slate-200 font-bold" data-pdf-keep-together>{renderSummaryCells('closing')}</tr> : null}
      </PostalStatementPrintTable>
    </PostalStatementPrintLayout>
  )
}

export function PostalAccountStatementPrintTemplate({
  data,
  workspaceName,
  printLang,
  logoUrl,
  locationCatalog = emptyPostalLocationCatalog,
  hiddenFields = {},
}: {
  data: PostalStatementPrintData | PostalStatementPrintPageData
  workspaceName?: string | null
  printLang: string
  logoUrl?: string | null
  locationCatalog?: PostalLocationCatalog
  hiddenFields?: Record<string, boolean>
}) {
  const pages = 'pageNumber' in data ? [data] : paginatePostalStatementPrintData(data)
  return <>{pages.map((page) => <PostalStatementPrintPage
    key={page.pageNumber}
    data={page}
    workspaceName={workspaceName}
    printLang={printLang}
    logoUrl={logoUrl}
    locationCatalog={locationCatalog}
    hiddenFields={hiddenFields}
  />)}</>
}
