import { useMemo, useState } from 'react'
import { ChevronDown, Tag, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { Category } from '@/local-db/models'
import { Button, Checkbox, Input, Popover, PopoverContent, PopoverTrigger } from '@/ui/components'

interface ProductCategoryMultiSelectProps {
  categories: readonly Category[]
  value: readonly string[]
  onChange: (categoryIds: string[]) => void
  disabled?: boolean
  id?: string
  className?: string
}

/** Multi-select for product taxonomy categories. Unknown saved IDs stay visible until explicitly cleared. */
export function ProductCategoryMultiSelect({
  categories,
  value,
  onChange,
  disabled = false,
  id,
  className,
}: ProductCategoryMultiSelectProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const selectedIds = useMemo(() => [...new Set(value.filter(Boolean))], [value])
  const categoryById = useMemo(() => new Map(categories.map((category) => [category.id, category])), [categories])
  const normalizedSearch = search.trim().toLocaleLowerCase()
  const visibleCategories = categories
    .filter((category) => !category.isDeleted)
    .filter((category) => !normalizedSearch || category.name.toLocaleLowerCase().includes(normalizedSearch))
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
  const selectedLabels = selectedIds.map((categoryId) => categoryById.get(categoryId)?.name || categoryId)
  const summary = selectedLabels.length
    ? selectedLabels.join(', ')
    : t('categories.noCategory')

  const toggleCategory = (categoryId: string, checked: boolean) => {
    if (checked) onChange([...new Set([...selectedIds, categoryId])])
    else onChange(selectedIds.filter((idValue) => idValue !== categoryId))
  }

  return (
    <Popover open={open} onOpenChange={(nextOpen) => {
      setOpen(nextOpen)
      if (!nextOpen) setSearch('')
    }}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          disabled={disabled}
          className={`h-12 w-full justify-between gap-3 rounded-xl border-border/80 bg-background/80 text-left font-normal shadow-sm shadow-black/[0.03] hover:bg-background ${className ?? ''}`}
          aria-label={t('products.form.selectCategories')}
        >
          <span className="flex min-w-0 items-center gap-2">
            <Tag className="h-4 w-4 shrink-0 text-primary/60" />
            <span className="truncate">{summary}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
            {selectedIds.length > 0 && <span className="text-xs">{selectedIds.length}</span>}
            <ChevronDown className="h-4 w-4" />
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(22rem,calc(100vw-2rem))] p-3">
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t('products.form.searchCategories')}
          aria-label={t('products.form.searchCategories')}
          className="mb-2 h-10 rounded-lg"
        />
        <div className="max-h-64 space-y-1 overflow-y-auto">
          {visibleCategories.map((category) => {
            const checked = selectedIds.includes(category.id)
            return (
              <label key={category.id} className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-sm hover:bg-muted/60">
                <Checkbox checked={checked} allowViewer onCheckedChange={(next) => toggleCategory(category.id, next === true)} />
                <span className="min-w-0 flex-1 truncate">{category.name}</span>
              </label>
            )
          })}
          {visibleCategories.length === 0 && (
            <p className="px-2 py-4 text-center text-sm text-muted-foreground">
              {t('products.form.noCategoriesFound')}
            </p>
          )}
        </div>
        {selectedIds.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
            <span className="text-xs text-muted-foreground">
              {t('products.form.categoriesSelected', { count: selectedIds.length })}
            </span>
            <Button type="button" variant="ghost" size="sm" className="h-8 gap-1 px-2" onClick={() => onChange([])}>
              <X className="h-3.5 w-3.5" />
              {t('products.form.clearCategories')}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
