import { productRow, productRows, useProductRead } from '@/local-db/productSqlite'
import { v5 as uuidv5 } from 'uuid'
import { fetchInventoryTransferBatchDetails } from './inventoryTransferBatches'
import { currentStockOperation } from './offlineStockContext'
import { fetchStockAvailability, stockPositionKey } from './stockReservationData'
import { hasPendingOfflineStockOperations } from './offlineStockOperations'
import { useEffect } from 'react'

import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { isOnline } from '@/lib/network'
import i18n from '@/i18n/config'
import { isNonNegativeQuantity, isPositiveQuantity, roundQuantity } from '@/lib/quantity'
import { runSupabaseAction } from '@/lib/supabaseRequest'
import { getSupabaseClientForTable } from '@/lib/supabaseSchema'
import { generateId, toCamelCase, toSnakeCase } from '@/lib/utils'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'

import { db } from './database'
import { canReconcileCloudWorkspaceData } from './cloudReconciliation'
import {
    getInventoryQuantityForProductStorage,
    transferInventoryQuantityWithBatches
} from './inventory'
import { addToOfflineMutations } from './offlineMutations'
import type { ReorderTransferRule } from './models'

const runningRuleIds = new Set<string>()
const initializedWorkspaceEvaluations = new Set<string>()

export interface ReorderTransferRuleInput {
    productId: string
    sourceStorageId: string
    destinationStorageId: string
    minStockLevel: number
    transferQuantity: number
    expiresOn?: string | null
    isIndefinite?: boolean
}

function shouldUseCloudBusinessData(workspaceId?: string | null) {
    return !!workspaceId && !isLocalWorkspaceMode(workspaceId)
}

function getSyncMetadata(workspaceId: string, timestamp: string) {
    if (!shouldUseCloudBusinessData(workspaceId)) {
        return {
            syncStatus: 'synced' as const,
            lastSyncedAt: timestamp
        }
    }

    return {
        syncStatus: 'pending' as const,
        lastSyncedAt: null
    }
}

