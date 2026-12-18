export interface ExportManifestEntry {
  entityType: string
  supported: boolean
  availability: 'included' | 'not_present' | 'unavailable'
  count: number
}

export interface WorkspaceExportSnapshot {
  id: string
  workspaceId: string
  snapshotAt: string
  expiresAt: string
  manifest: ExportManifestEntry[]
}

export interface ExportRow {
  entityType: string
  entityId: string
  payload: string
  currentWorkspace?: string | null
}

export type ExportWorkspaceMode = 'cloud' | 'hybrid' | 'local'

export const EXPORT_SCHEMA = [
  'CREATE TABLE local_entities (entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, workspace_id TEXT, current_workspace TEXT, payload TEXT NOT NULL, updated_at TEXT, PRIMARY KEY(entity_type, entity_id))',
  'CREATE INDEX idx_local_entities_workspace ON local_entities(workspace_id)',
  'CREATE INDEX idx_local_entities_type_workspace ON local_entities(entity_type, workspace_id)',
  'CREATE TABLE atlas_export_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE atlas_export_tables (entity_type TEXT PRIMARY KEY, supported INTEGER NOT NULL, expected_count INTEGER NOT NULL, exported_count INTEGER NOT NULL DEFAULT 0)',
]

export type WorkerRequest =
  | { action: 'init'; snapshot: WorkspaceExportSnapshot; workspaceName: string }
  | { action: 'write'; rows: ExportRow[] }
  | { action: 'finish' }
