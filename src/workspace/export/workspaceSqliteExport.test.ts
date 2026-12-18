import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceExportSnapshot } from './workspaceSqliteExportTypes'

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  invoke: vi.fn(),
  save: vi.fn(),
  desktop: vi.fn(() => true),
  mutations: [] as Array<{ status: string }>,
  legacy: [] as Array<{ data: Record<string, unknown> }>,
}))
vi.mock('@/auth/supabase', () => ({ supabase: { rpc: mocks.rpc } }))
vi.mock('@/lib/platform', () => ({ isDesktop: mocks.desktop }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: mocks.save }))
vi.mock('@/local-db/database', () => ({
  db: {
    offline_mutations: {
      where: () => ({ equals: () => ({
        filter: (predicate: (row: { status: string }) => boolean) => ({ count: async () => mocks.mutations.filter(predicate).length }),
      }) }),
    },
    syncQueue: {
      filter: (predicate: (row: { data: Record<string, unknown> }) => boolean) => ({ count: async () => mocks.legacy.filter(predicate).length }),
    },
  },
}))

import {
  countWorkspaceExportPending, createWorkspaceExport, downloadWorkspaceExport, normalizeWorkspaceExportRow,
  loadWorkspaceExportResume, WorkspaceExportInterrupted,
} from './workspaceSqliteExport'

const snapshot: WorkspaceExportSnapshot = {
  id: 'job', workspaceId: 'workspace', snapshotAt: '2026-12-16T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z',
  manifest: [{ entityType: 'products', supported: true, availability: 'included', count: 1 }],
}
const response = (data: unknown, error: unknown = null, status = 200) => ({
  abortSignal: async () => ({ data, error, status }),
})

beforeEach(() => {
  vi.clearAllMocks()
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => storage.clear(),
    get length() { return storage.size },
  })
  mocks.mutations.length = 0
  mocks.legacy.length = 0
  mocks.desktop.mockReturnValue(true)
  mocks.invoke.mockResolvedValue(undefined)
  mocks.save.mockResolvedValue('chosen.db')
  localStorage.clear()
})

