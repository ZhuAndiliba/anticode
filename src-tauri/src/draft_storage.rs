use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path, time::Duration};

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftStore {
    version: u32,
    entries: Value,
    images: BTreeMap<String, String>,
}

#[derive(Serialize)]
pub struct DraftSnapshot {
    pub revision: String,
    pub store: Option<DraftStore>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum DraftMutation {
    Applied { revision: String },
    Conflict { revision: String },
}

fn open_read(path: &Path) -> Result<Option<Connection>> {
    if !path.try_exists()? {
        return Ok(None);
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(BUSY_TIMEOUT)?;
    Ok(Some(db))
}

fn table_exists(tx: &Transaction<'_>, name: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?1)",
        [name],
        |row| row.get(0),
    )?)
}

fn read_revision(tx: &Transaction<'_>) -> Result<i64> {
    // Old databases have no revision metadata. An empty store after clear still has it.
    if !table_exists(tx, "draft_revision")? {
        return Ok(0);
    }
    let revision: i64 = tx.query_row(
        "SELECT revision FROM draft_revision WHERE id = 1",
        [],
        |row| row.get(0),
    )?;
    ensure!(revision >= 0, "Invalid stored draft revision");
    Ok(revision)
}

fn read_store(tx: &Transaction<'_>) -> Result<Option<DraftStore>> {
    if !table_exists(tx, "draft_snapshot")? {
        return Ok(None);
    }
    let row: Option<(u32, String)> = tx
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
    let mut query = tx.prepare("SELECT id, data FROM draft_images")?;
    let images = query
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Some(DraftStore {
        version,
        entries: serde_json::from_str(&entries)?,
        images,
    }))
}

pub fn load(path: &Path) -> Result<DraftSnapshot> {
    let Some(mut db) = open_read(path)? else {
        return Ok(DraftSnapshot {
            revision: "0".into(),
            store: None,
        });
    };
    let tx = db.transaction()?;
    let snapshot = DraftSnapshot {
        revision: read_revision(&tx)?.to_string(),
        store: read_store(&tx)?,
    };
    tx.commit()?;
    Ok(snapshot)
}

pub fn revision(path: &Path) -> Result<String> {
    let Some(mut db) = open_read(path)? else {
        return Ok("0".into());
    };
    let tx = db.transaction()?;
    let revision = read_revision(&tx)?.to_string();
    tx.commit()?;
    Ok(revision)
}

pub fn save(path: &Path, expected_revision: &str, store: DraftStore) -> Result<DraftMutation> {
    ensure!(
        store.version == 1 && store.entries.is_object(),
        "Invalid draft storage version"
    );
    mutate(path, expected_revision, Some(store))
}

pub fn clear(path: &Path, expected_revision: &str) -> Result<DraftMutation> {
    mutate(path, expected_revision, None)
}

