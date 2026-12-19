import { useEffect, useMemo } from 'react'
import { localProductWorkspace, productRow, productRows, sqliteProductRows, useProductReadState } from './productSqlite'

import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { getActiveBusinessUserId, getActiveBusinessUserRole, hasBusinessPartnerGroupPrivacyAccess, isOnline } from '@/lib/network'
import { generateId } from '@/lib/utils'
import { getSupabaseClientForTable } from '@/lib/supabaseSchema'
import { acquireTableHydrationFromSupabase } from './hooks'
import { addToOfflineMutations } from './offlineMutations'
import { isLocalWorkspaceMode } from '@/workspace/workspaceMode'
import { getCreatorBusinessPartnerGroupIds, getVisibleBusinessPartnerIdsByGroup, type BusinessPartnerGroupPrivacyViewer } from '@/lib/businessPartnerGroupPrivacy'
import { queryClient } from '@/query/queryClient'
import { queryKeys } from '@/query/queryKeys'
import type {
  BaseEntity,
  BusinessPartnerGroup,
  BusinessPartnerGroupAccessType,
  BusinessPartnerGroupPartner,
  BusinessPartnerGroupUser,
} from './models'
import { db } from './database'

type GroupTableName = 'business_partner_groups' | 'business_partner_group_users' | 'business_partner_group_partners'
type GroupEntity = BaseEntity

const GROUP_TABLES: GroupTableName[] = [
  'business_partner_groups',
  'business_partner_group_users',
  'business_partner_group_partners',
]

function assertCanManageGroups(workspaceId: string) {
  if (!hasBusinessPartnerGroupPrivacyAccess(workspaceId)) {
    throw new Error('Business partner group privacy is not enabled for this workspace.')
  }
  if (getActiveBusinessUserRole(workspaceId) !== 'admin') {
    throw new Error('Only workspace administrators can manage business partner groups.')
  }
}

function buildGroupEntity<T extends Record<string, unknown>>(workspaceId: string, data: T): T & BaseEntity {
  const now = new Date().toISOString()
  const localOnly = isLocalWorkspaceMode(workspaceId)
  return {
    ...data,
    id: generateId(),
    workspaceId,
    createdAt: now,
    updatedAt: now,
    version: 1,
    isDeleted: false,
    syncStatus: localOnly ? 'synced' : 'pending',
    lastSyncedAt: localOnly ? now : null,
  }
}

function toRemoteRow(entity: GroupEntity) {
  const payload: Record<string, unknown> = { ...entity }
  delete payload.syncStatus
  delete payload.lastSyncedAt
  return Object.fromEntries(Object.entries(payload).map(([key, value]) => [
    key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
    value,
  ]))
}

async function queueGroupRows(tableName: GroupTableName, rows: GroupEntity[], workspaceId: string) {
  await Promise.all(rows.map((row) => addToOfflineMutations(
    tableName,
    row.id,
    row.version > 1 ? 'update' : 'create',
    row as BaseEntity & Record<string, unknown>,
    workspaceId,
  )))
}

async function syncGroupRows(tableName: GroupTableName, rows: GroupEntity[], workspaceId: string) {
  if (!rows.length || isLocalWorkspaceMode(workspaceId)) return
  if (!isOnline(workspaceId)) {
    await queueGroupRows(tableName, rows, workspaceId)
    return
  }

  const table = (db as unknown as Record<string, { update: (id: string, update: Record<string, unknown>) => Promise<unknown> }>)[tableName]
  const client = getSupabaseClientForTable(tableName)
  for (const row of rows) {
    try {
      const { error } = await client.from(tableName).upsert(toRemoteRow(row))
      if (error) throw error
      const syncedAt = new Date().toISOString()
      await table.update(row.id, { syncStatus: 'synced', lastSyncedAt: syncedAt })
    } catch (error) {
      console.error(`[BusinessPartnerGroups] Failed to sync ${tableName}:`, error)
      await queueGroupRows(tableName, [row], workspaceId)
    }
  }
}

async function saveGroupRows(tableName: GroupTableName, rows: GroupEntity[], workspaceId: string) {
  if (!rows.length) return
  const table = (db as unknown as Record<string, { bulkPut: (items: GroupEntity[]) => Promise<unknown> }>)[tableName]
  await table.bulkPut(rows)
  await syncGroupRows(tableName, rows, workspaceId)
  void queryClient.invalidateQueries({ queryKey: queryKeys.businessPartners.all(workspaceId) })
}

