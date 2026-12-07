import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'wouter'
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { Printer, RefreshCw, Search, Truck } from 'lucide-react'
import { useDateRange } from '@/context/DateRangeContext'
import { usePaginationBounds, usePaginationState } from '@/hooks/usePaginationState'
import { getDateRangeBounds } from '@/lib/dateRangeFilters'
import { usePostalLocationCatalog, type PostalScope } from '@/local-db/postal'
import { postalInternalExpenseTable, usePostalInternalExpenseStatement, type PostalBranchExpensePrintInput, type PostalInternalExpense } from '@/local-db/postalInternalExpenses'
import { useWorkspacePermissions } from '@/permissions'
import { AppPagination } from '@/ui/components/AppPagination'
import { DateRangeFilters } from '@/ui/components/DateRangeFilters'
import { ModulePageFreshness } from '@/ui/components/ModulePageFreshness'
import { Button, Card, CardContent, CardHeader, Input, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/ui/components'
import { formatPostalShipmentId, locationLabel, emptyPostalLocationCatalog, type PostalBranch } from './domain'
import { BranchPicker, PostalError, PostalLoading } from './shared'
import { BranchExpensePrintFlow } from './BranchExpensePrintFlow'

const pageSizes = [20, 50, 100]
const noEntries: PostalInternalExpense[] = []

export function BranchExpenseStatement({ scope }: { scope: PostalScope }) {
  const { t, i18n } = useTranslation()
  const { permissionKeys } = useWorkspacePermissions()
  const canPrint = !permissionKeys.includes('global.NOprint')
  const [branch, setBranch] = useState<PostalBranch | null>(null)
  const [search, setSearch] = useState('')
  const [printRequest, setPrintRequest] = useState<PostalBranchExpensePrintInput | null>(null)
  const { dateRange, customDates, dateFilterDayBoundary } = useDateRange()
  const dates = getDateRangeBounds(dateRange, customDates, new Date(), dateFilterDayBoundary)
  const start = dates.start?.toISOString()
  const end = dates.end?.toISOString()
  const pagination = usePaginationState({
    initialPageSize: (() => {
      const saved = Number(localStorage.getItem('postal_branch_expense_page_size'))
      return pageSizes.includes(saved) ? saved : pageSizes[0]
    })(),
    resetOn: [branch?.id, search, start, end],
    onPageSizeChange: (size) => localStorage.setItem('postal_branch_expense_page_size', String(size)),
  })
  const filters = { ...scope, branchId: branch?.id ?? '', start, end, search: search.trim() }
  const query = usePostalInternalExpenseStatement({ ...filters, page: pagination.currentPage, pageSize: pagination.pageSize })
  const catalog = usePostalLocationCatalog(scope).data ?? emptyPostalLocationCatalog
  const statement = query.data
  const bounds = usePaginationBounds({
    ...pagination, totalCount: statement?.total, isLoading: query.isPending || query.isFetching, error: query.error,
  })
  const money = useMemo(() => new Intl.NumberFormat(i18n.language), [i18n.language])
  const columns = useMemo<ColumnDef<PostalInternalExpense>[]>(() => [
    {
      id: 'shipment', header: t('postal.shipmentId'), cell: ({ row }) => {
        const entry = row.original
        const shipmentId = formatPostalShipmentId({ shipment_number: entry.shipment_number, created_at: entry.shipment_created_at })
        return <Link to={`/post-service/shipments/${shipmentId}`} className="whitespace-nowrap font-mono text-primary hover:underline"><bdi>{shipmentId}</bdi></Link>
      },
    },
    { accessorKey: 'organization_name', header: t('postal.organizationName') },
    { accessorKey: 'payee', header: t('postal.internalExpense.payee') },
    {
      id: 'destination', header: t('postal.destination'), cell: ({ row }) => {
        const { governorate, area } = row.original
        return [locationLabel(governorate, i18n.language, undefined, catalog),
          locationLabel(area, i18n.language, governorate, catalog)].join(' · ')
      },
    },
    {
      id: 'date', header: t('postal.internalExpense.expenseDate'), cell: ({ row }) => (
        <time dateTime={row.original.created_at} className="whitespace-nowrap">{new Date(row.original.created_at).toLocaleDateString(i18n.language)}</time>
      ),
    },
    ...([
      ['deliveryFee', (entry: PostalInternalExpense) => entry.delivery_fee ?? 0],
      ['amount', (entry: PostalInternalExpense) => entry.amount],
      ['paid', (entry: PostalInternalExpense) => entry.paid],
      ['received', (entry: PostalInternalExpense) => entry.received],
      ['companyOwes', (entry: PostalInternalExpense) => entry.payable_due],
      ['payeeOwes', (entry: PostalInternalExpense) => entry.receivable_due],
    ] as const).map(([key, value]): ColumnDef<PostalInternalExpense> => ({
      id: key, header: t(`postal.internalExpense.${key}`),
      cell: ({ row }) => <bdi className="whitespace-nowrap tabular-nums">{money.format(value(row.original))}</bdi>,
    })),
  ], [catalog, i18n.language, money, t])
  const table = useReactTable({
    data: statement?.entries ?? noEntries, columns, getCoreRowModel: getCoreRowModel(),
    getRowId: (entry) => entry.id,
    manualPagination: true, manualFiltering: true, rowCount: statement?.total ?? 0,
  })

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <Truck className="h-5 w-5 text-primary" aria-hidden="true" />
            {t('postal.internalExpense.statement')}
          </h2>
          {branch && <ModulePageFreshness tableNames={[postalInternalExpenseTable]} />}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" className="gap-2 rounded-xl"
            disabled={!canPrint || !branch || !statement || query.isFetching || !!query.error || !!printRequest}
            onClick={() => setPrintRequest(filters)}>
            <Printer className="h-4 w-4" aria-hidden="true" />{t('common.print')}
          </Button>
          <Button variant="outline" className="gap-2 rounded-xl" disabled={!branch || query.isFetching} onClick={() => void query.refetch()}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" />{t('postal.statement.refresh')}
          </Button>
        </div>
      </div>
      <Card><CardContent className="grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
        <BranchPicker
          scope={scope}
          value={branch}
          label={t('postal.internalExpense.branch')}
          internalExpenseBranchesOnly
          allowInactive
          onChange={setBranch}
        />
        <DateRangeFilters className="justify-start lg:justify-end" />
      </CardContent></Card>
      {branch && (
        <Card>
          <CardHeader className="gap-4 p-4">
            {statement && (
              <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {([
                  ['deliveryFee', statement.deliveryFee],
                  ['amount', statement.amount],
                  ['paid', statement.paid],
                  ['received', statement.received],
                  ['companyOwes', statement.payableDue],
                  ['payeeOwes', statement.receivableDue],
                ] as const).map(([label, value]) => (
                  <div key={label} className="rounded-lg bg-muted/50 p-3">
                    <dt className="text-sm text-muted-foreground">{t(`postal.internalExpense.${label}`)}</dt>
                    <dd className="mt-1 font-semibold tabular-nums"><bdi>{money.format(value)} {t('postal.iqd')}</bdi></dd>
                  </div>
                ))}
              </dl>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="relative w-full sm:w-64">
                <Search className="pointer-events-none absolute start-3 top-3 h-4 w-4 text-muted-foreground" aria-hidden="true" />
                <Input className="ps-9" value={search} onChange={(e) => setSearch(e.target.value)}
                  aria-label={t('postal.internalExpense.search')} placeholder={t('postal.internalExpense.search')} />
              </div>
              <AppPagination currentPage={bounds.currentPage} pageCount={bounds.pageCount}
                pageSize={pagination.pageSize} totalCount={statement?.total ?? 0} pageSizeOptions={pageSizes}
                onPageChange={pagination.setCurrentPage} onPageSizeChange={pagination.setPageSize} />
            </div>
          </CardHeader>
          {query.isFetching || query.isPending ? <PostalLoading />
            : query.error ? <PostalError retry={() => void query.refetch()} />
              : <Table>
                <TableHeader>
                  {table.getHeaderGroups().map((group) => (
                    <TableRow key={group.id}>
                      {group.headers.map((header) => <TableHead key={header.id}>{flexRender(header.column.columnDef.header, header.getContext())}</TableHead>)}
                    </TableRow>
                  ))}
                </TableHeader>
                <TableBody>
                  {table.getRowModel().rows.map((row) => (
                    <TableRow key={row.id}>
                      {row.getVisibleCells().map((cell) => <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>)}
                    </TableRow>
                  ))}
                  {statement?.entries.length === 0 && (
                    <TableRow><TableCell colSpan={columns.length} className="py-12 text-center text-muted-foreground">
                      {t('postal.internalExpense.empty')}
                    </TableCell></TableRow>
                  )}
                </TableBody>
              </Table>}
        </Card>
      )}
      {canPrint && printRequest && <BranchExpensePrintFlow input={printRequest} catalog={catalog} onClose={() => setPrintRequest(null)} />}
    </div>
  )
}
