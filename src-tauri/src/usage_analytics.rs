use crate::files::run_remote_shell;
use crate::ssh::{ResolvedTarget, TargetTransport};
use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MIN_STREAM_MS: f64 = 500.0;
const MAX_DECODE_TPS: f64 = 500.0;
const CACHE_TTL_MS: i64 = 30_000;
const ACTIVE_DB_AGE_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_RETURNED_REQUESTS: usize = 15_000;
const REMOTE_SCAN_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageRequestEvent {
    pub id: String,
    pub conversation_id: String,
    pub timestamp_ms: Option<i64>,
    pub model: String,
    #[serde(default)]
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_hit_percent: Option<f64>,
    #[serde(default)]
    pub thinking_tokens: u64,
    #[serde(default)]
    pub response_tokens: u64,
    #[serde(default)]
    pub ttft_ms: Option<f64>,
    #[serde(default)]
    pub streaming_ms: Option<f64>,
    #[serde(default)]
    pub duration_ms: Option<f64>,
    #[serde(default)]
    pub effective_gen_ms: Option<f64>,
    #[serde(default)]
    pub tps: Option<f64>,
    #[serde(default)]
    pub e2e_tps: Option<f64>,
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub retries: u32,
    #[serde(default)]
    pub retry_errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDayBucket {
    pub date: String,
    pub requests: usize,
    pub tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDashboardData {
    pub requests: Vec<UsageRequestEvent>,
    pub errors: Vec<UsageRequestEvent>,
    pub total_requests: usize,
    pub total_errors: usize,
    pub days: Vec<UsageDayBucket>,
    pub scanned_files: usize,
    pub degraded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub degraded_reason: Option<String>,
    pub data_dir: String,
    pub updated_at_ms: i64,
}

#[derive(Default)]
struct CachedFileEntry {
    stamp: String,
    events: Vec<UsageRequestEvent>,
}

#[derive(Default)]
struct UsageAnalyticsCache {
    by_key_files: HashMap<String, HashMap<PathBuf, CachedFileEntry>>,
    by_key_snap: HashMap<String, (i64, UsageDashboardData)>,
    by_key_last_good: HashMap<String, UsageDashboardData>,
}

fn cache_store() -> &'static Mutex<UsageAnalyticsCache> {
    static STORE: OnceLock<Mutex<UsageAnalyticsCache>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(UsageAnalyticsCache::default()))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn known_model_enum_name(code: i64) -> Option<&'static str> {
    match code {
        342 => Some("GPT-OSS 120B (Medium)"),
        1016 => Some("Gemini 3.1 Pro (High)"),
        1026 => Some("Claude Opus 4.6 (Thinking)"),
        1035 => Some("Claude Sonnet 4.6 (Thinking)"),
        1071 => Some("Gemini 3.6 Flash (High)"),
        1132 => Some("Gemini 3.5 Flash (High)"),
        1298 => Some("Gemini 3.7 Flash"),
        1318 => Some("Gemini 3.8 Flash"),
        1319 => Some("Gemini 3.8 Flash (Medium)"),
        1320 => Some("Gemini 3.8 Flash"),
        1401 => Some("Claude Opus 5.5 (Medium)"),
        1402 => Some("Claude Opus 5.5 (High)"),
        1417 => Some("Gemini 4 Argon (High)"),
        1418 => Some("Gemini 4 Argon (Medium)"),
        1419 => Some("Gemini 4 Argon (Low)"),
        1427 => Some("Gemini 4 Carbon (High)"),
        1437 => Some("Gemini 4 Carbon (Medium)"),
        1525 => Some("Gemini 4 Hydrogen (High)"),
        1526 => Some("Gemini 4 Hydrogen (Medium)"),
        1528 => Some("Gemini 4 Hydrogen (XHigh)"),
        1530 => Some("Gemini 4 Hydrogen (High)"),
        1532 => Some("Gemini 4 Neon (High)"),
        1533 => Some("Gemini 4 Neon (Medium)"),
        1535 => Some("Gemini 4 Neon (XHigh)"),
        1537 => Some("Orchestrator (Neon)"),
        1668 => Some("Orchestrator (Argon)"),
        1669 => Some("Gemini 4 Hydrogen (Orchestrator)"),
        _ => None,
    }
}

// Minimal wire-level protobuf reader (matching agy-max lib/protobuf.mjs)

#[derive(Debug, Clone)]
enum PbVal<'a> {
    Varint(i64),
    Bytes(&'a [u8]),
}

type PbMap<'a> = HashMap<u32, Vec<PbVal<'a>>>;

fn read_varint(data: &[u8], offset: &mut usize) -> Result<u64> {
    let mut value: u64 = 0;
    let mut shift: u32 = 0;
    while shift < 70 && *offset < data.len() {
        let byte = data[*offset];
        *offset += 1;
        if shift < 64 {
            value |= ((byte & 0x7f) as u64) << shift;
        }
        if (byte & 0x80) == 0 {
            return Ok(value);
        }
        shift += 7;
    }
    bail!("invalid protobuf varint")
}

fn pb_fields(data: &[u8]) -> Result<PbMap<'_>> {
    let mut result: PbMap<'_> = HashMap::new();
    let mut offset = 0usize;
    while offset < data.len() {
        let key = read_varint(data, &mut offset)?;
        let number = (key >> 3) as u32;
        let wire = (key & 7) as u8;
        if number == 0 {
            bail!("invalid protobuf field 0");
        }
        let val = match wire {
            0 => PbVal::Varint(read_varint(data, &mut offset)? as i64),
            1 => {
                if offset + 8 > data.len() {
                    bail!("truncated 64-bit field");
                }
                let slice = &data[offset..offset + 8];
                offset += 8;
                PbVal::Bytes(slice)
            }
            2 => {
                let len = read_varint(data, &mut offset)? as usize;
                if offset + len > data.len() {
                    bail!("truncated length-delimited field");
                }
                let slice = &data[offset..offset + len];
                offset += len;
                PbVal::Bytes(slice)
            }
            5 => {
                if offset + 4 > data.len() {
                    bail!("truncated 32-bit field");
                }
                let slice = &data[offset..offset + 4];
                offset += 4;
                PbVal::Bytes(slice)
            }
            _ => bail!("unsupported wire type {wire}"),
        };
        result.entry(number).or_default().push(val);
    }
    Ok(result)
}

fn pb_first_i64(map: &PbMap<'_>, field: u32) -> Option<i64> {
    map.get(&field).and_then(|v| {
        v.first().and_then(|item| match item {
            PbVal::Varint(n) => Some(*n),
            PbVal::Bytes(_) => None,
        })
    })
}

fn pb_first_bytes<'a>(map: &PbMap<'a>, field: u32) -> Option<&'a [u8]> {
    map.get(&field).and_then(|v| {
        v.first().and_then(|item| match item {
            PbVal::Bytes(b) => Some(*b),
            PbVal::Varint(_) => None,
        })
    })
}

fn pb_nested<'a>(map: &PbMap<'a>, field: u32) -> PbMap<'a> {
    pb_first_bytes(map, field)
        .and_then(|b| pb_fields(b).ok())
        .unwrap_or_default()
}

fn pb_string(map: &PbMap<'_>, field: u32) -> String {
    pb_first_bytes(map, field)
        .map(|b| String::from_utf8_lossy(b).into_owned())
        .unwrap_or_default()
}

fn pb_milliseconds(bytes: Option<&[u8]>) -> Option<f64> {
    let raw = bytes?;
    if raw.is_empty() {
        return None;
    }
    let map = pb_fields(raw).ok()?;
    let sec = pb_first_i64(&map, 1).unwrap_or(0) as f64;
    let nanos = pb_first_i64(&map, 2).unwrap_or(0) as f64;
    Some(sec * 1000.0 + nanos / 1_000_000.0)
}

