import { getActiveBusinessWorkspaceId } from '@/lib/network';
import { generateId } from '@/lib/utils';
import { runOfflineStockFollowups } from '@/local-db/offlineStockFollowups';
import { isRetiredEntityType } from '@/local-db/retiredEntities';
import { supabase, isSupabaseConfigured } from "@/auth/supabase";
import i18n from "@/i18n/config";
import { db } from "@/local-db";
import { replayOfflineStockOperation, type OfflineStockOperation } from '@/local-db/offlineStockOperations';
import { isRetriableWebRequestError } from '@/lib/supabaseRequest';
import { syncProductStockSnapshot } from "@/local-db/inventory";
import { syncProductBarcodeCachesForWorkspace } from "@/local-db/productBarcodes";
import { rekeyPriceBookItemReferences } from "@/local-db/priceBookReferences";
import { runSupabaseAction } from "@/lib/supabaseRequest";
import { getPartnerSyncWriteRpc, getSupabaseClientForTable, getSupabaseRemoteTableName, getWorkspaceScopedPartnerReadRpc } from "@/lib/supabaseSchema";
import {
  getSchemaMismatchError,
  getSyncIntegrityError,
  isSyncIntegrityError,
} from "@/sync/syncErrors";
import { prepareRemoteMutationPayload } from "@/sync/syncPayloadContract";
import { invalidatePartnerSummaries } from '@/local-db/partnerSummaryState';
import { queryClient } from '@/query/queryClient';
import { queryKeys } from '@/query/queryKeys';
import {
  finishSyncProgress,
  startSyncProgress,
  type SyncProgressDetail,
  updateSyncProgress,
} from "@/sync/syncProgress";
import { isLocalWorkspaceMode } from "@/workspace/workspaceMode";
import { recordWorkspaceDataFetch } from "@/workspace/workspaceDataFreshness";

import { linkPaymentTransactionToSettlement } from "@/local-db/partnerSettlementOperations";
// import { getPendingItems, removeFromQueue, incrementRetry } from './syncQueue'

export type SyncState = "idle" | "syncing" | "error" | "offline";

export interface SyncResult {
  success: boolean;
  pushed: number;
  pulled: number;
  errors: string[];
}

const PULL_PAGE_SIZE = 1000;
const PULL_WRITE_BATCH_SIZE = 250;
const SALE_ITEM_PARENT_BATCH_SIZE = 250;
const PULL_FETCH_CONCURRENCY = 6;

// Temporarily exclude these tables because the Garden schema migration is not deployed yet.
const SYNC_PULL_TABLES = [
  "products",
  "product_storage_assignments",
  "product_categories",
  "product_uoms",
  "product_barcodes",
  "price_books",
  "price_book_items",
  "inventory",
  "stock_batches",
  "storages",
  "storage_member_exclusions",
  "product_discounts",
  "category_discounts",
  "reorder_transfer_rules",
  "categories",
  "units",
  "unit_relationships",
  "product_unit_conversions",
  "price_book_unit_prices",
  "customers",
  "commerce_operations_records",
  "suppliers",
  "agents",
  "agent_types",
  "agent_excluded_categories",
  "agent_commission_plans",
  "agent_commission_memberships",
  "product_commission_rules",
  "product_commission_rule_agents",
  "sales_order_agent_assignments",
  "agent_commission_entries",
  "agent_product_commission_entries",
  "fleet_vehicles",
  "fleet_vehicle_assignments",
  "rental_vehicles",
  "rental_requests",
  "rental_contracts",
  "business_partners",
  "business_partner_groups",
  "business_partner_group_users",
  "business_partner_group_partners",
  "invoices",
  "invoice_versions",
  "workspaces",
  "employees",
  "workspace_contacts",
  "sales",
  "sale_items",
  "sale_returns",
  "sale_return_items",
  "sale_product_exchanges",
  "order_returns",
  "order_return_items",
  "sales_orders",
  "purchase_orders",
  "order_installments",
  "real_estate_transactions",
  "real_estate_installments",
  "real_estate_payments",
  "travel_bookings",
  "travel_passengers",
  "activity_catalog",
  "activity_transactions",
  "activity_transaction_lines",
  "exchange_pair_prices",
  "exchange_transactions",
  "exchange_fee_rules",
  "fx_safes",
  "fx_safe_balances",
  "fx_safe_movements",
  "budget_settings",
  "budget_allocations",
  "expense_series",
  "expense_items",
  "payroll_statuses",
  "dividend_statuses",
  "loans",
  "loan_installments",
  "loan_payments",
  "payment_accounts",
  "payment_account_member_restrictions",
  "capital_pools",
  "payment_account_balances",
  "payment_account_movements",
  "cashier_shifts",
  "cashier_shift_currency_counts",
  "cashier_shift_templates",
  "cashier_shift_assignments",
  "cashier_shift_occurrences",
  "cashier_shift_pause_requests",
  "cashier_shift_pause_periods",
  "payment_transactions",
  "partner_settlement_operations",
  "financial_transaction_voids",
  "clinical_presets",
  "manual_entry_templates",
  "manual_entries"
] as const;

const TABLES_WITHOUT_VERSION = new Set<string>([
  "sales",
  "sale_items",
  "sale_returns",
  "sale_return_items",
  "invoice_versions",
]);
const ROW_WISE_PULL_TABLES = new Set<string>([
  "price_book_items",
  "inventory",
  "workspaces",
]);
const PROCESSABLE_MUTATION_STATUSES = ["pending", "syncing"] as const;
const SALE_CREATE_RESULT_SELECT =
  "id, sequence_id, system_verified, system_review_status, system_review_reason";

function isSaleCreateMutation(mutation: {
  entityType: string;
  operation: string;
  error?: string;
}) {
  return (
    mutation.entityType === "sales" &&
    mutation.operation === "create" &&
    !isSyncIntegrityError(mutation.error)
  );
}

function isRetriableSaleReturnMutation(mutation: {
  entityType: string;
  operation: string;
  payload?: Record<string, unknown>;
  error?: string;
}) {
  return (
    mutation.entityType === "sales" &&
    mutation.operation === "update" &&
    mutation.payload?.__rpc_action === "process_sale_return" &&
    /network|fetch|timeout|timed out|connection|abort/i.test(
      mutation.error ?? "",
    )
  );
}

function isPriceBookMutation(mutation: { entityType: string }) {
  return mutation.entityType === "price_books" || mutation.entityType === "price_book_items";
}

function isRecoverableProductSkuKeyMutation(mutation: {
  entityType: string;
  error?: string;
}) {
  return (
    mutation.entityType === "products" &&
    /pgrst204|could not find.*sku_key|sku_key.*schema cache/i.test(
      mutation.error ?? "",
    )
  );
}

export function isRecoverablePriceBookMutation(mutation: {
  entityType: string;
  error?: string;
}) {
  return isPriceBookMutation(mutation) &&
    !isSyncIntegrityError(mutation.error) &&
    /network|fetch|timeout|timed out|connection|abort|permission|row-level|capability|42501|duplicate|unique|23505|23503|23514|foreign key|same workspace|must reference/i.test(
      mutation.error ?? "",
    );
}

export function isRecoverableCashierShiftTerminalReplayMutation(mutation: {
  entityType: string;
  operation: string;
  payload?: Record<string, unknown>;
  error?: string;
}) {
  const status = mutation.payload?.status;
  return (
    mutation.entityType === "cashier_shift_occurrences" &&
    mutation.operation !== "delete" &&
    (status === "completed" || status === "terminated") &&
    /cashier shift occurrence must start as active|occurrence policy must match its assignment|finalized cashier shift occurrence is immutable/i.test(
      mutation.error ?? "",
    )
  );
}

function isStockAdjustmentMutation(mutation: {
  entityType: string;
  operation: string;
  payload?: Record<string, unknown>;
  error?: string;
}) {
  const transactionType = mutation.payload?.transactionType
    ?? mutation.payload?.transaction_type;
  return (
    mutation.entityType === "inventory_transactions"
    && mutation.operation === "create"
    && transactionType === "stock_adjustment"
    && !isSyncIntegrityError(mutation.error)
  );
}

export function isExistingCommissionEntryRetry(
  error: { code?: unknown } | null | undefined,
  existingId: unknown,
  requestedId: string,
) {
  return error?.code === "23505" && existingId === requestedId;
}

function isDerivedSalesOrderAssignment(payload: Record<string, unknown>) {
  const source = payload.assignmentSource ?? payload.assignment_source;
  return source === "sales_account"
    || source === "order_creator_product"
    || source === "marketplace_delivery_product"
    || source === "marketplace_shipping_product";
}

