import type { ReactElement } from 'react'
import i18n from '@/i18n/config'
import type { IQDDisplayPreference, PartnerSettlementOperation, PaymentTransaction } from '@/local-db/models'
import { formatCurrency } from '@/lib/utils'
import { platformService } from '@/services/platformService'

export type SettlementOperationPrintData = {
  operation: PartnerSettlementOperation
  transactions: PaymentTransaction[]
  asOf: string
}

const SETTLEMENT_TABLE_ROW_HEIGHT_MM = 12

export function SettlementOperationPrintTemplate({
  data,
  workspaceName,
  contactLine,
  logoUrl,
  printLang,
  iqdPreference,
  operationMethodLabel,
  sourceLabelFor,
  methodLabelFor
}: {
  data: SettlementOperationPrintData
  workspaceName: string
  contactLine?: string
  logoUrl?: string | null
  printLang: string
  iqdPreference: IQDDisplayPreference
  operationMethodLabel: string
  sourceLabelFor: (transaction: PaymentTransaction) => string
  methodLabelFor: (transaction: PaymentTransaction) => string
}): ReactElement {
  const t = i18n.getFixedT(printLang)
  const lang = printLang.split('-')[0]
  const rtl = lang === 'ar' || lang === 'ku'
  const { operation, transactions, asOf } = data
  const dateTime = (value: string) => new Date(value).toLocaleString(printLang)
  const resolvedLogo = logoUrl
    ? /^(https?:|data:|blob:)/i.test(logoUrl) ? logoUrl : platformService.convertFileSrc(logoUrl)
    : null
  const totalsByCurrency = new Map<string, number>()
  transactions.forEach((transaction) => {
    totalsByCurrency.set(
      transaction.currency,
      (totalsByCurrency.get(transaction.currency) || 0) + Math.abs(Number(transaction.amount || 0))
    )
  })
  const totalText = Array.from(totalsByCurrency.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, amount]) => formatCurrency(amount, currency, iqdPreference))
    .join(' • ')
  const operationId = operation.id.split('-')[0]
  const directionLabel = operation.direction === 'incoming'
    ? t('payments.collect', { defaultValue: 'Collect' })
    : t('payments.pay', { defaultValue: 'Pay' })
  const statusLabel = t(`payments.settlementStatus.${operation.status}`, { defaultValue: operation.status })
  const continuedLabel = t('directTransactions.voucher.continued', { defaultValue: '(continued)' })

  const transactionTable = (
    <section className="mt-5" data-order-items-section>
      <div
        className="mb-2"
        data-order-items-section-title-bar
        data-order-items-continuation-label={continuedLabel}
      >
        <h2 className="text-[12px] font-bold text-slate-800">
          {t('payments.settlementPrint.transactions', { defaultValue: 'Settlement transactions' })}
        </h2>
      </div>
      <table
        data-pdf-page-chunk
        data-order-items-paginated
        className="w-full table-fixed border-collapse text-[8px] leading-[1.25]"
      >
        <thead>
          <tr className="bg-slate-100 text-slate-800">
            <th className="w-[13%] border border-slate-300 px-1.5 py-1.5 text-start">{t('payments.table.time', { defaultValue: 'Date' })}</th>
            <th className="w-[16%] border border-slate-300 px-1.5 py-1.5 text-start">{t('payments.table.source', { defaultValue: 'Source' })}</th>
            <th className="w-[19%] border border-slate-300 px-1.5 py-1.5 text-start">{t('payments.table.reference', { defaultValue: 'Reference' })}</th>
            <th className="w-[16%] border border-slate-300 px-1.5 py-1.5 text-start">{t('payments.table.counterparty', { defaultValue: 'Counterparty' })}</th>
            <th className="w-[10%] border border-slate-300 px-1.5 py-1.5 text-start">{t('payments.table.direction', { defaultValue: 'Direction' })}</th>
            <th className="w-[14%] border border-slate-300 px-1.5 py-1.5 text-end">{t('payments.table.amount', { defaultValue: 'Amount' })}</th>
            <th className="w-[12%] border border-slate-300 px-1.5 py-1.5 text-start">{t('payments.table.method', { defaultValue: 'Method' })}</th>
          </tr>
        </thead>
        <tbody>
          {transactions.length > 0 ? transactions.map((transaction) => (
            <tr key={transaction.id} data-pdf-keep-together style={{ height: `${SETTLEMENT_TABLE_ROW_HEIGHT_MM}mm` }}>
              <td className="break-words border border-slate-300 px-1.5 py-1 align-top">{dateTime(transaction.paidAt)}</td>
              <td className="break-words border border-slate-300 px-1.5 py-1 align-top">{sourceLabelFor(transaction)}</td>
              <td className="break-words border border-slate-300 px-1.5 py-1 align-top font-medium">
                {transaction.referenceLabel?.trim() || transaction.sourceRecordId}
              </td>
              <td className="break-words border border-slate-300 px-1.5 py-1 align-top">{transaction.counterpartyName?.trim() || '—'}</td>
              <td className="break-words border border-slate-300 px-1.5 py-1 align-top">
                {transaction.reversalOfTransactionId
                  ? t('payments.status.reversal', { defaultValue: 'Reversal' })
                  : transaction.direction === 'incoming'
                    ? t('payments.filters.incoming', { defaultValue: 'Incoming' })
                    : t('payments.filters.outgoing', { defaultValue: 'Outgoing' })}
              </td>
              <td className="break-words border border-slate-300 px-1.5 py-1 text-end align-top font-semibold">
                {Number(transaction.amount) < 0 ? '−' : ''}
                {formatCurrency(Math.abs(Number(transaction.amount || 0)), transaction.currency, iqdPreference)}
              </td>
              <td className="break-words border border-slate-300 px-1.5 py-1 align-top">{methodLabelFor(transaction)}</td>
            </tr>
          )) : (
            <tr style={{ height: `${SETTLEMENT_TABLE_ROW_HEIGHT_MM}mm` }}>
              <td className="border border-slate-300 p-3 text-center text-slate-500" colSpan={7}>
                {t('payments.settlementPrint.noTransactions', { defaultValue: 'No transactions were recorded under this settlement.' })}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  )

  const fields = ([
    [t('payments.table.time'), dateTime(operation.paidAt)],
    [t('payments.table.direction'), directionLabel],
    [t('payments.table.method'), operationMethodLabel],
    [t('payments.table.counterparty'), operation.partnerNameSnapshot],
    [t('directTransactions.voucher.account'), operation.accountNameSnapshot?.trim() || null],
    [t('payments.table.status'), statusLabel]
  ] as Array<[string, string | null | undefined]>).filter(([, value]) => typeof value === 'string' && value.length > 0)

  return <article
    dir={rtl ? 'rtl' : 'ltr'}
    className="bg-white text-slate-900"
    data-order-print-page
    data-page-width-mm="210"
    data-page-padding-mm="15"
    style={{ width: '210mm', fontFamily: 'Inter, Arial, sans-serif' }}
  >
    <section className="flex min-h-[297mm] flex-col bg-white" style={{ width: '210mm', boxSizing: 'border-box', padding: '15mm' }}>
      <div>
        <header className="flex items-start justify-between gap-5 border-b-2 border-slate-800 pb-4" data-pdf-keep-together>
          <div className="flex items-center gap-3">
            {resolvedLogo ? <img src={resolvedLogo} alt="" className="h-12 w-12 object-contain" /> : null}
            <div>
              <div className="text-[17px] font-bold">{workspaceName}</div>
              {contactLine ? <div className="max-w-[100mm] break-words text-[9px] text-slate-500">{contactLine}</div> : null}
              <div className="text-[11px] text-slate-500">{t('payments.settlementPrint.title', { defaultValue: 'Settlement Operation' })}</div>
            </div>
          </div>
          <div className="text-end">
            <div className="text-[9px] uppercase text-slate-500">{t('payments.settlementPrint.operationId', { defaultValue: 'Settlement ID' })}</div>
            <div className="max-w-[72mm] break-all text-[15px] font-bold">{operationId}</div>
          </div>
        </header>

        <div className="mt-5 flex items-center justify-between rounded-lg bg-slate-100 px-4 py-3" data-pdf-keep-together>
          <div>
            <div className="text-[10px] text-slate-500">{t('payments.table.amount', { defaultValue: 'Amount' })}</div>
            <div className="text-[22px] font-bold">{totalText || '—'}</div>
          </div>
          <div className="text-end text-[11px]">
            <div>{t('payments.table.status')}: <strong>{statusLabel}</strong></div>
            <div>{t('payments.table.direction')}: {directionLabel}</div>
            <div>{t('payments.settlementChildCount', { count: transactions.length, defaultValue: '{{count}} linked payments' })}</div>
          </div>
        </div>
        <div className="mt-5 grid grid-cols-2 gap-x-5 gap-y-3 text-[11px]" data-pdf-keep-together>
          {fields.map(([label, value]) => <div key={label} className="border-b border-slate-200 pb-2">
            <div className="text-[9px] font-semibold uppercase text-slate-500">{label}</div>
            <div className="break-words font-medium">{value}</div>
          </div>)}
        </div>
        {operation.note?.trim() ? <div className="mt-4 text-[11px]" data-pdf-keep-together>
            <div className="text-[9px] font-semibold uppercase text-slate-500">{t('payments.table.note')}</div>
            <div className="whitespace-pre-wrap break-words">{operation.note.trim()}</div>
          </div> : null}
        {transactionTable}
      </div>

      <footer className="mt-auto pt-4">
        <div data-pdf-keep-together>
          <div className="mt-7 grid grid-cols-2 gap-5 text-center text-[10px]">
            {[
              t('directTransactions.voucher.payerSignature'),
              t('directTransactions.voucher.recipientSignature')
            ].map((label) => <div key={label}><div className="border-t border-slate-500 pt-2">{label}</div></div>)}
          </div>
        </div>
        <div className="mt-7 flex justify-between border-t border-slate-200 pt-2 text-[8px] text-slate-500">
          <span>{t('payments.settlementPrint.operationId', { defaultValue: 'Settlement ID' })}: {operationId}</span>
          <span>{t('directTransactions.voucher.asOf')}: {dateTime(asOf)}</span>
        </div>
      </footer>
    </section>
  </article>
}