fn pb_step_indices(map: &PbMap<'_>, field: u32) -> Vec<i64> {
    let mut out = Vec::new();
    let Some(values) = map.get(&field) else {
        return out;
    };
    for v in values {
        match v {
            PbVal::Varint(n) => out.push(*n),
            PbVal::Bytes(bytes) => {
                let mut offset = 0usize;
                while offset < bytes.len() {
                    if let Ok(n) = read_varint(bytes, &mut offset) {
                        out.push(n as i64);
                    } else {
                        break;
                    }
                }
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
struct DecodedGeneration {
    index: i64,
    execution_id: String,
    error: String,
    step_indices: Vec<i64>,
    model_name: String,
    model_enum: Option<i64>,
    execution_model_enum: Option<i64>,
    role: String,
    input_tokens: u64,
    cache_read_tokens: u64,
    output_tokens: u64,
    thinking_tokens: u64,
    response_tokens: u64,
    request_id: String,
    retries: u32,
    retry_errors: Vec<String>,
    ttft_ms: Option<f64>,
    streaming_ms: Option<f64>,
}

fn decode_generation(index: i64, bytes: &[u8]) -> Result<DecodedGeneration> {
    let generation = pb_fields(bytes)?;
    let chat = pb_nested(&generation, 1);
    let planner_config = pb_nested(&generation, 3);
    let plan_execute = pb_nested(&planner_config, 60);
    let usage = pb_nested(&chat, 4);

    let model_enum = pb_first_i64(&chat, 3).filter(|&v| v != 0);
    let execution_model_enum = pb_first_i64(&plan_execute, 1).filter(|&v| v != 0);
    let role = match execution_model_enum {
        Some(exec_enum) => {
            if model_enum == Some(exec_enum) {
                "execution".to_string()
            } else {
                "planner".to_string()
            }
        }
        None => String::new(),
    };

    let mut model_name = pb_string(&chat, 21);
    if model_name.is_empty() {
        model_name = pb_string(&chat, 19);
    }

    let mut request_id = String::new();
    if let Some(entries) = chat.get(&20) {
        for item in entries {
            if let PbVal::Bytes(raw) = item
                && let Ok(entry) = pb_fields(raw)
                && pb_string(&entry, 1) == "request_id"
            {
                request_id = pb_string(&entry, 2);
                break;
            }
        }
    }

    let mut retry_errors = Vec::new();
    if let Some(entries) = chat.get(&17) {
        for item in entries {
            if let PbVal::Bytes(raw) = item
                && let Ok(entry) = pb_fields(raw)
            {
                let msg = pb_string(&entry, 3);
                if !msg.trim().is_empty() {
                    retry_errors.push(msg);
                }
            }
        }
    }

    let clamp_u64 = |v: Option<i64>| v.map(|n| n.max(0) as u64).unwrap_or(0);

    Ok(DecodedGeneration {
        index,
        execution_id: pb_string(&generation, 4),
        error: pb_string(&generation, 5),
        step_indices: pb_step_indices(&generation, 2),
        model_name,
        model_enum,
        execution_model_enum,
        role,
        input_tokens: clamp_u64(pb_first_i64(&usage, 2)),
        cache_read_tokens: clamp_u64(pb_first_i64(&usage, 5)),
        output_tokens: clamp_u64(pb_first_i64(&usage, 3)),
        thinking_tokens: clamp_u64(pb_first_i64(&usage, 9)),
        response_tokens: clamp_u64(pb_first_i64(&usage, 10)),
        request_id,
        retries: pb_first_i64(&chat, 14).unwrap_or(0).max(0) as u32,
        retry_errors,
        ttft_ms: pb_milliseconds(pb_first_bytes(&chat, 11)),
        streaming_ms: pb_milliseconds(pb_first_bytes(&chat, 12)),
    })
}

fn classify_checkpoint(
    step_payload: Option<&[u8]>,
    status: Option<i64>,
    has_status: bool,
    has_payload: bool,
) -> bool {
    if !has_payload {
        return !has_status || matches!(status, Some(3 | 5));
    }
    if let Some(payload) = step_payload
        && !payload.is_empty()
    {
        if let Ok(top) = pb_fields(payload) {
            let cp = pb_nested(&top, 30);
            if !cp.is_empty() {
                return !pb_string(&cp, 5).is_empty();
            }
        } else {
            return false;
        }
    }
    has_status && status == Some(5)
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn database_stamp(path: &Path) -> (String, bool, Option<i64>) {
    let wal_path = PathBuf::from(format!("{}-wal", path.to_string_lossy()));
    let stat_part = |p: &Path| -> (String, Option<i64>) {
        match std::fs::metadata(p) {
            Ok(meta) => {
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                (format!("{}:{}", mtime_ms, meta.len()), Some(mtime_ms))
            }
            Err(_) => (String::new(), None),
        }
    };
    let (main_s, main_mtime) = stat_part(path);
    let (wal_s, _) = stat_part(&wal_path);
    let has_wal = !wal_s.is_empty();
    (format!("{main_s}|{wal_s}"), has_wal, main_mtime)
}

fn checkpointed_file_sig(path: &Path) -> Option<String> {
    let raw = path.to_string_lossy();
    if Path::new(&format!("{raw}-wal")).exists() || Path::new(&format!("{raw}-journal")).exists() {
        return None;
    }
    let meta = std::fs::metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(format!("{}:{}", meta.len(), mtime_ns))
}

fn is_sqlite_readonly_wal_err(err: &rusqlite::Error) -> bool {
    let msg = err.to_string().to_lowercase();
    msg.contains("readonly")
        || msg.contains("unable to open database file")
        || msg.contains("cantopen")
}

fn open_db_readonly(path: &Path) -> Result<(Connection, Option<String>)> {
    let initial_sig = checkpointed_file_sig(path);
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let delays = [0u64, 15, 35];
    let mut last_err = None;
    for delay in delays {
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        match Connection::open_with_flags(path, flags) {
            Ok(conn) => {
                let _ = conn.execute_batch("PRAGMA query_only=ON; PRAGMA busy_timeout=1000;");
                match conn.query_row("PRAGMA schema_version", [], |r| r.get::<_, i64>(0)) {
                    Ok(_) => return Ok((conn, None)),
                    Err(e) => {
                        if let Some(ref sig) = initial_sig
                            && is_sqlite_readonly_wal_err(&e)
                            && checkpointed_file_sig(path).as_deref() == Some(sig.as_str())
                            && let Ok(file_url) = url::Url::from_file_path(path)
                        {
                            let uri = format!("{file_url}?mode=ro&immutable=1");
                            if let Ok(ro) =
                                Connection::open_with_flags(uri, flags | OpenFlags::SQLITE_OPEN_URI)
                            {
                                let _ = ro.execute_batch("PRAGMA query_only=ON;");
                                return Ok((ro, Some(sig.clone())));
                            }
                        }
                        last_err = Some(e);
                    }
                }
            }
            Err(e) => {
                last_err = Some(e);
            }
        }
    }
    Err(anyhow::anyhow!(
        "failed to open {}: {}",
        path.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown error".into())
    ))
}

#[derive(Default, Clone, Copy)]
struct StepTime {
    created_ms: Option<f64>,
    finished_ms: Option<f64>,
    completed_ms: Option<f64>,
    started_ms: Option<f64>,
}

struct CheckpointCandidate {
    step_index: i64,
    status: Option<i64>,
    metadata: Vec<u8>,
}

fn read_local_conversation_db(
    path: &Path,
    conversation_id: &str,
) -> Result<Vec<UsageRequestEvent>> {
    let (conn, immutable_sig) = open_db_readonly(path)?;

    let mut generations: Vec<DecodedGeneration> = Vec::new();
    let mut enum_to_name: HashMap<i64, String> = HashMap::new();
    let mut covered_steps: HashSet<i64> = HashSet::new();
    let mut covered_request_ids: HashSet<String> = HashSet::new();

    if let Ok(mut stmt) = conn.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx") {
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?))
        }) {
            for row in rows.flatten() {
                if let Ok(g) = decode_generation(row.0, &row.1) {
                    if let Some(code) = g.model_enum
                        && !g.model_name.is_empty()
                    {
                        enum_to_name.insert(code, g.model_name.clone());
                    }
                    for &si in &g.step_indices {
                        covered_steps.insert(si);
                    }
                    if !g.request_id.is_empty() {
                        covered_request_ids.insert(g.request_id.clone());
                    }
                    generations.push(g);
                }
            }
        }
    }

    let mut gen_models_by_step: Vec<(i64, i64, String)> = Vec::new();
    for g in &generations {
        let resolved = if !g.model_name.is_empty() {
            g.model_name.clone()
        } else if let Some(code) = g.model_enum {
            enum_to_name
                .get(&code)
                .cloned()
                .or_else(|| known_model_enum_name(code).map(str::to_owned))
                .unwrap_or_default()
        } else {
            String::new()
        };
        if resolved.is_empty() {
            continue;
        }
        let max_step = g.step_indices.iter().copied().max().unwrap_or(-1);
        gen_models_by_step.push((max_step, g.index, resolved));
    }

    let resolve_preceding_model = |step_idx: i64| -> String {
        let mut best: Option<&(i64, i64, String)> = None;
        for item in &gen_models_by_step {
            if item.0 >= 0 && item.0 < step_idx {
                let better = match best {
                    None => true,
                    Some(b) => item.0 > b.0 || (item.0 == b.0 && item.1 > b.1),
                };
                if better {
                    best = Some(item);
                }
            }
        }
        best.map(|b| b.2.clone())
            .or_else(|| gen_models_by_step.first().map(|b| b.2.clone()))
            .unwrap_or_default()
    };

    let mut times: HashMap<i64, StepTime> = HashMap::new();
    let mut checkpoint_candidates: Vec<CheckpointCandidate> = Vec::new();
    let mut has_step_type = false;
    let mut has_status = false;
    let mut has_payload = false;

    if let Ok(mut stmt) = conn.prepare("PRAGMA table_info(steps)")
        && let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1))
    {
        for col in rows.flatten() {
            match col.as_str() {
                "step_type" => has_step_type = true,
                "status" => has_status = true,
                "step_payload" => has_payload = true,
                _ => {}
            }
        }
    }

    let step_sql = if has_step_type {
        if has_status {
            "SELECT idx, step_type, status, metadata FROM steps ORDER BY idx"
        } else {
            "SELECT idx, step_type, NULL, metadata FROM steps ORDER BY idx"
        }
    } else {
        "SELECT idx, NULL, NULL, metadata FROM steps ORDER BY idx"
    };

    if let Ok(mut stmt) = conn.prepare(step_sql)
        && let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, Option<Vec<u8>>>(3)?,
            ))
        })
    {
        for (idx, step_type, status, metadata_opt) in rows.flatten() {
            let is_checkpoint = has_step_type && step_type == Some(23);
            if let Some(meta_bytes) = metadata_opt {
                if let Ok(f) = pb_fields(&meta_bytes) {
                    times.insert(
                        idx,
                        StepTime {
                            created_ms: pb_milliseconds(pb_first_bytes(&f, 1)),
                            finished_ms: pb_milliseconds(pb_first_bytes(&f, 7)),
                            completed_ms: pb_milliseconds(pb_first_bytes(&f, 8)),
                            started_ms: pb_milliseconds(pb_first_bytes(&f, 32)),
                        },
                    );
                }
                if is_checkpoint && !covered_steps.contains(&idx) {
                    checkpoint_candidates.push(CheckpointCandidate {
                        step_index: idx,
                        status,
                        metadata: meta_bytes,
                    });
                }
            }
        }
    }

    let mut forked_after_step: Option<i64> = None;
    let has_parent_refs: bool = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='parent_references'",
            [],
            |_| Ok(true),
        )
        .unwrap_or(false);
    if has_parent_refs
        && let Ok(mut stmt) = conn.prepare("SELECT data FROM parent_references ORDER BY idx")
        && let Ok(rows) = stmt.query_map([], |row| row.get::<_, Option<Vec<u8>>>(0))
    {
        for raw_opt in rows.flatten() {
            if let Some(raw) = raw_opt
                && let Ok(pf) = pb_fields(&raw)
            {
                let parent_cid = pb_string(&pf, 6);
                let parent_cid = parent_cid.trim();
                if !parent_cid.is_empty()
                    && parent_cid != conversation_id
                    && let Some(raw_step) = pb_first_i64(&pf, 2)
                    && (0..10_000_000).contains(&raw_step)
                {
                    forked_after_step = Some(match forked_after_step {
                        Some(cur) => cur.max(raw_step),
                        None => raw_step,
                    });
                }
            }
        }
    }

    let own_min_step_index = forked_after_step.map(|s| s + 1).unwrap_or(0);
    let known_execution_enum = generations.iter().find_map(|g| g.execution_model_enum);

    let mut events = Vec::new();
    for g in &generations {
        if own_min_step_index > 0 {
            let max_step = g.step_indices.iter().copied().max().unwrap_or(-1);
            if max_step < own_min_step_index {
                continue;
            }
        }
        let resolved_model = if !g.model_name.is_empty() {
            g.model_name.clone()
        } else if let Some(code) = g.model_enum {
            enum_to_name
                .get(&code)
                .cloned()
                .or_else(|| known_model_enum_name(code).map(str::to_owned))
                .unwrap_or_default()
        } else {
            String::new()
        };
        if resolved_model.is_empty() && g.error.is_empty() && g.output_tokens == 0 {
            continue;
        }
        let timestamp_ms = g
            .step_indices
            .iter()
            .filter_map(|si| times.get(si).and_then(|t| t.created_ms))
            .filter(|v| v.is_finite())
            .fold(None, |acc: Option<f64>, v| {
                Some(match acc {
                    Some(cur) => cur.min(v),
                    None => v,
                })
            })
            .map(|v| v.round() as i64);

        let role = if !g.role.is_empty() {
            g.role.clone()
        } else if let (Some(exec_e), Some(m_e)) = (known_execution_enum, g.model_enum) {
            if exec_e == m_e {
                "execution".to_string()
            } else {
                "planner".to_string()
            }
        } else {
            String::new()
        };

        let duration_ms = match (g.ttft_ms, g.streaming_ms) {
            (Some(ttft), Some(stream)) if ttft.is_finite() && stream.is_finite() => {
                Some(ttft + stream)
            }
            _ => None,
        };
        let stream_decode = g.output_tokens > 0
            && g.streaming_ms.is_some_and(|s| {
                s >= MIN_STREAM_MS && (g.output_tokens as f64 * 1000.0 / s) <= MAX_DECODE_TPS
            });
        let effective_gen_ms = if stream_decode {
            g.streaming_ms
        } else {
            duration_ms
        };
        let tps = effective_gen_ms
            .filter(|&ms| ms > 0.0)
            .map(|ms| round1(g.output_tokens as f64 * 1000.0 / ms));
        let e2e_tps = duration_ms
            .filter(|&ms| ms > 0.0)
            .map(|ms| round1(g.output_tokens as f64 * 1000.0 / ms));

        let total_in = g.input_tokens + g.cache_read_tokens;
        let cache_hit_percent = if total_in > 0 {
            Some(round1(g.cache_read_tokens as f64 / total_in as f64 * 100.0))
        } else {
            None
        };
        let status = if !g.error.is_empty() {
            "error"
        } else if g.output_tokens > 0 {
            "success"
        } else {
            "recorded"
        };
        let id = if !g.request_id.is_empty() {
            g.request_id.clone()
        } else {
            format!(
                "{}:{}:{}:{}",
                g.execution_id,
                g.index,
                timestamp_ms
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| "null".into()),
                resolved_model
            )
        };

        events.push(UsageRequestEvent {
            id,
            conversation_id: conversation_id.to_string(),
            timestamp_ms,
            model: resolved_model,
            role,
            kind: None,
            input_tokens: g.input_tokens,
            cache_read_tokens: g.cache_read_tokens,
            output_tokens: g.output_tokens,
            cache_hit_percent,
            thinking_tokens: g.thinking_tokens,
            response_tokens: g.response_tokens,
            ttft_ms: g.ttft_ms,
            streaming_ms: g.streaming_ms,
            duration_ms,
            effective_gen_ms,
            tps,
            e2e_tps,
            error: g.error.clone(),
            status: status.to_string(),
            retries: g.retries,
            retry_errors: g.retry_errors.clone(),
        });
    }

    // CHECKPOINT / compaction requests
    let mut payload_stmt = if has_payload && !checkpoint_candidates.is_empty() {
        conn.prepare("SELECT step_payload FROM steps WHERE idx = ?")
            .ok()
    } else {
        None
    };

    for cp in checkpoint_candidates {
        if own_min_step_index > 0 && cp.step_index < own_min_step_index {
            continue;
        }
        let Ok(f) = pb_fields(&cp.metadata) else {
            continue;
        };
        let usage9 = if f.contains_key(&9) {
            Some(pb_nested(&f, 9))
        } else {
            None
        };
        let has_u9 = usage9.as_ref().is_some_and(|u| {
            pb_first_i64(u, 2).unwrap_or(0) > 0
                || pb_first_i64(u, 3).unwrap_or(0) > 0
                || pb_first_i64(u, 5).unwrap_or(0) > 0
        });
        let usage = if has_u9 {
            usage9.unwrap_or_default()
        } else {
            let m28 = pb_nested(&f, 28);
            pb_nested(&m28, 2)
        };
        if usage.is_empty() {
            continue;
        }
        let input_tokens = pb_first_i64(&usage, 2).unwrap_or(0).max(0) as u64;
        let output_tokens = pb_first_i64(&usage, 3).unwrap_or(0).max(0) as u64;
        let cache_read_tokens = pb_first_i64(&usage, 5).unwrap_or(0).max(0) as u64;
        if input_tokens == 0 && output_tokens == 0 && cache_read_tokens == 0 {
            continue;
        }
        let mut request_id = pb_string(&usage, 7);
        if request_id.is_empty() {
            request_id = pb_string(&usage, 11);
        }
        if request_id.is_empty() {
            request_id = pb_string(&f, 35);
        }
        if !request_id.is_empty() && covered_request_ids.contains(&request_id) {
            continue;
        }
        let step_payload: Option<Vec<u8>> = payload_stmt
            .as_mut()
            .and_then(|stmt| {
                stmt.query_row([cp.step_index], |r| r.get::<_, Option<Vec<u8>>>(0))
                    .ok()
            })
            .flatten();
        let is_compaction =
            classify_checkpoint(step_payload.as_deref(), cp.status, has_status, has_payload);
        let model_enum = pb_first_i64(&usage, 1).filter(|&v| v != 0);
        let model_name = model_enum
            .and_then(|c| {
                enum_to_name
                    .get(&c)
                    .cloned()
                    .or_else(|| known_model_enum_name(c).map(str::to_owned))
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                let prev = resolve_preceding_model(cp.step_index);
                if !prev.is_empty() {
                    prev
                } else if let Some(c) = model_enum {
                    format!("model-{c}")
                } else {
                    String::new()
                }
            });

        let t = times.get(&cp.step_index).copied().unwrap_or_default();
        let end_ms = t.completed_ms.or(t.finished_ms);
        let start_ms = t.created_ms.or(t.started_ms);
        let timestamp_ms = start_ms.or(end_ms).map(|v| v.round() as i64);
        let duration_ms = match (start_ms, end_ms) {
            (Some(s), Some(e)) if e >= s => Some(e - s),
            _ => None,
        };
        let total_in = input_tokens + cache_read_tokens;
        let cache_hit_percent = if total_in > 0 {
            Some(round1(cache_read_tokens as f64 / total_in as f64 * 100.0))
        } else {
            None
        };
        let kind = if is_compaction {
            "compaction"
        } else {
            "checkpoint"
        };
        let id = if !request_id.is_empty() {
            request_id
        } else {
            format!("checkpoint:{conversation_id}:{}", cp.step_index)
        };

        events.push(UsageRequestEvent {
            id,
            conversation_id: conversation_id.to_string(),
            timestamp_ms,
            model: model_name,
            role: kind.to_string(),
            kind: Some(kind.to_string()),
            input_tokens,
            cache_read_tokens,
            output_tokens,
            cache_hit_percent,
            thinking_tokens: pb_first_i64(&usage, 9).unwrap_or(0).max(0) as u64,
            response_tokens: pb_first_i64(&usage, 10).unwrap_or(0).max(0) as u64,
            ttft_ms: None,
            streaming_ms: None,
            duration_ms,
            effective_gen_ms: None,
            tps: None,
            e2e_tps: None,
            error: String::new(),
            status: if output_tokens > 0 {
                "success".to_string()
            } else {
                "recorded".to_string()
            },
            retries: 0,
            retry_errors: Vec::new(),
        });
    }

    if let Some(sig) = immutable_sig
        && checkpointed_file_sig(path).as_deref() != Some(sig.as_str())
    {
        bail!("concurrent write detected during immutable read");
    }

    Ok(events)
}

