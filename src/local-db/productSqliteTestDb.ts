import 'fake-indexeddb/auto'
import { beforeEach, afterEach } from 'vitest'
import { LabSqlite } from '@/dev/testing/salesOrderResilience/fixtures/sqlite'
import { setActiveBusinessWorkspace } from '@/lib/network'
import { setLocalModeSqliteConnectionForTests } from './localModeSqlite'
import { ensureProductIndexes } from './productSqliteChanges'

export function useProductSqliteTestDb(workspaceId?: string) {
  let connection: LabSqlite
  beforeEach(async () => {
    connection = await LabSqlite.open()
    await ensureProductIndexes(connection)
    setLocalModeSqliteConnectionForTests(connection)
    if (workspaceId) setActiveBusinessWorkspace(workspaceId)
  })
  afterEach(async () => {
    if (workspaceId) setActiveBusinessWorkspace(null)
    setLocalModeSqliteConnectionForTests()
    await connection?.close()
  })
  return () => connection
}
