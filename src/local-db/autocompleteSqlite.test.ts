import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { onlineManager } from '@tanstack/react-query'
import { queryClient } from '@/query/queryClient'
import { queryKeys } from '@/query/queryKeys'
import { setActiveBusinessUser, setNetworkStatus } from '@/lib/network'
import { clearWorkspaceModeSnapshot, writeWorkspaceModeSnapshot } from '@/workspace/workspaceMode'
import { db } from './database'
import { useProductSqliteTestDb as setupProductSqliteTestDb } from './productSqliteTestDb'
import { readSqliteMemberRole, readSqlitePartnerSearch, readSqliteVehicleSuggestions } from './autocompleteSqlite'
import { catalogDefaults, readSqliteCatalog, readSqliteProductAutocomplete, readSqliteProductParentLabels } from './productCatalogSqlite'
import { searchBusinessPartnerAutocompleteSuggestions } from './businessPartners'
import { searchRentalVehicleAutocompleteSuggestions } from './carRental'
import { searchProductAutocompleteSuggestions } from './productCatalog'
import { fetchAccessibleServiceIds, invalidateServiceAccessCache } from './serviceAccess'
import { clearCrudTrace, getCrudTraceHistory, setCrudDebuggerEnabled } from '@/dev/crud-debugger/trace'
import type { BusinessPartner, RentalVehicle } from './models'

vi.mock('@/lib/supabaseRequest', () => ({}))
vi.mock('@/hooks/useNetworkStatus', () => ({}))
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: null }) }))
vi.mock('@/workspace/WorkspaceContext', () => ({ useWorkspace: () => ({ hasCapability: () => false }) }))
vi.mock('@/auth/supabase', () => ({ supabase: {} }))
vi.mock('@/lib/supabaseSchema', () => ({ getSupabaseClientForTable: vi.fn() }))

const workspaceId = 'lookup-local'
const sql = setupProductSqliteTestDb(workspaceId)
const viewer = { userId: 'staff', role: 'staff' as const, featureEnabled: true }
const partner = (id: string, name: string) => ({ id, workspaceId, partnerName: name, role: 'customer', isDeleted: false, version: 1 })

async function seed(table: string, row: { id: string; workspaceId?: string; [key: string]: unknown }) {
  await sql().execute('INSERT OR REPLACE INTO local_entities(entity_type,entity_id,workspace_id,payload) VALUES (?,?,?,?)',
    [table, row.id, row.workspaceId ?? workspaceId, JSON.stringify({ workspaceId, ...row })])
}

beforeEach(async () => {
  await db.delete()
  await db.open()
  writeWorkspaceModeSnapshot({ workspaceId, dataMode: 'local' })
  setActiveBusinessUser('staff', 'staff', workspaceId)
})
afterEach(async () => {
  queryClient.clear()
  setActiveBusinessUser(null)
  clearWorkspaceModeSnapshot(workspaceId)
  await db.delete()
})

it('searches authoritative partners with workspace, role, privacy and literal search constraints', async () => {
  await db.business_partners.put(partner('p', 'stale') as BusinessPartner)
  await seed('business_partners', partner('p', "Current 50%_'"))
  await seed('business_partners', partner('hidden', "Current hidden"))
  await seed('business_partners', { ...partner('other', 'Current other'), workspaceId: 'other' })
  await seed('business_partners', { ...partner('deleted', 'Current deleted'), isDeleted: true })
  await seed('business_partner_groups', { id: 'g', accessType: 'protected' })
  await seed('business_partner_group_users', { id: 'u', groupId: 'g', userId: 'staff' })
  await seed('business_partner_group_partners', { id: 'l', groupId: 'g', businessPartnerId: 'p' })
  const result = await readSqlitePartnerSearch(workspaceId, {
    search: "50%_'", viewer, options: { roles: ['customer'] },
  })
  expect(result.items.map(row => row.partner.partnerName)).toEqual(["Current 50%_'"])
  expect((await readSqlitePartnerSearch(workspaceId, { search: 'Current', viewer, options: {} })).totalCount).toBe(1)
  expect((await readSqlitePartnerSearch(workspaceId, { search: 'Current', viewer: { ...viewer, userId: null }, options: {} })).items).toEqual([])
  expect((await readSqlitePartnerSearch(workspaceId, { search: 'Current', viewer: { ...viewer, role: 'admin' },
    options: {}, constraints: { excludedPartnerIds: ['p'] } })).items.map(row => row.partner.id)).toEqual(['hidden'])
})

