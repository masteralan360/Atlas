import 'fake-indexeddb/auto'
import { useProductSqliteTestDb } from './productSqliteTestDb'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { setActiveBusinessUser, setNetworkStatus } from '@/lib/network'
import {
    clearCrudTrace,
    getCrudTraceSnapshot,
    setCrudDebuggerEnabled,
} from '@/dev/crud-debugger/trace'
import { clearWorkspaceModeSnapshot, writeWorkspaceModeSnapshot } from '@/workspace/workspaceMode'

import { db } from './database'
import { toSnakeCase } from '@/lib/utils'

const remote = vi.hoisted(() => ({
    calls: [] as Array<{ name: string; args: Record<string, unknown> }>,
    failures: [] as Array<{ message: string; code?: string }>,
    data: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/supabaseSchema', () => ({
    getPartnerSyncWriteRpc: (tableName: string) => ({
        business_partners: 'sync_business_partner',
        customers: 'sync_customer',
        suppliers: 'sync_supplier'
    }[tableName]),
    getSupabaseClientForTable: () => ({
        rpc: async (name: string, args: Record<string, unknown>) => {
            remote.calls.push({ name, args })
            return { error: remote.failures.shift() ?? null, data: remote.data }
        }
    })
}))

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001'
let createBusinessPartner: typeof import('./businessPartners').createBusinessPartner
let deleteBusinessPartner: typeof import('./businessPartners').deleteBusinessPartner
let mergeBusinessPartners: typeof import('./businessPartners').mergeBusinessPartners
let replaceAgentExcludedCategories: typeof import('./businessPartners').replaceAgentExcludedCategories
let updateBusinessPartner: typeof import('./businessPartners').updateBusinessPartner
let fetchBusinessPartnerSummary: typeof import('./businessPartners').fetchBusinessPartnerSummary
let canAccessBusinessPartnerInLocalCache: typeof import('./businessPartnerAccess').canAccessBusinessPartnerInLocalCache

async function createAgentForExcludedCategoryTest() {
    const partner = await createBusinessPartner(WORKSPACE_ID, {
        partnerName: 'Excluded Category Agent',
        phone: '07500000008',
        defaultCurrency: 'iqd',
        creditLimit: 0,
        role: 'agent',
        agent: {
            zone: 'Central District',
            agentType: 'field_agent',
            status: 'active'
        }
    }, { allowAgentRole: true })

    return partner.agentFacetId!
}

async function createCategoryForExcludedCategoryTest() {
    const now = new Date().toISOString()
    const categoryId = '00000000-0000-4000-8000-000000000010'
    await db.categories.put({
        id: categoryId,
        workspaceId: WORKSPACE_ID,
        name: 'Restricted category',
        createdAt: now,
        updatedAt: now,
        syncStatus: 'synced',
        lastSyncedAt: now,
        version: 1,
        isDeleted: false
    })
    return categoryId
}

function installBrowserStorage() {
    const rows = new Map<string, string>()
    const storage = {
        get length() {
            return rows.size
        },
        getItem: (key: string) => rows.get(key) ?? null,
        setItem: (key: string, value: string) => rows.set(key, value),
        removeItem: (key: string) => rows.delete(key),
        clear: () => rows.clear(),
        key: (index: number) => Array.from(rows.keys())[index] ?? null
    }

    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: storage
    })
    Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        value: storage
    })
    const browserTarget = {
        localStorage: storage,
        sessionStorage: storage,
        URL: globalThis.URL,
        location: { origin: 'http://localhost', hash: '', pathname: '/' },
        addEventListener: () => undefined,
        removeEventListener: () => undefined
    }

    Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: browserTarget
    })
    const documentHead = {
        firstChild: null,
        appendChild: () => undefined,
        insertBefore: () => undefined
    }
    Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
            visibilityState: 'visible',
            dir: 'ltr',
            documentElement: { lang: 'en', dir: 'ltr' },
            head: documentHead,
            getElementsByTagName: () => [documentHead],
            createElement: () => ({
                appendChild: () => undefined,
                setAttribute: () => undefined,
                styleSheet: null
            }),
            createTextNode: () => ({}),
            addEventListener: () => undefined,
            removeEventListener: () => undefined
        }
    })
    // The partner module imports the shared application shell, which imports
    // drag-and-drop support. The test never renders it, but its module setup
    // performs an Element feature check.
    Object.defineProperty(globalThis, 'Element', {
        configurable: true,
        value: class Element {}
    })
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { onLine: false }
    })
    // Imported print utilities load pdfjs during this suite. These lightweight
    // browser constructors are sufficient because the partner tests do not
    // render or rasterize PDFs.
    Object.defineProperty(globalThis, 'DOMMatrix', {
        configurable: true,
        value: class DOMMatrix {}
    })
    Object.defineProperty(globalThis, 'ImageData', {
        configurable: true,
        value: class ImageData {}
    })
    Object.defineProperty(globalThis, 'Path2D', {
        configurable: true,
        value: class Path2D {}
    })
    Object.defineProperty(globalThis.URL, 'createObjectURL', {
        configurable: true,
        value: () => 'blob:atlas-test'
    })
    Object.defineProperty(globalThis.URL, 'revokeObjectURL', {
        configurable: true,
        value: () => undefined
    })
}

