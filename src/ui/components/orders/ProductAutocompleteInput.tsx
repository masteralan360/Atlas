import { StockReservationInfo } from '@/ui/components/inventory/StockReservationInfo'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Check, GitBranch, Loader2, Package } from 'lucide-react'

import { useProductSelectionAccess } from '@/local-db/businessPartners'
import { searchProductAutocompleteSuggestions, type ProductAutocompleteSuggestion } from '@/local-db/productCatalog'
import type { Product } from '@/local-db/models'
import { useOptionalAuth } from '@/auth'
import { Input } from '@/ui/components/input'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/ui/components'
import { cn } from '@/lib/utils'
import { getProductImageDisplayUrl } from '@/lib/productImageStorage'
import { AutocompletePopover } from '@/ui/components/AutocompletePopover'
import { useDebouncedAutocompleteSearch } from '@/ui/components/useDebouncedAutocompleteSearch'
import { useLocalAutocompleteSearch } from '@/ui/components/useLocalAutocompleteSearch'
import { isStrictLocalWorkspaceMode } from '@/workspace/workspaceMode'
import { useLocalProductQuery } from '@/local-db/productSqlite'
import { readSqliteProductParentLabels } from '@/local-db/productCatalogSqlite'

interface ProductAutocompleteInputProps {
    id?: string
    value: string
    onChange: (value: string) => void
    onSelectProduct: (product: Product) => void
    placeholder?: string
    className?: string
    inputClassName?: string
    disabled?: boolean
    hasSelection?: boolean
    allowScrollInModal?: boolean
    linkedLabel?: string
    linkedTooltip?: string
    showLinkedIndicator?: boolean
    storageId?: string
    storageScopeId?: string
    requirePositiveStock?: boolean
    isProductAvailable?: (product: Product) => boolean
    skuLabel?: string
    storageMissing?: boolean
    onStorageMissingClick?: () => void
    storageMissingLabel?: string
}

const getDisplayImageUrl = getProductImageDisplayUrl

function ProductThumbnail({ url, name }: { url?: string; name: string }) {
    const [loadError, setLoadError] = useState(false)

    if (!url || loadError) {
        return (
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-muted/40">
                <Package className="h-3.5 w-3.5 text-muted-foreground" />
            </div>
        )
    }

    return (
        <div className="h-7 w-7 shrink-0 overflow-hidden rounded bg-muted/30">
            <img
                src={getDisplayImageUrl(url)}
                alt={name}
                loading="lazy"
                decoding="async"
                className="h-full w-full object-cover"
                onError={() => setLoadError(true)}
            />
        </div>
    )
}