it('applies non-grouped fallback and direct agent eligibility before counting and paging', async () => {
  await seed('business_partners', partner('p', 'Alpha'))
  await seed('business_partners', { ...partner('a', 'Beta'), role: 'agent', agentFacetId: 'agent' })
  await seed('business_partners', { ...partner('bad', 'Gamma'), role: 'agent', agentFacetId: 'bad-agent' })
  await seed('agents', { id: 'agent', businessPartnerId: 'a', status: 'active', customAgentTypeId: 'type' })
  await seed('agents', { id: 'bad-agent', businessPartnerId: 'bad', status: 'inactive' })
  await seed('agent_types', { id: 'type', name: 'Courier type' })
  await seed('business_partner_groups', { id: 'g', accessType: 'non_grouped' })
  for (const id of ['p', 'a', 'bad']) await seed('business_partner_group_partners', { id: 'link-' + id, groupId: 'g', businessPartnerId: id })
  const direct = { scope: 'all' as const, partners: true, agents: true }
  const page = await readSqlitePartnerSearch(workspaceId, { search: '', viewer, options: {}, direct, pageSize: 1, page: 2 })
  expect(page.totalCount).toBe(2)
  expect(page.items[0]).toMatchObject({ partner: { id: 'a' }, agent: { id: 'agent' }, customType: { id: 'type' } })
  const byType = await readSqlitePartnerSearch(workspaceId, { search: 'Courier', viewer, options: {}, direct })
  expect(byType.items.map(row => row.partner.id)).toEqual(['a'])
  expect((await readSqlitePartnerSearch(workspaceId, { search: '', viewer, options: {},
    direct: { ...direct, agents: false, selectedPartnerId: 'a' } })).totalCount).toBe(0)
})

it('uses SQLite for vehicle search and refreshes an offline query after commit', async () => {
  await db.rental_vehicles.put({ id: 'v', workspaceId, plateNumber: 'OLD', model: 'Old', status: 'available' } as RentalVehicle)
  await seed('rental_vehicles', { id: 'v', plateNumber: 'NEW', model: 'Model', status: 'available' })
  await seed('rental_vehicles', { id: 'x', plateNumber: 'NEW2', model: 'Model', status: 'blocked' })
  const options = { statuses: ['available' as const], excludeVehicleIds: [] }
  const online = onlineManager.isOnline()
  onlineManager.setOnline(false)
  try {
    const query = { queryKey: queryKeys.localLookups.search(workspaceId, 'vehicles', { search: 'new', ...options }, {}),
      queryFn: () => readSqliteVehicleSuggestions(workspaceId, 'new', options), networkMode: 'always' as const }
    expect((await queryClient.fetchQuery(query)).map(row => row.id)).toEqual(['v'])
    await db.rental_vehicles.put({ id: 'v', workspaceId, plateNumber: 'NEW3', model: 'Model', status: 'available' } as RentalVehicle)
    expect((await queryClient.fetchQuery(query))[0].plateNumber).toBe('NEW3')
    expect(await readSqliteVehicleSuggestions(workspaceId, 'new', { ...options, excludeVehicleIds: ['v'] })).toEqual([])
  } finally { onlineManager.setOnline(online) }
})

it('resolves membership from SQLite instead of the identity mirror', async () => {
  await db.users.put({ id: 'staff', workspaceId, role: 'admin', isDeleted: false } as never)
  await seed('users', { id: 'staff', role: 'staff', isDeleted: false })
  expect(await readSqliteMemberRole(workspaceId, 'staff')).toBe('staff')
  expect(await readSqliteMemberRole(workspaceId, 'missing')).toBeNull()
})

it('returns only matching product variants in autocomplete mode', async () => {
  await seed('products', { id: 'parent', name: 'Family', sku: 'root' })
  for (let i = 0; i < 20; i++) await seed('products', { id: 'v' + i, parentProductId: 'parent', name: 'Sibling ' + i })
  await seed('products', { id: 'target', parentProductId: 'parent', name: 'Unique match', sku: 'target' })
  const page = await readSqliteCatalog({ ...catalogDefaults(workspaceId), search: 'Unique match' },
    { isAdmin: true, excludedStorageIds: [], serviceIds: null, mode: 'autocomplete' })
  expect(page.products.map(row => row.id)).toEqual(['target'])
})

it('only returns parent labels permitted by the same product scope', async () => {
  await seed('products', { id: 'public', name: 'Public' })
  await seed('products', { id: 'private', name: 'Private', categoryIds: ['restricted'] })
  const scope = { isAdmin: false, excludedStorageIds: [], serviceIds: null, excludedCategoryIds: ['restricted'] }
  expect(await readSqliteProductParentLabels(workspaceId, ['public', 'private'], scope))
    .toEqual([{ id: 'public', name: 'Public' }])
})

it('records Local product autocomplete as a read with a data stage when debugging is enabled', async () => {
  setActiveBusinessUser('admin', 'admin', workspaceId)
  await seed('products', { id: 'p', name: 'Current product', sku: 'SKU' })
  setCrudDebuggerEnabled(true)
  try {
    const results = await searchProductAutocompleteSuggestions(workspaceId, 'Current', [], [])
    expect(results.map(row => row.id)).toEqual(['p'])
    expect(getCrudTraceHistory()[0]).toMatchObject({ action: 'read', entityKey: 'product', workspaceMode: 'local',
      status: 'success', stages: [
        { labelKey: 'crudDebugger.stages.productAutocompleteLocal', layer: 'data', status: 'success' },
        { labelKey: 'crudDebugger.stages.productAutocompletePermissions', layer: 'application', status: 'success' },
        { labelKey: 'crudDebugger.stages.productAutocompleteSql', layer: 'data', status: 'success' },
      ] })
  } finally {
    setCrudDebuggerEnabled(false)
    clearCrudTrace()
  }
})

