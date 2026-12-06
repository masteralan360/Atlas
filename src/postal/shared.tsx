import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, AlertCircle, MapPin, Check, Star } from 'lucide-react'
import { Button, Input } from '@/ui/components'
import {
  SmallDialog,
  SmallDialogContent,
  SmallDialogHeader,
  SmallDialogTitle,
  SmallDialogBody,
} from '@/ui/components/small-dialog'
import { locationLabel, type PostalLocationCatalog } from './domain'
import { usePostalPage, type PostalScope } from '@/local-db/postal'
import type { PostalBranch } from './domain'
import { AppPagination } from '@/ui/components/AppPagination'
import {
  usePaginationState,
  usePaginationPageMap,
  usePaginationBounds,
} from '@/hooks/usePaginationState'

const initialBranchGroupPages = { tracked: 1, other: 1 } as const

export function PostalLoading() {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      className="flex min-h-48 flex-col items-center justify-center gap-3"
    >
      <Loader2 className="h-7 w-7 animate-spin text-primary" />
      <span>{t('common.loading')}</span>
    </div>
  )
}
export function PostalError({ retry }: { retry: () => void }) {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      className="flex min-h-48 flex-col items-center justify-center gap-3 p-4 text-center"
    >
      <AlertCircle className="h-7 w-7 text-destructive" />
      <p>{t('postal.errors.failed')}</p>
      <Button variant="outline" onClick={retry}>
        {t('postal.retry')}
      </Button>
    </div>
  )
}
export function LocationPicker({
  governorate,
  area,
  catalog,
  disabled,
  onChange,
}: {
  governorate: string
  area: string
  catalog: PostalLocationCatalog
  disabled?: boolean
  onChange: (governorate: string, area: string) => void
}) {
  const { t, i18n } = useTranslation()
  const [picker, setPicker] = useState<'governorate' | 'area' | null>(null)
  const [search, setSearch] = useState('')
  const selectedGovernorate = catalog.governorates.find((entry) => entry.id === governorate)
  const options = picker === 'area'
    ? (() => {
        const current = selectedGovernorate?.areas.find((entry) => entry.id === area)
        const available = selectedGovernorate?.areas.filter((entry) => entry.isActive) ?? []
        const entries = current && !current.isActive
          ? [...available, current]
          : available
        if (area && !current) {
          return [
            ...entries.map((entry) => ({
              id: entry.id,
              label: `${locationLabel(entry.id, i18n.language, governorate, catalog)}${entry.isActive && selectedGovernorate?.isActive ? '' : ` — ${t('postal.locationUnavailable')}`}`,
              aliases: `${entry.en} ${entry.ar} ${entry.ku}`,
            })),
            { id: area, label: `${area} — ${t('postal.locationUnavailable')}`, aliases: area },
          ]
        }
        return entries.map((entry) => ({
          id: entry.id,
          label: `${locationLabel(entry.id, i18n.language, governorate, catalog)}${entry.isActive && selectedGovernorate?.isActive ? '' : ` — ${t('postal.locationUnavailable')}`}`,
          aliases: `${entry.en} ${entry.ar} ${entry.ku}`,
        }))
      })()
    : (() => {
        const current = catalog.governorates.find((entry) => entry.id === governorate)
        const available = catalog.governorates.filter((entry) => entry.isActive)
        const entries = current && !current.isActive ? [...available, current] : available
        if (governorate && !current) {
          return [
            ...entries.map((entry) => ({
              id: entry.id,
              label: `${locationLabel(entry.id, i18n.language, undefined, catalog)}${entry.isActive ? '' : ` — ${t('postal.locationUnavailable')}`}`,
              aliases: `${entry.en} ${entry.ar} ${entry.ku}`,
            })),
            { id: governorate, label: `${governorate} — ${t('postal.locationUnavailable')}`, aliases: governorate },
          ]
        }
        return entries.map((entry) => ({
          id: entry.id,
          label: `${locationLabel(entry.id, i18n.language, undefined, catalog)}${entry.isActive ? '' : ` — ${t('postal.locationUnavailable')}`}`,
          aliases: `${entry.en} ${entry.ar} ${entry.ku}`,
        }))
      })()
  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:gap-3">
        {(['governorate', 'area'] as const).map((field) => (
          <div key={field} className="min-w-0 space-y-1.5 sm:space-y-2">
            <label className="block truncate text-xs font-medium sm:text-sm" htmlFor={`postal-${field}`}>
              {t(`postal.${field}`)} *
            </label>
            <Button
              id={`postal-${field}`}
              className="h-9 w-full min-w-0 justify-start px-2 text-xs sm:h-10 sm:px-3 sm:text-sm"
              type="button"
              variant="outline"
              disabled={disabled || (field === 'area' && !governorate)}
              onClick={() => {
                setSearch('')
                setPicker(field)
              }}
            >
              <MapPin className="me-1.5 h-3.5 w-3.5 shrink-0 sm:me-2 sm:h-4 sm:w-4" />
              <span className="truncate">
                {(field === 'governorate' ? governorate : area)
                  ? locationLabel(
                    field === 'governorate' ? governorate : area,
                    i18n.language,
                    field === 'area' ? governorate : undefined,
                    catalog,
                  )
                  : t('postal.select')}
              </span>
            </Button>
          </div>
        ))}
      </div>
      <SmallDialog
        open={!!picker}
        onOpenChange={(open) => {
          if (!open) setPicker(null)
        }}
      >
        <SmallDialogContent layout="structured">
          <SmallDialogHeader layout="structured" className="shrink-0">
            <SmallDialogTitle>
              {t(`postal.${picker ?? 'governorate'}`)}
            </SmallDialogTitle>
          </SmallDialogHeader>
          <SmallDialogBody className="space-y-3">
            <Input
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label={t('common.search')}
              placeholder={t('common.search')}
            />
            <div className="grid gap-1">
              {options
                .filter((x) =>
                  `${x.aliases} ${x.label}`
                    .toLocaleLowerCase()
                    .includes(search.toLocaleLowerCase()),
                )
                .map((option) => (
                  <Button
                    key={option.id}
                    variant="ghost"
                    className="justify-between"
                    onClick={() => {
                      if (picker === 'governorate')
                        onChange(
                          option.id,
                          option.id === governorate ? area : '',
                        )
                      else onChange(governorate, option.id)
                      setPicker(null)
                    }}
                  >
                    {option.label}
                    {option.id === (picker === 'area' ? area : governorate) && (
                      <Check className="h-4 w-4" />
                    )}
                  </Button>
                ))}
            </div>
          </SmallDialogBody>
        </SmallDialogContent>
      </SmallDialog>
    </>
  )
}

