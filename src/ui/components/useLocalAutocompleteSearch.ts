import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { queryClient } from '@/query/queryClient'
import { queryKeys } from '@/query/queryKeys'
import { getActiveBusinessUserId, getActiveBusinessUserRole } from '@/lib/network'

const EMPTY_RESULTS: never[] = []

/** A debounced, subscribed SQLite lookup. Never retain results for a different query. */
export function useLocalAutocompleteSearch<T>(
  workspaceId: string | undefined, kind: string, query: string, enabled: boolean,
  scope: unknown, search: (query: string) => Promise<T[]>, delay = 150, minLength = 2,
) {
  const normalized = query.trim()
  const [debounced, setDebounced] = useState('')
  useEffect(() => {
    if (!enabled || normalized.length < minLength) {
      setDebounced('')
      return
    }
    const timer = window.setTimeout(() => setDebounced(normalized), delay)
    return () => window.clearTimeout(timer)
  }, [enabled, normalized, delay, minLength])
  const current = enabled && normalized.length >= minLength && debounced === normalized
  const result = useQuery({
    queryKey: queryKeys.localLookups.search(workspaceId ?? '', kind, { search: debounced, scope }, {
      userId: getActiveBusinessUserId(), role: getActiveBusinessUserRole(workspaceId),
    }),
    queryFn: () => search(debounced),
    enabled: Boolean(workspaceId && current),
    networkMode: 'always',
    placeholderData: undefined,
  }, queryClient)
  return {
    items: current && result.isSuccess && !result.isFetching ? result.data ?? EMPTY_RESULTS : EMPTY_RESULTS,
    isLoading: enabled && normalized.length >= minLength && (!current || result.isLoading || result.isFetching),
    error: current ? result.error : null,
  }
}
