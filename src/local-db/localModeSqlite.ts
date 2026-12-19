import { invalidateLocalProductQueries, ensureProductIndexes } from './productSqliteChanges'
import { RETIRED_ENTITY_TYPES } from './retiredEntities'
import { measureStartupWork } from '@/dev/crud-debugger/startup'
import { beginWorkspaceLoadStage } from '@/dev/crud-debugger/workspaceLoadTrace'
import type Dexie from "dexie";
import { invoke } from "@tauri-apps/api/core";

import i18n from "@/i18n/config";
import { isTauri } from "@/lib/platform";
import { isStrictLocalWorkspaceMode, isHybridWorkspaceMode } from "@/workspace/workspaceMode";
import { recordWorkspaceDataFetch } from "@/workspace/workspaceDataFreshness";
import { isAllowedInventoryQuantityTransition } from "./inventoryDeficit";
import { prepareSqliteReservationValidation } from './stockReservationsSqlite';
import { runUsbBackupIfNeeded } from "./usbBackup";
import { normalizeProductSku } from "./productSku";
import type { PaymentTransaction } from "./models";
import { createPwaSqliteConnection, isOpfsSupported, getPwaDbInstance, ensurePwaDatabase, replacePwaDatabaseFile, validateAtlasLocalDatabase, DB_FILENAME as PWA_DB_FILENAME } from "./pwaSqlite";

const LOCAL_MODE_SQLITE_PATH = "sqlite:atlas-local-mode.db";

function createTauriSqliteConnection(database: {
  path: string;
  execute(query: string, bindValues?: unknown[]): Promise<unknown>;
  select<T>(query: string, bindValues?: unknown[]): Promise<T>;
  close(database?: string): Promise<boolean>;
}): SqliteConnection {
  const connection: SqliteConnection = {
    execute: (query, bindValues) => database.execute(query, bindValues),
    select: <T>(query: string, bindValues?: unknown[]) => database.select<T>(query, bindValues),
    transaction: async <T>(task: (connection: SqliteConnection) => Promise<T>) => {
      const transactionId = globalThis.crypto.randomUUID();
      await invoke("begin_local_mode_sqlite_transaction", {
        db: database.path,
        transactionId,
      });

      const transactionConnection: SqliteConnection = {
        execute: (query, values) => invoke("execute_local_mode_sqlite_transaction", {
          transactionId,
          query,
          values: values ?? [],
        }),
        select: <R>(query: string, values?: unknown[]) => invoke<R>(
          "select_local_mode_sqlite_transaction",
          { transactionId, query, values: values ?? [] },
        ),
        transaction: (nestedTask) => nestedTask(transactionConnection),
      };

      try {
        const result = await task(transactionConnection);
        await invoke("commit_local_mode_sqlite_transaction", { transactionId });
        return result;
      } catch (error) {
        await invoke("rollback_local_mode_sqlite_transaction", { transactionId }).catch(() => undefined);
        throw error;
      }
    },
    close: (databasePath) => database.close(databasePath),
  };

  return connection;
}

export const LOCAL_MODE_SQLITE_TABLES = [
  "app_settings",
  'postal_cache',
  "products",
  "product_storage_assignments",
  "product_categories",
  "product_uoms",
  "product_barcodes",
  "price_books",
  "price_book_items",
  "categories",
  "units",
  "unit_relationships",
  "product_unit_conversions",
  "price_book_unit_prices",
  "invoices",
  "invoice_versions",
  "users",
  "service_access_categories",
  "service_access_category_members",
  "service_access_category_services",
  "sales",
  "sales_exchange",
  "sale_items",
  "sale_returns",
  "sale_return_items",
  "sale_product_exchanges",
  "order_returns",
  "order_return_items",
  "workspaces",
  "storages",
  "storage_member_exclusions",
  "inventory",
  "inventory_transactions",
  "inventory_transfer_batches",
  "inventory_transfer_sequences",
  "stock_batches",
  "product_discounts",
  "category_discounts",
  "inventory_transfer_transactions",
  "reorder_transfer_rules",
  "suppliers",
  "customers",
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
  "garden_sites",
  "garden_construction_projects",
  "garden_maintenance_contracts",
  "garden_jobs",
  "garden_job_assignments",
  "garden_job_activity",
  "rental_vehicles",
  "rental_requests",
  "rental_contracts",
  "business_partners",
  "business_partner_groups",
  "business_partner_group_users",
  "business_partner_group_partners",
  "customer_profitability_engagements",
  "customer_profitability_attributions",
  "commerce_operations_records",
  "employees",
  "budget_settings",
  "budget_allocations",
  "expense_categories",
  "expense_series",
  "expense_items",
  "payroll_statuses",
  "dividend_statuses",
  "workspace_contacts",
  "restaurant_table_settings",
  "restaurant_pos_tickets",
  "loans",
  "loan_installments",
  "loan_payments",
  "installment_sales",
  "installment_sale_installments",
  "installment_sale_payments",
  "payment_transactions",
  "partner_settlement_operations",
  "financial_transaction_voids",
  "payment_accounts",
  "payment_account_member_restrictions",
  "capital_pools",
  "payment_account_balances",
  "payment_account_movements",
  "payment_account_transfers",
  "cashier_shifts",
  "cashier_shift_currency_counts",
  "cashier_shift_templates",
  "cashier_shift_assignments",
  "cashier_shift_occurrences",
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
  "profiles",
  "local_account_credentials",
  "workspace_permissions",
  "offline_mutations",
  "manual_entry_templates",
  "manual_entries",
  "beauty3_appointments",
  "beauty3_clients",
  "clinical_appointments",
  "clinical_patients",
  "clinical_attachments",
  "clinical_presets"
] as const;

export type LocalModeSqliteTableName =
  (typeof LOCAL_MODE_SQLITE_TABLES)[number];

const LEGACY_HYBRID_MIRROR_SEED_TABLES = [
  "activity_catalog",
  "activity_transactions",
  "activity_transaction_lines",
  "customer_profitability_engagements",
  "customer_profitability_attributions",
] as const satisfies readonly LocalModeSqliteTableName[];

export interface SqliteConnection {
  execute(query: string, bindValues?: unknown[]): Promise<unknown>;
  select<T>(query: string, bindValues?: unknown[]): Promise<T>;
  transaction?<T>(
    task: (connection: SqliteConnection) => Promise<T>,
  ): Promise<T>;
  close?(database?: string): Promise<boolean>;
}

export type LocalModeSqliteMutation =
  | {
      type: "upsert";
      tableName: LocalModeSqliteTableName;
      row: Record<string, unknown>;
      workspaceId?: string | null;
    }
  | {
      type: "delete";
      tableName: LocalModeSqliteTableName;
      row: Record<string, unknown>;
      workspaceId?: string | null;
    };

export type CheckedLocalModeSqliteMutation = LocalModeSqliteMutation & { expectedVersion?: number | null };

interface StoredEntityRow {
  entity_type: string;
  entity_id: string;
  workspace_id: string | null;
  current_workspace: string | null;
  payload: string;
  updated_at: string | null;
}

function firstTimestamp(...candidates: unknown[]): string | undefined {
  return candidates.find(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate.trim().length > 0,
  );
}

/**
 * Local-mode SQLite stores entity payloads as JSON rather than a per-table
 * schema.  Normalize legacy sale line payloads without assigning the upgrade
 * time, so an old sale keeps the audit time of its parent sale.
 */
function normalizeLegacySaleItemTimestamps(
  item: Record<string, unknown>,
  parentSaleCreatedAt: string | undefined,
  persistedUpdatedAt: string | null,
) {
  const createdAt = firstTimestamp(
    item.createdAt,
    item.created_at,
    parentSaleCreatedAt,
    persistedUpdatedAt,
  );
  if (!createdAt) {
    return false;
  }

  const updatedAt = firstTimestamp(
    item.updatedAt,
    item.updated_at,
    item.returnedAt,
    item.returned_at,
    createdAt,
  );
  if (!updatedAt) {
    return false;
  }

  const changed = item.createdAt !== createdAt || item.updatedAt !== updatedAt;
  if (changed) {
    item.createdAt = createdAt;
    item.updatedAt = updatedAt;
  }
  return changed;
}