function updatedEntity<T extends BaseEntity>(entity: T, changes: Partial<T>): T {
  const updatedAt = new Date().toISOString()
  return {
    ...entity,
    ...changes,
    updatedAt,
    version: entity.version + 1,
    syncStatus: isLocalWorkspaceMode(entity.workspaceId) ? 'synced' : 'pending',
    lastSyncedAt: isLocalWorkspaceMode(entity.workspaceId) ? updatedAt : null,
  }
}

const EMPTY_GROUP_DATA = {
  groups: [] as BusinessPartnerGroup[],
  groupUsers: [] as BusinessPartnerGroupUser[],
  groupPartners: [] as BusinessPartnerGroupPartner[],
}

async function readBusinessPartnerGroups(workspaceId: string) {
  if (localProductWorkspace(workspaceId)) {
    const [groups, groupUsers, groupPartners] = await Promise.all([
      sqliteProductRows(workspaceId, db.business_partner_groups, { isDeleted: false }),
      sqliteProductRows(workspaceId, db.business_partner_group_users, { isDeleted: false }),
      sqliteProductRows(workspaceId, db.business_partner_group_partners, { isDeleted: false }),
    ])
    return { groups, groupUsers, groupPartners }
  }
  // Read one consistent permission snapshot; never mix memberships and
  // assignments from different local transactions during a refresh.
  return db.transaction('r', db.business_partner_groups, db.business_partner_group_users, db.business_partner_group_partners, async () => {
    const [groups, groupUsers, groupPartners] = await Promise.all([
      db.business_partner_groups.where('workspaceId').equals(workspaceId).and((row) => !row.isDeleted).toArray(),
      db.business_partner_group_users.where('workspaceId').equals(workspaceId).and((row) => !row.isDeleted).toArray(),
      db.business_partner_group_partners.where('workspaceId').equals(workspaceId).and((row) => !row.isDeleted).toArray(),
    ])
    return { groups, groupUsers, groupPartners }
  })
}

export function useBusinessPartnerGroups(workspaceId: string | undefined, featureEnabled: boolean) {
  const online = useNetworkStatus()
  const scopeKey = JSON.stringify([workspaceId ?? null, featureEnabled])
  const result = useProductReadState(workspaceId, 'partner-groups', async () => ({
    scopeKey,
    ...(workspaceId && featureEnabled ? await readBusinessPartnerGroups(workspaceId) : EMPTY_GROUP_DATA),
  }), [featureEnabled, scopeKey, workspaceId])
  const current = result.isReady && result.data?.scopeKey === scopeKey ? result.data : undefined

  useEffect(() => {
    if (!workspaceId || !featureEnabled || isLocalWorkspaceMode(workspaceId) || !online) {
      return
    }

    const leases = GROUP_TABLES.map((tableName) => acquireTableHydrationFromSupabase(
      tableName,
      (db as unknown as Record<string, never>)[tableName] as never,
      workspaceId,
    ))
    return () => leases.forEach((lease) => lease.release())
  }, [featureEnabled, online, workspaceId])

  return {
    groups: current?.groups ?? EMPTY_GROUP_DATA.groups,
    groupUsers: current?.groupUsers ?? EMPTY_GROUP_DATA.groupUsers,
    groupPartners: current?.groupPartners ?? EMPTY_GROUP_DATA.groupPartners,
    isLoading: Boolean(workspaceId && featureEnabled) && current === undefined && !result.error,
    error: result.error,
  }
}

/** Keep cached pages, maps, and suggestions scoped to the current group access. */
export function useBusinessPartnerGroupVisibility(
  workspaceId: string | undefined,
  viewer: BusinessPartnerGroupPrivacyViewer,
) {
  const { featureEnabled, role, userId } = viewer
  const restricted = featureEnabled && role !== 'admin'
  const { groups, groupUsers, groupPartners, isLoading, error } = useBusinessPartnerGroups(workspaceId, restricted)
  const visiblePartnerIds = useMemo(() => restricted
    ? getVisibleBusinessPartnerIdsByGroup(groups, groupUsers, groupPartners, { featureEnabled, role, userId })
    : null,
  [groups, groupUsers, groupPartners, restricted, featureEnabled, role, userId])
  const scopeKey = useMemo(() => JSON.stringify([
    workspaceId ?? null,
    viewer.userId ?? null,
    viewer.role ?? null,
    viewer.featureEnabled,
    isLoading ? 'loading' : visiblePartnerIds === null ? null : [...visiblePartnerIds].sort(),
  ]), [isLoading, visiblePartnerIds, viewer.featureEnabled, viewer.role, viewer.userId, workspaceId])

  return { visiblePartnerIds, scopeKey, isLoading, error }
}