fn format_utc_day(timestamp_ms: i64) -> String {
    // Civil date from Unix days (Howard Hinnant's algorithm, pure integer arithmetic).
    let days_since_epoch = timestamp_ms.div_euclid(86_400_000);
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}")
}

fn finalize_dashboard(
    raw_events: Vec<UsageRequestEvent>,
    scanned_files: usize,
    degraded: bool,
    degraded_reason: Option<String>,
    data_dir: String,
) -> UsageDashboardData {
    let mut unique: HashMap<String, UsageRequestEvent> = HashMap::with_capacity(raw_events.len());
    for ev in raw_events {
        unique.entry(ev.id.clone()).or_insert(ev);
    }
    let mut requests: Vec<UsageRequestEvent> = unique.into_values().collect();
    requests.sort_by(|a, b| {
        b.timestamp_ms
            .unwrap_or(0)
            .cmp(&a.timestamp_ms.unwrap_or(0))
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut day_map: HashMap<String, (usize, u64)> = HashMap::new();
    for r in &requests {
        if let Some(ts) = r.timestamp_ms {
            let key = format_utc_day(ts);
            let entry = day_map.entry(key).or_insert((0, 0));
            entry.0 += 1;
            entry.1 = entry
                .1
                .saturating_add(r.input_tokens)
                .saturating_add(r.cache_read_tokens)
                .saturating_add(r.output_tokens);
        }
    }
    let mut days: Vec<UsageDayBucket> = day_map
        .into_iter()
        .map(|(date, (requests, tokens))| UsageDayBucket {
            date,
            requests,
            tokens,
        })
        .collect();
    days.sort_by(|a, b| a.date.cmp(&b.date));

    let total_requests = requests.len();
    if requests.len() > MAX_RETURNED_REQUESTS {
        requests.truncate(MAX_RETURNED_REQUESTS);
    }

    let mut errors: Vec<UsageRequestEvent> = Vec::new();
    for r in &requests {
        if !r.error.trim().is_empty() {
            errors.push(r.clone());
        }
        for (idx, retry_err) in r.retry_errors.iter().enumerate() {
            let trimmed = retry_err.trim();
            if !trimmed.is_empty() && trimmed != r.error.trim() {
                let mut cloned = r.clone();
                cloned.id = format!("{}:retry:{idx}", r.id);
                cloned.status = "error".to_string();
                cloned.error = retry_err.clone();
                errors.push(cloned);
            }
        }
    }
    let total_errors = errors.len();

    UsageDashboardData {
        requests,
        errors,
        total_requests,
        total_errors,
        days,
        scanned_files,
        degraded,
        degraded_reason,
        data_dir,
        updated_at_ms: now_ms(),
    }
}

fn collect_local_in_dir(
    cache_key: &str,
    conv_dir: &Path,
    data_dir_label: &str,
    force_refresh: bool,
) -> UsageDashboardData {
    let now = now_ms();
    if !force_refresh
        && let Ok(guard) = cache_store().lock()
        && let Some((at, snap)) = guard.by_key_snap.get(cache_key)
        && now - *at < CACHE_TTL_MS
    {
        return snap.clone();
    }

    let read_dir = match std::fs::read_dir(conv_dir) {
        Ok(rd) => rd,
        Err(err) => {
            if err.kind() == std::io::ErrorKind::NotFound {
                let empty =
                    finalize_dashboard(Vec::new(), 0, false, None, data_dir_label.to_string());
                if let Ok(mut guard) = cache_store().lock() {
                    guard
                        .by_key_snap
                        .insert(cache_key.to_string(), (now, empty.clone()));
                }
                return empty;
            }
            if let Ok(guard) = cache_store().lock()
                && let Some(last) = guard.by_key_last_good.get(cache_key)
            {
                let mut fallback = last.clone();
                fallback.degraded = true;
                fallback.degraded_reason = Some(err.to_string());
                return fallback;
            }
            return finalize_dashboard(
                Vec::new(),
                0,
                true,
                Some(err.to_string()),
                data_dir_label.to_string(),
            );
        }
    };

    let mut db_files: Vec<(String, PathBuf)> = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) == Some("db")
            && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
            && !stem.is_empty()
            && stem
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            db_files.push((stem.to_string(), path));
        }
    }
    db_files.sort_by(|a, b| a.0.cmp(&b.0));

    let cached_snapshot: HashMap<PathBuf, (String, Vec<UsageRequestEvent>)> = cache_store()
        .lock()
        .ok()
        .and_then(|g| {
            g.by_key_files.get(cache_key).map(|m| {
                m.iter()
                    .map(|(k, v)| (k.clone(), (v.stamp.clone(), v.events.clone())))
                    .collect()
            })
        })
        .unwrap_or_default();

    let active_cutoff = now - ACTIVE_DB_AGE_MS;
    let mut updated_map: HashMap<PathBuf, CachedFileEntry> = HashMap::with_capacity(db_files.len());
    let mut all_events: Vec<UsageRequestEvent> = Vec::new();
    let mut failed_files = 0usize;

    for (conv_id, db_path) in &db_files {
        let (stamp, has_wal, main_mtime) = database_stamp(db_path);
        let refresh_active =
            force_refresh && (has_wal || main_mtime.is_some_and(|m| m >= active_cutoff));
        if !refresh_active
            && let Some((cached_stamp, cached_events)) = cached_snapshot.get(db_path)
            && cached_stamp == &stamp
        {
            all_events.extend(cached_events.iter().cloned());
            updated_map.insert(
                db_path.clone(),
                CachedFileEntry {
                    stamp,
                    events: cached_events.clone(),
                },
            );
            continue;
        }

        match read_local_conversation_db(db_path, conv_id) {
            Ok(events) => {
                all_events.extend(events.iter().cloned());
                updated_map.insert(db_path.clone(), CachedFileEntry { stamp, events });
            }
            Err(_) => {
                failed_files += 1;
                if let Some((cached_stamp, cached_events)) = cached_snapshot.get(db_path) {
                    all_events.extend(cached_events.iter().cloned());
                    updated_map.insert(
                        db_path.clone(),
                        CachedFileEntry {
                            stamp: cached_stamp.clone(),
                            events: cached_events.clone(),
                        },
                    );
                }
            }
        }
    }

    let degraded = failed_files > 0 && all_events.is_empty();
    let degraded_reason = if failed_files > 0 {
        Some(format!(
            "{failed_files} 个会话库暂时处于锁定状态，已自动沿用缓存或跳过"
        ))
    } else {
        None
    };

    let data = finalize_dashboard(
        all_events,
        db_files.len(),
        degraded,
        degraded_reason,
        data_dir_label.to_string(),
    );

    if let Ok(mut guard) = cache_store().lock() {
        guard
            .by_key_files
            .insert(cache_key.to_string(), updated_map);
        guard
            .by_key_snap
            .insert(cache_key.to_string(), (now, data.clone()));
        if !degraded || data.total_requests > 0 {
            guard
                .by_key_last_good
                .insert(cache_key.to_string(), data.clone());
        }
    }
    data
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteScanPayload {
    #[serde(default)]
    scanned_files: usize,
    #[serde(default)]
    failed_files: usize,
    #[serde(default)]
    degraded: bool,
    #[serde(default)]
    degraded_reason: Option<String>,
    #[serde(default)]
    requests: Vec<UsageRequestEvent>,
}

