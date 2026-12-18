import initSqlJs, { type Database } from 'sql.js'
import { EXPORT_SCHEMA, type WorkerRequest, type WorkspaceExportSnapshot } from './workspaceSqliteExportTypes'

// SQL.js keeps the database in memory. Desktop exports use the native writer.
let db: Database | undefined
let snapshot: WorkspaceExportSnapshot | undefined
let inputBytes = 0
let rowCount = 0
const worker = self as unknown as {
  location: Location
  onmessage: (event: MessageEvent<WorkerRequest>) => void
  postMessage: (message: unknown, transfer?: Transferable[]) => void
}

async function handle(request: WorkerRequest): Promise<unknown> {
  if (request.action === 'init') {
    const SQL = await initSqlJs({ locateFile: () => new URL('/sql-wasm.wasm', worker.location.origin).href })
    db?.close()
    db = new SQL.Database()
    snapshot = request.snapshot
    inputBytes = 0
    rowCount = 0
    for (const statement of EXPORT_SCHEMA) db.run(statement)
    db.run('INSERT INTO atlas_export_metadata VALUES (?, ?), (?, ?), (?, ?)', [
      'format_version', '1', 'manifest', JSON.stringify(snapshot.manifest),
      'export', JSON.stringify({ workspaceId: snapshot.workspaceId, workspaceName: request.workspaceName, snapshotAt: snapshot.snapshotAt, source: 'supabase' }),
    ])
    return null
  }
  if (!db || !snapshot) throw new Error('Export database is not initialized')
  if (request.action === 'write') {
    const statement = db.prepare('INSERT INTO local_entities(entity_type,entity_id,workspace_id,current_workspace,payload,updated_at) VALUES(?,?,?,?,?,?)')
    db.run('BEGIN')
    try {
      for (const row of request.rows) {
        inputBytes += row.payload.length * 2
        rowCount++
        if (inputBytes > 96 * 1024 * 1024 || rowCount > 250_000) throw new Error('Browser export limit exceeded')
        statement.run([row.entityType, row.entityId, snapshot.workspaceId, row.currentWorkspace ?? null, row.payload, snapshot.snapshotAt])
      }
      db.run('COMMIT')
    } catch (error) {
      db.run('ROLLBACK')
      throw error
    } finally {
      statement.free()
    }
    return null
  }
  const integrity = db.exec('PRAGMA integrity_check')
  if (integrity[0]?.values[0]?.[0] !== 'ok') throw new Error('SQLite integrity check failed')
  db.run('BEGIN')
  try {
    let expectedTotal = 0
    for (const entry of snapshot.manifest) {
      const count = Number(db.exec('SELECT count(*) FROM local_entities WHERE entity_type = ?', [entry.entityType])[0]?.values[0]?.[0] ?? 0)
      if (count !== entry.count) throw new Error('Export count mismatch')
      expectedTotal += count
      db.run('INSERT INTO atlas_export_tables VALUES (?,?,?,?)', [entry.entityType, entry.supported ? 1 : 0, entry.count, count])
    }
    if (expectedTotal !== rowCount) throw new Error('Unexpected export rows')
    db.run('COMMIT')
  } catch (error) {
    db.run('ROLLBACK')
    throw error
  }
  const bytes = db.export()
  db.close()
  db = undefined
  return bytes
}

worker.onmessage = (event) => {
  void handle(event.data).then((result) => {
    if (result instanceof Uint8Array) worker.postMessage({ ok: true, result }, [result.buffer as ArrayBuffer])
    else worker.postMessage({ ok: true, result })
  }).catch((error: unknown) => {
    worker.postMessage({ ok: false, error: error instanceof Error ? error.message : 'Export failed' })
  })
}
