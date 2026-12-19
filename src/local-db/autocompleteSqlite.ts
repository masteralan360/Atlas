import type { BusinessPartnerGroupPrivacyViewer } from '@/lib/businessPartnerGroupPrivacy'
import { ProductSql, productPayload, productSource, selectProductSql } from './productSqlite'
import type { Agent, BusinessPartner, BusinessPartnerRole, CustomAgentType, RentalVehicle, RentalVehicleStatus } from './models'

type PartnerSearchOptions = {
  roles?: readonly BusinessPartnerRole[]
  includeMerged?: boolean
  includeRealEstateRoles?: boolean
  includeAgentRoles?: boolean
  includeEcommerce?: boolean
}

type PartnerSearchConstraints = {
  allowedPartnerIds?: readonly string[] | null
  excludedPartnerIds?: readonly string[] | Set<string>
  eligibleAgentPartnerIds?: readonly string[] | Set<string> | null
}

type DirectScope = { scope: 'all' | 'partners' | 'agents'; partners: boolean; agents: boolean; selectedPartnerId?: string }
export type SqlitePartnerSearch = {
  search: string
  viewer: BusinessPartnerGroupPrivacyViewer
  options: PartnerSearchOptions
  constraints?: PartnerSearchConstraints
  direct?: DirectScope
  page?: number
  pageSize?: number
}

// All sources include staged writes in the current transaction. Values are
// bound parameters, including user-entered text and permission ID lists.
function activeSource(table: string, workspaceId: string, sql: ProductSql) {
  return `(SELECT entity_id,payload FROM ${productSource(table, workspaceId, sql)}
    WHERE json_extract(payload,'$.workspaceId')=${sql.bind(workspaceId)}
      AND coalesce(json_extract(payload,'$.isDeleted'),0)=0)`
}

export async function readSqlitePartnerSearch(workspaceId: string, request: SqlitePartnerSearch) {
  const sql = new ProductSql()
  const { viewer, options, constraints = {}, direct } = request
  const partners = activeSource('business_partners', workspaceId, sql)
  const agents = options.includeAgentRoles || direct ? activeSource('agents', workspaceId, sql) : undefined
  const types = direct ? activeSource('agent_types', workspaceId, sql) : undefined
  const where: string[] = ["coalesce(json_extract(p.payload,'$.role'),'') <> 'witness'"]
  const role = "json_extract(p.payload,'$.role')"
  if (!options.includeMerged || direct) where.push("coalesce(json_extract(p.payload,'$.mergedIntoBusinessPartnerId'),'')=''")
  if (!options.includeRealEstateRoles || direct) where.push(`${role} NOT IN ('buyer','seller')`)
  if (!options.includeAgentRoles && !direct) where.push(`${role}<>'agent'`)
  if (options.includeEcommerce === false) where.push("coalesce(json_extract(p.payload,'$.isEcommerce'),0)=0")
  if (options.roles?.length) {
    const roles = sql.list(options.roles)
    where.push(`(${role} IN ${roles} OR (${role}='both' AND
      ('customer' IN ${roles} OR 'supplier' IN ${roles})))`)
  }
  if (direct) {
    const agentAllowed = direct.agents && direct.scope !== 'partners'
    const partnerAllowed = direct.partners && direct.scope !== 'agents'
    where.push(`((${role}='agent' AND ${sql.bind(Number(agentAllowed))}=1 AND a.entity_id IS NOT NULL
      AND a.entity_id=json_extract(p.payload,'$.agentFacetId')
      AND json_extract(a.payload,'$.status')='active'
      AND json_extract(a.payload,'$.businessPartnerId')=p.entity_id)
      OR (${role} IN ('customer','supplier','both','online_customer') AND ${sql.bind(Number(partnerAllowed))}=1))`)
    if (direct.selectedPartnerId) where.push(`p.entity_id=${sql.bind(direct.selectedPartnerId)}`)
  }
  const list = (ids: readonly string[] | Set<string> | null | undefined) => ids == null ? null : sql.list([...ids])
  const allowed = list(constraints.allowedPartnerIds)
  const excluded = list(constraints.excludedPartnerIds)
  const eligibleAgents = list(constraints.eligibleAgentPartnerIds)
  if (allowed) where.push(`p.entity_id IN ${allowed}`)
  if (excluded) where.push(`p.entity_id NOT IN ${excluded}`)
  if (eligibleAgents) where.push(`(${role}<>'agent' OR p.entity_id IN ${eligibleAgents})`)

  if (viewer.featureEnabled && viewer.role !== 'admin') {
    if (!viewer.userId) where.push('0')
    else {
      const groups = activeSource('business_partner_groups', workspaceId, sql)
      const members = activeSource('business_partner_group_users', workspaceId, sql)
      const links = activeSource('business_partner_group_partners', workspaceId, sql)
      const user = sql.bind(viewer.userId)
      const memberships = `SELECT g.entity_id FROM ${groups} g JOIN ${members} u
        ON json_extract(u.payload,'$.groupId')=g.entity_id AND json_extract(u.payload,'$.userId')=${user}`
      where.push(`EXISTS (SELECT 1 FROM ${links} l JOIN ${groups} g
        ON g.entity_id=json_extract(l.payload,'$.groupId')
        WHERE json_extract(l.payload,'$.businessPartnerId')=p.entity_id AND
        (g.entity_id IN (${memberships}) OR (NOT EXISTS (${memberships})
          AND json_extract(g.payload,'$.accessType')='non_grouped')))`)
    }
  }
  const search = request.search.trim().toLocaleLowerCase()
  if (search) {
    const needle = sql.bind(search)
    const match = (payload: string, field: string) =>
      `instr(lower(coalesce(json_extract(${payload},'$.${field}'),'')),${needle})>0`
    const fields = ['partnerName', 'phone', 'city'].map(field => match('p.payload', field))
    if (options.includeAgentRoles || direct) {
      fields.push(...(direct ? ['zone', 'agentType'] : ['zone', 'agentType', 'status'])
        .map(field => match('a.payload', field)))
    }
    if (direct) fields.push(match('t.payload', 'name'))
    where.push('(' + fields.join(' OR ') + ')')
  }
  const pageSize = Math.max(1, Math.min(100, Math.floor(request.pageSize ?? 8)))
  const offset = (Math.max(1, Math.floor(request.page ?? 1)) - 1) * pageSize
  const join = `FROM ${partners} p
    ${agents ? `LEFT JOIN ${agents} a
      ON a.entity_id=coalesce(nullif(json_extract(p.payload,'$.agentFacetId'),''),
        (SELECT min(af.entity_id) FROM ${agents} af WHERE json_extract(af.payload,'$.businessPartnerId')=p.entity_id),p.entity_id)
        AND ${role}='agent' AND json_extract(a.payload,'$.businessPartnerId')=p.entity_id` : ''}
    ${types ? `LEFT JOIN ${types} t ON t.entity_id=json_extract(a.payload,'$.customAgentTypeId')` : ''}
    WHERE ${where.join(' AND ')}`
  type Row = { total: number; entity_id: string | null; payload: string | null; agent: string | null; custom: string | null }
  const rows = await selectProductSql<Row>(workspaceId, `WITH matches AS (
    SELECT p.entity_id,p.payload,${agents ? 'a.payload' : 'NULL'} agent,${types ? 't.payload' : 'NULL'} custom ${join}
  ), page AS (
    SELECT * FROM matches ORDER BY json_extract(payload,'$.partnerName') COLLATE NOCASE,entity_id
      LIMIT ${sql.bind(pageSize)} OFFSET ${sql.bind(offset)}
  ) SELECT totals.total,page.* FROM (SELECT count(*) total FROM matches) totals
    LEFT JOIN page ON 1 ORDER BY json_extract(page.payload,'$.partnerName') COLLATE NOCASE,page.entity_id`, sql.values)
  return {
    totalCount: Number(rows[0]?.total ?? 0),
    items: rows.flatMap(row => row.entity_id && row.payload ? [{
      partner: productPayload<BusinessPartner>(row.payload, workspaceId, row.entity_id),
      agent: row.agent ? productPayload<Agent>(row.agent, workspaceId) : null,
      customType: row.custom ? productPayload<CustomAgentType>(row.custom, workspaceId) : null,
    }] : []),
  }
}