const REMOTE_USAGE_PY_SCRIPT: &str = r#"
root="$HOME/.gemini/$1"
dir="$root/conversations"
if [ ! -d "$dir" ]; then
  printf '{"scannedFiles":0,"failedFiles":0,"degraded":false,"requests":[]}\n'
  exit 0
fi
if ! command -v python3 >/dev/null 2>&1; then
  printf '{"scannedFiles":0,"failedFiles":0,"degraded":true,"degradedReason":"远端主机未安装 python3，无法只读解析会话数据库","requests":[]}\n'
  exit 0
fi
python3 - "$dir" <<'PY'
import json, os, re, sqlite3, sys
from urllib.parse import quote

conv_dir = sys.argv[1]
KNOWN_MODELS = {
    342: "GPT-OSS 120B (Medium)",
    1016: "Gemini 3.1 Pro (High)",
    1026: "Claude Opus 4.6 (Thinking)",
    1035: "Claude Sonnet 4.6 (Thinking)",
    1071: "Gemini 3.6 Flash (High)",
    1132: "Gemini 3.5 Flash (High)",
    1298: "Gemini 3.7 Flash",
    1318: "Gemini 3.8 Flash",
    1319: "Gemini 3.8 Flash (Medium)",
    1320: "Gemini 3.8 Flash",
    1401: "Claude Opus 5.5 (Medium)",
    1402: "Claude Opus 5.5 (High)",
    1417: "Gemini 4 Argon (High)",
    1418: "Gemini 4 Argon (Medium)",
    1419: "Gemini 4 Argon (Low)",
    1427: "Gemini 4 Carbon (High)",
    1437: "Gemini 4 Carbon (Medium)",
    1525: "Gemini 4 Hydrogen (High)",
    1526: "Gemini 4 Hydrogen (Medium)",
    1528: "Gemini 4 Hydrogen (XHigh)",
    1530: "Gemini 4 Hydrogen (High)",
    1532: "Gemini 4 Neon (High)",
    1533: "Gemini 4 Neon (Medium)",
    1535: "Gemini 4 Neon (XHigh)",
    1537: "Orchestrator (Neon)",
    1668: "Orchestrator (Argon)",
    1669: "Gemini 4 Hydrogen (Orchestrator)",
}
MIN_STREAM_MS = 500.0
MAX_DECODE_TPS = 500.0