/**
 * SQLite keeps JSON payloads from older desktop releases. Promote the former
 * `name` value only while hydrating an old partner record, leaving `name` and
 * `contactName` untouched as historical metadata. Retired email and country
 * fields are removed before the row reaches Dexie.
 */
function normalizeLegacyPartnerPayload(
  tableName: string,
  payload: Record<string, unknown>,
) {
  if (
    tableName !== "business_partners"
    && tableName !== "customers"
    && tableName !== "suppliers"
  ) {
    return false;
  }

  const existingPartnerName = typeof payload.partnerName === "string"
    ? payload.partnerName.trim()
    : "";
  const legacyName = typeof payload.name === "string" ? payload.name.trim() : "";
  const partnerName = existingPartnerName || legacyName || "Unnamed partner";
  const changed = payload.partnerName !== partnerName
    || "email" in payload
    || "country" in payload
    || "staffVisibility" in payload
    || "ownerUserId" in payload
    || "staff_visibility" in payload
    || "owner_user_id" in payload;

  payload.partnerName = partnerName;
  delete payload.email;
  delete payload.country;
  delete payload.staffVisibility;
  delete payload.ownerUserId;
  delete payload.staff_visibility;
  delete payload.owner_user_id;
  return changed;
}

const hydratedWorkspaces = new Set<string>();
const hydrationTasks = new Map<string, Promise<void>>();

function markLocalWorkspaceFetched(workspaceId: string) {
  hydratedWorkspaces.add(workspaceId);
  recordWorkspaceDataFetch(workspaceId, "local");
}

let sqlitePromise: Promise<SqliteConnection | null> | null = null;
let sqliteWriteQueue: Promise<void> = Promise.resolve();
let mirroringPauseDepth = 0;
let testConnectionOverride: SqliteConnection | undefined;
let sqliteMaintenancePromise: Promise<void> | null = null;

export interface HybridProductCacheSnapshot {
  version: 1;
  workspaceId: string;
  syncedAt: string;
  tables: Record<string, Record<string, unknown>[]>;
}

export type HybridProductCacheSyncState = 'synchronizing' | 'out_of_date' | 'up_to_date' | 'failed';

export interface HybridProductCacheRecord {
  workspaceId: string;
  state: HybridProductCacheSyncState;
  lastAttemptAt: string | null;
  syncedAt: string | null;
  snapshot: HybridProductCacheSnapshot | null;
}

// A device can still hold archived Hybrid rows when it opens SQLite for Local mode.
const activeSqliteEntityScope = `NOT EXISTS (
  SELECT 1 FROM local_entities AS workspace
  WHERE workspace.entity_type = 'workspaces'
    AND workspace.entity_id = CASE WHEN local_entities.entity_type = 'workspaces'
      THEN local_entities.entity_id ELSE local_entities.workspace_id END
    AND CASE WHEN json_valid(workspace.payload) THEN COALESCE(
      json_extract(workspace.payload, '$.data_mode'),
      json_extract(workspace.payload, '$.dataMode')
    ) END = 'hybrid'
)`;

async function ensureCurrentWorkspaceColumn(connection: SqliteConnection) {
  const columns = await connection.select<Array<{ name: string }>>(
    "PRAGMA table_info(local_entities)",
  );
  if (!columns.some((column) => column.name === "current_workspace")) {
    await connection.execute(
      "ALTER TABLE local_entities ADD COLUMN current_workspace TEXT",
    );
  }
  await connection.execute(`
    UPDATE local_entities
    SET current_workspace = workspace_id
    WHERE entity_type = 'profiles'
      AND current_workspace IS NULL
      AND ${activeSqliteEntityScope}
  `);
  await connection.execute(`
    CREATE INDEX IF NOT EXISTS idx_local_entities_current_workspace
    ON local_entities (current_workspace)
  `);
}

async function ensureInventoryDeficitTriggers(connection: SqliteConnection) {
  await connection.execute(`CREATE INDEX IF NOT EXISTS local_order_reservation_scope
    ON local_entities(workspace_id, json_extract(payload,'$.status')) WHERE entity_type='sales_orders'`);
  await connection.execute(`CREATE INDEX IF NOT EXISTS local_inventory_reservation_position
    ON local_entities(workspace_id,json_extract(payload,'$.productId'),json_extract(payload,'$.storageId')) WHERE entity_type='inventory'`);
  const localWorkspacePredicate = `EXISTS (
    SELECT 1
    FROM local_entities AS workspace
    WHERE workspace.entity_type = 'workspaces'
      AND workspace.entity_id = NEW.workspace_id
      AND COALESCE(
        json_extract(workspace.payload, '$.dataMode'),
        json_extract(workspace.payload, '$.data_mode')
      ) = 'local'
  )`;
  const invalidNewQuantityPredicate = `(
    COALESCE(json_type(NEW.payload, '$.quantity'), 'missing') NOT IN ('integer', 'real')
    OR CAST(json_extract(NEW.payload, '$.quantity') AS REAL) < 0
  )`;

  await connection.execute(`
    CREATE TRIGGER IF NOT EXISTS local_inventory_prevent_deficit_insert
    BEFORE INSERT ON local_entities
    WHEN NEW.entity_type IN ('inventory', 'products')
      AND ${localWorkspacePredicate}
      AND ${invalidNewQuantityPredicate}
    BEGIN
      SELECT RAISE(ABORT, 'inventory_quantity_deficit');
    END
  `);

  await connection.execute(`
    CREATE TRIGGER IF NOT EXISTS local_inventory_prevent_deficit_update
    BEFORE UPDATE OF payload, workspace_id ON local_entities
    WHEN NEW.entity_type IN ('inventory', 'products')
      AND ${localWorkspacePredicate}
      AND (
        COALESCE(json_type(NEW.payload, '$.quantity'), 'missing') NOT IN ('integer', 'real')
        OR (
          COALESCE(json_type(OLD.payload, '$.quantity'), 'missing') NOT IN ('integer', 'real')
          AND CAST(json_extract(NEW.payload, '$.quantity') AS REAL) < 0
        )
        OR (
          CAST(json_extract(OLD.payload, '$.quantity') AS REAL) >= 0
          AND CAST(json_extract(NEW.payload, '$.quantity') AS REAL) < 0
        )
        OR (
          CAST(json_extract(OLD.payload, '$.quantity') AS REAL) < 0
          AND CAST(json_extract(NEW.payload, '$.quantity') AS REAL)
            < CAST(json_extract(OLD.payload, '$.quantity') AS REAL)
        )
      )
    BEGIN
      SELECT RAISE(ABORT, 'inventory_quantity_deficit');
    END
  `);
}