export async function readBusinessPartnerGroupVisibility(
  workspaceId: string,
  viewer: BusinessPartnerGroupPrivacyViewer,
) {
  if (!viewer.featureEnabled || viewer.role === 'admin') return null
  const { groups, groupUsers, groupPartners } = await readBusinessPartnerGroups(workspaceId)
  return getVisibleBusinessPartnerIdsByGroup(groups, groupUsers, groupPartners, viewer)
}

export async function createBusinessPartnerGroup(
  workspaceId: string,
  name: string,
  accessType: BusinessPartnerGroupAccessType,
): Promise<BusinessPartnerGroup> {
  assertCanManageGroups(workspaceId)
  const normalizedName = name.trim()
  if (!normalizedName) throw new Error('Group name is required.')
  if (accessType !== 'non_grouped' && accessType !== 'protected') throw new Error('Choose a valid group access type.')

  const group = buildGroupEntity(workspaceId, {
    name: normalizedName,
    accessType,
    createdBy: getActiveBusinessUserId() ?? null,
  }) as BusinessPartnerGroup
  await db.business_partner_groups.put(group)
  await syncGroupRows('business_partner_groups', [group], workspaceId)
  void queryClient.invalidateQueries({ queryKey: queryKeys.businessPartners.all(workspaceId) })
  return group
}

export async function updateBusinessPartnerGroup(
  workspaceId: string,
  groupId: string,
  changes: { name?: string; accessType?: BusinessPartnerGroupAccessType },
) {
  assertCanManageGroups(workspaceId)
  const current = await productRow(db.business_partner_groups, groupId, workspaceId)
  if (!current || current.workspaceId !== workspaceId || current.isDeleted) throw new Error('Business partner group not found.')

  const name = changes.name === undefined ? current.name : changes.name.trim()
  if (!name) throw new Error('Group name is required.')
  const accessType = changes.accessType ?? current.accessType
  if (accessType !== 'non_grouped' && accessType !== 'protected') throw new Error('Choose a valid group access type.')
  const updated = updatedEntity(current, { name, accessType })
  await db.business_partner_groups.put(updated)
  await syncGroupRows('business_partner_groups', [updated], workspaceId)
  void queryClient.invalidateQueries({ queryKey: queryKeys.businessPartners.all(workspaceId) })
}

async function updateGroupUsers(
  workspaceId: string,
  groupId: string,
  userIds: string[],
  autoAssignUserIds?: string[],
) {
  assertCanManageGroups(workspaceId)
  const existing = await productRows(db.business_partner_group_users, workspaceId, { groupId },
    () => db.business_partner_group_users.where('workspaceId').equals(workspaceId).and((row) => row.groupId === groupId).toArray())
  const desired = new Set(userIds.filter(Boolean))
  const desiredAutoAssign = autoAssignUserIds === undefined ? null : new Set(autoAssignUserIds.filter(Boolean))
  const existingByUser = new Map(existing.map((row) => [row.userId, row]))
  const changes: BusinessPartnerGroupUser[] = []

  for (const userId of desired) {
    const row = existingByUser.get(userId)
    const autoAssignOnCreate = desiredAutoAssign
      ? desiredAutoAssign.has(userId)
      : row?.autoAssignOnCreate !== false
    if (row) {
      const membershipChanges: Partial<BusinessPartnerGroupUser> = {}
      if (row.isDeleted) membershipChanges.isDeleted = false
      if ((row.autoAssignOnCreate !== false) !== autoAssignOnCreate) {
        membershipChanges.autoAssignOnCreate = autoAssignOnCreate
      }
      if (Object.keys(membershipChanges).length) changes.push(updatedEntity(row, membershipChanges))
      continue
    }
    changes.push(buildGroupEntity(workspaceId, { groupId, userId, autoAssignOnCreate }) as BusinessPartnerGroupUser)
  }
  for (const row of existing) {
    if (!row.isDeleted && !desired.has(row.userId)) changes.push(updatedEntity(row, { isDeleted: true }))
  }

  await saveGroupRows('business_partner_group_users', changes, workspaceId)
}

