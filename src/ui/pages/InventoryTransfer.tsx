import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ModulePageFreshness } from '@/ui/components/ModulePageFreshness';
import { useUnitRegistry, getQuantityStep } from '@/ui/components/unitRegistry';
import { getProductUnitLabel } from '@/lib/productUnitPresentation';
import {
  db,
  fetchInventoryStorageInventoryFromSupabase,
  fetchInventoryStorageProductsFromSupabase,
  fetchInventoryStorageSnapshotFromSupabase,
  fetchStockBatchesForPositionsFromSupabase,
  fetchInventoryWorkspaceFromSupabase,
  refreshStockBatchesFromSupabase,
  createReorderTransferRule,
  deleteReorderTransferRule,
  transferInventoryBetweenStorages,
  updateReorderTransferRule,
  useInventory,
  useProducts,
  useReorderTransferRules,
  useStockBatches,
  useStorages,
} from "@/local-db";
import { hasPendingOfflineStockOperations } from "@/local-db/offlineStockOperations";
import { useNetworkStatus } from "@/hooks/useNetworkStatus";
import { queryClient } from "@/query/queryClient";
import { queryKeys } from "@/query/queryKeys";
import { isLocalWorkspaceMode } from "@/workspace/workspaceMode";
import { runCrudOperation } from "@/dev/crud-debugger/trace";
import type {
  Inventory,
  InventoryTransaction,
  InventoryTransferBatch,
  InventoryTransferTransaction,
  Product,
  ReorderTransferRule,
  StockBatch,
  InventoryTransferProgressStage,
} from "@/local-db";
import { useWorkspace } from "@/workspace/WorkspaceContext";
import { useAuth } from "@/auth";
import {
  isRetriableWebRequestError,
  normalizeSupabaseActionError,
} from "@/lib/supabaseRequest";
import { invokeWorkspaceAccess } from "@/lib/workspaceAccess";
import { Button } from "@/ui/components/button";
import {
  ArrowRightLeft,
  ArrowRight,
  ArrowDownRight,
  ArrowUpRight,
  Bot,
  Check,
  ChevronRight,
  Infinity,
  Info,
  FileText,
  Loader2,
  Package,
  Pencil,
  Plus,
  Search,
  Trash2,
  Warehouse,
} from "lucide-react";
import { Input } from "@/ui/components/input";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  DateTimePicker,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/ui/components";
import { useTranslation } from "react-i18next";
import { useToast } from "@/ui/components/use-toast";
import { ProgressToast } from "@/ui/components/ProgressToast";
import { ProductAvatar } from "@/ui/components/ProductAvatars";
import { InventoryTransferBatchesTab } from "@/ui/components/inventory/InventoryTransferBatchesTab";
import { getLanguageDirection } from "@/lib/i18nRouting";
import { Virtuoso } from "react-virtuoso";
import {
  formatCurrency,
  formatDate,
  formatLocalDateValue,
  parseLocalDateValue,
  toCamelCase,
} from "@/lib/utils";
import {
  QUANTITY_EPSILON,
  isPositiveQuantity,
  roundQuantity,
} from "@/lib/quantity";

interface RuleFormState {
  productId: string;
  sourceStorageId: string;
  destinationStorageId: string;
  minStockLevel: string;
  transferQuantity: string;
  expiresOn: string;
  isIndefinite: boolean;
}

interface CrossWorkspaceTransferResponse {
  moved_products_count?: number;
  inventory_transfer_batch_record?: Record<string, unknown>;
  inventory_transaction_records?: Record<string, unknown>[];
  inventory_transfer_transaction_records?: Record<string, unknown>[];
}

const inventoryTransferProgressStageKeys: Record<InventoryTransferProgressStage, string> = {
  validatingAccess: "inventoryTransfer.progressValidatingAccess",
  refreshingProductAssignments: "inventoryTransfer.progressRefreshingProductData",
  checkingStock: "inventoryTransfer.progressCheckingStock",
  preparing: "inventoryTransfer.progressPreparing",
  committing: "inventoryTransfer.progressCommitting",
  updatingCache: "inventoryTransfer.progressUpdatingCache",
  evaluatingReorderRules: "inventoryTransfer.progressEvaluatingReorderRules",
};

function mergeTransferInventoryRows(
  currentRows: Inventory[],
  changedRows: Inventory[],
  storageId: string,
) {
  const replacements = changedRows.filter((row) => row.storageId === storageId);
  const replacedPositions = new Set(replacements.map((row) => `${row.workspaceId}:${row.productId}:${row.storageId}`));
  return [
    ...currentRows.filter((row) => !replacedPositions.has(`${row.workspaceId}:${row.productId}:${row.storageId}`)),
    ...replacements,
  ];
}

function mergeTransferStockBatchRows(
  currentRows: StockBatch[],
  changedRows: StockBatch[],
  storageId: string,
) {
  const replacements = changedRows.filter((row) => row.storageId === storageId);
  const replacedIds = new Set(replacements.map((row) => row.id));
  return [
    ...currentRows.filter((row) => !replacedIds.has(row.id)),
    ...replacements.filter((row) => !row.isDeleted),
  ];
}

async function saveCrossWorkspaceTransferActivity(
  workspaceId: string,
  response: CrossWorkspaceTransferResponse | null | undefined,
) {
  const syncedAt = new Date().toISOString();
  const inventoryTransactions = (response?.inventory_transaction_records ?? [])
    .filter((record) => record.workspace_id === workspaceId)
    .map((record) => ({
      ...(toCamelCase(record) as unknown as InventoryTransaction),
      syncStatus: "synced" as const,
      lastSyncedAt: syncedAt,
    }));
  const transferTransactions = (
    response?.inventory_transfer_transaction_records ?? []
  )
    .filter((record) => record.workspace_id === workspaceId)
    .map((record) => ({
      ...(toCamelCase(record) as unknown as InventoryTransferTransaction),
      syncStatus: "synced" as const,
      lastSyncedAt: syncedAt,
    }));
  const transferBatch = response?.inventory_transfer_batch_record
    ? {
        ...(toCamelCase(response.inventory_transfer_batch_record) as unknown as InventoryTransferBatch),
        syncStatus: "synced" as const,
        lastSyncedAt: syncedAt,
      }
    : null;

  if (inventoryTransactions.length === 0 && transferTransactions.length === 0 && !transferBatch) {
    return;
  }

  await db.transaction(
    "rw",
    db.inventory_transactions,
    db.inventory_transfer_transactions,
    db.inventory_transfer_batches,
    async () => {
      if (inventoryTransactions.length > 0) {
        await db.inventory_transactions.bulkPut(inventoryTransactions);
      }
      if (transferTransactions.length > 0) {
        await db.inventory_transfer_transactions.bulkPut(transferTransactions);
      }
      if (transferBatch) {
        await db.inventory_transfer_batches.put(transferBatch);
      }
    },
  );
  void queryClient.invalidateQueries({ queryKey: queryKeys.inventoryTransferTransactions.all(workspaceId) });
}

interface TransferWorkspaceOptionStorage {
  id: string;
  name: string;
  is_primary?: boolean;
}

interface TransferWorkspaceOption {
  workspaceId: string;
  workspaceName: string;
  workspaceCode?: string;
  relationType: "current" | "source" | "branch";
  storages: TransferWorkspaceOptionStorage[];
}

interface TransferSourceProductOption {
  productId: string;
  sku: string;
  name: string;
  imageUrl: string | undefined;
  unit: string;
  availableQuantity: number;
  batches: StockBatch[];
}

interface TransferStockLine {
  key: string;
  productId: string;
  selectionType: "product" | "batch";
  batchId?: string;
  batch?: StockBatch;
  availableQuantity: number;
}

interface TransferImpactRow {
  productId: string;
  productName: string;
  unit: string;
  availableQuantity: number;
  quantity: number;
  sourceAfter: number;
  destinationBefore: number;
  destinationAfter: number;
}

type TransferRequiredSectionProps = {
  locked: boolean;
  unlockLabel: string;
  onLockedInteraction: () => void;
  children: ReactNode;
  className?: string;
};

function TransferRequiredSection({
  locked,
  unlockLabel,
  onLockedInteraction,
  children,
  className = "",
}: TransferRequiredSectionProps) {
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;

    if (locked) {
      content.setAttribute("inert", "");
    } else {
      content.removeAttribute("inert");
    }

    return () => content.removeAttribute("inert");
  }, [locked]);

  return (
    <div
      className={`relative rounded-2xl ${locked ? "cursor-not-allowed" : ""} ${className}`}
      aria-disabled={locked || undefined}
    >
      <div ref={contentRef} className={locked ? "select-none opacity-70" : ""}>
        {children}
      </div>
      {locked ? (
        <button
          type="button"
          className="absolute inset-0 z-10 flex cursor-pointer items-center justify-center rounded-2xl p-4 text-center outline-none focus-visible:ring-2 focus-visible:ring-destructive focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          onClick={onLockedInteraction}
        >
          <span className="inline-flex items-center gap-2 rounded-full border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs font-semibold text-destructive shadow-sm">
            <Warehouse className="h-3.5 w-3.5" />
            {unlockLabel}
          </span>
        </button>
      ) : null}
    </div>
  );
}

function TransferImpactSummary({
  rows,
  quantityFormatter,
}: {
  rows: TransferImpactRow[];
  quantityFormatter: Intl.NumberFormat;
}) {
  const { t } = useTranslation();
  const totalsByUnit = new Map<string, { unit: string; quantity: number }>();

  for (const item of rows) {
    const unitCode = item.unit.trim() || "—";
    const unit = getProductUnitLabel(unitCode, t) || "—";
    const key = unitCode.toLocaleLowerCase();
    const current = totalsByUnit.get(key);
    totalsByUnit.set(key, {
      unit: current?.unit ?? unit,
      quantity: roundQuantity((current?.quantity ?? 0) + item.quantity),
    });
  }

  const unitTotals = Array.from(totalsByUnit.values());
  const quantitySummary = unitTotals
    .map(({ quantity, unit }) => `${quantityFormatter.format(quantity)} ${unit}`)
    .join(" + ");

  return (
    <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
      <span className="whitespace-nowrap font-medium text-foreground">
        {rows.length} {t("inventoryTransfer.productsSelected", "products selected")}
      </span>
      <span aria-hidden="true">·</span>
      <TooltipProvider delayDuration={200}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={t(
                "inventoryTransfer.transferQuantityDetails",
                "Transfer quantity details",
              )}
              className="inline-flex min-w-0 max-w-48 items-center gap-1 text-start text-primary underline decoration-dotted underline-offset-2"
            >
              <span dir="ltr" className="truncate">
                {quantitySummary}
              </span>
              <Info className="h-3 w-3 shrink-0" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" align="end" className="max-w-xs space-y-2 p-3">
            <div className="text-xs font-semibold">
              {t(
                "inventoryTransfer.transferQuantityDetails",
                "Transfer quantity details",
              )}
            </div>
            <div className="max-h-48 space-y-1 overflow-y-auto">
              {rows.map((item) => (
                <div
                  key={item.productId}
                  className="flex items-start justify-between gap-4 text-xs"
                >
                  <span className="min-w-0 truncate">{item.productName}</span>
                  <span dir="ltr" className="shrink-0 font-medium tabular-nums">
                    {quantityFormatter.format(item.quantity)} {getProductUnitLabel(item.unit, t) || "—"}
                  </span>
                </div>
              ))}
            </div>
            <div className="flex items-start justify-between gap-4 border-t pt-2 text-xs font-semibold">
              <span>
                {t("inventoryTransfer.transferQuantityTotals", "Totals by unit")}
              </span>
              <span dir="ltr" className="text-end tabular-nums">
                {quantitySummary}
              </span>
            </div>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  );
}

