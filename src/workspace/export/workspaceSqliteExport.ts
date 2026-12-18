import { supabase } from '@/auth/supabase'
import { db } from '@/local-db/database'
import { isDesktop } from '@/lib/platform'
import type { startCrudTrace } from '@/dev/crud-debugger/trace'
import type { ExportManifestEntry, ExportRow, ExportWorkspaceMode, WorkerRequest, WorkspaceExportSnapshot } from './workspaceSqliteExportTypes'

export type ExportPhase = 'checking' | 'snapshot' | 'downloading' | 'validating' | 'saving'
export interface ExportProgress { phase: ExportPhase; completed: number; total: number }
interface NativeResume {
  id: string
  snapshot: WorkspaceExportSnapshot
  exportMode?: ExportWorkspaceMode | null
}
interface Checkpoint { completed: number; afterType: string | null; afterId: string | null }
export class WorkspaceExportInterrupted extends Error {}
export class WorkspaceExportLimit extends Error {}

const resumeKey = (workspaceId: string, userId: string) => `atlas_workspace_export_resume:${userId}:${workspaceId}`

export async function discardWorkspaceExportResume(workspaceId: string, userId: string) {
  if (!isDesktop()) return
  const key = resumeKey(workspaceId, userId)
  const raw = localStorage.getItem(key)
  localStorage.removeItem(key)
  if (!raw) return
  try {
    const saved = JSON.parse(raw) as NativeResume
    if (typeof saved.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(saved.id)) return
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('workspace_export_cleanup', { id: saved.id }).catch(() => undefined)
    if (saved.snapshot?.id) await releaseWorkspaceExport(saved.snapshot.id)
  } catch { /* An invalid local checkpoint can be discarded. */ }
}

export async function loadWorkspaceExportResume(workspaceId: string, userId: string, exportMode: ExportWorkspaceMode | null = null): Promise<NativeResume | null> {
  if (!isDesktop()) return null
  const raw = localStorage.getItem(resumeKey(workspaceId, userId))
  if (!raw) return null
  try {
    const saved = JSON.parse(raw) as NativeResume
    if (/^[0-9a-f-]{36}$/i.test(saved.id) && saved.snapshot.workspaceId === workspaceId && (saved.exportMode ?? null) === exportMode
      && validManifest(saved.snapshot.manifest) && Date.parse(saved.snapshot.expiresAt) > Date.now()) return saved
  } catch { /* Discard invalid or expired checkpoints. */ }
  await discardWorkspaceExportResume(workspaceId, userId)
  return null
}

export async function countWorkspaceExportPending(workspaceId: string): Promise<number> {
  const [mutations, legacy] = await Promise.all([
    db.offline_mutations.where('workspaceId').equals(workspaceId)
      .filter((row) => ['pending', 'syncing', 'failed'].includes(row.status)).count(),
    db.syncQueue.filter((row) => {
      const scope = row.data?.workspaceId ?? row.data?.workspace_id
      return !scope || scope === workspaceId
    }).count(),
  ])
  return mutations + legacy
}

function checkAbort(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
}

function validManifest(value: unknown): value is ExportManifestEntry[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) =>
    typeof entry?.entityType === 'string' && /^[a-z_]+$/.test(entry.entityType)
    && typeof entry.supported === 'boolean' && ['included', 'not_present', 'unavailable'].includes(entry.availability)
    && Number.isSafeInteger(entry.count) && entry.count >= 0)
    && new Set(value.map((entry) => entry.entityType)).size === value.length
}

// Replace the top-level mode without reserializing numeric values in the payload.
function withWorkspaceExportMode(payload: string, mode: ExportWorkspaceMode): string {
  let depth = 0
  for (const token of payload.matchAll(/"(?:\\.|[^"\\])*"|[{}]|\[|\]/g)) {
    const value = token[0]
    if (value === '{' || value === '[') { depth++; continue }
    if (value === '}' || value === ']') { depth--; continue }
    if (depth !== 1 || JSON.parse(value) !== 'dataMode') continue
    const offset = token.index! + value.length
    const match = payload.slice(offset).match(/^(\s*:\s*)"(?:\\.|[^"\\])*"/)
    if (match) return payload.slice(0, offset) + match[1] + JSON.stringify(mode) + payload.slice(offset + match[0].length)
  }
  throw new Error('Workspace data mode is missing')
}