describe('workspace SQLite export', () => {
  it('cancels the matching server request with an independent signal', async () => {
    const controller = new AbortController()
    mocks.rpc.mockImplementation((name: string) => ({
      abortSignal: (signal: AbortSignal) => name === 'create_workspace_sqlite_export_request'
        ? new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
        : Promise.resolve({ data: true, error: null, aborted: signal.aborted }),
    }))
    const creation = createWorkspaceExport('workspace', controller.signal)
    controller.abort()
    await expect(creation).rejects.toThrow()
    const [create, cancel] = mocks.rpc.mock.calls
    expect(create[0]).toBe('create_workspace_sqlite_export_request')
    expect(cancel[0]).toBe('cancel_workspace_sqlite_export_request')
    expect(cancel[1]).toEqual(create[1])
    expect(cancel[1].p_request_id).toBeTruthy()
    mocks.rpc.mockReset()
  })

  it('counts unresolved mutations and scoped legacy changes', async () => {
    mocks.mutations.push({ status: 'pending' }, { status: 'failed' }, { status: 'synced' })
    mocks.legacy.push({ data: { workspaceId: 'other' } }, { data: {} })
    expect(await countWorkspaceExportPending('workspace')).toBe(3)
  })

  it('preserves exact decimal text and rejects another workspace or mismatched IDs', () => {
    const payload = '{"id":"p","workspaceId":"workspace","amount":123456789012345.123456}'
    expect(normalizeWorkspaceExportRow('products', 'p', payload, snapshot).payload).toBe(payload)
    expect(() => normalizeWorkspaceExportRow('products', 'p', '{"id":"p","workspaceId":"other"}', snapshot)).toThrow()
    expect(() => normalizeWorkspaceExportRow('products', 'p', '{"id":"q","workspaceId":"workspace"}', snapshot)).toThrow()
  })

  it('changes only the exported workspace mode and preserves profile assignment', () => {
    const workspace = '{"id":"workspace","dataMode":"hybrid","amount":123456789012345.123456}'
    expect(normalizeWorkspaceExportRow('workspaces', 'workspace', workspace, snapshot, 'local').payload)
      .toBe('{"id":"workspace","dataMode":"local","amount":123456789012345.123456}')
    expect(normalizeWorkspaceExportRow('workspaces', 'workspace', workspace, snapshot).payload).toBe(workspace)
    const profile = '{"id":"u","workspaceId":"workspace","currentWorkspaceId":"other"}'
    expect(normalizeWorkspaceExportRow('profiles', 'u', profile, snapshot).currentWorkspace).toBe('other')
  })

  it('writes, validates and saves an isolated native database', async () => {
    mocks.rpc.mockReturnValue(response([{ entity_type: 'products', entity_id: 'p', payload_text: '{"id":"p","workspaceId":"workspace"}' }]))
    const progress = vi.fn()
    expect(await downloadWorkspaceExport(snapshot, 'Example', 'user', new AbortController().signal, progress)).toBe(true)
    const commands = mocks.invoke.mock.calls.map(([name]) => name)
    expect(commands).toEqual(['workspace_export_init', 'workspace_export_write', 'workspace_export_validate', 'workspace_export_save', 'workspace_export_cleanup'])
    expect(progress).toHaveBeenCalledWith({ phase: 'downloading', completed: 1, total: 1 })
    expect(localStorage.length).toBe(0)
  })

  it('retains a checkpoint on a network interruption and never saves an incomplete file', async () => {
    mocks.rpc.mockReturnValue(response(null, { message: 'network' }, 0))
    await expect(downloadWorkspaceExport(snapshot, 'Example', 'user', new AbortController().signal, vi.fn()))
      .rejects.toBeInstanceOf(WorkspaceExportInterrupted)
    expect(mocks.invoke.mock.calls.map(([name]) => name)).toEqual(['workspace_export_init'])
    expect(localStorage.length).toBe(1)
  })

  it('reauthorizes and resumes the same snapshot after an interrupted download', async () => {
    mocks.rpc.mockReturnValue(response(null, { message: 'network' }, 0))
    await expect(downloadWorkspaceExport(snapshot, 'Example', 'user', new AbortController().signal, vi.fn()))
      .rejects.toBeInstanceOf(WorkspaceExportInterrupted)
    const resume = await loadWorkspaceExportResume('workspace', 'user')
    expect(resume?.snapshot.id).toBe(snapshot.id)
    mocks.rpc.mockReset()
    mocks.rpc
      .mockReturnValueOnce(response(snapshot))
      .mockReturnValueOnce(response([{ entity_type: 'products', entity_id: 'p', payload_text: '{"id":"p","workspaceId":"workspace"}' }]))
    mocks.invoke.mockReset().mockImplementation(async (command: string) =>
      command === 'workspace_export_resume' ? '{"completed":0,"afterType":null,"afterId":null}' : undefined)
    expect(await downloadWorkspaceExport(snapshot, 'Example', 'user', new AbortController().signal, vi.fn(), resume)).toBe(true)
    expect(mocks.rpc.mock.calls[0][0]).toBe('get_workspace_sqlite_export')
    expect(mocks.invoke.mock.calls.map(([name]) => name)).toEqual([
      'workspace_export_resume', 'workspace_export_write', 'workspace_export_validate', 'workspace_export_save', 'workspace_export_cleanup',
    ])
    expect(localStorage.length).toBe(0)
  })

  it('cleans up on cancellation before writing', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(downloadWorkspaceExport(snapshot, 'Example', 'user', controller.signal, vi.fn())).rejects.toThrow()
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it('rejects a truncated snapshot and removes the temporary database', async () => {
    mocks.rpc.mockReturnValue(response([]))
    await expect(downloadWorkspaceExport(snapshot, 'Example', 'user', new AbortController().signal, vi.fn())).rejects.toThrow()
    expect(mocks.invoke).toHaveBeenCalledWith('workspace_export_cleanup', expect.any(Object))
    expect(mocks.save).not.toHaveBeenCalled()
  })
})
