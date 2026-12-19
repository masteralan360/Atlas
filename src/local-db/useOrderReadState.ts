import { useQuery } from '@tanstack/react-query'
import { useLiveQuery } from 'dexie-react-hooks'
import { queryKeys } from '@/query/queryKeys'
import { localOrderWorkspace } from './orderSqlite'

export function useOrderReadState<T>(
  workspaceId: string | undefined, feature: string, read: () => T | Promise<T>, deps: readonly unknown[]
) {
  const local = localOrderWorkspace(workspaceId)
  const scope = deps.filter(value => typeof value !== 'function')
    .map(value => value instanceof Set ? [...value].sort() : value)
  const result = useQuery({
    queryKey: queryKeys.orders.localRead(local ?? 'unscoped', feature, scope),
    queryFn: async () => ({ value: await read() }),
    enabled: Boolean(local),
    networkMode: 'always',
    placeholderData: undefined,
  })
  const cached = useLiveQuery(() => local ? undefined : read(), [local, ...deps])
  return local
    ? { data: result.data?.value, error: result.error }
    : { data: cached, error: null }
}
