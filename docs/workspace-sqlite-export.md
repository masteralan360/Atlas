# Hybrid workspace SQLite export

An administrator can export a server-confirmed snapshot from Settings → Workspace. Hybrid continues to use Supabase and Dexie during normal operation. The export creates a separate database and never opens or replaces the active Local mode database.

## Contents and limitations

The file contains Atlas-style `local_entities` rows plus `atlas_export_metadata` and `atlas_export_tables`. Workspace users, profiles and permission assignments are included. User records contain identity details such as email and role. Passwords and local credentials remain excluded. The export dialog can change `dataMode` in the exported workspace record. This leaves the live workspace unchanged. The manifest records counts and availability. Types marked `not_present` do not exist in the deployed schema. Types marked `unavailable` require user acknowledgement before exporting the available data. The scoped partner readers return active records, so deleted partners may be absent. Device settings and mutation queues are excluded. External files such as invoice PDFs and images are excluded; database references can remain in the records.

The file is unencrypted. Store it securely. This is an inspection and archival format. Importing it into Local mode or changing a workspace's data mode is outside this feature.

The server captures a single PostgreSQL statement snapshot using the caller's permissions and existing scoped product and partner readers. Export requires the current workspace to be Hybrid and the caller to be its administrator. Changes to workspace configuration or the caller's permission assignments invalidate an existing snapshot. Pending, syncing and failed changes on this device must be resolved first. Changes on other disconnected devices cannot be included.

Desktop exports use an isolated temporary SQLite file. A network interruption during page retrieval can be resumed by clicking Download again while the server snapshot remains available. The checkpoint is committed with each batch and the server rechecks access on resume. Explicit cancellation discards the partial file. Browser exports use a worker and are limited to 250,000 rows and 96 MiB of JSON payloads; browser sessions cannot resume after interruption.

The server materializes the snapshot in one request to preserve consistency. The export RPC has a 45-second statement timeout, subject to hosted gateway limits. Very large workspaces may exceed that limit and require a separately provisioned background snapshot worker. No partial database is published on failure.

Cancelling snapshot creation sends a separate authenticated cancellation request for the same request ID. The server signals the matching PostgreSQL query and releases any completed snapshot for that request. If the cancellation cannot reach the server, expired snapshots remain subject to scheduled cleanup.

## Deployment

Apply `supabase/migrations/20261216195631_workspace_sqlite_export.sql` before releasing the app. The migration creates a private schema, RLS policies, audit events and a cleanup schedule when `pg_cron` is available. Without `pg_cron`, arrange periodic execution of `SELECT atlas_export.cleanup_expired()` as a database administrator. Expired snapshots are also cleaned at the next export.

Apply the subsequent export authorization and `20261216215652_workspace_export_identity.sql` migrations as well. The mode selection affects the file only and does not switch the workspace in Supabase.

Apply `20261218143849_cancel_workspace_export_request.sql` before releasing the client that uses server-side cancellation.

Deploy the matching desktop build for the native writer. The browser build needs the existing `sql-wasm.wasm` asset. Verify with a test Hybrid workspace after migration, including an administrator export, a denied staff request, a workspace switch, a pending mutation, an interrupted download and a large dataset.

The native save dialog requires a new destination file. Existing files are never overwritten, including the active Local database. Choose a different filename if the destination already exists.
