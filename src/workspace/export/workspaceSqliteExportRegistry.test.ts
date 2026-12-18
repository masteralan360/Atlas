import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

it('classifies every Local mode entity for export or explicit exclusion', () => {
  const local = readFileSync(resolve('src/local-db/localModeSqlite.ts'), 'utf8')
  const migration = readFileSync(resolve('supabase/migrations/20261216195631_workspace_sqlite_export.sql'), 'utf8')
  const localList = local.match(/export const LOCAL_MODE_SQLITE_TABLES = \[([\s\S]*?)\] as const/)?.[1]
  const registry = migration.match(/CREATE FUNCTION atlas_export\.registry\(\)([\s\S]*?)\) AS r\(/)?.[1]
  expect(localList).toBeDefined()
  expect(registry).toBeDefined()
  const localTypes = [...localList!.matchAll(/['"]([a-z_]+)['"]/g)].map((match) => match[1])
  const exported = new Set([...registry!.matchAll(/\('([a-z_]+)','[a-z_]+','[a-z_]+'\)/g)].map((match) => match[1]))
  const excluded = new Set([
    'app_settings', 'postal_cache', 'users', 'profiles', 'local_account_credentials',
    'workspace_permissions', 'offline_mutations',
  ])
  expect(localTypes.filter((name) => !exported.has(name) && !excluded.has(name))).toEqual([])
})