it('searches matching products with storage, category, service and stock boundaries before limiting', async () => {
  for (let i = 0; i < 20; i++) {
    await seed('products', { id: `hidden-${i}`, name: `Match A ${i}`, storageScope: 'storage', storageId: 'blocked' })
  }
  await seed('products', { id: 'visible', name: 'Match Z', storageScope: 'storage', storageId: 'blocked' })
  await seed('inventory', { id: 'position', productId: 'visible', storageId: 'open', quantity: 3 })
  await seed('products', { id: 'category', name: 'Match category', categoryIds: ['blocked-category'] })
  await seed('products', { id: 'service', name: 'Match service', isService: true })
  const scope = { isAdmin: false, excludedStorageIds: ['blocked'], serviceIds: [], excludedCategoryIds: ['blocked-category'] }
  expect((await readSqliteProductAutocomplete(workspaceId, 'Match', scope)).map(row => row.id)).toEqual(['visible'])
  expect((await readSqliteProductAutocomplete(workspaceId, 'Match', { ...scope, storageId: 'open', requirePositiveStock: true }))
    .map(row => [row.id, row.quantity])).toEqual([['visible', 3]])
  expect(await readSqliteProductAutocomplete(workspaceId, 'Match', { ...scope, storageId: 'blocked' })).toEqual([])
})

it('resolves Local service permissions from SQLite without exposing restricted services', async () => {
  await seed('users', { id: 'staff', role: 'staff' })
  await seed('products', { id: 'public', name: 'Public', isService: true })
  await seed('products', { id: 'allowed', name: 'Allowed', isService: true })
  await seed('products', { id: 'denied', name: 'Denied', isService: true })
  await seed('service_access_category_services', { id: 'a', serviceId: 'allowed', categoryId: 'mine' })
  await seed('service_access_category_services', { id: 'b', serviceId: 'denied', categoryId: 'other' })
  await seed('service_access_category_members', { id: 'm', userId: 'staff', categoryId: 'mine' })
  invalidateServiceAccessCache(workspaceId)
  expect([...(await fetchAccessibleServiceIds(workspaceId) ?? [])].sort()).toEqual(['allowed', 'public'])
  invalidateServiceAccessCache(workspaceId)
})

it('uses product relationship indexes for the autocomplete candidate checks', async () => {
  await seed('products', { id: 'p', name: 'Match', storageScope: 'storage' })
  const select = vi.spyOn(sql(), 'select')
  try {
    await readSqliteProductAutocomplete(workspaceId, 'Match', {
      isAdmin: false, excludedStorageIds: ['blocked'], serviceIds: null, excludedCategoryIds: ['blocked-category'],
    })
    const [statement, values] = select.mock.calls[0]
    const plan = await sql().select<Array<{ detail: string }>>(`EXPLAIN QUERY PLAN ${statement}`, values)
    expect(plan.map(row => row.detail).join('\n')).toContain('idx_local_inventory_productId_storageId')
    expect(plan.map(row => row.detail).join('\n')).toContain('idx_local_product_categories_productId_categoryId')
  } finally {
    select.mockRestore()
  }
})

it('routes Local autocomplete entry points to SQLite even when connected', async () => {
  setNetworkStatus(true)
  await db.business_partners.put(partner('p', 'Stale partner') as BusinessPartner)
  await db.rental_vehicles.put({ id: 'v', workspaceId, plateNumber: 'OLD', model: 'Old', status: 'available' } as RentalVehicle)
  await seed('business_partners', partner('p', 'Current partner'))
  await seed('rental_vehicles', { id: 'v', plateNumber: 'NEW', model: 'Current', status: 'available' })
  const partners = await searchBusinessPartnerAutocompleteSuggestions(workspaceId, 'Current', {},
    { userId: 'staff', role: 'staff', featureEnabled: false })
  const vehicles = await searchRentalVehicleAutocompleteSuggestions(workspaceId, 'Current')
  expect(partners.map(row => row.partnerName)).toEqual(['Current partner'])
  expect(vehicles.map(row => row.plateNumber)).toEqual(['NEW'])
})

it('invalidates partner lookups when group membership changes', async () => {
  await db.business_partners.put(partner('p', 'Partner') as BusinessPartner)
  await db.business_partner_groups.put({ id: 'g', workspaceId, accessType: 'protected' } as never)
  await db.business_partner_group_partners.put({ id: 'link', workspaceId, groupId: 'g', businessPartnerId: 'p' } as never)
  const query = {
    queryKey: queryKeys.localLookups.search(workspaceId, 'partners', { search: 'Partner' }, viewer),
    queryFn: () => readSqlitePartnerSearch(workspaceId, { search: 'Partner', viewer, options: {} }),
    networkMode: 'always' as const,
  }
  expect((await queryClient.fetchQuery(query)).totalCount).toBe(0)
  await db.business_partner_group_users.put({ id: 'member', workspaceId, groupId: 'g', userId: 'staff' } as never)
  expect((await queryClient.fetchQuery(query)).items.map(row => row.partner.id)).toEqual(['p'])
})