async function purgeRetiredModuleEntities(connection: SqliteConnection) {
  const rows = await connection.select<StoredEntityRow[]>(`
    SELECT entity_type, entity_id, workspace_id, current_workspace, payload, updated_at
    FROM local_entities
    WHERE entity_type IN (
      'workspaces',
      'business_partners',
      'workspace_permissions',
      'payment_transactions',
      'payment_account_movements',
      'payment_account_balances'
    ) AND ${activeSqliteEntityScope}
  `);
  const timestamp = new Date().toISOString();
  const parsePayload = (row: StoredEntityRow) => {
    try {
      const parsed = JSON.parse(row.payload);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      return null;
    }
  };
  const updatePayload = async (row: StoredEntityRow, payload: Record<string, unknown>) => {
    await connection.execute(
      `
        UPDATE local_entities
        SET payload = $1, updated_at = $2
        WHERE entity_type = $3 AND entity_id = $4
      `,
      [JSON.stringify(payload), timestamp, row.entity_type, row.entity_id],
    );
  };

  const workspaceRows = rows.filter((row) => row.entity_type === 'workspaces');
  for (const row of workspaceRows) {
    const payload = parsePayload(row);
    if (!payload) continue;
    let changed = false;
    if ('travel_agency' in payload) {
      delete payload.travel_agency;
      changed = true;
    }
    for (const field of ['private_staff_customers', 'private_staff_suppliers', 'suppliers_admin_only']) {
      if (field in payload) {
        delete payload[field];
        changed = true;
      }
    }
    if (changed) await updatePayload(row, payload);
  }

  const partnerRows = rows.filter((row) => row.entity_type === 'business_partners');
  for (const row of partnerRows) {
    const payload = parsePayload(row);
    if (!payload) continue;
    const fields = ['staffVisibility', 'ownerUserId', 'staff_visibility', 'owner_user_id'];
    if (!fields.some((field) => field in payload)) continue;
    for (const field of fields) delete payload[field];
    await updatePayload(row, payload);
  }

  const permissionRows = rows.filter((row) => row.entity_type === 'workspace_permissions');
  for (const row of permissionRows) {
    const payload = parsePayload(row);
    if (!payload || (
      payload.module !== 'travelAgency'
      && (typeof payload.key !== 'string' || !payload.key.startsWith('travelAgency.'))
    )) {
      continue;
    }
    await connection.execute(
      'DELETE FROM local_entities WHERE entity_type = $1 AND entity_id = $2',
      [row.entity_type, row.entity_id],
    );
  }

  const paymentRows = rows.filter((row) => row.entity_type === 'payment_transactions');
  const retiredPaymentIds = new Set(
    paymentRows.flatMap((row) => {
      const payload = parsePayload(row);
      return payload?.sourceModule === 'travel_agency'
        || payload?.sourceType === 'travel_agency_sale'
        || payload?.source_module === 'travel_agency'
        || payload?.source_type === 'travel_agency_sale'
        ? [row.entity_id]
        : [];
    }),
  );

  const movementRows = rows.filter((row) => row.entity_type === 'payment_account_movements');
  const retiredMovements = movementRows.flatMap((row) => {
    const payload = parsePayload(row);
    return payload && typeof payload.paymentTransactionId === 'string' && retiredPaymentIds.has(payload.paymentTransactionId)
      ? [{ row, payload }]
      : [];
  });
  const balanceDeltas = new Map<string, number>();
  for (const { payload } of retiredMovements) {
    if (payload.isDeleted) continue;
    if (typeof payload.workspaceId !== 'string' || typeof payload.accountId !== 'string' || typeof payload.currency !== 'string') {
      continue;
    }
    const delta = Number(payload.deltaAmount);
    if (!Number.isFinite(delta)) continue;
    const key = `${payload.workspaceId}:${payload.accountId}:${payload.currency}`;
    balanceDeltas.set(key, (balanceDeltas.get(key) ?? 0) + delta);
  }

  const balanceRows = rows.filter((row) => row.entity_type === 'payment_account_balances');
  for (const row of balanceRows) {
    const payload = parsePayload(row);
    if (!payload || typeof payload.workspaceId !== 'string' || typeof payload.accountId !== 'string' || typeof payload.currency !== 'string') {
      continue;
    }
    const delta = balanceDeltas.get(`${payload.workspaceId}:${payload.accountId}:${payload.currency}`);
    if (!delta) continue;
    const amount = Number(payload.balanceAmount);
    await updatePayload(row, {
      ...payload,
      balanceAmount: (Number.isFinite(amount) ? amount : 0) - delta,
      updatedAt: timestamp,
      version: (Number(payload.version) || 0) + 1,
    });
  }

  for (const { row } of retiredMovements) {
    await connection.execute(
      'DELETE FROM local_entities WHERE entity_type = $1 AND entity_id = $2',
      [row.entity_type, row.entity_id],
    );
  }
  for (const paymentId of retiredPaymentIds) {
    await connection.execute(
      'DELETE FROM local_entities WHERE entity_type = $1 AND entity_id = $2',
      ['payment_transactions', paymentId],
    );
  }
  await connection.execute(
    `DELETE FROM local_entities WHERE entity_type = $1 AND ${activeSqliteEntityScope}`,
    ['travel_agency_sales'],
  );
}

async function purgeRetiredOperationalEntities(connection: SqliteConnection) {
  await connection.execute(
    `UPDATE local_entities SET payload = json_remove(payload, '$.courierDeliveryFee', '$.courier_delivery_fee')
     WHERE entity_type = 'agents' AND ${activeSqliteEntityScope}
       AND (json_type(payload, '$.courierDeliveryFee') IS NOT NULL OR json_type(payload, '$.courier_delivery_fee') IS NOT NULL)`,
  );
  for (const entityType of RETIRED_ENTITY_TYPES) {
    await connection.execute(
      `DELETE FROM local_entities WHERE entity_type = $1 AND ${activeSqliteEntityScope}`,
      [entityType],
    );
    await connection.execute(
      `DELETE FROM local_entities WHERE entity_type IN ('offline_mutations', 'syncQueue')
       AND ${activeSqliteEntityScope} AND json_extract(payload, '$.entityType') = $1`,
      [entityType],
    );
  }
}

async function ensureCashierShiftActiveClaimsTable(
  connection: SqliteConnection,
) {
  await connection.execute(`
    CREATE TABLE IF NOT EXISTS cashier_shift_active_claims (
      workspace_id TEXT NOT NULL,
      cashier_user_id TEXT NOT NULL,
      occurrence_id TEXT NOT NULL,
      PRIMARY KEY (workspace_id, cashier_user_id)
    )
  `);
}

function isSupported() {
  return (
    testConnectionOverride !== undefined ||
    typeof window !== "undefined" &&
    (isTauri() || isOpfsSupported())
  );
}

export function setLocalModeSqliteConnectionForTests(
  connection?: SqliteConnection,
) {
  if (import.meta.env.MODE !== "test") {
    throw new Error("The SQLite test connection can only be set in tests.");
  }
  testConnectionOverride = connection;
  // Replacing the disposable connection represents a process/database restart.
  hydratedWorkspaces.clear();
  sqlitePromise = connection ? Promise.resolve(connection) : null;
  sqliteMaintenancePromise = null;
  sqliteWriteQueue = Promise.resolve();
}

function isMirroredTableName(
  tableName: string,
): tableName is LocalModeSqliteTableName {
  return (LOCAL_MODE_SQLITE_TABLES as readonly string[]).includes(tableName);
}

function isBlobMarker(
  value: unknown,
): value is { __atlasType: "blob"; mimeType: string; data: string } {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { __atlasType?: string }).__atlasType === "blob" &&
    typeof (value as { data?: unknown }).data === "string"
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function arrayBufferToBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  return btoa(binary);
}

function base64ToBlob(base64: string, mimeType: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return new Blob([bytes], { type: mimeType || "application/octet-stream" });
}

async function serializeValue(value: unknown): Promise<unknown> {
  if (value instanceof Blob) {
    return {
      __atlasType: "blob" as const,
      mimeType: value.type,
      data: arrayBufferToBase64(await value.arrayBuffer()),
    };
  }

  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => serializeValue(item)));
  }

  if (isPlainObject(value)) {
    const entries = await Promise.all(
      Object.entries(value).map(
        async ([key, nested]) => [key, await serializeValue(nested)] as const,
      ),
    );

    return Object.fromEntries(entries);
  }

  return value;
}

function deserializeValue(value: unknown): unknown {
  if (isBlobMarker(value)) {
    return base64ToBlob(value.data, value.mimeType);
  }

  if (Array.isArray(value)) {
    return value.map((item) => deserializeValue(item));
  }

  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        deserializeValue(nested),
      ]),
    );
  }

  return value;
}