def read_varint(data, off):
    val = 0
    shift = 0
    n = len(data)
    while shift < 70 and off < n:
        b = data[off]
        off += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, off
        shift += 7
    raise ValueError("varint")

def pb_fields(data):
    if not data:
        return {}
    if isinstance(data, memoryview):
        data = bytes(data)
    out = {}
    off = 0
    n = len(data)
    while off < n:
        key, off = read_varint(data, off)
        num = key >> 3
        wire = key & 7
        if not num:
            raise ValueError("field0")
        if wire == 0:
            v, off = read_varint(data, off)
            if v >= (1 << 63):
                v -= (1 << 64)
            val = v
        elif wire in (1, 2, 5):
            if wire == 2:
                length, off = read_varint(data, off)
            else:
                length = 8 if wire == 1 else 4
            if off + length > n:
                raise ValueError("trunc")
            val = data[off:off + length]
            off += length
        else:
            raise ValueError("wire")
        out.setdefault(num, []).append(val)
    return out

def pb_first(m, k, default=None):
    vals = m.get(k)
    return vals[0] if vals else default

def pb_nested(m, k):
    b = pb_first(m, k)
    if isinstance(b, (bytes, bytearray)):
        try:
            return pb_fields(b)
        except Exception:
            return {}
    return {}

