use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftStore {
    version: u32,
    entries: Value,
    images: BTreeMap<String, String>,
}

fn open(path: &Path) -> Result<Connection> {
    let db = Connection::open(path)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS draft_snapshot (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, entries TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS draft_images (id TEXT PRIMARY KEY, data TEXT NOT NULL);",
    )?;
    Ok(db)
}

pub fn load(path: &Path) -> Result<Option<DraftStore>> {
    if !path.exists() {
        return Ok(None);
    }
    let db = open(path)?;
    let row: Option<(u32, String)> = db
        .query_row(
            "SELECT version, entries FROM draft_snapshot WHERE id = 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((version, entries)) = row else {
        return Ok(None);
    };
    ensure!(version == 1, "Unsupported draft storage version");
    let mut query = db.prepare("SELECT id, data FROM draft_images")?;
    let images = query
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Some(DraftStore {
        version,
        entries: serde_json::from_str(&entries)?,
        images,
    }))
}

pub fn save(path: &Path, store: DraftStore) -> Result<()> {
    ensure!(
        store.version == 1 && store.entries.is_object(),
        "Invalid draft storage version"
    );
    let mut db = open(path)?;
    let tx = db.transaction()?;
    let version: Option<u32> = tx
        .query_row(
            "SELECT version FROM draft_snapshot WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    ensure!(
        version.is_none_or(|version| version == 1),
        "Unsupported draft storage version"
    );
    tx.execute(
        "REPLACE INTO draft_snapshot VALUES (1, ?1, ?2)",
        params![store.version, store.entries.to_string()],
    )?;
    tx.execute("DELETE FROM draft_images", [])?;
    {
        let mut insert = tx.prepare("INSERT INTO draft_images VALUES (?1, ?2)")?;
        for (id, data) in store.images {
            insert.execute(params![id, data])?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn clear(path: &Path) -> Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_drafts_and_removes_unreferenced_images() {
        let path = std::env::temp_dir().join(format!("draft-test-{}.sqlite", uuid::Uuid::new_v4()));
        let entries = serde_json::json!({"scope": {"selection": {"start": 2, "end": 4}}});
        save(
            &path,
            DraftStore {
                version: 1,
                entries: entries.clone(),
                images: BTreeMap::from([("img".into(), "AA==".into())]),
            },
        )
        .unwrap();
        let loaded = load(&path).unwrap().unwrap();
        assert_eq!(loaded.entries, entries);
        assert_eq!(loaded.images["img"], "AA==");
        save(
            &path,
            DraftStore {
                version: 1,
                entries,
                images: BTreeMap::new(),
            },
        )
        .unwrap();
        assert!(load(&path).unwrap().unwrap().images.is_empty());
        clear(&path).unwrap();
    }
}
