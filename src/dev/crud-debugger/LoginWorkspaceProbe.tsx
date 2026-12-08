import { createContext, useContext, useEffect, type ReactNode } from 'react'
import { useLocation } from 'wouter'
import { useAuth } from '@/auth/AuthContext'
import { parseLangFromHash } from '@/lib/i18nRouting'
import { useWorkspacePermissions } from '@/permissions'
import { useWorkspace } from '@/workspace/WorkspaceContext'
import { isLoginTraceActive, reportLoginLanding, reportLoginSessionEnded, reportLoginWorkspace, type LoginLanding, type LoginTraceOutcome } from './login'

const LoginEntryContext = createContext(true)

export function LoginEntryGate({ ready, children }: { ready: boolean; children: ReactNode }) {
  const parentReady = useContext(LoginEntryContext)
  return <LoginEntryContext.Provider value={parentReady && ready}>{children}</LoginEntryContext.Provider>
}

export function LoginWorkspaceProbe() {
  const { isAuthenticated, isLoading: authLoading, isSupabaseConfigured, user } = useAuth()
  const { features, isLoading: workspaceLoading } = useWorkspace()
  const { isLoading: permissionsLoading } = useWorkspacePermissions()
  const workspaceId = user?.workspaceId ?? ''
  const mode = (isSupabaseConfigured ? features.data_mode : user?.workspaceMode) ?? 'unknown'

  useEffect(() => {
    if (authLoading) return
    if (!isAuthenticated) {
      reportLoginSessionEnded()
      return
    }
    reportLoginWorkspace({ workspaceId, mode, workspaceReady: !workspaceLoading, permissionsReady: !permissionsLoading })
  }, [authLoading, isAuthenticated, mode, permissionsLoading, workspaceId, workspaceLoading])

  return null
}

export function LoginLandingProbe({ page, outcome }: { page: LoginLanding; outcome?: LoginTraceOutcome }) {
  const { user, isAuthenticated, isLoading: authLoading } = useAuth()
  const [location] = useLocation()
  const canEnter = useContext(LoginEntryContext)
  const workspaceId = user?.workspaceId ?? ''

  useEffect(() => {
    if (!outcome || !canEnter || !isAuthenticated || authLoading || !isLoginTraceActive()) return
    let mounted = true
    const isCurrent = () => mounted && parseLangFromHash(window.location.hash.slice(1) || '/').path === location
    // Let landing redirects take effect and give the committed content a frame before completing.
    let paintFrame: number | undefined
    const frame = window.requestAnimationFrame(() => {
      paintFrame = window.requestAnimationFrame(() => {
        if (isCurrent()) reportLoginLanding({ workspaceId, page, outcome, isCurrent })
      })
    })
    return () => {
      mounted = false
      window.cancelAnimationFrame(frame)
      if (paintFrame !== undefined) window.cancelAnimationFrame(paintFrame)
    }
  }, [authLoading, canEnter, isAuthenticated, location, outcome, page, workspaceId])

  return null
}