def pb_str(m, k):
    b = pb_first(m, k)
    if isinstance(b, (bytes, bytearray)):
        return b.decode("utf-8", "replace")
    return ""

def pb_ms(b):
    if not isinstance(b, (bytes, bytearray)) or not b:
        return None
    try:
        m = pb_fields(b)
    except Exception:
        return None
    s = pb_first(m, 1, 0)
    ns = pb_first(m, 2, 0)
    if not isinstance(s, int):
        s = 0
    if not isinstance(ns, int):
        ns = 0
    return s * 1000.0 + ns / 1e6

def pb_step_indices(m, k):
    out = []
    for item in m.get(k, ()):
        if isinstance(item, int):
            out.append(item)
        elif isinstance(item, (bytes, bytearray)):
            off = 0
            n = len(item)
            while off < n:
                try:
                    v, off = read_varint(item, off)
                    out.append(v)
                except Exception:
                    break
    return out

def open_ro(path):
    uri = "file:" + quote(path) + "?mode=ro"
    try:
        c = sqlite3.connect(uri, uri=True, timeout=1.0)
        c.execute("PRAGMA query_only=ON")
        c.execute("PRAGMA schema_version").fetchone()
        return c
    except Exception:
        if not os.path.exists(path + "-wal") and not os.path.exists(path + "-journal"):
            c = sqlite3.connect(uri + "&immutable=1", uri=True, timeout=1.0)
            c.execute("PRAGMA query_only=ON")
            return c
        raise

