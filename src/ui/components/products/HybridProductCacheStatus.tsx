import { AlertTriangle, CircleAlert, CircleCheck, Loader2, WifiOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn, formatDateTime } from '@/lib/utils'
import { useHybridProductCacheStatus } from '@/local-db'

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

  return (
    <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 text-xs', compact ? 'min-w-0' : 'mt-2')}>
      <span className={cn(
        'inline-flex min-w-0 items-center gap-1.5 rounded-full border font-semibold',
        compact ? 'max-w-full whitespace-nowrap px-2 py-0.5 text-[10px]' : 'px-2.5 py-1',
        statusStyles[status.state],
      )} title={compact ? [stateLabel, lastSyncLabel].filter(Boolean).join(' · ') : undefined}>
        <Icon className={cn('shrink-0', compact ? 'h-3 w-3' : 'h-3.5 w-3.5', status.state === 'synchronizing' && 'animate-spin')} />
        <span className="truncate">{stateLabel}</span>
        {status.state === 'synchronizing' && (
          <span className="shrink-0 tabular-nums">{status.progressPercent ?? 0}%</span>
        )}
      </span>
      {!compact && lastSyncLabel && status.state !== 'not_synchronized' && (
        <span className="text-muted-foreground">
          {lastSyncLabel}
        </span>
      )}
    </div>
  )
}
