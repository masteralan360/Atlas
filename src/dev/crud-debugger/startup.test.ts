import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  beginStartupStage,
  finishStartupCapture,
  isStartupCaptureArmed,
  measureStartupWork,
  reportStartupWorkspaceReady,
  setStartupCaptureArmed,
  startStartupCapture,
} from './startup'
import { clearCrudTrace, getCrudTraceHistory, getCrudTraceSnapshot, setCrudDebuggerEnabled } from './trace'

describe('startup capture', () => {
  beforeEach(() => {
    const storage = new Map<string, string>()
    vi.stubGlobal('window', { sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    } })
    vi.useFakeTimers()
  })

  afterEach(() => {
    finishStartupCapture('cancelled')
    setCrudDebuggerEnabled(false)
    clearCrudTrace()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('consumes the opt-in once, before the debugger mounts', () => {
    startStartupCapture()
    expect(beginStartupStage('appImports', 'application')).toBeUndefined()
    expect(getCrudTraceSnapshot()).toBeNull()

    expect(setStartupCaptureArmed(true)).toBe(true)
    startStartupCapture()
    expect(isStartupCaptureArmed()).toBe(false)
    expect(getCrudTraceSnapshot()).toMatchObject({
      action: 'load',
      stages: [{ labelKey: 'crudDebugger.startup.stages.entry', offsetMs: 0, status: 'success' }]
    })
    finishStartupCapture('success')
    startStartupCapture()
    expect(getCrudTraceHistory()).toHaveLength(1)
  })

  it('stops admitting new work after startup and keeps observing in-flight stages', async () => {
    setStartupCaptureArmed(true)
    startStartupCapture()
    const ready = beginStartupStage('workspaceReady', 'application')
    ready?.()
    reportStartupWorkspaceReady('hybrid')

    const background = beginStartupStage('tableHydration', 'data', { details: 'sales' })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(beginStartupStage('tableHydration', 'data')).toBeUndefined()
    expect(getCrudTraceSnapshot()?.status).toBe('pending')

    const result = { success: false, error: 'private data' }
    await expect(measureStartupWork(background, () => Promise.resolve(result), () => 'failure')).resolves.toBe(result)
    expect(getCrudTraceHistory()[0]).toMatchObject({ status: 'success', workspaceMode: 'hybrid' })
    expect(getCrudTraceHistory()[0]?.stages.at(-1)).toMatchObject({ details: 'sales', status: 'failure' })
    expect(JSON.stringify(getCrudTraceHistory())).not.toContain(result.error)
  })

  it('preserves the identity of a rejected request and deduplicates sampled reads', async () => {
    setStartupCaptureArmed(true)
    startStartupCapture()
    const read = beginStartupStage('indexedDbRead', 'persistence', { once: 'products', details: 'products' })
    expect(beginStartupStage('indexedDbRead', 'persistence', { once: 'products' })).toBeUndefined()

    const error = new DOMException('request stopped', 'AbortError')
    await expect(measureStartupWork(read, () => Promise.reject(error))).rejects.toBe(error)
    expect(getCrudTraceSnapshot()?.stages.at(-1)).toMatchObject({ status: 'cancelled' })
  })

  it('retains pending stages when workspace startup reaches the capture limit', async () => {
    setStartupCaptureArmed(true)
    startStartupCapture()
    const ready = beginStartupStage('workspaceReady', 'application')
    await vi.advanceTimersByTimeAsync(60_000)
    ready?.()
    expect(getCrudTraceHistory()[0]).toMatchObject({ status: 'cancelled' })
    expect(getCrudTraceHistory()[0]?.stages.at(-1)).toMatchObject({ status: 'pending' })
  })
})