function getTodayDateKey() {
    const now = new Date()
    const year = now.getFullYear()
    const month = String(now.getMonth() + 1).padStart(2, '0')
    const day = String(now.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

function sanitizeRulePayload(rule: Record<string, unknown>) {
    const payload = toSnakeCase({
        ...rule,
        syncStatus: undefined,
        lastSyncedAt: undefined
    })

    return payload
}

function isRuleExpired(rule: Pick<ReorderTransferRule, 'isDeleted' | 'isIndefinite' | 'expiresOn'>, today = getTodayDateKey()) {
    return !rule.isDeleted && !rule.isIndefinite && !!rule.expiresOn && rule.expiresOn < today
}

function normalizeRuleInput(input: ReorderTransferRuleInput) {
    const productId = input.productId.trim()
    const sourceStorageId = input.sourceStorageId.trim()
    const destinationStorageId = input.destinationStorageId.trim()
    const minStockLevel = Number(input.minStockLevel)
    const transferQuantity = Number(input.transferQuantity)
    const isIndefinite = Boolean(input.isIndefinite)
    const expiresOn = isIndefinite ? null : (input.expiresOn?.trim() || null)

    if (!productId) {
        throw new Error('Select a product')
    }

    if (!sourceStorageId) {
        throw new Error('Select a source storage')
    }

    if (!destinationStorageId) {
        throw new Error('Select a destination storage')
    }

    if (sourceStorageId === destinationStorageId) {
        throw new Error('Source and destination storages must be different')
    }

    if (!isNonNegativeQuantity(minStockLevel)) {
        throw new Error('Minimum stock level must be zero or more')
    }

    if (!isPositiveQuantity(transferQuantity)) {
        throw new Error('Transfer quantity must be greater than zero')
    }

    if (!isIndefinite && !expiresOn) {
        throw new Error('Select an expiry date or mark the rule as indefinite')
    }

    if (expiresOn && !/^\d{4}-\d{2}-\d{2}$/.test(expiresOn)) {
        throw new Error('Expiry date is invalid')
    }

    return {
        productId,
        sourceStorageId,
        destinationStorageId,
        minStockLevel: roundQuantity(minStockLevel),
        transferQuantity: roundQuantity(transferQuantity),
        expiresOn,
        isIndefinite
    }
}

async function runMutation<T>(label: string, promiseFactory: () => PromiseLike<T>) {
    return runSupabaseAction(label, promiseFactory)
}

async function queueOfflineUpserts(
    rules: Array<ReorderTransferRule & { version: number }>,
    workspaceId: string
) {
    await Promise.all(rules.map((rule) =>
        addToOfflineMutations(
            'reorder_transfer_rules',
            rule.id,
            rule.version > 1 ? 'update' : 'create',
            rule as unknown as Record<string, unknown>,
            workspaceId
        )
    ))
}

async function assertNoPendingRuleMutations(workspaceId: string, ruleIds: readonly string[]) {
    const ids = new Set(ruleIds)
    const pending = await db.offline_mutations.where('workspaceId').equals(workspaceId)
        .filter((row) => row.entityType === 'reorder_transfer_rules'
            && row.status !== 'synced'
            && row.status !== 'discarded'
            && ids.has(row.entityId))
        .count()
    if (pending > 0) throw new Error(i18n.t('inventory.offline.dependencyPending'))
}

async function persistRuleUpserts(rules: ReorderTransferRule[], workspaceId: string) {
    if (!rules.length) return []
    if (!shouldUseCloudBusinessData(workspaceId)) {
        await db.reorder_transfer_rules.bulkPut(rules)
        return rules
    }

    if (!isOnline(workspaceId)) {
        await db.reorder_transfer_rules.bulkPut(rules)
        await queueOfflineUpserts(rules, workspaceId)
        return rules
    }

    await assertNoPendingRuleMutations(workspaceId, rules.map((rule) => rule.id))
    const client = getSupabaseClientForTable('reorder_transfer_rules')
    const payload = rules.map((rule) => sanitizeRulePayload(rule as unknown as Record<string, unknown>))
    const { data, error } = await runMutation('reorder_transfer_rules.sync', () =>
        client.from('reorder_transfer_rules').upsert(payload).select('*')
    )
    if (error) throw error
    if (!Array.isArray(data) || data.length !== rules.length) {
        throw new Error('Reorder transfer rules could not be confirmed by the server')
    }

    const syncedAt = new Date().toISOString()
    const savedRules = data.map((row) => toCamelCase(row as Record<string, unknown>) as unknown as ReorderTransferRule)
        .map((rule) => ({ ...rule, syncStatus: 'synced' as const, lastSyncedAt: syncedAt }))
    await db.reorder_transfer_rules.bulkPut(savedRules)
    return savedRules
}

async function persistRuleDelete(rule: ReorderTransferRule) {
    const workspaceId = rule.workspaceId
    if (!shouldUseCloudBusinessData(workspaceId)) {
        await db.reorder_transfer_rules.put(rule)
        return rule
    }

    if (!isOnline(workspaceId)) {
        await db.reorder_transfer_rules.put(rule)
        await addToOfflineMutations('reorder_transfer_rules', rule.id, 'delete', { id: rule.id }, workspaceId)
        return rule
    }

    await assertNoPendingRuleMutations(workspaceId, [rule.id])
    const client = getSupabaseClientForTable('reorder_transfer_rules')
    const { data, error } = await runMutation('reorder_transfer_rules.delete', () =>
        client.from('reorder_transfer_rules')
            .update({ is_deleted: true, updated_at: rule.updatedAt, version: rule.version })
            .eq('id', rule.id)
            .eq('workspace_id', workspaceId)
            .select('*')
            .maybeSingle()
    )
    if (error) throw error
    if (!data) throw new Error('Reorder rule could not be confirmed by the server')

    const syncedAt = new Date().toISOString()
    const savedRule = {
        ...(toCamelCase(data as Record<string, unknown>) as unknown as ReorderTransferRule),
        syncStatus: 'synced' as const,
        lastSyncedAt: syncedAt,
    }
    await db.reorder_transfer_rules.put(savedRule)
    return savedRule
}

async function fetchAuthoritativeReorderRules(workspaceId: string) {
    const client = getSupabaseClientForTable('reorder_transfer_rules')
    const { data, error } = await runMutation('reorder_transfer_rules.authoritative.fetch', () =>
        client.from('reorder_transfer_rules').select('*').eq('workspace_id', workspaceId).eq('is_deleted', false)
    )
    if (error || !data) throw error ?? new Error('Reorder transfer rules are unavailable')

    const fetchedAt = new Date().toISOString()
    const remoteRules = data.map((row) => ({
        ...(toCamelCase(row as Record<string, unknown>) as unknown as ReorderTransferRule),
        syncStatus: 'synced' as const,
        lastSyncedAt: fetchedAt,
    }))
    const remoteIds = new Set(remoteRules.map((rule) => rule.id))
    await db.transaction('rw', db.reorder_transfer_rules, async () => {
        const localRules = await db.reorder_transfer_rules.where('workspaceId').equals(workspaceId).toArray()
        for (const local of localRules) {
            if (!remoteIds.has(local.id) && local.syncStatus === 'synced') {
                await db.reorder_transfer_rules.delete(local.id)
            }
        }
        for (const remote of remoteRules) {
            const local = localRules.find((rule) => rule.id === remote.id)
            if (local?.syncStatus === 'pending' || local?.syncStatus === 'conflict') continue
            await db.reorder_transfer_rules.put(remote)
        }
    })
    return remoteRules
}

async function fetchAuthoritativeReorderRule(workspaceId: string, ruleId: string) {
    const client = getSupabaseClientForTable('reorder_transfer_rules')
    const { data, error } = await runMutation('reorder_transfer_rules.authoritative.fetchOne', () =>
        client.from('reorder_transfer_rules').select('*')
            .eq('workspace_id', workspaceId)
            .eq('id', ruleId)
            .eq('is_deleted', false)
            .maybeSingle()
    )
    if (error) throw error
    if (!data) return null
    const remote = {
        ...(toCamelCase(data as Record<string, unknown>) as unknown as ReorderTransferRule),
        syncStatus: 'synced' as const,
        lastSyncedAt: new Date().toISOString(),
    }
    const local = await productRow(db.reorder_transfer_rules, ruleId)
    if (!local || (local.syncStatus !== 'pending' && local.syncStatus !== 'conflict')) {
        await db.reorder_transfer_rules.put(remote)
    }
    return remote
}

async function persistRuleUpdate(existing: ReorderTransferRule, changes: Partial<ReorderTransferRule>) {
    const now = changes.updatedAt || new Date().toISOString()
    const updatedRule: ReorderTransferRule = {
        ...existing,
        ...changes,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    }

    const [savedRule] = await persistRuleUpserts([updatedRule], existing.workspaceId)
    return savedRule
}

async function persistRuleTriggeredAt(rule: ReorderTransferRule, triggeredAt: string) {
    const workspaceId = rule.workspaceId
    if (!shouldUseCloudBusinessData(workspaceId) || !isOnline(workspaceId)) {
        const latestLocalRule = await productRow(db.reorder_transfer_rules, rule.id)
        return persistRuleUpdate(latestLocalRule ?? rule, { lastTriggeredAt: triggeredAt })
    }

    await assertNoPendingRuleMutations(workspaceId, [rule.id])
    const client = getSupabaseClientForTable('reorder_transfer_rules')
    const response = await runMutation('reorder_transfer_rules.markTriggered', () =>
        (client as any).rpc('mark_reorder_transfer_rule_triggered', {
            p_workspace_id: workspaceId,
            p_rule_id: rule.id,
            p_triggered_at: triggeredAt,
        })
    )
    const { data, error } = response as { data: unknown; error: unknown }
    if (error) throw error
    if (!Array.isArray(data) || data.length !== 1 || !data[0] || typeof data[0] !== 'object') {
        throw new Error('Reorder transfer rule could not be confirmed by the server')
    }

    const syncedAt = new Date().toISOString()
    const savedRule = {
        ...(toCamelCase(data[0] as Record<string, unknown>) as unknown as ReorderTransferRule),
        syncStatus: 'synced' as const,
        lastSyncedAt: syncedAt,
    }

    await db.transaction('rw', db.reorder_transfer_rules, async () => {
        const localRule = await productRow(db.reorder_transfer_rules, rule.id)
        if (!localRule) {
            await db.reorder_transfer_rules.put(savedRule)
            return
        }
        if (localRule.syncStatus === 'pending' || localRule.syncStatus === 'conflict') {
            return
        }

        const hasLocalChangesSinceRead = localRule.version > rule.version
            || localRule.updatedAt > rule.updatedAt
        if (!hasLocalChangesSinceRead) {
            await db.reorder_transfer_rules.put(savedRule)
            return
        }

        await db.reorder_transfer_rules.update(rule.id, {
            lastTriggeredAt: savedRule.lastTriggeredAt,
            updatedAt: localRule.updatedAt > savedRule.updatedAt ? localRule.updatedAt : savedRule.updatedAt,
            version: Math.max(localRule.version, savedRule.version),
            syncStatus: 'synced' as const,
            lastSyncedAt: syncedAt,
        })
    })

    return savedRule
}

export async function cleanupExpiredReorderTransferRules(workspaceId: string) {
    const today = getTodayDateKey()
    const rules = shouldUseCloudBusinessData(workspaceId) && isOnline(workspaceId)
        ? await fetchAuthoritativeReorderRules(workspaceId)
        : await productRows(db.reorder_transfer_rules, workspaceId, {},
            () => db.reorder_transfer_rules.where('workspaceId').equals(workspaceId).toArray())
    const expiredRules = rules.filter((rule) => isRuleExpired(rule, today))

    await Promise.all(expiredRules.map((rule) => deleteReorderTransferRule(rule.id)))
    return expiredRules.length
}

export async function evaluateReorderTransferRule(
    ruleId: string,
    triggerId?: string,
    authoritativeRule?: ReorderTransferRule,
) {
    let rule = authoritativeRule ?? await productRow(db.reorder_transfer_rules, ruleId)
    if (!rule || rule.isDeleted) {
        return false
    }

    if (!isLocalWorkspaceMode(rule.workspaceId) && isOnline(rule.workspaceId) && currentStockOperation(rule.workspaceId)) {
        return false
    }
    if (shouldUseCloudBusinessData(rule.workspaceId) && isOnline(rule.workspaceId)) {
        if (await hasPendingOfflineStockOperations(rule.workspaceId)) return false
        if (!authoritativeRule) {
            const remoteRule = await fetchAuthoritativeReorderRule(rule.workspaceId, ruleId)
            if (!remoteRule) return false
            rule = remoteRule
        }
    }

    if (runningRuleIds.has(ruleId)) {
        return false
    }

    if (isRuleExpired(rule)) {
        await deleteReorderTransferRule(rule.id)
        return false
    }

    const operationId = triggerId ? uuidv5(`offline-reorder:${triggerId}:${ruleId}`, uuidv5.URL) : undefined
    if (operationId && await fetchInventoryTransferBatchDetails(rule.workspaceId, operationId)) return true
    runningRuleIds.add(ruleId)

    try {
        const useRemoteStock = shouldUseCloudBusinessData(rule.workspaceId) && isOnline(rule.workspaceId)
        if (useRemoteStock && await hasPendingOfflineStockOperations(rule.workspaceId)) {
            return false
        }
        if (useRemoteStock) {
            let stock: Awaited<ReturnType<typeof fetchStockAvailability>>
            try {
                stock = await fetchStockAvailability(rule.workspaceId, [
                    { productId: rule.productId, storageId: rule.sourceStorageId },
                    { productId: rule.productId, storageId: rule.destinationStorageId },
                ])
            } catch (error) {
                console.error('[ReorderTransferRules] Could not read current stock:', error)
                return false
            }
            const stockByPosition = new Map(stock.map((row) => [stockPositionKey(row), row] as const))
            const source = stockByPosition.get(stockPositionKey({ productId: rule.productId, storageId: rule.sourceStorageId }))
            const destination = stockByPosition.get(stockPositionKey({ productId: rule.productId, storageId: rule.destinationStorageId }))
            if (!source || !destination) return false
            if (destination.onHand >= rule.minStockLevel || source.available < rule.transferQuantity) return false
        } else {
            const [product, sourceStorage, destinationStorage] = await Promise.all([
                productRow(db.products, rule.productId, rule.workspaceId),
                productRow(db.storages, rule.sourceStorageId, rule.workspaceId),
                productRow(db.storages, rule.destinationStorageId, rule.workspaceId)
            ])
            if (!product || product.isDeleted || !sourceStorage || sourceStorage.isDeleted || !destinationStorage || destinationStorage.isDeleted) {
                return false
            }

            const destinationQuantity = await getInventoryQuantityForProductStorage(rule.productId, rule.destinationStorageId)
            if (destinationQuantity >= rule.minStockLevel) return false
            const sourceQuantity = await getInventoryQuantityForProductStorage(rule.productId, rule.sourceStorageId)
            if (sourceQuantity < rule.transferQuantity) return false
        }

        const now = new Date().toISOString()
        await transferInventoryQuantityWithBatches({
            workspaceId: rule.workspaceId,
            operationId,
            productId: rule.productId,
            sourceStorageId: rule.sourceStorageId,
            targetStorageId: rule.destinationStorageId,
            quantity: rule.transferQuantity,
            timestamp: now,
            referenceType: 'reorder_transfer',
            notes: `Automatic reorder transfer rule ${rule.id}.`,
            transferType: 'automation',
            reorderRuleId: rule.id,
            skipReorderCheck: true
        })

        await persistRuleTriggeredAt(rule, now)

        return true
    } finally {
        runningRuleIds.delete(ruleId)
    }
}

export async function evaluateReorderTransferRulesForProduct(workspaceId: string, productId: string, triggerId?: string) {
    if (currentStockOperation(workspaceId)) return

    await cleanupExpiredReorderTransferRules(workspaceId)

    const allRules = shouldUseCloudBusinessData(workspaceId) && isOnline(workspaceId)
        ? await fetchAuthoritativeReorderRules(workspaceId)
        : await productRows(db.reorder_transfer_rules, workspaceId, { productId, isDeleted: false },
            () => db.reorder_transfer_rules.where('workspaceId').equals(workspaceId).toArray())
    const rules = allRules.filter((rule) => rule.productId === productId && !rule.isDeleted)

    let triggeredCount = 0
    for (const rule of rules.sort((left, right) => left.createdAt.localeCompare(right.createdAt))) {
        if (await evaluateReorderTransferRule(rule.id, triggerId, rule)) {
            triggeredCount += 1
        }
    }

    return triggeredCount
}

export async function evaluateAllReorderTransferRules(workspaceId: string) {
    await cleanupExpiredReorderTransferRules(workspaceId)

    const rules = shouldUseCloudBusinessData(workspaceId) && isOnline(workspaceId)
        ? (await fetchAuthoritativeReorderRules(workspaceId)).filter((rule) => !rule.isDeleted)
        : await productRows(db.reorder_transfer_rules, workspaceId, { isDeleted: false },
            () => db.reorder_transfer_rules.where('workspaceId').equals(workspaceId)
                .and((rule) => !rule.isDeleted).toArray())

    let triggeredCount = 0
    for (const rule of rules.sort((left, right) => left.createdAt.localeCompare(right.createdAt))) {
        if (await evaluateReorderTransferRule(rule.id, undefined, rule)) {
            triggeredCount += 1
        }
    }

    return triggeredCount
}

export function useReorderTransferRules(workspaceId: string | undefined) {
    const online = useNetworkStatus()

    const rules = useProductRead(workspaceId, 'reorder-rules',
        async () => {
            if (!workspaceId) {
                return []
            }

            const rows = await productRows(db.reorder_transfer_rules, workspaceId, { isDeleted: false }, () => db.reorder_transfer_rules
                .where('workspaceId')
                .equals(workspaceId)
                .and((rule) => !rule.isDeleted)
                .toArray())

            return rows.sort((left, right) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime())
        },
        [workspaceId]
    )

    useEffect(() => {
        if (!workspaceId) {
            return
        }
        if (shouldUseCloudBusinessData(workspaceId) && online) return

        void cleanupExpiredReorderTransferRules(workspaceId).catch((error) => {
            console.error('[ReorderTransferRules] Could not clean up expired rules:', error)
        })
    }, [online, workspaceId])

    useEffect(() => {
        if (!workspaceId || !rules || rules.length === 0 || initializedWorkspaceEvaluations.has(workspaceId)) {
            return
        }
        if (shouldUseCloudBusinessData(workspaceId) && online) return

        initializedWorkspaceEvaluations.add(workspaceId)
        void evaluateAllReorderTransferRules(workspaceId)
    }, [workspaceId, rules])

    useEffect(() => {
        async function fetchFromSupabase() {
            if (!online || !workspaceId || !await canReconcileCloudWorkspaceData(workspaceId)) {
                return
            }

            await fetchAuthoritativeReorderRules(workspaceId)
            if (!await canReconcileCloudWorkspaceData(workspaceId)) return

            await evaluateAllReorderTransferRules(workspaceId)
        }

        void fetchFromSupabase().catch((error) => {
            console.error('[ReorderTransferRules] Could not refresh online rules:', error)
        })
    }, [online, workspaceId])

    return rules ?? []
}

export async function createReorderTransferRule(workspaceId: string, input: ReorderTransferRuleInput) {
    const now = new Date().toISOString()
    const normalized = normalizeRuleInput(input)
    const rule: ReorderTransferRule = {
        id: generateId(),
        workspaceId,
        ...normalized,
        createdAt: now,
        updatedAt: now,
        version: 1,
        isDeleted: false,
        lastTriggeredAt: null,
        ...getSyncMetadata(workspaceId, now)
    }

    const [savedRule] = await persistRuleUpserts([rule], workspaceId)
    await evaluateReorderTransferRule(savedRule.id, undefined, savedRule)
    return (await productRow(db.reorder_transfer_rules, rule.id)) as ReorderTransferRule
}

export async function updateReorderTransferRule(id: string, input: ReorderTransferRuleInput) {
    const cached = await productRow(db.reorder_transfer_rules, id)
    const existing = cached && shouldUseCloudBusinessData(cached.workspaceId) && isOnline(cached.workspaceId)
        ? await fetchAuthoritativeReorderRule(cached.workspaceId, id)
        : cached
    if (!existing || existing.isDeleted) {
        throw new Error('Reorder rule not found')
    }

    const normalized = normalizeRuleInput(input)
    const updatedRule = await persistRuleUpdate(existing, normalized)
    await evaluateReorderTransferRule(updatedRule.id)
    return (await productRow(db.reorder_transfer_rules, updatedRule.id)) as ReorderTransferRule
}

export async function deleteReorderTransferRule(id: string) {
    const cached = await productRow(db.reorder_transfer_rules, id)
    const existing = cached && shouldUseCloudBusinessData(cached.workspaceId) && isOnline(cached.workspaceId)
        ? await fetchAuthoritativeReorderRule(cached.workspaceId, id)
        : cached
    if (!existing || existing.isDeleted) {
        return
    }

    const now = new Date().toISOString()
    const deletedRule = {
        ...existing,
        isDeleted: true,
        updatedAt: now,
        version: existing.version + 1,
        ...getSyncMetadata(existing.workspaceId, now)
    }
    await persistRuleDelete(deletedRule)
}