export async function readSqliteVehicleSuggestions(workspaceId: string, search: string,
  options: { statuses?: readonly RentalVehicleStatus[]; excludeVehicleIds?: readonly string[] }) {
  const sql = new ProductSql()
  const source = activeSource('rental_vehicles', workspaceId, sql)
  const needle = sql.bind(search.trim().toLocaleLowerCase())
  const fields = ['make', 'model', 'plateNumber', 'category']
    .map(field => `instr(lower(coalesce(json_extract(payload,'$.${field}'),'')),${needle})>0`)
  const where = ['(' + fields.join(' OR ') + ')']
  if (options.statuses?.length) where.push(`json_extract(payload,'$.status') IN ${sql.list(options.statuses)}`)
  if (options.excludeVehicleIds?.length) where.push(`entity_id NOT IN ${sql.list(options.excludeVehicleIds)}`)
  const rows = await selectProductSql<{entity_id: string; payload: string}>(workspaceId,
    `SELECT entity_id,payload FROM ${source} WHERE ${where.join(' AND ')}
      ORDER BY json_extract(payload,'$.plateNumber') COLLATE NOCASE,entity_id LIMIT 8`, sql.values)
  return rows.map(row => productPayload<RentalVehicle>(row.payload, workspaceId, row.entity_id))
}

/** Profiles can belong to the active workspace through currentWorkspaceId. */
export async function readSqliteMemberRole(workspaceId: string, userId: string) {
  const rows = await selectProductSql<{ entity_type: string; payload: string }>(workspaceId,
    `SELECT entity_type,payload FROM local_entities WHERE entity_id=?1 AND
      ((entity_type='users' AND workspace_id=?2 AND json_extract(payload,'$.workspaceId')=?2)
       OR (entity_type='profiles' AND workspace_id=?2 AND
         coalesce(nullif(json_extract(payload,'$.currentWorkspaceId'),''),json_extract(payload,'$.workspaceId'))=?2))
      ORDER BY CASE entity_type WHEN 'users' THEN 0 ELSE 1 END`, [userId, workspaceId])
  const user = rows.map(row => JSON.parse(row.payload) as {role?: string; isDeleted?: boolean})
    .find(row => !row.isDeleted && row.role)
  return user?.role ?? null
}