async function updateGroupPartners(workspaceId: string, groupId: string, businessPartnerIds: string[]) {
  assertCanManageGroups(workspaceId)
  const existing = await productRows(db.business_partner_group_partners, workspaceId, { groupId },
    () => db.business_partner_group_partners.where('workspaceId').equals(workspaceId).and((row) => row.groupId === groupId).toArray())
  const desired = new Set(businessPartnerIds.filter(Boolean))
  const existingByPartner = new Map(existing.map((row) => [row.businessPartnerId, row]))
  const changes: BusinessPartnerGroupPartner[] = []

  for (const businessPartnerId of desired) {
    const row = existingByPartner.get(businessPartnerId)
    if (row) {
      if (row.isDeleted) changes.push(updatedEntity(row, { isDeleted: false }))
      continue
    }
    changes.push({
      ...buildGroupEntity(workspaceId, { groupId, businessPartnerId }),
      id: getBusinessPartnerGroupPartnerId(groupId, businessPartnerId),
    } as BusinessPartnerGroupPartner)
  }
  for (const row of existing) {
    if (!row.isDeleted && !desired.has(row.businessPartnerId)) changes.push(updatedEntity(row, { isDeleted: true }))
  }

  await saveGroupRows('business_partner_group_partners', changes, workspaceId)
}

export async function saveBusinessPartnerGroupMembers(
  workspaceId: string,
  groupId: string,
  userIds: string[],
  businessPartnerIds: string[],
  autoAssignUserIds?: string[],
) {
  assertCanManageGroups(workspaceId)
  const group = await productRow(db.business_partner_groups, groupId, workspaceId)
  if (!group || group.workspaceId !== workspaceId || group.isDeleted) throw new Error('Business partner group not found.')
  await updateGroupUsers(workspaceId, groupId, userIds, autoAssignUserIds)
  await updateGroupPartners(workspaceId, groupId, businessPartnerIds)
}

export async function deleteBusinessPartnerGroup(workspaceId: string, groupId: string) {
  assertCanManageGroups(workspaceId)
  const current = await productRow(db.business_partner_groups, groupId, workspaceId)
  if (!current || current.workspaceId !== workspaceId || current.isDeleted) throw new Error('Business partner group not found.')
  await updateGroupUsers(workspaceId, groupId, [])
  await updateGroupPartners(workspaceId, groupId, [])
  const deleted = updatedEntity(current, { isDeleted: true })
  await db.business_partner_groups.put(deleted)
  await syncGroupRows('business_partner_groups', [deleted], workspaceId)
  void queryClient.invalidateQueries({ queryKey: queryKeys.businessPartners.all(workspaceId) })
}

export function getBusinessPartnerGroupPartnerId(groupId: string, businessPartnerId: string) {
  return `${groupId}:${businessPartnerId}`
}

/**
 * Optimistically mirrors the server's insert trigger for a newly created
 * partner so the creator sees it immediately, including while offline. The
 * server creates the same deterministic relationship when the partner syncs.
 */
export async function assignNewBusinessPartnerToCreatorGroups(
  workspaceId: string, businessPartnerId: string,
  preparedPartner?: { workspaceId: string; createdAt: string },
  saveAssignments?: (rows: BusinessPartnerGroupPartner[]) => void,
) {
  if (!hasBusinessPartnerGroupPrivacyAccess(workspaceId)) return
  const role = getActiveBusinessUserRole(workspaceId)
  const userId = getActiveBusinessUserId()
  if (!userId) return

  const { groups, groupUsers } = await readBusinessPartnerGroups(workspaceId)
  const memberships = groupUsers.filter(row => row.userId === userId)
  const groupIds = getCreatorBusinessPartnerGroupIds(groups, memberships, {
    userId,
    role,
    featureEnabled: true,
  })
  if (!groupIds.length) return

  const partner = preparedPartner ?? await productRow(db.business_partners, businessPartnerId, workspaceId)
  if (!partner || partner.workspaceId !== workspaceId) return
  const existing = await productRows(db.business_partner_group_partners, workspaceId, { businessPartnerId },
    () => db.business_partner_group_partners.where('workspaceId').equals(workspaceId)
      .and((row) => row.businessPartnerId === businessPartnerId).toArray())
  const existingByGroup = new Map(existing.map((row) => [row.groupId, row]))
  const assignedAt = partner.createdAt
  const assignments = groupIds.map((groupId) => {
    const row = existingByGroup.get(groupId)
    if (row) {
      return row.isDeleted
        ? { ...updatedEntity(row, { isDeleted: false }), updatedAt: assignedAt, syncStatus: 'synced' as const, lastSyncedAt: assignedAt }
        : row
    }
    return {
      id: getBusinessPartnerGroupPartnerId(groupId, businessPartnerId),
      workspaceId,
      groupId,
      businessPartnerId,
      createdAt: assignedAt,
      updatedAt: assignedAt,
      version: 1,
      isDeleted: false,
      syncStatus: 'synced' as const,
      lastSyncedAt: assignedAt,
    }
  })
  if (saveAssignments) saveAssignments(assignments)
  else await db.business_partner_group_partners.bulkPut(assignments)
}
