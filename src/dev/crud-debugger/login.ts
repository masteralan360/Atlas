import { isCrudDebuggerEnabled, startCrudTrace, type CrudStageLayer, type CrudWorkspaceMode } from './trace'

export type LoginTraceOutcome = 'success' | 'failure' | 'cancelled'
type Span = (status?: LoginTraceOutcome) => void
export type LoginLanding = 'dashboard' | 'modules' | 'coach' | 'postal' | 'locked' | 'registration' | 'configuration'

type WorkspaceReadiness = {
  workspaceId: string
  mode: CrudWorkspaceMode
  workspaceReady: boolean
  permissionsReady: boolean
}

type LandingReadiness = {
  workspaceId: string
  page: LoginLanding
  outcome: LoginTraceOutcome
  isCurrent: () => boolean
}

type LoginCapture = {
  trace: NonNullable<ReturnType<typeof startCrudTrace>>
  endCredentials: Span
  submitted: boolean
  workspace?: WorkspaceReadiness
  landing?: LandingReadiness
  location?: { workspaceId: string; ready: boolean; endStage?: Span }
  endWorkspace?: Span
  endPermissions?: Span
  endLanding?: Span
  stageCount: number
  seen: Set<string>
}

let capture: LoginCapture | undefined

function getCapture() {
  return capture?.trace.isActive() ? capture : undefined
}

function cancelLoginOnPageExit() {
  finishLoginTrace('cancelled')
}

export function finishLoginTrace(status: LoginTraceOutcome) {
  const current = capture
  if (!current) return
  capture = undefined
  if (typeof window !== 'undefined') window.removeEventListener('pagehide', cancelLoginOnPageExit)
  current.endCredentials(status)
  current.endWorkspace?.(status)
  current.endPermissions?.(status)
  current.endLanding?.(status)
  current.location?.endStage?.(status)
  current.trace.finish(status)
}

function finishIfReady(current: LoginCapture) {
  const { workspace, landing, location, submitted } = current
  if (!submitted || !workspace || !landing || workspace.workspaceId !== landing.workspaceId || !landing.isCurrent()) return
  if (landing.outcome === 'success' && (
    !workspace.workspaceReady || !workspace.permissionsReady || location?.workspaceId !== workspace.workspaceId || !location.ready
  )) return

  current.trace.handle.setWorkspaceMode(workspace.mode)
  current.trace.startStage(`crudDebugger.login.stages.${landing.page}`, 'response')(
    landing.outcome,
  )
  finishLoginTrace(landing.outcome)
}

export function beginLoginTrace() {
  if (!isCrudDebuggerEnabled()) return undefined
  finishLoginTrace('cancelled')
  const trace = startCrudTrace({ action: 'login', entityKey: 'workspace' })
  if (!trace) return undefined

  const current: LoginCapture = {
    trace,
    endCredentials: trace.startStage('crudDebugger.login.stages.credentials', 'application'),
    submitted: false,
    stageCount: 0,
    seen: new Set(),
  }
  capture = current
  if (typeof window !== 'undefined') window.addEventListener('pagehide', cancelLoginOnPageExit)
  return {
    credentialsAccepted() {
      if (getCapture() === current) current.endCredentials()
    },
    submitted() {
      if (getCapture() !== current) return
      current.submitted = true
      finishIfReady(current)
    },
    failed() {
      if (getCapture() === current) finishLoginTrace('failure')
    },
  }
}

export function reportLoginSessionEnded() {
  const current = getCapture()
  if (current?.submitted && current.workspace) finishLoginTrace('cancelled')
}

export function reportLoginWorkspace(workspace: WorkspaceReadiness) {
  const current = getCapture()
  if (!current) return
  if (current.workspace && current.workspace.workspaceId !== workspace.workspaceId) {
    current.endWorkspace?.('cancelled')
    current.endPermissions?.('cancelled')
    current.endLanding?.('cancelled')
    current.endWorkspace = undefined
    current.endPermissions = undefined
    current.endLanding = undefined
  }
  current.workspace = workspace
  current.endWorkspace ??= current.trace.startStage('crudDebugger.login.stages.workspace', 'application')
  current.endPermissions ??= current.trace.startStage('crudDebugger.login.stages.permissions', 'application')
  if (workspace.workspaceReady) current.endWorkspace()
  if (workspace.permissionsReady) current.endPermissions()
  if (workspace.workspaceReady && workspace.permissionsReady) {
    current.endLanding ??= current.trace.startStage('crudDebugger.login.stages.entry', 'application')
  }
  finishIfReady(current)
}

export function reportLoginLanding(landing: LandingReadiness) {
  const current = getCapture()
  if (!current) return
  current.landing = landing
  finishIfReady(current)
}

export function reportLoginLocation(workspaceId: string, ready: boolean) {
  const current = getCapture()
  if (!current) return
  if (current.location?.workspaceId !== workspaceId) {
    current.location?.endStage?.('cancelled')
    current.location = { workspaceId, ready }
  }
  current.location.ready = ready
  if (ready) {
    current.location.endStage?.()
    current.location.endStage = undefined
  } else {
    current.location.endStage ??= current.trace.startStage('crudDebugger.login.stages.workspaceLocation', 'interaction')
  }
  finishIfReady(current)
}

export function beginLoginStage(labelKey: string, layer: CrudStageLayer, options?: { details?: string; once?: string }) {
  const current = getCapture()
  if (!current || current.stageCount >= 160) return undefined
  if (options?.once) {
    if (current.seen.has(options.once)) return undefined
    current.seen.add(options.once)
  }
  current.stageCount += 1
  return current.trace.startStage(labelKey, layer, options)
}

export function isLoginTraceActive() {
  return Boolean(getCapture())
}
