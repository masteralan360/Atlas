use serde::Deserialize;
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteConnection},
    Connection, Row,
};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRow {
    entity_type: String,
    entity_id: String,
    payload: String,
    current_workspace: Option<String>,
}

fn export_dir(id: &str) -> Result<PathBuf, String> {
    if id.len() != 36 || !id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
        return Err("Invalid export identifier".into());
    }
    Ok(std::env::temp_dir().join(format!("atlas-workspace-export-{id}")))
}

async fn connect(id: &str, create: bool) -> Result<SqliteConnection, String> {
    let path = export_dir(id)?.join("workspace.db");
    SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(create),
    )
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn workspace_export_init(
    id: String,
    metadata: String,
    manifest: String,
) -> Result<(), String> {
    let dir = export_dir(&id)?;
    // Exclusive creation prevents reuse of an existing file or directory.
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir(&dir).map_err(|e| e.to_string())?;
    let result = async {
        let mut db = connect(&id, true).await?;
        for statement in [
            "CREATE TABLE local_entities (entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, workspace_id TEXT, current_workspace TEXT, payload TEXT NOT NULL, updated_at TEXT, PRIMARY KEY(entity_type, entity_id))",
            "CREATE INDEX idx_local_entities_workspace ON local_entities(workspace_id)",
            "CREATE INDEX idx_local_entities_type_workspace ON local_entities(entity_type, workspace_id)",
            "CREATE TABLE atlas_export_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            "CREATE TABLE atlas_export_tables (entity_type TEXT PRIMARY KEY, supported INTEGER NOT NULL, expected_count INTEGER NOT NULL, exported_count INTEGER NOT NULL DEFAULT 0)",
        ] {
            sqlx::query(statement).execute(&mut db).await.map_err(|e| e.to_string())?;
        }
        sqlx::query("INSERT INTO atlas_export_metadata VALUES ('manifest', ?), ('format_version', '1'), ('export', ?)")
            .bind(manifest).bind(metadata).execute(&mut db).await.map_err(|e| e.to_string())?;
        db.close().await.map_err(|e| e.to_string())
    }.await;
    if result.is_err() {
        let _ = workspace_export_cleanup(id).await;
    }
    result
}

#[tauri::command]
pub async fn workspace_export_write(
    id: String,
    workspace_id: String,
    rows: Vec<ExportRow>,
    checkpoint: String,
) -> Result<(), String> {
    if rows.len() > 500 {
        return Err("Export batch too large".into());
    }
    let mut db = connect(&id, false).await?;
    let mut tx = db.begin().await.map_err(|e| e.to_string())?;
    for row in rows {
        serde_json::from_str::<serde_json::Value>(&row.payload).map_err(|e| e.to_string())?;
        sqlx::query("INSERT INTO local_entities(entity_type,entity_id,workspace_id,current_workspace,payload,updated_at) VALUES(?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))")
            .bind(row.entity_type).bind(row.entity_id).bind(&workspace_id).bind(row.current_workspace).bind(row.payload)
            .execute(&mut *tx).await.map_err(|e| e.to_string())?;
    }
    serde_json::from_str::<serde_json::Value>(&checkpoint).map_err(|e| e.to_string())?;
    sqlx::query("INSERT INTO atlas_export_metadata VALUES ('checkpoint', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(checkpoint).execute(&mut *tx).await.map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;
    db.close().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn workspace_export_resume(
    id: String,
    job_id: String,
    workspace_id: String,
) -> Result<String, String> {
    let mut db = connect(&id, false).await?;
    let metadata: String =
        sqlx::query_scalar("SELECT value FROM atlas_export_metadata WHERE key = 'export'")
            .fetch_one(&mut db)
            .await
            .map_err(|e| e.to_string())?;
    let metadata: serde_json::Value = serde_json::from_str(&metadata).map_err(|e| e.to_string())?;
    if metadata["jobId"] != job_id || metadata["workspaceId"] != workspace_id {
        return Err("Export identity mismatch".into());
    }
    let checkpoint: Option<String> =
        sqlx::query_scalar("SELECT value FROM atlas_export_metadata WHERE key = 'checkpoint'")
            .fetch_optional(&mut db)
            .await
            .map_err(|e| e.to_string())?;
    let checkpoint =
        checkpoint.unwrap_or_else(|| r#"{"completed":0,"afterType":null,"afterId":null}"#.into());
    let value: serde_json::Value = serde_json::from_str(&checkpoint).map_err(|e| e.to_string())?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM local_entities")
        .fetch_one(&mut db)
        .await
        .map_err(|e| e.to_string())?;
    if value["completed"].as_i64() != Some(count) {
        return Err("Export checkpoint mismatch".into());
    }
    db.close().await.map_err(|e| e.to_string())?;
    Ok(checkpoint)
}

#[tauri::command]
pub async fn workspace_export_validate(id: String, manifest: String) -> Result<(), String> {
    let mut db = connect(&id, false).await?;
    let check: String = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_one(&mut db)
        .await
        .map_err(|e| e.to_string())?;
    if check != "ok" {
        return Err("SQLite integrity check failed".into());
    }
    let entries: Vec<serde_json::Value> =
        serde_json::from_str(&manifest).map_err(|e| e.to_string())?;
    let mut tx = db.begin().await.map_err(|e| e.to_string())?;
    sqlx::query("DELETE FROM atlas_export_tables")
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    for entry in entries {
        let name = entry["entityType"].as_str().ok_or("Invalid manifest")?;
        let expected = entry["count"].as_i64().ok_or("Invalid count")?;
        let supported = entry["supported"].as_bool().ok_or("Invalid support flag")?;
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM local_entities WHERE entity_type = ?")
                .bind(name)
                .fetch_one(&mut *tx)
                .await
                .map_err(|e| e.to_string())?;
        if count != expected {
            return Err(format!("Export count mismatch for {name}"));
        }
        sqlx::query("INSERT INTO atlas_export_tables VALUES (?,?,?,?)")
            .bind(name)
            .bind(supported)
            .bind(expected)
            .bind(count)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    let total: i64 = sqlx::query("SELECT count(*) AS n FROM local_entities")
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| e.to_string())?
        .try_get("n")
        .map_err(|e| e.to_string())?;
    let listed: i64 =
        sqlx::query_scalar("SELECT coalesce(sum(exported_count),0) FROM atlas_export_tables")
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    if total != listed {
        return Err("Unexpected export rows".into());
    }
    tx.commit().await.map_err(|e| e.to_string())?;
    db.close().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn workspace_export_save(id: String, destination: String) -> Result<(), String> {
    let source = export_dir(&id)?.join("workspace.db");
    tokio::task::spawn_blocking(move || {
        let mut input = std::fs::File::open(source).map_err(|e| e.to_string())?;
        // Never overwrite any existing file, including Atlas's live database.
        let mut output = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&destination)
            .map_err(|e| e.to_string())?;
        let result = std::io::copy(&mut input, &mut output)
            .and_then(|_| output.sync_all())
            .map_err(|e| e.to_string());
        drop(output);
        if result.is_err() {
            let _ = std::fs::remove_file(destination);
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn workspace_export_cleanup(id: String) -> Result<(), String> {
    let dir = export_dir(&id)?;
    let _ = std::fs::remove_file(dir.join("workspace.db"));
    let _ = std::fs::remove_file(dir.join("workspace.db-wal"));
    let _ = std::fs::remove_file(dir.join("workspace.db-shm"));
    let _ = std::fs::remove_file(dir.join("workspace.db-journal"));
    let _ = std::fs::remove_dir(dir);
    Ok(())
}