export function ProductAutocompleteInput({
    id,
    value,
    onChange,
    onSelectProduct,
    placeholder,
    className,
    inputClassName,
    disabled,
    hasSelection,
    allowScrollInModal = false,
    linkedLabel = 'Linked',
    linkedTooltip,
    showLinkedIndicator = true,
    storageId,
    storageScopeId,
    requirePositiveStock = false,
    isProductAvailable,
    skuLabel = 'SKU',
    storageMissing,
    onStorageMissingClick,
    storageMissingLabel = 'Select Storage'
}: ProductAutocompleteInputProps) {
    const { i18n, t } = useTranslation()
    const user = useOptionalAuth()?.user
    const [isFocused, setIsFocused] = useState(false)
    const [justSelected, setJustSelected] = useState(false)
    const [candidateProductIds, setCandidateProductIds] = useState<string[]>([])
    const inputRef = useRef<HTMLInputElement>(null)
    const query = value.trim()
    const normalizedQuery = query.toLocaleLowerCase()
    const latestQueryRef = useRef(query)
    latestQueryRef.current = query
    const selectionAccess = useProductSelectionAccess(user?.workspaceId, user?.id, { candidateProductIds, storageId })
    const excludedStorageIdsKey = [...selectionAccess.storageAccess.excludedStorageIds].sort().join('|')
    const excludedStorageIds = useMemo(
        () => excludedStorageIdsKey ? excludedStorageIdsKey.split('|') : [],
        [excludedStorageIdsKey]
    )
    const excludedCategoryIdsKey = [...selectionAccess.excludedCategoryIds].sort().join('|')
    const excludedCategoryIds = useMemo(
        () => excludedCategoryIdsKey ? excludedCategoryIdsKey.split('|') : [],
        [excludedCategoryIdsKey]
    )
    const waitForInventoryCache = !selectionAccess.storageAccess.isAdmin && excludedStorageIds.length > 0
    const searchProducts = useCallback(async (
        search: string,
        publishPartialResults?: (items: ProductAutocompleteSuggestion[], complete?: boolean) => void,
    ) => {
        const matches = await searchProductAutocompleteSuggestions(
            user?.workspaceId || '',
            search,
            excludedCategoryIds,
            excludedStorageIds,
            (items, complete) => {
                if (latestQueryRef.current === search) {
                    setCandidateProductIds(items.map((product) => product.id))
                }
                publishPartialResults?.(items, complete)
            },
            waitForInventoryCache,
            storageScopeId ? { storageId: storageScopeId, requirePositiveStock } : undefined,
        )
        if (latestQueryRef.current === search) {
            setCandidateProductIds(matches.map((product) => product.id))
        }
        return matches
    }, [excludedCategoryIds, excludedStorageIds, requirePositiveStock, storageScopeId, user?.workspaceId, waitForInventoryCache])
    const storageScopeKey = `${storageScopeId || ''}:${requirePositiveStock ? 'positive' : 'any'}`
    useEffect(() => {
        setCandidateProductIds([])
    }, [storageScopeKey])
    const local = isStrictLocalWorkspaceMode(user?.workspaceId)
    const searchEnabled = isFocused && !justSelected && Boolean(user?.workspaceId)
        && selectionAccess.storageAccess.isReady !== false
    const remoteResult = useDebouncedAutocompleteSearch(
        query,
        !local && searchEnabled,
        searchProducts,
        150,
        2,
        storageScopeKey,
    )
    const searchLocalProducts = useCallback((search: string) => searchProductAutocompleteSuggestions(
        user?.workspaceId || '', search, excludedCategoryIds, excludedStorageIds, undefined, false,
        storageScopeId ? { storageId: storageScopeId, requirePositiveStock } : undefined,
    ), [user?.workspaceId, excludedCategoryIds, excludedStorageIds, storageScopeId, requirePositiveStock])
    const localResult = useLocalAutocompleteSearch(user?.workspaceId, 'products', query,
        local && searchEnabled && selectionAccess.categoryAccessReady && selectionAccess.serviceAccessReady,
        [excludedCategoryIds, excludedStorageIds, storageScopeKey, selectionAccess.storageAccess.isAdmin,
            selectionAccess.serviceAccessKey], searchLocalProducts)
    const remoteSearch = local ? localResult : remoteResult
    useEffect(() => {
        if (local) setCandidateProductIds(localResult.items.map(product => product.id))
    }, [local, localResult.items])
    const candidatesCurrent = !local || candidateProductIds.length === remoteSearch.items.length
        && candidateProductIds.every(id => remoteSearch.items.some(product => product.id === id))
    const parentIds = useMemo(() => [...new Set(remoteSearch.items
        .map(product => product.parentProductId).filter((id): id is string => Boolean(id)))].sort(), [remoteSearch.items])
    const parentScope = useMemo(() => ({
        isAdmin: selectionAccess.storageAccess.isAdmin,
        excludedStorageIds, excludedCategoryIds, serviceIds: selectionAccess.serviceAccessKey,
    }), [selectionAccess.storageAccess.isAdmin, excludedStorageIds, excludedCategoryIds, selectionAccess.serviceAccessKey])
    const parentLabels = useLocalProductQuery(user?.workspaceId, 'autocomplete-parent-labels', [parentIds, parentScope],
        id => readSqliteProductParentLabels(id, parentIds, parentScope), local && parentIds.length > 0)
    const parentNameById = useMemo(() => new Map((parentLabels.data ?? []).map(row => [row.id, row.name])), [parentLabels.data])
    const isSearchLoading = remoteSearch.isLoading
        || (local && remoteSearch.items.length > 0 && !candidatesCurrent)
        || (local && isFocused && normalizedQuery.length >= 2
            && (!selectionAccess.categoryAccessReady || !selectionAccess.serviceAccessReady)
            && !selectionAccess.selectionError)
        || (isFocused && normalizedQuery.length >= 2 && selectionAccess.storageAccess.isReady === false
            && (!local || !selectionAccess.selectionError))
        || (local && remoteSearch.items.length > 0 && !selectionAccess.selectionReady && !selectionAccess.selectionError)
        || (remoteSearch.items.length > 0 && selectionAccess.inventoryLoading && !selectionAccess.selectionError)
    const selectableProducts = useMemo(
        () => !candidatesCurrent ? [] : selectionAccess.filterProducts(remoteSearch.items).filter((product) => !isProductAvailable || isProductAvailable(product)),
        [candidatesCurrent, isProductAvailable, remoteSearch.items, selectionAccess]
    )
    const filtered = useMemo(() => selectableProducts.slice(0, 8), [selectableProducts])
    const productById = useMemo(
        () => new Map<string, ProductAutocompleteSuggestion>(selectableProducts.map((product) => [product.id, product])),
        [selectableProducts]
    )

    const showDropdown = isFocused && !justSelected && Boolean(user?.workspaceId) && (
        isSearchLoading
        || Boolean(remoteSearch.error)
        || filtered.length > 0
        || normalizedQuery.length >= 2
    )
    const shouldShowLinkedIndicator = Boolean(hasSelection && !storageMissing && showLinkedIndicator)

    const handleSelect = useCallback((product: Product) => {
        if (!selectionAccess.canSelectProduct(product) || (isProductAvailable && !isProductAvailable(product))) {
            return
        }
        setCandidateProductIds([])
        setJustSelected(true)
        setIsFocused(false)
        onChange(product.name)
        onSelectProduct(product)
    }, [isProductAvailable, onChange, onSelectProduct, selectionAccess])

    useEffect(() => {
        if (justSelected) {
            const timeout = setTimeout(() => setJustSelected(false), 200)
            return () => clearTimeout(timeout)
        }
    }, [justSelected])

    const handleFocus = () => {
        if (storageMissing) {
            onStorageMissingClick?.()
            return
        }
        setIsFocused(true)
    }

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        if (storageMissing) {
            onStorageMissingClick?.()
            return
        }
        setCandidateProductIds([])
        setJustSelected(false)
        setIsFocused(true)
        onChange(e.target.value)
    }

    const linkedIndicator = (
        <div
            tabIndex={linkedTooltip ? 0 : undefined}
            aria-label={linkedLabel}
            className={cn(
                'absolute right-2 top-1/2 max-w-24 -translate-y-1/2 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring',
                linkedTooltip && 'cursor-help'
            )}
        >
            <span className="flex min-w-0 items-center gap-1 rounded-full bg-green-500/10 px-2 py-0.5 text-[11px] font-medium text-green-600 dark:text-green-400">
                <Check className="h-3 w-3 shrink-0" />
                <span className="truncate">{linkedLabel}</span>
            </span>
        </div>
    )

    return (
        <AutocompletePopover
            open={showDropdown}
            onOpenChange={(open) => {
                setIsFocused(open)
            }}
            allowScrollInModal={allowScrollInModal}
            className="w-[max(var(--radix-popover-trigger-width),18rem)]"
            anchor={(
                <div data-autocomplete-popover-anchor className={cn('relative w-full group', className)}>
                    <Input
                        id={id}
                        ref={inputRef}
                        value={value}
                        onChange={handleInputChange}
                        onFocus={handleFocus}
                        placeholder={placeholder}
                        disabled={Boolean(disabled || storageMissing)}
                        aria-busy={isSearchLoading || undefined}
                        className={cn(
                            'flex-1',
                            inputClassName,
                            shouldShowLinkedIndicator && 'pr-28',
                            hasSelection && !storageMissing && 'border-green-500/50 bg-green-50/30 dark:bg-green-950/10',
                            storageMissing && 'border-red-500/50 bg-red-50/30 dark:bg-red-950/10'
                        )}
                    />
                    {shouldShowLinkedIndicator && (
                        linkedTooltip ? (
                            <TooltipProvider delayDuration={150}>
                                <Tooltip>
                                    <TooltipTrigger asChild>{linkedIndicator}</TooltipTrigger>
                                    <TooltipContent side="top" align="end" className="max-w-xs break-words text-xs">
                                        {linkedTooltip}
                                    </TooltipContent>
                                </Tooltip>
                            </TooltipProvider>
                        ) : linkedIndicator
                    )}
                    {storageMissing && (
                        <div className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 transition-opacity">
                            <span className="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-600 dark:text-red-400">
                                <AlertTriangle className="h-3 w-3" />
                                {i18n.language?.startsWith('ar') || i18n.language?.startsWith('ku') ? null : storageMissingLabel}
                            </span>
                        </div>
                    )}
                </div>
            )}
        >
            <div className="rounded-xl border bg-popover shadow-lg">
                    {isSearchLoading ? (
                        <div role="status" className="flex items-center justify-center gap-2 px-3 py-4 text-sm text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin" />
                            {t('common.autocomplete.searching')}
                        </div>
                    ) : remoteSearch.error || (local && selectionAccess.selectionError) ? (
                        <div role="status" className="px-3 py-4 text-center text-sm text-muted-foreground">
                            {t('common.autocomplete.searchFailed')}
                        </div>
                    ) : null}
                    {filtered.map((product) => (
                        <button
                            key={product.id}
                            type="button"
                            className="flex w-full min-w-0 items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors hover:bg-accent focus:bg-accent focus:outline-none"
                            onMouseDown={(e) => {
                                e.preventDefault()
                                handleSelect(product)
                            }}
                        >
                            <ProductThumbnail url={product.imageUrl} name={product.name} />
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5"><span className="break-words font-medium">{product.name}</span>{product.parentProductId && <span className="inline-flex items-center gap-1 rounded-md border border-primary/20 bg-primary/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-primary"><GitBranch className="h-3 w-3" />{t('products.variants.variant', { defaultValue: 'Variant' })}</span>}</div>
                                {product.sku ? (
                                    <div className="break-words text-xs text-muted-foreground">{skuLabel}: {product.sku}</div>
                                ) : null}
                                <StockReservationInfo workspaceId={user?.workspaceId} productId={product.id} storageId={storageId || storageScopeId} interactive={false} hideWhenUnreserved />
                                {product.parentProductId && (productById.get(product.parentProductId)?.name || parentNameById.get(product.parentProductId)) && (
                                    <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{t('products.variants.variantOf', { defaultValue: 'Variant of' })}: {productById.get(product.parentProductId)?.name || parentNameById.get(product.parentProductId)}</div>
                                )}
                            </div>
                        </button>
                    ))}
                    {!isSearchLoading && !remoteSearch.error && !(local && selectionAccess.selectionError) && filtered.length === 0 && normalizedQuery.length >= 2 ? (
                        <div role="status" className="px-3 py-4 text-center text-sm text-muted-foreground">
                            {t('common.autocomplete.noResults')}
                        </div>
                    ) : null}
                </div>
        </AutocompletePopover>
    )
}