const sqlite = useProductSqliteTestDb(WORKSPACE_ID)

describe('business partner agent facets', () => {
    beforeAll(async () => {
        installBrowserStorage()
        const businessPartners = await import('./businessPartners')
        createBusinessPartner = businessPartners.createBusinessPartner
        deleteBusinessPartner = businessPartners.deleteBusinessPartner
        mergeBusinessPartners = businessPartners.mergeBusinessPartners
        replaceAgentExcludedCategories = businessPartners.replaceAgentExcludedCategories
        updateBusinessPartner = businessPartners.updateBusinessPartner
        fetchBusinessPartnerSummary = businessPartners.fetchBusinessPartnerSummary
        const access = await import('./businessPartnerAccess')
        canAccessBusinessPartnerInLocalCache = access.canAccessBusinessPartnerInLocalCache
    }, 60_000)

    beforeEach(async () => {
        await db.delete()
        await db.open()
        remote.calls = []
        remote.failures = []
        remote.data = []
        setActiveBusinessUser(null)
        setNetworkStatus(true)
        writeWorkspaceModeSnapshot({ workspaceId: WORKSPACE_ID, dataMode: 'local' })
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        setActiveBusinessUser(null)
        clearWorkspaceModeSnapshot(WORKSPACE_ID)
        setNetworkStatus(true)
    })

    afterAll(async () => {
        await db.delete()
    })

    it('uses SQLite identity for updates even when the UI mirror is missing or stale', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Original', phone: '111', defaultCurrency: 'usd', creditLimit: 0, role: 'customer'
        })
        await sqlite().execute(
            "UPDATE local_entities SET payload=json_set(payload,'$.phone','222','$.version',json_extract(payload,'$.version')+1) WHERE entity_type=? AND entity_id=?",
            ['business_partners', partner.id]
        )
        // Remove only the IndexedDB mirror, bypassing the Local write adapter.
        const native = db.backendDB().transaction('business_partners', 'readwrite')
        await new Promise<void>((resolve, reject) => {
            native.objectStore('business_partners').delete(partner.id)
            native.oncomplete = () => resolve()
            native.onerror = () => reject(native.error)
        })
        const updated = await updateBusinessPartner(partner.id, { partnerName: 'Updated' })
        expect(updated).toMatchObject({ partnerName: 'Updated', phone: '222', version: partner.version + 2 })
        expect(await db.business_partners.get(partner.id)).toMatchObject({ phone: '222' })
    })

    it('rolls back all Local partner records when a facet fails to commit', async () => {
        await sqlite().execute("CREATE TRIGGER fail_partner_facet BEFORE INSERT ON local_entities WHEN NEW.entity_type='suppliers' BEGIN SELECT RAISE(ABORT,'injected facet failure'); END")
        await expect(createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Atomic', phone: '111', defaultCurrency: 'usd', creditLimit: 0, role: 'both'
        })).rejects.toThrow()
        const rows = await sqlite().select<Array<{ count: number }>>(
            "SELECT count(*) count FROM local_entities WHERE entity_type IN ('business_partners','customers','suppliers')"
        )
        expect(rows[0].count).toBe(0)
        expect(await db.business_partners.count()).toBe(0)
    })

    it('rejects a stale prepared write without overwriting the newer SQLite row', async () => {
        const { PartnerLocalWrites } = await import('./partnerLocalWrites')
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Original', phone: '111', defaultCurrency: 'usd', creditLimit: 0, role: 'customer'
        })
        const writes = new PartnerLocalWrites(WORKSPACE_ID)
        const current = (await writes.get(db.business_partners, partner.id))!
        writes.put(db.business_partners, { ...current, partnerName: 'Stale', version: current.version + 1 })
        await updateBusinessPartner(partner.id, { partnerName: 'Newer' })
        await expect(writes.commit()).rejects.toThrow('version conflict')
        expect(await db.business_partners.get(partner.id)).toMatchObject({ partnerName: 'Newer' })
    })

    it('blocks deletion when a loan exists only in SQLite', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Borrower', phone: '111', defaultCurrency: 'usd', creditLimit: 0, role: 'customer'
        })
        await sqlite().execute(
            'INSERT INTO local_entities(entity_type,entity_id,workspace_id,payload) VALUES (?,?,?,?)',
            ['loans', 'loan-only-in-sqlite', WORKSPACE_ID, JSON.stringify({
                id: 'loan-only-in-sqlite', workspaceId: WORKSPACE_ID, linkedPartyType: 'business_partner',
                linkedPartyId: partner.id, version: 1, isDeleted: false
            })]
        )
        await expect(deleteBusinessPartner(partner.id)).rejects.toThrow('transaction history')
        expect((await db.business_partners.get(partner.id))?.isDeleted).toBe(false)
    })

    it('rolls back a Local merge when a related order cannot be committed', async () => {
        const input = { phone: '111', defaultCurrency: 'usd' as const, creditLimit: 0, role: 'customer' as const }
        const primary = await createBusinessPartner(WORKSPACE_ID, { ...input, partnerName: 'Primary' })
        const secondary = await createBusinessPartner(WORKSPACE_ID, { ...input, partnerName: 'Secondary' })
        await db.sales_orders.put({ id: 'merge-order', workspaceId: WORKSPACE_ID, businessPartnerId: secondary.id,
            customerId: secondary.customerFacetId, version: 1, isDeleted: false, items: [] } as never)
        await sqlite().execute("CREATE TRIGGER fail_merge_order BEFORE INSERT ON local_entities WHEN NEW.entity_type='sales_orders' BEGIN SELECT RAISE(ABORT,'injected order failure'); END")
        await expect(mergeBusinessPartners(primary.id, secondary.id)).rejects.toThrow()
        expect(await db.business_partners.get(secondary.id)).toMatchObject({ mergedIntoBusinessPartnerId: null })
        const rows = await sqlite().select<Array<{ payload: string }>>(
            'SELECT payload FROM local_entities WHERE entity_type=? AND entity_id=?', ['business_partners', secondary.id])
        expect(JSON.parse(rows[0].payload).mergedIntoBusinessPartnerId).toBeNull()
    })

    it('includes immutable financial history through chained Local merges', async () => {
        const input = { phone: '111', defaultCurrency: 'usd' as const, creditLimit: 0, role: 'customer' as const }
        const first = await createBusinessPartner(WORKSPACE_ID, { ...input, partnerName: 'First' })
        const second = await createBusinessPartner(WORKSPACE_ID, { ...input, partnerName: 'Second' })
        const third = await createBusinessPartner(WORKSPACE_ID, { ...input, partnerName: 'Third' })
        const insert = (table: string, row: Record<string, unknown>) => sqlite().execute(
            'INSERT INTO local_entities(entity_type,entity_id,workspace_id,payload) VALUES (?,?,?,?)',
            [table, row.id, WORKSPACE_ID, JSON.stringify({ ...row, workspaceId: WORKSPACE_ID, isDeleted: false })]
        )
        await insert('payment_transactions', { id: 'historical-payment', sourceType: 'direct_transaction', amount: 12,
            currency: 'usd', metadata: { businessPartnerId: second.id, partnerAccountEffect: 'increase_receivable' } })
        await insert('installment_sales', { id: 'historical-installment', customerBusinessPartnerId: second.id,
            customerBalanceAmount: 8, currency: 'usd', status: 'active' })
        await mergeBusinessPartners(first.id, second.id)
        const merged = await mergeBusinessPartners(third.id, first.id)
        const { readLocalPartnerSummaries } = await import('./businessPartners')
        expect((await readLocalPartnerSummaries(WORKSPACE_ID, [merged]))[0].receivableBalance).toBe(20)
        await expect(deleteBusinessPartner(third.id)).rejects.toThrow('transaction history')
        const rows = await sqlite().select<Array<{ payload: string }>>(
            'SELECT payload FROM local_entities WHERE entity_type=? AND entity_id=?', ['payment_transactions', 'historical-payment'])
        expect(JSON.parse(rows[0].payload).metadata.businessPartnerId).toBe(second.id)
    })

    it('derives Local partner balances from SQLite without updating the stored partner', async () => {
        const { readLocalPartnerSummaries, recalculateBusinessPartnerSummary, loadAllBusinessPartnerDirectoryRows } = await import('./businessPartners')
        const partner = {
            id: 'partner-summary', workspaceId: WORKSPACE_ID, partnerName: 'Summary', role: 'both',
            defaultCurrency: 'usd', customerFacetId: 'customer-summary', supplierFacetId: 'supplier-summary',
            totalSalesOrders: 999, receivableBalance: 999, version: 1, isDeleted: false,
        } as unknown as import('./models').BusinessPartner
        const insert = async (table: string, row: Record<string, unknown>) => sqlite().execute(
            'INSERT INTO local_entities(entity_type,entity_id,workspace_id,payload) VALUES (?,?,?,?)',
            [table, row.id, WORKSPACE_ID, JSON.stringify({ ...row, workspaceId: WORKSPACE_ID, isDeleted: false })]
        )
        await insert('business_partners', partner as unknown as Record<string, unknown>)
        await insert('sales_orders', { id: 'sale-1', businessPartnerId: partner.id, status: 'completed', total: 100, paidAmount: 70, currency: 'usd' })
        await insert('sales_orders', { id: 'sale-2', customerId: 'customer-summary', status: 'pending', total: 50, paidAmount: 0, currency: 'usd' })
        await insert('purchase_orders', { id: 'purchase-1', supplierId: 'supplier-summary', status: 'received', total: 40, paidAmount: 10, currency: 'usd' })
        await insert('payment_transactions', { id: 'direct-1', sourceType: 'direct_transaction', amount: 10, currency: 'usd',
            metadata: { businessPartnerId: partner.id, partnerAccountEffect: 'increase_receivable' } })
        const [summary] = await readLocalPartnerSummaries(WORKSPACE_ID, [partner])
        expect(summary).toMatchObject({ totalSalesOrders: 2, totalSalesValue: 100, receivableBalance: 90,
            totalPurchaseOrders: 1, totalPurchaseValue: 40, payableBalance: 30, netExposure: 60 })
        const { queryClient } = await import('@/query/queryClient')
        const { queryKeys } = await import('@/query/queryKeys')
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        await db.sales_orders.put({ id: 'sale-3', workspaceId: WORKSPACE_ID, businessPartnerId: partner.id,
            status: 'draft', total: 20, paidAmount: 0, currency: 'usd', items: [], version: 1,
            isDeleted: false } as unknown as import('./models').SalesOrder)
        expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.businessPartners.all(WORKSPACE_ID) }))
        expect((await readLocalPartnerSummaries(WORKSPACE_ID, [partner]))[0].totalSalesOrders).toBe(3)
        const directory = await loadAllBusinessPartnerDirectoryRows(WORKSPACE_ID, {}, { featureEnabled: false, userId: null, role: null })
        expect(directory.find(row => row.id === partner.id)).toMatchObject({ totalSalesOrders: 3, receivableBalance: 90 })
        await recalculateBusinessPartnerSummary(WORKSPACE_ID, partner.id)
        const rows = await sqlite().select<Array<{ payload: string }>>('SELECT payload FROM local_entities WHERE entity_id=?', [partner.id])
        expect(JSON.parse(rows[0].payload)).toMatchObject({ totalSalesOrders: 999, receivableBalance: 999, version: 1 })
    })

    it('rejects the Agent role without module access', async () => {
        await expect(createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Unauthorized Agent',
            phone: '07500000999',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'agent',
            agent: {
                zone: 'Restricted District',
                agentType: 'field_agent',
                status: 'active'
            }
        })).rejects.toThrow('Agent roles require workspace Agents module access')
    })

    it('shows only the layers executed by Local and Cloud business-partner creates', async () => {
        clearCrudTrace()
        setCrudDebuggerEnabled(true)
        try {
            const localPartner = await createBusinessPartner(WORKSPACE_ID, {
                partnerName: 'Local traced partner',
                phone: '07500000101',
                defaultCurrency: 'iqd',
                creditLimit: 0,
                role: 'customer'
            })
            const localTrace = getCrudTraceSnapshot()
            expect(localTrace).toMatchObject({ action: 'create', entityKey: 'businessPartner', status: 'success', workspaceMode: 'local' })
            expect(localTrace?.entityId).toBe(localPartner.id)
            expect(localTrace?.stages.map((stage) => stage.layer)).toEqual(expect.arrayContaining(['application', 'data', 'persistence']))
            expect(localTrace?.stages.some((stage) => stage.layer === 'network')).toBe(false)

            clearCrudTrace()
            writeWorkspaceModeSnapshot({ workspaceId: WORKSPACE_ID, dataMode: 'cloud' })
            const cloudPartner = await createBusinessPartner(WORKSPACE_ID, {
                partnerName: 'Cloud traced partner',
                phone: '07500000102',
                defaultCurrency: 'iqd',
                creditLimit: 0,
                role: 'customer'
            })
            const cloudTrace = getCrudTraceSnapshot()
            expect(cloudTrace).toMatchObject({ action: 'create', entityKey: 'businessPartner', entityId: cloudPartner.id, status: 'success', workspaceMode: 'cloud' })
            expect(localPartner.id).not.toBe(cloudPartner.id)
            expect(cloudTrace?.stages.some((stage) => stage.layer === 'network' && stage.status === 'success')).toBe(true)
            expect(cloudTrace?.stages.some((stage) => stage.layer === 'response' && stage.status === 'success')).toBe(true)
        } finally {
            setCrudDebuggerEnabled(false)
            clearCrudTrace()
            writeWorkspaceModeSnapshot({ workspaceId: WORKSPACE_ID, dataMode: 'local' })
        }
    })

    it('uses partnerName as the only active identity across commercial facets', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Northwind Trading',
            phone: '07500000009',
            defaultCurrency: 'usd',
            creditLimit: 0,
            role: 'both'
        })

        const customer = await db.customers.get(partner.customerFacetId!)
        const supplier = await db.suppliers.get(partner.supplierFacetId!)
        expect(partner).toMatchObject({ partnerName: 'Northwind Trading' })
        expect(customer).toMatchObject({ partnerName: 'Northwind Trading' })
        expect(supplier).toMatchObject({ partnerName: 'Northwind Trading' })
        expect(partner).not.toHaveProperty('name')
        expect(partner).not.toHaveProperty('contactName')
        expect(customer).not.toHaveProperty('name')
        expect(supplier).not.toHaveProperty('name')

        await updateBusinessPartner(partner.id, { partnerName: 'Northwind Group' })
        expect((await db.customers.get(partner.customerFacetId!))?.partnerName).toBe('Northwind Group')
        expect((await db.suppliers.get(partner.supplierFacetId!))?.partnerName).toBe('Northwind Group')
    })

    it('keeps stored summaries untouched and derives them in the current currency on demand', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Fast contact edit', phone: '07500000301', defaultCurrency: 'usd', creditLimit: 0, role: 'customer'
        })
        // Simulate legacy stored totals while leaving the UI mirror stale.
        await sqlite().execute("UPDATE local_entities SET payload=json_set(payload,'$.totalSalesValue',120,'$.receivableBalance',40,'$.netExposure',40) WHERE entity_type=? AND entity_id=?",
            ['business_partners', partner.id])
        clearCrudTrace()
        setCrudDebuggerEnabled(true)
        try {
            await updateBusinessPartner(partner.id, { partnerName: 'Updated contact', phone: '07500000302' })
            expect(getCrudTraceSnapshot()?.stages.some((stage) => stage.labelKey === 'crudDebugger.stages.businessPartnerSummary')).toBe(false)
            expect(await db.business_partners.get(partner.id)).toMatchObject({ totalSalesValue: 120, receivableBalance: 40, netExposure: 40 })
            expect(await db.customers.get(partner.customerFacetId!)).toMatchObject({ partnerName: 'Updated contact', phone: '07500000302' })
            await updateBusinessPartner(partner.id, { defaultCurrency: 'iqd' })
            const stored = await db.business_partners.get(partner.id)
            expect(stored).toMatchObject({ defaultCurrency: 'iqd', totalSalesValue: 120, receivableBalance: 40, netExposure: 40 })
            const { readLocalPartnerSummaries } = await import('./businessPartners')
            expect((await readLocalPartnerSummaries(WORKSPACE_ID, [stored!]))[0])
                .toMatchObject({ defaultCurrency: 'iqd', totalSalesValue: 0, receivableBalance: 0, netExposure: 0 })
        } finally {
            setCrudDebuggerEnabled(false)
            clearCrudTrace()
        }
    })

    it('retires a removed supplier facet before syncing the customer-only partner in Cloud', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Role change supplier',
            phone: '07500000030',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'both'
        })
        const supplierId = partner.supplierFacetId!

        writeWorkspaceModeSnapshot({ workspaceId: WORKSPACE_ID, dataMode: 'cloud' })
        setNetworkStatus(true)
        await updateBusinessPartner(partner.id, { role: 'customer' })

        const supplierDeleteIndex = remote.calls.findIndex((call) => call.name === 'sync_supplier')
        const partnerUpdateIndex = remote.calls.findIndex((call) => call.name === 'sync_business_partner')
        const supplierDelete = remote.calls[supplierDeleteIndex]
        const partnerUpdate = remote.calls[partnerUpdateIndex]

        expect(supplierDelete).toMatchObject({
            args: {
                p_operation: 'soft_delete',
                p_entity_id: supplierId,
                p_workspace_id: WORKSPACE_ID
            }
        })
        expect(supplierDeleteIndex).toBeGreaterThanOrEqual(0)
        expect(partnerUpdateIndex).toBeGreaterThan(supplierDeleteIndex)
        expect(partnerUpdate?.args.p_payload).toMatchObject({
            role: 'customer',
            supplier_facet_id: null
        })
        expect(await db.suppliers.get(supplierId)).toMatchObject({ isDeleted: true })
        expect(await db.business_partners.get(partner.id)).toMatchObject({
            role: 'customer',
            supplierFacetId: null
        })
    })

    it('keeps a supplier tombstone queued when Supabase temporarily rejects facet retirement', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Retry role change supplier',
            phone: '07500000031',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'both'
        })
        const supplierId = partner.supplierFacetId!
        remote.failures.push({ code: '42501', message: 'Supplier access denied' })

        writeWorkspaceModeSnapshot({ workspaceId: WORKSPACE_ID, dataMode: 'cloud' })
        setNetworkStatus(true)
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        await updateBusinessPartner(partner.id, { role: 'customer' })

        expect(await db.offline_mutations
            .where('[entityType+entityId+status]')
            .equals(['suppliers', supplierId, 'pending'])
            .first())
            .toMatchObject({
                operation: 'delete',
                payload: { id: supplierId, businessPartnerId: partner.id }
            })
        expect(await db.business_partners.get(partner.id)).toMatchObject({
            role: 'customer',
            supplierFacetId: null
        })
        errorSpy.mockRestore()
    })

    it('cleans up an old supplier facet when a customer-only partner is edited again', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Stale role change supplier',
            phone: '07500000032',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'both'
        })
        const staleCustomer = { ...partner, role: 'customer' as const, version: partner.version + 1 }
        await db.business_partners.put(staleCustomer)

        writeWorkspaceModeSnapshot({ workspaceId: WORKSPACE_ID, dataMode: 'cloud' })
        setNetworkStatus(false)
        await updateBusinessPartner(partner.id, { notes: 'Clean up legacy supplier facet' })

        const queued = (await db.offline_mutations.where('workspaceId').equals(WORKSPACE_ID).toArray())
            .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        expect(queued.map((mutation) => [mutation.entityType, mutation.operation])).toEqual([
            ['suppliers', 'delete'],
            ['business_partners', 'update'],
            ['customers', 'update']
        ])
        expect(await db.suppliers.get(partner.supplierFacetId!)).toMatchObject({ isDeleted: true })
        expect(await db.business_partners.get(partner.id)).toMatchObject({ supplierFacetId: null })
    })

    it('removes retired email and country values from legacy partner input', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Northwind Trading',
            phone: '07500000018',
            defaultCurrency: 'usd',
            creditLimit: 0,
            role: 'customer',
            email: 'legacy@example.test',
            country: 'Iraq'
        } as unknown as Parameters<typeof createBusinessPartner>[1])

        expect(partner).not.toHaveProperty('email')
        expect(partner).not.toHaveProperty('country')
        const stored = await db.business_partners.get(partner.id)
        expect(stored).not.toHaveProperty('email')
        expect(stored).not.toHaveProperty('country')
    })

    it('rejects a blank partnerName without persisting a partner', async () => {
        await expect(createBusinessPartner(WORKSPACE_ID, {
            partnerName: '   ',
            phone: '07500000010',
            address: 'Erbil',
            defaultCurrency: 'usd',
            creditLimit: 0,
            role: 'customer'
        })).rejects.toThrow('Partner name is required')

        expect(await db.business_partners.count()).toBe(0)
    })

    it('persists the compact customer payload as a customer partner', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Quick Customer',
            phone: '07500000012',
            address: 'Erbil',
            defaultCurrency: 'usd',
            creditLimit: 0,
            role: 'customer'
        })

        expect(partner).toMatchObject({
            partnerName: 'Quick Customer',
            phone: '07500000012',
            address: 'Erbil',
            role: 'customer',
            defaultCurrency: 'usd',
            creditLimit: 0
        })
        expect(await db.customers.get(partner.customerFacetId!)).toMatchObject({
            businessPartnerId: partner.id,
            partnerName: 'Quick Customer'
        })
    })

    it('makes newly created customer records accessible to the workspace', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Workspace customer',
            phone: '07500000020',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'customer'
        })

        expect(partner).not.toHaveProperty('staffVisibility')
        expect(partner).not.toHaveProperty('ownerUserId')
        await expect(canAccessBusinessPartnerInLocalCache(
            WORKSPACE_ID,
            partner.id,
            'customer'
        )).resolves.toBe(true)
        await expect(canAccessBusinessPartnerInLocalCache(
            '00000000-0000-4000-8000-000000000099',
            partner.id,
            'customer'
        )).resolves.toBe(false)
    })

    it('lets staff create and access suppliers without a visibility setting', async () => {
        await db.workspaces.put({
            id: WORKSPACE_ID,
            workspaceId: WORKSPACE_ID,
            data_mode: 'local',
            suppliers_admin_only: true
        } as never)

        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Workspace supplier',
            phone: '07500000027',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'supplier'
        })

        expect(partner.role).toBe('supplier')
        await expect(canAccessBusinessPartnerInLocalCache(
            WORKSPACE_ID,
            partner.id,
            'supplier'
        )).resolves.toBe(true)
    })

    it('ignores retired private flags on cached partner rows', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Legacy private customer',
            phone: '07500000028',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'customer'
        })
        await db.business_partners.put({
            ...partner,
            staffVisibility: 'owner_private',
            ownerUserId: '00000000-0000-4000-8000-000000000029',
            version: partner.version + 1
        } as typeof partner)

        await expect(canAccessBusinessPartnerInLocalCache(
            WORKSPACE_ID,
            partner.id,
            'customer'
        )).resolves.toBe(true)
    })

    it('lets staff update the role of a mixed partner', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Existing mixed partner',
            phone: '07500000024',
            defaultCurrency: 'iqd',
            creditLimit: 250,
            role: 'both'
        })

        await updateBusinessPartner(partner.id, {
            partnerName: 'Updated partner',
            role: 'customer',
            creditLimit: 0,
            payableCreditLimit: null
        })

        expect(await db.business_partners.get(partner.id)).toMatchObject({
            partnerName: 'Updated partner',
            role: 'customer',
            payableCreditLimit: null
        })
    })
    it('creates an agent facet linked to the business partner', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'North Route Agent',
            phone: '07500000000',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'agent',
            agent: {
                zone: 'North District',
                agentType: 'field_agent',
                linkedUserId: null,
                status: 'active'
            }
        }, { allowAgentRole: true })

        expect(partner.agentFacetId).toBeTruthy()
        const agent = await db.agents.get(partner.agentFacetId!)
        expect(agent).toMatchObject({
            businessPartnerId: partner.id,
            zone: 'North District',
            agentType: 'field_agent',
            status: 'active'
        })
        expect(agent).not.toHaveProperty('imageUrl')
    })

    it('rejects a driver without vehicle details before persisting the partner', async () => {
        await expect(createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Driver Without Vehicle',
            phone: '07500000001',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'agent',
            agent: {
                zone: 'Central District',
                agentType: 'driver',
                status: 'active'
            }
        }, { allowAgentRole: true })).rejects.toThrow('Car model and plate number are required for drivers')

        expect(await db.business_partners.count()).toBe(0)
        expect(await db.agents.count()).toBe(0)
    })

    it('marks the agent facet inactive when the partner changes roles', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Convertible Agent',
            phone: '07500000002',
            defaultCurrency: 'usd',
            creditLimit: 0,
            role: 'agent',
            agent: {
                zone: 'West District',
                agentType: 'driver',
                carModel: 'Toyota Hilux',
                plateNumber: '12 A 3456',
                status: 'active'
            }
        }, { allowAgentRole: true })

        const activeAssignment = await db.fleet_vehicle_assignments
            .where('agentId')
            .equals(partner.agentFacetId!)
            .first()
        const vehicle = activeAssignment
            ? await db.fleet_vehicles.get(activeAssignment.vehicleId)
            : undefined
        expect(vehicle).toMatchObject({
            plateNumber: '12 A 3456',
            model: 'Toyota Hilux'
        })
        expect(activeAssignment?.status).toBe('active')

        await updateBusinessPartner(partner.id, { role: 'customer' }, { allowAgentRole: true })

        const agent = await db.agents.get(partner.agentFacetId!)
        expect(agent?.status).toBe('inactive')
        const endedAssignment = await db.fleet_vehicle_assignments.get(activeAssignment!.id)
        expect(endedAssignment?.status).toBe('ended')
        expect(endedAssignment?.endedAt).toBeTruthy()
    })

    it('prevents one workspace user from being linked to multiple agents', async () => {
        const linkedUserId = '00000000-0000-4000-8000-000000000099'
        await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'First Linked Agent',
            phone: '07500000004',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'agent',
            agent: {
                zone: 'North District',
                agentType: 'field_agent',
                linkedUserId,
                status: 'active'
            }
        }, { allowAgentRole: true })

        await expect(createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Second Linked Agent',
            phone: '07500000005',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'agent',
            agent: {
                zone: 'South District',
                agentType: 'field_agent',
                linkedUserId,
                status: 'active'
            }
        }, { allowAgentRole: true })).rejects.toThrow('Workspace user is already linked to another agent')

        expect(await db.business_partners.count()).toBe(1)
        expect(await db.agents.count()).toBe(1)
    })

    it('rejects reassigning an agent to a workspace user linked elsewhere', async () => {
        const linkedUserId = '00000000-0000-4000-8000-000000000098'
        await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Assigned Agent',
            phone: '07500000006',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'agent',
            agent: {
                zone: 'East District',
                agentType: 'field_agent',
                linkedUserId,
                status: 'active'
            }
        }, { allowAgentRole: true })
        const unassignedAgent = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Unassigned Agent',
            phone: '07500000007',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'agent',
            agent: {
                zone: 'West District',
                agentType: 'field_agent',
                status: 'active'
            }
        }, { allowAgentRole: true })

        await expect(updateBusinessPartner(unassignedAgent.id, {
            partnerName: 'Must Not Persist',
            agent: { linkedUserId }
        }, { allowAgentRole: true })).rejects.toThrow('Workspace user is already linked to another agent')

        const unchangedPartner = await db.business_partners.get(unassignedAgent.id)
        const unchangedAgent = await db.agents.get(unassignedAgent.agentFacetId!)
        expect(unchangedPartner?.partnerName).toBe('Unassigned Agent')
        expect(unchangedAgent?.linkedUserId).toBeNull()
    })

    it('does not collapse agent and commercial roles during a merge', async () => {
        const agent = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Shared Name',
            phone: '07500000003',
            defaultCurrency: 'usd',
            creditLimit: 0,
            role: 'agent',
            agent: {
                zone: 'South District',
                agentType: 'field_agent',
                status: 'active'
            }
        }, { allowAgentRole: true })
        const customer = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Shared Name',
            phone: '07500000003',
            defaultCurrency: 'usd',
            creditLimit: 0,
            role: 'customer'
        })

        await expect(mergeBusinessPartners(agent.id, customer.id))
            .rejects.toThrow('Agents can only be merged with other agents')
    })

    it('hard deletes a removed excluded-category row', async () => {
        const [agentId, categoryId] = await Promise.all([
            createAgentForExcludedCategoryTest(),
            createCategoryForExcludedCategoryTest()
        ])

        await replaceAgentExcludedCategories(WORKSPACE_ID, agentId, [categoryId])
        const exclusion = await db.agent_excluded_categories
            .where('[agentId+categoryId]')
            .equals([agentId, categoryId])
            .first()
        expect(exclusion).toBeDefined()

        await replaceAgentExcludedCategories(WORKSPACE_ID, agentId, [])

        expect(await db.agent_excluded_categories.get(exclusion!.id)).toBeUndefined()
        expect(await db.agent_excluded_categories.where('agentId').equals(agentId).count()).toBe(0)
    })

    it('queues a hard delete for a removed cloud exclusion while offline', async () => {
        const [agentId, categoryId] = await Promise.all([
            createAgentForExcludedCategoryTest(),
            createCategoryForExcludedCategoryTest()
        ])
        const now = new Date().toISOString()
        const exclusionId = '00000000-0000-4000-8000-000000000011'
        await db.agent_excluded_categories.add({
            id: exclusionId,
            workspaceId: WORKSPACE_ID,
            agentId,
            categoryId,
            createdAt: now,
            updatedAt: now,
            syncStatus: 'synced',
            lastSyncedAt: now,
            version: 1,
            isDeleted: false
        })

        writeWorkspaceModeSnapshot({ workspaceId: WORKSPACE_ID, dataMode: 'cloud' })
        setNetworkStatus(false)
        await replaceAgentExcludedCategories(WORKSPACE_ID, agentId, [])

        expect(await db.agent_excluded_categories.get(exclusionId)).toBeUndefined()
        expect(await db.offline_mutations
            .where('[entityType+entityId+status]')
            .equals(['agent_excluded_categories', exclusionId, 'pending'])
            .first())
            .toMatchObject({
                operation: 'delete',
                payload: { id: exclusionId, hardDelete: true }
            })
    })

    it('queues an agent retirement with its business-partner reference', async () => {
        const partner = await createBusinessPartner(WORKSPACE_ID, {
            partnerName: 'Agent to retire',
            phone: '07500000009',
            defaultCurrency: 'iqd',
            creditLimit: 0,
            role: 'agent',
            agent: {
                zone: 'Central District',
                agentType: 'field_agent',
                status: 'active'
            }
        }, { allowAgentRole: true })

        writeWorkspaceModeSnapshot({ workspaceId: WORKSPACE_ID, dataMode: 'cloud' })
        setNetworkStatus(false)
        await deleteBusinessPartner(partner.id)

        const queued = await db.offline_mutations
            .where('workspaceId')
            .equals(WORKSPACE_ID)
            .toArray()
        const agentMutation = queued.find((mutation) => mutation.entityType === 'agents')
        const partnerMutation = queued.find((mutation) => mutation.entityType === 'business_partners')

        expect(agentMutation).toMatchObject({
            operation: 'delete',
            payload: { id: partner.agentFacetId, businessPartnerId: partner.id }
        })
        expect(partnerMutation).toMatchObject({
            operation: 'delete',
            payload: { id: partner.id }
        })
    })
    it('refreshes only read-model fields on a pending partner without uploading or changing its identity/version', async () => {
        const id = await createAgentForExcludedCategoryTest()
        const agent = await db.agents.get(id)
        const original = (await db.business_partners.get(agent!.businessPartnerId!))!
        writeWorkspaceModeSnapshot({ workspaceId:WORKSPACE_ID,dataMode:'cloud' })
        await db.business_partners.update(original.id, {partnerName:'Unsent name',version:9,syncStatus:'pending'})
        remote.data = [{...toSnakeCase(original as unknown as Record<string,unknown>), summary_source:'server',
            receivable_balance:75,payable_balance:10,net_exposure:65,
            receivable_currency_totals:[{currency:'USD',amount:75}],payable_currency_totals:[{currency:'USD',amount:10}]}]
        remote.calls=[]
        await fetchBusinessPartnerSummary(WORKSPACE_ID,original.id)
        expect(remote.calls).toEqual([{name:'read_business_partner_summaries',args:{p_workspace_id:WORKSPACE_ID,p_partner_ids:[original.id]}}])
        expect(await db.business_partners.get(original.id)).toMatchObject({partnerName:'Unsent name',version:9,syncStatus:'pending',
            receivableBalance:75,payableBalance:10,netExposure:65,summarySource:'server'})
        expect(await db.offline_mutations.count()).toBe(0)
    })

    it('does not cache an invalid or cancelled summary response', async () => {
        const id = await createAgentForExcludedCategoryTest()
        const agent = await db.agents.get(id)
        const original = (await db.business_partners.get(agent!.businessPartnerId!))!
        const signal = AbortSignal.abort()
        await expect(fetchBusinessPartnerSummary(WORKSPACE_ID,original.id,signal)).rejects.toThrow()
        remote.data=[{id:original.id,workspace_id:WORKSPACE_ID,summary_source:'server',receivable_balance:'not a number'}]
        await expect(fetchBusinessPartnerSummary(WORKSPACE_ID,original.id)).rejects.toThrow('Invalid business partner summary')
        expect(await db.business_partners.get(original.id)).toEqual(original)
        remote.data=[{id:original.id,workspace_id:crypto.randomUUID(),summary_source:'server'}]
        await expect(fetchBusinessPartnerSummary(WORKSPACE_ID,original.id)).rejects.toThrow('not available in this workspace')
        expect(await db.business_partners.get(original.id)).toEqual(original)
    })

})
