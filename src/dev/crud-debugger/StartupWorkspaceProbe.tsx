import { useLayoutEffect, useRef } from 'react'
import { useAuth } from '@/auth/AuthContext'
import { useWorkspace } from '@/workspace/WorkspaceContext'
import { beginStartupStage, reportStartupWorkspaceReady } from './startup'

export function StartupWorkspaceProbe() {
  const { isLoading: authLoading, isAuthenticated, isSupabaseConfigured, user } = useAuth()
  const { isLoading: workspaceLoading, features } = useWorkspace()
  const authReady = useRef<ReturnType<typeof beginStartupStage>>(undefined)
  const workspaceReady = useRef<ReturnType<typeof beginStartupStage>>(undefined)
  const resolved = useRef(false)

  useLayoutEffect(() => {
    if (resolved.current) return
    authReady.current ??= beginStartupStage('authReady', 'application', { once: 'auth' })
    if (authLoading) return
    authReady.current?.()

    if (!isAuthenticated || !user?.workspaceId) {
      resolved.current = true
      workspaceReady.current?.('cancelled')
      reportStartupWorkspaceReady()
      return
    }

    workspaceReady.current ??= beginStartupStage('workspaceReady', 'application', { once: 'workspace' })
    if (workspaceLoading) return
    resolved.current = true
    workspaceReady.current?.()
    reportStartupWorkspaceReady(isSupabaseConfigured ? features.data_mode : user.workspaceMode)
  }, [authLoading, features.data_mode, isAuthenticated, isSupabaseConfigured, user?.workspaceId, user?.workspaceMode, workspaceLoading])

  return null
}
