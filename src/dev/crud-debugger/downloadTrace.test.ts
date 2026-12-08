import { afterEach, describe, expect, it, vi } from 'vitest'
import { BaseDirectory, writeTextFile } from '@tauri-apps/plugin-fs'
import { downloadCrudTrace } from './downloadTrace'
import type { CrudTraceSnapshot } from './trace'

vi.mock('@/lib/platform', () => ({ isTauri: () => true }))
vi.mock('@tauri-apps/plugin-fs', () => ({
  BaseDirectory: { Download: 7 },
  writeTextFile: vi.fn()
}))

const trace: CrudTraceSnapshot = {
  id: 'crud-abc123',
  action: 'load',
  entityKey: 'atlasStartup',
  workspaceMode: 'hybrid',
  status: 'success',
  startedAt: '2026-12-08T12:00:00.000Z',
  endedAt: '2026-12-08T12:00:01.000Z',
  durationMs: 1000,
  stages: [{
    id: 'crud-stage-123',
    labelKey: 'crudDebugger.startup.stages.appImports',
    layer: 'application',
    status: 'success',
    durationMs: 400,
    offsetMs: 60
  }]
}

describe('CRUD debugger JSON export', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.resetAllMocks()
  })

  it('writes the operation and all of its timings to Downloads in Tauri', async () => {
    const exportedAt = '2026-12-08T12:00:05.000Z'
    vi.useFakeTimers()
    vi.setSystemTime(new Date(exportedAt))

    await downloadCrudTrace(trace)

    expect(writeTextFile).toHaveBeenCalledExactlyOnceWith(
      'atlas-load-atlasStartup-crud-abc123-2026-12-08T12-00-05-000Z.json',
      JSON.stringify({ ...trace, exportedAt }, null, 2),
      { baseDir: BaseDirectory.Download }
    )
  })

  it('keeps stored operation keys out of the output path and reports write errors', async () => {
    vi.mocked(writeTextFile).mockRejectedValueOnce(new Error('write failed'))

    await expect(downloadCrudTrace({ ...trace, id: '../abc', entityKey: 'bad\\name' })).rejects.toThrow('write failed')
    const [fileName] = vi.mocked(writeTextFile).mock.calls[0]!
    expect(fileName).toMatch(/^atlas-load-bad-name----abc-.*\.json$/)
  })
})