export function GovernoratePicker({
  governorate,
  catalog,
  disabled,
  onChange,
}: {
  governorate: string
  catalog: PostalLocationCatalog
  disabled?: boolean
  onChange: (governorate: string) => void
}) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const selectedGovernorate = catalog.governorates.find((entry) => entry.id === governorate)
  const availableGovernorates = catalog.governorates.filter((entry) => entry.isActive)
  const governorates = selectedGovernorate && !selectedGovernorate.isActive
    ? [...availableGovernorates, selectedGovernorate]
    : availableGovernorates
  const options = governorates.map((governorateOption) => ({
    id: governorateOption.id,
    label: `${locationLabel(governorateOption.id, i18n.language, undefined, catalog)}${governorateOption.isActive ? '' : ` — ${t('postal.locationUnavailable')}`}`,
    aliases: `${governorateOption.en} ${governorateOption.ar} ${governorateOption.ku}`,
  }))

  return (
    <div className="space-y-2">
      <label className="text-sm font-medium" htmlFor="postal-branch-governorate">
        {t('postal.governorate')} *
      </label>
      <Button
        id="postal-branch-governorate"
        className="w-full justify-start"
        type="button"
        variant="outline"
        disabled={disabled}
        onClick={() => {
          setSearch('')
          setOpen(true)
        }}
      >
        <MapPin className="me-2 h-4 w-4 shrink-0" />
        {governorate
          ? `${locationLabel(governorate, i18n.language, undefined, catalog)}${selectedGovernorate?.isActive ? '' : ` — ${t('postal.locationUnavailable')}`}`
          : t('postal.select')}
      </Button>
      <SmallDialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setOpen(false)
        }}
      >
        <SmallDialogContent layout="structured">
          <SmallDialogHeader layout="structured" className="shrink-0">
            <SmallDialogTitle>{t('postal.governorate')}</SmallDialogTitle>
          </SmallDialogHeader>
          <SmallDialogBody className="space-y-3">
            <Input
              autoFocus
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              aria-label={t('common.search')}
              placeholder={t('common.search')}
            />
            <div className="grid gap-1">
              {options
                .filter((option) =>
                  `${option.aliases} ${option.label}`
                    .toLocaleLowerCase()
                    .includes(search.toLocaleLowerCase()),
                )
                .map((option) => (
                  <Button
                    key={option.id}
                    type="button"
                    variant="ghost"
                    className="justify-between"
                    disabled={disabled}
                    onClick={() => {
                      onChange(option.id)
                      setOpen(false)
                    }}
                  >
                    {option.label}
                    {option.id === governorate && <Check className="h-4 w-4" />}
                  </Button>
                ))}
            </div>
          </SmallDialogBody>
        </SmallDialogContent>
      </SmallDialog>
    </div>
  )
}

