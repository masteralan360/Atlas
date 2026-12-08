import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { useAuth } from "@/auth";
import { isSupabaseConfigured, supabase } from "@/auth/supabase";
import { useWorkspace } from "@/workspace";
import { isHybridWorkspaceMode } from "@/workspace/workspaceMode";
import {
  isSupportedWorkspacePermissionKey,
  type WorkspacePermissionKey,
} from "./workspacePermissionDefinitions";
import {
  normalizeSupabaseActionError,
  runSupabaseAction,
} from "@/lib/supabaseRequest";
import {
  hasCachedPermissions,
  readCachedPermissions,
  writeCachedPermissions,
} from "./workspacePermissionCache";
import {
  WorkspacePermissionsContext,
} from "./workspacePermissionsState";

import { resolveWorkspacePermission } from "./resolveWorkspacePermission";

export function WorkspacePermissionsProvider({
  children,
}: {
  children: ReactNode;
}) {
  const { user, isAuthenticated } = useAuth();
  const { hasCapability, hasFeature, isLocalMode: isLocalWorkspace } = useWorkspace();
  const [permissionKeys, setPermissionKeys] = useState<WorkspacePermissionKey[]>(
    [],
  );
  const [isLoading, setIsLoading] = useState(false);
  const [loadedPermissionScope, setLoadedPermissionScope] = useState("");

  const workspaceId = user?.workspaceId ?? "";
  const isLocalMode = isLocalWorkspace && user?.workspaceMode !== 'hybrid' && !isHybridWorkspaceMode(workspaceId);
  const userId = user?.id ?? "";
  const userRole = user?.role;
  const permissionsEnabled = hasCapability("workspaceManagementPermissions");
  const postalEnabled = hasFeature('postal_service');
  const permissionScope = `${workspaceId}:${userId}`;

  const refreshPermissions = useCallback(async () => {
    const shouldLoadPermissions = permissionsEnabled || postalEnabled || userRole === "staff";
    if (!isAuthenticated || !workspaceId || !userId || !shouldLoadPermissions) {
      setPermissionKeys([]);
      setIsLoading(false);
      setLoadedPermissionScope(permissionScope);
      return;
    }

    if (userRole === "admin") {
      setPermissionKeys([]);
      setIsLoading(false);
      setLoadedPermissionScope(permissionScope);
      return;
    }

    if (isLocalMode || !isSupabaseConfigured) {
      if (isLocalMode) {
        const { getLocalModeSqliteConnection } = await import("@/local-db/localModeSqlite");
        const connection = await getLocalModeSqliteConnection()
        const keys: WorkspacePermissionKey[] = []
        if (connection) {
          const entities = await connection.select<Array<{
            entity_id: string
            payload: string
          }>>(
            `SELECT entity_id, payload
             FROM local_entities
             WHERE entity_type = 'workspace_permissions'
               AND workspace_id = $1
               AND json_extract(payload, '$.userUuid') = $2`,
            [workspaceId, userId]
          )
          for (const entity of entities) {
            const data = JSON.parse(entity.payload) as Record<string, unknown>
            if (typeof data.key === 'string' && isSupportedWorkspacePermissionKey(data.key)) {
              keys.push(data.key)
            }
          }
        } else {
          throw new Error("Local permission storage is unavailable");
        }
        setPermissionKeys(keys);
        writeCachedPermissions(workspaceId, userId, keys);
        setLoadedPermissionScope(permissionScope);
      } else {
        const cached = readCachedPermissions(workspaceId, userId);
        setPermissionKeys(cached);
        setLoadedPermissionScope(permissionScope);
      }
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    try {
      const { data, error } = (await runSupabaseAction(
        "workspacePermissions.fetchMine",
        () =>
          supabase
            .from("workspace_permissions")
            .select("key")
            .eq("workspace_id", workspaceId)
            .eq("user_uuid", userId),
        { timeoutMs: 8000, platform: "all" },
      )) as {
        data: Array<{ key: string }> | null;
        error?: unknown;
      };

      if (error) {
        throw error;
      }

      const nextKeys = (data ?? [])
        .map((row) => row.key)
        .filter(isSupportedWorkspacePermissionKey);

      setPermissionKeys(nextKeys);
      writeCachedPermissions(workspaceId, userId, nextKeys);
      setLoadedPermissionScope(permissionScope);
    } catch (error) {
      const normalized = normalizeSupabaseActionError(error);
      console.warn("[Permissions] Failed to fetch workspace permissions:", normalized);
      if (hasCachedPermissions(workspaceId, userId)) {
        setPermissionKeys(readCachedPermissions(workspaceId, userId));
        setLoadedPermissionScope(permissionScope);
      }
      // If no scoped cache exists, Sales Order selectors stay closed until a
      // successful permission load supplies the legacy unrestricted default.
    } finally {
      setIsLoading(false);
    }
  }, [isAuthenticated, isLocalMode, permissionScope, permissionsEnabled, postalEnabled, userId, userRole, workspaceId]);

  useEffect(() => {
    void refreshPermissions();
  }, [refreshPermissions]);

  useEffect(() => {
    if (
      !isSupabaseConfigured ||
      isLocalMode ||
      !isAuthenticated ||
      !workspaceId ||
      !userId ||
      (!permissionsEnabled && !postalEnabled && userRole !== "staff") ||
      userRole === "admin"
    ) {
      return;
    }

    const channel = supabase
      .channel(`workspace-permissions-${workspaceId}-${userId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "workspace_permissions",
          filter: `user_uuid=eq.${userId}`,
        },
        () => {
          void refreshPermissions();
        },
      )
      .subscribe();

    const handlePermissionsChanged = () => {
      void refreshPermissions();
    };

    window.addEventListener(
      "workspace-permissions:changed",
      handlePermissionsChanged,
    );

    return () => {
      supabase.removeChannel(channel);
      window.removeEventListener(
        "workspace-permissions:changed",
        handlePermissionsChanged,
      );
    };
  }, [isAuthenticated, isLocalMode, permissionsEnabled, postalEnabled, refreshPermissions, userId, userRole, workspaceId]);

  const permissionSet = useMemo(
    () => new Set<WorkspacePermissionKey>(permissionKeys),
    [permissionKeys],
  );
  const shouldLoadPermissions = permissionsEnabled || postalEnabled || userRole === "staff";
  const permissionsAreLoading = userRole === "admin"
    ? false
    : isLoading || (shouldLoadPermissions && loadedPermissionScope !== permissionScope);

  const hasPermission = useCallback(
    (permission: WorkspacePermissionKey) => {
      return resolveWorkspacePermission(userRole, permissionsEnabled, permissionSet, permission);
    },
    [permissionSet, permissionsEnabled, userRole],
  );

  return (
    <WorkspacePermissionsContext.Provider
      value={{
        permissionKeys,
        isLoading: permissionsAreLoading,
        hasPermission,
        refreshPermissions,
      }}
    >
      {children}
    </WorkspacePermissionsContext.Provider>
  );
}

export function useWorkspacePermissions() {
  const context = useContext(WorkspacePermissionsContext);
  if (context === undefined) {
    throw new Error(
      "useWorkspacePermissions must be used within WorkspacePermissionsProvider",
    );
  }
  return context;
}

export { useOptionalWorkspacePermissions } from "./workspacePermissionsState";
