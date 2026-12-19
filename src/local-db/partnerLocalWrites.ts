import type { Table } from 'dexie'
import { db, mirrorCommittedLocalSqliteMutations } from './database'
import { commitLocalModeSqliteMutations, type CheckedLocalModeSqliteMutation, type LocalModeSqliteTableName, type SqliteConnection } from './localModeSqlite'
import { localProductWorkspace, productRow } from './productSqlite'

type Entity = { id: string; workspaceId: string; version: number }
export type PartnerReadTable<T> = Pick<Table<T, string>, 'name' | 'get' | 'bulkGet'>

/** Prepare changes without touching the UI mirror. SQLite validates the
 * original versions and commits the complete set in one transaction. */
export class PartnerLocalWrites {
  private readonly rows = new Map<string, CheckedLocalModeSqliteMutation>()
  private readonly versions = new Map<string, number | null>()
  private readonly validations: Array<(connection: SqliteConnection) => Promise<void>> = []
  constructor(readonly workspaceId: string) {}

  validate(check: (connection: SqliteConnection) => Promise<void>) {
    this.validations.push(check)
  }

  put<T extends Entity>(table: { name: string }, row: T) {
    if (row.workspaceId !== this.workspaceId) throw new Error('Local partner workspace mismatch')
    const key = `${table.name}:${row.id}`
    const previous = this.rows.get(key)
    this.rows.set(key, {
      type: 'upsert', tableName: table.name as LocalModeSqliteTableName,
      row: row as unknown as Record<string, unknown>, workspaceId: this.workspaceId,
      expectedVersion: previous ? previous.expectedVersion
        : this.versions.has(key) ? this.versions.get(key) : row.version === 1 ? null : row.version - 1,
    })
  }

  async get<T extends Entity>(table: PartnerReadTable<T>, id: string): Promise<T | undefined> {
    const key = `${table.name}:${id}`
    const staged = this.rows.get(key)
    if (staged) return staged.row as unknown as T
    const row = await productRow(table, id, this.workspaceId)
    this.versions.set(key, row?.version ?? null)
    return row
  }

  async commit() {
    if (!localProductWorkspace(this.workspaceId)) throw new Error('Local workspace mode changed')
    const mutations = [...this.rows.values()]
    await commitLocalModeSqliteMutations(db, mutations, async connection => {
      for (const check of this.validations) await check(connection)
    })
    try {
      await mirrorCommittedLocalSqliteMutations(mutations)
    } catch (error) {
      // SQLite is already committed. The mirror can be rebuilt from SQLite.
      console.warn('[BusinessPartners] Could not reconcile the local UI mirror', error)
    }
  }
}