export function BranchPicker({
  scope,
  value,
  label,
  disabled,
  excludedBranchIds,
  fixedBranchId,
  groupInternalExpenseBranches,
  internalExpenseBranchesOnly,
  allowInactive = false,
  required = true,
  onChange,
}: {
  scope: PostalScope
  value: Pick<PostalBranch, 'id' | 'name'> & Partial<Pick<PostalBranch, 'is_primary'>> | null
  label: string
  disabled?: boolean
  excludedBranchIds?: readonly string[]
  fixedBranchId?: string
  groupInternalExpenseBranches?: boolean
  internalExpenseBranchesOnly?: boolean
  allowInactive?: boolean
  required?: boolean
  onChange: (value: PostalBranch) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const pagination = usePaginationState({
    initialPageSize: 20,
    resetOn: [search],
  })
  const groupPagination = usePaginationPageMap({
    initialPages: initialBranchGroupPages,
    initialPageSize: 20,
    resetOn: [search],
  })
  const setTrackedPage = useCallback(
    (page: number | ((page: number) => number)) => groupPagination.setPage('tracked', page),
    [groupPagination.setPage],
  )
  const setOtherPage = useCallback(
    (page: number | ((page: number) => number)) => groupPagination.setPage('other', page),
    [groupPagination.setPage],
  )
  const trackedBranchesQuery = usePostalPage<PostalBranch>(
    {
      ...scope,
      kind: 'branches',
      internalExpenseBranchFilter: 'all',
      search,
      page: groupPagination.pages.tracked,
      pageSize: groupPagination.pageSize,
    },
    open && !!groupInternalExpenseBranches,
  )
  const otherBranchesQuery = usePostalPage<PostalBranch>(
    {
      ...scope,
      kind: 'branches',
      internalExpenseBranchFilter: 'not-tracked',
      search,
      page: groupPagination.pages.other,
      pageSize: groupPagination.pageSize,
    },
    open && !!groupInternalExpenseBranches,
  )
  const query = usePostalPage<PostalBranch>(
    {
      ...scope,
      kind: 'branches',
      branchId: fixedBranchId,
      internalExpenseBranchFilter: internalExpenseBranchesOnly ? (allowInactive ? 'all' : 'active') : undefined,
      search: fixedBranchId ? '' : search,
      page: fixedBranchId ? 1 : pagination.currentPage,
      pageSize: fixedBranchId ? 1 : pagination.pageSize,
    },
    open && !groupInternalExpenseBranches,
  )
  const bounds = usePaginationBounds({
    ...pagination,
    totalCount: query.data?.total,
    isLoading: query.isFetching,
    error: query.error,
  })
  const excludedIds = new Set(excludedBranchIds ?? [])
  const trackedBounds = usePaginationBounds({
    currentPage: groupPagination.pages.tracked,
    setCurrentPage: setTrackedPage,
    totalCount: trackedBranchesQuery.data?.total,
    pageSize: groupPagination.pageSize,
    isLoading: trackedBranchesQuery.isFetching,
    error: trackedBranchesQuery.error,
  })
  const otherBounds = usePaginationBounds({
    currentPage: groupPagination.pages.other,
    setCurrentPage: setOtherPage,
    totalCount: otherBranchesQuery.data?.total,
    pageSize: groupPagination.pageSize,
    isLoading: otherBranchesQuery.isFetching,
    error: otherBranchesQuery.error,
  })
  const renderBranchOption = (branch: PostalBranch) => {
    const selected = value?.id === branch.id
    return (
      <Button
        type="button"
        variant="ghost"
        key={branch.id}
        aria-pressed={selected}
        disabled={(!allowInactive && !branch.active) || excludedIds.has(branch.id)}
        onClick={() => {
          onChange(branch)
          setOpen(false)
        }}
      >
        <span className="flex items-center gap-2">
          <span>{branch.name}</span>
          {branch.is_primary && (
            <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
              <Star className="h-3 w-3" />
              {t('postal.primary')}
            </span>
          )}
        </span>
        {!branch.active
          ? ` (${t('postal.inactive')})`
          : excludedIds.has(branch.id)
            ? ` (${t('postal.bulk.unavailableBranch')})`
            : null}
        {selected && <Check className="h-4 w-4" aria-hidden="true" />}
      </Button>
    )
  }
  return (
    <div className="space-y-2">
      <label className="text-sm font-medium">{label}{required && ' *'}</label>
      <Button
        type="button"
        variant="outline"
        className="w-full justify-start"
        aria-label={value ? `${label} · ${value.name}` : label}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <MapPin className="me-2 h-4 w-4" />
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{value?.name ?? t('postal.select')}</span>
          {value?.is_primary && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
              <Star className="h-3 w-3" />
              {t('postal.primary')}
            </span>
          )}
        </span>
      </Button>
      <SmallDialog open={open} onOpenChange={setOpen}>
        <SmallDialogContent layout="structured">
          <SmallDialogHeader layout="structured" className="shrink-0">
            <SmallDialogTitle>{label}</SmallDialogTitle>
            {!fixedBranchId && (
              <>
                <Input
                  aria-label={t('common.search')}
                  placeholder={t('common.search')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                {!groupInternalExpenseBranches && (
                  <AppPagination
                    currentPage={bounds.currentPage}
                    pageCount={bounds.pageCount}
                    pageSize={pagination.pageSize}
                    totalCount={query.data?.total ?? 0}
                    onPageChange={pagination.setCurrentPage}
                  />
                )}
              </>
            )}
          </SmallDialogHeader>
          <SmallDialogBody>
            {groupInternalExpenseBranches ? (
              <div className="space-y-5">
                <section className="space-y-2" aria-labelledby="postal-tracked-expense-branches">
                  <div className="space-y-2">
                    <h3 id="postal-tracked-expense-branches" className="text-sm font-semibold">
                      {t('postal.internalExpense.track')}
                    </h3>
                    <AppPagination
                      currentPage={trackedBounds.currentPage}
                      pageCount={trackedBounds.pageCount}
                      pageSize={groupPagination.pageSize}
                      totalCount={trackedBranchesQuery.data?.total ?? 0}
                      onPageChange={setTrackedPage}
                    />
                  </div>
                  {trackedBranchesQuery.isFetching ? (
                    <PostalLoading />
                  ) : trackedBranchesQuery.error ? (
                    <PostalError retry={() => void trackedBranchesQuery.refetch()} />
                  ) : trackedBranchesQuery.data?.rows.length ? (
                    <div className="grid gap-1">
                      {trackedBranchesQuery.data.rows.map(renderBranchOption)}
                    </div>
                  ) : (
                    <p className="py-2 text-center text-sm text-muted-foreground" role="status">
                      {t('common.noData')}
                    </p>
                  )}
                </section>
                <section className="space-y-2" aria-labelledby="postal-other-branches">
                  <div className="space-y-2">
                    <h3 id="postal-other-branches" className="text-sm font-semibold">
                      {t('postal.otherBranches')}
                    </h3>
                    <AppPagination
                      currentPage={otherBounds.currentPage}
                      pageCount={otherBounds.pageCount}
                      pageSize={groupPagination.pageSize}
                      totalCount={otherBranchesQuery.data?.total ?? 0}
                      onPageChange={setOtherPage}
                    />
                  </div>
                  {otherBranchesQuery.isFetching ? (
                    <PostalLoading />
                  ) : otherBranchesQuery.error ? (
                    <PostalError retry={() => void otherBranchesQuery.refetch()} />
                  ) : otherBranchesQuery.data?.rows.length ? (
                    <div className="grid gap-1">
                      {otherBranchesQuery.data.rows.map(renderBranchOption)}
                    </div>
                  ) : (
                    <p className="py-2 text-center text-sm text-muted-foreground" role="status">
                      {t('common.noData')}
                    </p>
                  )}
                </section>
              </div>
            ) : query.isFetching ? (
              <PostalLoading />
            ) : query.error ? (
              <PostalError retry={() => void query.refetch()} />
            ) : (
              <div className="grid gap-1">
                {query.data?.rows.map(renderBranchOption)}
                {fixedBranchId && !query.data?.rows.length && (
                  <p className="py-2 text-center text-sm text-muted-foreground" role="status">
                    {t('common.noData')}
                  </p>
                )}
              </div>
            )}
          </SmallDialogBody>
        </SmallDialogContent>
      </SmallDialog>
    </div>
  )
}