fn mutate(path: &Path, expected_revision: &str, store: Option<DraftStore>) -> Result<DraftMutation> {
    let expected = expected_revision.parse::<i64>()?;
    ensure!(
        expected >= 0 && expected.to_string() == expected_revision,
        "Invalid expected draft revision"
    );
    let mut db = Connection::open(path)?;
    db.busy_timeout(BUSY_TIMEOUT)?;
    // Obtain the writer lock before reading the revision, even on the first write.
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current = read_revision(&tx)?;
    if current != expected {
        return Ok(DraftMutation::Conflict {
            revision: current.to_string(),
        });
    }
    let next = current.checked_add(1).context("Draft revision exhausted")?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS draft_snapshot (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, entries TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS draft_images (id TEXT PRIMARY KEY, data TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS draft_revision (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL CHECK (revision >= 0));",
    )?;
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
    tx.execute("DELETE FROM draft_images", [])?;
    if let Some(store) = store {
        tx.execute(
            "REPLACE INTO draft_snapshot VALUES (1, ?1, ?2)",
            params![store.version, store.entries.to_string()],
        )?;
        let mut insert = tx.prepare("INSERT INTO draft_images VALUES (?1, ?2)")?;
        for (id, data) in store.images {
            insert.execute(params![id, data])?;
        }
    } else {
        tx.execute("DELETE FROM draft_snapshot WHERE id = 1", [])?;
    }
    tx.execute("REPLACE INTO draft_revision VALUES (1, ?1)", [next])?;
    tx.commit()?;
    Ok(DraftMutation::Applied {
        revision: next.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{path::PathBuf, sync::Barrier, thread};

    struct TestDb(PathBuf);

    impl TestDb {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("draft-test-{}.sqlite", uuid::Uuid::new_v4())))
        }
    }

    impl Drop for TestDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
            let _ = std::fs::remove_file(format!("{}-wal", self.0.display()));
            let _ = std::fs::remove_file(format!("{}-shm", self.0.display()));
        }
    }

    fn draft(text: &str, image: Option<&str>) -> DraftStore {
        DraftStore {
            version: 1,
            entries: serde_json::json!({"scope": {"text": text}}),
            images: image
                .map(|data| BTreeMap::from([("img".into(), data.into())]))
                .unwrap_or_default(),
        }
    }

    fn applied(revision: &str) -> DraftMutation {
        DraftMutation::Applied {
            revision: revision.into(),
        }
    }

    fn conflict(revision: &str) -> DraftMutation {
        DraftMutation::Conflict {
            revision: revision.into(),
        }
    }

    #[test]
    fn reads_legacy_v1_at_zero_without_changing_archive_format() {
        let db = TestDb::new();
        let path = db.0.as_path();
        {
            let old = Connection::open(path).unwrap();
            old.execute_batch(
                "CREATE TABLE draft_snapshot (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, entries TEXT NOT NULL);
                 CREATE TABLE draft_images (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                 INSERT INTO draft_snapshot VALUES (1, 1, '{\"scope\":{\"selection\":{\"start\":2,\"end\":4}}}');
                 INSERT INTO draft_images VALUES ('img', 'AA==');",
            )
            .unwrap();
        }
        let snapshot = load(path).unwrap();
        assert_eq!(snapshot.revision, "0");
        assert_eq!(revision(path).unwrap(), "0");
        let store = snapshot.store.unwrap();
        assert_eq!(
            serde_json::to_value(&store).unwrap(),
            serde_json::json!({
                "version": 1,
                "entries": {"scope": {"selection": {"start": 2, "end": 4}}},
                "images": {"img": "AA=="}
            })
        );
        assert_eq!(save(path, "0", store).unwrap(), applied("1"));
        assert_eq!(load(path).unwrap().store.unwrap().images["img"], "AA==");
        assert_eq!(
            save(path, "1", draft("edited", None)).unwrap(),
            applied("2")
        );
        assert!(load(path).unwrap().store.unwrap().images.is_empty());
    }

    #[test]
    fn concurrent_first_writes_allow_only_one_winner() {
        let db = TestDb::new();
        let path = db.0.as_path();
        let initial = load(path).unwrap();
        assert_eq!(initial.revision, "0");
        assert!(initial.store.is_none());
        assert!(!path.exists());
        let barrier = &Barrier::new(2);
        let (left, right) = thread::scope(|scope| {
            let left = scope.spawn(|| {
                barrier.wait();
                save(path, "0", draft("left", Some("AA=="))).unwrap()
            });
            let right = scope.spawn(|| {
                barrier.wait();
                save(path, "0", draft("right", Some("AQ=="))).unwrap()
            });
            (left.join().unwrap(), right.join().unwrap())
        });
        let (other, winner, image) = if left == applied("1") {
            (right, "left", "AA==")
        } else {
            assert_eq!(right, applied("1"));
            (left, "right", "AQ==")
        };
        assert_eq!(other, conflict("1"));
        let current = load(path).unwrap();
        assert_eq!(current.revision, "1");
        let store = current.store.unwrap();
        assert_eq!(store.entries, draft(winner, None).entries);
        assert_eq!(store.images["img"], image);
        assert_eq!(clear(path, "0").unwrap(), conflict("1"));
        assert_eq!(clear(path, "1").unwrap(), applied("2"));
        assert_eq!(
            save(path, "1", draft("stale", Some(image))).unwrap(),
            conflict("2")
        );
        assert!(path.is_file());
        let cleared = load(path).unwrap();
        assert_eq!(cleared.revision, "2");
        assert!(cleared.store.is_none());
        assert_eq!(revision(path).unwrap(), "2");
        let raw = Connection::open(path).unwrap();
        let images: i64 = raw
            .query_row("SELECT count(*) FROM draft_images", [], |row| row.get(0))
            .unwrap();
        assert_eq!(images, 0);
        assert_eq!(
            save(path, "2", draft("recreated", None)).unwrap(),
            applied("3")
        );
    }

    #[test]
    fn read_transaction_pins_revision_entries_and_images_across_a_write() {
        let db = TestDb::new();
        let path = db.0.as_path();
        save(path, "0", draft("before", Some("AA=="))).unwrap();
        let raw = Connection::open(path).unwrap();
        let mode: String = raw
            .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
        let mut reader = open_read(path).unwrap().unwrap();
        let tx = reader.transaction().unwrap();
        assert_eq!(read_revision(&tx).unwrap(), 1);
        assert_eq!(
            save(path, "1", draft("after", Some("AQ=="))).unwrap(),
            applied("2")
        );
        let pinned = read_store(&tx).unwrap().unwrap();
        assert_eq!(pinned.entries, draft("before", None).entries);
        assert_eq!(pinned.images["img"], "AA==");
        tx.commit().unwrap();
        let latest = load(path).unwrap();
        assert_eq!(latest.revision, "2");
        assert_eq!(latest.store.unwrap().images["img"], "AQ==");
    }

    #[test]
    fn clearing_a_missing_store_fences_stale_writes_and_errors_are_not_conflicts() {
        let db = TestDb::new();
        let path = db.0.as_path();
        assert_eq!(clear(path, "0").unwrap(), applied("1"));
        assert_eq!(
            save(path, "0", draft("stale", None)).unwrap(),
            conflict("1")
        );
        assert!(clear(path, "+1").is_err());
        let raw = Connection::open(path).unwrap();
        raw.execute_batch(
            "CREATE TRIGGER reject_image BEFORE INSERT ON draft_images
             BEGIN SELECT RAISE(ABORT, 'test write failure'); END;",
        )
        .unwrap();
        assert!(save(path, "1", draft("rolled back", Some("AA=="))).is_err());
        let current = load(path).unwrap();
        assert_eq!(current.revision, "1");
        assert!(current.store.is_none());
        raw.execute("UPDATE draft_revision SET revision = ?1", [i64::MAX])
            .unwrap();
        let max = i64::MAX.to_string();
        assert_eq!(revision(path).unwrap(), max);
        assert!(clear(path, &max).is_err());
        assert_eq!(revision(path).unwrap(), max);
        assert_eq!(
            serde_json::to_value(conflict(&max)).unwrap(),
            serde_json::json!({"status": "conflict", "revision": max}),
        );
    }
}
