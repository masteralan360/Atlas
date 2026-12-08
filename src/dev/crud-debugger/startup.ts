import { setCrudDebuggerEnabled, startCrudTrace, type CrudStageLayer, type CrudWorkspaceMode } from './trace'

export const startupTraceEntity = 'atlasStartup'
const storageKey = 'atlas:dev:record-next-startup'
const backgroundWindowMs = 6_000
const captureLimitMs = 60_000
const stageLimit = 160

type Outcome = 'success' | 'failure' | 'cancelled'
type StartupStage =
  | 'entry' | 'language' | 'appImports' | 'deviceServices' | 'rootCommit'
  | 'authReady' | 'workspaceReady' | 'dashboardCommit' | 'supabaseRequest'
  | 'hydrationQueue' | 'tableHydration' | 'sync' | 'modulePreload' | 'sqliteHydration'
  | 'indexedDbRead' | 'indexedDbWrite'

type StartupCapture = {
  trace: NonNullable<ReturnType<typeof startCrudTrace>>
  deadline: ReturnType<typeof setTimeout>
  backgroundWindow?: ReturnType<typeof setTimeout>
  accepting: boolean
  ready: boolean
  pending: number
  stageCount: number
  seen: Set<string>
}

let capture: StartupCapture | undefined

export function isStartupCaptureArmed() {
  if (!import.meta.env.DEV || typeof window === 'undefined') return false
  try {
    return window.sessionStorage.getItem(storageKey) === 'true'
  } catch {
    return false
  }
}

export function setStartupCaptureArmed(armed: boolean) {
  if (!import.meta.env.DEV || typeof window === 'undefined') return false
  try {
    if (armed) window.sessionStorage.setItem(storageKey, 'true')
    else window.sessionStorage.removeItem(storageKey)
    return true
  } catch {
    return false
  }
}

export function startStartupCapture() {
  if (capture || !isStartupCaptureArmed() || !setStartupCaptureArmed(false)) return
  setCrudDebuggerEnabled(true)
  const trace = startCrudTrace({ action: 'load', entityKey: startupTraceEntity, navigationStart: true })
  if (!trace) return

  trace.startStage('crudDebugger.startup.stages.entry', 'application', { fromNavigation: true })()
  capture = {
    trace,
    deadline: setTimeout(() => finishStartupCapture(capture?.ready ? 'success' : 'cancelled'), captureLimitMs),
    accepting: true,
    ready: false,
    pending: 0,
    stageCount: 1,
    seen: new Set()
  }
}

export function finishStartupCapture(outcome: Outcome) {
  const current = capture
  if (!current) return
  capture = undefined
  clearTimeout(current.deadline)
  clearTimeout(current.backgroundWindow)
  current.trace.finish(outcome)
}

export function reportStartupWorkspaceReady(mode?: CrudWorkspaceMode) {
  const current = capture
  if (!current || current.ready || !current.trace.isActive()) return
  current.ready = true
  if (mode) current.trace.handle.setWorkspaceMode(mode)
  current.backgroundWindow = setTimeout(() => {
    current.accepting = false
    if (!current.pending) finishStartupCapture('success')
  }, backgroundWindowMs)
}

export function beginStartupStage(
  stage: StartupStage,
  layer: CrudStageLayer,
  options?: { details?: string; once?: string }
) {
  const current = capture
  if (!current?.accepting || !current.trace.isActive() || current.stageCount >= stageLimit) return undefined
  if (options?.once) {
    if (current.seen.has(options.once)) return undefined
    current.seen.add(options.once)
  }
  const endStage = current.trace.startStage(`crudDebugger.startup.stages.${stage}`, layer, options)
  current.stageCount += 1
  current.pending += 1
  let ended = false
  return (status: Outcome = 'success') => {
    if (ended || capture !== current) return
    ended = true
    endStage(status)
    current.pending -= 1
    if (!current.accepting && !current.pending) finishStartupCapture('success')
  }
}

/** Keep the original promise implementation (including Dexie's transaction context). */
export function measureStartupWork<T>(
  span: ReturnType<typeof beginStartupStage>,
  work: () => Promise<T>,
  outcome?: (result: T) => Outcome
): Promise<T> {
  if (!span) return work()
  const fail = (error: unknown): never => {
    span(error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failure')
    throw error
  }
  try {
    return work().then((result) => {
      span(outcome?.(result))
      return result
    }, fail)
  } catch (error) {
    return fail(error)
  }
}