export async function createWorkspaceExport(workspaceId: string, signal: AbortSignal): Promise<WorkspaceExportSnapshot> {
  checkAbort(signal)
  const requestId = crypto.randomUUID()
  let cancellation: Promise<void> | undefined
  const cancel = () => {
    cancellation ??= cancelWorkspaceExportRequest(workspaceId, requestId)
  }
  signal.addEventListener('abort', cancel, { once: true })
  let response
  try {
    response = await supabase.rpc('create_workspace_sqlite_export_request', {
      p_workspace_id: workspaceId, p_request_id: requestId,
    }).abortSignal(signal)
  } finally {
    signal.removeEventListener('abort', cancel)
    if (signal.aborted) {
      cancel()
      await cancellation
    }
  }
  checkAbort(signal)
  const { data, error } = response
  if (error) throw error
  const snapshot = data as WorkspaceExportSnapshot | null
  if (!snapshot || snapshot.workspaceId !== workspaceId || !snapshot.id
    || !Number.isFinite(Date.parse(snapshot.snapshotAt)) || !validManifest(snapshot.manifest)) {
    throw new Error('Invalid export snapshot')
  }
  return snapshot
}

// The cancellation request must survive the original request's abort signal.
async function cancelWorkspaceExportRequest(workspaceId: string, requestId: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    try {
      const { error } = await supabase.rpc('cancel_workspace_sqlite_export_request', {
        p_workspace_id: workspaceId, p_request_id: requestId,
      }).abortSignal(controller.signal)
      if (!error) return
    } catch { /* Retry once if the cancellation could not reach the server. */ }
    finally { clearTimeout(timeout) }
  }
  // Unreachable servers retain the existing expiry and cleanup fallback.
}

export async function releaseWorkspaceExport(id: string, downloaded = false) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5_000)
  try {
    const { error } = await supabase.rpc('finish_workspace_sqlite_export', { p_job_id: id, p_downloaded: downloaded }).abortSignal(controller.signal)
    if (error) throw error
  } catch {
    // The server expires abandoned snapshots and cleans them on the next export.
  } finally { clearTimeout(timeout) }
}

export function normalizeWorkspaceExportRow(
  entityType: string, entityId: string, payload: string, snapshot: WorkspaceExportSnapshot,
  exportMode: ExportWorkspaceMode | null = null,
): ExportRow {
  const raw = JSON.parse(payload) as Record<string, unknown>
  const scope = raw.workspaceId
  if ((entityType !== 'workspaces' && scope !== snapshot.workspaceId)
    || (entityType === 'workspaces' && entityId !== snapshot.workspaceId)
    || String(raw.id ?? '') !== entityId) throw new Error('Invalid export row scope')
  if (entityType === 'workspaces' && exportMode) {
    payload = withWorkspaceExportMode(payload, exportMode)
  }
  // Keep the original JSON text to preserve PostgreSQL decimal precision.
  return { entityType, entityId, payload, ...(entityType === 'profiles' ? {
    currentWorkspace: typeof raw.currentWorkspaceId === 'string' ? raw.currentWorkspaceId : snapshot.workspaceId,
  } : {}) }
}

function filename(name: string, date: string) {
  const safe = Array.from(name, (character) =>
    character.charCodeAt(0) < 32 || '<>:"/|?*'.includes(character) || character === String.fromCharCode(92) ? '-' : character,
  ).join('').trim().slice(0, 80) || 'Workspace'
  return `Atlas-${safe}-${date.slice(0, 10)}.db`
}

