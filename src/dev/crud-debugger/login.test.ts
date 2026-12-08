import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { beginLoginTrace, finishLoginTrace, reportLoginLanding, reportLoginLocation, reportLoginWorkspace } from './login'
import { clearCrudTrace, getCrudTraceHistory, getCrudTraceSnapshot, setCrudDebuggerEnabled } from './trace'

const workspace = {
  workspaceId: 'test-workspace',
  mode: 'hybrid',
  workspaceReady: true,
  permissionsReady: true,
} as const

describe('login performance tracing', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setCrudDebuggerEnabled(true)
  })

  afterEach(() => {
    finishLoginTrace('cancelled')
    setCrudDebuggerEnabled(false)
    clearCrudTrace()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('starts at submit and waits for workspace access, permissions, and the rendered landing page', () => {
    const attempt = beginLoginTrace()!
    expect(getCrudTraceSnapshot()).toMatchObject({ action: 'login', status: 'pending' })
    attempt.credentialsAccepted()
    attempt.submitted()
    reportLoginLocation(workspace.workspaceId, false)
    reportLoginWorkspace({ ...workspace, permissionsReady: false })
    expect(getCrudTraceHistory()).toHaveLength(0)

    reportLoginLanding({ workspaceId: workspace.workspaceId, page: 'dashboard', outcome: 'success', isCurrent: () => true })
    expect(getCrudTraceHistory()).toHaveLength(0)
    reportLoginWorkspace(workspace)
    expect(getCrudTraceHistory()).toHaveLength(0)
    reportLoginLocation(workspace.workspaceId, true)

    const [trace] = getCrudTraceHistory()
    expect(trace).toMatchObject({ action: 'login', workspaceMode: 'hybrid', status: 'success' })
    expect(trace.stages.map(({ labelKey }) => labelKey)).toContain('crudDebugger.login.stages.dashboard')
    expect(JSON.stringify(trace)).not.toContain(workspace.workspaceId)
  })

  it('does not finish on a transient route, another workspace, or before the submit handler returns', () => {
    const attempt = beginLoginTrace()!
    reportLoginWorkspace(workspace)
    reportLoginLocation(workspace.workspaceId, true)
    let isCurrent = true
    reportLoginLanding({ workspaceId: workspace.workspaceId, page: 'dashboard', outcome: 'success', isCurrent: () => isCurrent })
    expect(getCrudTraceHistory()).toHaveLength(0)

    isCurrent = false
    attempt.credentialsAccepted()
    attempt.submitted()
    reportLoginLanding({ workspaceId: 'old-workspace', page: 'modules', outcome: 'success', isCurrent: () => true })
    expect(getCrudTraceHistory()).toHaveLength(0)

    reportLoginLanding({ workspaceId: workspace.workspaceId, page: 'modules', outcome: 'success', isCurrent: () => true })
    expect(getCrudTraceHistory()[0]?.stages.map(({ labelKey }) => labelKey)).toContain('crudDebugger.login.stages.modules')
    expect(getCrudTraceHistory()[0]?.status).toBe('success')
  })

  it('records failed submissions and distinguishes a blocked landing', () => {
    beginLoginTrace()?.failed()
    expect(getCrudTraceHistory()[0]).toMatchObject({ status: 'failure' })

    const attempt = beginLoginTrace()!
    attempt.credentialsAccepted()
    attempt.submitted()
    reportLoginWorkspace(workspace)
    reportLoginLanding({ workspaceId: workspace.workspaceId, page: 'locked', outcome: 'cancelled', isCurrent: () => true })

    expect(getCrudTraceHistory()[0]).toMatchObject({ status: 'cancelled' })
    expect(getCrudTraceHistory()[0]?.stages.at(-1)).toMatchObject({ labelKey: 'crudDebugger.login.stages.locked' })
  })

  it('cancels on page exit and ignores obsolete submissions without timing out a slow login', () => {
    const windowEvents = new EventTarget()
    vi.stubGlobal('window', windowEvents)
    const obsoleteAttempt = beginLoginTrace()!
    const attempt = beginLoginTrace()!
    obsoleteAttempt.failed()
    expect(getCrudTraceSnapshot()?.status).toBe('pending')
    attempt.credentialsAccepted()
    attempt.submitted()
    vi.advanceTimersByTime(180_000)
    expect(getCrudTraceSnapshot()?.status).toBe('pending')
    windowEvents.dispatchEvent(new Event('pagehide'))
    expect(getCrudTraceHistory().map(({ status }) => status)).toEqual(['cancelled', 'cancelled'])
  })
})