def scan_db(path, cid):
    conn = open_ro(path)
    try:
        gens = []
        enum_map = dict(KNOWN_MODELS)
        covered_steps = set()
        covered_rids = set()
        try:
            for idx, data in conn.execute("SELECT idx, data FROM gen_metadata ORDER BY idx"):
                if not data:
                    continue
                try:
                    g = pb_fields(data)
                    chat = pb_nested(g, 1)
                    planner = pb_nested(g, 3)
                    plan_exec = pb_nested(planner, 60)
                    usage = pb_nested(chat, 4)
                    m_enum = pb_first(chat, 3, 0) or None
                    e_enum = pb_first(plan_exec, 1, 0) or None
                    m_name = pb_str(chat, 21) or pb_str(chat, 19)
                    if m_enum and m_name:
                        enum_map[m_enum] = m_name
                    step_indices = pb_step_indices(g, 2)
                    for si in step_indices:
                        covered_steps.add(si)
                    rid = ""
                    for raw_kv in chat.get(20, ()):
                        if isinstance(raw_kv, (bytes, bytearray)):
                            kv = pb_fields(raw_kv)
                            if pb_str(kv, 1) == "request_id":
                                rid = pb_str(kv, 2)
                                break
                    if rid:
                        covered_rids.add(rid)
                    retry_errs = []
                    for raw_re in chat.get(17, ()):
                        if isinstance(raw_re, (bytes, bytearray)):
                            msg = pb_str(pb_fields(raw_re), 3)
                            if msg.strip():
                                retry_errs.append(msg)
                    role = ("execution" if m_enum == e_enum else "planner") if e_enum else ""
                    gens.append({
                        "index": idx,
                        "executionId": pb_str(g, 4),
                        "error": pb_str(g, 5),
                        "stepIndices": step_indices,
                        "modelName": m_name,
                        "modelEnum": m_enum,
                        "executionModelEnum": e_enum,
                        "role": role,
                        "inputTokens": max(0, pb_first(usage, 2, 0) or 0),
                        "cacheReadTokens": max(0, pb_first(usage, 5, 0) or 0),
                        "outputTokens": max(0, pb_first(usage, 3, 0) or 0),
                        "thinkingTokens": max(0, pb_first(usage, 9, 0) or 0),
                        "responseTokens": max(0, pb_first(usage, 10, 0) or 0),
                        "requestId": rid,
                        "retries": max(0, pb_first(chat, 14, 0) or 0),
                        "retryErrors": retry_errs,
                        "ttftMs": pb_ms(pb_first(chat, 11)),
                        "streamingMs": pb_ms(pb_first(chat, 12)),
                    })
                except Exception:
                    continue
        except Exception:
            pass

        gen_models = []
        for g in gens:
            resolved = g["modelName"] or (enum_map.get(g["modelEnum"], "") if g["modelEnum"] else "")
            if resolved:
                ms = max(g["stepIndices"]) if g["stepIndices"] else -1
                gen_models.append((ms, g["index"], resolved))

        def preceding_model(step_idx):
            best = None
            for item in gen_models:
                if 0 <= item[0] < step_idx:
                    if best is None or item[0] > best[0] or (item[0] == best[0] and item[1] > best[1]):
                        best = item
            return best[2] if best else (gen_models[0][2] if gen_models else "")

        cols = set()
        try:
            for row in conn.execute("PRAGMA table_info(steps)"):
                cols.add(row[1])
        except Exception:
            pass
        has_st = "step_type" in cols
        has_status = "status" in cols
        has_payload = "step_payload" in cols

        times = {}
        cp_rows = []
        sql = (
            f"SELECT idx, {'step_type' if has_st else 'NULL'}, {'status' if has_status else 'NULL'}, metadata FROM steps ORDER BY idx"
            if cols else ""
        )
        if sql:
            try:
                for idx, st, status, meta in conn.execute(sql):
                    if not meta:
                        continue
                    try:
                        f = pb_fields(meta)
                        times[idx] = (
                            pb_ms(pb_first(f, 1)),
                            pb_ms(pb_first(f, 7)),
                            pb_ms(pb_first(f, 8)),
                            pb_ms(pb_first(f, 32)),
                        )
                        if has_st and st == 23 and idx not in covered_steps:
                            cp_rows.append((idx, status, f))
                    except Exception:
                        continue
            except Exception:
                pass

        forked_after = None
        try:
            has_pr = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='parent_references'").fetchone()
            if has_pr:
                for (raw_pr,) in conn.execute("SELECT data FROM parent_references ORDER BY idx"):
                    if not raw_pr:
                        continue
                    pf = pb_fields(raw_pr)
                    pcid = pb_str(pf, 6).strip()
                    if pcid and pcid != cid and 2 in pf:
                        rs = pb_first(pf, 2, -1)
                        if isinstance(rs, int) and 0 <= rs < 10_000_000:
                            forked_after = rs if forked_after is None else max(forked_after, rs)
        except Exception:
            pass
        min_step = (forked_after + 1) if forked_after is not None else 0
        known_exec_enum = next((g["executionModelEnum"] for g in gens if g["executionModelEnum"]), None)

        events = []
        for g in gens:
            if min_step > 0 and (not g["stepIndices"] or max(g["stepIndices"]) < min_step):
                continue
            model = g["modelName"] or (enum_map.get(g["modelEnum"], "") if g["modelEnum"] else "")
            if not model and not g["error"] and not g["outputTokens"]:
                continue
            created = [times[si][0] for si in g["stepIndices"] if si in times and times[si][0] is not None]
            ts_ms = int(round(min(created))) if created else None
            role = g["role"] or (("execution" if g["modelEnum"] == known_exec_enum else "planner") if (known_exec_enum and g["modelEnum"]) else "")
            ttft = g["ttftMs"]
            stream = g["streamingMs"]
            dur = (ttft + stream) if (ttft is not None and stream is not None) else None
            out_tok = g["outputTokens"]
            stream_decode = out_tok > 0 and stream is not None and stream >= MIN_STREAM_MS and (out_tok * 1000.0 / stream) <= MAX_DECODE_TPS
            eff = stream if stream_decode else dur
            tps = round(out_tok * 1000.0 / eff, 1) if (eff is not None and eff > 0) else None
            e2e = round(out_tok * 1000.0 / dur, 1) if (dur is not None and dur > 0) else None
            tot_in = g["inputTokens"] + g["cacheReadTokens"]
            hit = round(g["cacheReadTokens"] / tot_in * 100.0, 1) if tot_in > 0 else None
            ev_id = g["requestId"] or f"{g['executionId']}:{g['index']}:{ts_ms}:{model}"
            events.append({
                "id": ev_id,
                "conversationId": cid,
                "timestampMs": ts_ms,
                "model": model,
                "role": role,
                "inputTokens": g["inputTokens"],
                "cacheReadTokens": g["cacheReadTokens"],
                "outputTokens": out_tok,
                "cacheHitPercent": hit,
                "thinkingTokens": g["thinkingTokens"],
                "responseTokens": g["responseTokens"],
                "ttftMs": ttft,
                "streamingMs": stream,
                "durationMs": dur,
                "effectiveGenMs": eff,
                "tps": tps,
                "e2eTps": e2e,
                "error": g["error"],
                "status": "error" if g["error"] else ("success" if out_tok > 0 else "recorded"),
                "retries": g["retries"],
                "retryErrors": g["retryErrors"],
            })

        for idx, status, f in cp_rows:
            if min_step > 0 and idx < min_step:
                continue
            u9 = pb_nested(f, 9) if 9 in f else {}
            has_u9 = bool(u9 and ((pb_first(u9, 2, 0) or 0) > 0 or (pb_first(u9, 3, 0) or 0) > 0 or (pb_first(u9, 5, 0) or 0) > 0))
            u = u9 if has_u9 else pb_nested(pb_nested(f, 28), 2)
            if not u:
                continue
            in_tok = max(0, pb_first(u, 2, 0) or 0)
            out_tok = max(0, pb_first(u, 3, 0) or 0)
            cache_tok = max(0, pb_first(u, 5, 0) or 0)
            if in_tok + out_tok + cache_tok <= 0:
                continue
            rid = pb_str(u, 7) or pb_str(u, 11) or pb_str(f, 35)
            if rid and rid in covered_rids:
                continue
            is_comp = False
            if not has_payload:
                is_comp = (not has_status) or status in (3, 5)
            else:
                try:
                    row = conn.execute("SELECT step_payload FROM steps WHERE idx = ?", (idx,)).fetchone()
                    pl = row[0] if row else None
                    if pl:
                        cp = pb_nested(pb_fields(pl), 30)
                        is_comp = bool(pb_str(cp, 5)) if cp else (has_status and status == 5)
                    else:
                        is_comp = bool(has_status and status == 5)
                except Exception:
                    is_comp = False
            m_enum = pb_first(u, 1, 0) or None
            model = (enum_map.get(m_enum, "") if m_enum else "") or preceding_model(idx) or (f"model-{m_enum}" if m_enum else "")
            t = times.get(idx, (None, None, None, None))
            end_ms = t[2] if t[2] is not None else t[1]
            start_ms = t[0] if t[0] is not None else t[3]
            ts_ms = int(round(start_ms)) if start_ms is not None else (int(round(end_ms)) if end_ms is not None else None)
            dur = (end_ms - start_ms) if (start_ms is not None and end_ms is not None and end_ms >= start_ms) else None
            tot_in = in_tok + cache_tok
            hit = round(cache_tok / tot_in * 100.0, 1) if tot_in > 0 else None
            kind = "compaction" if is_comp else "checkpoint"
            events.append({
                "id": rid or f"checkpoint:{cid}:{idx}",
                "conversationId": cid,
                "timestampMs": ts_ms,
                "model": model,
                "role": kind,
                "kind": kind,
                "inputTokens": in_tok,
                "cacheReadTokens": cache_tok,
                "outputTokens": out_tok,
                "cacheHitPercent": hit,
                "thinkingTokens": max(0, pb_first(u, 9, 0) or 0),
                "responseTokens": max(0, pb_first(u, 10, 0) or 0),
                "ttftMs": None,
                "streamingMs": None,
                "durationMs": dur,
                "effectiveGenMs": None,
                "tps": None,
                "e2eTps": None,
                "error": "",
                "status": "success" if out_tok > 0 else "recorded",
                "retries": 0,
                "retryErrors": [],
            })
        return events
    finally:
        conn.close()

try:
    entries = sorted(f for f in os.listdir(conv_dir) if re.match(r"^[\w-]+\.db$", f))
except Exception as e:
    print(json.dumps({"scannedFiles": 0, "failedFiles": 0, "degraded": True, "degradedReason": str(e), "requests": []}))
    sys.exit(0)

all_events = []
failed = 0
for fname in entries:
    cid = fname[:-3]
    try:
        all_events.extend(scan_db(os.path.join(conv_dir, fname), cid))
    except Exception:
        failed += 1

all_events.sort(key=lambda r: (r.get("timestampMs") or 0), reverse=True)
print(json.dumps({
    "scannedFiles": len(entries),
    "failedFiles": failed,
    "degraded": failed > 0 and not all_events,
    "degradedReason": f"{failed} 个远端会话库读取受限" if failed > 0 else None,
    "requests": all_events[:15000],
}, separators=(",", ":")))
PY
"#;

