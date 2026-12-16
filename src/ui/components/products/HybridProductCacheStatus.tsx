import { AlertTriangle, CircleAlert, CircleCheck, Loader2, RefreshCw, WifiOff } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { cn, formatDateTime } from '@/lib/utils'
import { manuallySynchronizeHybridProductCache, useHybridProductCacheStatus } from '@/local-db'

interface HybridProductCacheStatusProps {
  workspaceId?: string
  isHybridMode: boolean
  online: boolean
  compact?: boolean
}

const statusStyles = {
  not_synchronized: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  synchronizing: 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300',
  up_to_date: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  out_of_date: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  offline: 'border-slate-500/30 bg-slate-500/10 text-slate-700 dark:text-slate-300',
  failed: 'border-destructive/30 bg-destructive/10 text-destructive',
} as const

export function HybridProductCacheStatus({ workspaceId, isHybridMode, online, compact = false }: HybridProductCacheStatusProps) {
  const { t } = useTranslation()
  const [manualSyncPending, setManualSyncPending] = useState(false)
  const status = useHybridProductCacheStatus(workspaceId, isHybridMode, online)
  if (!isHybridMode || status.state === 'disabled') return null

  const Icon = status.state === 'not_synchronized'
    ? CircleAlert
    : status.state === 'synchronizing'
      ? Loader2
      : status.state === 'up_to_date'
        ? CircleCheck
        : status.state === 'out_of_date'
          ? AlertTriangle
            : status.state === 'offline'
              ? WifiOff
              : CircleAlert
  const stateLabel = t(`products.offlineProductCache.states.${status.state}`)
  const lastSyncLabel = status.lastSyncedAt
    ? t('products.offlineProductCache.lastSuccessfulSync', { date: formatDateTime(status.lastSyncedAt) })
    : null
  const syncActionLabel = t(online
    ? 'products.offlineProductCache.syncNow'
    : 'products.offlineProductCache.syncRequiresOnline')
  const canSync = Boolean(workspaceId && online
    && status.state !== 'synchronizing'
    && !manualSyncPending)
  const handleManualSync = async () => {
    if (!workspaceId || !canSync) return
    setManualSyncPending(true)
    try {
      await manuallySynchronizeHybridProductCache(workspaceId)
    } catch (error) {
      console.error('[HybridProductCache] Manual product cache synchronization failed:', error)
    } finally {
      setManualSyncPending(false)
    }
  }

  return (
    <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 text-xs', compact ? 'min-w-0' : 'mt-2')}>
      <button
        type="button"
        onClick={handleManualSync}
        disabled={!canSync}
        aria-busy={status.state === 'synchronizing' || manualSyncPending}
        title={[stateLabel, syncActionLabel, lastSyncLabel].filter(Boolean).join(' · ')}
        className={cn(
          'inline-flex min-w-0 items-center gap-1.5 rounded-full border font-semibold transition-colors hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-70',
          compact ? 'max-w-full whitespace-nowrap px-2 py-0.5 text-[10px]' : 'px-2.5 py-1',
          statusStyles[status.state],
        )}
      >
        <Icon className={cn('shrink-0', compact ? 'h-3 w-3' : 'h-3.5 w-3.5', status.state === 'synchronizing' && 'animate-spin')} />
        <span className="truncate">{stateLabel}</span>
        {status.state === 'synchronizing' && (
          <span className="shrink-0 tabular-nums">{status.progressPercent ?? 0}%</span>
        )}
        {online && status.state !== 'synchronizing' && (
          <RefreshCw className={cn('shrink-0 opacity-70', compact ? 'h-2.5 w-2.5' : 'h-3 w-3')} />
        )}
      </button>
      {!compact && lastSyncLabel && status.state !== 'not_synchronized' && (
        <span className="text-muted-foreground">
          {lastSyncLabel}
        </span>
      )}
    </div>
  )
}
