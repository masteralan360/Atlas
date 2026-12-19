import type { LabSqlite } from '../salesOrderResilience/fixtures/sqlite'
import type { SqliteConnection } from '@/local-db/localModeSqlite'

/** Recording adapter contract only; this is not native SQLite or restart proof. */
export class PosSqliteAdapterStub implements SqliteConnection {
    constructor(private readonly source: LabSqlite) {}
    rows = new Map<string, string>()
    events: string[] = []
    failTable?: string
    async execute(query: string, values: unknown[] = []) {
        if (query.includes('INSERT INTO local_entities')) {
            const table = String(values[0])
            if (table === this.failTable) throw new Error('Injected SQLite write failure')
            this.rows.set(`${table}:${values[1]}`, String(values[4]))
        }
        return this.source.execute(query, values)
    }
    select<T>(query: string, values: unknown[] = []): Promise<T> {
        return this.source.select<T>(query, values)
    }
    async transaction<T>(task: (connection: SqliteConnection) => Promise<T>): Promise<T> {
        const before = new Map(this.rows)
        this.events.push('begin')
        try { const result = await this.source.transaction(() => task(this)); this.events.push('commit'); return result }
        catch (error) { this.rows = before; this.events.push('rollback'); throw error }
    }
}