pub async fn get_usage_dashboard(
    target: &ResolvedTarget,
    host_alias: &str,
    data_dir_name: &str,
    force_refresh: bool,
) -> Result<UsageDashboardData> {
    let data_dir = data_dir_name.trim();
    if data_dir.is_empty()
        || !data_dir
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        bail!("Invalid data_dir_name: {data_dir_name}");
    }
    let cache_key = format!("{host_alias}::{data_dir}");

    match &target.transport {
        TargetTransport::Local => {
            let home = std::env::home_dir().context("Could not find home directory")?;
            let conv_dir = home.join(".gemini").join(data_dir).join("conversations");
            let data_dir_owned = data_dir.to_string();
            tokio::task::spawn_blocking(move || {
                collect_local_in_dir(&cache_key, &conv_dir, &data_dir_owned, force_refresh)
            })
            .await
            .context("usage_analytics local scan panicked")
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let now = now_ms();
            if !force_refresh
                && let Ok(guard) = cache_store().lock()
                && let Some((at, snap)) = guard.by_key_snap.get(&cache_key)
                && now - *at < CACHE_TTL_MS
            {
                return Ok(snap.clone());
            }

            let run = run_remote_shell(
                &target.transport,
                REMOTE_USAGE_PY_SCRIPT,
                &[data_dir],
                None,
                REMOTE_SCAN_TIMEOUT,
            )
            .await;

            match run {
                Ok((code, stdout, _stderr)) if code == 0 => {
                    let trimmed = stdout.trim();
                    let json_line = trimmed
                        .lines()
                        .rev()
                        .find(|l| l.trim_start().starts_with('{'))
                        .unwrap_or(trimmed);
                    match serde_json::from_str::<RemoteScanPayload>(json_line) {
                        Ok(payload) => {
                            let data = finalize_dashboard(
                                payload.requests,
                                payload.scanned_files,
                                payload.degraded,
                                payload.degraded_reason.or_else(|| {
                                    if payload.failed_files > 0 {
                                        Some(format!(
                                            "{} 个远端会话库暂时锁定",
                                            payload.failed_files
                                        ))
                                    } else {
                                        None
                                    }
                                }),
                                data_dir.to_string(),
                            );
                            if let Ok(mut guard) = cache_store().lock() {
                                guard
                                    .by_key_snap
                                    .insert(cache_key.clone(), (now, data.clone()));
                                if !data.degraded || data.total_requests > 0 {
                                    guard.by_key_last_good.insert(cache_key, data.clone());
                                }
                            }
                            Ok(data)
                        }
                        Err(parse_err) => {
                            if let Ok(guard) = cache_store().lock()
                                && let Some(last) = guard.by_key_last_good.get(&cache_key)
                            {
                                let mut fb = last.clone();
                                fb.degraded = true;
                                fb.degraded_reason =
                                    Some(format!("远端统计解析失败，沿用缓存：{parse_err}"));
                                return Ok(fb);
                            }
                            Ok(finalize_dashboard(
                                Vec::new(),
                                0,
                                true,
                                Some(format!("远端统计解析失败：{parse_err}")),
                                data_dir.to_string(),
                            ))
                        }
                    }
                }
                Ok((code, _stdout, stderr)) => {
                    let msg = if stderr.trim().is_empty() {
                        format!("远端统计命令退出码 {code}")
                    } else {
                        stderr.trim().to_string()
                    };
                    if let Ok(guard) = cache_store().lock()
                        && let Some(last) = guard.by_key_last_good.get(&cache_key)
                    {
                        let mut fb = last.clone();
                        fb.degraded = true;
                        fb.degraded_reason = Some(msg);
                        return Ok(fb);
                    }
                    Ok(finalize_dashboard(
                        Vec::new(),
                        0,
                        true,
                        Some(msg),
                        data_dir.to_string(),
                    ))
                }
                Err(err) => {
                    if let Ok(guard) = cache_store().lock()
                        && let Some(last) = guard.by_key_last_good.get(&cache_key)
                    {
                        let mut fb = last.clone();
                        fb.degraded = true;
                        fb.degraded_reason = Some(err.to_string());
                        return Ok(fb);
                    }
                    Ok(finalize_dashboard(
                        Vec::new(),
                        0,
                        true,
                        Some(err.to_string()),
                        data_dir.to_string(),
                    ))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_varint(mut v: u64, out: &mut Vec<u8>) {
        loop {
            let mut b = (v & 0x7f) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
    }

    fn encode_field_varint(field: u32, v: u64, out: &mut Vec<u8>) {
        encode_varint(((field as u64) << 3) | 0, out);
        encode_varint(v, out);
    }

    fn encode_field_bytes(field: u32, payload: &[u8], out: &mut Vec<u8>) {
        encode_varint(((field as u64) << 3) | 2, out);
        encode_varint(payload.len() as u64, out);
        out.extend_from_slice(payload);
    }

    fn encode_duration_ms(ms: u64) -> Vec<u8> {
        let mut buf = Vec::new();
        encode_field_varint(1, ms / 1000, &mut buf);
        encode_field_varint(2, (ms % 1000) * 1_000_000, &mut buf);
        buf
    }

    #[test]
    fn decodes_generation_and_checkpoint_and_sqlite_roundtrip() {
        let mut usage = Vec::new();
        encode_field_varint(2, 12_000, &mut usage); // inputTokens
        encode_field_varint(5, 88_000, &mut usage); // cacheReadTokens
        encode_field_varint(3, 1_500, &mut usage); // outputTokens
        encode_field_varint(9, 400, &mut usage); // thinkingTokens
        encode_field_varint(10, 1_100, &mut usage); // responseTokens

        let mut kv = Vec::new();
        encode_field_bytes(1, b"request_id", &mut kv);
        encode_field_bytes(2, b"req-abc-1", &mut kv);

        let mut retry_err = Vec::new();
        encode_field_bytes(3, b"429 temporary busy", &mut retry_err);

        let mut chat = Vec::new();
        encode_field_varint(3, 1532, &mut chat); // Gemini 4 Neon (High)
        encode_field_bytes(4, &usage, &mut chat);
        encode_field_bytes(11, &encode_duration_ms(1250), &mut chat); // ttft 1.25s
        encode_field_bytes(12, &encode_duration_ms(10_000), &mut chat); // stream 10s -> 150 tok/s
        encode_field_varint(14, 1, &mut chat); // retries
        encode_field_bytes(17, &retry_err, &mut chat);
        encode_field_bytes(20, &kv, &mut chat);
        encode_field_bytes(21, b"Gemini 4 Neon (High)", &mut chat);

        let mut gen_buf = Vec::new();
        encode_field_bytes(1, &chat, &mut gen_buf);
        encode_field_varint(2, 5, &mut gen_buf); // step index 5
        encode_field_bytes(4, b"exec-1", &mut gen_buf);

        let decoded = decode_generation(0, &gen_buf).expect("decode_generation");
        assert_eq!(decoded.model_name, "Gemini 4 Neon (High)");
        assert_eq!(decoded.input_tokens, 12_000);
        assert_eq!(decoded.cache_read_tokens, 88_000);
        assert_eq!(decoded.output_tokens, 1_500);
        assert_eq!(decoded.request_id, "req-abc-1");
        assert_eq!(decoded.retries, 1);
        assert_eq!(decoded.retry_errors, vec!["429 temporary busy"]);

        // Test SQLite round-trip with parent_references filtering out step 1
        let tmp_dir = std::env::temp_dir().join(format!("agy-usage-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("conv-1.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
                 CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
                 CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO gen_metadata (idx, data) VALUES (0, ?1)",
                [&gen_buf],
            )
            .unwrap();

            let mut step_meta = Vec::new();
            encode_field_bytes(1, &encode_duration_ms(1_760_000_000_000), &mut step_meta);
            conn.execute(
                "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (5, 1, 3, ?1, NULL)",
                [&step_meta],
            )
            .unwrap();

            // Parent reference forked after step 2 (so step 5 is kept)
            let mut pr = Vec::new();
            encode_field_varint(2, 2, &mut pr);
            encode_field_bytes(6, b"parent-conv", &mut pr);
            conn.execute(
                "INSERT INTO parent_references (idx, data) VALUES (0, ?1)",
                [&pr],
            )
            .unwrap();
        }

        let dash = collect_local_in_dir("test-host::antigravity", &tmp_dir, "antigravity", true);
        assert_eq!(dash.scanned_files, 1);
        assert_eq!(dash.total_requests, 1);
        assert_eq!(dash.total_errors, 1); // expanded from retry_errors
        let ev = &dash.requests[0];
        assert_eq!(ev.id, "req-abc-1");
        assert_eq!(ev.cache_hit_percent, Some(88.0));
        assert_eq!(ev.tps, Some(150.0));
        assert_eq!(ev.timestamp_ms, Some(1_760_000_000_000));

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn classifies_compaction_checkpoint_payload() {
        let mut inner = Vec::new();
        encode_field_bytes(5, b"Summary text", &mut inner);
        let mut payload = Vec::new();
        encode_field_bytes(30, &inner, &mut payload);
        assert!(classify_checkpoint(Some(&payload), Some(3), true, true));
        assert!(!classify_checkpoint(None, Some(3), true, true));
        assert!(classify_checkpoint(None, Some(5), true, true));
    }
}