async function ensureConnection(options: { runLocalModeMaintenance?: boolean } = {}) {
  if (testConnectionOverride) {
    return testConnectionOverride;
  }
  if (!isSupported()) {
    return null;
  }

  if (!sqlitePromise) {
    sqlitePromise = (async () => {
      let connection: SqliteConnection;
      if (isTauri()) {
        const { default: Database } = await import("@tauri-apps/plugin-sql");
        const database = await Database.load(LOCAL_MODE_SQLITE_PATH);
        connection = createTauriSqliteConnection(database);

        await connection.execute("PRAGMA busy_timeout = 5000");
        await connection.execute("PRAGMA journal_mode = WAL");
        await connection.execute(`
                CREATE TABLE IF NOT EXISTS local_entities (
                    entity_type TEXT NOT NULL,
                    entity_id TEXT NOT NULL,
                    workspace_id TEXT,
                    payload TEXT NOT NULL,
                    updated_at TEXT,
                    PRIMARY KEY (entity_type, entity_id)
                )
            `);
        await connection.execute(`
                CREATE INDEX IF NOT EXISTS idx_local_entities_workspace
                ON local_entities (workspace_id)
            `);
        await connection.execute(`
                CREATE INDEX IF NOT EXISTS idx_local_entities_type_workspace
                ON local_entities (entity_type, workspace_id)
            `);
        await ensureCurrentWorkspaceColumn(connection);
      } else {
        connection = createPwaSqliteConnection();
      }
      await connection.execute(`
        CREATE TABLE IF NOT EXISTS hybrid_product_cache_snapshots (
          workspace_id TEXT PRIMARY KEY NOT NULL,
          state TEXT NOT NULL,
          last_attempt_at TEXT,
          synced_at TEXT,
          payload TEXT
        )
      `);
      return connection;
    })().catch((error) => {
      sqlitePromise = null;
      console.error(
        "[LocalModeSQLite] Failed to initialize SQLite connection:",
        error,
      );
      if (isSqliteLockedError(error)) {
        throw error;
      }
      return null;
    });
  }

  const connection = await sqlitePromise;
  if (connection && options.runLocalModeMaintenance !== false) {
    if (!sqliteMaintenancePromise) {
      sqliteMaintenancePromise = (async () => {
        await ensureInventoryDeficitTriggers(connection);
        await ensureProductIndexes(connection);
        await ensureCashierShiftActiveClaimsTable(connection);
        await purgeRetiredModuleEntities(connection);
        await purgeRetiredOperationalEntities(connection);
      })().catch((error) => {
        sqliteMaintenancePromise = null;
        throw error;
      });
    }
    await sqliteMaintenancePromise;
  }
  return connection;
}

export async function getLocalModeSqliteConnection() {
  return ensureConnection();
}

export async function readHybridProductCacheRecord(workspaceId: string): Promise<HybridProductCacheRecord | null> {
  if (!workspaceId || !isHybridWorkspaceMode(workspaceId) || !isSupported()) return null;
  const connection = await ensureConnection({ runLocalModeMaintenance: false });
  if (!connection) return null;
  await connection.execute(`
    CREATE TABLE IF NOT EXISTS hybrid_product_cache_snapshots (
      workspace_id TEXT PRIMARY KEY NOT NULL,
      state TEXT NOT NULL,
      last_attempt_at TEXT,
      synced_at TEXT,
      payload TEXT
    )
  `);
  const rows = await connection.select<Array<{
    workspace_id: string;
    state: string;
    last_attempt_at: string | null;
    synced_at: string | null;
    payload: string | null;
  }>>(
    `SELECT workspace_id, state, last_attempt_at, synced_at, payload
     FROM hybrid_product_cache_snapshots WHERE workspace_id = $1 LIMIT 1`,
    [workspaceId],
  );
  const row = rows[0];
  if (!row) return null;

  let snapshot: HybridProductCacheSnapshot | null = null;
  if (row.payload) {
    try {
      const parsed = deserializeValue(JSON.parse(row.payload)) as HybridProductCacheSnapshot;
      if (parsed?.version === 1 && parsed.workspaceId === workspaceId && parsed.tables && typeof parsed.tables === 'object') {
        snapshot = parsed;
      }
    } catch {
      snapshot = null;
    }
  }

  const allowedStates: HybridProductCacheSyncState[] = ['synchronizing', 'out_of_date', 'up_to_date', 'failed'];
  const state = allowedStates.includes(row.state as HybridProductCacheSyncState)
    ? row.state as HybridProductCacheSyncState
    : 'failed';
  return {
    workspaceId,
    state: state === 'up_to_date' && !snapshot ? 'failed' : state,
    lastAttemptAt: row.last_attempt_at,
    syncedAt: snapshot ? row.synced_at ?? snapshot.syncedAt : null,
    snapshot,
  };
}

