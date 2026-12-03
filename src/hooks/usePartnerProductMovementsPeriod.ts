import { useCallback, useEffect, useMemo, useState } from 'react'

import { supabase } from '@/auth/supabase'
import type { BusinessPartner } from '@/local-db/models'
import type { PartnerProductMovementsStatement } from '@/lib/partnerProductMovements'
import type { PartnerAccountStatementPeriod } from '@/lib/partnerAccountStatement'
import { PARTNER_PRODUCT_MOVEMENTS_FRESHNESS_TABLE_NAMES } from '@/lib/partnerProductMovementsLiveData'
import {
  cancelWorkspaceDataHydration,
  completeWorkspaceDataHydration,
  failWorkspaceDataHydration,
  recordWorkspaceDataFetch,
  startWorkspaceDataHydration,
  updateWorkspaceDataHydrationProgress
} from '@/workspace/workspaceDataFreshness'

type StatementResponse = {
  partner: Pick<BusinessPartner, 'id' | 'workspaceId' | 'partnerName' | 'phone' | 'address' | 'city' | 'defaultCurrency'>
  statement: PartnerProductMovementsStatement
}

type LoadState = {
  key: string | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  response: StatementResponse | null
  error: Error | null
}

const STATEMENT_REQUEST_TIMEOUT_MS = 30_000

function isRequestTimeout(error: unknown) {
  if (!error || typeof error !== 'object') return false
  const context = (error as { context?: unknown }).context
  return Boolean(context && typeof context === 'object' && (context as { name?: unknown }).name === 'AbortError')
}

function normalizeError(error: unknown) {
  if (isRequestTimeout(error)) return new Error('Partner product movements statement request timed out')
  return error instanceof Error ? error : new Error('Partner product movements statement could not be loaded')
}

export function usePartnerProductMovementsPeriod(
  workspaceId: string | undefined,
  partnerId: string | null,
  period: PartnerAccountStatementPeriod,
  options: { enabled: boolean; accumulateProducts: boolean }
) {
  const [retryGeneration, setRetryGeneration] = useState(0)
  const [state, setState] = useState<LoadState>({ key: null, status: 'idle', response: null, error: null })
  const periodKey = useMemo(() => JSON.stringify({
    workspaceId,
    partnerId,
    period,
    accumulateProducts: options.accumulateProducts
  }), [options.accumulateProducts, partnerId, period, workspaceId])
  const requestKey = options.enabled && workspaceId && partnerId
    ? `${periodKey}:${retryGeneration}`
    : null

  useEffect(() => {
    if (!requestKey || !workspaceId || !partnerId) return

    let cancelled = false
    let hydrationFinished = false
    const controller = new AbortController()
    const operationId = crypto.randomUUID()
    const tableName = PARTNER_PRODUCT_MOVEMENTS_FRESHNESS_TABLE_NAMES[0]
    startWorkspaceDataHydration(workspaceId, 'supabase', tableName, operationId)
    updateWorkspaceDataHydrationProgress(workspaceId, 'supabase', tableName, 0, operationId)
    setState({ key: requestKey, status: 'loading', response: null, error: null })

    void supabase.functions.invoke<StatementResponse>('partner-product-movements-statement', {
      body: {
        workspaceId,
        partnerId,
        period,
        accumulateProducts: options.accumulateProducts
      },
      signal: controller.signal,
      timeout: STATEMENT_REQUEST_TIMEOUT_MS
    }).then(({ data, error }) => {
      if (error) throw error
      if (!data || data.partner?.id !== partnerId || !Array.isArray(data.statement?.entries)
        || !Array.isArray(data.statement.quantityTotals) || !Array.isArray(data.statement.commissionTotals)) {
        throw new Error('Partner product movements statement response was incomplete')
      }
      if (cancelled) return
      updateWorkspaceDataHydrationProgress(workspaceId, 'supabase', tableName, 1, operationId)
      completeWorkspaceDataHydration(workspaceId, 'supabase', tableName, undefined, operationId)
      recordWorkspaceDataFetch(workspaceId, 'supabase', undefined, tableName)
      hydrationFinished = true
      setState({ key: requestKey, status: 'ready', response: data, error: null })
    }).catch((error: unknown) => {
      if (cancelled || controller.signal.aborted) {
        cancelWorkspaceDataHydration(workspaceId, 'supabase', tableName, operationId)
        return
      }
      failWorkspaceDataHydration(workspaceId, 'supabase', tableName, undefined, operationId)
      hydrationFinished = true
      setState({ key: requestKey, status: 'error', response: null, error: normalizeError(error) })
    })

    return () => {
      cancelled = true
      controller.abort()
      if (!hydrationFinished) cancelWorkspaceDataHydration(workspaceId, 'supabase', tableName, operationId)
    }
  }, [options.accumulateProducts, partnerId, period, requestKey, workspaceId])

  const response = state.key === requestKey && state.status === 'ready' ? state.response : null
  const isLoading = Boolean(requestKey && (state.key !== requestKey || state.status === 'loading'))

  return {
    partner: response?.partner,
    statement: response?.statement ?? null,
    isLoading,
    error: state.key === requestKey && state.status === 'error' ? state.error : null,
    retry: useCallback(() => setRetryGeneration((generation) => generation + 1), [])
  }
}