function createWorkerWriter() {
  const worker = new Worker(new URL('./workspaceSqliteExport.worker.ts', import.meta.url), { type: 'module' })
  let pending: { resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined
  worker.onmessage = (event: MessageEvent<{ ok: boolean; result?: unknown; error?: string }>) => {
    const current = pending
    pending = undefined
    if (!current) return
    if (event.data.ok) current.resolve(event.data.result)
    else current.reject(new Error(event.data.error || 'Export failed'))
  }
  worker.onerror = () => {
    pending?.reject(new Error('SQLite worker failed'))
    pending = undefined
  }
  return {
    request: (request: WorkerRequest) => new Promise<unknown>((resolve, reject) => {
      if (pending) { reject(new Error('SQLite writer is busy')); return }
      pending = { resolve, reject }
      worker.postMessage(request)
    }),
    close: () => { worker.terminate(); pending?.reject(new Error('Export cancelled')); pending = undefined },
  }
}

export async function downloadWorkspaceExport(
  snapshot: WorkspaceExportSnapshot, workspaceName: string, userId: string, signal: AbortSignal,
  onProgress: (progress: ExportProgress) => void,
  resume?: NativeResume | null,
  trace?: ReturnType<typeof startCrudTrace>,
  exportMode: ExportWorkspaceMode | null = null,
): Promise<boolean> {
  const total = snapshot.manifest.reduce((sum, entry) => sum + entry.count, 0)
  const allowed = new Set(snapshot.manifest.filter((entry) => entry.supported).map((entry) => entry.entityType))
  const native = isDesktop()
  if (!native && total > 250_000) throw new WorkspaceExportLimit()
  const id = resume?.id ?? crypto.randomUUID()
  let writer: ReturnType<typeof createWorkerWriter> | undefined
  let nativeInitialized = false
  let preserve = false
  let completed = 0
  let afterType: string | null = null
  let afterId: string | null = null
  const manifest = JSON.stringify(snapshot.manifest)
  const metadata = JSON.stringify({ jobId: snapshot.id, workspaceId: snapshot.workspaceId, workspaceName, snapshotAt: snapshot.snapshotAt, source: 'supabase' })
  let endStage = trace?.startStage('settings.workspaceSqliteExport.phase_downloading', 'network')
  try {
    checkAbort(signal)
    if (native) {
      const { invoke } = await import('@tauri-apps/api/core')
      if (resume) {
        nativeInitialized = true
        // Reauthorize and verify the server manifest before opening the saved file.
        let access
        try {
          access = await supabase.rpc('get_workspace_sqlite_export', { p_job_id: snapshot.id }).abortSignal(signal)
        } catch (error) {
          checkAbort(signal)
          if (error instanceof TypeError) throw new WorkspaceExportInterrupted()
          throw error
        }
        if (access.error) {
          if (!signal.aborted && (access.status === 0 || access.status === 429 || access.status >= 500)) {
            throw new WorkspaceExportInterrupted()
          }
          throw access.error
        }
        const verified = access.data as WorkspaceExportSnapshot | null
        if (!verified || verified.id !== snapshot.id || verified.workspaceId !== snapshot.workspaceId
          || JSON.stringify(verified.manifest) !== JSON.stringify(snapshot.manifest)
          || verified.snapshotAt !== snapshot.snapshotAt) throw new Error('Export snapshot is no longer available')
        const checkpoint = JSON.parse(await invoke<string>('workspace_export_resume', {
          id, jobId: snapshot.id, workspaceId: snapshot.workspaceId,
        })) as Checkpoint
        if (!Number.isSafeInteger(checkpoint.completed) || checkpoint.completed < 0 || checkpoint.completed > total
          || (checkpoint.completed > 0 && (!checkpoint.afterType || !checkpoint.afterId || !allowed.has(checkpoint.afterType)))) {
          throw new Error('Invalid export checkpoint')
        }
        completed = checkpoint.completed
        afterType = checkpoint.afterType
        afterId = checkpoint.afterId
      } else {
        await invoke('workspace_export_init', { id, metadata, manifest })
        nativeInitialized = true
        localStorage.setItem(resumeKey(snapshot.workspaceId, userId), JSON.stringify({ id, snapshot, exportMode }))
      }
    } else {
      writer = createWorkerWriter()
      await writer.request({ action: 'init', snapshot, workspaceName })
    }
    onProgress({ phase: 'downloading', completed, total })
    while (completed < total) {
      checkAbort(signal)
      let response: Awaited<ReturnType<typeof readPage>>
      async function readPage() {
        return await supabase.rpc('read_workspace_sqlite_export_page', {
          p_job_id: snapshot.id, p_after_type: afterType, p_after_id: afterId, p_limit: 500,
        }).abortSignal(signal)
      }
      try { response = await readPage() }
      catch (error) {
        checkAbort(signal)
        if (native && error instanceof TypeError) throw new WorkspaceExportInterrupted()
        throw error
      }
      if (response.error) {
        if (native && !signal.aborted && (response.status === 0 || response.status === 429 || response.status >= 500)) {
          throw new WorkspaceExportInterrupted()
        }
        throw response.error
      }
      const page = response.data as Array<{ entity_type: string; entity_id: string; payload_text: string }> | null
      if (!Array.isArray(page) || !page.length) throw new Error('Export ended before all rows were received')
      const rows = page.map((row) => {
        if (!allowed.has(row.entity_type) || typeof row.entity_id !== 'string'
          || typeof row.payload_text !== 'string') throw new Error('Invalid export page')
        return normalizeWorkspaceExportRow(row.entity_type, row.entity_id, row.payload_text, snapshot, exportMode)
      })
      const last = rows[rows.length - 1]
      if (last.entityType === afterType && last.entityId === afterId) throw new Error('Export cursor did not advance')
      checkAbort(signal)
      if (native) {
        const { invoke } = await import('@tauri-apps/api/core')
        const checkpoint: Checkpoint = {
          completed: completed + rows.length, afterType: last.entityType, afterId: last.entityId,
        }
        await invoke('workspace_export_write', { id, workspaceId: snapshot.workspaceId, rows, checkpoint: JSON.stringify(checkpoint) })
      } else await writer!.request({ action: 'write', rows })
      afterType = last.entityType
      afterId = last.entityId
      completed += rows.length
      if (completed > total) throw new Error('Export count exceeded manifest')
      onProgress({ phase: 'downloading', completed, total })
    }
    checkAbort(signal)
    endStage?.()
    endStage = trace?.startStage('settings.workspaceSqliteExport.phase_validating', 'persistence')
    onProgress({ phase: 'validating', completed, total })
    let bytes: Uint8Array | undefined
    if (native) {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('workspace_export_validate', { id, manifest })
    } else bytes = await writer!.request({ action: 'finish' }) as Uint8Array
    checkAbort(signal)
    endStage?.()
    endStage = trace?.startStage('settings.workspaceSqliteExport.phase_saving', 'persistence')
    onProgress({ phase: 'saving', completed, total })
    const name = filename(workspaceName, snapshot.snapshotAt)
    if (native) {
      const { save } = await import('@tauri-apps/plugin-dialog')
      const destination = await save({ defaultPath: name, filters: [{ name: 'SQLite', extensions: ['db'] }] })
      if (!destination) { endStage?.('cancelled'); return false }
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('workspace_export_save', { id, destination })
    } else {
      if (!bytes) throw new Error('Missing export file')
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/x-sqlite3' }))
      const link = document.createElement('a')
      link.href = url
      link.download = name
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    }
    endStage?.()
    return true
  } catch (error) {
    endStage?.(signal.aborted ? 'cancelled' : 'failure')
    if (!native && error instanceof Error && error.message === 'Browser export limit exceeded') {
      throw new WorkspaceExportLimit()
    }
    preserve = nativeInitialized && error instanceof WorkspaceExportInterrupted && !signal.aborted
    throw error
  } finally {
    writer?.close()
    if (native && !preserve) {
      localStorage.removeItem(resumeKey(snapshot.workspaceId, userId))
    }
    if (nativeInitialized && !preserve) {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('workspace_export_cleanup', { id }).catch(() => undefined)
    }
  }
}