interface MutationSyncOrderItem {
  id: string;
  workspaceId: string;
  entityType: string;
  entityId: string;
  operation: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

function compareMutationCreation(
  left: Pick<MutationSyncOrderItem, "createdAt" | "id">,
  right: Pick<MutationSyncOrderItem, "createdAt" | "id">,
) {
  return String(left.createdAt).localeCompare(String(right.createdAt)) ||
    String(left.id).localeCompare(String(right.id));
}

function mutationEntityKey(workspaceId: string, entityType: string, entityId: string) {
  return `${workspaceId}:${entityType}:${entityId}`;
}

function payloadReference(
  payload: Record<string, unknown>,
  ...fieldNames: string[]
) {
  for (const fieldName of fieldNames) {
    const value = payload[fieldName];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function getMutationParentKeys(mutation: MutationSyncOrderItem) {
  const { workspaceId, entityType, payload } = mutation;
  const parentKeys: string[] = [];
  const addParent = (parentType: string, ...fieldNames: string[]) => {
    const parentId = payloadReference(payload, ...fieldNames);
    if (parentId) {
      parentKeys.push(mutationEntityKey(workspaceId, parentType, parentId));
    }
  };
  const addCustomUnitParent = (...fieldNames: string[]) => {
    const unitRef = payloadReference(payload, ...fieldNames);
    if (unitRef?.startsWith("custom:") && unitRef.length > "custom:".length) {
      parentKeys.push(mutationEntityKey(workspaceId, "units", unitRef.slice("custom:".length)));
    }
  };

  switch (entityType) {
    case "stock_operations":
      for (const id of Array.isArray(payload.dependencies) ? payload.dependencies : []) {
        if (typeof id === 'string') parentKeys.push(mutationEntityKey(workspaceId, 'stock_operations', id));
      }
      for (const effect of (Array.isArray(payload.effects) ? payload.effects : []) as { table: string; id: string; after?: Record<string, unknown> }[]) {
        if (effect.table === 'stock_operations' || !effect.after) continue;
        parentKeys.push(...getMutationParentKeys({ ...mutation, entityType: effect.table, entityId: effect.id, payload: effect.after }));
      }
      break;
    case "product_storage_assignments":
      addParent("products", "productId", "product_id");
      addParent("storages", "storageId", "storage_id");
      break;
    case "product_categories":
      addParent("products", "productId", "product_id");
      addParent("categories", "categoryId", "category_id");
      break;
    case "product_uoms":
      addCustomUnitParent("unitRef", "unit_ref");
      addParent("products", "productId", "product_id");
      break;
    case "unit_relationships":
      addCustomUnitParent("parentUnitRef", "parent_unit_ref");
      addCustomUnitParent("childUnitRef", "child_unit_ref");
      break;
    case "product_unit_conversions":
      addParent("products", "productId", "product_id");
      addParent("unit_relationships", "relationshipId", "relationship_id");
      break;
    case "price_book_unit_prices":
      addParent("price_books", "priceBookId", "price_book_id");
      addParent("products", "productId", "product_id");
      break;
    case "loan_commands": {
      const commandPayload = payload.payload;
      if (!commandPayload || typeof commandPayload !== "object" || Array.isArray(commandPayload)) break;
      const command = commandPayload as Record<string, unknown>;
      const addCommandParent = (parentType: string, ...fieldNames: string[]) => {
        const parentId = payloadReference(command, ...fieldNames);
        if (parentId) parentKeys.push(mutationEntityKey(workspaceId, parentType, parentId));
      };
      addCommandParent("business_partners", "linked_party_id");
      addCommandParent("payment_accounts", "account_id");
      addCommandParent("loans", "loan_id", "p_loan_id");
      addCommandParent("loan_commands", "loan_id", "p_loan_id");
      addCommandParent("loan_commands", "order_id", "p_order_id");
      addCommandParent("loan_commands", "loan_payment_id");
      addCommandParent("sales_orders", "order_id", "p_order_id");
      break;
    }
    case "order_cancellation_commands":
      addParent(payload.orderType === "sales" ? "sales_orders" : "purchase_orders", "orderId");
      break;
    case "sales_orders":
      // A queued commission-mode setting change must reach the workspace before
      // an offline-created order snapshots that setting on the server.
      addParent("workspaces", "workspaceId", "workspace_id");
      break;
    case "agents":
      addParent("business_partners", "businessPartnerId", "business_partner_id");
      addParent("agent_types", "customAgentTypeId", "custom_agent_type_id");
      break;
    case "garden_construction_projects":
    case "garden_maintenance_contracts":
      addParent("garden_sites", "siteId", "site_id");
      break;
    case "garden_jobs":
      addParent("garden_sites", "siteId", "site_id");
      addParent("garden_construction_projects", "projectId", "project_id");
      addParent("garden_maintenance_contracts", "contractId", "contract_id");
      break;
    case "garden_job_assignments":
    case "garden_job_activity":
      addParent("garden_jobs", "jobId", "job_id");
      break;
    case "agent_commission_memberships":
      addParent("agents", "agentId", "agent_id");
      addParent("agent_commission_plans", "planId", "plan_id");
      break;
    case "product_commission_rules":
      addParent("products", "productId", "product_id");
      addParent("price_books", "priceBookId", "price_book_id");
      break;
    case "product_commission_rule_agents":
      addParent("product_commission_rules", "ruleId", "rule_id");
      addParent("agents", "agentId", "agent_id");
      break;
    case "sales_order_agent_assignments":
      addParent("sales_orders", "orderId", "order_id");
      addParent("loan_commands", "orderId", "order_id");
      addParent("agents", "agentId", "agent_id");
      addParent("sales_order_agent_assignments", "previousAssignmentId", "previous_assignment_id");
      break;
    case "agent_commission_entries":
      addParent("sales_orders", "orderId", "order_id");
      addParent("loan_commands", "orderId", "order_id");
      addParent("sales_order_agent_assignments", "assignmentId", "assignment_id");
      addParent("agents", "agentId", "agent_id");
      addParent("agent_commission_memberships", "membershipId", "membership_id");
      addParent("agent_commission_plans", "planId", "plan_id");
      addParent("order_returns", "orderReturnId", "order_return_id");
      addParent("agent_commission_entries", "relatedEntryId", "related_entry_id");
      break;
    case "agent_product_commission_entries":
      addParent("sales_orders", "orderId", "order_id");
      addParent("loan_commands", "orderId", "order_id");
      addParent("sales_order_agent_assignments", "assignmentId", "assignment_id");
      addParent("agents", "agentId", "agent_id");
      addParent("products", "productId", "product_id");
      addParent("product_commission_rules", "ruleId", "rule_id");
      addParent("order_returns", "orderReturnId", "order_return_id");
      addParent("agent_product_commission_entries", "relatedEntryId", "related_entry_id");
      break;
    case "sales_agent_commission_reconciliation":
      addParent("sales_orders", "orderId", "order_id");
      addParent("loan_commands", "orderId", "order_id");
      addParent("sales_order_agent_assignments", "assignmentId", "assignment_id");
      addParent("agent_commission_memberships", "membershipId", "membership_id");
      addParent("agent_commission_plans", "planId", "plan_id");
      addParent("order_returns", "orderReturnId", "order_return_id");
      break;

    case "payment_transactions":
      addParent("payment_accounts", "accountId", "account_id");
      addParent("payment_transactions", "reversalOfTransactionId", "reversal_of_transaction_id");
      break;
    case "payment_account_member_restrictions":
      addParent("payment_accounts", "accountId", "account_id");
      break;
    case "loan_installments":
      addParent("loans", "loanId", "loan_id");
      break;
    case "loan_payments":
      addParent("loans", "loanId", "loan_id");
      addParent("payment_transactions", "paymentTransactionId", "payment_transaction_id");
      addParent("payment_transactions", "reversalTransactionId", "reversal_transaction_id");
      break;
    case "capital_pools": {
      const rawAccountIds = payload.accountIds ?? payload.account_ids;
      const accountIds = Array.isArray(rawAccountIds) ? rawAccountIds : [];
      for (const accountId of accountIds) {
        if (typeof accountId === "string" && accountId) {
          parentKeys.push(mutationEntityKey(workspaceId, "payment_accounts", accountId));
        }
      }
      break;
    }
    case "travel_passengers":
      addParent("travel_bookings", "bookingId", "booking_id");
      break;
    case "cashier_shifts":
      addParent("payment_accounts", "accountId", "account_id");
      break;
    case "cashier_shift_currency_counts":
      addParent("cashier_shifts", "shiftId", "shift_id");
      break;
    case "cashier_shift_assignments":
      addParent("cashier_shift_templates", "templateId", "template_id");
      addParent("payment_accounts", "accountId", "account_id");
      break;
    case "cashier_shift_occurrences":
      addParent("cashier_shift_assignments", "assignmentId", "assignment_id");
      break;
    case "cashier_shift_pause_requests":
      addParent("cashier_shift_occurrences", "occurrenceId", "occurrence_id");
      break;
    case "cashier_shift_pause_periods":
      addParent("cashier_shift_occurrences", "occurrenceId", "occurrence_id");
      addParent("cashier_shift_pause_requests", "pauseRequestId", "pause_request_id");
      break;

    case "rental_requests":
      addParent("business_partners", "businessPartnerId", "business_partner_id");
      addParent("rental_vehicles", "preferredVehicleId", "preferred_vehicle_id");
      break;
    case "rental_contracts":
      addParent("rental_requests", "requestId", "request_id");
      addParent("rental_vehicles", "vehicleId", "vehicle_id");
      addParent("business_partners", "businessPartnerId", "business_partner_id");
      break;

  }

  return parentKeys;
}

/**
 * Retain chronological queue order except where a queued record explicitly
 * references another queued parent. This is a small topological sort, so a
 * shipment is always pushed before its event even if parallel work created the
 * event's offline mutation first.
 */
export function orderMutationsForSync<T extends MutationSyncOrderItem>(mutations: T[]): T[] {
  const chronological = [...mutations].sort(compareMutationCreation);
  const indicesByEntity = new Map<string, number[]>();
  const edges = new Map<number, Set<number>>();
  const indegree = new Array<number>(chronological.length).fill(0);

  const addEdge = (parentIndex: number, childIndex: number) => {
    if (parentIndex === childIndex) return;
    const children = edges.get(parentIndex) ?? new Set<number>();
    if (children.has(childIndex)) return;
    children.add(childIndex);
    edges.set(parentIndex, children);
    indegree[childIndex]++;
  };

  chronological.forEach((mutation, index) => {
    const key = mutationEntityKey(mutation.workspaceId, mutation.entityType, mutation.entityId);
    const indices = indicesByEntity.get(key) ?? [];
    if (indices.length > 0) addEdge(indices[indices.length - 1], index);
    indices.push(index);
    indicesByEntity.set(key, indices);
  });

  chronological.forEach((mutation, index) => {
    for (const parentKey of getMutationParentKeys(mutation)) {
      const parentIndices = indicesByEntity.get(parentKey);
      if (!parentIndices) continue;

      if (mutation.operation === "delete") {
        // A soft-deleted child must reach Supabase before its deleted parent.
        // This is the reverse of the create/update relationship above and is
        // necessary even when both mutations share one timestamp.
        parentIndices
          .filter((parentIndex) => chronological[parentIndex].operation === "delete")
          .forEach((parentIndex) => addEdge(index, parentIndex));
        continue;
      }

      const activeParentIndices = parentIndices.filter(
        (parentIndex) => chronological[parentIndex].operation !== "delete",
      );
      const parentIndex = activeParentIndices.find(
        (candidateIndex) => chronological[candidateIndex].operation === "create",
      ) ?? activeParentIndices[0];
      if (parentIndex !== undefined) addEdge(parentIndex, index);
    }
  });

  // Agent type removal is rejected by the database while any live agent still
  // references it. An offline reassignment can be a child update that no
  // longer carries the old type id, so make a later type soft-delete wait for
  // all earlier agent mutations in that workspace to avoid racing that guard.
  chronological.forEach((typeMutation, typeIndex) => {
    const isAgentTypeSoftDelete = typeMutation.entityType === "agent_types"
      && typeMutation.operation === "update"
      && (typeMutation.payload.isDeleted === true || typeMutation.payload.is_deleted === true);
    if (!isAgentTypeSoftDelete) return;

    chronological.forEach((agentMutation, agentIndex) => {
      if (agentIndex >= typeIndex
        || agentMutation.workspaceId !== typeMutation.workspaceId
        || agentMutation.entityType !== "agents") return;
      addEdge(agentIndex, typeIndex);
    });
  });

  // Effective-dated commission revisions must close the previous open row
  // before inserting its replacement. Offline writes can share the same
  // millisecond timestamp, so make this ordering explicit instead of relying
  // on random mutation ids to satisfy the partial unique indexes.
  chronological.forEach((closingMutation, closingIndex) => {
    const closesPlan = closingMutation.entityType === "agent_commission_plans"
      && closingMutation.operation === "update"
      && !!payloadReference(closingMutation.payload, "effectiveTo", "effective_to");
    const closesMembership = closingMutation.entityType === "agent_commission_memberships"
      && closingMutation.operation === "update"
      && !!payloadReference(closingMutation.payload, "effectiveTo", "effective_to");
    if (!closesPlan && !closesMembership) return;

    chronological.forEach((replacementMutation, replacementIndex) => {
      if (replacementMutation.workspaceId !== closingMutation.workspaceId
        || replacementMutation.entityType !== closingMutation.entityType
        || replacementMutation.operation !== "create") return;
      if (closesPlan) {
        const closingLevel = payloadReference(closingMutation.payload, "level");
        const replacementLevel = payloadReference(replacementMutation.payload, "level");
        if (closingLevel && closingLevel === replacementLevel) {
          addEdge(closingIndex, replacementIndex);
        }
        return;
      }
      const closingAgentId = payloadReference(closingMutation.payload, "agentId", "agent_id");
      const replacementAgentId = payloadReference(replacementMutation.payload, "agentId", "agent_id");
      if (closingAgentId && closingAgentId === replacementAgentId) {
        addEdge(closingIndex, replacementIndex);
      }
    });
  });

  // An offline admin can allow a member again and later exclude that same
  // member before reconnecting. The table deliberately enforces one active
  // exclusion per workspace/storage/member, so the hard-delete must be sent
  // before the replacement row even if generated ids would otherwise sort in
  // the opposite order.
  chronological.forEach((removalMutation, removalIndex) => {
    if (removalMutation.entityType !== "storage_member_exclusions"
      || removalMutation.operation !== "delete") return;

    const removedStorageId = payloadReference(removalMutation.payload, "storageId", "storage_id");
    const removedUserId = payloadReference(removalMutation.payload, "userId", "user_id");
    if (!removedStorageId || !removedUserId) return;

    chronological.forEach((replacementMutation, replacementIndex) => {
      if (replacementMutation.workspaceId !== removalMutation.workspaceId
        || replacementMutation.entityType !== "storage_member_exclusions"
        || replacementMutation.operation !== "create") return;

      const replacementStorageId = payloadReference(replacementMutation.payload, "storageId", "storage_id");
      const replacementUserId = payloadReference(replacementMutation.payload, "userId", "user_id");
      if (replacementStorageId === removedStorageId && replacementUserId === removedUserId) {
        addEdge(removalIndex, replacementIndex);
      }
    });
  });

  const available = chronological
    .map((_, index) => index)
    .filter((index) => indegree[index] === 0);
  const orderedIndices: number[] = [];

  while (available.length > 0) {
    const index = available.shift()!;
    orderedIndices.push(index);
    for (const childIndex of edges.get(index) ?? []) {
      indegree[childIndex]--;
      if (indegree[childIndex] !== 0) continue;

      const insertionIndex = available.findIndex((candidate) => candidate > childIndex);
      if (insertionIndex === -1) available.push(childIndex);
      else available.splice(insertionIndex, 0, childIndex);
    }
  }

  // A cycle should not happen in the delivery graph. If a malformed queued
  // payload creates one, preserve the original order instead of dropping work.
  return orderedIndices.length === chronological.length
    ? orderedIndices.map((index) => chronological[index])
    : chronological;
}

// Convert snake_case to camelCase
function toCamelCase(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key in obj) {
    const camelKey = key.replace(/_([a-z])/g, (_, letter) =>
      letter.toUpperCase(),
    );
    result[camelKey] = obj[key];
  }
  return result;
}

const DISCOUNT_REMOTE_FIELDS = new Set([
  'id', 'workspace_id', 'product_id', 'category_id', 'created_by',
  'discount_type', 'discount_value', 'discount_currency', 'price_scope',
  'price_book_ids', 'starts_at', 'ends_at', 'min_stock_threshold',
  'is_active', 'is_deleted', 'version',
]);

function isDiscountEntity(entityType: string): entityType is 'product_discounts' | 'category_discounts' {
  return entityType === 'product_discounts' || entityType === 'category_discounts';
}

function discountInstant(value: unknown): number | null {
  const timestamp = value instanceof Date
    ? value.getTime()
    : typeof value === 'string'
      ? Date.parse(value)
      : Number.NaN;
  return Number.isFinite(timestamp) ? timestamp : null;
}

function discountInstantsMatch(remoteValue: unknown, payloadValue: unknown) {
  if (remoteValue == null || payloadValue == null) {
    return remoteValue == null && payloadValue == null;
  }
  const remoteInstant = discountInstant(remoteValue);
  const payloadInstant = discountInstant(payloadValue);
  return remoteInstant !== null && payloadInstant !== null && remoteInstant === payloadInstant;
}

function discountRemoteValuesMatch(
  remote: Record<string, unknown>,
  payload: Record<string, unknown>,
) {
  return Object.entries(payload).every(([key, value]) => {
    if (!DISCOUNT_REMOTE_FIELDS.has(key) || value === undefined) return true;
    const remoteValue = remote[key];
    if (key === 'starts_at' || key === 'ends_at') {
      return discountInstantsMatch(remoteValue, value);
    }
    if (key === 'discount_value' || key === 'min_stock_threshold') {
      return value === null
        ? remoteValue === null
        : Number(remoteValue) === Number(value);
    }
    return JSON.stringify(remoteValue ?? null) === JSON.stringify(value ?? null);
  });
}

function throwDiscountVersionConflict(): never {
  throw Object.assign(new Error('discount_version_conflict'), { code: '23514' });
}

async function persistSyncedDiscount(
  entityType: 'product_discounts' | 'category_discounts',
  entityId: string,
  workspaceId: string,
  remote: Record<string, unknown>,
) {
  const table = (db as any)[entityType];
  const accepted: Record<string, unknown> = {
    ...toCamelCase(remote),
    syncStatus: 'synced',
    lastSyncedAt: new Date().toISOString(),
  };
  const local = await table.get(entityId) as Record<string, unknown> | undefined;
  const localVersion = Number(local?.version ?? 0);
  const acceptedVersion = Number(accepted.version ?? 0);
  const localHasNewerPendingChange = Boolean(local)
    && local!.workspaceId === workspaceId
    && (local!.syncStatus === 'pending' || local!.syncStatus === 'conflict')
    && localVersion > acceptedVersion;
  if (!localHasNewerPendingChange) await table.put(accepted);
}

// Get table name for entity type
function getTableName(entityType: string): string {
  return entityType;
}

// Timeout helper
async function withTimeout<T>(
  promise: PromiseLike<T>,
  ms: number = 15000,
): Promise<T> {
  return runSupabaseAction("sync.request", () => promise, {
    timeoutMs: ms,
    platform: "all",
  });
}

function getSaleSequenceId(result: unknown): number | null {
  const raw =
    (result as { sequence_id?: unknown; sequenceId?: unknown } | null)
      ?.sequence_id ??
    (result as { sequenceId?: unknown } | null)?.sequenceId;
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function getSaleReviewUpdate(result: unknown): Record<string, unknown> {
  const source = result as
    | {
        system_verified?: unknown;
        system_review_status?: unknown;
        system_review_reason?: unknown;
        systemVerified?: unknown;
        systemReviewStatus?: unknown;
        systemReviewReason?: unknown;
      }
    | null;
  const update: Record<string, unknown> = {};

  const systemVerified = source?.system_verified ?? source?.systemVerified;
  const systemReviewStatus =
    source?.system_review_status ?? source?.systemReviewStatus;
  const systemReviewReason =
    source?.system_review_reason ?? source?.systemReviewReason;

  if (systemVerified !== undefined) {
    update.systemVerified = systemVerified;
  }
  if (systemReviewStatus !== undefined) {
    update.systemReviewStatus = systemReviewStatus;
  }
  if (systemReviewReason !== undefined) {
    update.systemReviewReason = systemReviewReason;
  }

  return update;
}

async function fetchSaleCreateResult(
  entityId: string,
): Promise<Record<string, unknown> | null> {
  const { data, error } = (await withTimeout(
    supabase
      .from("sales")
      .select(SALE_CREATE_RESULT_SELECT)
      .eq("id", entityId)
      .maybeSingle(),
    30000,
  )) as any;

  if (error) {
    throw error;
  }

  return (data ?? null) as Record<string, unknown> | null;
}

async function fetchPullRows(
  table: (typeof SYNC_PULL_TABLES)[number],
  workspaceId: string,
  since: string,
): Promise<Array<Record<string, unknown>>> {
  const client = getSupabaseClientForTable(table);
  const remoteTableName = getSupabaseRemoteTableName(table);
  const workspaceScopedRpc = getWorkspaceScopedPartnerReadRpc(table);

  if (table === "workspaces") {
    const { data, error } = (await withTimeout(
      client.from(remoteTableName).select("*").eq("id", workspaceId),
      30000,
    )) as any;

    if (error) {
      throw error;
    }

    return (data ?? []) as Array<Record<string, unknown>>;
  }

  if (table === "sale_items") {
    return fetchSaleItemsForWorkspace(workspaceId, since);
  }

  const rows: Array<Record<string, unknown>> = [];
  let from = 0;

  while (true) {
    const to = from + PULL_PAGE_SIZE - 1;
    const { data, error } = (await withTimeout(
      ((workspaceScopedRpc
        ? client.rpc(workspaceScopedRpc, { p_workspace_id: workspaceId })
        : client
          .from(remoteTableName)
          .select("*")
          .eq("workspace_id", workspaceId))
        .gt("updated_at", since)
        .order("updated_at", { ascending: true })
        .range(from, to) as any),
      30000,
    )) as any;

    if (error) {
      throw error;
    }

    const page = (data ?? []) as Array<Record<string, unknown>>;
    rows.push(...page);

    if (page.length < PULL_PAGE_SIZE) {
      break;
    }

    from += PULL_PAGE_SIZE;
  }

  return rows;
}

async function fetchSaleIdsForWorkspace(
  workspaceId: string,
  since: string,
): Promise<string[]> {
  const saleIds: string[] = [];
  let from = 0;

  while (true) {
    const to = from + PULL_PAGE_SIZE - 1;
    const { data, error } = (await withTimeout(
      supabase
        .from("sales")
        .select("id")
        .eq("workspace_id", workspaceId)
        .gt("updated_at", since)
        .order("updated_at", { ascending: true })
        .range(from, to),
      30000,
    )) as any;

    if (error) {
      throw error;
    }

    const page = (data ?? []) as Array<{ id?: unknown }>;
    saleIds.push(
      ...page
        .map((row) => row.id)
        .filter((id): id is string => typeof id === "string"),
    );

    if (page.length < PULL_PAGE_SIZE) {
      break;
    }

    from += PULL_PAGE_SIZE;
  }

  return saleIds;
}

async function fetchSaleItemsForWorkspace(
  workspaceId: string,
  since: string,
): Promise<Array<Record<string, unknown>>> {
  const saleIds = await fetchSaleIdsForWorkspace(workspaceId, since);
  const rows: Array<Record<string, unknown>> = [];

  for (
    let index = 0;
    index < saleIds.length;
    index += SALE_ITEM_PARENT_BATCH_SIZE
  ) {
    const saleIdBatch = saleIds.slice(index, index + SALE_ITEM_PARENT_BATCH_SIZE);
    let from = 0;

    while (true) {
      const to = from + PULL_PAGE_SIZE - 1;
      const { data, error } = (await withTimeout(
        supabase
          .from("sale_items")
          .select("*")
          .in("sale_id", saleIdBatch)
          .order("id", { ascending: true })
          .range(from, to),
        30000,
      )) as any;

      if (error) {
        throw error;
      }

      const page = (data ?? []) as Array<Record<string, unknown>>;
      rows.push(...page);

      if (page.length < PULL_PAGE_SIZE) {
        break;
      }

      from += PULL_PAGE_SIZE;
    }
  }

  return rows;
}

export function shouldApplyRemoteItem(
  table: (typeof SYNC_PULL_TABLES)[number],
  localItem: unknown,
  remoteData: Record<string, unknown>,
) {
  if (!localItem) {
    return true;
  }

  // The local mutation is the source of truth until it has completed. This
  // prevents a failed push (including a schema mismatch) from being followed
  // by a pull that replaces the local record with an older server snapshot.
  const localSyncStatus = (localItem as { syncStatus?: unknown }).syncStatus;
  if (localSyncStatus === "pending" || localSyncStatus === "conflict") {
    return false;
  }

  if (
    (table === "price_books" || table === "price_book_items") &&
    (localItem as { syncStatus?: unknown }).syncStatus === "pending"
  ) {
    return false;
  }

  if (TABLES_WITHOUT_VERSION.has(table)) {
    return true;
  }

  const localVersion = Number((localItem as any).version ?? 0);
  const remoteVersion = Number((remoteData as any).version ?? 0);
  if (localVersion !== remoteVersion) {
    return localVersion < remoteVersion;
  }

  const localUpdatedAt = Date.parse(String((localItem as any).updatedAt ?? ""));
  const remoteUpdatedAt = Date.parse(String((remoteData as any).updatedAt ?? ""));
  return Number.isFinite(remoteUpdatedAt) &&
    (!Number.isFinite(localUpdatedAt) || remoteUpdatedAt > localUpdatedAt);
}

function removeRetiredPartnerFields(
  table: string,
  record: Record<string, unknown>,
): Record<string, unknown> {
  if (table !== "business_partners" && table !== "customers" && table !== "suppliers") {
    return record;
  }

  const { email: _email, country: _country, ...retained } = record;
  return retained;
}

async function persistRemoteRowsInBatches(
  table: (typeof SYNC_PULL_TABLES)[number],
  dbTable: any,
  remoteItems: Array<Record<string, unknown>>,
  onProgress?: (completed: number, total: number) => void,
): Promise<number> {
  let applied = 0;

  for (let index = 0; index < remoteItems.length; index += PULL_WRITE_BATCH_SIZE) {
    const chunk = remoteItems.slice(index, index + PULL_WRITE_BATCH_SIZE);
    const ids = chunk.map((item) => item.id);
    const localItems = typeof dbTable.bulkGet === "function"
      ? await dbTable.bulkGet(ids)
      : await Promise.all(ids.map((id) => dbTable.get(id)));
    const syncedAt = new Date().toISOString();
    const rowsToWrite: Array<Record<string, unknown>> = [];

    chunk.forEach((remoteItem, chunkIndex) => {
      const remoteData = removeRetiredPartnerFields(
        table,
        toCamelCase(remoteItem) as Record<string, unknown>,
      );
      if (!shouldApplyRemoteItem(table, localItems[chunkIndex], remoteData)) {
        return;
      }
      rowsToWrite.push({
        ...remoteData,
        syncStatus: "synced",
        lastSyncedAt: syncedAt,
      });
    });

    if (rowsToWrite.length > 0) {
      if (typeof dbTable.bulkPut === "function") {
        await dbTable.bulkPut(rowsToWrite);
      } else {
        for (const row of rowsToWrite) await dbTable.put(row);
      }
      applied += rowsToWrite.length;
    }

    onProgress?.(
      Math.min(index + chunk.length, remoteItems.length),
      remoteItems.length,
    );
  }

  return applied;
}

// Process offline mutation queue
export async function processMutationQueue(
  _userId: string,
  onProgress?: (completed: number, total: number) => void,
  workspaceId?: string,
): Promise<{ success: number; failed: number; errors: string[] }> {
  if (!isSupabaseConfigured) {
    return { success: 0, failed: 1, errors: ["Supabase not configured"] };
  }

  const mutationGroups = await Promise.all(
    PROCESSABLE_MUTATION_STATUSES.map((status) =>
      db.offline_mutations.where("status").equals(status).sortBy("createdAt"),
    ),
  );
  const failedRetriableMutations = await db.offline_mutations
    .where("status")
    .equals("failed")
    .filter(
      (mutation) =>
        isSaleCreateMutation(mutation) ||
        isStockAdjustmentMutation(mutation) ||
        isRetriableSaleReturnMutation(mutation) ||
        isRecoverableProductSkuKeyMutation(mutation) ||
        isRecoverablePriceBookMutation(mutation) ||
        isRecoverableCashierShiftTerminalReplayMutation(mutation) ||
        mutation.entityType === "loan_commands" ||
        mutation.entityType === "order_cancellation_commands",
    )
    .sortBy("createdAt");
  const mutations = mutationGroups
    .flat()
    .concat(failedRetriableMutations)
    .filter((mutation) => (
      !isRetiredEntityType(mutation.entityType)
      && (!workspaceId || mutation.workspaceId === workspaceId)
    ))
    .sort((left, right) =>
      String(left.createdAt).localeCompare(String(right.createdAt)),
    );
  // Snapshot-style inventory and batch mutations are never rewritten or
  // replayed. They are quarantined below because their original pre-movement
  // state cannot be proven after another device has changed stock.
  const orderedMutations = orderMutationsForSync(mutations);

  let completedCount = 0;
  const reportCompleted = () => {
    completedCount++;
    onProgress?.(completedCount, orderedMutations.length);
  };

  onProgress?.(0, orderedMutations.length);

  console.log(
    `[Sync] processMutationQueue: Found ${orderedMutations.length} pending mutations`,
  );

  let successCount = 0;
  let failedCount = 0;
  const errors: string[] = [];
  const failedPriceBookIds = new Set<string>();
  const integrityBlockedEntities = new Map<string, string>();
  const deferredCommissionReconciliations: typeof orderedMutations = [];
  const touchedCommissionOrders = new Map<string, {
    workspaceId: string;
    orderId: string;
    orderReturnId: string | null;
  }>();

  for (const mutation of orderedMutations) {
    if (mutation.entityType === 'stock_operations') {
      const operation = mutation.payload as unknown as OfflineStockOperation;
      if (operation.actorId !== _userId || (getActiveBusinessWorkspaceId() && operation.workspaceId !== getActiveBusinessWorkspaceId())
        || (mutation.nextAttemptAt && Date.parse(mutation.nextAttemptAt)>Date.now())) { reportCompleted(); continue; }

      const dependencies = await db.offline_mutations.bulkGet(operation.dependencies);
      if (dependencies.some(row => !row || row.status !== 'synced')) {
        reportCompleted();
        continue;
      }
      const leaseId = generateId();
      const claimed = await db.transaction('rw', db.offline_mutations, async () => {
        const current = await db.offline_mutations.get(mutation.id);
        const claimableStatus = current?.status === 'pending' || current?.status === 'syncing';
        if (!current || current.stockCancelRequested || !claimableStatus
          || (current.status === 'syncing' && Date.parse(current.syncLeaseUntil ?? '') > Date.now())) return false;
        await db.offline_mutations.update(mutation.id, { status: 'syncing', error: undefined, syncLeaseId: leaseId,
          syncLeaseUntil: new Date(Date.now()+60_000).toISOString() });
        return true;
      });
      if (!claimed) { reportCompleted(); continue; }
      try {
        await replayOfflineStockOperation(operation);
        successCount++;
      } catch (error) {
        const code = String((error as { code?: string }).code ?? '');
        const errorMessage = String((error as { message?: string }).message ?? '');
        const conflict = code === '40001' || errorMessage.includes('offline_stock_count_changed');
        const transient = isRetriableWebRequestError(error) || ['40P01','55P03','57014'].includes(code);
        const message = transient ? i18n.t('inventory.offline.retryPending')
          : i18n.t(conflict ? 'inventory.offline.conflict' : 'inventory.offline.rejected');
        const current = await db.offline_mutations.get(mutation.id);
        if (!current || current.status === 'synced' || current.syncLeaseId !== leaseId) { reportCompleted(); continue; }
        const attempts = (current.attempts ?? 0)+1;
        await db.offline_mutations.update(mutation.id, { status: transient ? 'pending' : 'failed', error: message,
          attempts, syncLeaseId: undefined, syncLeaseUntil: undefined,
          nextAttemptAt: transient ? new Date(Date.now()+Math.min(300_000,1000*2**Math.min(9,attempts))).toISOString() : undefined });
        if (!transient) {
          await db.transaction('rw', db.tables, async () => {
            for (const effect of operation.effects) {
              if (effect.after) await db.table(effect.table).update(effect.id, { syncStatus: 'conflict' });
            }
          });
        }
        failedCount++;
        errors.push(message);
      }
      reportCompleted();
      continue;
    }
    if (mutation.entityType === "inventory" || mutation.entityType === "stock_batches") {
      const quarantineMessage = i18n.t("inventory.errors.legacyMutationQuarantined");
      await db.offline_mutations.update(mutation.id, {
        status: "failed",
        error: quarantineMessage,
      });
      const table = (db as any)[mutation.entityType];
      if (table) {
        await table.update(mutation.entityId, { syncStatus: "conflict" });
      }
      failedCount++;
      errors.push(quarantineMessage);
      reportCompleted();
      continue;
    }

    // The duplicate detector was retired. A prior version may have queued
    // suggestions while offline, so retire those local-only mutations without
    // contacting the removed CRM endpoint.
    if (mutation.entityType === "business_partner_merge_candidates") {
      await db.offline_mutations.update(mutation.id, {
        status: "synced",
        error: undefined,
      });
      successCount++;
      reportCompleted();
      continue;
    }
    // Reconcile only after every order/return/assignment/plan mutation in this
    // batch has committed. Offline entity compaction then converges directly
    // to the final server state without replaying stale ledger snapshots.
    if (mutation.entityType === "sales_agent_commission_reconciliation") {
      deferredCommissionReconciliations.push(mutation);
      continue;
    }
    if (
      mutation.entityType === "agent_commission_entries"
      && (
        mutation.payload.kind === "accrual"
        || mutation.payload.kind === "reversal"
        || (
          mutation.payload.kind === "adjustment"
          && Boolean(mutation.payload.relatedEntryId ?? mutation.payload.related_entry_id)
        )
      )
    ) {
      const orderId = mutation.payload.orderId ?? mutation.payload.order_id;
      if (typeof orderId === "string" && orderId) {
        touchedCommissionOrders.set(`${mutation.workspaceId}:${orderId}`, {
          workspaceId: mutation.workspaceId,
          orderId,
          orderReturnId: typeof (mutation.payload.orderReturnId ?? mutation.payload.order_return_id) === "string"
            ? String(mutation.payload.orderReturnId ?? mutation.payload.order_return_id)
            : null,
        });
      }
      await db.offline_mutations.update(mutation.id, { status: "synced", error: undefined });
      const legacyEntryTable = (db as any).agent_commission_entries;
      if (legacyEntryTable) await legacyEntryTable.delete(mutation.entityId);
      successCount++;
      reportCompleted();
      continue;
    }
    const mutationKey = mutationEntityKey(
      mutation.workspaceId,
      mutation.entityType,
      mutation.entityId,
    );
    const priorIntegrityIssue = integrityBlockedEntities.get(mutationKey);
    if (priorIntegrityIssue) {
      await db.offline_mutations.update(mutation.id, {
        status: "failed",
        error: `${priorIntegrityIssue} This later change was blocked to preserve record order.`,
      });
      failedCount++;
      reportCompleted();
      continue;
    }

    if (mutation.entityType === "product_uoms" && mutation.operation !== "delete") {
      const productId = payloadReference(mutation.payload, "productId", "product_id");
      const productIntegrityIssue = productId
        ? integrityBlockedEntities.get(
          mutationEntityKey(mutation.workspaceId, "products", productId),
        )
        : undefined;
      if (productIntegrityIssue) {
        await db.offline_mutations.update(mutation.id, {
          status: "failed",
          error: productIntegrityIssue,
        });
        await db.product_uoms.update(mutation.entityId, { syncStatus: "conflict" });
        failedCount++;
        errors.push(productIntegrityIssue);
        reportCompleted();
        continue;
      }
    }

    if (mutation.entityType === "price_book_items") {
      const referencedPriceBookId = mutation.payload.priceBookId ?? mutation.payload.price_book_id;
      if (typeof referencedPriceBookId === "string" && failedPriceBookIds.has(referencedPriceBookId)) {
        reportCompleted();
        continue;
      }
    }

    // Mark active attempts, and retry rows that were interrupted while syncing.
    await db.offline_mutations.update(mutation.id, {
      status: "syncing",
      error: undefined,
    });

    try {
      const { entityType, operation, payload, entityId, workspaceId, id } =
        mutation;
      if (entityType === "loan_commands") {
        const action = payload.action;
        const commandPayload = payload.payload;
        if (
          (action !== "create" && action !== "payment" && action !== "reversal" && action !== "order_edit")
          || !commandPayload
          || typeof commandPayload !== "object"
          || Array.isArray(commandPayload)
        ) {
          throw new Error("Loan replay command is invalid");
        }
        const loanPayload = commandPayload as Record<string, unknown>;

        if (action === "order_edit") {
          const { data, error } = await supabase.rpc("update_pending_financed_sales_order", loanPayload);
          if (error) throw error;
          const { persistLoanAggregateRpcResult } = await import("@/local-db/loanTransactions");
          await persistLoanAggregateRpcResult(data);
          await db.offline_mutations.update(id, { status: "synced", error: undefined });
          successCount++;
          reportCompleted();
          continue;
        }

        const rpcName = action === "create"
          ? "create_loan"
          : action === "payment" ? "post_loan_payment" : "reverse_loan_payment";
        const { data, error } = await supabase.rpc(rpcName, {
          p_payload: loanPayload,
        });
        if (error) throw error;
        const { persistLoanAggregateRpcResult } = await import("@/local-db/loanTransactions");
        await persistLoanAggregateRpcResult(data);
        const settlementOperationId = loanPayload.settlement_operation_id;
        const paymentTransactionId = loanPayload.payment_transaction_id;
        if (typeof settlementOperationId === "string" && typeof paymentTransactionId === "string") {
          await linkPaymentTransactionToSettlement(workspaceId, paymentTransactionId, settlementOperationId);
        }
        await db.offline_mutations.update(id, { status: "synced", error: undefined });
        successCount++;
        reportCompleted();
        continue;
      }
      if (entityType === "order_cancellation_commands") {
        const orderType = payload.orderType;
        const orderId = payload.orderId;
        if ((orderType !== "sales" && orderType !== "purchase")
          || orderId !== entityId) {
          throw new Error("Order cancellation replay command is invalid");
        }
        const order = orderType === "sales"
          ? await db.sales_orders.get(orderId)
          : await db.purchase_orders.get(orderId);
        if (!order || order.workspaceId !== workspaceId) {
          throw new Error("Order cancellation is waiting for its local order");
        }
        const prerequisites = await db.offline_mutations
          .where("workspaceId").equals(workspaceId)
          .filter((candidate) => candidate.id !== id
            && candidate.createdAt <= mutation.createdAt
            && candidate.status !== "synced"
            && ((candidate.entityType === (orderType === "sales" ? "sales_orders" : "purchase_orders")
              && candidate.entityId === orderId)
              || (candidate.entityType === "loan_commands"
                && candidate.payload.payload != null
                && typeof candidate.payload.payload === "object"
                && ((candidate.payload.payload as Record<string, unknown>).loan_id
                  ?? (candidate.payload.payload as Record<string, unknown>).p_loan_id) === order.linkedLoanId)))
          .count();
        if (prerequisites > 0) {
          throw new Error("Order cancellation is waiting for earlier order or loan changes to sync");
        }
        const { data, error } = await supabase.rpc("cancel_order_with_financing", {
          p_order_type: orderType,
          p_order_id: orderId,
        });
        if (error) throw error;
        const { persistFinancedOrderCancellation } = await import("@/local-db/orderCancellation");
        await persistFinancedOrderCancellation(
          data, orderType, orderId, workspaceId, order.linkedLoanId,
        );
        await db.offline_mutations.update(id, { status: "synced", error: undefined });
        successCount++;
        reportCompleted();
        continue;
      }

      const tableName = getTableName(entityType);
      const client = getSupabaseClientForTable(tableName);
      const remoteTableName = getSupabaseRemoteTableName(tableName);
      const partnerSyncWriteRpc = getPartnerSyncWriteRpc(entityType);
      let syncedEntityId = entityId;
      let entityHandledInline = false;
      const shouldHardDelete =
        operation === "delete" &&
        (entityType === "loans" || entityType === "payment_account_member_restrictions" || payload.hardDelete === true);

      if (entityType === "loans" && operation === "delete") {
        const loan = await db.loans.get(entityId);
        const { data: remoteLoan, error: remoteLoanError } = await client
          .from(remoteTableName)
          .select("source,order_id")
          .eq("id", entityId)
          .maybeSingle();
        if (remoteLoanError) throw remoteLoanError;
        if (loan?.source === "order" || remoteLoan?.source === "order") {
          throw new Error("Order-linked loans must be cancelled with their order transaction");
        }
      }

      // Prepare only fields Atlas has deliberately classified as remote-safe.
      // Unknown fields are intentionally not removed: a server rejection must
      // remain visible so that business data cannot be lost silently.
      const dbPayload = prepareRemoteMutationPayload(entityType, payload);
      const queuedExpectedVersion = Number(payload.expectedVersion ?? payload.expected_version);
      // Ensure workspace scope is present for workspace-bound rows.
      if (
        entityType !== "workspaces" &&
        entityType !== "workspace_branches" &&
        dbPayload.workspace_id === undefined
      ) {
        dbPayload.workspace_id = workspaceId;
      }
      if (
        entityType === "products"
        && operation !== "delete"
        && workspaceId
      ) {
        const localProduct = await db.products.get(entityId);
        if (!localProduct || localProduct.workspaceId !== workspaceId) {
          throw new Error("Queued product does not belong to its recorded workspace");
        }

        // The queue payload may have been captured by an older client or
        // before this product's workspace context was corrected. Rebuild the
        // RLS-relevant fields from the local row whose workspace we just
        // verified, rather than trusting stale queued values.
        dbPayload.workspace_id = localProduct.workspaceId;
        dbPayload.is_service = localProduct.isService === true;
        dbPayload.created_by = localProduct.createdBy ?? null;
      }

      if (partnerSyncWriteRpc) {
        const { error } = await client.rpc(partnerSyncWriteRpc, {
          p_operation: operation === "delete" ? "soft_delete" : "upsert",
          p_entity_id: entityId,
          p_workspace_id: workspaceId,
          p_payload: dbPayload,
        });
        if (error) throw error;
      } else if (operation === "create" || operation === "update") {
        if (isDiscountEntity(entityType)) {
          let remoteDiscount: Record<string, unknown> | null = null;
          if (operation === "create") {
            const { data, error } = await client
              .from(remoteTableName)
              .insert(dbPayload)
              .select("*")
              .maybeSingle();
            if (error) {
              if ((error as { code?: unknown }).code !== "23505") throw error;
              const { data: existing, error: lookupError } = await client
                .from(remoteTableName)
                .select("*")
                .eq("id", entityId)
                .eq("workspace_id", workspaceId)
                .maybeSingle();
              if (lookupError) throw lookupError;
              if (
                !existing
                || Number(existing.version) !== Number(dbPayload.version)
                || !discountRemoteValuesMatch(existing as Record<string, unknown>, dbPayload)
              ) {
                throwDiscountVersionConflict();
              }
              remoteDiscount = existing as Record<string, unknown>;
            } else {
              remoteDiscount = data as Record<string, unknown> | null;
            }
          } else {
            const expectedVersion = Number.isSafeInteger(queuedExpectedVersion)
              ? queuedExpectedVersion
              : Number(dbPayload.version) - 1;
            if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
              throwDiscountVersionConflict();
            }
            const { data, error } = await client
              .from(remoteTableName)
              .update(dbPayload)
              .eq("id", entityId)
              .eq("workspace_id", workspaceId)
              .eq("version", expectedVersion)
              .select("*")
              .maybeSingle();
            if (error) throw error;
            if (data) {
              remoteDiscount = data as Record<string, unknown>;
            } else {
              // A prior attempt may have committed before its response was
              // lost. Treat that exact accepted version as success; every
              // other mismatch remains a durable conflict.
              const { data: existing, error: lookupError } = await client
                .from(remoteTableName)
                .select("*")
                .eq("id", entityId)
                .eq("workspace_id", workspaceId)
                .maybeSingle();
              if (lookupError) throw lookupError;
              if (
                !existing
                || Number(existing.version) !== Number(dbPayload.version)
                || !discountRemoteValuesMatch(existing as Record<string, unknown>, dbPayload)
              ) {
                throwDiscountVersionConflict();
              }
              remoteDiscount = existing as Record<string, unknown>;
            }
          }
          if (!remoteDiscount) throw new Error("Discount write returned no row");
          await persistSyncedDiscount(entityType, entityId, workspaceId, remoteDiscount);
          entityHandledInline = true;
        } else if (entityType === "sales") {
          const rpcAction =
            typeof dbPayload.__rpc_action === "string"
              ? String(dbPayload.__rpc_action)
              : null;
          delete dbPayload.__rpc_action;

          if (operation === "create") {
            const { data: serverResult, error } = await supabase.rpc(
              "complete_sale",
              { payload: dbPayload },
            );

            let result = serverResult as Record<string, unknown> | null;
            if (error) {
              const recoveredResult = await fetchSaleCreateResult(entityId).catch(
                () => null,
              );
              if (!recoveredResult) {
                throw error;
              }
              result = recoveredResult;
            }

            if (!getSaleSequenceId(result)) {
              const fetchedResult = await fetchSaleCreateResult(entityId);
              if (fetchedResult) {
                result = {
                  ...(result ?? {}),
                  ...fetchedResult,
                };
              }
            }

            const sequenceId = getSaleSequenceId(result);
            if (!sequenceId) {
              throw new Error(
                "Sale synced but Supabase did not return a sequence ID.",
              );
            }

            const syncedAt = new Date().toISOString();
            const formattedInvoiceId = `#${String(sequenceId).padStart(5, "0")}`;
            const saleReviewUpdate = getSaleReviewUpdate(result);

            await db.sales.update(entityId, {
              sequenceId,
              ...saleReviewUpdate,
              syncStatus: "synced",
              lastSyncedAt: syncedAt,
            });
            await db.invoices.update(entityId, {
              sequenceId,
              invoiceid: formattedInvoiceId,
              syncStatus: "synced",
              lastSyncedAt: syncedAt,
            });
            entityHandledInline = true;
          } else if (rpcAction === "process_sale_return") {
            const { error } = await supabase.rpc("process_sale_return", {
              p_return_id: dbPayload.p_return_id,
              p_sale_id: dbPayload.p_sale_id,
              p_items: dbPayload.p_items,
              p_return_reason: dbPayload.p_return_reason,
              p_refund_method: dbPayload.p_refund_method,
            });
            if (error) throw error;

            const returnId =
              typeof dbPayload.p_return_id === "string"
                ? dbPayload.p_return_id
                : null;
            if (returnId) {
              const syncedAt = new Date().toISOString();
              await db.sale_returns.update(returnId, {
                syncStatus: "synced",
                lastSyncedAt: syncedAt,
              });
              await db.sale_return_items
                .where("returnId")
                .equals(returnId)
                .modify({
                  syncStatus: "synced",
                  lastSyncedAt: syncedAt,
                });
            }
          } else if (rpcAction === "process_sale_product_exchange") {
            const { error } = await supabase.rpc("process_sale_product_exchange", {
              p_exchange_id: dbPayload.p_exchange_id,
              p_return_id: dbPayload.p_return_id,
              p_sale_id: dbPayload.p_sale_id,
              p_return_sale_item_id: dbPayload.p_return_sale_item_id,
              p_return_quantity: dbPayload.p_return_quantity,
              p_replacement_product_id: dbPayload.p_replacement_product_id,
              p_replacement_storage_id: dbPayload.p_replacement_storage_id,
              p_replacement_quantity: dbPayload.p_replacement_quantity,
              p_replacement_unit_amount: dbPayload.p_replacement_unit_amount,
              p_settlement_method: dbPayload.p_settlement_method,
              p_note: dbPayload.p_note,
              p_return_reason: dbPayload.p_return_reason,
            });
            if (error) throw error;

            const exchangeId = typeof dbPayload.p_exchange_id === "string"
              ? dbPayload.p_exchange_id
              : null;
            if (exchangeId) {
              const syncedAt = new Date().toISOString();
              await db.sale_product_exchanges.update(exchangeId, {
                syncStatus: "synced",
                lastSyncedAt: syncedAt,
              });
            }
          } else if (rpcAction === "return_sale_items") {
            const { error } = await supabase.rpc("return_sale_items", {
              p_sale_item_ids: dbPayload.p_sale_item_ids,
              p_return_quantities: dbPayload.p_return_quantities,
              p_return_reason: dbPayload.p_return_reason,
            });
            if (error) throw error;
          } else if (rpcAction === "return_whole_sale") {
            const { error } = await supabase.rpc("return_whole_sale", {
              p_sale_id: dbPayload.p_sale_id,
              p_return_reason: dbPayload.p_return_reason,
            });
            if (error) throw error;
          } else {
            const { error } = await client
              .from(remoteTableName)
              .update(dbPayload)
              .eq("id", entityId);
            if (error) throw error;
          }
        } else if (entityType === "inventory_transactions") {
          if (dbPayload.transaction_type !== "stock_adjustment") {
            throw new Error("Only stock adjustments may sync to the cloud inventory ledger");
          }

          const { data: adjustmentResult, error } = await client.rpc(
            "apply_stock_adjustment",
            { p_transaction: dbPayload },
          );
          if (error) throw error;

          const remoteTransaction = (
            adjustmentResult as { transaction?: Record<string, unknown> } | null
          )?.transaction;
          if (!remoteTransaction) {
            throw new Error("Stock adjustment RPC returned no transaction");
          }

          const syncedAt = new Date().toISOString();
          await db.inventory_transactions.put({
            ...toCamelCase(remoteTransaction),
            syncStatus: "synced",
            lastSyncedAt: syncedAt,
          } as never);
          entityHandledInline = true;
        } else if (
          entityType === "workspaces" ||
          entityType === "workspace_branches"
        ) {
          // Remove workspace_id from payload for workspace table update itself
          delete dbPayload.workspace_id;
          delete dbPayload.user_id;
          const { error } = await client
            .from(remoteTableName)
            .update(dbPayload)
            .eq("id", entityId);
          if (error) throw error;
        } else if (entityType === "agent_commission_entries") {
          if (operation !== "create") {
            throw new Error("Commission ledger entries are immutable and cannot be updated");
          }

          // The database enforces that a payout cannot exceed the commission
          // currently earned for its order. Accruals are derived by the
          // reconciliation RPC rather than uploaded as ledger rows, so make
          // that derivation current immediately before the payout insert. This
          // also covers offline payouts whose queued reconciliation mutation
          // is deliberately processed at the end of this batch.
          if (dbPayload.kind === "payout") {
            const payoutOrderId = dbPayload.order_id;
            if (typeof payoutOrderId !== "string" || !payoutOrderId) {
              throw new Error("Commission payout is missing its sales order reference");
            }
            const { error: reconciliationError } = await supabase.rpc(
              "reconcile_sales_agent_commission",
              {
                p_order_id: payoutOrderId,
                p_order_return_id: null,
              },
            );
            if (reconciliationError) throw reconciliationError;
          }

          const { error } = await client.from(remoteTableName).insert(dbPayload);
          if (error) {
            const { data: existingEntry, error: lookupError } = await client
              .from(remoteTableName)
              .select("id")
              .eq("id", entityId)
              .maybeSingle();
            if (lookupError || !isExistingCommissionEntryRetry(
              error as { code?: unknown },
              (existingEntry as { id?: unknown } | null)?.id,
              entityId,
            )) {
              throw error;
            }
          }
        } else if (entityType === "price_book_items") {
          const priceBookId = dbPayload.price_book_id;
          const productId = dbPayload.product_id;
          if (typeof priceBookId !== "string" || typeof productId !== "string") {
            throw new Error("Price Book item is missing its Price Book or product reference");
          }

          const { data: remoteExistingPriceBookItem, error: lookupError } = await client
            .from(remoteTableName)
            .select("*")
            .eq("price_book_id", priceBookId)
            .eq("product_id", productId)
            .maybeSingle();
          if (lookupError) throw lookupError;

          if (remoteExistingPriceBookItem) {
            const remoteExisting = remoteExistingPriceBookItem as Record<string, unknown>;
            dbPayload.id = remoteExisting.id;
            dbPayload.created_at = remoteExisting.created_at;
            dbPayload.created_by = remoteExisting.created_by;
            const remoteVersion = Number(remoteExisting.version ?? 0);
            const localVersion = Number(dbPayload.version ?? 0);
            dbPayload.version = Math.max(localVersion, remoteVersion + 1);
          }

          const { data: remotePriceBookItem, error } = await client
            .from(remoteTableName)
            .upsert(dbPayload, {
              onConflict: "price_book_id,product_id",
            })
            .select("*")
            .single();

          if (error) throw error;

          const syncedAt = new Date().toISOString();
          const localPriceBookItem = toCamelCase(
            remotePriceBookItem as Record<string, unknown>,
          ) as Record<string, unknown>;
          localPriceBookItem.syncStatus = "synced";
          localPriceBookItem.lastSyncedAt = syncedAt;
          syncedEntityId = String(localPriceBookItem.id);

          if (syncedEntityId !== entityId) {
            await rekeyPriceBookItemReferences(entityId, syncedEntityId);
            await db.price_book_items.delete(entityId);
          }

          await db.price_book_items.put(localPriceBookItem as never);
          entityHandledInline = true;
        } else if (
          entityType === "sales_orders" ||
          entityType === "purchase_orders"
        ) {
          const { data: remoteOrders, error } = await client
            .from(remoteTableName)
            .upsert(dbPayload)
            .select("id, order_number");

          if (error) throw error;

          const remoteOrder = Array.isArray(remoteOrders)
            ? remoteOrders.find(
              (row) =>
                row &&
                typeof row === "object" &&
                (row as { id?: unknown }).id === entityId,
            ) as { order_number?: unknown } | undefined
            : undefined;
          const orderNumber = remoteOrder?.order_number;

          if (typeof orderNumber === "string" && orderNumber.length > 0) {
            const syncedAt = new Date().toISOString();
            const localOrderTable = (db as any)[entityType];
            await localOrderTable.update(entityId, {
              orderNumber,
              syncStatus: "synced",
              lastSyncedAt: syncedAt,
            });
            const { synchronizeOrderPaymentReferences } = await import("@/local-db/payments");
            const updatedPayments = await synchronizeOrderPaymentReferences(
              workspaceId,
              entityType === "sales_orders" ? "sales" : "purchase",
              entityId,
              orderNumber,
              { deferRemoteSync: true },
            );
            const updatedPaymentsById = new Map(
              (updatedPayments ?? []).map((payment) => [payment.id, payment]),
            );
            for (const queuedMutation of orderedMutations) {
              if (
                queuedMutation.entityType !== "payment_transactions"
                || queuedMutation.workspaceId !== workspaceId
              ) {
                continue;
              }
              const payment = updatedPaymentsById.get(queuedMutation.entityId);
              if (!payment) continue;
              queuedMutation.payload = {
                ...queuedMutation.payload,
                referenceLabel: payment.referenceLabel,
                updatedAt: payment.updatedAt,
                version: payment.version,
                syncStatus: payment.syncStatus,
                lastSyncedAt: payment.lastSyncedAt,
              };
            }
            entityHandledInline = true;
          }
        } else if (entityType === "travel_bookings") {
          const { data: remoteBookings, error } = await client
            .from(remoteTableName)
            .upsert(dbPayload)
            .select("id, booking_number");

          if (error) throw error;

          const remoteBooking = Array.isArray(remoteBookings)
            ? remoteBookings.find(
              (row) =>
                row &&
                typeof row === "object" &&
                (row as { id?: unknown }).id === entityId,
            ) as { booking_number?: unknown } | undefined
            : undefined;
          const bookingNumber = remoteBooking?.booking_number;

          if (typeof bookingNumber === "string" && bookingNumber.length > 0) {
            const syncedAt = new Date().toISOString();
            await db.travel_bookings.update(entityId, {
              bookingNumber,
              syncStatus: "synced",
              lastSyncedAt: syncedAt,
            });
            entityHandledInline = true;
          }
        } else if (entityType === "sales_order_agent_assignments") {
          const { error } = await client.from(remoteTableName).upsert(dbPayload);
          if (!error) {
            // Normal assignment insert/update completed.
          } else if (
            (error as { code?: unknown }).code === "23505"
            && isDerivedSalesOrderAssignment(dbPayload)
          ) {
            const orderId = dbPayload.order_id;
            const agentId = dbPayload.agent_id;
            if (typeof orderId !== "string" || typeof agentId !== "string") {
              throw error;
            }

            // Multiple clients can enqueue the same derived beneficiary.
            // An existing active row for that order and agent means the
            // desired server state already exists, so retain the authoritative
            // row and remove only the duplicate local record.
            const { data: existingAssignment, error: lookupError } = await client
              .from(remoteTableName)
              .select("*")
              .eq("workspace_id", workspaceId)
              .eq("order_id", orderId)
              .eq("agent_id", agentId)
              .eq("is_deleted", false)
              .is("unassigned_at", null)
              .maybeSingle();
            if (lookupError || !existingAssignment) throw error;

            const syncedAt = new Date().toISOString();
            const localAssignment = toCamelCase(
              existingAssignment as Record<string, unknown>,
            );
            await db.sales_order_agent_assignments.delete(entityId);
            await db.sales_order_agent_assignments.put({
              ...localAssignment,
              syncStatus: "synced",
              lastSyncedAt: syncedAt,
            } as never);
            entityHandledInline = true;
          } else {
            throw error;
          }
        } else if (entityType === "garden_jobs" && operation === "update") {
          const { data, error } = await client
            .from(remoteTableName)
            .update(dbPayload)
            .eq("id", entityId)
            .eq("workspace_id", workspaceId)
            .select("id")
            .maybeSingle();
          if (error) throw error;
          if (!data) throw new Error("Garden job update was not applied.");
        } else if (entityType === "product_uoms") {
          // Product inserts create or refresh their base UoM in a database
          // trigger. Resolve queued UoM writes by the product/unit identity so
          // that retry updates that row instead of colliding with its server
          // generated ID.
          const { error } = await client
            .from(remoteTableName)
            .upsert(dbPayload, { onConflict: "product_id,unit_ref" });
          if (error) throw error;
        } else {
          const { error } = await client.from(remoteTableName).upsert(dbPayload);
          if (error) throw error;
        }
      } else if (operation === "delete") {
        if (isDiscountEntity(entityType)) {
          const expectedVersion = Number.isSafeInteger(queuedExpectedVersion)
            ? queuedExpectedVersion
            : Number(dbPayload.version) - 1;
          if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
            throwDiscountVersionConflict();
          }
          const { data, error } = await client
            .from(remoteTableName)
            .update(dbPayload)
            .eq("id", entityId)
            .eq("workspace_id", workspaceId)
            .eq("version", expectedVersion)
            .select("*")
            .maybeSingle();
          if (error) throw error;
          let remoteDiscount = data as Record<string, unknown> | null;
          if (!remoteDiscount) {
            const { data: existing, error: lookupError } = await client
              .from(remoteTableName)
              .select("*")
              .eq("id", entityId)
              .eq("workspace_id", workspaceId)
              .maybeSingle();
            if (lookupError) throw lookupError;
            if (
              !existing
              || Number(existing.version) !== Number(dbPayload.version)
              || !discountRemoteValuesMatch(existing as Record<string, unknown>, dbPayload)
            ) {
              throwDiscountVersionConflict();
            }
            remoteDiscount = existing as Record<string, unknown>;
          }
          await persistSyncedDiscount(entityType, entityId, workspaceId, remoteDiscount);
          entityHandledInline = true;
        } else if (shouldHardDelete) {
          const { error } = await client
            .from(remoteTableName)
            .delete()
            .eq("id", entityId);
          if (error) throw error;
        } else {
          const { error } = await client
            .from(remoteTableName)
            .update({ is_deleted: true, updated_at: new Date().toISOString() })
            .eq("id", entityId);
          if (error) throw error;
        }
      }

      // Success: Mark as synced
      await db.offline_mutations.update(id, { status: "synced" }); // Or delete if preferred, but synced is good for history
      if (isPriceBookMutation(mutation)) {
        failedPriceBookIds.delete(entityId);
        const supersededFailures = await db.offline_mutations
          .where("status")
          .equals("failed")
          .filter((candidate) =>
            candidate.id !== id &&
            candidate.entityType === entityType &&
            candidate.entityId === entityId &&
            (
              candidate.createdAt < mutation.createdAt ||
              (candidate.createdAt === mutation.createdAt && candidate.id < id)
            ),
          )
          .primaryKeys();
        if (supersededFailures.length > 0) {
          await db.offline_mutations.bulkUpdate(
            supersededFailures.map((failureId) => ({
              key: failureId,
              changes: { status: "synced" as const, error: undefined },
            })),
          );
        }
      }

      // Also update the actual entity sync status to 'synced'
      const table = (db as any)[entityType];
      if (table) {
        if (shouldHardDelete && entityType === "loans") {
          await db.transaction(
            "rw",
            [db.loans, db.loan_installments, db.loan_payments],
            async () => {
              await db.loans.delete(entityId);
              await db.loan_installments
                .where("loanId")
                .equals(entityId)
                .delete();
              await db.loan_payments.where("loanId").equals(entityId).delete();
            },
          );
        } else if (shouldHardDelete) {
          await table.delete(syncedEntityId);
        } else if (!entityHandledInline) {
          await table.update(syncedEntityId, {
            syncStatus: "synced",
            lastSyncedAt: new Date().toISOString(),
          });
        }
      }

      if (entityType === "product_barcodes" && workspaceId) {
        await syncProductBarcodeCachesForWorkspace(workspaceId);
      }

      if (entityType === "sales_orders") {
        touchedCommissionOrders.set(`${workspaceId}:${entityId}`, {
          workspaceId,
          orderId: entityId,
          orderReturnId: null,
        });
      } else if (entityType === "order_returns" || entityType === "sales_order_agent_assignments") {
        const orderId = payload.orderId ?? payload.order_id;
        if (typeof orderId === "string" && orderId) {
          const key = `${workspaceId}:${orderId}`;
          const previous = touchedCommissionOrders.get(key);
          touchedCommissionOrders.set(key, {
            workspaceId,
            orderId,
            orderReturnId: entityType === "order_returns"
              ? entityId
              : previous?.orderReturnId ?? null,
          });
        }
      }

      if (isDiscountEntity(entityType)) {
        await queryClient.invalidateQueries({ queryKey: queryKeys.discounts.all(workspaceId) });
      }

      successCount++;
      reportCompleted();
    } catch (err: any) {
      console.error(`[Sync] Failed mutation ${mutation.id}:`, err);
      const errorMessage = err.message || "Unknown error";
      const schemaMismatchError = getSchemaMismatchError(
        getTableName(mutation.entityType),
        err,
      );
      const syncIntegrityError = schemaMismatchError ?? getSyncIntegrityError(
        getTableName(mutation.entityType),
        err,
      );
      const storedError = syncIntegrityError ?? errorMessage;
      await db.offline_mutations.update(mutation.id, {
        status: "failed",
        error: storedError,
      });
      if (syncIntegrityError) {
        const table = (db as any)[mutation.entityType];
        if (table) {
          await table.update(mutation.entityId, { syncStatus: "conflict" });
        }
        if (mutation.entityType === "price_books") {
          failedPriceBookIds.add(mutation.entityId);
        }
        integrityBlockedEntities.set(mutationKey, syncIntegrityError);
        errors.push(syncIntegrityError);
        failedCount++;
        reportCompleted();
        continue;
      }
      if (isPriceBookMutation(mutation)) {
        if (mutation.entityType === "price_books") {
          failedPriceBookIds.add(mutation.entityId);
        }
        failedCount++;
        errors.push(errorMessage);
        reportCompleted();
        continue;
      }
      // Stop processing on first error to maintain order integrity
      reportCompleted();
      return { success: successCount, failed: failedCount + 1, errors: [...errors, errorMessage] };
    }
  }

  await runOfflineStockFollowups(_userId);
  const explicitlyReconciledOrderKeys = new Set<string>();
  for (const mutation of deferredCommissionReconciliations) {
    await db.offline_mutations.update(mutation.id, {
      status: "syncing",
      error: undefined,
    });
    try {
      const orderId = mutation.payload.orderId ?? mutation.payload.order_id ?? mutation.entityId;
      const orderReturnId = mutation.payload.orderReturnId ?? mutation.payload.order_return_id ?? null;
      if (typeof orderId !== "string" || !orderId) {
        throw new Error("Commission reconciliation is missing its sales order reference");
      }
      explicitlyReconciledOrderKeys.add(`${mutation.workspaceId}:${orderId}`);
      const { error } = await supabase.rpc("reconcile_sales_agent_commission", {
        p_order_id: orderId,
        p_order_return_id: typeof orderReturnId === "string" ? orderReturnId : null,
      });
      if (error) throw error;
      await db.offline_mutations.update(mutation.id, {
        status: "synced",
        error: undefined,
      });
      successCount++;
      reportCompleted();
    } catch (err: any) {
      const errorMessage = err?.message || "Commission reconciliation failed";
      console.error(`[Sync] Failed commission reconciliation ${mutation.id}:`, err);
      await db.offline_mutations.update(mutation.id, {
        status: "pending",
        error: errorMessage,
      });
      failedCount++;
      errors.push(errorMessage);
      reportCompleted();
    }
  }

  // A safety net for older clients or a crash between the business mutation
  // and queuing its explicit request. This is still deferred until the full
  // batch is committed, and the RPC is state-derived/idempotent.
  for (const touched of touchedCommissionOrders.values()) {
    if (explicitlyReconciledOrderKeys.has(`${touched.workspaceId}:${touched.orderId}`)) continue;
    try {
      const { error } = await supabase.rpc("reconcile_sales_agent_commission", {
        p_order_id: touched.orderId,
        p_order_return_id: touched.orderReturnId,
      });
      if (error) throw error;
    } catch (error) {
      console.error(`[Sync] Deferred commission safety reconciliation failed for ${touched.orderId}:`, error);
    }
  }

  if (successCount > 0) {
    const summarySources = new Set([
      'business_partners',
      'sales_orders',
      'purchase_orders',
      'loans',
      'loan_commands',
      'order_cancellation_commands',
      'installment_sales',
      'payment_transactions',
      'agents'
    ]);
    for (const workspaceId of new Set(orderedMutations.filter(mutation => summarySources.has(mutation.entityType))
      .map(mutation => mutation.workspaceId))) invalidatePartnerSummaries(workspaceId);
  }
  return {
    success: successCount,
    failed: failedCount,
    errors,
  };
}

// Deprecated: Old pushChanges (kept for reference or fallback if needed during transition)
export async function pushChanges(
  _userId: string,
  _workspaceId: string,
): Promise<{ success: number; failed: number }> {
  // Redirect to new logic? Or just leave as legacy.
  // For now, let's leave it but maybe logs warning.
  console.warn("[Sync] pushChanges is deprecated. Use processMutationQueue.");
  return { success: 0, failed: 0 };
}

// Pull changes from Supabase
export async function pullChanges(
  workspaceId: string,
  lastSyncTime: string | null,
  onProgress?: (
    completed: number,
    total: number,
    detail?: SyncProgressDetail,
  ) => void,
): Promise<{ pulled: number; errors: string[] }> {
  if (isLocalWorkspaceMode(workspaceId)) {
    return { pulled: 0, errors: [] };
  }

  if (!isSupabaseConfigured) {
    console.log("[Sync] pullChanges: Supabase not configured");
    return { pulled: 0, errors: ["Supabase is not configured."] };
  }

  const since = lastSyncTime || "1970-01-01T00:00:00Z";
  console.log(
    `[Sync] pullChanges START: Workspace ${workspaceId}, since ${since}`,
  );

  let totalPulled = 0;
  const errors: string[] = [];

  for (
    let batchStart = 0;
    batchStart < SYNC_PULL_TABLES.length;
    batchStart += PULL_FETCH_CONCURRENCY
  ) {
    const tableBatch = SYNC_PULL_TABLES.slice(
      batchStart,
      batchStart + PULL_FETCH_CONCURRENCY,
    );
    const fetchedRows = await Promise.all(
      tableBatch.map(async (table, batchIndex) => {
        try {
          return {
            index: batchStart + batchIndex,
            table,
            data: await fetchPullRows(table, workspaceId, since),
            error: null,
          };
        } catch (error) {
          return {
            index: batchStart + batchIndex,
            table,
            data: null,
            error,
          };
        }
      }),
    );

    for (const { index, table, data, error } of fetchedRows) {
      try {
        if (error) {
          throw error;
        }

        const affectedInventoryProducts = new Set<string>();

        if (data && data.length > 0) {
          console.log(
            `[Sync] pullChanges: Processing ${data.length} items for ${table}`,
          );
          const dbTable = (db as any)[table];

          if (!ROW_WISE_PULL_TABLES.has(table)) {
            totalPulled += await persistRemoteRowsInBatches(
              table,
              dbTable,
              data,
              (completed, total) => onProgress?.(
                index,
                SYNC_PULL_TABLES.length,
                { table, completed, total },
              ),
            );
          } else {
            for (let rowIndex = 0; rowIndex < data.length; rowIndex += 1) {
              const remoteItem = data[rowIndex];
              const localItem = await dbTable.get(remoteItem.id);
              const remoteData = removeRetiredPartnerFields(
                table,
                toCamelCase(remoteItem) as Record<string, unknown>,
              );

              if (table === "price_book_items") {
                const priceBookId = (remoteData as { priceBookId?: unknown }).priceBookId;
                const productId = (remoteData as { productId?: unknown }).productId;
                if (typeof priceBookId === "string" && typeof productId === "string") {
                  const naturalKeyConflict = await db.price_book_items
                    .where("[priceBookId+productId]")
                    .equals([priceBookId, productId])
                    .first();
                  if (naturalKeyConflict && naturalKeyConflict.id !== remoteItem.id) {
                    if (naturalKeyConflict.syncStatus === "pending") {
                      continue;
                    }
                    await db.price_book_items.delete(naturalKeyConflict.id);
                  }
                }
              }

              // Version control: Last Write Wins based on updated_at.
              // Pending local intent remains protected by shouldApplyRemoteItem.

              if (shouldApplyRemoteItem(table, localItem, remoteData)) {
                const localThermalPrinting =
                  table === "workspaces"
                    ? (localItem as any)?.thermal_printing
                    : undefined;
                const workspaceOverrides =
                  table === "workspaces" &&
                  typeof localThermalPrinting === "boolean"
                    ? { thermal_printing: localThermalPrinting }
                    : {};

                await dbTable.put({
                  ...remoteData,
                  ...workspaceOverrides,
                  syncStatus: "synced",
                  lastSyncedAt: new Date().toISOString(),
                });
                if (
                  table === "inventory" &&
                  typeof (remoteData as any).productId === "string"
                ) {
                  affectedInventoryProducts.add((remoteData as any).productId);
                }
                totalPulled++;
              }

              if (
                (rowIndex + 1) % PULL_WRITE_BATCH_SIZE === 0 ||
                rowIndex + 1 === data.length
              ) {
                onProgress?.(
                  index,
                  SYNC_PULL_TABLES.length,
                  { table, completed: rowIndex + 1, total: data.length },
                );
              }
            }
          }

          if (table === "inventory" && affectedInventoryProducts.size > 0) {
            const { evaluateReorderTransferRulesForProduct } =
              await import("@/local-db/reorderTransferRules");
            await Promise.all(
              Array.from(affectedInventoryProducts).map((productId) =>
                syncProductStockSnapshot(
                  productId,
                  new Date().toISOString(),
                  "remote",
                ).then(() =>
                  evaluateReorderTransferRulesForProduct(workspaceId, productId),
                ),
              ),
            );
          }

          if (table === "products" || table === "product_barcodes") {
            await syncProductBarcodeCachesForWorkspace(workspaceId);
          }
        }

      } catch (err: any) {
        const message = err?.message || String(err) || "Unknown error";
        errors.push(`${table}: ${message}`);
        console.error(
          `[Sync] pullChanges: Critical error fetching ${table}:`,
          message,
        );
      }

      onProgress?.(index + 1, SYNC_PULL_TABLES.length);
    }
  }

  console.log(
    `[Sync] pullChanges COMPLETE: Total items pulled: ${totalPulled}`,
  );
  return { pulled: totalPulled, errors };
}

// Full sync - Process queue then pull
export async function fullSync(
  userId: string,
  workspaceId: string,
  lastSyncTime: string | null,
): Promise<SyncResult> {
  if (isLocalWorkspaceMode(workspaceId)) {
    return {
      success: true,
      pushed: 0,
      pulled: 0,
      errors: [],
    };
  }

  console.log(
    `[Sync] fullSync START for User ${userId}, Workspace ${workspaceId}`,
  );

  startSyncProgress();

  try {
    // 1. Process Offline Mutations
    const { success, failed, errors: pushErrors } = await processMutationQueue(
      userId,
      (completed, total) => updateSyncProgress("pushing", completed, total),
      workspaceId,
    );

    // 2. Pull Changes (Force pull to ensure consistency)
    updateSyncProgress("pulling", 0, SYNC_PULL_TABLES.length);
    const { pulled, errors: pullErrors } = await pullChanges(
      workspaceId,
      lastSyncTime,
      (completed, total, detail) => updateSyncProgress("pulling", completed, total, detail),
    );
    const errors = [...pushErrors, ...pullErrors];
    if (pullErrors.length === 0) {
      recordWorkspaceDataFetch(workspaceId, "supabase");
    }

    return {
      success: failed === 0 && pullErrors.length === 0,
      pushed: success,
      pulled,
      errors,
    };
  } finally {
    finishSyncProgress();
  }
}