export async function updateHybridProductCacheRecord(input: {
  workspaceId: string;
  state: HybridProductCacheSyncState;
  lastAttemptAt: string;
  snapshot?: HybridProductCacheSnapshot;
}) {
  if (!input.workspaceId || !isHybridWorkspaceMode(input.workspaceId)) {
    throw new Error('The offline product cache is available only in Hybrid mode.');
  }
  if (!isSupported()) throw new Error('Local SQLite storage is unavailable.');
  if (input.snapshot && input.snapshot.workspaceId !== input.workspaceId) {
    throw new Error('The product cache belongs to a different workspace.');
  }

  await runProductCacheSqliteTransaction(async (connection) => {
    if (!isHybridWorkspaceMode(input.workspaceId)) {
      throw new Error('The offline product cache is available only in Hybrid mode.');
    }
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS hybrid_product_cache_snapshots (
        workspace_id TEXT PRIMARY KEY NOT NULL,
        state TEXT NOT NULL,
        last_attempt_at TEXT,
        synced_at TEXT,
        payload TEXT
      )
    `);
    const payload = input.snapshot
      ? JSON.stringify(await serializeValue(input.snapshot))
      : null;
    await connection.execute(
      `INSERT INTO hybrid_product_cache_snapshots (workspace_id, state, last_attempt_at, synced_at, payload)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT(workspace_id) DO UPDATE SET
         state = excluded.state,
         last_attempt_at = excluded.last_attempt_at,
         synced_at = COALESCE(excluded.synced_at, hybrid_product_cache_snapshots.synced_at),
         payload = COALESCE(excluded.payload, hybrid_product_cache_snapshots.payload)`,
      [input.workspaceId, input.state, input.lastAttemptAt, input.snapshot?.syncedAt ?? null, payload],
    );
  });
}

/** Audit reads must never initialize, seed, purge, or synchronize SQLite. */
export async function getExistingLocalModeSqliteConnectionForAudit() {
  return testConnectionOverride ?? (sqlitePromise ? await sqlitePromise : null);
}

function isSqliteLockedError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|code:\s*5/i.test(message);
}

async function resetSqliteConnection() {
  const currentConnection = sqlitePromise;
  sqlitePromise = null;
  sqliteMaintenancePromise = null;

  try {
    const connection = currentConnection ? await currentConnection : null;
    if (connection?.close) {
      await connection.close();
      return;
    }
  } catch {
    // Fall through.
  }

  if (isTauri()) {
    try {
      const { default: Database } = await import("@tauri-apps/plugin-sql");
      await Database.get(LOCAL_MODE_SQLITE_PATH).close();
    } catch {
      // Reopening on the next attempt is enough.
    }
  }
}

async function retrySqliteWrite<T>(task: () => Promise<T>) {
  const retryDelays = [75, 200, 500];

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      const delay = retryDelays[attempt];
      if (!isSqliteLockedError(error) || delay === undefined) {
        throw error;
      }
      await resetSqliteConnection();
      await new Promise((resolve) => globalThis.setTimeout(resolve, delay));
    }
  }
}

export function runLocalModeSqliteWrite<T>(task: () => Promise<T>): Promise<T> {
  return queueSqliteWrite(task, true);
}

function queueSqliteWrite<T>(task: () => Promise<T>, createUsbBackup: boolean): Promise<T> {
  const queued = sqliteWriteQueue
    .catch(() => undefined)
    .then(() => retrySqliteWrite(task));

  sqliteWriteQueue = queued.then(
    () => undefined,
    () => undefined,
  );

  if (createUsbBackup) {
    void queued.then(
      () => {
        runUsbBackupIfNeeded();
      },
      () => undefined,
    );
  }

  return queued;
}

async function runConnectionTransaction<T>(
  connection: SqliteConnection,
  task: (connection: SqliteConnection) => Promise<T>,
) {
  if (connection.transaction) {
    return connection.transaction(task);
  }

  await connection.execute("BEGIN IMMEDIATE");
  try {
    const result = await task(connection);
    await connection.execute("COMMIT");
    return result;
  } catch (error) {
    try {
      await connection.execute("ROLLBACK");
    } catch (rollbackError) {
      console.error("[LocalModeSQLite] Rollback failed:", rollbackError);
    }
    throw error;
  }
}

export function runLocalModeSqliteTransaction<T>(
  task: (connection: SqliteConnection) => Promise<T>,
): Promise<T> {
  return runLocalModeSqliteWrite(async () => {
    const connection = await ensureConnection();
    if (!connection) {
      throw new Error(
        "Local-mode SQLite is unavailable; the mutation was not committed.",
      );
    }

    return runConnectionTransaction(connection, task);
  });
}

function runProductCacheSqliteTransaction<T>(
  task: (connection: SqliteConnection) => Promise<T>,
): Promise<T> {
  return queueSqliteWrite(async () => {
    const connection = await ensureConnection({ runLocalModeMaintenance: false });
    if (!connection) throw new Error('Local SQLite storage is unavailable.');
    return runConnectionTransaction(connection, task);
  }, false);
}

/**
 * Flush the SQLite write-ahead log before a file-level recovery backup.
 *
 * This runs behind all queued Local Mode mutations and closes the connection
 * afterwards so an updater can copy a stable database file without retaining
 * a stale WAL lock.
 */
export function checkpointLocalModeSqliteForBackup(): Promise<void> {
  return runLocalModeSqliteWrite(async () => {
    const connection = await ensureConnection();
    if (!connection) {
      throw new Error("Local-mode SQLite is unavailable; the backup was not created.");
    }

    const checkpoint = await connection.select<Array<{ busy?: number }>>(
      "PRAGMA wal_checkpoint(TRUNCATE)",
    );
    if (checkpoint.some((row) => Number(row.busy ?? 0) !== 0)) {
      throw new Error("Local-mode SQLite is busy; the backup was not created.");
    }

    await resetSqliteConnection();
  });
}

function enqueueWrite(task: () => Promise<void>) {
  return runLocalModeSqliteWrite(task).catch((error) => {
      console.error("[LocalModeSQLite] Write failed:", error);
    });
}

async function withMirroringPaused<T>(work: () => Promise<T>) {
  mirroringPauseDepth += 1;

  try {
    return await work();
  } finally {
    mirroringPauseDepth = Math.max(0, mirroringPauseDepth - 1);
  }
}

function getEntityId(
  tableName: LocalModeSqliteTableName,
  row: Record<string, unknown>,
) {
  if (tableName === "app_settings") return typeof row.key === "string" ? row.key : null;
  if (tableName === "workspaces") {
    return typeof row.id === "string"
      ? row.id
      : typeof row.workspaceId === "string"
        ? row.workspaceId
        : null;
  }

  return typeof row.id === "string" ? row.id : null;
}

async function resolveWorkspaceId(
  cacheDb: Dexie,
  tableName: LocalModeSqliteTableName,
  row: Record<string, unknown>,
) {
  if (tableName === "workspaces") {
    return typeof row.id === "string"
      ? row.id
      : typeof row.workspaceId === "string"
        ? row.workspaceId
        : null;
  }

  if (typeof row.workspaceId === "string") {
    return row.workspaceId;
  }

  if (tableName === "app_settings" && typeof row.key === "string") {
    return /^(?:stock-alias:v2|stock-availability:v1|stock-followup:v1):([^:]+):/.exec(row.key)?.[1] ?? null;
  }

  if (tableName === "sale_items" && typeof row.saleId === "string") {
    const sale = await cacheDb.table("sales").get(row.saleId);
    return typeof sale?.workspaceId === "string" ? sale.workspaceId : null;
  }

  return null;
}

async function clearCacheRowsForWorkspace(cacheDb: Dexie, workspaceId: string) {
  const currentSales = await cacheDb
    .table("sales")
    .where("workspaceId")
    .equals(workspaceId)
    .toArray();
  const currentSaleIds = currentSales
    .map((sale: Record<string, unknown>) => sale.id)
    .filter((saleId): saleId is string => typeof saleId === "string");

  for (const tableName of LOCAL_MODE_SQLITE_TABLES) {
    if (tableName === "workspaces") {
      await cacheDb.table(tableName).delete(workspaceId);
      continue;
    }

    if (tableName === "sale_items") {
      if (currentSaleIds.length > 0) {
        await cacheDb
          .table(tableName)
          .where("saleId")
          .anyOf(currentSaleIds)
          .delete();
      }
      continue;
    }

    await cacheDb
      .table(tableName)
      .where("workspaceId")
      .equals(workspaceId)
      .delete();
  }
}

async function readCacheRowsForWorkspace(
  cacheDb: Dexie,
  tableName: LocalModeSqliteTableName,
  workspaceId: string,
) {
  if (tableName === "workspaces") {
    const workspace = await cacheDb.table(tableName).get(workspaceId);
    return workspace ? [workspace] : [];
  }

  if (tableName === "sale_items") {
    const sales = await cacheDb
      .table("sales")
      .where("workspaceId")
      .equals(workspaceId)
      .toArray();
    const saleIds = sales
      .map((sale: Record<string, unknown>) => sale.id)
      .filter((saleId): saleId is string => typeof saleId === "string");

    if (saleIds.length === 0) {
      return [];
    }

    return cacheDb.table(tableName).where("saleId").anyOf(saleIds).toArray();
  }

  return cacheDb
    .table(tableName)
    .where("workspaceId")
    .equals(workspaceId)
    .toArray();
}

export async function seedWorkspaceFromDexie(cacheDb: Dexie, workspaceId: string) {
  if (!isStrictLocalWorkspaceMode(workspaceId) && !isHybridWorkspaceMode(workspaceId)) return;
  for (const tableName of LOCAL_MODE_SQLITE_TABLES) {
    const rows = await readCacheRowsForWorkspace(
      cacheDb,
      tableName,
      workspaceId,
    );

    for (const row of rows) {
      await persistEntity(cacheDb, tableName, row as Record<string, unknown>, {
        snapshotWorkspaceId: workspaceId,
      });
    }
  }
}

async function hasCachedRowsForWorkspace(cacheDb: Dexie, workspaceId: string) {
  for (const tableName of LOCAL_MODE_SQLITE_TABLES) {
    const rows = await readCacheRowsForWorkspace(
      cacheDb,
      tableName,
      workspaceId,
    );
    if (rows.length > 0) {
      return true;
    }
  }
  return false;
}

async function getStoredWorkspaceRowCount(
  connection: SqliteConnection,
  workspaceId: string,
) {
  const rows = await connection.select<Array<{ count: number | string }>>(
    `
            SELECT COUNT(*) AS count
            FROM local_entities
            WHERE workspace_id = $1
               OR (entity_type = 'profiles' AND current_workspace = $1)
               OR (entity_type = 'workspaces' AND entity_id = $1)
        `,
    [workspaceId],
  );

  const count = rows[0]?.count;
  return typeof count === "string"
    ? Number.parseInt(count, 10)
    : Number(count ?? 0);
}

/**
 * Preserve cache rows when a new table is added to the SQLite mirror after a
 * Local workspace already exists. Without this bridge, hydration would clear
 * that newly supported Dexie table before its first SQLite seed.
 */
async function seedMissingMirrorTablesFromDexie(
  connection: SqliteConnection,
  cacheDb: Dexie,
  workspaceId: string,
  storedRows: readonly StoredEntityRow[],
) {
  const storedTableNames = new Set(
    storedRows
      .map((row) => row.entity_type)
      .filter(isMirroredTableName),
  );
  let seeded = false;

  for (const tableName of LEGACY_HYBRID_MIRROR_SEED_TABLES) {
    if (storedTableNames.has(tableName)) {
      continue;
    }

    const cachedRows = await readCacheRowsForWorkspace(
      cacheDb,
      tableName,
      workspaceId,
    );
    if (cachedRows.length === 0) {
      continue;
    }

    for (const row of cachedRows) {
      await persistEntity(cacheDb, tableName, row as Record<string, unknown>, {
        connection,
        workspaceId,
      });
    }
    seeded = true;
  }

  return seeded;
}

/**
 * Older desktop versions could retain a sale item in IndexedDB without
 * persisting it to SQLite. The parent sale is already in SQLite, so preserve
 * such cache-only items before hydration clears the workspace cache.
 */
async function seedCacheOnlySaleItemsFromDexie(
  connection: SqliteConnection,
  cacheDb: Dexie,
  workspaceId: string,
  storedRows: readonly StoredEntityRow[],
) {
  const storedSaleIds = new Set(
    storedRows
      .filter((row) => row.entity_type === "sales")
      .map((row) => row.entity_id),
  );
  const storedSaleItemIds = new Set(
    storedRows
      .filter((row) => row.entity_type === "sale_items")
      .map((row) => row.entity_id),
  );
  if (storedSaleIds.size === 0) {
    return false;
  }

  const cachedSaleItems = await readCacheRowsForWorkspace(
    cacheDb,
    "sale_items",
    workspaceId,
  ) as Record<string, unknown>[];
  const missingSaleItems = cachedSaleItems.filter((item) => (
    typeof item.id === "string" &&
    typeof item.saleId === "string" &&
    storedSaleIds.has(item.saleId) &&
    !storedSaleItemIds.has(item.id)
  ));

  for (const item of missingSaleItems) {
    await persistEntity(cacheDb, "sale_items", {
      ...item,
      workspaceId,
    }, {
      connection,
      workspaceId,
    });
  }

  if (missingSaleItems.length > 0) {
    console.warn(
      `[LocalModeSQLite] Preserved ${missingSaleItems.length} cache-only sale item(s) for workspace ${workspaceId}.`,
    );
  }
  return missingSaleItems.length > 0;
}

async function synchronizeCashierShiftActiveClaim(
  connection: SqliteConnection,
  row: Record<string, unknown>,
  workspaceId: string | null,
) {
  const occurrenceId = typeof row.id === "string" ? row.id : null;
  const cashierUserId =
    typeof row.cashierUserId === "string" ? row.cashierUserId : null;
  if (!workspaceId || !occurrenceId || !cashierUserId) return;

  const ownsActiveClaim =
    !row.isDeleted && (row.status === "active" || row.status === "paused");
  if (!ownsActiveClaim) {
    await connection.execute(
      `
        DELETE FROM cashier_shift_active_claims
        WHERE workspace_id = $1 AND cashier_user_id = $2 AND occurrence_id = $3
      `,
      [workspaceId, cashierUserId, occurrenceId],
    );
    return;
  }

  const existing = await connection.select<Array<{ occurrence_id: string }>>(
    `
      SELECT occurrence_id
      FROM cashier_shift_active_claims
      WHERE workspace_id = $1 AND cashier_user_id = $2
      LIMIT 1
    `,
    [workspaceId, cashierUserId],
  );
  if (existing[0] && existing[0].occurrence_id !== occurrenceId) {
    throw new Error("This cashier already has an active shift.");
  }
  await connection.execute(
    `
      INSERT INTO cashier_shift_active_claims (workspace_id, cashier_user_id, occurrence_id)
      VALUES ($1, $2, $3)
      ON CONFLICT(workspace_id, cashier_user_id) DO UPDATE SET
        occurrence_id = excluded.occurrence_id
    `,
    [workspaceId, cashierUserId, occurrenceId],
  );
}

async function persistEntity(
  cacheDb: Dexie,
  tableName: LocalModeSqliteTableName,
  row: Record<string, unknown>,
  options: {
    connection?: SqliteConnection;
    authority?: boolean;
    workspaceId?: string | null;
    snapshotWorkspaceId?: string;
  } = {},
) {
  const entityId = getEntityId(tableName, row);
  if (!entityId) {
    return;
  }

  const workspaceId = options.workspaceId ??
    await resolveWorkspaceId(cacheDb, tableName, row);
  const mirrorWorkspaceId = tableName === "profiles"
    && typeof row.currentWorkspaceId === "string"
    ? row.currentWorkspaceId
    : workspaceId;
  const shouldPersist = isAuthoritativeLocalSqliteMutation({ type: "upsert", tableName, row, workspaceId })
    || (mirrorWorkspaceId === options.snapshotWorkspaceId && isHybridWorkspaceMode(options.snapshotWorkspaceId));

  if (!shouldPersist) {
    return;
  }

  const connection = options.connection ?? await ensureConnection();
  if (!connection) {
    if (options.authority) {
      throw new Error(
        "Local-mode SQLite is unavailable; the mutation was not committed.",
      );
    }
    return;
  }

  if (
    (tableName === "inventory" || tableName === "products")
    && workspaceId
    && isStrictLocalWorkspaceMode(workspaceId)
    && Object.prototype.hasOwnProperty.call(row, "quantity")
  ) {
    const nextQuantity = row.quantity;
    const storedRows = await connection.select<Array<{ payload: string }>>(
      `
        SELECT payload
        FROM local_entities
        WHERE entity_type = $1 AND entity_id = $2
        LIMIT 1
      `,
      [tableName, entityId],
    );
    let previousQuantity: number | null = null;
    if (storedRows[0]?.payload) {
      try {
        const stored = JSON.parse(storedRows[0].payload) as { quantity?: unknown };
        previousQuantity = typeof stored.quantity === "number"
          ? stored.quantity
          : null;
      } catch {
        previousQuantity = null;
      }
    }

    if (
      typeof nextQuantity !== "number"
      || !isAllowedInventoryQuantityTransition(previousQuantity, nextQuantity)
    ) {
      throw new Error(i18n.t("inventory.errors.negativeQuantity"));
    }
  }

  const payload = JSON.stringify(await serializeValue(row));
  if (options.authority && (tableName === 'sales_orders' || tableName === 'purchase_orders' || tableName === 'business_partners')) {
    const previous = await connection.select<Array<{ payload: string; workspace_id: string }>>(
      'SELECT payload,workspace_id FROM local_entities WHERE entity_type=$1 AND entity_id=$2',
      [tableName, entityId]
    );
    if (previous[0]) {
      const entity = tableName === 'business_partners' ? 'business partner' : 'order'
      if (previous[0].workspace_id !== workspaceId) throw new Error(`Local ${entity} workspace mismatch`)
      const stored = JSON.parse(previous[0].payload) as Record<string, unknown>
      const next = JSON.parse(payload) as Record<string, unknown>
      const businessContent = (value: Record<string, unknown>) => JSON.stringify(
        value, (key, item) => {
          if (key === 'syncStatus' || key === 'lastSyncedAt') return undefined
          return item && typeof item === 'object' && !Array.isArray(item)
            ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item
        }
      )
      if (Number(next.version) < Number(stored.version)
        || (Number(next.version) === Number(stored.version) && businessContent(next) !== businessContent(stored))) {
        throw new Error(`Local ${entity} version conflict`)
      }
    }
  }
  const currentWorkspaceId = tableName === "profiles"
    ? typeof row.currentWorkspaceId === "string"
      ? row.currentWorkspaceId
      : workspaceId
    : null;
  const updatedAt =
    typeof row.updatedAt === "string"
      ? row.updatedAt
      : new Date().toISOString();

  try {
    await connection.execute(
      `
            INSERT INTO local_entities (entity_type, entity_id, workspace_id, current_workspace, payload, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT(entity_type, entity_id) DO UPDATE SET
                workspace_id = excluded.workspace_id,
                current_workspace = excluded.current_workspace,
                payload = excluded.payload,
                updated_at = excluded.updated_at
        `,
      [tableName, entityId, workspaceId, currentWorkspaceId, payload, updatedAt],
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes("inventory_quantity_deficit")) {
      throw new Error(i18n.t("inventory.errors.negativeQuantity"));
    }
    throw error;
  }
  if (tableName === "cashier_shift_occurrences") {
    await synchronizeCashierShiftActiveClaim(connection, row, workspaceId);
  }
}

/** Allocate and persist a Local-mode direct voucher in the SQLite authority. */
export async function persistLocalDirectTransactionWithVoucher(
  cacheDb: Dexie,
  transaction: PaymentTransaction,
): Promise<number | null> {
  if (!isSupported()) return null;

  return runLocalModeSqliteTransaction(async (connection) => {
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS direct_transaction_voucher_counters (
        workspace_id TEXT PRIMARY KEY,
        last_number INTEGER NOT NULL CHECK (last_number > 0)
      )
    `);
    const rows = await connection.select<Array<{ last_number: number }>>(`
      INSERT INTO direct_transaction_voucher_counters (workspace_id, last_number)
      VALUES ($1, 1)
      ON CONFLICT (workspace_id) DO UPDATE SET last_number = last_number + 1
      RETURNING last_number
    `, [transaction.workspaceId]);
    const number = Number(rows[0]?.last_number);
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new Error('Could not allocate a direct-transaction voucher number');
    }
    transaction.voucherNumber = number;
    await persistEntity(cacheDb, 'payment_transactions', transaction as unknown as Record<string, unknown>, {
      connection,
      authority: true,
      workspaceId: transaction.workspaceId,
    });
    return number;
  });
}

