import { useProductSqliteTestDb } from './productSqliteTestDb'
import 'fake-indexeddb/auto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { setActiveBusinessUser, setNetworkStatus } from '@/lib/network'
import { clearWorkspaceModeSnapshot, writeWorkspaceModeSnapshot } from '@/workspace/workspaceMode'

import { db } from './database'

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000511'
const PRODUCT_ID = '00000000-0000-4000-8000-000000000512'
const STORAGE_ID = '00000000-0000-4000-8000-000000000513'

let createStockAdjustment: typeof import('./stockAdjustments').createStockAdjustment

function installBrowserGlobals() {
    const rows = new Map<string, string>()
    const storage = {
        get length() { return rows.size },
        getItem: (key: string) => rows.get(key) ?? null,
        setItem: (key: string, value: string) => rows.set(key, value),
        removeItem: (key: string) => rows.delete(key),
        clear: () => rows.clear(),
        key: (index: number) => Array.from(rows.keys())[index] ?? null,
    }

    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
    Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { localStorage: storage, sessionStorage: storage, location: { hash: '', origin: 'http://localhost', pathname: '/' }, addEventListener: () => undefined, dispatchEvent: () => true },
    })
    Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: { visibilityState: 'visible', dir: 'ltr', documentElement: { lang: 'en', dir: 'ltr' }, addEventListener: () => undefined, removeEventListener: () => undefined },
    })
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } })
}

async function seedInventory(quantity: number) {
    const timestamp = '2026-08-03T10:00:00.000Z'
    const base = {
        workspaceId: WORKSPACE_ID,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 1,
        isDeleted: false,
        syncStatus: 'synced' as const,
        lastSyncedAt: timestamp,
    }

    await db.storages.put({
        id: STORAGE_ID,
        ...base,
        name: 'Main Storage',
        isSystem: false,
        isProtected: false,
        isPrimary: true,
        isMarketplace: false,
    })
    await db.products.put({
        id: PRODUCT_ID,
        ...base,
        sku: 'STOCK-TEST',
        name: 'Stock Test Product',
        description: '',
        categoryId: null,
        price: 10,
        costPrice: 5,
        quantity,
        minStockLevel: 0,
        unit: 'pcs',
        currency: 'usd',
        canBeReturned: true,
    })
    await db.inventory.put({
        id: '00000000-0000-4000-8000-000000000514',
        ...base,
        productId: PRODUCT_ID,
        storageId: STORAGE_ID,
        quantity,
    })
}

const sqlite = useProductSqliteTestDb(WORKSPACE_ID)