function TransferImpactList({
  rows,
  kind,
  quantityFormatter,
}: {
  rows: TransferImpactRow[];
  kind: "source" | "destination";
  quantityFormatter: Intl.NumberFormat;
}) {
  const isSource = kind === "source";
  const { t } = useTranslation();

  return (
    <Virtuoso
      data={rows}
      computeItemKey={(_, item) => item.productId}
      style={{ height: Math.min(rows.length * 44, 224) }}
      className="[scrollbar-width:thin] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:rounded-full"
      increaseViewportBy={120}
      itemContent={(_, item) => (
        <div className="pb-2">
          <div
            className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2 ${
              isSource
                ? "border-amber-200/70 bg-amber-50/70 dark:border-amber-900/60 dark:bg-amber-950/20"
                : "border-emerald-200/70 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/20"
            }`}
          >
            <span className="min-w-0 truncate text-sm font-medium">
              {item.productName}
            </span>
            <div
              dir="ltr"
              className="flex shrink-0 items-center gap-1.5 text-sm tabular-nums"
            >
              <span className="text-muted-foreground">
                {quantityFormatter.format(
                  isSource ? item.availableQuantity : item.destinationBefore,
                )}
              </span>
              <ArrowRight
                className="h-3.5 w-3.5 text-muted-foreground"
                aria-hidden="true"
              />
              <span
                className={`font-semibold ${
                  isSource
                    ? "text-amber-700 dark:text-amber-300"
                    : "text-emerald-700 dark:text-emerald-300"
                }`}
              >
                {quantityFormatter.format(
                  isSource ? item.sourceAfter : item.destinationAfter,
                )}
              </span>
              <span className="text-xs text-muted-foreground">{getProductUnitLabel(item.unit, t) || "—"}</span>
            </div>
          </div>
        </div>
      )}
    />
  );
}

type InventoryTransferTab = "manual" | "batches" | "automation";

const INVENTORY_TRANSFER_PENDING_TAB_KEY = "inventory-transfer.pending-tab";
const INVENTORY_TRANSFER_TAB_EVENT = "inventory-transfer:open-tab";

function isInventoryTransferTab(
  value: string | null | undefined,
): value is InventoryTransferTab {
  return value === "manual" || value === "batches" || value === "automation";
}

function consumePendingInventoryTransferTab(): InventoryTransferTab | null {
  if (typeof window === "undefined") {
    return null;
  }

  const pendingTab = window.sessionStorage.getItem(
    INVENTORY_TRANSFER_PENDING_TAB_KEY,
  );
  if (!isInventoryTransferTab(pendingTab)) {
    return null;
  }

  window.sessionStorage.removeItem(INVENTORY_TRANSFER_PENDING_TAB_KEY);
  return pendingTab;
}

function getDefaultRuleExpiryDate() {
  const now = new Date();
  return `${now.getFullYear()}-12-31`;
}

function createEmptyRuleForm(): RuleFormState {
  return {
    productId: "",
    sourceStorageId: "",
    destinationStorageId: "",
    minStockLevel: "",
    transferQuantity: "",
    expiresOn: getDefaultRuleExpiryDate(),
    isIndefinite: false,
  };
}

function getProductStockKey(productId: string) {
  return `product:${productId}`;
}

function getBatchStockKey(batchId: string) {
  return `batch:${batchId}`;
}

function getProductStockLines(
  product: TransferSourceProductOption,
): TransferStockLine[] {
  return [
    {
      key: getProductStockKey(product.productId),
      productId: product.productId,
      selectionType: "product",
      availableQuantity: product.availableQuantity,
    },
    ...product.batches.map((batch) => ({
      key: getBatchStockKey(batch.id),
      productId: product.productId,
      selectionType: "batch" as const,
      batchId: batch.id,
      batch,
      availableQuantity: Math.min(batch.quantity, product.availableQuantity),
    })),
  ];
}

function formatDateLabel(value?: string | null) {
  if (!value) {
    return null;
  }

  const parsed = new Date(`${value}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }

  return formatDate(parsed);
}

function getTodayDateKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getRemainingDays(expiresOn?: string | null) {
  if (!expiresOn) {
    return null;
  }

  const today = new Date(`${getTodayDateKey()}T00:00:00`);
  const expiry = new Date(`${expiresOn}T00:00:00`);
  if (Number.isNaN(today.getTime()) || Number.isNaN(expiry.getTime())) {
    return null;
  }

  return Math.ceil(
    (expiry.getTime() - today.getTime()) / (1000 * 60 * 60 * 24),
  );
}

function isRuleExpired(
  rule: Pick<ReorderTransferRule, "expiresOn" | "isIndefinite">,
) {
  return (
    !rule.isIndefinite && !!rule.expiresOn && rule.expiresOn < getTodayDateKey()
  );
}

function buildRuleForm(rule: ReorderTransferRule | null): RuleFormState {
  if (!rule) {
    return createEmptyRuleForm();
  }

  return {
    productId: rule.productId,
    sourceStorageId: rule.sourceStorageId,
    destinationStorageId: rule.destinationStorageId,
    minStockLevel: String(rule.minStockLevel),
    transferQuantity: String(rule.transferQuantity),
    expiresOn: rule.expiresOn || getDefaultRuleExpiryDate(),
    isIndefinite: rule.isIndefinite,
  };
}

export default function InventoryTransfer() {
  const { user, session } = useAuth();
  const canEdit = user?.role === "admin" || user?.role === "staff";
  const { t, i18n } = useTranslation();
  const pageDirection = getLanguageDirection(i18n.language);
  const transferQuantityFormatter = useMemo(
    () =>
      new Intl.NumberFormat(i18n.resolvedLanguage || i18n.language, {
        maximumFractionDigits: 6,
      }),
    [i18n.language, i18n.resolvedLanguage],
  );
  const { activeWorkspace, branchInfo, features, workspaceName } = useWorkspace();
  const networkOnline = useNetworkStatus();
  const canReadRemoteSourceStock = !!activeWorkspace?.id
    && !isLocalWorkspaceMode(activeWorkspace.id)
    && networkOnline;
  const storages = useStorages(activeWorkspace?.id);
  const inventory = useInventory(activeWorkspace?.id);
  const products = useProducts(activeWorkspace?.id, { debugTraceRead: !canReadRemoteSourceStock });
  const stockBatches = useStockBatches(activeWorkspace?.id);
  const reorderRules = useReorderTransferRules(activeWorkspace?.id);
  const { dynamicCodes } = useUnitRegistry(activeWorkspace?.id);
  const { toast } = useToast();
  const [activeTab, setActiveTab] = useState<InventoryTransferTab>(
    () => consumePendingInventoryTransferTab() ?? "manual",
  );

  const [transferTargetsResponse, setTransferTargetsResponse] = useState<{
    workspaceId: string | null;
    targets: TransferWorkspaceOption[];
  }>({ workspaceId: null, targets: [] });
  const [isLoadingTransferTargets, setIsLoadingTransferTargets] = useState(false);
  const [transferTargetsLoadError, setTransferTargetsLoadError] = useState(false);
  const transferTargetsRequestIdRef = useRef(0);
  const transferTargetsLoadedWorkspaceIdRef = useRef<string | null>(null);
  const transferTargetsInFlightWorkspaceIdRef = useRef<string | null>(null);
  const [sourceStorageId, setSourceStorageId] = useState<string>("");
  const sourceSnapshotKey = `${activeWorkspace?.id ?? ""}:${sourceStorageId}`;
  const [remoteSourceSnapshot, setRemoteSourceSnapshot] = useState<{
    key: string;
    status: "loading" | "remote" | "error";
    inventory?: Inventory[];
    products?: Product[];
    stockBatches?: Awaited<ReturnType<typeof fetchStockBatchesForPositionsFromSupabase>>;
  } | null>(null);
  useEffect(() => {
    if (!activeWorkspace?.id || !sourceStorageId || !canReadRemoteSourceStock) {
      setRemoteSourceSnapshot(null);
      return;
    }

    const key = `${activeWorkspace.id}:${sourceStorageId}`;
    let cancelled = false;
    setRemoteSourceSnapshot({ key, status: "loading" });
    void (async () => {
      try {
        const { snapshot, stockBatches } = await runCrudOperation(
          { action: "read", entityKey: "product", workspaceId: activeWorkspace.id },
          async (trace) => {
            const inventory = trace
              ? await trace.measure(
                "crudDebugger.stages.inventoryTransferSourceInventoryRead",
                "network",
                () => fetchInventoryStorageInventoryFromSupabase(activeWorkspace.id, sourceStorageId),
                "crudDebugger.details.inventoryTransferSupabaseRoundTrip",
              )
              : await fetchInventoryStorageInventoryFromSupabase(activeWorkspace.id, sourceStorageId);
            const [products, stockBatches] = await Promise.all([
              trace
                ? trace.measure(
                  "crudDebugger.stages.inventoryTransferProductLoad",
                  "network",
                  () => fetchInventoryStorageProductsFromSupabase(activeWorkspace.id, sourceStorageId, inventory),
                  "crudDebugger.details.inventoryTransferSupabaseRoundTrip",
                )
                : fetchInventoryStorageProductsFromSupabase(activeWorkspace.id, sourceStorageId, inventory),
              trace
                ? trace.measure(
                  "crudDebugger.stages.inventoryTransferStockBatchLoad",
                  "network",
                  () => fetchStockBatchesForPositionsFromSupabase(
                    activeWorkspace.id,
                    inventory.map((row) => row.productId),
                    [sourceStorageId],
                  ),
                  "crudDebugger.details.inventoryTransferSupabaseRoundTrip",
                )
                : fetchStockBatchesForPositionsFromSupabase(
                  activeWorkspace.id,
                  inventory.map((row) => row.productId),
                  [sourceStorageId],
                ),
            ]);
            const snapshot = { inventory, products };
            return { snapshot, stockBatches };
          },
        );
        if (!cancelled) setRemoteSourceSnapshot({ key, status: "remote", ...snapshot, stockBatches });
      } catch {
        if (!cancelled) setRemoteSourceSnapshot({ key, status: "error" });
      }
    })();
    return () => { cancelled = true; };
  }, [activeWorkspace?.id, canReadRemoteSourceStock, sourceStorageId]);
  const currentRemoteSourceSnapshot = remoteSourceSnapshot?.key === sourceSnapshotKey
    ? remoteSourceSnapshot
    : null;
  const hasRemoteStockAuthority = canReadRemoteSourceStock && currentRemoteSourceSnapshot?.status === "remote";
  const [targetWorkspaceId, setTargetWorkspaceId] = useState<string>("");
  const [targetStorageId, setTargetStorageId] = useState<string>("");
  const targetSnapshotKey = `${targetWorkspaceId}:${targetStorageId}`;
  const canReadRemoteDestinationStock = !!activeWorkspace?.id
    && targetWorkspaceId === activeWorkspace.id
    && !!targetStorageId
    && !isLocalWorkspaceMode(targetWorkspaceId)
    && networkOnline;
  const [remoteDestinationSnapshot, setRemoteDestinationSnapshot] = useState<{
    key: string;
    status: "loading" | "remote" | "error";
    inventory?: Inventory[];
  } | null>(null);
  useEffect(() => {
    if (!canReadRemoteDestinationStock) {
      setRemoteDestinationSnapshot(null);
      return;
    }
    const key = targetSnapshotKey;
    let cancelled = false;
    setRemoteDestinationSnapshot({ key, status: "loading" });
    void fetchInventoryStorageSnapshotFromSupabase(targetWorkspaceId, targetStorageId)
      .then((snapshot) => {
        if (!cancelled) setRemoteDestinationSnapshot({ key, status: "remote", inventory: snapshot.inventory });
      })
      .catch(() => {
        if (!cancelled) setRemoteDestinationSnapshot({ key, status: "error" });
      });
    return () => { cancelled = true; };
  }, [canReadRemoteDestinationStock, targetSnapshotKey, targetStorageId, targetWorkspaceId]);
  const currentRemoteDestinationSnapshot = remoteDestinationSnapshot?.key === targetSnapshotKey
    ? remoteDestinationSnapshot
    : null;
  const sourceStorageCardRef = useRef<HTMLDivElement>(null);
  const sourceHighlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isSourceStorageHighlighted, setIsSourceStorageHighlighted] = useState(false);
  const [selectedStockKeys, setSelectedStockKeys] = useState<Set<string>>(
    new Set(),
  );
  const [transferQuantities, setTransferQuantities] = useState<
    Record<string, string>
  >({});
  const shiftProductSelectionRef = useRef(false);
  const [productSearch, setProductSearch] = useState("");
  const [isTransferring, setIsTransferring] = useState(false);
  const [isTransferConfirmationOpen, setIsTransferConfirmationOpen] =
    useState(false);

  const [isRuleDialogOpen, setIsRuleDialogOpen] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [ruleForm, setRuleForm] = useState<RuleFormState>(
    createEmptyRuleForm(),
  );
  const [isSavingRule, setIsSavingRule] = useState(false);
  const [deletingRuleId, setDeletingRuleId] = useState<string | null>(null);

  const productsById = useMemo(
    () => new Map([
      ...products.map((product) => [product.id, product] as const),
      ...(hasRemoteStockAuthority ? (currentRemoteSourceSnapshot?.products ?? []).map((product) => [product.id, product] as const) : []),
    ]),
    [currentRemoteSourceSnapshot, hasRemoteStockAuthority, products],
  );

  const storagesById = useMemo(
    () => new Map(storages.map((storage) => [storage.id, storage] as const)),
    [storages],
  );

  const getStorageDisplayName = (
    storage?: { name: string; isSystem?: boolean | null },
  ) => {
    if (!storage) {
      return t("inventoryTransfer.unknownStorage", "Unknown storage");
    }

    return storage.isSystem
      ? t(`storages.${storage.name.toLowerCase()}`) || storage.name
      : storage.name;
  };

  const currentWorkspaceLabel =
    workspaceName ||
    branchInfo?.branchName ||
    t("inventoryTransfer.workspace", { defaultValue: "Workspace" });
  const sourceWorkspaceId = activeWorkspace?.id ?? "";

  const currentWorkspaceOption = useMemo<TransferWorkspaceOption | null>(() => {
    if (!activeWorkspace) {
      return null;
    }

    return {
      workspaceId: activeWorkspace.id,
      workspaceName: currentWorkspaceLabel,
      workspaceCode: user?.workspaceCode,
      relationType: "current",
      storages: storages.map((storage) => ({
        id: storage.id,
        name: getStorageDisplayName(storage),
        is_primary: storage.isPrimary,
      })),
    };
  }, [activeWorkspace, currentWorkspaceLabel, getStorageDisplayName, storages, user?.workspaceCode]);

  const transferTargets = useMemo(() => {
    const targetsForCurrentWorkspace =
      transferTargetsResponse.workspaceId === activeWorkspace?.id
        ? transferTargetsResponse.targets
        : [];

    if (!currentWorkspaceOption) {
      return targetsForCurrentWorkspace;
    }

    const nextTargets = [currentWorkspaceOption];
    for (const target of targetsForCurrentWorkspace) {
      if (target.workspaceId === currentWorkspaceOption.workspaceId) {
        continue;
      }
      nextTargets.push(target);
    }
    return nextTargets;
  }, [activeWorkspace?.id, currentWorkspaceOption, transferTargetsResponse]);

  const transferTargetsByWorkspaceId = useMemo(
    () =>
      new Map(
        transferTargets.map((target) => [target.workspaceId, target] as const),
      ),
    [transferTargets],
  );
  const targetWorkspaceOption = targetWorkspaceId
    ? transferTargetsByWorkspaceId.get(targetWorkspaceId)
    : undefined;

  const sourceWorkspaceStorages = useMemo(() => {
    if (!sourceWorkspaceId) {
      return [] as TransferWorkspaceOptionStorage[];
    }

    return storages.map((storage) => ({
      id: storage.id,
      name: getStorageDisplayName(storage),
      is_primary: storage.isPrimary,
    }));
  }, [getStorageDisplayName, sourceWorkspaceId, storages]);

  const targetWorkspaceStorages = useMemo(() => {
    if (!targetWorkspaceId) {
      return [] as TransferWorkspaceOptionStorage[];
    }

    if (activeWorkspace && targetWorkspaceId === activeWorkspace.id) {
      return storages.map((storage) => ({
        id: storage.id,
        name: getStorageDisplayName(storage),
        is_primary: storage.isPrimary,
      }));
    }

    return targetWorkspaceOption?.storages ?? [];
  }, [
    activeWorkspace,
    getStorageDisplayName,
    storages,
    targetWorkspaceId,
    targetWorkspaceOption?.storages,
  ]);

  const sourceProducts = useMemo(
    () => {
      const batchesByProductId = new Map<string, StockBatch[]>();
      const sourceBatchRows = canReadRemoteSourceStock
        ? currentRemoteSourceSnapshot?.stockBatches ?? []
        : stockBatches;
      for (const batch of sourceBatchRows) {
        if (
          batch.storageId !== sourceStorageId ||
          batch.isDeleted ||
          batch.quantity <= 0
        ) {
          continue;
        }

        const rows = batchesByProductId.get(batch.productId) ?? [];
        rows.push(batch);
        batchesByProductId.set(batch.productId, rows);
      }

      for (const rows of batchesByProductId.values()) {
        rows.sort((left, right) =>
          (left.expiryDate ?? "9999-12-31").localeCompare(
            right.expiryDate ?? "9999-12-31",
          ) ||
          left.createdAt.localeCompare(right.createdAt) ||
          left.batchNumber.localeCompare(right.batchNumber),
        );
      }

      const sourceInventory = canReadRemoteSourceStock
        ? currentRemoteSourceSnapshot?.inventory ?? []
        : inventory.filter((row) => row.storageId === sourceStorageId && row.quantity > 0);
      const sourceProductsById = new Map([
        ...products.map((product) => [product.id, product] as const),
        ...(canReadRemoteSourceStock ? (currentRemoteSourceSnapshot?.products ?? []).map((product) => [product.id, product] as const) : []),
      ]);

      return sourceInventory
        .filter((row) => row.storageId === sourceStorageId && row.quantity > 0)
        .map((row) => {
          const product = sourceProductsById.get(row.productId);
          if (!product || product.isDeleted) {
            return null;
          }

          const batches = batchesByProductId.get(product.id) ?? [];

          return {
            productId: product.id,
            sku: product.sku,
            name: product.name,
            imageUrl: product.imageUrl,
            unit: product.unit,
            availableQuantity: row.quantity,
            batches,
          };
        })
        .filter(
          (
            entry,
          ): entry is TransferSourceProductOption => !!entry,
        )
        .sort((left, right) => left.name.localeCompare(right.name));
    },
    [canReadRemoteSourceStock, currentRemoteSourceSnapshot, inventory, products, sourceStorageId, stockBatches],
  );
  const isSourceProductsLoading = Boolean(sourceWorkspaceId && sourceStorageId) && (
    canReadRemoteSourceStock
      ? !currentRemoteSourceSnapshot || currentRemoteSourceSnapshot.status === "loading"
      : products.isLoading || inventory.isLoading || stockBatches.isLoading
  );

  const filteredSourceProducts = useMemo(() => {
    const query = productSearch.trim().toLowerCase();
    if (!query) {
      return sourceProducts;
    }

    return sourceProducts.filter((product) =>
      [product.name, product.sku].some((value) =>
        value.toLowerCase().includes(query),
      ),
    );
  }, [productSearch, sourceProducts]);

  const availableTargetStorages = useMemo(
    () =>
      targetWorkspaceStorages.filter(
        (storage) =>
          sourceWorkspaceId !== targetWorkspaceId ||
          storage.id !== sourceStorageId,
      ),
    [
      sourceStorageId,
      sourceWorkspaceId,
      targetWorkspaceId,
      targetWorkspaceStorages,
    ],
  );

  const activeRules = useMemo(
    () => reorderRules.filter((rule) => !isRuleExpired(rule)),
    [reorderRules],
  );

  const selectedProduct = ruleForm.productId
    ? productsById.get(ruleForm.productId)
    : undefined;

  const ruleSourceProducts = useMemo(
    () =>
      inventory
        .filter(
          (row) =>
            row.storageId === ruleForm.sourceStorageId && row.quantity > 0,
        )
        .map((row) => {
          const product = products.find((entry) => entry.id === row.productId);
          if (!product || product.isDeleted) {
            return null;
          }

          return { row, product };
        })
        .filter(
            (
              entry,
            ): entry is { row: (typeof inventory)[number]; product: (typeof products)[number] } =>
            !!entry,
        )
        .sort((left, right) =>
          left.product.name.localeCompare(right.product.name),
        ),
    [inventory, products, ruleForm.sourceStorageId],
  );

  const sourceStockLines = useMemo(
    () => sourceProducts.flatMap(getProductStockLines),
    [sourceProducts],
  );

  const selectedTransferLines = useMemo(
    () =>
      sourceStockLines
        .filter((line) => selectedStockKeys.has(line.key))
        .map((line) => ({
          ...line,
          quantity: Number(transferQuantities[line.key] || 0),
        })),
    [selectedStockKeys, sourceStockLines, transferQuantities],
  );

  const selectedTransferItems = useMemo(
    () =>
      sourceProducts
        .map((product) => {
          const selectedLines = selectedTransferLines.filter(
            (line) => line.productId === product.productId,
          );
          if (selectedLines.length === 0) {
            return null;
          }

          const selectedProductLine = selectedLines.find(
            (line) => line.selectionType === "product",
          );
          if (selectedProductLine) {
            return {
              productId: product.productId,
              productName: product.name,
              imageUrl: product.imageUrl,
              unit: product.unit,
              availableQuantity: product.availableQuantity,
              quantity: selectedProductLine.quantity,
              batchSelections: undefined,
            };
          }

          return {
            productId: product.productId,
            productName: product.name,
            imageUrl: product.imageUrl,
            unit: product.unit,
            availableQuantity: product.availableQuantity,
            quantity: selectedLines.reduce(
              (sum, line) => sum + line.quantity,
              0,
            ),
            batchSelections: selectedLines
              .filter(
                (
                  line,
                ): line is typeof line & { batchId: string } =>
                  line.selectionType === "batch" && !!line.batchId,
              )
              .map((line) => ({
                batchId: line.batchId,
                quantity: line.quantity,
              })),
          };
        })
        .filter(
          (
            item,
          ): item is NonNullable<typeof item> => !!item,
        ),
    [selectedTransferLines, sourceProducts],
  );

  const isDestinationCurrentWorkspace =
    Boolean(activeWorkspace) && targetWorkspaceId === activeWorkspace?.id;
  const destinationInventoryByProductId = useMemo(() => {
    const quantities = new Map<string, number>();
    if (!isDestinationCurrentWorkspace || !targetStorageId) {
      return quantities;
    }

    const destinationInventory = canReadRemoteDestinationStock
      ? currentRemoteDestinationSnapshot?.inventory ?? []
      : inventory;
    for (const row of destinationInventory) {
      if (row.storageId !== targetStorageId || row.isDeleted) {
        continue;
      }
      quantities.set(
        row.productId,
        roundQuantity((quantities.get(row.productId) ?? 0) + row.quantity),
      );
    }

    return quantities;
  }, [canReadRemoteDestinationStock, currentRemoteDestinationSnapshot, inventory, isDestinationCurrentWorkspace, targetStorageId]);
  const transferImpactItems = useMemo(
    () =>
      selectedTransferItems.filter(
        (item) =>
          isPositiveQuantity(item.quantity) &&
          item.quantity - item.availableQuantity <= QUANTITY_EPSILON,
      ),
    [selectedTransferItems],
  );
  const transferImpactRows = useMemo(
    () =>
      transferImpactItems.map((item) => {
        const destinationBefore =
          destinationInventoryByProductId.get(item.productId) ?? 0;
        return {
          ...item,
          sourceAfter: roundQuantity(
            Math.max(0, item.availableQuantity - item.quantity),
          ),
          destinationBefore,
          destinationAfter: roundQuantity(destinationBefore + item.quantity),
        };
      }),
    [destinationInventoryByProductId, transferImpactItems],
  );
  const showTransferImpactPreview =
    isDestinationCurrentWorkspace &&
    (!canReadRemoteDestinationStock || currentRemoteDestinationSnapshot?.status === "remote") &&
    sourceStorageId !== "" &&
    targetStorageId !== "" &&
    sourceStorageId !== targetStorageId &&
    transferImpactRows.length > 0;
  const isTransferDestinationReady = Boolean(
    sourceWorkspaceId &&
      sourceStorageId &&
      targetWorkspaceId &&
      targetStorageId,
  );
  const sourceCardOrderClass =
    pageDirection === "rtl" ? "order-1 lg:order-3" : "order-1 lg:order-1";
  const productsCardOrderClass = "order-2 lg:order-2";
  const destinationCardOrderClass =
    pageDirection === "rtl" ? "order-3 lg:order-1" : "order-3 lg:order-3";

  const areAllProductRowsSelected =
    filteredSourceProducts.length > 0 &&
    filteredSourceProducts.every((product) =>
      selectedStockKeys.has(getProductStockKey(product.productId)),
    );

  const automationStats = useMemo(() => {
    const triggeredToday = activeRules.filter((rule) =>
      rule.lastTriggeredAt?.startsWith(getTodayDateKey()),
    ).length;
    const indefiniteCount = activeRules.filter(
      (rule) => rule.isIndefinite,
    ).length;
    const expiringSoonCount = activeRules.filter((rule) => {
      const remainingDays = getRemainingDays(rule.expiresOn);
      return remainingDays !== null && remainingDays >= 0 && remainingDays <= 7;
    }).length;

    return {
      activeCount: activeRules.length,
      triggeredToday,
      indefiniteCount,
      expiringSoonCount,
    };
  }, [activeRules]);

  const automationTabCountLabel =
    automationStats.activeCount > 99
      ? "99+"
      : String(automationStats.activeCount);

  const showTransferActionError = (
    error: unknown,
    fallbackDescription: string,
  ) => {
    const normalized = normalizeSupabaseActionError(error);
    console.error("[InventoryTransfer] Transfer action failed", {
      workspaceId: activeWorkspace?.id ?? null,
      sourceStorageId,
      destinationWorkspaceId: targetWorkspaceId,
      destinationStorageId: targetStorageId,
      productIds: selectedTransferItems.map((item) => item.productId),
      rawError: error,
      error: {
        name: normalized.name,
        message: normalized.message,
        stack: normalized.stack,
        code: (normalized as Error & { code?: unknown }).code,
        status: (normalized as Error & { status?: unknown }).status,
      },
    });
    if (isRetriableWebRequestError(normalized)) {
      toast({
        title: t("inventoryTransfer.connectionErrorTitle", {
          defaultValue: "Connection problem",
        }),
        description: t("inventoryTransfer.connectionError", {
          defaultValue: "The transfer could not be completed. Check your connection and try again.",
        }),
        variant: "destructive",
      });
      return;
    }

    const originalMessage =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : error && typeof error === "object" && "message" in error
            ? String((error as { message?: unknown }).message ?? "")
            : "";
    const message = originalMessage || normalized.message;
    const crossWorkspaceStockError = message.match(
      /^Insufficient inventory for ["“]?(.+?)["”]? in the selected source storage\.?$/i,
    );
    const inventoryStockError = message.match(
      /^Insufficient inventory for (.+) in storage (.+?)(?:\.)?$/i,
    );
    let localizedDescription: string | null = null;

    if (message === t("inventory.offline.dependencyPending")) {
      localizedDescription = message;
    } else if (crossWorkspaceStockError) {
      localizedDescription = t("inventoryTransfer.productStockChanged", {
        product: crossWorkspaceStockError[1],
        storage: getStorageDisplayName(storagesById.get(sourceStorageId)),
        defaultValue: "Stock for {{product}} changed and is no longer sufficient in {{storage}}. Refresh inventory and try again.",
      });
    } else if (inventoryStockError) {
      localizedDescription = t("inventoryTransfer.productStockChanged", {
        product: inventoryStockError[1],
        storage:
          inventoryStockError[2] === "Unknown storage"
            ? t("inventoryTransfer.unknownStorage", { defaultValue: "Unknown storage" })
            : inventoryStockError[2],
        defaultValue: "Stock for {{product}} changed and is no longer sufficient in {{storage}}. Refresh inventory and try again.",
      });
    } else if (/source and destination storages must be different/i.test(message)) {
      localizedDescription = t("inventoryTransfer.destinationSameAsSource", {
        defaultValue: "Choose a destination storage different from the source storage.",
      });
    } else if (/workspace and storage are required for a transfer/i.test(message)) {
      localizedDescription = t("inventoryTransfer.destinationSelectionRequired", {
        defaultValue: "Choose a source storage, destination workspace, and destination storage before transferring.",
      });
    } else if (/at least one product must be selected/i.test(message)) {
      localizedDescription = t("inventoryTransfer.noProductsSelected", {
        defaultValue: "Select at least one product to transfer.",
      });
    } else if (/each transfer product must have a valid quantity/i.test(message)) {
      const product = selectedTransferItems[0]?.productName;
      localizedDescription = product
        ? t("inventoryTransfer.invalidQuantity", {
            product,
            defaultValue: "Enter a valid transfer quantity for {{product}}.",
          })
        : t("inventoryTransfer.couldNotComplete", {
            defaultValue: "The transfer couldn't be completed. Check the selected products and quantities, then try again.",
          });
    } else if (/transfer quantity must be greater than zero|batch transfer quantity must be greater than zero/i.test(message)) {
      const product = selectedTransferItems[0]?.productName ?? "";
      localizedDescription = t("inventoryTransfer.quantityMustBePositive", {
        product,
        defaultValue: "Transfer quantity for {{product}} must be greater than zero.",
      });
    } else if (/inventory changed on another device|stock changed/i.test(message)) {
      localizedDescription = t("inventoryTransfer.stockChanged", {
        defaultValue: "Stock changed while you were preparing the transfer. Refresh inventory and try again.",
      });
    } else if (/one or more selected batches are no longer available|batch (?:selection|allocation) is missing (?:a )?batch id/i.test(message)) {
      localizedDescription = t("inventoryTransfer.batchNoLongerAvailable", {
        defaultValue: "A selected batch is no longer available. Refresh inventory and select it again.",
      });
    } else if (/batch (.+) does not have enough stock/i.test(message)) {
      localizedDescription = t("inventoryTransfer.batchStockChanged", {
        batch: message.match(/batch (.+) does not have enough stock/i)?.[1] ?? "",
        defaultValue: "Batch {{batch}} no longer has enough stock. Refresh inventory and try again.",
      });
    } else if (/insufficient inventory|insufficient regular stock/i.test(message)) {
      const product = selectedTransferItems.length === 1
        ? selectedTransferItems[0].productName
        : null;
      localizedDescription = product
        ? t("inventoryTransfer.productStockChanged", {
            product,
            storage: getStorageDisplayName(storagesById.get(sourceStorageId)),
            defaultValue: "Stock for {{product}} changed and is no longer sufficient in {{storage}}. Refresh inventory and try again.",
          })
        : t("inventoryTransfer.selectedProductsStockChanged", {
            storage: getStorageDisplayName(storagesById.get(sourceStorageId)),
            defaultValue: "One or more selected products no longer have enough stock in {{storage}}. Refresh inventory and try again.",
          });
    } else if (/destination batch .+ has different pricing or dates/i.test(message)) {
      localizedDescription = t("inventoryTransfer.destinationBatchMismatch", {
        batch: message.match(/destination batch (.+) has different pricing or dates/i)?.[1] ?? "",
        defaultValue: "Batch {{batch}} cannot be added to the destination because its pricing or dates differ.",
      });
    } else if (/selected batch quantity exceeds the transfer quantity/i.test(message)) {
      const product = selectedTransferItems[0]?.productName ?? "";
      localizedDescription = t("inventoryTransfer.batchQuantityExceedsTransfer", {
        product,
        defaultValue: "Selected batch quantities exceed the transfer quantity for {{product}}.",
      });
    } else if (/the transfer could not be confirmed by the server/i.test(message)) {
      localizedDescription = t("inventoryTransfer.transferNotConfirmed", {
        defaultValue: "The transfer could not be confirmed. Refresh inventory and try again.",
      });
    }

    toast({
      title: t("common.error", { defaultValue: "Error" }),
      description:
        localizedDescription ||
        fallbackDescription ||
        t("inventoryTransfer.couldNotComplete", {
          defaultValue: "The transfer couldn't be completed. Check the selected products and quantities, then try again.",
        }),
      variant: "destructive",
    });
  };

  const getWorkspaceOptionLabel = (option: TransferWorkspaceOption) => {
    const relationLabel =
      option.relationType === "current"
        ? branchInfo?.isBranch
          ? t("inventoryTransfer.currentBranch", {
            defaultValue: "Current Branch",
          })
          : t("inventoryTransfer.currentWorkspace", {
            defaultValue: "Current Workspace",
          })
        : option.relationType === "source"
          ? t("inventoryTransfer.sourceWorkspace", {
            defaultValue: "Source Workspace",
          })
          : t("branches.title", { defaultValue: "Branch" });

    return `${option.workspaceName}${option.workspaceCode ? ` (${option.workspaceCode})` : ""
      } - ${relationLabel}`;
  };

  const getWorkspaceNameById = (workspaceId?: string | null) =>
    transferTargetsByWorkspaceId.get(workspaceId ?? "")?.workspaceName ||
    currentWorkspaceLabel;

  useEffect(() => {
    transferTargetsRequestIdRef.current += 1;
    transferTargetsLoadedWorkspaceIdRef.current = null;
    transferTargetsInFlightWorkspaceIdRef.current = null;
    setTransferTargetsResponse({
      workspaceId: activeWorkspace?.id ?? null,
      targets: [],
    });
    setIsLoadingTransferTargets(false);
    setTransferTargetsLoadError(false);
  }, [activeWorkspace?.id, canEdit]);

  const loadTransferTargets = async () => {
    const workspaceId = activeWorkspace?.id;
    if (
      !canEdit ||
      !workspaceId ||
      transferTargetsLoadedWorkspaceIdRef.current === workspaceId ||
      transferTargetsInFlightWorkspaceIdRef.current === workspaceId
    ) {
      return;
    }

    const requestId = ++transferTargetsRequestIdRef.current;
    transferTargetsInFlightWorkspaceIdRef.current = workspaceId;
    setIsLoadingTransferTargets(true);
    setTransferTargetsLoadError(false);

    try {
      const { data, error } = await invokeWorkspaceAccess<{ targets?: TransferWorkspaceOption[] }>({
        label: "inventoryTransfer.targets",
        fallbackAccessToken: session?.access_token,
        timeoutMs: 20000,
        body: {
          action: "list-inventory-transfer-targets",
        },
      });

      if (error) {
        throw error;
      }

      if (requestId === transferTargetsRequestIdRef.current) {
        setTransferTargetsResponse({
          workspaceId,
          targets: data?.targets ?? [],
        });
        transferTargetsLoadedWorkspaceIdRef.current = workspaceId;
      }
    } catch (error) {
      console.error("[InventoryTransfer] Failed to load transfer targets:", error);
      if (requestId === transferTargetsRequestIdRef.current) {
        setTransferTargetsResponse({ workspaceId, targets: [] });
        setTransferTargetsLoadError(true);
      }
    } finally {
      if (requestId === transferTargetsRequestIdRef.current) {
        transferTargetsInFlightWorkspaceIdRef.current = null;
        setIsLoadingTransferTargets(false);
      }
    }
  };

  useEffect(() => {
    if (!activeWorkspace) {
      setTargetWorkspaceId("");
      return;
    }

    setTargetWorkspaceId(activeWorkspace.id);
  }, [activeWorkspace?.id]);

  useEffect(() => {
    if (!sourceWorkspaceId) {
      setSourceStorageId("");
      return;
    }

    setSourceStorageId((current) =>
      sourceWorkspaceStorages.some((storage) => storage.id === current)
        ? current
        : "",
    );
  }, [sourceWorkspaceId, sourceWorkspaceStorages]);

  useEffect(() => {
    if (!targetWorkspaceId) {
      setTargetStorageId("");
      return;
    }

    setTargetStorageId((current) => {
      if (availableTargetStorages.some((storage) => storage.id === current)) {
        return current;
      }

      return "";
    });
  }, [availableTargetStorages, targetWorkspaceId]);

  useEffect(
    () => () => {
      if (sourceHighlightTimeoutRef.current) {
        clearTimeout(sourceHighlightTimeoutRef.current);
      }
    },
    [],
  );

  const highlightSourceStorage = () => {
    setIsSourceStorageHighlighted(true);
    if (sourceHighlightTimeoutRef.current) {
      clearTimeout(sourceHighlightTimeoutRef.current);
    }
    sourceHighlightTimeoutRef.current = setTimeout(() => {
      setIsSourceStorageHighlighted(false);
      sourceHighlightTimeoutRef.current = null;
    }, 1800);

    const sourceCard = sourceStorageCardRef.current;
    sourceCard?.scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => {
      sourceCard
        ?.querySelector<HTMLElement>("button")
        ?.focus({ preventScroll: true });
    }, 250);
  };

  useEffect(() => {
    const pendingTab = consumePendingInventoryTransferTab();
    if (pendingTab) {
      setActiveTab(pendingTab);
    }

    const handleOpenTab = (event: Event) => {
      const requestedTab = (event as CustomEvent<{ tab?: string }>).detail?.tab;
      if (isInventoryTransferTab(requestedTab)) {
        setActiveTab(requestedTab);
      }
    };

    window.addEventListener(
      INVENTORY_TRANSFER_TAB_EVENT,
      handleOpenTab as EventListener,
    );
    return () =>
      window.removeEventListener(
        INVENTORY_TRANSFER_TAB_EVENT,
        handleOpenTab as EventListener,
      );
  }, []);

  const resetRuleDialog = () => {
    setEditingRuleId(null);
    setRuleForm(createEmptyRuleForm());
    setIsSavingRule(false);
  };

  const handleRuleDialogChange = (open: boolean) => {
    setIsRuleDialogOpen(open);
    if (!open) {
      resetRuleDialog();
    }
  };

  const openNewRuleDialog = () => {
    setEditingRuleId(null);
    setRuleForm(createEmptyRuleForm());
    setIsRuleDialogOpen(true);
  };

  const openEditRuleDialog = (rule: ReorderTransferRule) => {
    setEditingRuleId(rule.id);
    setRuleForm(buildRuleForm(rule));
    setIsRuleDialogOpen(true);
  };

  const resetTransferSelection = () => {
    setSelectedStockKeys(new Set());
    setTransferQuantities({});
  };

  const getTransferValidationError = (): string | null => {
    if (!activeWorkspace || !sourceStorageId || !targetWorkspaceId || !targetStorageId) {
      return t("inventoryTransfer.destinationSelectionRequired", {
        defaultValue: "Choose a source storage, destination workspace, and destination storage before transferring.",
      });
    }

    if (sourceWorkspaceId === targetWorkspaceId && sourceStorageId === targetStorageId) {
      return t("inventoryTransfer.destinationSameAsSource", {
        defaultValue: "Choose a destination storage different from the source storage.",
      });
    }

    if (canReadRemoteSourceStock && (!currentRemoteSourceSnapshot || currentRemoteSourceSnapshot.status === "loading")) {
      return t("common.loading", { defaultValue: "Loading..." });
    }
    if (canReadRemoteSourceStock && currentRemoteSourceSnapshot?.status === "error") {
      return t("inventory.errors.authoritativeReadFailed", {
        defaultValue: "Could not verify current inventory. Refresh and try again.",
      });
    }

    const currentStockKeys = new Set(sourceStockLines.map((line) => line.key));
    const unavailableKey = Array.from(selectedStockKeys).find(
      (key) => !currentStockKeys.has(key),
    );
    if (unavailableKey) {
      if (unavailableKey.startsWith("product:")) {
        const productId = unavailableKey.slice("product:".length);
        const product = productsById.get(productId);
        if (product) {
          return t("inventoryTransfer.productNoStock", {
            product: product.name,
            storage: getStorageDisplayName(storagesById.get(sourceStorageId)),
            defaultValue: "{{product}} has no available stock in {{storage}}.",
          });
        }
      }

      return t("inventoryTransfer.selectedStockUnavailable", {
        defaultValue: "A selected product or batch is no longer available in the source storage. Refresh inventory and select it again.",
      });
    }

    if (sourceProducts.length === 0) {
      return t("inventoryTransfer.sourceStorageEmpty", {
        storage: getStorageDisplayName(storagesById.get(sourceStorageId)),
        defaultValue: "No products with available stock were found in {{storage}}.",
      });
    }

    if (selectedTransferLines.length === 0) {
      return t("inventoryTransfer.noProductsSelected", {
        defaultValue: "Select at least one product to transfer.",
      });
    }

    for (const line of selectedTransferLines) {
      const product = productsById.get(line.productId);
      const productName = product?.name ?? line.productId;
      const unit = product?.unit ?? "";
      const unitLabel = getProductUnitLabel(unit, t);
      if (!hasRemoteStockAuthority && line.availableQuantity <= QUANTITY_EPSILON) {
        return t(
          line.selectionType === "batch"
            ? "inventoryTransfer.selectedStockUnavailable"
            : "inventoryTransfer.productNoStock",
          {
            product: productName,
            storage: getStorageDisplayName(storagesById.get(sourceStorageId)),
            defaultValue:
              line.selectionType === "batch"
                ? "A selected product or batch is no longer available in the source storage. Refresh inventory and select it again."
                : "{{product}} has no available stock in {{storage}}.",
          },
        );
      }

      const rawQuantity = transferQuantities[line.key] ?? "";
      if (!rawQuantity.trim()) {
        return t("inventoryTransfer.quantityRequired", {
          product: productName,
          defaultValue: "Enter a transfer quantity for {{product}}.",
        });
      }

      const quantity = Number(rawQuantity);
      if (!Number.isFinite(quantity)) {
        return t("inventoryTransfer.invalidQuantity", {
          product: productName,
          defaultValue: "Enter a valid transfer quantity for {{product}}.",
        });
      }
      if (!isPositiveQuantity(quantity)) {
        return t("inventoryTransfer.quantityMustBePositive", {
          product: productName,
          defaultValue: "Transfer quantity for {{product}} must be greater than zero.",
        });
      }
      if (!hasRemoteStockAuthority && quantity - line.availableQuantity > QUANTITY_EPSILON) {
        if (line.selectionType === "batch" && line.batch) {
          return t("inventoryTransfer.batchQuantityExceedsStock", {
            batch: line.batch.batchNumber,
            product: productName,
            defaultValue: "Batch {{batch}} does not have enough stock for {{product}}.",
          });
        }

        return t("inventoryTransfer.productQuantityExceedsStock", {
          product: productName,
          quantity: `${transferQuantityFormatter.format(quantity)}${unitLabel ? ` ${unitLabel}` : ""}`,
          available: `${transferQuantityFormatter.format(line.availableQuantity)}${unitLabel ? ` ${unitLabel}` : ""}`,
          defaultValue: "Requested {{quantity}} for {{product}}, but only {{available}} is available in the source storage.",
        });
      }
    }

    for (const item of selectedTransferItems) {
      if (!hasRemoteStockAuthority && item.quantity - item.availableQuantity > QUANTITY_EPSILON) {
        const unitLabel = getProductUnitLabel(item.unit, t);
        return t("inventoryTransfer.productQuantityExceedsStock", {
          product: item.productName,
          quantity: `${transferQuantityFormatter.format(item.quantity)}${unitLabel ? ` ${unitLabel}` : ""}`,
          available: `${transferQuantityFormatter.format(item.availableQuantity)}${unitLabel ? ` ${unitLabel}` : ""}`,
          defaultValue: "Requested {{quantity}} for {{product}}, but only {{available}} is available in the source storage.",
        });
      }
    }

    return null;
  };

  const showTransferValidationError = (description: string) => {
    toast({
      title: t("common.error", { defaultValue: "Error" }),
      description,
      variant: "destructive",
    });
  };

  const toggleStockLine = (line: TransferStockLine) => {
    const isSelected = selectedStockKeys.has(line.key);
    const productKey = getProductStockKey(line.productId);
    setSelectedStockKeys((previous) => {
      const next = new Set(previous);

      if (isSelected) {
        next.delete(line.key);
      } else {
        next.delete(productKey);
        next.add(line.key);
      }

      return next;
    });
  };

  const toggleProduct = (
    product: TransferSourceProductOption,
    fillAvailableQuantity = false,
  ) => {
    const lines = getProductStockLines(product);
    const productLine = lines.find((line) => line.selectionType === "product");
    if (!productLine) {
      return;
    }

    const isSelected = selectedStockKeys.has(productLine.key);

    setSelectedStockKeys((previous) => {
      const next = new Set(previous);

      if (isSelected) {
        next.delete(productLine.key);
        return next;
      }

      for (const line of lines) {
        next.delete(line.key);
      }
      next.add(productLine.key);
      return next;
    });

    if (fillAvailableQuantity) {
      setTransferQuantities((previous) => ({
        ...previous,
        [productLine.key]: String(productLine.availableQuantity),
      }));
    }
  };

  const selectAllProducts = (fillAvailableQuantities = false) => {
    const visibleStockLines = filteredSourceProducts.flatMap(
      getProductStockLines,
    );
    const productLines = filteredSourceProducts.map(
      (product) => getProductStockLines(product)[0],
    );
    const areAllSelected =
      productLines.length > 0 &&
      productLines.every((line) => selectedStockKeys.has(line.key));
    if (areAllSelected) {
      setSelectedStockKeys((previous) => {
        const next = new Set(previous);
        for (const line of visibleStockLines) {
          next.delete(line.key);
        }
        return next;
      });
      return;
    }

    setSelectedStockKeys((previous) => {
      const next = new Set(previous);
      for (const line of visibleStockLines) {
        next.delete(line.key);
      }
      for (const line of productLines) {
        next.add(line.key);
      }
      return next;
    });

    if (fillAvailableQuantities) {
      setTransferQuantities((previous) => {
        const next = { ...previous };
        for (const line of productLines) {
          next[line.key] = String(line.availableQuantity);
        }
        return next;
      });
    }
  };

  const handleTransfer = async () => {
    const validationError = getTransferValidationError();
    if (validationError) {
      showTransferValidationError(validationError);
      return;
    }
    if (!activeWorkspace) return;

    setIsTransferConfirmationOpen(false);
    setIsTransferring(true);

    const progressToast = toast({
      title: t("inventoryTransfer.progressTitle", "Transferring inventory"),
      description: (
        <ProgressToast
          fraction={0}
          stageKey="inventoryTransfer.progressPreparing"
          indeterminate
        />
      ),
      duration: 600000,
      placement: "floating",
    });

    const updateProgressToast = (
      progress: {
        fraction?: number;
        stageKey: string;
        page?: number;
        total?: number;
        indeterminate?: boolean;
      },
    ) => {
      progressToast.update({
        id: progressToast.id,
        title: t("inventoryTransfer.progressTitle", "Transferring inventory"),
        description: <ProgressToast {...progress} />,
        duration: 600000,
        placement: "floating",
      });
    };

    try {
      const movedCount = await runCrudOperation(
        { action: "create", entityKey: "inventoryTransfer", workspaceId: activeWorkspace.id },
        async (trace) => {
          const measure = <T,>(
            labelKey: string,
            layer: "application" | "data" | "network" | "persistence" | "response",
            work: () => Promise<T> | T,
            detailsKey?: string,
          ) => trace ? trace.measure(labelKey, layer, work, detailsKey) : Promise.resolve(work());
          const isCurrentWorkspaceTransfer =
            sourceWorkspaceId === activeWorkspace.id &&
            targetWorkspaceId === activeWorkspace.id;
          let movedCount = 0;
          let committedTransfer: {
            inventory?: Inventory[];
            stockBatches?: StockBatch[];
          } | null = null;

          if (isCurrentWorkspaceTransfer) {
            const result = await transferInventoryBetweenStorages(
              activeWorkspace.id,
              sourceStorageId,
              targetStorageId,
              selectedTransferItems.map((item) => ({
                productId: item.productId,
                quantity: item.quantity,
                batchSelections: item.batchSelections,
              })),
              (stage) => {
                updateProgressToast({
                  stageKey: inventoryTransferProgressStageKeys[stage],
                  indeterminate: true,
                });
              },
              trace,
            );
            movedCount = result.movedCount;
            committedTransfer = result;
          } else {
            if (
              canReadRemoteSourceStock &&
              (await hasPendingOfflineStockOperations(sourceWorkspaceId) ||
                await hasPendingOfflineStockOperations(targetWorkspaceId))
            ) {
              throw new Error(t("inventory.offline.dependencyPending"));
            }
            updateProgressToast({
              stageKey: "inventoryTransfer.progressSendingRequest",
              indeterminate: true,
            });
            const transferBatchId = crypto.randomUUID();
            trace?.setEntityId(transferBatchId);
            const { data, error } = await measure(
              "crudDebugger.stages.inventoryTransferRemoteRequest",
              "network",
              () => invokeWorkspaceAccess<CrossWorkspaceTransferResponse>({
                label: "inventoryTransfer.crossWorkspaceTransfer",
                fallbackAccessToken: session?.access_token,
                timeoutMs: 40000,
                body: {
                  action: "transfer-inventory-between-workspaces",
                  transferBatchId,
                  sourceWorkspaceId,
                  sourceStorageId,
                  destinationWorkspaceId: targetWorkspaceId,
                  destinationStorageId: targetStorageId,
                  items: selectedTransferItems.map((item) => ({
                    productId: item.productId,
                    quantity: item.quantity,
                    batchAllocations: item.batchSelections,
                  })),
                },
              }),
              "crudDebugger.details.inventoryTransferSupabaseRoundTrip",
            );

            if (error) {
              throw error;
            }

            movedCount = Number(
              data?.moved_products_count ?? selectedTransferItems.length,
            );

            updateProgressToast({
              stageKey: "inventoryTransfer.progressSavingActivity",
              indeterminate: true,
            });
            try {
              await measure(
                "crudDebugger.stages.inventoryTransferActivityCache",
                "persistence",
                () => saveCrossWorkspaceTransferActivity(activeWorkspace.id, data),
                "crudDebugger.details.inventoryTransferLocalCache",
              );
            } catch (cacheError) {
              console.error(
                "[InventoryTransfer] The server committed the transfer, but its local cache could not be refreshed:",
                cacheError,
              );
            }

            if (
              sourceWorkspaceId === activeWorkspace.id ||
              targetWorkspaceId === activeWorkspace.id
            ) {
              updateProgressToast({
                stageKey: "inventoryTransfer.progressRefreshingInventory",
                indeterminate: true,
              });
              await measure(
                "crudDebugger.stages.inventoryTransferWorkspaceRefresh",
                "network",
                () => Promise.all([
                  fetchInventoryWorkspaceFromSupabase(activeWorkspace.id),
                  refreshStockBatchesFromSupabase(activeWorkspace.id),
                ]),
                "crudDebugger.details.inventoryTransferSupabaseRoundTrip",
              );
            }
          }

          if (canReadRemoteSourceStock && sourceStorageId) {
            const sourceKey = `${activeWorkspace.id}:${sourceStorageId}`;
            if (
              isCurrentWorkspaceTransfer &&
              committedTransfer?.inventory &&
              currentRemoteSourceSnapshot?.status === "remote" &&
              currentRemoteSourceSnapshot.inventory
            ) {
              setRemoteSourceSnapshot((previous) => previous?.key === sourceKey && previous.status === "remote"
                ? {
                    ...previous,
                    inventory: mergeTransferInventoryRows(
                      previous.inventory ?? [],
                      committedTransfer!.inventory!,
                      sourceStorageId,
                    ),
                    stockBatches: mergeTransferStockBatchRows(
                      previous.stockBatches ?? [],
                      committedTransfer!.stockBatches ?? [],
                      sourceStorageId,
                    ),
                  }
                : previous);
            } else {
              updateProgressToast({
                stageKey: "inventoryTransfer.progressRefreshingSource",
                indeterminate: true,
              });
              try {
                await measure(
                  "crudDebugger.stages.inventoryTransferSourceRefresh",
                  "network",
                  async () => {
                    const snapshot = await fetchInventoryStorageSnapshotFromSupabase(
                      activeWorkspace.id,
                      sourceStorageId,
                    );
                    const stockBatches = await fetchStockBatchesForPositionsFromSupabase(
                      activeWorkspace.id,
                      snapshot.inventory.map((row) => row.productId),
                      [sourceStorageId],
                    );
                    setRemoteSourceSnapshot({
                      key: sourceKey,
                      status: "remote",
                      ...snapshot,
                      stockBatches,
                    });
                  },
                  "crudDebugger.details.inventoryTransferSupabaseRoundTrip",
                );
              } catch (refreshError) {
                console.error(
                  "[InventoryTransfer] Transfer succeeded but the source stock refresh failed:",
                  refreshError,
                );
              }
            }
          }
          if (canReadRemoteDestinationStock && targetWorkspaceId && targetStorageId) {
            const destinationKey = `${targetWorkspaceId}:${targetStorageId}`;
            if (
              isCurrentWorkspaceTransfer &&
              committedTransfer?.inventory &&
              currentRemoteDestinationSnapshot?.status === "remote" &&
              currentRemoteDestinationSnapshot.inventory
            ) {
              setRemoteDestinationSnapshot((previous) => previous?.key === destinationKey && previous.status === "remote"
                ? {
                    ...previous,
                    inventory: mergeTransferInventoryRows(
                      previous.inventory ?? [],
                      committedTransfer!.inventory!,
                      targetStorageId,
                    ),
                  }
                : previous);
            } else {
              updateProgressToast({
                stageKey: "inventoryTransfer.progressRefreshingDestination",
                indeterminate: true,
              });
              try {
                await measure(
                  "crudDebugger.stages.inventoryTransferDestinationRefresh",
                  "network",
                  async () => {
                    const snapshot = await fetchInventoryStorageSnapshotFromSupabase(targetWorkspaceId, targetStorageId);
                    setRemoteDestinationSnapshot({
                      key: destinationKey,
                      status: "remote",
                      inventory: snapshot.inventory,
                    });
                  },
                  "crudDebugger.details.inventoryTransferSupabaseRoundTrip",
                );
              } catch (refreshError) {
                console.error(
                  "[InventoryTransfer] Transfer succeeded but the destination stock refresh failed:",
                  refreshError,
                );
              }
            }
          }

          return movedCount;
        },
      );

      const targetStorage = availableTargetStorages.find(
        (storage) => storage.id === targetStorageId,
      );
      const targetWorkspaceName = getWorkspaceNameById(targetWorkspaceId);
      progressToast.update({
        id: progressToast.id,
        title: t("inventoryTransfer.success", "Transfer Complete"),
        description: t(
          "inventoryTransfer.successMessage",
          "{{count}} products moved to {{storage}} in {{workspace}}",
          {
            count: movedCount,
            storage: getStorageDisplayName(targetStorage),
            workspace: targetWorkspaceName,
          },
        ),
        duration: 5000,
        placement: "floating",
      });

      resetTransferSelection();
    } catch (error) {
      progressToast.dismiss();
      const normalizedError = normalizeSupabaseActionError(error);
      const originalErrorMessage = error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : error && typeof error === "object" && "message" in error
            ? String((error as { message?: unknown }).message ?? "")
            : "";
      const shouldRefreshSourceStock = [
        /inventory changed|stock changed/i,
        /insufficient (?:regular )?(?:inventory|stock)/i,
        /does not have enough inventory/i,
        /batch .* enough stock|batch.*no longer available/i,
      ].some((pattern) => pattern.test(`${originalErrorMessage} ${normalizedError.message}`));
      if (
        activeWorkspace?.id &&
        sourceStorageId &&
        canReadRemoteSourceStock &&
        shouldRefreshSourceStock
      ) {
        const key = `${activeWorkspace.id}:${sourceStorageId}`;
        void (async () => {
          try {
            const snapshot = await fetchInventoryStorageSnapshotFromSupabase(
              activeWorkspace.id,
              sourceStorageId,
            );
            const stockBatches = await fetchStockBatchesForPositionsFromSupabase(
              activeWorkspace.id,
              snapshot.inventory.map((row) => row.productId),
              [sourceStorageId],
            );
            setRemoteSourceSnapshot({ key, status: "remote", ...snapshot, stockBatches });
          } catch (refreshError) {
            console.error(
              "[InventoryTransfer] Failed to refresh source stock after a transfer conflict:",
              refreshError,
            );
          }
        })();
      }
      showTransferActionError(
        error,
        t("inventoryTransfer.error", "Failed to transfer products"),
      );
    } finally {
      setIsTransferring(false);
    }
  };

  const handleSaveRule = async () => {
    if (!activeWorkspace) {
      return;
    }

    setIsSavingRule(true);

    try {
      const payload = {
        productId: ruleForm.productId,
        sourceStorageId: ruleForm.sourceStorageId,
        destinationStorageId: ruleForm.destinationStorageId,
        minStockLevel: Number(ruleForm.minStockLevel),
        transferQuantity: Number(ruleForm.transferQuantity),
        expiresOn: ruleForm.isIndefinite ? null : ruleForm.expiresOn,
        isIndefinite: ruleForm.isIndefinite,
      };

      if (editingRuleId) {
        await updateReorderTransferRule(editingRuleId, payload);
        toast({
          title: t(
            "inventoryTransfer.automation.ruleUpdatedTitle",
            "Rule updated",
          ),
          description: t(
            "inventoryTransfer.automation.ruleUpdatedDescription",
            "Automatic reorder rule saved successfully.",
          ),
        });
      } else {
        await createReorderTransferRule(activeWorkspace.id, payload);
        toast({
          title: t(
            "inventoryTransfer.automation.ruleCreatedTitle",
            "Rule created",
          ),
          description: t(
            "inventoryTransfer.automation.ruleCreatedDescription",
            "Automatic reorder rule is now active.",
          ),
        });
      }

      handleRuleDialogChange(false);
    } catch (error) {
      toast({
        title: t("common.error", "Error"),
        description:
          error instanceof Error
            ? error.message
            : t(
              "inventoryTransfer.automation.ruleSaveError",
              "Failed to save reorder rule",
            ),
        variant: "destructive",
      });
      setIsSavingRule(false);
    }
  };

  const handleDeleteRule = async (rule: ReorderTransferRule) => {
    const confirmed = window.confirm(
      t(
        "inventoryTransfer.automation.deleteConfirm",
        "Delete this reorder rule?",
      ),
    );
    if (!confirmed) {
      return;
    }

    setDeletingRuleId(rule.id);

    try {
      await deleteReorderTransferRule(rule.id);
      toast({
        title: t(
          "inventoryTransfer.automation.ruleDeletedTitle",
          "Rule deleted",
        ),
        description: t(
          "inventoryTransfer.automation.ruleDeletedDescription",
          "The reorder rule has been removed.",
        ),
      });
    } catch (error) {
      toast({
        title: t("common.error", "Error"),
        description:
          error instanceof Error
            ? error.message
            : t(
              "inventoryTransfer.automation.ruleDeleteError",
              "Failed to delete reorder rule",
            ),
        variant: "destructive",
      });
    } finally {
      setDeletingRuleId(null);
    }
  };

  const ruleQuantityStep = getQuantityStep(selectedProduct?.unit, dynamicCodes);
  const ruleMinStockLevel = Number(ruleForm.minStockLevel);
  const ruleTransferQuantity = Number(ruleForm.transferQuantity);

  const isRuleFormInvalid =
    !ruleForm.productId ||
    !ruleForm.sourceStorageId ||
    !ruleForm.destinationStorageId ||
    !Number.isFinite(ruleMinStockLevel) ||
    ruleMinStockLevel < 0 ||
    !isPositiveQuantity(ruleTransferQuantity) ||
    (!ruleForm.isIndefinite && !ruleForm.expiresOn);

  return (
    <div dir={pageDirection} className="space-y-6">
      <div className="flex flex-col gap-2">
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <ArrowRightLeft className="h-6 w-6 text-primary" />
          {t("inventoryTransfer.title", "Inventory Transfer")}
        </h1>
        <p className="text-muted-foreground">
          {t(
            "inventoryTransfer.subtitle",
            "Move products between storage locations and keep key shelves automatically replenished.",
          )} <ModulePageFreshness className="ms-2" />
        </p>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          if (isInventoryTransferTab(value)) {
            setActiveTab(value);
          }
        }}
        className="space-y-6"
      >
        <div
          dir="ltr"
          className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center"
        >
          <TabsList
            dir="ltr"
            className={`grid h-auto min-h-12 w-full max-w-[520px] grid-cols-3 items-stretch rounded-2xl bg-secondary/50 p-1 ${pageDirection === "rtl" ? "ml-auto lg:col-start-2" : "lg:col-start-1"}`}
          >
            <TabsTrigger
              value="manual"
              dir={pageDirection}
              className={`min-h-10 ${pageDirection === "rtl" ? "order-3" : ""}`}
            >
              {t("inventoryTransfer.tabs.manual", "Manual Transfer")}
            </TabsTrigger>
            <TabsTrigger
              value="batches"
              dir={pageDirection}
              className={`min-h-10 gap-1.5 px-2 text-xs sm:gap-2 sm:px-3 sm:text-sm ${pageDirection === "rtl" ? "order-2" : ""}`}
            >
              <FileText className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{t("inventoryTransfer.tabs.batches", "Transfer Batches")}</span>
            </TabsTrigger>
            <TabsTrigger
              value="automation"
              dir={pageDirection}
              className={`group min-h-10 gap-2 px-2 sm:px-3 ${pageDirection === "rtl" ? "order-1" : ""}`}
            >
              <span className="truncate">
                {t("inventoryTransfer.tabs.automation", "Reorder Automation")}
              </span>
              {automationStats.activeCount > 0 && (
                <>
                  <span className="inline-flex h-5 min-w-[20px] shrink-0 items-center justify-center rounded-full bg-sky-500/12 px-1.5 text-[11px] font-semibold text-sky-700 ring-1 ring-sky-500/15 dark:bg-sky-400/15 dark:text-sky-200 dark:ring-sky-300/15 md:hidden group-data-[state=active]:bg-sky-600/12 group-data-[state=active]:text-sky-700 group-data-[state=active]:ring-sky-500/20 dark:group-data-[state=active]:bg-sky-400/20 dark:group-data-[state=active]:text-sky-100">
                    {automationTabCountLabel}
                  </span>
                  <span className="hidden shrink-0 items-center gap-1 rounded-full bg-sky-500/12 px-2 py-1 text-[11px] font-semibold text-sky-700 ring-1 ring-sky-500/15 shadow-[0_8px_18px_rgba(14,165,233,0.10)] dark:bg-sky-400/15 dark:text-sky-200 dark:ring-sky-300/15 dark:shadow-[0_8px_18px_rgba(14,165,233,0.14)] md:inline-flex group-data-[state=active]:bg-sky-600/12 group-data-[state=active]:text-sky-700 group-data-[state=active]:ring-sky-500/20 dark:group-data-[state=active]:bg-sky-400/20 dark:group-data-[state=active]:text-sky-100">
                    <Bot className="h-3.5 w-3.5" />
                    <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full border border-white/80 bg-sky-600 px-1 text-[9px] font-semibold leading-none text-white shadow-sm dark:border-sky-100/70 dark:bg-sky-300 dark:text-slate-950 group-data-[state=active]:bg-sky-600 group-data-[state=active]:text-white dark:group-data-[state=active]:bg-sky-300 dark:group-data-[state=active]:text-slate-950">
                      {automationTabCountLabel}
                    </span>
                  </span>
                </>
              )}
            </TabsTrigger>
          </TabsList>
          {activeTab === "manual" && (
            <div
              dir={pageDirection}
              className={`flex ${pageDirection === "rtl" ? "justify-start lg:col-start-1 lg:justify-self-start" : "justify-end lg:col-start-2 lg:justify-self-end"}`}
            >
              <Button
                onClick={() => {
                  const validationError = getTransferValidationError();
                  if (validationError) {
                    showTransferValidationError(validationError);
                    return;
                  }
                  setIsTransferConfirmationOpen(true);
                }}
                disabled={
                  !isTransferDestinationReady ||
                  isTransferring ||
                  !canEdit
                }
                className="gap-2 rounded-xl px-8 shadow-lg"
                size="lg"
              >
                {isTransferring ? (
                  <>
                    <ArrowRightLeft className="h-5 w-5 animate-spin" />
                    {t("inventoryTransfer.transferring", "Transferring...")}
                  </>
                ) : (
                  <>
                    <ArrowRightLeft className="h-5 w-5" />
                    {t("inventoryTransfer.transferInventory", "Transfer Inventory")}
                  </>
                )}
              </Button>
            </div>
          )}
        </div>

        <TabsContent value="manual" className="space-y-6">
          <div dir="ltr" className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.08fr)_minmax(0,1fr)]">
            <Card
              ref={sourceStorageCardRef}
              tabIndex={-1}
              dir={pageDirection}
              className={`rounded-2xl border-2 shadow-sm ${sourceCardOrderClass} transition-[border-color,box-shadow] duration-200 ${isSourceStorageHighlighted ? "border-destructive ring-2 ring-destructive/70 ring-offset-2 ring-offset-background motion-safe:animate-pulse" : ""}`}
            >
              <CardHeader className="border-b bg-muted/30 p-4">
                <CardTitle className="flex items-center gap-2 text-base font-bold">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">
                    1
                  </span>
                  {t("inventoryTransfer.selectSource", "Select Source")}
                </CardTitle>
                <CardDescription>
                  {t(
                    "inventoryTransfer.sourceDescription",
                    "Transfer always starts from the current workspace or branch. Choose the source storage.",
                  )}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4 p-4">
                <div className="space-y-2">
                  <Label className="flex items-center gap-1">
                    {t("inventoryTransfer.automation.sourceStorage", {
                      defaultValue: "Source Storage",
                    })}
                    <span className="text-destructive" aria-hidden="true">*</span>
                  </Label>
                  <Select
                    value={sourceStorageId}
                    onValueChange={(id) => {
                      setSourceStorageId(id);
                      setProductSearch("");
                      resetTransferSelection();
                    }}
                    disabled={!sourceWorkspaceId}
                  >
                    <SelectTrigger className="rounded-xl" aria-required="true">
                      <SelectValue
                        placeholder={t(
                          "inventoryTransfer.selectStorage",
                          "Select storage...",
                        )}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      {sourceWorkspaceStorages.map((storage) => (
                        <SelectItem key={storage.id} value={storage.id}>
                          <div className="flex items-center gap-2">
                            <Warehouse className="h-4 w-4" />
                            {getStorageDisplayName(storage)}
                          </div>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {sourceStorageId && (
                  <div className="text-sm text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {getWorkspaceNameById(sourceWorkspaceId)}
                    </span>
                    {" / "}
                    {sourceProducts.length}{" "}
                    {t(
                      "inventoryTransfer.productsAvailable",
                      "products available",
                    )}
                  </div>
                )}

                {/*
                  <div className="text-sm text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {getWorkspaceNameById(sourceWorkspaceId)}
                    </span>
                    {" • "}
                    {sourceProducts.length}{" "}
                    {t(
                      "inventoryTransfer.productsAvailable",
                      "products available",
                    )}
                  </div>
                */}

                {showTransferImpactPreview && (
                  <div className="space-y-2 border-t pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                      <div className="flex items-center gap-2 text-xs font-semibold text-amber-700 dark:text-amber-300">
                        <ArrowDownRight className="h-4 w-4" aria-hidden="true" />
                        {t(
                          "inventoryTransfer.sourceAfterTransfer",
                          "Source stock after transfer",
                        )}
                      </div>
                      <TransferImpactSummary
                        rows={transferImpactRows}
                        quantityFormatter={transferQuantityFormatter}
                      />
                    </div>
                    <TransferImpactList
                      rows={transferImpactRows}
                      kind="source"
                      quantityFormatter={transferQuantityFormatter}
                    />
                  </div>
                )}
              </CardContent>
            </Card>

            <TransferRequiredSection
              locked={!isTransferDestinationReady}
              unlockLabel={
                sourceStorageId
                  ? t("inventoryTransfer.selectDestinationStorageToUnlock", {
                      defaultValue: "Select a destination storage to unlock products.",
                    })
                  : t("inventoryTransfer.selectSourceStorageToUnlock", {
                      defaultValue: "Select a source storage to unlock this section.",
                    })
              }
              onLockedInteraction={highlightSourceStorage}
              className={productsCardOrderClass}
            >
              <Card dir={pageDirection} className="rounded-2xl border-2 shadow-sm">
              <CardHeader className="border-b bg-muted/30 p-4">
                <CardTitle className="flex items-center gap-2 text-base font-bold">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">
                    2
                  </span>
                  {t("inventoryTransfer.selectProducts", "Select Products")}
                </CardTitle>
                <CardDescription>
                  {t(
                    "inventoryTransfer.productsDescription",
                    "Choose products to transfer",
                  )}
                </CardDescription>
              </CardHeader>
              <CardContent className="p-4">
                {!sourceWorkspaceId || !sourceStorageId ? (
                  <div className="py-8 text-center text-muted-foreground">
                    <Package className="mx-auto mb-2 h-8 w-8 opacity-30" />
                    <p className="text-sm">
                      {t(
                        "inventoryTransfer.selectSourceFirst",
                        "Select a source storage first",
                      )}
                    </p>
                  </div>
                ) : isSourceProductsLoading ? (
                  <div
                    className="flex min-h-40 items-center justify-center gap-2 py-8 text-sm text-muted-foreground"
                    role="status"
                    aria-live="polite"
                  >
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    <span>{t("inventoryTransfer.loadingProducts", "Loading products...")}</span>
                  </div>
                ) : sourceProducts.length === 0 ? (
                  <div className="py-8 text-center text-muted-foreground">
                    <Package className="mx-auto mb-2 h-8 w-8 opacity-30" />
                    <p className="text-sm">
                      {t(
                        "inventoryTransfer.noProducts",
                        "No products in this storage",
                      )}
                    </p>
                  </div>
                ) : (
                  <div className="flex h-[28rem] min-h-0 flex-col gap-2 overflow-hidden">
                    <div className="flex shrink-0 flex-col gap-2 border-b pb-2 sm:flex-row sm:items-center sm:justify-between">
                      <div
                        className="flex items-center gap-2"
                        onPointerDownCapture={(event) => {
                          shiftProductSelectionRef.current = event.shiftKey;
                        }}
                        onKeyDownCapture={(event) => {
                          shiftProductSelectionRef.current = event.shiftKey;
                        }}
                      >
                        <Checkbox
                          id="select-all"
                          checked={areAllProductRowsSelected}
                          aria-checked={
                            selectedTransferLines.length > 0 &&
                            !areAllProductRowsSelected
                              ? "mixed"
                              : areAllProductRowsSelected
                          }
                          onCheckedChange={() => {
                            const fillAvailableQuantities = shiftProductSelectionRef.current;
                            shiftProductSelectionRef.current = false;
                            selectAllProducts(fillAvailableQuantities);
                          }}
                        />
                        <Label
                          htmlFor="select-all"
                          className="cursor-pointer text-sm font-medium"
                        >
                          {t("inventoryTransfer.selectAll", "Select All")} (
                          {filteredSourceProducts.length})
                        </Label>
                      </div>
                      <div className="relative w-full sm:w-48">
                        <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          value={productSearch}
                          onChange={(event) =>
                            setProductSearch(event.target.value)
                          }
                          placeholder={t(
                            "inventoryTransfer.automation.productSearchPlaceholder",
                            "Search SKU or product name...",
                          )}
                          aria-label={t(
                            "inventoryTransfer.automation.productSearch",
                            "Product Search",
                          )}
                          className="h-9 rounded-lg ps-9 text-sm"
                        />
                      </div>
                    </div>

                    {filteredSourceProducts.length === 0 ? (
                      <div className="py-8 text-center text-sm text-muted-foreground">
                        {t(
                          "inventoryTransfer.automation.noMatchingProducts",
                          "No matching products",
                        )}
                      </div>
                    ) : (
                      <div className="min-h-0 flex-1">
                        <Virtuoso
                          key={`${sourceStorageId}:${productSearch}`}
                          data={filteredSourceProducts}
                          computeItemKey={(_, product) => product.productId}
                          style={{ height: "100%" }}
                          className="[scrollbar-width:thin] [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-thumb]:border-2"
                          increaseViewportBy={240}
                          itemContent={(_, product) => {
                            const stockLines = getProductStockLines(product);
                            const productLine = stockLines[0];
                            const batchLines = stockLines.slice(1);
                            const productChecked = selectedStockKeys.has(
                              productLine.key,
                            );
                            const hasBatchBreakdown = product.batches.length > 0;

                            return (
                              <div className="pb-2">
                                <div className="rounded-xl border border-transparent transition-colors hover:border-border hover:bg-muted/20">
                                  <div className="flex items-center gap-3 p-2">
                                    <div
                                      className="flex min-w-0 flex-1 items-center gap-3"
                                      onPointerDownCapture={(event) => {
                                        shiftProductSelectionRef.current = event.shiftKey;
                                      }}
                                      onKeyDownCapture={(event) => {
                                        shiftProductSelectionRef.current = event.shiftKey;
                                      }}
                                    >
                                      <Checkbox
                                        id={`product-${product.productId}`}
                                        checked={productChecked}
                                        onCheckedChange={() => {
                                          const fillAvailableQuantity = shiftProductSelectionRef.current;
                                          shiftProductSelectionRef.current = false;
                                          toggleProduct(product, fillAvailableQuantity);
                                        }}
                                      />
                                      <ProductAvatar
                                        productName={product.name}
                                        imageUrl={product.imageUrl}
                                      />
                                      <Label
                                        htmlFor={`product-${product.productId}`}
                                        className="min-w-0 flex-1 cursor-pointer"
                                      >
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="truncate text-sm font-medium">
                                            {product.name}
                                          </span>
                                          <span className="shrink-0 text-xs text-muted-foreground">
                                            {product.availableQuantity} {getProductUnitLabel(product.unit, t)}
                                          </span>
                                        </div>
                                        <div className="text-xs text-muted-foreground">
                                          {product.sku}
                                          {hasBatchBreakdown &&
                                            ` / ${t("inventoryTransfer.batchCount", {
                                              count: product.batches.length,
                                              defaultValue: "{{count}} batches",
                                            })}`}
                                        </div>
                                      </Label>
                                    </div>
                                    <div className="w-24">
                                      <Input
                                        type="number"
                                        min={getQuantityStep(product.unit, dynamicCodes)}
                                        max={productLine.availableQuantity}
                                        step={getQuantityStep(product.unit, dynamicCodes)}
                                        value={transferQuantities[productLine.key] || ""}
                                        disabled={!productChecked}
                                        onChange={(event) =>
                                          setTransferQuantities((current) => ({
                                            ...current,
                                            [productLine.key]: event.target.value,
                                          }))
                                        }
                                        className="h-9 rounded-lg text-center"
                                        aria-label={`${product.name} ${t("common.quantity", "Quantity")}`}
                                      />
                                    </div>
                                  </div>

                                  {hasBatchBreakdown && (
                                    <div className="mb-2 ms-8 space-y-1 border-s ps-3">
                                      {batchLines.map((line) => {
                                        const batch = line.batch;
                                        const isSelected = selectedStockKeys.has(line.key);

                                        return (
                                          <div
                                            key={line.key}
                                            className="flex items-center gap-3 rounded-lg bg-background/70 p-2"
                                          >
                                            <Checkbox
                                              id={`stock-${line.key}`}
                                              checked={isSelected}
                                              onCheckedChange={() => toggleStockLine(line)}
                                            />
                                            <Label
                                              htmlFor={`stock-${line.key}`}
                                              className="min-w-0 flex-1 cursor-pointer"
                                            >
                                              <div className="flex items-center justify-between gap-2">
                                                <span className="truncate text-xs font-semibold">
                                                  {`${t("sales.batchNumber", "Batch")} ${batch?.batchNumber}`}
                                                </span>
                                                <span className="shrink-0 text-[11px] text-muted-foreground">
                                                  {line.availableQuantity} {getProductUnitLabel(product.unit, t)}
                                                </span>
                                              </div>
                                              {batch && (
                                                <div className="mt-0.5 text-[10px] text-muted-foreground">
                                                  {formatCurrency(
                                                    batch.price,
                                                    batch.currency,
                                                    features.iqd_display_preference,
                                                  )}
                                                  {" / "}
                                                  {t("products.form.cost", "Cost Price")}:{" "}
                                                  {formatCurrency(
                                                    batch.costPrice,
                                                    batch.currency,
                                                    features.iqd_display_preference,
                                                  )}
                                                  {batch.expiryDate
                                                    ? ` / ${t("products.expiryDate", "Expiry")}: ${formatDateLabel(batch.expiryDate)}`
                                                    : ""}
                                                </div>
                                              )}
                                            </Label>
                                            <Input
                                              type="number"
                                              min={getQuantityStep(product.unit, dynamicCodes)}
                                              max={line.availableQuantity}
                                              step={getQuantityStep(product.unit, dynamicCodes)}
                                              value={transferQuantities[line.key] || ""}
                                              disabled={!isSelected}
                                              onChange={(event) =>
                                                setTransferQuantities((current) => ({
                                                  ...current,
                                                  [line.key]: event.target.value,
                                                }))
                                              }
                                              className="h-8 w-20 rounded-lg text-center text-xs"
                                              aria-label={`${product.name} ${batch?.batchNumber} ${t("common.quantity", "Quantity")}`}
                                            />
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                </div>
                              </div>
                            );
                          }}
                        />
                      </div>
                    )}
                  </div>
                )}
              </CardContent>
              </Card>
            </TransferRequiredSection>

            <TransferRequiredSection
              locked={!sourceStorageId}
              unlockLabel={t("inventoryTransfer.selectSourceStorageToUnlock", {
                defaultValue: "Select a source storage to unlock this section.",
              })}
              onLockedInteraction={highlightSourceStorage}
              className={destinationCardOrderClass}
            >
              <Card dir={pageDirection} className="rounded-2xl border-2 shadow-sm">
              <CardHeader className="space-y-4 border-b bg-muted/30 p-4">
                <CardTitle className="flex items-center gap-2 text-base font-bold">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">
                    3
                  </span>
                  {t(
                    "inventoryTransfer.selectDestination",
                    "Select Destination",
                  )}
                </CardTitle>
                <CardDescription>
                  {t(
                    "inventoryTransfer.destinationDescription",
                    "Choose the destination workspace or branch and target storage",
                  )}
                </CardDescription>
                <div className="space-y-2">
                  <Label className="flex items-center gap-1">
                    {t("inventoryTransfer.destinationWorkspaceLabel", {
                      defaultValue: "Destination Workspace / Branch",
                    })}
                    <span className="text-destructive" aria-hidden="true">*</span>
                  </Label>
                  <Select
                    value={targetWorkspaceId}
                    onOpenChange={(open) => {
                      if (open) {
                        void loadTransferTargets();
                      }
                    }}
                    onValueChange={(workspaceId) => {
                      setTargetWorkspaceId(workspaceId);
                      setTargetStorageId("");
                    }}
                    disabled={!activeWorkspace}
                  >
                    <SelectTrigger className="rounded-xl">
                      <SelectValue
                        placeholder={t(
                          "inventoryTransfer.selectWorkspace",
                          "Select workspace or branch...",
                        )}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      {transferTargets.map((target) => (
                        <SelectItem
                          key={target.workspaceId}
                          value={target.workspaceId}
                        >
                          {getWorkspaceOptionLabel(target)}
                        </SelectItem>
                      ))}
                      {isLoadingTransferTargets && (
                        <SelectItem value="__loading-transfer-targets__" disabled>
                          <span className="flex items-center gap-2 text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                            {t("inventoryTransfer.loadingTargets", {
                              defaultValue: "Loading linked workspaces and branches...",
                            })}
                          </span>
                        </SelectItem>
                      )}
                      {transferTargetsLoadError && !isLoadingTransferTargets && (
                        <SelectItem value="__transfer-targets-load-error__" disabled>
                          {t("inventoryTransfer.targetsLoadError", {
                            defaultValue: "Couldn't load other workspaces. Close and reopen to try again.",
                          })}
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                </div>
              </CardHeader>
              <CardContent className="space-y-4 p-4">
                <div className="space-y-2">
                  <Label className="flex items-center gap-1">
                    {t("inventoryTransfer.automation.destinationStorage", {
                      defaultValue: "Destination Storage",
                    })}
                    <span className="text-destructive" aria-hidden="true">*</span>
                  </Label>
                  <Select
                    value={targetStorageId}
                    onValueChange={setTargetStorageId}
                    disabled={!targetWorkspaceId}
                  >
                    <SelectTrigger className="rounded-xl" aria-required="true">
                      <SelectValue
                        placeholder={t(
                          "inventoryTransfer.selectStorage",
                          "Select Storage...",
                        )}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      {availableTargetStorages.map((storage) => (
                        <SelectItem key={storage.id} value={storage.id}>
                          <div className="flex items-center gap-2">
                            <Warehouse className="h-4 w-4" />
                            {getStorageDisplayName(storage)}
                          </div>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {showTransferImpactPreview && (
                  <div className="space-y-2 border-t pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                      <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                        <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                        {t(
                          "inventoryTransfer.destinationAfterTransfer",
                          "Destination stock after transfer",
                        )}
                      </div>
                      <TransferImpactSummary
                        rows={transferImpactRows}
                        quantityFormatter={transferQuantityFormatter}
                      />
                    </div>
                    <TransferImpactList
                      rows={transferImpactRows}
                      kind="destination"
                      quantityFormatter={transferQuantityFormatter}
                    />
                  </div>
                )}
              </CardContent>
              </Card>
            </TransferRequiredSection>
          </div>

        </TabsContent>

        <TabsContent value="batches" className="space-y-6">
          <InventoryTransferBatchesTab
            workspaceId={activeWorkspace?.id}
            workspaceName={currentWorkspaceLabel}
            features={features}
          />
        </TabsContent>

        <TabsContent value="automation" className="space-y-6">
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,2fr)_320px]">
            <Card className="rounded-3xl border shadow-sm">
              <CardHeader className="flex flex-col gap-4 border-b bg-muted/20 p-6 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-1">
                  <CardTitle className="text-xl">
                    {t(
                      "inventoryTransfer.automation.title",
                      "Active Reorder Rules",
                    )}
                  </CardTitle>
                  <CardDescription>
                    {t(
                      "inventoryTransfer.automation.subtitle",
                      "Monitor destination stock and move replenishment stock automatically when it drops below target.",
                    )}
                  </CardDescription>
                </div>
                {canEdit && (
                  <Button
                    className="gap-2 rounded-2xl"
                    onClick={openNewRuleDialog}
                  >
                    <Plus className="h-4 w-4" />
                    {t("inventoryTransfer.automation.newRule", "New Rule")}
                  </Button>
                )}
              </CardHeader>
              <CardContent className="p-6">
                {activeRules.length === 0 ? (
                  <div className="rounded-3xl border border-dashed border-muted-foreground/30 bg-muted/10 px-6 py-12 text-center">
                    <Bot className="mx-auto mb-4 h-10 w-10 text-primary/70" />
                    <h3 className="text-lg font-semibold">
                      {t(
                        "inventoryTransfer.automation.emptyTitle",
                        "No reorder rules yet",
                      )}
                    </h3>
                    <p className="mt-2 text-sm text-muted-foreground">
                      {t(
                        "inventoryTransfer.automation.emptyDescription",
                        "Create a rule to replenish a destination storage automatically whenever it falls below your threshold.",
                      )}
                    </p>
                    {canEdit && (
                      <Button
                        className="mt-5 rounded-2xl"
                        onClick={openNewRuleDialog}
                      >
                        {t(
                          "inventoryTransfer.automation.createFirstRule",
                          "Create First Rule",
                        )}
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="overflow-hidden rounded-3xl border">
                    <div className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_120px_84px] gap-4 border-b bg-muted/20 px-5 py-3 text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground md:grid">
                      <div>
                        {t(
                          "inventoryTransfer.automation.columns.ruleItem",
                          "Rule Item",
                        )}
                      </div>
                      <div>
                        {t(
                          "inventoryTransfer.automation.columns.pathway",
                          "Movement Pathway",
                        )}
                      </div>
                      <div>
                        {t(
                          "inventoryTransfer.automation.columns.thresholds",
                          "Thresholds",
                        )}
                      </div>
                      <div>
                        {t(
                          "inventoryTransfer.automation.columns.schedule",
                          "Schedule",
                        )}
                      </div>
                      <div>{t("common.status", "Status")}</div>
                      <div>{t("common.actions", "Actions")}</div>
                    </div>

                    <div className="divide-y">
                      {activeRules.map((rule) => {
                        const ruleProduct = productsById.get(rule.productId);
                        const source = storagesById.get(rule.sourceStorageId);
                        const destination = storagesById.get(
                          rule.destinationStorageId,
                        );
                        const remainingDays = getRemainingDays(rule.expiresOn);

                        return (
                          <div
                            key={rule.id}
                            className="grid gap-4 px-5 py-5 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_120px_84px] md:items-center"
                          >
                            <div>
                              <div className="text-sm font-semibold">
                                {ruleProduct?.name ||
                                  t(
                                    "inventoryTransfer.automation.unknownProduct",
                                    "Unknown product",
                                  )}
                              </div>
                              <div className="mt-1 text-xs text-muted-foreground">
                                {t("products.form.sku", "SKU")}: {ruleProduct?.sku || t("orders.details.notAvailable", "N/A")}
                              </div>
                            </div>

                            <div className="flex items-center gap-2 text-sm">
                              <span className="rounded-full bg-muted px-3 py-1 text-xs font-semibold uppercase tracking-wide">
                                {getStorageDisplayName(source)}
                              </span>
                              <ChevronRight className="h-4 w-4 text-muted-foreground" />
                              <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-emerald-800">
                                {getStorageDisplayName(destination)}
                              </span>
                            </div>

                            <div className="space-y-1 text-sm">
                              <div>
                                {t(
                                  "inventoryTransfer.automation.minLabel",
                                  "Min",
                                )}
                                :{" "}
                                <span className="font-semibold">
                                  {rule.minStockLevel}
                                </span>
                              </div>
                              <div className="text-muted-foreground">
                                {t(
                                  "inventoryTransfer.automation.moveLabel",
                                  "Move",
                                )}
                                :{" "}
                                <span className="font-semibold text-foreground">
                                  {rule.transferQuantity}
                                </span>
                              </div>
                            </div>

                            <div className="space-y-1 text-sm">
                              {rule.isIndefinite ? (
                                <div className="flex items-center gap-2 font-medium">
                                  <Infinity className="h-4 w-4 text-primary" />
                                  {t(
                                    "inventoryTransfer.automation.indefinite",
                                    "Indefinite",
                                  )}
                                </div>
                              ) : (
                                <>
                                  <div className="font-medium">
                                    {formatDateLabel(rule.expiresOn)}
                                  </div>
                                  {remainingDays !== null && (
                                    <div className="text-xs text-muted-foreground">
                                      {remainingDays >= 0
                                        ? t(
                                          "inventoryTransfer.automation.expiresInDays",
                                          "Expires in {{count}} days",
                                          { count: remainingDays },
                                        )
                                        : t(
                                          "inventoryTransfer.automation.expired",
                                          "Expired",
                                        )}
                                    </div>
                                  )}
                                </>
                              )}
                            </div>

                            <div>
                              <span className="inline-flex rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold text-emerald-800">
                                {t(
                                  "inventoryTransfer.automation.activeStatus",
                                  "Active",
                                )}
                              </span>
                            </div>

                            <div className="flex items-center gap-1">
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="rounded-xl"
                                onClick={() => openEditRuleDialog(rule)}
                                disabled={!canEdit}
                              >
                                <Pencil className="h-4 w-4" />
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="rounded-xl text-destructive hover:text-destructive"
                                disabled={
                                  deletingRuleId === rule.id || !canEdit
                                }
                                onClick={() => handleDeleteRule(rule)}
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>

            <Card className="atlas-insight-surface rounded-3xl border-0 text-white shadow-xl">
              <CardHeader className="space-y-3 p-6">
                <CardTitle className="text-2xl">
                  {t(
                    "inventoryTransfer.automation.insightTitle",
                    "Automation Insight",
                  )}
                </CardTitle>
                <CardDescription className="text-emerald-100/85">
                  {t(
                    "inventoryTransfer.automation.insightDescription",
                    "Reorder rules are checked after local inventory movements so your destination storage can refill the moment it drops below target.",
                  )}
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 p-6 pt-0">
                <div className="rounded-2xl bg-white/10 p-4">
                  <div className="text-xs uppercase tracking-[0.2em] text-emerald-100/80">
                    {t(
                      "inventoryTransfer.automation.activeRulesStat",
                      "Active Rules",
                    )}
                  </div>
                  <div className="mt-2 text-4xl font-semibold">
                    {automationStats.activeCount}
                  </div>
                </div>
                <div className="rounded-2xl bg-white/10 p-4">
                  <div className="text-xs uppercase tracking-[0.2em] text-emerald-100/80">
                    {t(
                      "inventoryTransfer.automation.triggeredTodayStat",
                      "Triggered Today",
                    )}
                  </div>
                  <div className="mt-2 text-3xl font-semibold">
                    {automationStats.triggeredToday}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="rounded-2xl bg-white/10 p-4">
                    <div className="text-xs uppercase tracking-[0.18em] text-emerald-100/80">
                      {t(
                        "inventoryTransfer.automation.indefiniteStat",
                        "Indefinite",
                      )}
                    </div>
                    <div className="mt-2 text-2xl font-semibold">
                      {automationStats.indefiniteCount}
                    </div>
                  </div>
                  <div className="rounded-2xl bg-white/10 p-4">
                    <div className="text-xs uppercase tracking-[0.18em] text-emerald-100/80">
                      {t(
                        "inventoryTransfer.automation.expiringSoonStat",
                        "Expiring Soon",
                      )}
                    </div>
                    <div className="mt-2 text-2xl font-semibold">
                      {automationStats.expiringSoonCount}
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>
      </Tabs>

      <Dialog
        open={isTransferConfirmationOpen}
        onOpenChange={setIsTransferConfirmationOpen}
      >
        <DialogContent className="flex max-h-[min(85dvh,48rem)] flex-col sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ArrowRightLeft className="h-5 w-5 text-primary" />
              {t(
                "inventoryTransfer.transferConfirmationTitle",
                "Confirm Inventory Transfer",
              )}
            </DialogTitle>
            <DialogDescription>
              {t(
                "inventoryTransfer.transferConfirmationDescription",
                "Review the products and quantities below before starting the transfer.",
              )}
            </DialogDescription>
          </DialogHeader>

          <div
            role="list"
            className="min-h-0 flex-1 grid-cols-1 gap-2 overflow-y-auto py-2 md:grid md:grid-cols-2"
          >
            {selectedTransferItems.map((item, index) => {
              const unitLabel = getProductUnitLabel(item.unit, t);
              return (
                <div
                  key={item.productId}
                  role="listitem"
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-xl border bg-muted/20 p-3"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="shrink-0 rounded-full bg-muted px-2 py-1 text-xs font-semibold text-muted-foreground">
                      #{index + 1}
                    </span>
                    <ProductAvatar
                      productName={item.productName}
                      imageUrl={item.imageUrl}
                    />
                    <span className="truncate font-medium">{item.productName}</span>
                  </div>
                  <span
                    dir="ltr"
                    className="shrink-0 rounded-full bg-primary/10 px-2.5 py-1 text-sm font-semibold text-primary"
                  >
                    {transferQuantityFormatter.format(item.quantity)}
                    {unitLabel ? ` ${unitLabel}` : ""}
                  </span>
                </div>
              );
            })}
          </div>

          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setIsTransferConfirmationOpen(false)}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            <Button
              type="button"
              disabled={isTransferring || !canEdit}
              onClick={() => {
                void handleTransfer();
              }}
              className="gap-2"
            >
              <Check className="h-4 w-4" />
              {t("inventoryTransfer.confirmTransfer", "Confirm Transfer")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isRuleDialogOpen} onOpenChange={handleRuleDialogChange}>
        <DialogContent className="left-0 top-0 flex h-[100dvh] max-h-[100dvh] w-screen max-w-none translate-x-0 translate-y-0 flex-col overflow-hidden rounded-none border-0 p-0 sm:left-[50%] sm:top-[calc(50%+var(--titlebar-height)/2+var(--safe-area-top)/2)] sm:h-auto sm:max-h-[min(calc(100dvh-var(--titlebar-height)-var(--safe-area-top)-var(--safe-area-bottom)-2rem),920px)] sm:w-[calc(100vw-2rem)] sm:max-w-5xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-3xl sm:border-border/60">
          <div className="grid min-h-0 flex-1 gap-0 lg:grid-cols-[minmax(0,1.7fr)_320px]">
            <div className="flex min-h-0 flex-1 flex-col">
              <DialogHeader className="space-y-2 border-b bg-background px-4 py-4 pr-14 text-start sm:px-8 sm:py-6">
                <div className="inline-flex w-fit items-center gap-2 rounded-full bg-primary/10 px-3 py-1 text-xs font-semibold uppercase tracking-[0.18em] text-primary">
                  <Bot className="h-3.5 w-3.5" />
                  {t(
                    "inventoryTransfer.automation.configurationMode",
                    "Configuration Mode",
                  )}
                </div>
                <DialogTitle className="text-2xl">
                  {editingRuleId
                    ? t(
                      "inventoryTransfer.automation.editRuleTitle",
                      "Edit Automation Rule",
                    )
                    : t(
                      "inventoryTransfer.automation.newRuleTitle",
                      "New Automation Rule",
                    )}
                </DialogTitle>
                <DialogDescription>
                  {t(
                    "inventoryTransfer.automation.dialogDescription",
                    "Choose the product, replenishment path, threshold, and optional end date for this automatic transfer rule.",
                  )}
                </DialogDescription>
              </DialogHeader>

              <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 pb-6 sm:px-8 sm:py-6 sm:pb-8">
                <div className="space-y-5 sm:space-y-6">
                  <div className="space-y-3">
                    <Label>
                      {t(
                        "inventoryTransfer.automation.sourceStorage",
                        "Source Storage",
                      )}
                    </Label>
                    <Select
                      value={ruleForm.sourceStorageId}
                      onValueChange={(value) =>
                        setRuleForm((current) => ({
                          ...current,
                          sourceStorageId: value,
                          productId: "",
                          destinationStorageId:
                            current.destinationStorageId === value
                              ? ""
                              : current.destinationStorageId,
                        }))
                      }
                    >
                      <SelectTrigger className="h-12 rounded-2xl">
                        <SelectValue
                          placeholder={t(
                            "inventoryTransfer.selectStorage",
                            "Select storage...",
                          )}
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {storages
                          .filter(
                            (storage) =>
                              storage.id !== ruleForm.destinationStorageId,
                          )
                          .map((storage) => (
                            <SelectItem key={storage.id} value={storage.id}>
                              {getStorageDisplayName(storage)}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-3">
                    <Label>
                      {t(
                        "inventoryTransfer.automation.selectProductFromStorage",
                        "Product From Source Storage",
                      )}
                    </Label>
                    {!ruleForm.sourceStorageId ? (
                      <div className="rounded-2xl border border-dashed px-4 py-6 text-sm text-muted-foreground">
                        {t(
                          "inventoryTransfer.automation.selectSourceFirst",
                          "Select a source storage first to view its products.",
                        )}
                      </div>
                    ) : ruleSourceProducts.length === 0 ? (
                      <div className="rounded-2xl border border-dashed px-4 py-6 text-sm text-muted-foreground">
                        {t(
                          "inventoryTransfer.automation.noProductsInSource",
                          "No products are currently available in this storage.",
                        )}
                      </div>
                    ) : (
                      <div className="max-h-56 space-y-2 overflow-y-auto rounded-2xl border p-2">
                        {ruleSourceProducts.map(({ row, product }) => (
                          <button
                            key={`${row.id}:${product.id}`}
                            type="button"
                            onClick={() =>
                              setRuleForm((current) => ({
                                ...current,
                                productId: product.id,
                              }))
                            }
                            className={`flex w-full items-center justify-between rounded-xl px-3 py-3 text-left transition-colors ${ruleForm.productId === product.id
                                ? "bg-primary text-primary-foreground"
                                : "hover:bg-muted"
                              }`}
                          >
                            <div>
                              <div className="text-sm font-semibold">
                                {product.name}
                              </div>
                              <div
                                className={`text-xs ${ruleForm.productId === product.id ? "text-primary-foreground/80" : "text-muted-foreground"}`}
                              >
                                {product.sku}
                              </div>
                            </div>
                            <div
                              className={`text-right text-xs ${ruleForm.productId === product.id ? "text-primary-foreground/80" : "text-muted-foreground"}`}
                            >
                              <div>
                                {row.quantity} {getProductUnitLabel(product.unit, t)}
                              </div>
                              <div>
                                {t("inventoryTransfer.available", "Available")}
                              </div>
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {selectedProduct && (
                    <div className="rounded-2xl border bg-muted/20 p-4 text-sm">
                      <div className="font-semibold">
                        {selectedProduct.name}
                      </div>
                      <div className="mt-1 text-muted-foreground">
                        {selectedProduct.sku}
                      </div>
                    </div>
                  )}

                  <div className="space-y-2">
                    <Label>
                      {t(
                        "inventoryTransfer.automation.destinationStorage",
                        "Destination Storage",
                      )}
                    </Label>
                    <Select
                      value={ruleForm.destinationStorageId}
                      onValueChange={(value) =>
                        setRuleForm((current) => ({
                          ...current,
                          destinationStorageId: value,
                        }))
                      }
                    >
                      <SelectTrigger className="h-12 rounded-2xl">
                        <SelectValue
                          placeholder={t(
                            "inventoryTransfer.selectStorage",
                            "Select storage...",
                          )}
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {storages
                          .filter(
                            (storage) =>
                              storage.id !== ruleForm.sourceStorageId,
                          )
                          .map((storage) => (
                            <SelectItem key={storage.id} value={storage.id}>
                              {getStorageDisplayName(storage)}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="rule-min-stock">
                        {t(
                          "inventoryTransfer.automation.minStockLevel",
                          "Minimum Stock Level",
                        )}
                      </Label>
                      <div className="relative">
                        <Input
                          id="rule-min-stock"
                          type="number"
                          min="0"
                          step={ruleQuantityStep}
                          value={ruleForm.minStockLevel}
                          onChange={(event) =>
                            setRuleForm((current) => ({
                              ...current,
                              minStockLevel: event.target.value,
                            }))
                          }
                          className="h-12 rounded-2xl pr-16"
                        />
                        <span className="absolute right-4 top-1/2 -translate-y-1/2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          {t("inventoryTransfer.automation.units", "Units")}
                        </span>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor="rule-transfer-quantity">
                        {t(
                          "inventoryTransfer.automation.transferQuantity",
                          "Transfer Quantity",
                        )}
                      </Label>
                      <div className="relative">
                        <Input
                          id="rule-transfer-quantity"
                          type="number"
                          min={ruleQuantityStep}
                          step={ruleQuantityStep}
                          value={ruleForm.transferQuantity}
                          onChange={(event) =>
                            setRuleForm((current) => ({
                              ...current,
                              transferQuantity: event.target.value,
                            }))
                          }
                          className="h-12 rounded-2xl pr-16"
                        />
                        <span className="absolute right-4 top-1/2 -translate-y-1/2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          {t("inventoryTransfer.automation.units", "Units")}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-3xl bg-muted/20 p-5">
                    <div className="space-y-3">
                      <Label htmlFor="rule-expiry">
                        {t(
                          "inventoryTransfer.automation.scheduleExpiry",
                          "Schedule / Expiry Date",
                        )}
                      </Label>
                      <div className="grid gap-4 md:grid-cols-[220px_minmax(0,1fr)] md:items-end">
                        <div className="space-y-2">
                          <div className="relative">
                            <DateTimePicker
                              id="rule-expiry"
                              mode="date"
                              date={parseLocalDateValue(ruleForm.expiresOn)}
                              disabled={ruleForm.isIndefinite}
                              setDate={(value) =>
                                setRuleForm((current) => ({
                                  ...current,
                                  expiresOn: value
                                    ? formatLocalDateValue(value)
                                    : "",
                                }))
                              }
                              placeholder={t(
                                "inventoryTransfer.automation.scheduleExpiry",
                                "Schedule / Expiry Date",
                              )}
                              buttonClassName="h-12 rounded-2xl"
                            />
                          </div>
                          <p className="text-xs text-muted-foreground">
                            {t(
                              "inventoryTransfer.automation.defaultExpiryHint",
                              "Defaults to the end of the current year unless you mark the rule as indefinite.",
                            )}
                          </p>
                        </div>

                        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                          <label className="flex items-center gap-3 text-sm font-medium">
                            <Checkbox
                              checked={ruleForm.isIndefinite}
                              onCheckedChange={(checked) =>
                                setRuleForm((current) => ({
                                  ...current,
                                  isIndefinite: Boolean(checked),
                                }))
                              }
                            />
                            {t(
                              "inventoryTransfer.automation.indefiniteRule",
                              "Indefinite Rule",
                            )}
                          </label>

                          <Button
                            type="button"
                            onClick={handleSaveRule}
                            disabled={isRuleFormInvalid || isSavingRule}
                            className="h-12 w-full rounded-2xl px-8 md:w-auto"
                          >
                            {isSavingRule
                              ? t(
                                "inventoryTransfer.automation.savingRule",
                                "Saving Rule...",
                              )
                              : t(
                                "inventoryTransfer.automation.saveRule",
                                "Save Rule",
                              )}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <DialogFooter className="border-t bg-background/95 px-4 py-4 pb-[calc(1rem+var(--safe-area-bottom))] sm:justify-start sm:px-8">
                <Button
                  type="button"
                  variant="ghost"
                  className="w-full sm:w-auto"
                  onClick={() => handleRuleDialogChange(false)}
                >
                  {t("common.cancel", "Cancel")}
                </Button>
              </DialogFooter>
            </div>

            <div className="atlas-insight-surface hidden min-h-0 overflow-y-auto rounded-b-3xl p-6 text-white lg:block lg:rounded-b-none lg:rounded-r-3xl">
              <div className="space-y-4">
                <h3 className="text-2xl font-semibold">
                  {t(
                    "inventoryTransfer.automation.insightTitle",
                    "Automation Insight",
                  )}
                </h3>
                <p className="text-sm text-emerald-100/85">
                  {t(
                    "inventoryTransfer.automation.modalInsightDescription",
                    "Rules watch the destination storage. If it falls under the minimum level, the configured quantity is moved from the source storage automatically.",
                  )}
                </p>

                <div className="space-y-3 pt-4">
                  <div className="rounded-2xl bg-white/10 p-4">
                    <div className="text-xs uppercase tracking-[0.2em] text-emerald-100/80">
                      {t(
                        "inventoryTransfer.automation.activeRulesStat",
                        "Active Rules",
                      )}
                    </div>
                    <div className="mt-2 text-4xl font-semibold">
                      {automationStats.activeCount}
                    </div>
                  </div>
                  <div className="rounded-2xl bg-white/10 p-4">
                    <div className="text-xs uppercase tracking-[0.2em] text-emerald-100/80">
                      {t(
                        "inventoryTransfer.automation.nextTriggerHint",
                        "Trigger Logic",
                      )}
                    </div>
                    <div className="mt-2 text-lg font-semibold">
                      {selectedProduct
                        ? t(
                          "inventoryTransfer.automation.triggerPreview",
                          "If {{product}} in {{storage}} drops below {{min}}, move {{qty}} units.",
                          {
                            product: selectedProduct.name,
                            storage: getStorageDisplayName(
                              storagesById.get(ruleForm.destinationStorageId),
                            ),
                            min: ruleForm.minStockLevel || 0,
                            qty: ruleForm.transferQuantity || 0,
                          },
                        )
                        : t(
                          "inventoryTransfer.automation.triggerPreviewFallback",
                          "Select a product and storages to preview the rule behavior.",
                        )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