async function deleteEntity(
  cacheDb: Dexie,
  tableName: LocalModeSqliteTableName,
  row: Record<string, unknown>,
  options: {
    connection?: SqliteConnection;
    authority?: boolean;
    workspaceId?: string | null;
  } = {},
) {
  const entityId = getEntityId(tableName, row);
  if (!entityId) {
    return;
  }

  const workspaceId = options.workspaceId ??
    await resolveWorkspaceId(cacheDb, tableName, row);
  if (!isAuthoritativeLocalSqliteMutation({ type: "delete", tableName, row, workspaceId })) {
    return;
  }

  const connection = options.connection ?? await ensureConnection();
  if (!connection) {
    if (options.authority) {
      throw new Error(
        "Local-mode SQLite is unavailable; the mutation was not committed.",
      );
    }
    return;
  }

  if (options.authority && (tableName === 'sales_orders' || tableName === 'purchase_orders')) {
    const rows = await connection.select<Array<{ payload: string; workspace_id: string }>>(
      'SELECT payload,workspace_id FROM local_entities WHERE entity_type=$1 AND entity_id=$2', [tableName, entityId]
    )
    if (rows[0] && (rows[0].workspace_id !== workspaceId || JSON.parse(rows[0].payload).version !== row.version)) {
      throw new Error('Local order version conflict')
    }
  }

  await connection.execute(
    `
            DELETE FROM local_entities
            WHERE entity_type = $1 AND entity_id = $2
        `,
    [tableName, entityId],
  );
  if (tableName === "cashier_shift_occurrences") {
    const cashierUserId =
      typeof row.cashierUserId === "string" ? row.cashierUserId : null;
    if (workspaceId && cashierUserId) {
      await connection.execute(
        `
          DELETE FROM cashier_shift_active_claims
          WHERE workspace_id = $1 AND cashier_user_id = $2 AND occurrence_id = $3
        `,
        [workspaceId, cashierUserId, entityId],
      );
    }
  }
}