describe('stock adjustments', () => {
    beforeAll(async () => {
        installBrowserGlobals()
        createStockAdjustment = (await import('./stockAdjustments')).createStockAdjustment
    })

    beforeEach(async () => {
        installBrowserGlobals()
        await db.delete()
        await db.open()
        setNetworkStatus(false)
        setActiveBusinessUser('00000000-0000-4000-8000-000000000519', 'admin', WORKSPACE_ID)
        writeWorkspaceModeSnapshot({ workspaceId: WORKSPACE_ID, dataMode: 'local' })
        await seedInventory(4)
    })

    afterEach(() => {
        clearWorkspaceModeSnapshot(WORKSPACE_ID)
        setNetworkStatus(true)
        setActiveBusinessUser(null)
    })
    afterAll(async () => { await db.delete() })

    it('uses SQLite stock when the inventory and product mirrors disagree with it', async () => {
        await sqlite().execute(`UPDATE local_entities SET payload = json_set(payload, '$.quantity', 8)
            WHERE entity_type IN ('inventory', 'products') AND workspace_id = ?`, [WORKSPACE_ID])
        const adjustment = await createStockAdjustment(WORKSPACE_ID, {
            productId: PRODUCT_ID, storageId: STORAGE_ID, adjustmentType: 'increase',
            quantity: 1, targetQuantity: 11, reason: 'purchase',
        })
        expect(adjustment).toMatchObject({ previousQuantity: 8, newQuantity: 11, quantity: 3 })
        expect(await db.products.get(PRODUCT_ID)).toMatchObject({ quantity: 11 })
        expect(await sqlite().select(`SELECT json_extract(payload, '$.quantity') quantity FROM local_entities
            WHERE entity_type IN ('inventory', 'products')`)).toEqual([{ quantity: 11 }, { quantity: 11 }])
        expect(await db.offline_mutations.count()).toBe(0)
    })

    it('rolls back stock, product and history when SQLite rejects an adjustment', async () => {
        await sqlite().execute(`CREATE TRIGGER reject_adjustment BEFORE INSERT ON local_entities
            WHEN NEW.entity_type = 'inventory_transactions' BEGIN SELECT RAISE(ABORT, 'rejected'); END`)
        await expect(createStockAdjustment(WORKSPACE_ID, {
            productId: PRODUCT_ID, storageId: STORAGE_ID, adjustmentType: 'increase',
            quantity: 3, reason: 'purchase',
        })).rejects.toThrow()
        expect(await db.products.get(PRODUCT_ID)).toMatchObject({ quantity: 4 })
        expect(await db.inventory.toArray()).toMatchObject([{ quantity: 4 }])
        expect(await db.inventory_transactions.count()).toBe(0)
        expect(await sqlite().select(`SELECT json_extract(payload, '$.quantity') quantity FROM local_entities
            WHERE entity_type IN ('inventory', 'products')`)).toEqual([{ quantity: 4 }, { quantity: 4 }])
    })

    it('uses the requested final quantity when creating the adjustment', async () => {
        const adjustment = await createStockAdjustment(WORKSPACE_ID, {
            productId: PRODUCT_ID,
            storageId: STORAGE_ID,
            adjustmentType: 'increase',
            quantity: 1,
            targetQuantity: 11,
            reason: 'purchase',
        })

        expect(adjustment).toMatchObject({ previousQuantity: 4, newQuantity: 11, quantity: 7 })
        expect(await db.inventory.where('[productId+storageId]').equals([PRODUCT_ID, STORAGE_ID]).first())
            .toMatchObject({ quantity: 11 })
        expect(await db.inventory_transactions.get(adjustment.id))
            .toMatchObject({
                id: adjustment.id,
                quantityDelta: 7,
                previousQuantity: 4,
                newQuantity: 11,
                transactionType: 'stock_adjustment',
                adjustmentReason: 'purchase',
            })
        expect(await db.inventory_transactions.where('referenceId').equals(adjustment.id).count()).toBe(1)
    })

    it.each(['cloud', 'hybrid'] as const)('saves an offline %s adjustment and its replay operation together', async dataMode => {
        writeWorkspaceModeSnapshot({ workspaceId: WORKSPACE_ID, dataMode })
        await createStockAdjustment(WORKSPACE_ID, {
            productId: PRODUCT_ID, storageId: STORAGE_ID, adjustmentType: 'increase',
            quantity: 1, targetQuantity: 11, reason: 'correction',
        })
        expect(await db.inventory.where('[productId+storageId]').equals([PRODUCT_ID, STORAGE_ID]).first())
            .toMatchObject({ quantity: 11, syncStatus: 'pending' })
        expect(await db.inventory_transactions.count()).toBe(1)
        const operations = await db.offline_mutations.toArray()
        expect(operations).toHaveLength(1)
        expect(operations[0]).toMatchObject({ entityType: 'stock_operations', status: 'pending',
            payload: { kind: 'adjustment', count: { quantity: 11 } } })
    })

    it('rounds fractional target quantities to the inventory precision', async () => {
        const adjustment = await createStockAdjustment(WORKSPACE_ID, {
            productId: PRODUCT_ID,
            storageId: STORAGE_ID,
            adjustmentType: 'increase',
            quantity: 1,
            targetQuantity: 5.2345678,
            reason: 'correction',
        })

        expect(adjustment).toMatchObject({
            quantity: 1.234568,
            previousQuantity: 4,
            newQuantity: 5.234568,
        })
    })

    it('rejects a decrease below zero without changing inventory or writing a ledger row', async () => {
        await expect(createStockAdjustment(WORKSPACE_ID, {
            productId: PRODUCT_ID,
            storageId: STORAGE_ID,
            adjustmentType: 'decrease',
            quantity: 5,
            reason: 'damage',
        })).rejects.toThrow('Insufficient inventory')

        expect(await db.inventory.where('[productId+storageId]').equals([PRODUCT_ID, STORAGE_ID]).first())
            .toMatchObject({ quantity: 4 })
        expect(await db.inventory_transactions.count()).toBe(0)
        expect(await db.offline_mutations.count()).toBe(0)
    })
})
