import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { platformService } from '@/services/platformService'

export const postalStatementPrintSize = { widthMm: 297, heightMm: 210 }
export const postalStatementCell = 'border border-slate-300 px-1 py-1 align-middle text-center break-words'
export const postalStatementNumericCell = `${postalStatementCell} tabular-nums whitespace-normal`

export interface PostalStatementPrintPagination {
  pageNumber: number
  pageCount: number
  rowOffset: number
  isFirstPage: boolean
  isLastPage: boolean
}

export function paginatePostalStatementRows<Row>(rows: Row[]) {
  const pageCount = Math.max(1, Math.ceil(rows.length / 8))
  const baseRowsPerPage = Math.floor(rows.length / pageCount)
  const extraRows = rows.length % pageCount
  let rowOffset = 0

  return Array.from({ length: pageCount }, (_, pageIndex) => {
    const pageStart = rowOffset
    rowOffset += baseRowsPerPage + (pageIndex < extraRows ? 1 : 0)
    return {
      rows: rows.slice(pageStart, rowOffset),
      pageNumber: pageIndex + 1,
      pageCount,
      rowOffset: pageStart,
      isFirstPage: pageIndex === 0,
      isLastPage: pageIndex === pageCount - 1,
    }
  })
}

function printDirection(language: string) {
  return language.startsWith('ar') || language.startsWith('ku') ? 'rtl' : 'ltr'
}

export function PostalStatementPrintTable({
  columns, printLang, rowCount, children,
}: {
  columns: ReadonlyArray<{ key: string; label: string; width: number }>
  printLang: string
  rowCount: number
  children: ReactNode
}) {
  const { i18n } = useTranslation()
  const t = i18n.getFixedT(printLang)
  if (!columns.length) {
    return <p className="mt-2 border border-dashed border-slate-300 py-4 text-center text-[8px] text-slate-500">{t('postal.statement.noVisibleColumns')}</p>
  }
  const totalWidth = columns.reduce((total, column) => total + column.width, 0)
  const dir = printDirection(printLang)
  return (
    <table dir={dir} data-pdf-page-chunk className={`mt-2 w-full table-fixed border-collapse text-[8px] leading-[1.25] ${rowCount >= 6 ? 'min-h-0 flex-1' : ''}`}>
      <colgroup>{columns.map((column) => <col key={column.key} style={{ width: `${(column.width / totalWidth) * 100}%` }} />)}</colgroup>
      <thead>
        <tr className="bg-slate-200 font-bold">
          {columns.map((column) => (
            <th key={column.key} dir={dir} className="border border-slate-300 px-1 py-1.5 align-middle text-center break-words">
              {column.key === 'row_number' ? '#' : t(column.label)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  )
}

export function PostalStatementPrintLayout({
  title, party, summaryStart, summaryMiddle, summaryEnd, summaryHint, partySignature,
  pageNumber, pageCount, isLastPage, workspaceName, printLang, logoUrl, children,
}: {
  title: string
  party: ReactNode
  summaryStart: ReactNode
  summaryMiddle: ReactNode
  summaryEnd: ReactNode
  summaryHint: string
  partySignature: string
  pageNumber: number
  pageCount: number
  isLastPage: boolean
  workspaceName?: string | null
  printLang: string
  logoUrl?: string | null
  children: ReactNode
}) {
  const { i18n } = useTranslation()
  const t = i18n.getFixedT(printLang)
  const resolvedLogoUrl = logoUrl
    ? /^(https?:|data:|blob:)/i.test(logoUrl) ? logoUrl : platformService.convertFileSrc(logoUrl)
    : null
  return (
    <section
      dir={printDirection(printLang)}
      data-order-print-page
      data-postal-account-statement-page
      data-page-width-mm={postalStatementPrintSize.widthMm}
      data-page-padding-mm="5"
      className="box-border flex h-[210mm] w-[297mm] flex-col overflow-hidden bg-white p-[5mm] text-slate-950"
    >
      <style>{`
@page { size: A4 landscape; margin: 0; }
@media print {
  body { -webkit-print-color-adjust: exact; print-color-adjust: exact; margin: 0; padding: 0; }
  [data-postal-account-statement-page] { break-after: page; page-break-after: always; }
  [data-postal-account-statement-page]:last-child { break-after: auto; page-break-after: auto; }
  [data-postal-account-statement-page] tr { break-inside: avoid; page-break-inside: avoid; }
}
`}</style>
      <header className="grid min-h-[24mm] grid-cols-[1fr_1.35fr_1fr] items-center gap-3 border-b-2 border-slate-800 pb-2">
        <div className="flex h-[22mm] items-center justify-start">
          {resolvedLogoUrl ? <img src={resolvedLogoUrl} alt="" className="max-h-[21mm] max-w-[55mm] object-contain object-left" />
            : <span className="text-base font-black text-slate-800">{workspaceName || ''}</span>}
        </div>
        <h1 className="text-center text-[15px] font-black leading-tight">{title}</h1>
        <div className="space-y-1 text-end text-[8px] leading-3">{party}</div>
      </header>
      <div className="grid grid-cols-3 gap-2 border-b border-slate-300 py-2 text-[7.5px] leading-3" data-pdf-keep-together>
        <div className="space-y-0.5">{summaryStart}</div>
        <div className="flex items-center justify-center gap-4 text-center">{summaryMiddle}</div>
        <div className="space-y-0.5 text-end">{summaryEnd}</div>
        <p className="col-span-3 text-[6px] leading-3 text-slate-600">{summaryHint}</p>
      </div>
      {children}
      <div className="mt-auto pt-2">
        {isLastPage ? <div className="grid grid-cols-2 gap-12 pb-2 text-[8px]" data-pdf-keep-together>
          <div className="flex items-end gap-2"><span>{t('postal.statement.employeeSignature')}:</span><span className="min-w-36 flex-1 border-b border-dotted border-slate-600" /></div>
          <div className="flex items-end gap-2"><span>{partySignature}:</span><span className="min-w-36 flex-1 border-b border-dotted border-slate-600" /></div>
        </div> : null}
        <footer className="flex items-center justify-between border-t border-slate-300 pt-1 text-[7px] text-slate-600">
          <span>{workspaceName || ''}</span>
          <bdi dir="ltr">{t('postal.statement.pageNumber', { page: pageNumber, pages: pageCount })}</bdi>
        </footer>
      </div>
    </section>
  )
}