export function isAuthoritativeLocalSqliteMutation(
  mutation: LocalModeSqliteMutation,
) {
  const { tableName, row } = mutation;
  if (tableName === "workspaces") {
    const workspaceId = getEntityId(tableName, row);
    return typeof row.data_mode === "string"
      ? row.data_mode === "local"
      : isStrictLocalWorkspaceMode(workspaceId);
  }

  const workspaceId = tableName === "profiles" &&
      typeof row.currentWorkspaceId === "string"
    ? row.currentWorkspaceId
    : mutation.workspaceId;
  return !!workspaceId && isStrictLocalWorkspaceMode(workspaceId);
}

export async function commitLocalModeSqliteMutations(
  cacheDb: Dexie,
  mutations: readonly CheckedLocalModeSqliteMutation[],
  validate?: (connection: SqliteConnection) => Promise<void>,
) {
  if (mutations.length === 0 || mirroringPauseDepth > 0) {
    return;
  }

  const authoritativeMutations = mutations.filter(isAuthoritativeLocalSqliteMutation);

  if (authoritativeMutations.length === 0) {
    return;
  }

  if (!isSupported()) {
    if (import.meta.env.MODE === "test") {
      return;
    }
    throw new Error(
      "Local-mode SQLite is unavailable; the mutation was not committed.",
    );
  }

  await runLocalModeSqliteTransaction(async (connection) => {
    if (validate) await validate(connection)
    const validateReservations = await prepareSqliteReservationValidation(connection, authoritativeMutations);
    for (const mutation of authoritativeMutations) {
      if ('expectedVersion' in mutation && mutation.expectedVersion !== undefined) {
        const rows = await connection.select<Array<{ workspace_id: string; payload: string }>>(
          'SELECT workspace_id,payload FROM local_entities WHERE entity_type=? AND entity_id=?',
          [mutation.tableName, getEntityId(mutation.tableName, mutation.row)]
        )
        const expected = mutation.expectedVersion
        if (expected === null ? rows.length > 0 : !rows[0] || rows[0].workspace_id !== mutation.workspaceId
          || Number(JSON.parse(rows[0].payload).version) !== expected) {
          throw new Error(`Local record version conflict: ${mutation.tableName}/${getEntityId(mutation.tableName, mutation.row)} expected ${expected}, found ${rows[0] ? JSON.parse(rows[0].payload).version : 'missing'}`)
        }
      }
      if (mutation.type === "upsert") {
        await persistEntity(cacheDb, mutation.tableName, mutation.row, {
          connection,
          authority: true,
          workspaceId: mutation.workspaceId,
        });
      } else {
        await deleteEntity(cacheDb, mutation.tableName, mutation.row, {
          connection,
          authority: true,
          workspaceId: mutation.workspaceId,
        });
      }
    }
    await validateReservations();
  });
  invalidateLocalProductQueries(authoritativeMutations);
}

export async function hydrateLocalModeCacheFromSqlite(
  cacheDb: Dexie,
  workspaceId?: string | null,
) {
  if (!workspaceId || !isStrictLocalWorkspaceMode(workspaceId) || !isSupported()) {
    return;
  }

  const existingTask = hydrationTasks.get(workspaceId);
  if (existingTask) {
    return existingTask;
  }

  if (hydratedWorkspaces.has(workspaceId)) {
    return;
  }

  const hydrate = async () => {
    const connection = await ensureConnection();
    if (!connection) {
      return;
    }

    const storedRowCount = await getStoredWorkspaceRowCount(
      connection,
      workspaceId,
    );
    if (storedRowCount === 0) {
      if (await hasCachedRowsForWorkspace(cacheDb, workspaceId)) {
        console.warn(
          `[LocalModeSQLite] SQLite is empty for workspace ${workspaceId}; seeding it from the existing cache instead of clearing data.`,
        );
        await seedWorkspaceFromDexie(cacheDb, workspaceId);
        markLocalWorkspaceFetched(workspaceId);
        return;
      }

      console.log(`[LocalModeSQLite] SQLite is empty for workspace ${workspaceId}.`);
      await withMirroringPaused(() =>
        clearCacheRowsForWorkspace(cacheDb, workspaceId)
      );
      markLocalWorkspaceFetched(workspaceId);
      return;
    }

    let rows = await connection.select<StoredEntityRow[]>(
      `
                SELECT entity_type, entity_id, workspace_id, current_workspace, payload, updated_at
                FROM local_entities
                WHERE workspace_id = $1
                   OR (entity_type = 'profiles' AND current_workspace = $1)
                   OR (entity_type = 'workspaces' AND entity_id = $1)
                ORDER BY entity_type, updated_at
      `,
      [workspaceId],
    );

    const seededMissingTables = await seedMissingMirrorTablesFromDexie(
      connection,
      cacheDb,
      workspaceId,
      rows,
    );
    const seededCacheOnlySaleItems = await seedCacheOnlySaleItemsFromDexie(
      connection,
      cacheDb,
      workspaceId,
      rows,
    );
    if (seededMissingTables || seededCacheOnlySaleItems) {
      rows = await connection.select<StoredEntityRow[]>(
        `
                  SELECT entity_type, entity_id, workspace_id, current_workspace, payload, updated_at
                  FROM local_entities
                  WHERE workspace_id = $1
                     OR (entity_type = 'profiles' AND current_workspace = $1)
                     OR (entity_type = 'workspaces' AND entity_id = $1)
                  ORDER BY entity_type, updated_at
              `,
        [workspaceId],
      );
    }

    const saleCreatedAtById = new Map<string, string>();
    for (const row of rows) {
      if (row.entity_type !== "sales") {
        continue;
      }
      const sale = deserializeValue(
        JSON.parse(row.payload),
      ) as Record<string, unknown>;
      const createdAt = firstTimestamp(sale.createdAt, sale.created_at);
      if (createdAt) {
        saleCreatedAtById.set(row.entity_id, createdAt);
      }
    }

    await withMirroringPaused(async () => {
      await clearCacheRowsForWorkspace(cacheDb, workspaceId);

      const groupedRows = new Map<
        LocalModeSqliteTableName,
        Record<string, unknown>[]
      >();
      for (const row of rows) {
        if (!isMirroredTableName(row.entity_type)) {
          continue;
        }

        const payload = JSON.parse(row.payload) as unknown;
        const revived = deserializeValue(payload) as Record<string, unknown>;
        const normalizedRetiredPartnerFields = normalizeLegacyPartnerPayload(
          row.entity_type,
          revived,
        );
        if (row.entity_type === "products" && typeof revived.sku === "string") {
          revived.skuKey = normalizeProductSku(revived.sku);
        }
        if (row.entity_type === "sale_items" &&
            typeof revived.workspaceId !== "string" &&
            row.workspace_id) {
          revived.workspaceId = row.workspace_id;
        }
        if (row.entity_type === "sale_items") {
          const parentSaleCreatedAt = typeof revived.saleId === "string"
            ? saleCreatedAtById.get(revived.saleId)
            : undefined;
          const normalizedSaleItem = normalizeLegacySaleItemTimestamps(
            revived,
            parentSaleCreatedAt,
            row.updated_at,
          );
          if (normalizedRetiredPartnerFields || normalizedSaleItem) {
            await connection.execute(
              `
                UPDATE local_entities
                SET payload = $1
                WHERE entity_type = $2 AND entity_id = $3
              `,
              [JSON.stringify(await serializeValue(revived)), row.entity_type, row.entity_id],
            );
          }
        } else if (normalizedRetiredPartnerFields) {
          await connection.execute(
            `
              UPDATE local_entities
              SET payload = $1
              WHERE entity_type = $2 AND entity_id = $3
            `,
            [JSON.stringify(await serializeValue(revived)), row.entity_type, row.entity_id],
          );
        }
        if (row.entity_type === "profiles") {
          if (row.workspace_id) {
            revived.workspaceId = row.workspace_id;
          }
          revived.currentWorkspaceId = row.current_workspace
            || (typeof revived.currentWorkspaceId === "string"
              ? revived.currentWorkspaceId
              : row.workspace_id);
        }
        const existingGroup = groupedRows.get(row.entity_type) ?? [];
        existingGroup.push(revived);
        groupedRows.set(row.entity_type, existingGroup);
      }

      for (const tableName of LOCAL_MODE_SQLITE_TABLES) {
        const records = groupedRows.get(tableName);
        if (!records?.length) {
          continue;
        }

        await cacheDb.table(tableName).bulkPut(records);
      }
    });

    markLocalWorkspaceFetched(workspaceId);
  };

  const span = import.meta.env.DEV ? beginWorkspaceLoadStage('sqliteHydration', 'persistence') : undefined;
  const task = measureStartupWork(span, hydrate).finally(() => {
    hydrationTasks.delete(workspaceId);
  });

  hydrationTasks.set(workspaceId, task);
  return task;
}

export async function readLocalProfileWorkspaceState(userId: string, workspaceId: string) {
  if (!userId || !isStrictLocalWorkspaceMode(workspaceId) || !isSupported()) {
    return null;
  }

  const connection = await ensureConnection();
  if (!connection) {
    return null;
  }

  const rows = await connection.select<StoredEntityRow[]>(
    `
      SELECT entity_type, entity_id, workspace_id, current_workspace, payload, updated_at
      FROM local_entities
      WHERE entity_type = 'profiles' AND entity_id = $1
        AND COALESCE(NULLIF(current_workspace, ''), json_extract(payload, '$.currentWorkspaceId'), workspace_id) = $2
      LIMIT 1
    `,
    [userId, workspaceId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }

  const payload = deserializeValue(JSON.parse(row.payload)) as Record<string, unknown>;
  const sourceWorkspaceId = row.workspace_id
    || (typeof payload.workspaceId === "string" ? payload.workspaceId : null);
  const currentWorkspaceId = row.current_workspace
    || (typeof payload.currentWorkspaceId === "string" ? payload.currentWorkspaceId : null)
    || sourceWorkspaceId;

  if (!sourceWorkspaceId || currentWorkspaceId !== workspaceId) {
    return null;
  }

  return { sourceWorkspaceId, currentWorkspaceId };
}

function queueLocalModeSqliteMutation(
  cacheDb: Dexie,
  tableName: string,
  row: Record<string, unknown>,
  type: LocalModeSqliteMutation["type"],
) {
  if (
    !isSupported() ||
    mirroringPauseDepth > 0 ||
    !isMirroredTableName(tableName)
  ) {
    return;
  }

  void (async () => {
    const workspaceId = await resolveWorkspaceId(cacheDb, tableName, row);
    const mutation: LocalModeSqliteMutation = {
      type,
      tableName,
      row,
      workspaceId,
    };
    if (!isAuthoritativeLocalSqliteMutation(mutation)) {
      return;
    }
    await enqueueWrite(() => type === "upsert"
      ? persistEntity(cacheDb, tableName, row, { workspaceId })
      : deleteEntity(cacheDb, tableName, row, { workspaceId }));
  })().catch((error) => {
    console.error("[LocalModeSQLite] Failed to resolve mutation scope:", error);
  });
}

export function queueLocalModeSqliteUpsert(cacheDb: Dexie, tableName: string, row: Record<string, unknown>) {
  queueLocalModeSqliteMutation(cacheDb, tableName, row, "upsert");
}

export function queueLocalModeSqliteDelete(
  cacheDb: Dexie,
  tableName: string,
  row: Record<string, unknown>,
) {
  queueLocalModeSqliteMutation(cacheDb, tableName, row, "delete");
}

export async function clearWorkspaceSqliteData(workspaceId: string) {
  if (!isSupported()) {
    return;
  }

  const connection = await ensureConnection();
  if (!connection) {
    return;
  }

  await connection.execute(
    `
            DELETE FROM local_entities
            WHERE workspace_id = $1
               OR (entity_type = 'workspaces' AND entity_id = $1)
        `,
    [workspaceId],
  );
  await connection.execute(
    "DELETE FROM cashier_shift_active_claims WHERE workspace_id = $1",
    [workspaceId],
  );
  await connection.execute(
    "DELETE FROM hybrid_product_cache_snapshots WHERE workspace_id = $1",
    [workspaceId],
  );

  hydratedWorkspaces.delete(workspaceId);
  console.log(
    `[LocalModeSQLite] Cleared all SQLite data for workspace ${workspaceId}`,
  );
}

export async function downloadDatabaseFile(): Promise<void> {
  if (isTauri()) {
    try {
      const { readFile, writeFile, BaseDirectory } = await import("@tauri-apps/plugin-fs");
      const { save } = await import("@tauri-apps/plugin-dialog");

      const filePath = await save({
        defaultPath: "atlas-local-mode.db",
        filters: [{ name: "SQLite Database", extensions: ["db"] }],
      });

      if (!filePath) return;

      const fileData = await readFile("atlas-local-mode.db", { baseDir: BaseDirectory.AppData });
      await writeFile(filePath, fileData);
    } catch (error) {
      console.error("[LocalModeSQLite] Failed to download database in Tauri:", error);
    }
    return;
  }

  let db = getPwaDbInstance();
  if (!db) {
    const loaded = await ensurePwaDatabase();
    if (!loaded) return;
    db = getPwaDbInstance();
  }
  if (!db) return;

  const data = db.export();
  const blob = new Blob([data], { type: "application/x-sqlite3" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = PWA_DB_FILENAME;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Replace the device's Local Mode SQLite file with a validated Atlas backup.
 * Callers must clear the IndexedDB cache and reload after this resolves.
 */
export async function injectLocalModeDatabaseFile(data: Uint8Array): Promise<void> {
  if (!isSupported()) {
    throw new Error("Local database storage is unavailable on this device.");
  }

  await validateAtlasLocalDatabase(data);
  mirroringPauseDepth += 1;
  try {
    // Finish any save already in progress before closing its connection and
    // replacing the underlying file.
    await sqliteWriteQueue.catch(() => undefined);
    await resetSqliteConnection();

    if (isTauri()) {
      const { remove, writeFile, BaseDirectory } = await import("@tauri-apps/plugin-fs");
      // A stale WAL journal could otherwise be replayed over the injected DB.
      await Promise.all([
        remove(`${PWA_DB_FILENAME}-wal`, { baseDir: BaseDirectory.AppData }).catch(() => undefined),
        remove(`${PWA_DB_FILENAME}-shm`, { baseDir: BaseDirectory.AppData }).catch(() => undefined),
      ]);
      await writeFile(PWA_DB_FILENAME, data, { baseDir: BaseDirectory.AppData });
    } else {
      await replacePwaDatabaseFile(data);
    }

    hydratedWorkspaces.clear();
  } finally {
    mirroringPauseDepth -= 1;
  }
}
