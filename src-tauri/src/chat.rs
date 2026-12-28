use crate::{chat_ops, files, remote::Remote};
use anyhow::{Context, Result, bail, ensure};
use base64::Engine as _;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::ipc::Channel;
use tokio::time::timeout;
use url::Url;
use uuid::Uuid;

pub use crate::chat_ops::{
    BtwMessage, BtwSideThread, EditResendResult, ErrorDiagnosis, ForkResult, ImageAttachment,
    LiveActivityEvent, PlanStepItem, SendOptions, SlashCommandItem, StreamTelemetry,
    SuggestedUserInputResult, TokenGroup,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmSummaryBadge {
    /// "working" | "standby" | "finished"
    pub state: String,
    pub working_count: usize,
    pub standby_count: usize,
    pub total_workers: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub cascade_id: String,
    pub title: String,
    pub step_count: u32,
    pub status: String,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub workspace_uris: Vec<String>,
    pub workspace_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub archived: bool,
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swarm: Option<SwarmSummaryBadge>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredProject {
    pub id: String,
    pub name: String,
    pub path: String,
    pub uri: String,
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub uris: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DiscoveredProjectsFetch {
    pub projects: Vec<DiscoveredProject>,
    pub succeeded: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HydrateOutcome {
    Skipped,
    Completed,
    AllLoadsFailed,
}

#[derive(Clone, Debug)]
pub struct ConversationListFetch {
    pub items: Vec<ConversationSummary>,
    pub disk_ids: Vec<String>,
    pub hydrate_outcome: HydrateOutcome,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryActivityItem {
    pub kind: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryImage {
    pub index: usize,
    pub name: String,
    pub mime_type: String,
    pub data_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HistorySegment {
    Text {
        text: String,
    },
    Tools {
        summary: String,
        items: Vec<String>,
    },
    Event {
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Task {
        #[serde(alias = "task_id")]
        task_id: String,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", alias = "exit_code")]
        exit_code: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none", alias = "log_path")]
        log_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryMessage {
    pub role: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<HistoryImage>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub preserve_images: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub activities: Vec<HistoryActivityItem>,
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub tool_count: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub segments: Vec<HistorySegment>,
    /// Trajectory step index of a user message; fork and edit-resend address steps, not UI rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_index: Option<usize>,
}

fn is_zero_usize(value: &usize) -> bool {
    *value == 0
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedConversation {
    pub cascade_id: String,
    pub status: String,
    pub step_count: usize,
    pub messages: Vec<HistoryMessage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspace_paths: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConversationInput {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub pinned: Option<bool>,
    #[serde(default)]
    pub archived: Option<bool>,
    #[serde(default)]
    pub starred: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelQuotaItem {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_fraction: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_time: Option<String>,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBucketItem {
    pub bucket_id: String,
    pub window: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_fraction: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_time: Option<String>,
    #[serde(default)]
    pub is_reset: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPoolItem {
    pub key: String,
    pub label: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_5h: Option<QuotaBucketItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_weekly: Option<QuotaBucketItem>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model_labels: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuotaSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier_description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_credits_remaining: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_credits_monthly: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow_credits_remaining: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow_credits_monthly: Option<i64>,
    pub models: Vec<ModelQuotaItem>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub quota_pools: Vec<QuotaPoolItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_quota_summary: Option<Value>,
}

const MODEL_CONFIG: &str = "/userStatus/cascadeModelConfigData";

pub fn catalog_ready(status: &Value) -> bool {
    status.pointer(MODEL_CONFIG).is_some_and(|config| {
        config["clientModelConfigs"].is_array()
            && config["errorMessage"].as_str().is_none_or(str::is_empty)
    })
}

pub fn models(status: &Value) -> Vec<Model> {
    let mut found = Vec::new();
    for config in status
        .pointer(MODEL_CONFIG)
        .and_then(|config| config["clientModelConfigs"].as_array())
        .into_iter()
        .flatten()
    {
        if config["disabled"].as_bool() == Some(true) {
            continue;
        }
        if let (Some(id), Some(label)) = (
            config
                .pointer("/modelOrAlias/model")
                .and_then(Value::as_str),
            config["label"].as_str(),
        ) && id.starts_with("MODEL_")
            && !found.iter().any(|model: &Model| model.id == id)
        {
            found.push(Model {
                id: id.to_owned(),
                label: label.to_owned(),
            });
        }
    }
    found
}

pub fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
}

fn is_windows_drive_segment(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

pub fn workspace_uri(path: &str) -> Result<String> {
    if path.is_empty() || path.chars().any(char::is_control) {
        bail!("Enter an absolute project path such as /home/me/project or D:\\code\\project.");
    }
    if is_windows_drive_path(path) {
        let drive = (path.as_bytes()[0] as char).to_ascii_uppercase();
        let mut segments = Vec::new();
        for segment in path[3..].split(['\\', '/']) {
            match segment {
                "" | "." => (),
                ".." => {
                    segments.pop();
                }
                _ => segments.push(segment),
            }
        }
        let mut uri = Url::parse(&format!("file:///{drive}:/"))?;
        if !segments.is_empty() {
            uri.path_segments_mut()
                .map_err(|()| anyhow::anyhow!("Invalid file URI"))?
                .pop_if_empty()
                .extend(segments);
        }
        return Ok(uri.into());
    }
    if !path.starts_with('/') {
        bail!("Enter an absolute project path such as /home/me/project or D:\\code\\project.");
    }
    let mut segments = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => (),
            ".." => {
                segments.pop();
            }
            _ => segments.push(segment),
        }
    }
    let mut uri = Url::parse("file:///")?;
    uri.path_segments_mut()
        .map_err(|()| anyhow::anyhow!("Invalid file URI"))?
        .clear()
        .extend(segments);
    Ok(uri.into())
}

pub fn workspace_path_from_uri(uri: &str) -> Option<String> {
    let parsed = Url::parse(uri).ok()?;
    if parsed.scheme() != "file" {
        return None;
    }
    let mut decoded = parsed
        .path_segments()?
        .filter(|segment| !segment.is_empty())
        .map(percent_decode)
        .collect::<Vec<_>>();
    if let Some(first) = decoded.first_mut()
        && is_windows_drive_segment(first)
    {
        let drive = (first.as_bytes()[0] as char).to_ascii_uppercase();
        *first = format!("{drive}:");
        if decoded.len() == 1 {
            return Some(format!("{drive}:/"));
        }
        return Some(decoded.join("/"));
    }
    Some(format!("/{}", decoded.join("/")))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

pub fn normalize_uri_key(uri: &str) -> String {
    if let Some(path) = workspace_path_from_uri(uri)
        && let Ok(normalized) = workspace_uri(&path)
    {
        return normalized;
    }
    uri.trim_end_matches('/').to_owned()
}

fn normalize_status(raw: Option<&str>) -> String {
    match raw.unwrap_or_default() {
        "CASCADE_RUN_STATUS_RUNNING" | "CASCADE_RUN_STATUS_BUSY" => "running".into(),
        "CASCADE_RUN_STATUS_WAITING_FOR_USER" | "CASCADE_RUN_STATUS_WAITING" => "waiting".into(),
        "CASCADE_RUN_STATUS_ERROR" => "error".into(),
        "CASCADE_RUN_STATUS_CANCELED" | "CASCADE_RUN_STATUS_CANCELLED" => "canceled".into(),
        _ => "idle".into(),
    }
}

fn enrich_summary_status(base: String, entry: &Value) -> String {
    if matches!(base.as_str(), "error" | "canceled") {
        return base;
    }
    let has_waiting = entry["waitingSteps"]
        .as_array()
        .is_some_and(|arr| !arr.is_empty())
        || entry
            .pointer("/state/waitingSteps")
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty());
    if has_waiting || base == "waiting" {
        return "waiting".into();
    }
    if base == "running" {
        return base;
    }
    let has_bg = entry["notFullyIdle"].as_bool() == Some(true)
        || entry
            .pointer("/state/notFullyIdle")
            .and_then(Value::as_bool)
            == Some(true)
        || entry["hasRunningSubagents"].as_bool() == Some(true)
        || entry
            .pointer("/state/hasRunningSubagents")
            .and_then(Value::as_bool)
            == Some(true)
        || entry["backgroundTaskCount"]
            .as_u64()
            .is_some_and(|n| n > 0)
        || entry
            .pointer("/state/backgroundTaskCount")
            .and_then(Value::as_u64)
            .is_some_and(|n| n > 0);
    if has_bg {
        return "background".into();
    }
    base
}

pub fn validate_cascade_id(cascade_id: &str) -> Result<&str> {
    let id = cascade_id.trim();
    if id.is_empty() || id.len() > 128 || id.chars().any(char::is_control) {
        bail!("Invalid conversation ID.");
    }
    Ok(id)
}

pub fn collect_workspace_uris(entry: &Value) -> Vec<String> {
    let mut uris = Vec::new();
    let mut push = |uri: &str| {
        if !uri.is_empty() {
            let normalized = normalize_uri_key(uri);
            if !uris.contains(&normalized) {
                uris.push(normalized);
            }
        }
    };
    for source in [
        entry["workspaces"].as_array(),
        entry
            .pointer("/trajectoryMetadata/workspaces")
            .and_then(Value::as_array),
    ]
    .into_iter()
    .flatten()
    {
        for workspace in source {
            if let Some(uri) = workspace["workspaceFolderAbsoluteUri"].as_str() {
                push(uri);
            }
        }
    }
    for uri in entry
        .pointer("/trajectoryMetadata/workspaceUris")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        push(uri);
    }
    uris
}

pub fn parse_swarm_summary_badge(
    members_doc: &Value,
    live_statuses: &std::collections::HashMap<String, String>,
) -> Option<SwarmSummaryBadge> {
    let members = members_doc["members"].as_object()?;
    let mut working_count = 0usize;
    let mut standby_count = 0usize;
    let mut total_workers = 0usize;
    let mut non_monitor_alive = 0usize;

    for (name, entry) in members {
        let is_coordinator = name.eq_ignore_ascii_case("coordinator")
            || entry["role"]
                .as_str()
                .is_some_and(|r| r.eq_ignore_ascii_case("coordinator"));
        if is_coordinator {
            continue;
        }
        total_workers += 1;
        let killed = entry["killed"].as_bool() == Some(true)
            || entry["phase"]
                .as_str()
                .is_some_and(|p| p.eq_ignore_ascii_case("KILLED"));
        if killed {
            continue;
        }
        let cid = entry["conversation_id"].as_str().unwrap_or_default();
        let is_working = if let Some(live) = live_statuses.get(cid) {
            matches!(live.as_str(), "running" | "background" | "waiting")
        } else {
            entry["wake_mode"]
                .as_str()
                .is_some_and(|m| m.eq_ignore_ascii_case("working"))
                && entry["phase"]
                    .as_str()
                    .is_some_and(|p| p.eq_ignore_ascii_case("RUNNING"))
        };
        if is_working {
            working_count += 1;
        } else {
            standby_count += 1;
        }
        if !name.eq_ignore_ascii_case("monitor") {
            non_monitor_alive += 1;
        }
    }

    if total_workers == 0 {
        return None;
    }
    let state = if working_count > 0 {
        "working"
    } else if non_monitor_alive > 0 {
        "standby"
    } else {
        standby_count = 0;
        "finished"
    };
    let title = members_doc["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Some(SwarmSummaryBadge {
        state: state.to_owned(),
        working_count,
        standby_count,
        total_workers,
        title,
    })
}

pub fn parse_conversations(
    response: &Value,
    project_uri: Option<&str>,
) -> Vec<ConversationSummary> {
    let target_uri = project_uri.map(normalize_uri_key);
    let mut items = Vec::new();
    let Some(map) = response["trajectorySummaries"].as_object() else {
        return items;
    };

    // Pass 1: aggregate child/subagent/swarm-worker states up to their top-level parent conversation.
    let mut parent_of: std::collections::HashMap<&str, &str> = std::collections::HashMap::new();
    let mut entry_statuses: std::collections::HashMap<&str, String> =
        std::collections::HashMap::new();
    for (cascade_id, entry) in map {
        let status = enrich_summary_status(normalize_status(entry["status"].as_str()), entry);
        entry_statuses.insert(cascade_id.as_str(), status);
        if let Some(parent) = entry
            .pointer("/trajectoryMetadata/parentConversationId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|p| !p.is_empty())
        {
            parent_of.insert(cascade_id.as_str(), parent);
        }
    }
    let mut child_waiting: HashSet<&str> = HashSet::new();
    let mut child_running: HashSet<&str> = HashSet::new();
    for (&child_id, &direct_parent) in &parent_of {
        let mut root = direct_parent;
        for _ in 0..8 {
            if let Some(&higher) = parent_of.get(root)
                && higher != root
            {
                root = higher;
            } else {
                break;
            }
        }
        match entry_statuses.get(child_id).map(String::as_str) {
            Some("waiting") => {
                child_waiting.insert(root);
            }
            Some("running" | "background") => {
                child_running.insert(root);
            }
            _ => {}
        }
    }

    for (cascade_id, entry) in map {
        if parent_of.contains_key(cascade_id.as_str()) {
            continue;
        }
        let workspace_uris = collect_workspace_uris(entry);
        if let Some(ref target) = target_uri
            && !workspace_uris.iter().any(|uri| uri == target)
        {
            continue;
        }
        let workspace_paths = workspace_uris
            .iter()
            .filter_map(|uri| workspace_path_from_uri(uri))
            .collect();
        let title = entry
            .pointer("/annotations/title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                entry["summary"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_default()
            .to_owned();
        let step_count = entry["stepCount"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .or_else(|| entry["stepCount"].as_str()?.parse().ok())
            .unwrap_or(0);
        let created_at = entry["createdTime"]
            .as_str()
            .or_else(|| {
                entry
                    .pointer("/trajectoryMetadata/createdAt")
                    .and_then(Value::as_str)
            })
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let updated_at = entry["lastModifiedTime"]
            .as_str()
            .or_else(|| entry["lastUserInputTime"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| created_at.clone());
        let mut status = entry_statuses
            .get(cascade_id.as_str())
            .cloned()
            .unwrap_or_else(|| "idle".to_owned());
        if child_waiting.contains(cascade_id.as_str())
            && !matches!(status.as_str(), "error" | "canceled")
        {
            status = "waiting".to_owned();
        } else if child_running.contains(cascade_id.as_str()) && status == "idle" {
            status = "background".to_owned();
        }
        items.push(ConversationSummary {
            cascade_id: cascade_id.clone(),
            title,
            step_count,
            status,
            created_at,
            updated_at,
            workspace_uris,
            workspace_paths,
            project_id: entry
                .pointer("/trajectoryMetadata/projectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            archived: entry
                .pointer("/annotations/archived")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            pinned: entry
                .pointer("/annotations/pinned")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            swarm: None,
        });
    }
    items.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.cascade_id.cmp(&b.cascade_id))
    });
    items
}

fn parse_image_desc_number_and_name(desc: &str, fallback_index: usize) -> (usize, String) {
    let trimmed = desc.trim();
    if let Some(rest) = trimmed.strip_prefix("[Image #")
        && let Some(end) = rest.find(']')
        && let Ok(num) = rest[..end].trim().parse::<usize>()
        && num > 0
    {
        let label = rest[end + 1..].trim();
        let name = if label.is_empty() {
            format!("image-{num}")
        } else {
            label.to_owned()
        };
        return (num, name);
    }
    let name = if trimmed.is_empty() {
        format!("image-{fallback_index}")
    } else {
        trimmed.to_owned()
    };
    (fallback_index, name)
}

fn infer_image_mime_from_path(path: &str) -> Option<&'static str> {
    let clean = path.split(['?', '#']).next().unwrap_or(path);
    let ext = clean.rsplit('.').next()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "svg" => Some("image/svg+xml"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

fn normalize_media_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("file://") {
        return workspace_path_from_uri(trimmed).or_else(|| Some(trimmed.to_owned()));
    }
    Some(trimmed.to_owned())
}

fn format_media_data_url(raw: &str, mime_type: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("data:") {
        trimmed.to_owned()
    } else {
        format!("data:{mime_type};base64,{trimmed}")
    }
}

pub(crate) fn user_input_images(step: &Value) -> Vec<HistoryImage> {
    let media_items = step
        .pointer("/userInput/media")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let legacy_items = if media_items.is_empty() {
        step.pointer("/userInput/images")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    } else {
        &[]
    };
    let source_items = if !media_items.is_empty() {
        media_items
    } else {
        legacy_items
    };
    if source_items.is_empty() {
        return Vec::new();
    }
    let mut images = Vec::new();
    for item in source_items {
        let path = item
            .get("uri")
            .or_else(|| item.get("sourceUri"))
            .and_then(Value::as_str)
            .and_then(normalize_media_path);
        let raw_mime = item
            .get("mimeType")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        let mime_type = if raw_mime.to_ascii_lowercase().starts_with("image/") {
            raw_mime.to_owned()
        } else if raw_mime.is_empty()
            && let Some(inferred) = path.as_deref().and_then(infer_image_mime_from_path)
        {
            inferred.to_owned()
        } else {
            continue;
        };
        let inline_raw = item
            .get("inlineData")
            .or_else(|| item.get("base64Data"))
            .or_else(|| item.get("data"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let thumb_raw = item
            .get("thumbnail")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if inline_raw.is_none() && thumb_raw.is_none() && path.is_none() {
            continue;
        }
        let data_url = inline_raw
            .or(thumb_raw)
            .map(|raw| format_media_data_url(raw, &mime_type))
            .unwrap_or_default();
        let desc = item
            .get("description")
            .or_else(|| item.get("caption"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        let fallback_idx = images.len() + 1;
        let (index, mut name) = parse_image_desc_number_and_name(desc, fallback_idx);
        if desc.trim().is_empty() {
            if let Some(display) = item
                .get("displayName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                name = display.to_owned();
            } else if let Some(file_name) = path
                .as_deref()
                .and_then(|p| p.rsplit(['/', '\\']).next())
                .filter(|s| !s.is_empty())
            {
                name = file_name.to_owned();
            }
        }
        images.push(HistoryImage {
            index,
            name,
            mime_type,
            data_url,
            path,
        });
    }
    images
}

const STRUCTURED_SLASH_POINTERS: [&str; 22] = [
    "/item/slashCommand/info/name",
    "/item/slashCommand/name",
    "/item/slashCommand/command",
    "/slashCommand/info/name",
    "/slashCommand/name",
    "/slashCommand/command",
    "/item/slash_command/info/name",
    "/item/slash_command/name",
    "/item/slash_command/command",
    "/slash_command/info/name",
    "/slash_command/name",
    "/slash_command/command",
    "/item/workflow/info/name",
    "/item/workflow/name",
    "/workflow/info/name",
    "/workflow/name",
    "/item/skill/info/name",
    "/item/skill/name",
    "/item/skill/skillName",
    "/skill/info/name",
    "/skill/name",
    "/skill/skillName",
];

fn normalize_structured_slash_token(raw: &str) -> Option<String> {
    let name = raw.trim().trim_start_matches('/').trim();
    if name.is_empty()
        || name.len() > 64
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':'))
    {
        return None;
    }
    Some(format!("/{name}"))
}

fn extract_structured_slash_token(value: &Value) -> Option<String> {
    STRUCTURED_SLASH_POINTERS
        .iter()
        .find_map(|ptr| value.pointer(ptr).and_then(Value::as_str))
        .and_then(normalize_structured_slash_token)
}

fn extract_skill_tag_names(text: &str) -> Vec<String> {
    let lower = text.to_ascii_lowercase();
    let mut names = Vec::new();
    let mut cursor = 0;
    while let Some(open_rel) = lower[cursor..].find("<skill>") {
        let content_start = cursor + open_rel + "<skill>".len();
        let Some(close_rel) = lower[content_start..].find("</skill>") else {
            break;
        };
        let inner = &text[content_start..content_start + close_rel];
        let inner_lower = &lower[content_start..content_start + close_rel];

        let quoted = inner_lower.find("use the").and_then(|idx| {
            let after = &inner[idx + "use the".len()..];
            if !after.chars().next().is_some_and(char::is_whitespace) {
                return None;
            }
            let rest = after.trim_start().strip_prefix('"')?;
            let q2 = rest.find('"')?;
            let tail = rest[q2 + 1..].trim_start().to_ascii_lowercase();
            if tail.starts_with("skill") {
                let name = rest[..q2].trim();
                (!name.is_empty()).then(|| name.to_owned())
            } else {
                None
            }
        });

        let folder = inner_lower
            .find("path to the skill file is:")
            .and_then(|idx| {
                let after = inner[idx + "path to the skill file is:".len()..].trim_start();
                let path = after
                    .split(|c: char| c.is_whitespace() || c == '<')
                    .next()
                    .unwrap_or_default()
                    .trim();
                let mut prev = None;
                let mut last = None;
                for seg in path.split(['/', '\\']).filter(|s| !s.is_empty()) {
                    prev = last;
                    last = Some(seg);
                }
                match last {
                    Some(seg) if seg.eq_ignore_ascii_case("skill.md") => prev,
                    other => other,
                }
                .map(str::to_owned)
            });

        if let Some(name) = quoted.or(folder) {
            names.push(name);
        }
        cursor = content_start + close_rel + "</skill>".len();
    }
    names
}

fn has_inline_at_slash_mention(text: &str, cmd_key: &str) -> bool {
    let Some(rest) = text.trim_start().strip_prefix("@[") else {
        return false;
    };
    let Some(end) = rest.find(']') else {
        return false;
    };
    rest[..end]
        .trim()
        .strip_prefix('/')
        .is_some_and(|name| name.trim().eq_ignore_ascii_case(cmd_key))
}

fn prepend_slash_if_missing(token: &str, text: &str) -> String {
    let key = token.trim_start_matches('/').to_ascii_lowercase();
    let already_in_text = chat_ops::parse_leading_slash_command(text)
        .is_some_and(|(cmd, _)| cmd == key)
        || extract_skill_tag_names(text)
            .iter()
            .any(|name| name.eq_ignore_ascii_case(&key))
        || has_inline_at_slash_mention(text, &key);
    if already_in_text {
        return text.trim_start_matches([' ', '\t']).to_owned();
    }
    let trimmed_leading = text.trim_start_matches([' ', '\t']);
    if trimmed_leading.is_empty() {
        token.to_owned()
    } else if trimmed_leading.starts_with(['\n', '\r']) {
        format!("{token}{trimmed_leading}")
    } else {
        format!("{token} {trimmed_leading}")
    }
}

fn join_user_input_items(items: &[Value]) -> Option<(String, bool)> {
    let plain_text: String = items
        .iter()
        .filter_map(|item| item["text"].as_str())
        .filter(|text| !text.is_empty())
        .collect();
    let leading_plain_cmd =
        chat_ops::parse_leading_slash_command(&plain_text).map(|(cmd, _)| cmd);
    let skill_tag_names: HashSet<String> = extract_skill_tag_names(&plain_text)
        .into_iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();

    let mut out = String::new();
    let mut seen_structured = HashSet::new();
    let mut saw_structured = false;
    let mut last_was_structured = false;
    let mut skipped_leading_structured = false;

    for item in items {
        if let Some(token) = extract_structured_slash_token(item) {
            saw_structured = true;
            let key = token.trim_start_matches('/').to_ascii_lowercase();
            let already_in_text = leading_plain_cmd.as_deref() == Some(key.as_str())
                || skill_tag_names.contains(&key)
                || has_inline_at_slash_mention(&plain_text, &key);
            if already_in_text || !seen_structured.insert(key) {
                if out.trim().is_empty() {
                    out.clear();
                    skipped_leading_structured = true;
                }
            } else {
                if out.trim().is_empty() {
                    out.clear();
                } else if !out.chars().last().is_some_and(char::is_whitespace) {
                    out.push(' ');
                }
                out.push_str(&token);
                last_was_structured = true;
            }
        }
        if let Some(text) = item["text"].as_str().filter(|text| !text.is_empty()) {
            if out.is_empty() && skipped_leading_structured {
                let trimmed = text.trim_start();
                if !trimmed.is_empty() {
                    out.push_str(trimmed);
                    skipped_leading_structured = false;
                }
            } else if last_was_structured {
                if text.starts_with(['\n', '\r']) {
                    out.push_str(text);
                    last_was_structured = false;
                } else {
                    let trimmed = text.trim_start_matches([' ', '\t']);
                    if trimmed.starts_with(['\n', '\r']) {
                        out.push_str(trimmed);
                        last_was_structured = false;
                    } else if !trimmed.is_empty() {
                        out.push(' ');
                        out.push_str(trimmed);
                        last_was_structured = false;
                    }
                }
            } else {
                out.push_str(text);
            }
        }
    }

    if out.trim().is_empty() {
        None
    } else {
        Some((out, saw_structured))
    }
}

pub(crate) fn user_input_text(step: &Value) -> Option<String> {
    let input = step.get("userInput")?;
    if let Some(items) = input["items"].as_array()
        && let Some((reconstructed, saw_structured_slash)) = join_user_input_items(items)
    {
        if !saw_structured_slash
            && chat_ops::parse_leading_slash_command(&reconstructed).is_none()
            && let Some(resp) = input["userResponse"].as_str()
            && let Some((resp_cmd, resp_trailing)) = chat_ops::parse_leading_slash_command(resp)
            && !resp_trailing.is_empty()
            && resp_trailing == reconstructed.trim()
        {
            let raw_token = resp
                .split_whitespace()
                .next()
                .filter(|t| t.starts_with('/'))
                .map(str::to_owned)
                .unwrap_or_else(|| format!("/{resp_cmd}"));
            return Some(format!("{raw_token} {}", reconstructed.trim()));
        }
        return Some(reconstructed);
    }

    let top_level_slash = extract_structured_slash_token(input);
    for field in ["userResponse", "query"] {
        if let Some(text) = input[field].as_str().filter(|text| !text.trim().is_empty()) {
            if let Some(token) = top_level_slash {
                return Some(prepend_slash_if_missing(&token, text));
            }
            return Some(text.to_owned());
        }
    }
    top_level_slash
}

fn assistant_step_text(step: &Value) -> Option<&str> {
    step.pointer("/plannerResponse/modifiedResponse")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .or_else(|| answer(step))
        .or_else(|| {
            step.pointer("/notifyUser/notificationContent")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
        })
}

pub(crate) fn short_path_label(raw: &str) -> String {
    let trimmed = raw.trim();
    let decoded = workspace_path_from_uri(trimmed).unwrap_or_else(|| trimmed.to_owned());
    decoded
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(&decoded)
        .to_owned()
}

pub(crate) fn truncate_activity(text: &str, max_chars: usize) -> String {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out: String = clean.chars().take(max_chars).collect();
    if clean.chars().count() > max_chars {
        out.push('…');
    }
    out
}

fn describe_tool_step(step: &Value) -> Option<String> {
    if let Some(cmd) = step
        .pointer("/runCommand/commandLine")
        .or_else(|| step.pointer("/runCommand/command"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Some(format!("运行命令：{}", truncate_activity(cmd, 72)));
    }
    for (ptr, verb) in [
        ("/viewFile/absolutePathUri", "查看文件"),
        ("/viewFile/path", "查看文件"),
        ("/readFile/absolutePathUri", "读取文件"),
        ("/readFile/path", "读取文件"),
        ("/writeToFile/targetFile", "写入文件"),
        ("/writeFile/path", "写入文件"),
        ("/codeAction/targetFile", "编辑文件"),
        ("/replaceFileContent/targetFile", "编辑文件"),
        ("/multiReplaceFileContent/targetFile", "编辑文件"),
        ("/listDir/directoryPath", "列出目录"),
        ("/findByName/pattern", "查找文件"),
        ("/grepSearch/query", "搜索代码"),
    ] {
        if let Some(target) = step
            .pointer(ptr)
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            let detail = if verb == "搜索代码" || verb == "查找文件" {
                truncate_activity(target, 48)
            } else {
                short_path_label(target)
            };
            return Some(format!("{verb}：{detail}"));
        }
    }
    if let Some(tool) = step
        .pointer("/metadata/toolCall/name")
        .or_else(|| step.pointer("/mcpToolCall/toolName"))
        .or_else(|| step.pointer("/generic/toolCall/name"))
        .or_else(|| step.pointer("/generic/toolName"))
        .or_else(|| step.pointer("/generic/name"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        let meta_summary = step
            .pointer("/metadata/toolCallSummary")
            .or_else(|| step.pointer("/generic/summary"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let args_val = [
            "/metadata/toolCall/argumentsJson",
            "/generic/toolCall/argumentsJson",
            "/generic/argumentsJson",
            "/mcpToolCall/argumentsJson",
        ]
        .into_iter()
        .find_map(|ptr| {
            step.pointer(ptr)
                .and_then(Value::as_str)
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        });
        let lower = tool.trim().to_ascii_lowercase();
        if lower == "update_steps" || lower == "update_focus" {
            return None;
        }
        let summary = args_val
            .as_ref()
            .and_then(|v| v.get("toolSummary").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(meta_summary);
        let path_arg = args_val
            .as_ref()
            .and_then(|v| {
                v.get("Path")
                    .or_else(|| v.get("path"))
                    .or_else(|| v.get("targetFile"))
                    .and_then(Value::as_str)
            })
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let verb = if lower.contains("invoke_subagent") {
            "启动子 Agent"
        } else if lower.contains("read_file")
            || lower.contains("read_slices")
            || lower.contains("quick_outline")
        {
            "读取文件"
        } else if lower.contains("edit_file")
            || lower.contains("write_file")
            || lower.contains("apply_edits")
        {
            "编辑文件"
        } else if lower.contains("search") || lower.contains("grep") || lower.contains("find") {
            "检索代码"
        } else if lower.contains("run_command") || lower.contains("run_checks") {
            "运行命令"
        } else {
            "调用工具"
        };
        let role_arg = args_val
            .as_ref()
            .and_then(|v| {
                v.get("Role")
                    .or_else(|| v.get("role"))
                    .and_then(Value::as_str)
            })
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let detail = role_arg
            .map(|r| truncate_activity(r, 48))
            .or_else(|| path_arg.map(short_path_label))
            .or_else(|| summary.map(|s| truncate_activity(s, 64)))
            .unwrap_or_else(|| truncate_activity(tool, 48));
        return Some(format!("{verb}：{detail}"));
    }
    let step_type = step["type"].as_str().unwrap_or_default();
    if step_type.is_empty()
        || matches!(
            step_type,
            "CORTEX_STEP_TYPE_USER_INPUT"
                | "CORTEX_STEP_TYPE_PLANNER_RESPONSE"
                | "CORTEX_STEP_TYPE_NOTIFY_USER"
                | "CORTEX_STEP_TYPE_ERROR_MESSAGE"
                | "CORTEX_STEP_TYPE_SYSTEM_MESSAGE"
                | "CORTEX_STEP_TYPE_CHECKPOINT"
                | "CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE"
                | "CORTEX_STEP_TYPE_CONVERSATION_HISTORY"
                | "CORTEX_STEP_TYPE_KNOWLEDGE_ARTIFACTS"
                | "CORTEX_STEP_TYPE_TASK_BOUNDARY"
        )
    {
        return None;
    }
    if let Some(summary) = step
        .pointer("/metadata/toolCallSummary")
        .or_else(|| step.pointer("/generic/summary"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(truncate_activity(summary, 72));
    }
    let nice = step_type
        .strip_prefix("CORTEX_STEP_TYPE_")
        .unwrap_or(step_type)
        .to_ascii_lowercase()
        .replace('_', " ");
    if nice.is_empty() || nice == "generic" {
        return None;
    }
    Some(format!("执行步骤：{nice}"))
}

#[derive(Clone, Debug)]
struct TaskChunkData {
    task_id: String,
    title: String,
    command: Option<String>,
    status: String,
    duration: Option<String>,
    exit_code: Option<i32>,
    log_path: Option<String>,
    output: Option<String>,
}

#[derive(Clone, Debug)]
struct TaskCompletion {
    status: String,
    duration: Option<String>,
    exit_code: Option<i32>,
    log_path: Option<String>,
    output: Option<String>,
}

#[derive(Default)]
struct TaskLifecycleIndex {
    completions: BTreeMap<String, TaskCompletion>,
    /// Maps `<conversation_id>/task-<n>` -> `(step_idx, optional message content)` from `<SYSTEM_MESSAGE> ... sender=...`.
    sender_triggers: BTreeMap<String, (usize, Option<String>)>,
    last_restart_step: Option<usize>,
}

enum TurnChunk {
    Text(String),
    Tool(String),
    Event {
        label: String,
        detail: Option<String>,
    },
    Task(TaskChunkData),
}

fn truncate_tail_chars(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_owned();
    }
    let skip = trimmed.chars().count().saturating_sub(max_chars);
    let tail: String = trimmed.chars().skip(skip).collect();
    format!("…\n{}", tail.trim_start())
}

fn extract_raw_system_text(step: &Value) -> Option<String> {
    if let Some(txt) = step
        .pointer("/systemMessage/message")
        .or_else(|| step.pointer("/systemMessage/content"))
        .or_else(|| step.pointer("/ephemeralMessage/content"))
        .or_else(|| step.pointer("/ephemeralMessage/message"))
        .or_else(|| step.pointer("/subagentMessage/message"))
        .or_else(|| step.pointer("/subagentMessage/content"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(txt.to_owned());
    }
    if let Some(user_txt) = user_input_text(step)
        && user_input_images(step).is_empty()
        && user_txt.contains("<SYSTEM_MESSAGE>")
    {
        return Some(user_txt);
    }
    None
}

fn extract_quoted_task_id(text: &str) -> Option<String> {
    let marker = "Task id \"";
    let start = text.find(marker)? + marker.len();
    let end = text[start..].find('"')?;
    let id = text[start..start + end].trim();
    if id.is_empty() {
        None
    } else {
        Some(id.to_owned())
    }
}

fn extract_log_uri_from_text(text: &str) -> Option<String> {
    for prefix in ["Task logs are available at:", "Log:"] {
        if let Some(idx) = text.rfind(prefix) {
            let line = text[idx + prefix.len()..]
                .lines()
                .next()
                .unwrap_or("")
                .trim();
            if !line.is_empty() {
                return Some(line.to_owned());
            }
        }
    }
    None
}

fn extract_step_tool_args(step: &Value) -> Option<Value> {
    [
        "/metadata/toolCall/argumentsJson",
        "/generic/toolCall/argumentsJson",
        "/generic/argumentsJson",
        "/generic/arguments",
        "/generic/args",
    ]
    .into_iter()
    .find_map(|ptr| {
        let v = step.pointer(ptr)?;
        if let Some(s) = v.as_str() {
            serde_json::from_str::<Value>(s).ok()
        } else if v.is_object() {
            Some(v.clone())
        } else {
            None
        }
    })
}

fn extract_sender_task_message(text: &str) -> Option<(String, Option<String>)> {
    let idx = text.find("sender=")?;
    let rest = &text[idx + "sender=".len()..];
    let sender = rest
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim_matches('"')
        .trim();
    if !sender.contains("/task-") || !is_plausible_task_id(sender) {
        return None;
    }
    let content = rest
        .find("content=")
        .map(|c| {
            let body = &rest[c + "content=".len()..];
            let body = body.split("</SYSTEM_MESSAGE>").next().unwrap_or(body);
            truncate_tail_chars(body, 2000)
        })
        .filter(|s| !s.is_empty());
    Some((sender.to_owned(), content))
}

fn extract_killed_task_id_from_manage_step(step: &Value) -> Option<String> {
    if !step_tool_name(step).eq_ignore_ascii_case("manage_task") {
        return None;
    }
    let status_upper = step["status"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if status_upper.contains("RUNNING")
        || status_upper.contains("WAITING")
        || status_upper.contains("ERROR")
        || status_upper.contains("FAIL")
        || status_upper.contains("CANCEL")
    {
        return None;
    }
    let args = extract_step_tool_args(step)?;
    let action = args
        .get("Action")
        .or_else(|| args.get("action"))
        .and_then(Value::as_str)
        .map(str::trim)?;
    if !action.eq_ignore_ascii_case("kill") {
        return None;
    }
    let task_id = args
        .get("TaskId")
        .or_else(|| args.get("taskId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| is_plausible_task_id(id))?;
    Some(task_id.to_owned())
}

fn is_one_shot_timer_task(step: &Value, args_val: Option<&Value>, output_text: &str) -> bool {
    if let Some(args) = args_val {
        let has_cron = args
            .get("CronExpression")
            .or_else(|| args.get("cronExpression"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if has_cron {
            return false;
        }
        let has_duration = args
            .get("DurationSeconds")
            .or_else(|| args.get("durationSeconds"))
            .is_some_and(|v| !v.is_null());
        if has_duration {
            return true;
        }
    }
    if output_text.contains("Task Description: Cron:") {
        return false;
    }
    if output_text.contains("Task Description: Timer:") {
        return true;
    }
    step_tool_name(step).eq_ignore_ascii_case("schedule") && args_val.is_none()
}

fn extract_task_completions(indexed: &[(usize, &Value)]) -> TaskLifecycleIndex {
    let mut index = TaskLifecycleIndex::default();

    for &(step_idx, step) in indexed {
        if let Some(killed_id) = extract_killed_task_id_from_manage_step(step) {
            index
                .completions
                .entry(killed_id)
                .or_insert_with(|| TaskCompletion {
                    status: "canceled".to_owned(),
                    duration: None,
                    exit_code: None,
                    log_path: None,
                    output: None,
                });
            continue;
        }
        let Some(txt) = extract_raw_system_text(step) else {
            continue;
        };
        if txt.contains("All your subagents and background tasks have been stopped") {
            index.last_restart_step = Some(step_idx);
        }
        if let Some((sender_id, content)) = extract_sender_task_message(&txt) {
            index.sender_triggers.insert(sender_id, (step_idx, content));
        }
        let Some(task_id) = extract_quoted_task_id(&txt) else {
            continue;
        };
        if txt.contains("finished with result") {
            let duration = txt.lines().find_map(|l| {
                l.trim()
                    .strip_prefix("Duration:")
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty())
            });
            let exit_code = txt.lines().find_map(|l| {
                let t = l.trim();
                let rest = t.strip_prefix("Command exited with code ")?;
                rest.trim_end_matches('.').trim().parse::<i32>().ok()
            });
            let log_path = extract_log_uri_from_text(&txt);
            let output = txt
                .find("Command output:")
                .map(|idx| {
                    let body = &txt[idx + "Command output:".len()..];
                    let body = body.split("\nLog:").next().unwrap_or(body);
                    let body = body.split("</SYSTEM_MESSAGE>").next().unwrap_or(body);
                    truncate_tail_chars(body, 6000)
                })
                .filter(|s| !s.is_empty());
            let status = if exit_code.is_some_and(|c| c != 0) {
                "failed".to_owned()
            } else {
                "done".to_owned()
            };
            index.completions.insert(
                task_id,
                TaskCompletion {
                    status,
                    duration,
                    exit_code,
                    log_path,
                    output,
                },
            );
        } else if txt.contains("was canceled") || txt.contains("was cancelled") {
            index.completions.insert(
                task_id,
                TaskCompletion {
                    status: "canceled".to_owned(),
                    duration: None,
                    exit_code: None,
                    log_path: extract_log_uri_from_text(&txt),
                    output: None,
                },
            );
        }
    }

    index
}

fn extract_step_output_text(step: &Value) -> Option<String> {
    for ptr in [
        "/generic/result/result",
        "/generic/result/output",
        "/generic/result/text",
        "/generic/result/message",
        "/generic/result",
        "/generic/output",
        "/runCommand/combinedOutput/full",
        "/runCommand/output",
        "/metadata/toolCallOutput",
    ] {
        if let Some(s) = step
            .pointer(ptr)
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty())
        {
            return Some(s.to_owned());
        }
    }
    None
}

struct ExtractedTaskDetails {
    task_id: Option<String>,
    log_path: Option<String>,
    log_output: Option<String>,
    command: Option<String>,
    title: Option<String>,
}

fn extract_task_details_obj(step: &Value) -> Option<ExtractedTaskDetails> {
    let td = step
        .get("taskDetails")
        .or_else(|| step.get("task_details"))
        .and_then(Value::as_object)?;
    if td.is_empty() {
        return None;
    }

    let pick_str = |keys: &[&str]| -> Option<String> {
        keys.iter().find_map(|k| {
            td.get(*k)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
    };

    let mut task_id = pick_str(&["taskId", "task_id", "id"]);
    if task_id.is_none() {
        task_id = td.values().find_map(|v| {
            let s = v.as_str()?.trim();
            if s.contains("/task-") && !s.contains('\n') && !s.contains(' ') {
                Some(s.to_owned())
            } else {
                None
            }
        });
    }

    let mut log_path = pick_str(&[
        "logUri",
        "logFileUri",
        "logPath",
        "log_uri",
        "log_file_uri",
        "log_path",
        "outputUri",
    ]);
    if log_path.is_none() {
        log_path = td.values().find_map(|v| {
            let s = v.as_str()?.trim();
            if (s.starts_with("file://") || s.ends_with(".log")) && !s.contains('\n') {
                Some(s.to_owned())
            } else {
                None
            }
        });
    }

    let log_output = pick_str(&[
        "logOutput",
        "recentOutput",
        "output",
        "log_output",
        "recent_output",
        "tail",
    ])
    .map(|s| truncate_tail_chars(&s, 4000));

    let command = pick_str(&["commandLine", "command", "description", "command_line"]);
    let title = pick_str(&["toolSummary", "summary", "title", "tool_summary"]);

    if task_id.is_none() && log_path.is_none() && log_output.is_none() {
        return None;
    }

    Some(ExtractedTaskDetails {
        task_id,
        log_path,
        log_output,
        command,
        title,
    })
}

fn step_tool_name(step: &Value) -> &str {
    step.pointer("/metadata/toolCall/name")
        .or_else(|| step.pointer("/generic/toolCall/name"))
        .or_else(|| step.pointer("/generic/toolName"))
        .or_else(|| step.pointer("/generic/name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
}

fn is_generic_run_command_step(step: &Value) -> bool {
    step_tool_name(step).eq_ignore_ascii_case("run_command")
}

fn is_background_capable_step(step: &Value) -> bool {
    if step.get("runCommand").is_some() {
        return true;
    }
    let name = step_tool_name(step);
    name.is_empty()
        || name.eq_ignore_ascii_case("run_command")
        || name.eq_ignore_ascii_case("run_workflow")
        || name.eq_ignore_ascii_case("schedule")
        || name.eq_ignore_ascii_case("invoke_subagent")
}

fn is_plausible_task_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'/' | b'.'))
}

fn extract_background_task_step(
    step_idx: usize,
    step: &Value,
    lifecycle: &TaskLifecycleIndex,
) -> Option<TaskChunkData> {
    let output_text = extract_step_output_text(step).unwrap_or_default();
    let task_details = extract_task_details_obj(step);
    if task_details.is_none() && !is_background_capable_step(step) {
        return None;
    }
    let bg_marker = "Tool is running as a background task with task id:";
    let step_status_upper = step["status"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let is_running_or_waiting =
        step_status_upper.contains("RUNNING") || step_status_upper.contains("WAITING");
    let is_live_run_cmd =
        (step.get("runCommand").is_some() || is_generic_run_command_step(step))
            && is_running_or_waiting;

    let task_id = if let Some(id) = task_details.as_ref().and_then(|td| td.task_id.clone()) {
        id
    } else if let Some(rest) = output_text.trim_start().strip_prefix(bg_marker) {
        let id = rest.lines().next().unwrap_or("").trim();
        if !is_plausible_task_id(id) {
            return None;
        }
        id.to_owned()
    } else if task_details.is_some() {
        format!("task-step-{step_idx}")
    } else if is_live_run_cmd {
        format!("run-cmd-step-{step_idx}")
    } else {
        return None;
    };

    let args_val = extract_step_tool_args(step);

    let command = step
        .pointer("/runCommand/commandLine")
        .or_else(|| step.pointer("/runCommand/command"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| task_details.as_ref().and_then(|td| td.command.clone()))
        .or_else(|| {
            args_val.as_ref().and_then(|v| {
                v.get("CommandLine")
                    .or_else(|| v.get("commandLine"))
                    .or_else(|| v.get("command"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
        });

    let title = task_details
        .as_ref()
        .and_then(|td| td.title.as_deref())
        .or_else(|| {
            args_val
                .as_ref()
                .and_then(|v| v.get("toolSummary").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            step.pointer("/metadata/toolCallSummary")
                .or_else(|| step.pointer("/generic/summary"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            output_text.lines().find_map(|l| {
                l.trim()
                    .strip_prefix("Task Description:")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
        })
        .or_else(|| {
            args_val
                .as_ref()
                .and_then(|v| v.get("Prompt").or_else(|| v.get("prompt")).and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(|s| truncate_activity(s, 72))
        .or_else(|| command.as_deref().map(|c| truncate_activity(c, 72)))
        .unwrap_or_else(|| "后台命令任务".to_owned());

    let initial_log_path = task_details
        .as_ref()
        .and_then(|td| td.log_path.clone())
        .or_else(|| extract_log_uri_from_text(&output_text))
        .or_else(|| {
            step.pointer("/generic/result/fullOutputUri")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        });

    let initial_output = output_text
        .find("Log output:")
        .map(|idx| truncate_tail_chars(&output_text[idx + "Log output:".len()..], 4000))
        .filter(|s| !s.is_empty())
        .or_else(|| task_details.as_ref().and_then(|td| td.log_output.clone()))
        .or_else(|| {
            if !output_text.trim().is_empty() {
                Some(truncate_tail_chars(&output_text, 4000))
            } else {
                None
            }
        });

    if let Some(done) = lifecycle.completions.get(&task_id) {
        return Some(TaskChunkData {
            task_id,
            title,
            command,
            status: done.status.clone(),
            duration: done.duration.clone(),
            exit_code: done.exit_code,
            log_path: done.log_path.clone().or(initial_log_path),
            output: done.output.clone().or(initial_output),
        });
    }

    if is_one_shot_timer_task(step, args_val.as_ref(), &output_text)
        && let Some((trigger_step, trigger_output)) = lifecycle.sender_triggers.get(&task_id)
        && *trigger_step > step_idx
    {
        return Some(TaskChunkData {
            task_id,
            title,
            command,
            status: "done".to_owned(),
            duration: None,
            exit_code: None,
            log_path: initial_log_path,
            output: trigger_output.clone().or(initial_output),
        });
    }

    // If the language server already overwrote generic.result with the final command output
    // (containing "Command exited with code N"), derive status/duration/exit_code directly.
    if !is_running_or_waiting
        && let Some(exit_code) = output_text.lines().find_map(|l| {
            let t = l.trim();
            let rest = t.strip_prefix("Command exited with code ")?;
            rest.trim_end_matches('.').trim().parse::<i32>().ok()
        })
    {
        let duration = output_text.lines().find_map(|l| {
            l.trim()
                .strip_prefix("Duration:")
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        });
        let status = if exit_code != 0 { "failed" } else { "done" }.to_owned();
        return Some(TaskChunkData {
            task_id,
            title,
            command,
            status,
            duration,
            exit_code: Some(exit_code),
            log_path: initial_log_path,
            output: initial_output,
        });
    }

    let status = if lifecycle.last_restart_step.is_some_and(|r| r > step_idx) {
        "canceled".to_owned()
    } else {
        "running".to_owned()
    };

    Some(TaskChunkData {
        task_id,
        title,
        command,
        status,
        duration: None,
        exit_code: None,
        log_path: initial_log_path,
        output: initial_output,
    })
}

fn describe_system_event_step(step: &Value) -> Option<(String, Option<String>)> {
    let step_type = step["type"].as_str().unwrap_or_default();
    let raw_text = step
        .pointer("/systemMessage/message")
        .or_else(|| step.pointer("/systemMessage/content"))
        .or_else(|| step.pointer("/ephemeralMessage/content"))
        .or_else(|| step.pointer("/ephemeralMessage/message"))
        .or_else(|| step.pointer("/subagentMessage/message"))
        .or_else(|| step.pointer("/subagentMessage/content"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(txt) = raw_text {
        if let Some(ev) = parse_system_event_text(txt) {
            return Some(ev);
        }
        if step_type.contains("SUBAGENT") {
            let sender = step
                .pointer("/subagentMessage/sender")
                .or_else(|| step.pointer("/subagentMessage/role"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("子 Agent");
            return Some((
                format!("来自 {sender} 的消息"),
                Some(truncate_activity(txt, 240)),
            ));
        }
    }

    if let Some(user_txt) = user_input_text(step)
        && user_input_images(step).is_empty()
        && user_txt.contains("<SYSTEM_MESSAGE>")
    {
        return parse_system_event_text(&user_txt);
    }
    None
}

fn parse_system_event_text(raw: &str) -> Option<(String, Option<String>)> {
    let trimmed = raw.trim();
    if trimmed.contains("Task id") && trimmed.contains("finished with result") {
        let summary_line = trimmed
            .lines()
            .find(|l| l.contains("Command exited") || l.contains("Duration:"))
            .map(|l| truncate_activity(l, 120));
        return Some(("后台任务已完成".into(), summary_line));
    }
    if trimmed.contains("Task id") && trimmed.contains("canceled") {
        return Some(("后台任务已取消".into(), None));
    }
    if let Some(idx) = trimmed.find("sender=") {
        let rest = &trimmed[idx + 7..];
        let sender = rest
            .split_whitespace()
            .next()
            .unwrap_or("子 Agent")
            .trim_matches('"');
        if !sender.is_empty() && sender != "system" {
            let preview = trimmed
                .find("content=")
                .map(|c| truncate_activity(&trimmed[c + 8..], 200));
            return Some((format!("来自 {sender} 的消息"), preview));
        }
    }
    if trimmed.contains("<SYSTEM_MESSAGE>") {
        let body = trimmed
            .replace("<SYSTEM_MESSAGE>", "")
            .replace("</SYSTEM_MESSAGE>", "");
        let clean = truncate_activity(&body, 140);
        if !clean.is_empty() {
            return Some(("系统通知".into(), Some(clean)));
        }
    }
    None
}

fn summarize_tool_batch(items: &[String]) -> String {
    if items.is_empty() {
        return "已完成步骤".into();
    }
    let subagent_count = items
        .iter()
        .filter(|s| s.starts_with("启动子 Agent"))
        .count();
    if subagent_count == items.len() {
        return format!("启动了 {subagent_count} 个子 Agent");
    }
    if items.len() == 1 {
        return items[0].clone();
    }
    format!("已完成 {} 个步骤", items.len())
}

fn build_chronological_segments(chunks: &[TurnChunk]) -> Vec<HistorySegment> {
    let mut segments: Vec<HistorySegment> = Vec::new();
    let mut pending_tools: Vec<String> = Vec::new();

    let flush_tools = |tools: &mut Vec<String>, out: &mut Vec<HistorySegment>| {
        if tools.is_empty() {
            return;
        }
        let items = std::mem::take(tools);
        let summary = summarize_tool_batch(&items);
        out.push(HistorySegment::Tools { summary, items });
    };

    for chunk in chunks {
        match chunk {
            TurnChunk::Tool(label) => {
                pending_tools.push(label.clone());
            }
            TurnChunk::Event { label, detail } => {
                flush_tools(&mut pending_tools, &mut segments);
                segments.push(HistorySegment::Event {
                    label: label.clone(),
                    detail: detail.clone(),
                });
            }
            TurnChunk::Task(task) => {
                flush_tools(&mut pending_tools, &mut segments);
                segments.push(HistorySegment::Task {
                    task_id: task.task_id.clone(),
                    title: task.title.clone(),
                    command: task.command.clone(),
                    status: task.status.clone(),
                    duration: task.duration.clone(),
                    exit_code: task.exit_code,
                    log_path: task.log_path.clone(),
                    output: task.output.clone(),
                });
            }
            TurnChunk::Text(text) => {
                flush_tools(&mut pending_tools, &mut segments);
                if let Some(HistorySegment::Text { text: prev }) = segments.last_mut() {
                    if !prev.is_empty() {
                        prev.push_str("\n\n");
                    }
                    prev.push_str(text);
                } else {
                    segments.push(HistorySegment::Text { text: text.clone() });
                }
            }
        }
    }
    flush_tools(&mut pending_tools, &mut segments);
    segments
}

fn flush_assistant_turn(chunks: &mut Vec<TurnChunk>, out: &mut Vec<HistoryMessage>) {
    if chunks.is_empty() {
        return;
    }
    let taken = std::mem::take(chunks);
    let last_text_idx = taken.iter().rposition(|c| matches!(c, TurnChunk::Text(_)));
    let has_tool_or_event = taken.iter().any(|c| {
        matches!(
            c,
            TurnChunk::Tool(_) | TurnChunk::Event { .. } | TurnChunk::Task(_)
        )
    });

    let Some(last_text_idx) = last_text_idx else {
        let segments = build_chronological_segments(&taken);
        let mut activities = Vec::new();
        let mut tool_count = 0usize;
        for chunk in taken {
            match chunk {
                TurnChunk::Tool(label) => {
                    tool_count += 1;
                    activities.push(HistoryActivityItem {
                        kind: "tool".into(),
                        text: label,
                    });
                }
                TurnChunk::Event { label, .. } => {
                    activities.push(HistoryActivityItem {
                        kind: "tool".into(),
                        text: label,
                    });
                }
                TurnChunk::Task(task) => {
                    tool_count += 1;
                    activities.push(HistoryActivityItem {
                        kind: "tool".into(),
                        text: format!("后台任务：{}", task.title),
                    });
                }
                TurnChunk::Text(_) => {}
            }
        }
        if !activities.is_empty() || !segments.is_empty() {
            out.push(HistoryMessage {
                role: "assistant".into(),
                text: String::new(),
                images: Vec::new(),
                preserve_images: false,
                activities,
                tool_count,
                segments,
                step_index: None,
            });
        }
        return;
    };

    if !has_tool_or_event {
        let mut combined = String::new();
        for chunk in taken {
            if let TurnChunk::Text(text) = chunk {
                if !combined.is_empty() {
                    combined.push_str("\n\n");
                }
                combined.push_str(&text);
            }
        }
        out.push(HistoryMessage {
            role: "assistant".into(),
            text: combined,
            images: Vec::new(),
            preserve_images: false,
            activities: Vec::new(),
            tool_count: 0,
            segments: Vec::new(),
            step_index: None,
        });
        return;
    }

    let segments = build_chronological_segments(&taken);

    let mut final_text_start = last_text_idx;
    while final_text_start > 0 && matches!(taken[final_text_start - 1], TurnChunk::Text(_)) {
        final_text_start -= 1;
    }

    let mut activities = Vec::new();
    let mut tool_count = 0usize;
    let mut final_text = String::new();

    for (idx, chunk) in taken.into_iter().enumerate() {
        if idx >= final_text_start && idx <= last_text_idx {
            if let TurnChunk::Text(text) = chunk {
                if !final_text.is_empty() {
                    final_text.push_str("\n\n");
                }
                final_text.push_str(&text);
            }
        } else {
            match chunk {
                TurnChunk::Text(text) => {
                    activities.push(HistoryActivityItem {
                        kind: "commentary".into(),
                        text,
                    });
                }
                TurnChunk::Tool(label) => {
                    tool_count += 1;
                    activities.push(HistoryActivityItem {
                        kind: "tool".into(),
                        text: label,
                    });
                }
                TurnChunk::Event { label, .. } => {
                    activities.push(HistoryActivityItem {
                        kind: "tool".into(),
                        text: label,
                    });
                }
                TurnChunk::Task(task) => {
                    tool_count += 1;
                    activities.push(HistoryActivityItem {
                        kind: "tool".into(),
                        text: format!("后台任务：{}", task.title),
                    });
                }
            }
        }
    }

    out.push(HistoryMessage {
        role: "assistant".into(),
        text: final_text,
        images: Vec::new(),
        preserve_images: false,
        activities,
        tool_count,
        segments,
        step_index: None,
    });
}

fn parse_indexed_steps(
    indexed: &[(usize, &Value)],
    image_cache: Option<&BTreeMap<usize, Vec<HistoryImage>>>,
    include_images: bool,
) -> Vec<HistoryMessage> {
    let mut messages: Vec<HistoryMessage> = Vec::new();
    let mut current_turn: Vec<TurnChunk> = Vec::new();
    let task_lifecycle = extract_task_completions(indexed);
    // Last trajectory step folded into the assistant turn being collected.
    let mut turn_last_step: Option<usize> = None;
    let flush = |turn: &mut Vec<TurnChunk>,
                 messages: &mut Vec<HistoryMessage>,
                 last_step: &mut Option<usize>| {
        let before = messages.len();
        flush_assistant_turn(turn, messages);
        let step = last_step.take();
        for message in &mut messages[before..] {
            message.step_index = step;
        }
    };

    for &(step_idx, step) in indexed {
        if let Some((label, detail)) = describe_system_event_step(step) {
            current_turn.push(TurnChunk::Event { label, detail });
            turn_last_step = Some(step_idx);
            continue;
        }

        let user_text = user_input_text(step);
        let cached_imgs = image_cache.and_then(|c| c.get(&step_idx));
        let has_cached_imgs = cached_imgs.is_some_and(|v| !v.is_empty());
        let inline_imgs = if cached_imgs.is_some() {
            Vec::new()
        } else {
            user_input_images(step)
        };
        let has_any_images = has_cached_imgs || !inline_imgs.is_empty();

        if user_text.is_some() || has_any_images {
            flush(&mut current_turn, &mut messages, &mut turn_last_step);
            let (images, preserve_images) = if include_images {
                if let Some(cached) = cached_imgs {
                    (cached.clone(), false)
                } else {
                    (inline_imgs, false)
                }
            } else {
                (Vec::new(), has_any_images)
            };
            let text = user_text.unwrap_or_else(|| {
                let count = if let Some(cached) = cached_imgs {
                    cached.len()
                } else {
                    images.len().max(1)
                };
                (1..=count)
                    .map(|i| format!("[Image #{i}]"))
                    .collect::<Vec<_>>()
                    .join(" ")
            });
            messages.push(HistoryMessage {
                role: "you".into(),
                text,
                images,
                preserve_images,
                activities: Vec::new(),
                tool_count: 0,
                segments: Vec::new(),
                step_index: Some(step_idx),
            });
            continue;
        }
        if let Some(text) = assistant_step_text(step) {
            current_turn.push(TurnChunk::Text(text.to_owned()));
            turn_last_step = Some(step_idx);
            continue;
        }
        if let Some(err) = fatal_step_error(step) {
            flush(&mut current_turn, &mut messages, &mut turn_last_step);
            messages.push(HistoryMessage {
                role: "error".into(),
                text: err.to_owned(),
                images: Vec::new(),
                preserve_images: false,
                activities: Vec::new(),
                tool_count: 0,
                segments: Vec::new(),
                step_index: Some(step_idx),
            });
            continue;
        }
        if let Some(task) = extract_background_task_step(step_idx, step, &task_lifecycle) {
            current_turn.push(TurnChunk::Task(task));
            turn_last_step = Some(step_idx);
            continue;
        }
        if let Some(tool_label) = describe_tool_step(step) {
            current_turn.push(TurnChunk::Tool(tool_label));
            turn_last_step = Some(step_idx);
        }
    }
    flush(&mut current_turn, &mut messages, &mut turn_last_step);
    messages
}

pub fn parse_history_steps(steps: &[Value]) -> Vec<HistoryMessage> {
    let indexed: Vec<(usize, &Value)> = steps.iter().enumerate().collect();
    parse_indexed_steps(&indexed, None, true)
}

fn try_extract_path_and_uri(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("file://") {
        let path = workspace_path_from_uri(trimmed)?;
        let uri = workspace_uri(&path).ok()?;
        return Some((path, uri));
    }
    if trimmed.starts_with('/') || is_windows_drive_path(trimmed) {
        let uri = workspace_uri(trimmed).ok()?;
        let path = workspace_path_from_uri(&uri).unwrap_or_else(|| trimmed.to_owned());
        return Some((path, uri));
    }
    None
}

const MAX_DISCOVERED_PROJECT_IDS: usize = 200;
const READ_PROJECTS_BATCH_SIZE: usize = 50;
const READ_PROJECT_FALLBACK_MAX_IDS: usize = 30;
const READ_PROJECT_FALLBACK_CONCURRENCY: usize = 6;
const MAX_PROJECT_PATH_DEPTH: usize = 10;

pub fn extract_project_ids(response: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for key in ["projectIds", "project_ids", "ids"] {
        let Some(arr) = response.get(key).and_then(Value::as_array) else {
            continue;
        };
        for item in arr {
            let Some(raw) = item.as_str() else {
                continue;
            };
            let trimmed = raw.trim();
            if trimmed.is_empty() || !seen.insert(trimmed.to_owned()) {
                continue;
            }
            ids.push(trimmed.to_owned());
            if ids.len() >= MAX_DISCOVERED_PROJECT_IDS {
                return ids;
            }
        }
    }
    ids
}

fn push_discovered_path_and_uri(
    raw: &str,
    out: &mut Vec<(String, String)>,
    seen_uris: &mut HashSet<String>,
) {
    let Some((path, uri)) = try_extract_path_and_uri(raw) else {
        return;
    };
    let norm_uri = normalize_uri_key(&uri);
    if seen_uris.insert(norm_uri.clone()) {
        out.push((path, norm_uri));
    }
}

fn collect_from_project_resources(
    value: &Value,
    out: &mut Vec<(String, String)>,
    seen_uris: &mut HashSet<String>,
) {
    let list = value
        .as_array()
        .or_else(|| value.get("resources").and_then(Value::as_array));
    let Some(resources) = list else {
        return;
    };
    for res in resources {
        let Some(map) = res.as_object() else {
            continue;
        };
        for key in ["folderUri", "folder_uri"] {
            if let Some(raw) = map.get(key).and_then(Value::as_str) {
                push_discovered_path_and_uri(raw, out, seen_uris);
            }
        }
        for git_key in ["gitFolder", "git_folder"] {
            if let Some(git_map) = map.get(git_key).and_then(Value::as_object) {
                for key in ["folderUri", "folder_uri"] {
                    if let Some(raw) = git_map.get(key).and_then(Value::as_str) {
                        push_discovered_path_and_uri(raw, out, seen_uris);
                    }
                }
            }
        }
    }
}

fn collect_paths_and_uris_recursive(
    value: &Value,
    depth: usize,
    out: &mut Vec<(String, String)>,
    seen_uris: &mut HashSet<String>,
) {
    if depth > MAX_PROJECT_PATH_DEPTH {
        return;
    }
    match value {
        Value::String(s) => push_discovered_path_and_uri(s, out, seen_uris),
        Value::Object(map) => {
            for key in [
                "workspaceFolderAbsoluteUri",
                "workspace_folder_absolute_uri",
                "workspaceUri",
                "workspace_uri",
                "gitRootUri",
                "git_root_uri",
                "folderUri",
                "folder_uri",
                "rootPath",
                "path",
                "directory",
                "directoryPath",
                "localPath",
                "workspacePath",
                "gitRoot",
                "uri",
            ] {
                if let Some(val) = map.get(key) {
                    collect_paths_and_uris_recursive(val, depth + 1, out, seen_uris);
                }
            }
            for key in [
                "projectResources",
                "project_resources",
                "resources",
                "gitFolder",
                "git_folder",
                "defaultEnvironment",
                "environments",
                "workspaces",
                "folders",
                "worktrees",
                "workspace",
                "config",
                "metadata",
                "project",
            ] {
                if let Some(val) = map.get(key) {
                    collect_paths_and_uris_recursive(val, depth + 1, out, seen_uris);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_paths_and_uris_recursive(item, depth + 1, out, seen_uris);
            }
        }
        _ => {}
    }
}

pub fn collect_project_paths_and_uris(entry: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut seen_uris = HashSet::new();

    if let Some(map) = entry.as_object() {
        for key in ["projectResources", "project_resources"] {
            if let Some(val) = map.get(key) {
                collect_from_project_resources(val, &mut out, &mut seen_uris);
            }
        }
        if let Some(envs_val) = map.get("environments") {
            let env_list = envs_val
                .as_array()
                .or_else(|| envs_val.get("environments").and_then(Value::as_array));
            if let Some(envs) = env_list {
                for env in envs {
                    if let Some(resources) = env.get("resources") {
                        collect_from_project_resources(resources, &mut out, &mut seen_uris);
                    }
                }
            }
        }
    }

    collect_paths_and_uris_recursive(entry, 0, &mut out, &mut seen_uris);
    out
}

fn discovered_project_dedup_key(proj: &DiscoveredProject) -> String {
    if !proj.id.is_empty() && proj.id != proj.path {
        format!("id:{}", proj.id)
    } else {
        format!("uri:{}", proj.uri)
    }
}

pub fn parse_discovered_projects(response: &Value) -> Vec<DiscoveredProject> {
    let mut found: Vec<DiscoveredProject> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    let mut push_project = |fallback_id: Option<&str>, entry: &Value| {
        if entry
            .pointer("/archived")
            .or_else(|| entry.pointer("/metadata/archived"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            return;
        }
        let pairs = collect_project_paths_and_uris(entry);
        let Some((primary_path, primary_uri)) = pairs.first().cloned() else {
            return;
        };
        let explicit_id = ["id", "projectId", "project_id"]
            .into_iter()
            .find_map(|k| entry.get(k).and_then(Value::as_str))
            .or(fallback_id)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let dedup_key = match explicit_id {
            Some(id) => format!("id:{id}"),
            None => format!("uri:{primary_uri}"),
        };
        if !seen_keys.insert(dedup_key) {
            return;
        }
        let id = explicit_id.unwrap_or(&primary_path).to_owned();
        let name = ["name", "displayName", "title"]
            .into_iter()
            .find_map(|k| entry.get(k).and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| short_path_label(&primary_path));
        let paths: Vec<String> = pairs.iter().map(|(p, _)| p.clone()).collect();
        let uris: Vec<String> = pairs.into_iter().map(|(_, u)| u).collect();
        found.push(DiscoveredProject {
            id,
            name,
            path: primary_path,
            uri: primary_uri,
            paths,
            uris,
        });
    };

    let mut had_entries = false;
    for list_key in ["projects", "workspaceInfos", "workspaces", "items"] {
        if let Some(arr) = response.get(list_key).and_then(Value::as_array) {
            for item in arr {
                had_entries = true;
                push_project(None, item);
            }
        } else if let Some(map) = response.get(list_key).and_then(Value::as_object) {
            for (k, v) in map {
                had_entries = true;
                push_project(Some(k), v);
            }
        }
    }

    let not_found_on_disk = response
        .get("notFoundOnDisk")
        .or_else(|| response.get("not_found_on_disk"))
        .and_then(Value::as_bool)
        == Some(true);
    if !not_found_on_disk
        && let Some(single) = response.get("project")
        && single.is_object()
    {
        had_entries = true;
        push_project(None, single);
    }

    if !had_entries && let Some(arr) = response.as_array() {
        for item in arr {
            push_project(None, item);
        }
    }
    found
}

pub fn backfill_workspace_paths_from_projects(
    items: &mut [ConversationSummary],
    projects: &[DiscoveredProject],
) -> Vec<String> {
    let mut project_map: HashMap<&str, (Vec<String>, Vec<String>)> = HashMap::new();
    for proj in projects {
        let mut uris = Vec::new();
        let mut paths = Vec::new();
        if !proj.uris.is_empty() && proj.uris.len() == proj.paths.len() {
            for (u, p) in proj.uris.iter().zip(proj.paths.iter()) {
                let norm = normalize_uri_key(u);
                if !norm.is_empty() && !uris.contains(&norm) {
                    uris.push(norm);
                    paths.push(p.clone());
                }
            }
        } else if !proj.uri.is_empty() && !proj.path.is_empty() {
            uris.push(normalize_uri_key(&proj.uri));
            paths.push(proj.path.clone());
        }
        if !uris.is_empty() {
            project_map.entry(proj.id.as_str()).or_insert((uris, paths));
        }
    }

    let mut unmatched_ids = Vec::new();
    let mut seen_unmatched = HashSet::new();
    for item in items {
        if !item.workspace_uris.is_empty() {
            continue;
        }
        let Some(ref pid) = item.project_id else {
            continue;
        };
        if let Some((uris, paths)) = project_map.get(pid.as_str()) {
            item.workspace_uris.extend(uris.iter().cloned());
            item.workspace_paths.extend(paths.iter().cloned());
        } else if let Some((path, uri)) = try_extract_path_and_uri(pid) {
            item.workspace_uris.push(normalize_uri_key(&uri));
            item.workspace_paths.push(path);
        } else if seen_unmatched.insert(pid.clone()) {
            unmatched_ids.push(pid.clone());
        }
    }
    unmatched_ids
}

fn push_unique_discovered_projects(
    combined: &mut Vec<DiscoveredProject>,
    seen_keys: &mut HashSet<String>,
    items: Vec<DiscoveredProject>,
) -> usize {
    let mut added = 0usize;
    for proj in items {
        let key = discovered_project_dedup_key(&proj);
        if seen_keys.insert(key) {
            combined.push(proj);
            added += 1;
        }
    }
    added
}

pub async fn list_discovered_projects_checked(remote: &Remote) -> DiscoveredProjectsFetch {
    let mut combined: Vec<DiscoveredProject> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    let mut any_rpc_ok = false;
    let mut list_ids_count = 0usize;
    let mut read_projects_parsed = 0usize;
    let mut read_projects_failed = false;
    let mut fallback_single_parsed = 0usize;
    let mut ws_infos_parsed = 0usize;
    let mut should_try_ws_infos = false;

    match timeout(Duration::from_secs(5), remote.unary("ListProjects", json!({}))).await {
        Ok(Ok(resp)) => {
            any_rpc_ok = true;
            let direct = parse_discovered_projects(&resp);
            if !direct.is_empty() {
                push_unique_discovered_projects(&mut combined, &mut seen_keys, direct);
            } else {
                let project_ids = extract_project_ids(&resp);
                list_ids_count = project_ids.len();
                if project_ids.is_empty() {
                    should_try_ws_infos = true;
                } else {
                    let mut fallback_ids: Vec<String> = Vec::new();
                    for chunk in project_ids.chunks(READ_PROJECTS_BATCH_SIZE) {
                        match timeout(
                            Duration::from_secs(6),
                            remote.unary("ReadProjects", json!({ "ids": chunk })),
                        )
                        .await
                        {
                            Ok(Ok(batch_resp)) => {
                                read_projects_parsed += push_unique_discovered_projects(
                                    &mut combined,
                                    &mut seen_keys,
                                    parse_discovered_projects(&batch_resp),
                                );
                            }
                            Ok(Err(_)) | Err(_) => {
                                read_projects_failed = true;
                                for pid in chunk {
                                    if fallback_ids.len() >= READ_PROJECT_FALLBACK_MAX_IDS {
                                        break;
                                    }
                                    fallback_ids.push(pid.clone());
                                }
                            }
                        }
                    }

                    if !fallback_ids.is_empty() {
                        for chunk in fallback_ids.chunks(READ_PROJECT_FALLBACK_CONCURRENCY) {
                            let mut futs = Vec::with_capacity(chunk.len());
                            for pid in chunk {
                                futs.push(async move {
                                    timeout(
                                        Duration::from_secs(3),
                                        remote.unary("ReadProject", json!({ "id": pid })),
                                    )
                                    .await
                                });
                            }
                            for outcome in futures_join_small(futs).await {
                                if let Ok(Ok(single_resp)) = outcome {
                                    fallback_single_parsed += push_unique_discovered_projects(
                                        &mut combined,
                                        &mut seen_keys,
                                        parse_discovered_projects(&single_resp),
                                    );
                                }
                            }
                        }
                    }

                    if combined.is_empty() && read_projects_failed {
                        should_try_ws_infos = true;
                    }
                }
            }
        }
        Ok(Err(_)) | Err(_) => {
            should_try_ws_infos = true;
        }
    }

    if should_try_ws_infos
        && let Ok(Ok(resp)) = timeout(
            Duration::from_secs(5),
            remote.unary("GetWorkspaceInfos", json!({})),
        )
        .await
    {
        any_rpc_ok = true;
        ws_infos_parsed = push_unique_discovered_projects(
            &mut combined,
            &mut seen_keys,
            parse_discovered_projects(&resp),
        );
    }

    crate::logging::info(&format!(
        "discover_projects ok={any_rpc_ok} list_ids={list_ids_count} read_projects={read_projects_parsed} fallback_single={fallback_single_parsed} ws_infos={ws_infos_parsed} total={}",
        combined.len()
    ));

    DiscoveredProjectsFetch {
        projects: combined,
        succeeded: any_rpc_ok,
    }
}

pub async fn list_discovered_projects(remote: &Remote) -> Vec<DiscoveredProject> {
    list_discovered_projects_checked(remote).await.projects
}

fn normalize_product_run_state(raw: Option<&str>) -> String {
    match raw.unwrap_or_default() {
        "RUN_STATE_RUNNING" => "running".into(),
        "RUN_STATE_WAITING_FOR_USER" | "RUN_STATE_AWAITING_APPROVAL" => "waiting".into(),
        "RUN_STATE_CANCELLING" | "RUN_STATE_CANCELLED" => "canceled".into(),
        _ => "idle".into(),
    }
}

pub fn parse_single_product_conversation(entry: &Value) -> Option<ConversationSummary> {
    let cascade_id = entry["id"]
        .as_str()
        .and_then(|id| validate_cascade_id(id).ok())?;
    if entry
        .pointer("/metadata/parentConversationId")
        .and_then(Value::as_str)
        .is_some_and(|parent| !parent.is_empty())
    {
        return None;
    }
    let mut workspace_uris = Vec::new();
    for uri in entry
        .pointer("/metadata/workspaceUris")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if !uri.is_empty() {
            let normalized = normalize_uri_key(uri);
            if !workspace_uris.contains(&normalized) {
                workspace_uris.push(normalized);
            }
        }
    }
    let workspace_paths = workspace_uris
        .iter()
        .filter_map(|uri| workspace_path_from_uri(uri))
        .collect();
    let title = entry
        .pointer("/annotations/title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            entry
                .pointer("/state/summary")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default()
        .to_owned();
    let created_at = entry
        .pointer("/metadata/createTime")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let updated_at = entry
        .pointer("/state/updateTime")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| created_at.clone());
    Some(ConversationSummary {
        cascade_id: cascade_id.to_owned(),
        title,
        step_count: 0,
        status: enrich_summary_status(
            normalize_product_run_state(
                entry.pointer("/state/runState").and_then(Value::as_str),
            ),
            entry,
        ),
        created_at,
        updated_at,
        workspace_uris,
        workspace_paths,
        project_id: entry
            .pointer("/metadata/projectId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        archived: entry
            .pointer("/annotations/archived")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        pinned: entry
            .pointer("/annotations/pinned")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        swarm: None,
    })
}

pub fn parse_product_conversations(response: &Value) -> Vec<ConversationSummary> {
    let Some(list) = response["conversations"].as_array() else {
        return Vec::new();
    };
    let mut items: Vec<ConversationSummary> = list
        .iter()
        .filter_map(parse_single_product_conversation)
        .collect();
    items.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.cascade_id.cmp(&b.cascade_id))
    });
    items
}

async fn fetch_product_conversations(remote: &Remote) -> Result<Vec<ConversationSummary>> {
    let mut all = Vec::new();
    let mut seen = HashSet::new();
    let mut page_token: Option<String> = None;

    for _ in 0..2 {
        let mut body = json!({"pageSize": 100, "includeArchived": false});
        if let Some(ref token) = page_token {
            body["pageToken"] = json!(token);
        }
        let resp = timeout(
            Duration::from_secs(6),
            remote.unary_service("product.v1.ConversationService", "ListConversations", body),
        )
        .await
        .context("Timed out calling ConversationService/ListConversations")??;
        for item in parse_product_conversations(&resp) {
            if seen.insert(item.cascade_id.clone()) {
                all.push(item);
            }
        }
        let next = resp["nextPageToken"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        match next {
            Some(tok) if all.len() < 100 => page_token = Some(tok.to_owned()),
            _ => break,
        }
    }
    Ok(all)
}

pub async fn list_non_orphan_ids(remote: &Remote) -> HashSet<String> {
    let mut known = HashSet::new();

    if let Ok(Ok(resp)) = timeout(
        Duration::from_secs(6),
        remote.unary(
            "GetAllCascadeTrajectories",
            json!({"excludeSubtrajectories": false}),
        ),
    )
    .await
        && let Some(map) = resp["trajectorySummaries"].as_object()
    {
        for id in map.keys() {
            if !id.trim().is_empty() {
                known.insert(id.clone());
            }
        }
    }

    let mut page_token: Option<String> = None;
    for _ in 0..3 {
        let mut body = json!({"pageSize": 200, "includeArchived": true});
        if let Some(ref token) = page_token {
            body["pageToken"] = json!(token);
        }
        let Ok(Ok(resp)) = timeout(
            Duration::from_secs(6),
            remote.unary_service("product.v1.ConversationService", "ListConversations", body),
        )
        .await
        else {
            break;
        };
        for item in parse_product_conversations(&resp) {
            known.insert(item.cascade_id);
        }
        if let Some(list) = resp["conversations"].as_array() {
            for entry in list {
                if let Some(id) = entry["conversationId"]
                    .as_str()
                    .or_else(|| entry["cascadeId"].as_str())
                    .or_else(|| entry["id"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    known.insert(id.to_owned());
                }
            }
        }
        let next = resp["nextPageToken"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        match next {
            Some(tok) => page_token = Some(tok.to_owned()),
            None => break,
        }
    }

    known
}

pub async fn load_trajectory(remote: &Remote, cascade_id: &str) -> Result<()> {
    let cascade_id = validate_cascade_id(cascade_id)?;
    remote
        .unary("LoadTrajectory", json!({"cascadeId": cascade_id}))
        .await?;
    Ok(())
}

pub async fn list_conversations(
    remote: &Remote,
    project: Option<&str>,
) -> Result<Vec<ConversationSummary>> {
    list_conversations_hydrated(remote, project, &[], false).await
}

pub async fn list_conversations_hydrated(
    remote: &Remote,
    project: Option<&str>,
    extra_known_ids: &[String],
    hydrate_from_disk: bool,
) -> Result<Vec<ConversationSummary>> {
    let discovered_projects = list_discovered_projects(remote).await;
    let fetched = list_conversations_hydrated_with_projects(
        remote,
        project,
        extra_known_ids,
        hydrate_from_disk,
        &discovered_projects,
    )
    .await?;
    Ok(fetched.items)
}

pub async fn list_conversations_hydrated_with_projects(
    remote: &Remote,
    project: Option<&str>,
    extra_known_ids: &[String],
    hydrate_from_disk: bool,
    discovered_projects: &[DiscoveredProject],
) -> Result<ConversationListFetch> {
    let project_uri = project
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(workspace_uri)
        .transpose()?;
    let (mut response, product_items) = tokio::try_join!(
        remote.unary("GetAllCascadeTrajectories", json!({})),
        async { Ok(fetch_product_conversations(remote).await) },
    )?;
    let initial_traj_count = response["trajectorySummaries"]
        .as_object()
        .map_or(0, |m| m.len());

    let product_items = match product_items {
        Ok(items) => items,
        Err(err) => {
            crate::logging::info(&format!(
                "ConversationService/ListConversations unavailable: {err:#}"
            ));
            Vec::new()
        }
    };

    let mut disk_ids: Vec<String> = Vec::new();
    let mut hydrate_outcome = HydrateOutcome::Skipped;

    if hydrate_from_disk {
        let existing: HashSet<String> = response["trajectorySummaries"]
            .as_object()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();

        disk_ids = remote.list_disk_conversation_ids(200).await;
        let disk_count = disk_ids.len();
        let mut missing: Vec<String> = Vec::new();
        for id in product_items
            .iter()
            .map(|c| c.cascade_id.clone())
            .chain(disk_ids.iter().take(50).cloned())
            .chain(extra_known_ids.iter().cloned())
        {
            if !existing.contains(&id)
                && !missing.iter().any(|seen| seen == &id)
                && validate_cascade_id(&id).is_ok()
            {
                missing.push(id);
                if missing.len() >= 50 {
                    break;
                }
            }
        }

        let mut loaded_count = 0usize;
        let mut first_load_err: Option<String> = None;
        if !missing.is_empty() {
            for chunk in missing.chunks(6) {
                let mut futs = Vec::with_capacity(chunk.len());
                for id in chunk {
                    futs.push(async move {
                        match tokio::time::timeout(
                            std::time::Duration::from_secs(3),
                            load_trajectory(remote, id),
                        )
                        .await
                        {
                            Ok(Ok(())) => Ok(()),
                            Ok(Err(err)) => Err(format!("{id}: {err:#}")),
                            Err(_) => Err(format!("{id}: timed out")),
                        }
                    });
                }
                for outcome in futures_join_small(futs).await {
                    match outcome {
                        Ok(()) => loaded_count += 1,
                        Err(err) if first_load_err.is_none() => first_load_err = Some(err),
                        Err(_) => {}
                    }
                }
            }
            if loaded_count > 0
                && let Ok(refreshed) = remote
                    .unary("GetAllCascadeTrajectories", json!({}))
                    .await
            {
                response = refreshed;
            }
        }
        hydrate_outcome = if !missing.is_empty() && loaded_count == 0 && first_load_err.is_some() {
            HydrateOutcome::AllLoadsFailed
        } else {
            HydrateOutcome::Completed
        };
        let final_traj_count = response["trajectorySummaries"]
            .as_object()
            .map_or(0, |m| m.len());
        let err_note = match first_load_err {
            Some(ref err) if loaded_count == 0 => format!(" first_load_err={err}"),
            _ => String::new(),
        };
        crate::logging::info(&format!(
            "hydrate_conversations initial_traj={initial_traj_count} product_list={} disk_ids={disk_count} attempted={} loaded={loaded_count} final_traj={final_traj_count} outcome={hydrate_outcome:?}{err_note}",
            product_items.len(),
            missing.len(),
        ));
    }

    let traj_items = parse_conversations(&response, None);
    let mut merged = merge_conversation_summaries(traj_items, &product_items);

    let live_statuses: std::collections::HashMap<String, String> = response["trajectorySummaries"]
        .as_object()
        .map(|m| {
            m.iter()
                .map(|(cid, entry)| {
                    (
                        cid.clone(),
                        enrich_summary_status(normalize_status(entry["status"].as_str()), entry),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let swarm_docs = remote.list_swarm_members_snapshots().await;

    for item in &mut merged {
        if let Some(doc) = swarm_docs.get(&item.cascade_id)
            && let Some(badge) = parse_swarm_summary_badge(doc, &live_statuses)
        {
            if badge.state == "working" && item.status == "idle" {
                item.status = "background".to_owned();
            } else if badge.state == "standby" && item.status == "idle" {
                item.status = "standby".to_owned();
            }
            item.swarm = Some(badge);
        }
    }
    let _ = backfill_workspace_paths_from_projects(&mut merged, discovered_projects);
    if let Some(ref target) = project_uri.as_deref().map(normalize_uri_key) {
        merged.retain(|item| item.workspace_uris.iter().any(|uri| uri == target));
    }
    Ok(ConversationListFetch {
        items: merged,
        disk_ids,
        hydrate_outcome,
    })
}

async fn futures_join_small<F, T>(futs: Vec<F>) -> Vec<T>
where
    F: std::future::Future<Output = T>,
{
    let mut results = Vec::with_capacity(futs.len());
    let mut pinned: Vec<std::pin::Pin<Box<F>>> = futs.into_iter().map(Box::pin).collect();
    let mut done: Vec<Option<T>> = (0..pinned.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut all_ready = true;
        for (idx, fut) in pinned.iter_mut().enumerate() {
            if done[idx].is_some() {
                continue;
            }
            match fut.as_mut().poll(cx) {
                std::task::Poll::Ready(val) => done[idx] = Some(val),
                std::task::Poll::Pending => all_ready = false,
            }
        }
        if all_ready {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    })
    .await;
    for val in done.into_iter().flatten() {
        results.push(val);
    }
    results
}

pub fn merge_conversation_summaries(
    live: Vec<ConversationSummary>,
    cached: &[ConversationSummary],
) -> Vec<ConversationSummary> {
    let mut merged: BTreeMap<String, ConversationSummary> = BTreeMap::new();
    for item in cached {
        merged.insert(item.cascade_id.clone(), item.clone());
    }
    for mut item in live {
        if let Some(prev) = merged.get(&item.cascade_id) {
            if item.title.is_empty() && !prev.title.is_empty() {
                item.title = prev.title.clone();
            }
            if item.workspace_paths.is_empty() && !prev.workspace_paths.is_empty() {
                item.workspace_paths = prev.workspace_paths.clone();
                item.workspace_uris = prev.workspace_uris.clone();
            }
            if item.project_id.is_none() {
                item.project_id = prev.project_id.clone();
            }
            if item.created_at.is_none() {
                item.created_at = prev.created_at.clone();
            }
            if item.updated_at.is_none() {
                item.updated_at = prev.updated_at.clone();
            }
            if item.step_count == 0 {
                item.step_count = prev.step_count;
            }
            item.pinned |= prev.pinned;
            item.archived |= prev.archived;
            if item.swarm.is_none() {
                item.swarm = prev.swarm.clone();
            }
        }
        merged.insert(item.cascade_id.clone(), item);
    }
    let mut items: Vec<ConversationSummary> = merged.into_values().collect();
    items.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.cascade_id.cmp(&b.cascade_id))
    });
    items
}

pub async fn load_conversation(remote: &Remote, cascade_id: &str) -> Result<LoadedConversation> {
    let cascade_id = validate_cascade_id(cascade_id)?;
    let steps_resp = match remote
        .unary(
            "GetCascadeTrajectorySteps",
            json!({"cascadeId": cascade_id}),
        )
        .await
    {
        Ok(resp) if resp["steps"].as_array().is_some_and(|arr| !arr.is_empty()) => resp,
        first => match load_trajectory(remote, cascade_id).await {
            Ok(()) => {
                remote
                    .unary(
                        "GetCascadeTrajectorySteps",
                        json!({"cascadeId": cascade_id}),
                    )
                    .await?
            }
            Err(load_err) => {
                crate::logging::info(&format!(
                    "load_conversation fallback LoadTrajectory failed for {cascade_id}: {load_err:#}"
                ));
                first?
            }
        },
    };
    let steps = steps_resp["steps"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let (status, workspace_paths) = match remote
        .unary("GetCascadeTrajectory", json!({"cascadeId": cascade_id}))
        .await
    {
        Ok(meta) => {
            let uris = collect_workspace_uris(&meta);
            let paths = uris
                .iter()
                .filter_map(|uri| workspace_path_from_uri(uri))
                .collect();
            (normalize_status(meta["status"].as_str()), paths)
        }
        Err(_) => ("idle".into(), Vec::new()),
    };
    Ok(LoadedConversation {
        cascade_id: cascade_id.to_owned(),
        status,
        step_count: steps.len(),
        messages: parse_history_steps(steps),
        workspace_paths,
    })
}

pub async fn fetch_raw_trajectory_snapshot(
    remote: &Remote,
    cascade_id: &str,
) -> Result<crate::mobile_link::bridge::RawTrajectorySnapshot> {
    let cascade_id = validate_cascade_id(cascade_id)?;
    let steps_resp = match remote
        .unary(
            "GetCascadeTrajectorySteps",
            json!({"cascadeId": cascade_id}),
        )
        .await
    {
        Ok(resp) if resp["steps"].as_array().is_some_and(|arr| !arr.is_empty()) => resp,
        first => match load_trajectory(remote, cascade_id).await {
            Ok(()) => {
                remote
                    .unary(
                        "GetCascadeTrajectorySteps",
                        json!({"cascadeId": cascade_id}),
                    )
                    .await?
            }
            Err(_) => first?,
        },
    };
    let steps = steps_resp["steps"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let (status, trajectory_id, waiting_steps, workspace_paths) = match remote
        .unary("GetCascadeTrajectory", json!({"cascadeId": cascade_id}))
        .await
    {
        Ok(meta) => {
            let uris = collect_workspace_uris(&meta);
            let paths = uris
                .iter()
                .filter_map(|uri| workspace_path_from_uri(uri))
                .collect();
            let tid = string(&meta["trajectoryId"])
                .or_else(|| meta.pointer("/trajectory/trajectoryId").and_then(Value::as_str))
                .unwrap_or(cascade_id)
                .to_owned();
            let waiting = meta["waitingSteps"]
                .as_array()
                .or_else(|| meta.pointer("/state/waitingSteps").and_then(Value::as_array))
                .or_else(|| meta.pointer("/trajectory/waitingSteps").and_then(Value::as_array))
                .map(|arr| {
                    arr.iter()
                        .filter_map(|entry| {
                            let idx = step_index(&entry["stepIndex"])?;
                            Some((idx, entry["step"].clone()))
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            (
                normalize_status(meta["status"].as_str()),
                tid,
                waiting,
                paths,
            )
        }
        Err(_) => ("idle".into(), cascade_id.to_owned(), Vec::new(), Vec::new()),
    };
    Ok(crate::mobile_link::bridge::RawTrajectorySnapshot {
        cascade_id: cascade_id.to_owned(),
        trajectory_id,
        status,
        steps,
        waiting_steps,
        workspace_paths,
    })
}

pub async fn delete_conversation(remote: &Remote, cascade_id: &str) -> Result<()> {
    let cascade_id = validate_cascade_id(cascade_id)?;
    remote
        .unary("DeleteCascadeTrajectory", json!({"cascadeId": cascade_id}))
        .await?;
    Ok(())
}

pub fn build_annotation_patch(
    input: &UpdateConversationInput,
) -> Result<serde_json::Map<String, Value>> {
    let mut annotations = serde_json::Map::new();
    if let Some(ref title) = input.title {
        let trimmed = title.trim();
        if trimmed.len() > 200 || trimmed.chars().any(char::is_control) {
            bail!("Conversation title must be at most 200 printable characters.");
        }
        annotations.insert("title".into(), json!(trimmed));
    }
    if let Some(pinned) = input.pinned {
        annotations.insert("pinned".into(), json!(pinned));
    }
    if let Some(archived) = input.archived {
        annotations.insert("archived".into(), json!(archived));
    }
    if let Some(starred) = input.starred {
        annotations.insert("starred".into(), json!(starred));
    }
    if annotations.is_empty() {
        bail!("No conversation fields were provided to update.");
    }
    Ok(annotations)
}

pub async fn update_conversation(
    remote: &Remote,
    cascade_id: &str,
    input: &UpdateConversationInput,
) -> Result<Option<ConversationSummary>> {
    let cascade_id = validate_cascade_id(cascade_id)?;
    let annotations = build_annotation_patch(input)?;
    let product_body = json!({
        "conversationId": cascade_id,
        "annotations": Value::Object(annotations.clone()),
    });
    match remote
        .unary_service(
            "product.v1.ConversationService",
            "UpdateConversation",
            product_body,
        )
        .await
    {
        Ok(resp) => Ok(parse_single_product_conversation(&resp)),
        Err(product_err) => {
            crate::logging::info(&format!(
                "ConversationService/UpdateConversation fallback for {cascade_id}: {product_err:#}"
            ));
            remote
                .unary(
                    "UpdateConversationAnnotations",
                    json!({
                        "cascadeId": cascade_id,
                        "annotations": Value::Object(annotations),
                    }),
                )
                .await?;
            Ok(None)
        }
    }
}

pub fn normalize_approval_policy(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "auto_all" => "auto_all",
        "auto_safe" => "auto_safe",
        _ => "ask",
    }
}

pub fn approval_policy_to_permission_preset(effective_policy: &str) -> &'static str {
    match normalize_approval_policy(effective_policy) {
        "auto_all" => "AGENT_PERMISSION_PRESET_TURBO",
        _ => "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
    }
}

pub async fn sync_conversation_approval_policy(
    remote: &Remote,
    cascade_id: &str,
    effective_policy: &str,
) -> Result<bool> {
    let cascade_id = validate_cascade_id(cascade_id)?;
    let preset = approval_policy_to_permission_preset(effective_policy);
    match remote
        .unary(
            "UpdateConversationAnnotations",
            json!({
                "cascadeId": cascade_id,
                "annotations": {
                    "permissionPreset": preset,
                },
                "mergeAnnotations": true,
            }),
        )
        .await
    {
        Ok(_) => Ok(true),
        Err(err) => {
            crate::logging::info(&format!(
                "UpdateConversationAnnotations permissionPreset={preset} skipped for {cascade_id}: {err:#}"
            ));
            Ok(false)
        }
    }
}

pub fn parse_search_conversations(response: &Value) -> Vec<ConversationSummary> {
    let from_traj = parse_conversations(response, None);
    let from_product = parse_product_conversations(response);
    let mut extra = Vec::new();
    if let Some(results) = response["results"].as_array() {
        for item in results {
            if let Some(parsed) = parse_single_product_conversation(item) {
                extra.push(parsed);
            } else if let Some(conv) = item.get("conversation")
                && let Some(parsed) = parse_single_product_conversation(conv)
            {
                extra.push(parsed);
            }
        }
    }
    let merged = merge_conversation_summaries(from_traj, &from_product);
    merge_conversation_summaries(merged, &extra)
}

pub async fn search_conversations(
    remote: &Remote,
    query: &str,
) -> Result<Vec<ConversationSummary>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let resp = timeout(
        Duration::from_secs(8),
        remote.unary("SearchConversations", json!({"query": trimmed})),
    )
    .await
    .context("Timed out searching conversations")??;
    Ok(parse_search_conversations(&resp))
}

fn json_i64(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_u64().and_then(|n| i64::try_from(n).ok()))
        .or_else(|| value.as_str()?.trim().parse::<i64>().ok())
}

fn json_f64(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
}

fn non_empty_str(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn unix_seconds_to_iso8601(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub fn parse_iso8601_to_unix_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    // Byte-index slicing below would panic on a multi-byte character.
    if s.len() < 19 || !s.is_ascii() {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let minute: i64 = s[14..16].parse().ok()?;
    let second: i64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut rest = &s[19..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_end = after_dot
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(after_dot.len());
        rest = &after_dot[frac_end..];
    }
    let tz_offset_secs: i64 = if rest.is_empty() || rest == "Z" || rest == "z" {
        0
    } else if rest.len() >= 5 && (rest.starts_with('+') || rest.starts_with('-')) {
        let sign: i64 = if rest.starts_with('+') { 1 } else { -1 };
        let tz_h: i64 = rest[1..3].parse().ok()?;
        let tz_m: i64 = if rest.as_bytes().get(3) == Some(&b':') {
            rest.get(4..6)?.parse().ok()?
        } else {
            rest.get(3..5)?.parse().ok()?
        };
        sign * (tz_h * 3_600 + tz_m * 60)
    } else {
        return None;
    };

    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m_adj = if month > 2 { month - 3 } else { month + 9 } as u64;
    let doy = (153 * m_adj + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + (doe as i64) - 719_468;
    Some(days * 86_400 + hour * 3_600 + minute * 60 + second - tz_offset_secs)
}

fn parse_reset_timestamp(
    value: Option<&Value>,
    fallback_ms: Option<&Value>,
) -> (Option<String>, Option<i64>) {
    if let Some(v) = value {
        if let Some(s) = non_empty_str(v) {
            let secs = parse_iso8601_to_unix_secs(&s);
            return (Some(s), secs);
        }
        if let Some(obj) = v.as_object()
            && let Some(secs) = obj.get("seconds").and_then(json_i64)
        {
            return (Some(unix_seconds_to_iso8601(secs)), Some(secs));
        }
        if let Some(num) = json_i64(v) {
            let secs = if num.abs() >= 1_000_000_000_000 {
                num / 1_000
            } else {
                num
            };
            if secs > 0 {
                return (Some(unix_seconds_to_iso8601(secs)), Some(secs));
            }
        }
    }
    if let Some(ms) = fallback_ms.and_then(json_i64) {
        let secs = if ms.abs() >= 1_000_000_000_000 {
            ms / 1_000
        } else {
            ms
        };
        if secs > 0 {
            return (Some(unix_seconds_to_iso8601(secs)), Some(secs));
        }
    }
    (None, None)
}

fn contains_ascii_word(haystack_lower: &str, word: &str) -> bool {
    let bytes = haystack_lower.as_bytes();
    let needle = word.as_bytes();
    if needle.is_empty() || bytes.len() < needle.len() {
        return false;
    }
    let mut start = 0;
    while let Some(pos) = haystack_lower[start..].find(word) {
        let abs = start + pos;
        let before_ok = abs == 0 || !bytes[abs - 1].is_ascii_alphanumeric();
        let after_idx = abs + needle.len();
        let after_ok = after_idx >= bytes.len() || !bytes[after_idx].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

fn is_claude_or_gpt_text(lower: &str) -> bool {
    lower.contains("claude")
        || lower.contains("anthropic")
        || lower.contains("opus")
        || lower.contains("sonnet")
        || lower.contains("haiku")
        || lower.contains("fable")
        || lower.contains("gpt")
        || lower.contains("openai")
        || contains_ascii_word(lower, "o1")
        || contains_ascii_word(lower, "o3")
        || contains_ascii_word(lower, "o4")
        || contains_ascii_word(lower, "3p")
}

fn is_gemini_family_text(lower: &str) -> bool {
    lower.contains("gemini")
        || lower.contains("orchestrator")
        || lower.contains("carbon")
        || lower.contains("argon")
        || lower.contains("neon")
        || lower.contains("hydrogen")
        || lower.contains("helium")
        || lower.contains("helix")
        || lower.contains("flash")
        || lower.contains("nano banana")
        || lower.contains("nano-banana")
}

fn slugify_pool_key(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = true;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').to_owned()
}

fn quota_pool_identity(display_name: &str, bucket_ids: &str, index: usize) -> (String, String) {
    let g_name = display_name.trim();
    let g_lower = g_name.to_ascii_lowercase();
    let b_lower = bucket_ids.trim().to_ascii_lowercase();
    let combined = format!("{g_lower} {b_lower}");

    if b_lower.contains("carbon") || (g_lower.contains("carbon") && g_lower != "gemini models") {
        return ("carbon".to_owned(), "Carbon".to_owned());
    }
    if b_lower.contains("argon") || (g_lower.contains("argon") && g_lower != "gemini models") {
        return ("argon".to_owned(), "Argon".to_owned());
    }
    if is_claude_or_gpt_text(&combined) {
        return ("claude".to_owned(), "Claude / GPT".to_owned());
    }
    if is_gemini_family_text(&combined) {
        return ("gemini".to_owned(), "Gemini".to_owned());
    }
    let clean = if !g_name.is_empty() {
        g_name
    } else if !bucket_ids.trim().is_empty() {
        bucket_ids.trim()
    } else {
        "Quota"
    };
    let slug = slugify_pool_key(clean);
    let key = if slug.is_empty() {
        format!("group-{index}")
    } else {
        slug
    };
    (key, clean.to_owned())
}

fn is_effort_tag(tag: &str) -> bool {
    let norm = tag
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    matches!(
        norm.as_str(),
        "low" | "medium" | "high" | "xhigh" | "extra high" | "max" | "minimal" | "thinking"
    )
}

fn strip_model_effort_suffix(label: &str) -> String {
    let mut cur = label.trim().to_owned();
    loop {
        if let Some(open) = cur.rfind('(')
            && cur.ends_with(')')
            && open < cur.len() - 1
        {
            let inner = &cur[open + 1..cur.len() - 1];
            if is_effort_tag(inner) {
                let candidate = cur[..open].trim_end();
                if !candidate.is_empty() {
                    cur = candidate.to_owned();
                    continue;
                }
            }
        }
        let lower = cur.to_ascii_lowercase();
        let stripped_sep = [
            "-extra-high",
            "_extra_high",
            "-xhigh",
            "_xhigh",
            "-medium",
            "_medium",
            "-high",
            "_high",
            "-low",
            "_low",
            "-minimal",
            "_minimal",
            "-max",
            "_max",
        ]
        .iter()
        .find_map(|suffix| {
            lower
                .ends_with(suffix)
                .then(|| cur[..cur.len() - suffix.len()].trim_end())
                .filter(|c| !c.is_empty())
        });
        if let Some(next) = stripped_sep {
            cur = next.to_owned();
            continue;
        }
        break;
    }
    cur
}

fn resolve_model_pool_key(
    model_label: &str,
    has_carbon_pool: bool,
    has_argon_pool: bool,
) -> Option<&'static str> {
    let orig = model_label.trim();
    if orig.is_empty() {
        return None;
    }
    let orig_lower = orig.to_ascii_lowercase();
    if is_claude_or_gpt_text(&orig_lower) {
        return Some("claude");
    }
    let is_orchestrator =
        orig_lower.starts_with("orchestrator") || orig_lower.starts_with("gemini-pro-orchestrator");
    let orch_other = orig_lower.contains("neon")
        || orig_lower.contains("argon")
        || orig_lower.contains("hydrogen")
        || orig_lower.contains("helium")
        || orig_lower.contains("helix")
        || orig_lower.contains("flash")
        || orig_lower.contains("worker");
    if has_carbon_pool && (orig_lower.contains("carbon") || (is_orchestrator && !orch_other)) {
        return Some("carbon");
    }
    let inner_lower = if is_orchestrator {
        orig.find('(')
            .and_then(|start| {
                orig[start + 1..]
                    .find(')')
                    .map(|end| orig[start + 1..start + 1 + end].to_ascii_lowercase())
            })
            .unwrap_or_else(|| orig_lower.clone())
    } else {
        orig_lower.clone()
    };
    if has_argon_pool && inner_lower.contains("argon") {
        return Some("argon");
    }
    if is_gemini_family_text(&orig_lower) {
        return Some("gemini");
    }
    None
}

fn pool_sort_rank(key: &str) -> u8 {
    match key {
        "gemini" => 0,
        "carbon" => 1,
        "argon" => 2,
        "claude" => 3,
        _ => 4,
    }
}

fn extract_quota_groups(summary: &Value) -> Option<&Vec<Value>> {
    summary
        .get("groups")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .or_else(|| {
            summary
                .pointer("/response/groups")
                .and_then(Value::as_array)
                .filter(|arr| !arr.is_empty())
        })
        .or_else(|| {
            summary
                .pointer("/quotaSummary/groups")
                .and_then(Value::as_array)
                .filter(|arr| !arr.is_empty())
        })
        .or_else(|| {
            summary
                .pointer("/userQuotaSummary/groups")
                .and_then(Value::as_array)
                .filter(|arr| !arr.is_empty())
        })
}

fn extract_top_level_buckets(summary: &Value) -> Option<&Vec<Value>> {
    summary
        .get("buckets")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .or_else(|| {
            summary
                .pointer("/response/buckets")
                .and_then(Value::as_array)
                .filter(|arr| !arr.is_empty())
        })
        .or_else(|| {
            summary
                .pointer("/quotaSummary/buckets")
                .and_then(Value::as_array)
                .filter(|arr| !arr.is_empty())
        })
}

fn quota_summary_has_groups(summary: &Value) -> bool {
    extract_quota_groups(summary).is_some() || extract_top_level_buckets(summary).is_some()
}

fn parse_bucket_remaining_fraction(bucket: &Value) -> Option<f64> {
    let raw = bucket
        .get("remainingFraction")
        .and_then(json_f64)
        .or_else(|| {
            bucket
                .pointer("/remaining/remainingFraction")
                .and_then(json_f64)
        })
        .or_else(|| {
            let case = bucket
                .pointer("/remaining/case")
                .and_then(Value::as_str)
                .map(|s| s.trim());
            if case.is_none() || case == Some("remainingFraction") {
                bucket.pointer("/remaining/value").and_then(json_f64)
            } else {
                None
            }
        })?;
    Some(raw.clamp(0.0, 1.0))
}

fn parse_quota_bucket(bucket: &Value, now_secs: i64) -> Option<QuotaBucketItem> {
    if bucket["disabled"].as_bool() == Some(true) {
        return None;
    }
    let bucket_id = non_empty_str(&bucket["bucketId"])
        .or_else(|| non_empty_str(&bucket["id"]))
        .unwrap_or_default();
    let raw_window = non_empty_str(&bucket["window"]).unwrap_or_default();
    let win_lower = raw_window.to_ascii_lowercase();
    let id_lower = bucket_id.to_ascii_lowercase();
    let window = if win_lower == "weekly"
        || win_lower.contains("week")
        || id_lower.contains("weekly")
        || id_lower.contains("week")
    {
        "weekly".to_owned()
    } else {
        "5h".to_owned()
    };
    let remaining_fraction = parse_bucket_remaining_fraction(bucket);
    let (reset_time, reset_secs) =
        parse_reset_timestamp(bucket.get("resetTime"), bucket.get("resetTimeMs"));
    let is_reset =
        reset_secs.is_some_and(|ts| now_secs >= ts) && remaining_fraction.is_none_or(|f| f < 1.0);
    Some(QuotaBucketItem {
        bucket_id,
        window,
        remaining_fraction,
        reset_time,
        is_reset,
    })
}

fn prefer_bucket(current: &QuotaBucketItem, candidate: &QuotaBucketItem) -> bool {
    let cur_eff = if current.is_reset {
        Some(1.0)
    } else {
        current.remaining_fraction
    };
    let cand_eff = if candidate.is_reset {
        Some(1.0)
    } else {
        candidate.remaining_fraction
    };
    match (cur_eff, cand_eff) {
        (None, Some(_)) => true,
        (Some(_), None) => false,
        (Some(a), Some(b)) => (b - a) < -1e-6,
        (None, None) => current.reset_time.is_none() && candidate.reset_time.is_some(),
    }
}

fn parse_description_model_labels(description: &str) -> Vec<String> {
    let lower = description.to_ascii_lowercase();
    let marker = "models within this group:";
    let Some(idx) = lower.find(marker) else {
        return Vec::new();
    };
    let rest = &description[idx + marker.len()..];
    let line = rest
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .trim_end_matches('.');
    let mut labels = Vec::new();
    for part in line.split(',') {
        let base = strip_model_effort_suffix(part.trim());
        if !base.is_empty()
            && !labels
                .iter()
                .any(|existing: &String| existing.eq_ignore_ascii_case(&base))
        {
            labels.push(base);
        }
    }
    labels
}

fn synthesize_5h_bucket_for_models(
    pool_key: &str,
    pool_models: &[&ModelQuotaItem],
    now_secs: i64,
) -> Option<QuotaBucketItem> {
    let mut best: Option<(&ModelQuotaItem, f64, Option<i64>)> = None;
    for model in pool_models {
        let Some(frac) = model.remaining_fraction else {
            continue;
        };
        let clamped = frac.clamp(0.0, 1.0);
        let reset_secs = model
            .reset_time
            .as_deref()
            .and_then(parse_iso8601_to_unix_secs);
        let is_better = match best {
            None => true,
            Some((_, best_frac, best_reset)) => {
                clamped < best_frac - 1e-6
                    || ((clamped - best_frac).abs() <= 1e-6
                        && reset_secs.is_some_and(|rs| best_reset.is_none_or(|b| rs < b)))
            }
        };
        if is_better {
            best = Some((model, clamped, reset_secs));
        }
    }
    let (chosen, clamped, reset_secs) = best?;
    let is_reset = reset_secs.is_some_and(|ts| now_secs >= ts) && clamped < 1.0;
    Some(QuotaBucketItem {
        bucket_id: format!("{pool_key}-5h-synthesized"),
        window: "5h".to_owned(),
        remaining_fraction: Some(clamped),
        reset_time: chosen.reset_time.clone(),
        is_reset,
    })
}

fn apply_bucket_to_pool(pool: &mut QuotaPoolItem, bucket: QuotaBucketItem) {
    if bucket.window == "weekly" {
        if pool
            .window_weekly
            .as_ref()
            .is_none_or(|cur| prefer_bucket(cur, &bucket))
        {
            pool.window_weekly = Some(bucket);
        }
    } else if pool
        .window_5h
        .as_ref()
        .is_none_or(|cur| prefer_bucket(cur, &bucket))
    {
        pool.window_5h = Some(bucket);
    }
}

fn build_quota_pools(
    models: &[ModelQuotaItem],
    quota_summary: Option<&Value>,
    now_secs: i64,
) -> Vec<QuotaPoolItem> {
    let mut pools: Vec<QuotaPoolItem> = Vec::new();
    let mut desc_labels_by_key: BTreeMap<String, Vec<String>> = BTreeMap::new();

    if let Some(summary) = quota_summary {
        if let Some(groups) = extract_quota_groups(summary) {
            for (index, group) in groups.iter().enumerate() {
                let display_name = non_empty_str(&group["displayName"])
                    .or_else(|| non_empty_str(&group["name"]))
                    .unwrap_or_default();
                let raw_buckets = group["buckets"].as_array();
                let parsed_buckets: Vec<QuotaBucketItem> = raw_buckets
                    .into_iter()
                    .flatten()
                    .filter_map(|b| parse_quota_bucket(b, now_secs))
                    .collect();
                if parsed_buckets.is_empty() {
                    continue;
                }
                let bucket_ids_joined = parsed_buckets
                    .iter()
                    .map(|b| b.bucket_id.as_str())
                    .collect::<Vec<_>>()
                    .join(" ");
                let (key, label) = quota_pool_identity(&display_name, &bucket_ids_joined, index);
                let resolved_display = if display_name.is_empty() {
                    label.clone()
                } else {
                    display_name
                };
                if let Some(desc) = non_empty_str(&group["description"]) {
                    let parsed_labels = parse_description_model_labels(&desc);
                    if !parsed_labels.is_empty() {
                        let entry = desc_labels_by_key.entry(key.clone()).or_default();
                        for lbl in parsed_labels {
                            if !entry.iter().any(|e| e.eq_ignore_ascii_case(&lbl)) {
                                entry.push(lbl);
                            }
                        }
                    }
                }
                if let Some(existing) = pools.iter_mut().find(|p| p.key == key) {
                    for bucket in parsed_buckets {
                        apply_bucket_to_pool(existing, bucket);
                    }
                } else {
                    let mut pool = QuotaPoolItem {
                        key: key.clone(),
                        label,
                        display_name: resolved_display,
                        window_5h: None,
                        window_weekly: None,
                        model_labels: Vec::new(),
                    };
                    for bucket in parsed_buckets {
                        apply_bucket_to_pool(&mut pool, bucket);
                    }
                    pools.push(pool);
                }
            }
        } else if let Some(buckets) = extract_top_level_buckets(summary) {
            for (index, raw_bucket) in buckets.iter().enumerate() {
                let Some(bucket) = parse_quota_bucket(raw_bucket, now_secs) else {
                    continue;
                };
                let (key, label) = quota_pool_identity("", &bucket.bucket_id, index);
                if let Some(existing) = pools.iter_mut().find(|p| p.key == key) {
                    apply_bucket_to_pool(existing, bucket);
                } else {
                    let mut pool = QuotaPoolItem {
                        key: key.clone(),
                        label: label.clone(),
                        display_name: label,
                        window_5h: None,
                        window_weekly: None,
                        model_labels: Vec::new(),
                    };
                    apply_bucket_to_pool(&mut pool, bucket);
                    pools.push(pool);
                }
            }
        }
    }

    let active_models: Vec<&ModelQuotaItem> = models.iter().filter(|m| !m.disabled).collect();

    if !pools.is_empty() {
        let has_carbon = pools.iter().any(|p| p.key == "carbon");
        let has_argon = pools.iter().any(|p| p.key == "argon");
        let mut models_by_pool: BTreeMap<String, Vec<&ModelQuotaItem>> = BTreeMap::new();
        for model in &active_models {
            if let Some(pool_key) = resolve_model_pool_key(&model.label, has_carbon, has_argon) {
                models_by_pool
                    .entry(pool_key.to_owned())
                    .or_default()
                    .push(model);
            }
        }
        for pool in &mut pools {
            if let Some(matched) = models_by_pool.get(&pool.key) {
                for model in matched {
                    let base = strip_model_effort_suffix(&model.label);
                    if !base.is_empty()
                        && !pool
                            .model_labels
                            .iter()
                            .any(|existing| existing.eq_ignore_ascii_case(&base))
                    {
                        pool.model_labels.push(base);
                    }
                }
                if pool.window_5h.is_none() {
                    pool.window_5h = synthesize_5h_bucket_for_models(&pool.key, matched, now_secs);
                }
            }
            if pool.model_labels.is_empty()
                && let Some(desc_labels) = desc_labels_by_key.get(&pool.key)
            {
                pool.model_labels = desc_labels.clone();
            }
        }
        pools.sort_by_key(|p| pool_sort_rank(&p.key));
        return pools;
    }

    // Fallback synthesis from models[] when LS did not return groups/buckets.
    // Never fabricate weekly quota from legacy promptCredits/flowCredits!
    let mut grouped: BTreeMap<String, Vec<&ModelQuotaItem>> = BTreeMap::new();
    for model in &active_models {
        if model.remaining_fraction.is_none() {
            continue;
        }
        let key = resolve_model_pool_key(&model.label, false, false)
            .unwrap_or("other")
            .to_owned();
        grouped.entry(key).or_default().push(model);
    }
    // Also attach non-quota active models to already-discovered pools so pills stay complete.
    for model in &active_models {
        if model.remaining_fraction.is_some() {
            continue;
        }
        if let Some(key) = resolve_model_pool_key(&model.label, false, false)
            && let Some(list) = grouped.get_mut(key)
        {
            list.push(model);
        }
    }

    for (key, pool_models) in grouped {
        let Some(window_5h) = synthesize_5h_bucket_for_models(&key, &pool_models, now_secs) else {
            continue;
        };
        let (label, display_name) = match key.as_str() {
            "gemini" => ("Gemini".to_owned(), "Gemini Models".to_owned()),
            "claude" => ("Claude / GPT".to_owned(), "Claude / GPT Models".to_owned()),
            "carbon" => ("Carbon".to_owned(), "Carbon".to_owned()),
            "argon" => ("Argon".to_owned(), "Argon".to_owned()),
            _ => ("其他模型".to_owned(), "其他模型".to_owned()),
        };
        let mut model_labels = Vec::new();
        for model in &pool_models {
            let base = strip_model_effort_suffix(&model.label);
            if !base.is_empty()
                && !model_labels
                    .iter()
                    .any(|existing: &String| existing.eq_ignore_ascii_case(&base))
            {
                model_labels.push(base);
            }
        }
        pools.push(QuotaPoolItem {
            key,
            label,
            display_name,
            window_5h: Some(window_5h),
            window_weekly: None,
            model_labels,
        });
    }
    pools.sort_by_key(|p| pool_sort_rank(&p.key));
    pools
}

const MAX_AVATAR_BYTES: usize = 512 * 1024;
const MAX_AVATAR_INLINE_CHARS: usize = 700_000;
const AVATAR_CACHE_MAX_ENTRIES: usize = 64;
const AVATAR_CACHE_HIT_TTL: Duration = Duration::from_secs(6 * 3600);
const AVATAR_CACHE_MISS_TTL: Duration = Duration::from_secs(10 * 60);

#[derive(Clone, Debug)]
struct CachedAvatar {
    data_url: Option<String>,
    expires_at: Instant,
}

static AVATAR_CACHE: OnceLock<Mutex<HashMap<String, CachedAvatar>>> = OnceLock::new();

fn avatar_cache() -> &'static Mutex<HashMap<String, CachedAvatar>> {
    AVATAR_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn extract_avatar_from_object(obj: &Value) -> Option<String> {
    for key in [
        "profilePictureUrl",
        "profile_picture_url",
        "profilePicture",
        "profile_picture",
        "photoUrl",
        "photo_url",
        "avatarUrl",
        "avatar_url",
        "picture",
    ] {
        if let Some(val) = obj.get(key).and_then(non_empty_str) {
            return Some(val);
        }
    }
    None
}

fn extract_avatar_source(value: &Value) -> Option<String> {
    if let Some(found) = extract_avatar_from_object(value) {
        return Some(found);
    }
    for nested in ["userStatus", "user", "profile", "profileData"] {
        if let Some(sub) = value.get(nested)
            && let Some(found) = extract_avatar_from_object(sub)
        {
            return Some(found);
        }
    }
    None
}

fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        return Some("image/gif");
    }
    None
}

fn encode_image_data_url(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.len() > MAX_AVATAR_BYTES {
        return None;
    }
    let mime = detect_image_mime(bytes)?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(format!("data:{mime};base64,{encoded}"))
}

fn normalize_inline_avatar(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_AVATAR_INLINE_CHARS {
        return None;
    }
    if let Some(rest) = trimmed
        .strip_prefix("data:")
        .or_else(|| trimmed.strip_prefix("DATA:"))
    {
        let (meta, payload) = rest.split_once(',')?;
        let meta_lower = meta.to_ascii_lowercase();
        let is_base64 = meta_lower.ends_with(";base64");
        let mime_part = meta_lower.strip_suffix(";base64").unwrap_or(&meta_lower);
        if !is_base64
            || !matches!(
                mime_part,
                "image/png" | "image/jpeg" | "image/jpg" | "image/webp" | "image/gif"
            )
        {
            return None;
        }
        let compact: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(compact.as_bytes())
            .ok()?;
        return encode_image_data_url(&bytes);
    }
    if trimmed.contains("://") || trimmed.len() < 64 {
        return None;
    }
    let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .ok()?;
    encode_image_data_url(&bytes)
}

fn is_safe_remote_avatar_url(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.port().is_some() {
        return false;
    }
    let Some(host) = url.host() else {
        return false;
    };
    let domain = match host {
        url::Host::Domain(d) => d.trim_end_matches('.').to_ascii_lowercase(),
        url::Host::Ipv4(_) | url::Host::Ipv6(_) => return false,
    };
    if domain.is_empty()
        || !domain.contains('.')
        || domain == "localhost"
        || domain.ends_with(".localhost")
        || domain.ends_with(".local")
        || domain.ends_with(".internal")
        || domain.ends_with(".lan")
    {
        return false;
    }
    true
}

async fn fetch_cached_avatar_data_url(raw_url: &str) -> Option<String> {
    let trimmed = raw_url.trim();
    let parsed = Url::parse(trimmed).ok()?;
    if !is_safe_remote_avatar_url(&parsed) {
        return None;
    }
    let cache_key = parsed.as_str().to_owned();
    let now = Instant::now();
    if let Ok(cache) = avatar_cache().lock()
        && let Some(entry) = cache.get(&cache_key)
        && entry.expires_at > now
    {
        return entry.data_url.clone();
    }

    let fetched = download_remote_avatar_data_url(parsed).await;
    let ttl = if fetched.is_some() {
        AVATAR_CACHE_HIT_TTL
    } else {
        AVATAR_CACHE_MISS_TTL
    };
    if let Ok(mut cache) = avatar_cache().lock() {
        let now = Instant::now();
        cache.retain(|_, v| v.expires_at > now);
        if cache.len() >= AVATAR_CACHE_MAX_ENTRIES
            && let Some(oldest_key) = cache
                .iter()
                .min_by_key(|(_, v)| v.expires_at)
                .map(|(k, _)| k.clone())
        {
            cache.remove(&oldest_key);
        }
        cache.insert(
            cache_key,
            CachedAvatar {
                data_url: fetched.clone(),
                expires_at: now + ttl,
            },
        );
    }
    fetched
}

async fn download_remote_avatar_data_url(url: Url) -> Option<String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(4))
        .user_agent(concat!("anticode/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 3 {
                attempt.stop()
            } else if is_safe_remote_avatar_url(attempt.url()) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .ok()?;

    let resp = client
        .get(url)
        .header(
            reqwest::header::ACCEPT,
            "image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
        )
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    if let Some(len) = resp.content_length()
        && len as usize > MAX_AVATAR_BYTES
    {
        return None;
    }

    let mut bytes = Vec::with_capacity(
        resp.content_length()
            .map(|n| (n as usize).min(MAX_AVATAR_BYTES))
            .unwrap_or(16 * 1024),
    );
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.ok()?;
        if bytes.len().saturating_add(chunk.len()) > MAX_AVATAR_BYTES {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    encode_image_data_url(&bytes)
}

async fn resolve_user_avatar(remote: &Remote, user_status: &Value) -> Option<String> {
    let status = user_status.get("userStatus").unwrap_or(user_status);
    let mut raw_source = extract_avatar_source(user_status);
    if raw_source.is_none() {
        let signed_in =
            non_empty_str(&status["name"]).is_some() || non_empty_str(&status["email"]).is_some();
        if signed_in
            && let Ok(Ok(profile)) =
                timeout(Duration::from_secs(3), remote.unary("GetProfileData", json!({}))).await
        {
            raw_source = extract_avatar_source(&profile);
        }
    }
    let raw = raw_source?;
    if let Some(inline) = normalize_inline_avatar(&raw) {
        return Some(inline);
    }
    fetch_cached_avatar_data_url(&raw).await
}

fn current_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn parse_user_quota(user_status: &Value, quota_summary: Option<&Value>) -> UserQuotaSummary {
    parse_user_quota_at(user_status, quota_summary, current_unix_secs())
}

fn parse_user_quota_at(
    user_status: &Value,
    quota_summary: Option<&Value>,
    now_secs: i64,
) -> UserQuotaSummary {
    let status = user_status.get("userStatus").unwrap_or(user_status);
    let account_name = non_empty_str(&status["name"]);
    let email = non_empty_str(&status["email"]);
    let avatar_url = extract_avatar_source(user_status).and_then(|raw| normalize_inline_avatar(&raw));
    let plan_name = status
        .pointer("/planStatus/planInfo/planName")
        .and_then(non_empty_str)
        .or_else(|| {
            status
                .pointer("/planStatus/planInfo/teamsTier")
                .and_then(non_empty_str)
        });
    let tier_name = status
        .pointer("/userTier/name")
        .and_then(non_empty_str)
        .or_else(|| status.pointer("/userTier/id").and_then(non_empty_str));
    let tier_id = status.pointer("/userTier/id").and_then(non_empty_str);
    let tier_description = status
        .pointer("/userTier/description")
        .and_then(non_empty_str);
    let prompt_credits_remaining = status
        .pointer("/planStatus/availablePromptCredits")
        .and_then(json_i64);
    let prompt_credits_monthly = status
        .pointer("/planStatus/planInfo/monthlyPromptCredits")
        .and_then(json_i64);
    let flow_credits_remaining = status
        .pointer("/planStatus/availableFlowCredits")
        .and_then(json_i64);
    let flow_credits_monthly = status
        .pointer("/planStatus/planInfo/monthlyFlowCredits")
        .and_then(json_i64);

    let mut models = Vec::new();
    for config in status
        .pointer("/cascadeModelConfigData/clientModelConfigs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(id) = config
            .pointer("/modelOrAlias/model")
            .and_then(Value::as_str)
            .filter(|id| id.starts_with("MODEL_"))
        else {
            continue;
        };
        if models.iter().any(|item: &ModelQuotaItem| item.id == id) {
            continue;
        }
        let label = config["label"].as_str().unwrap_or(id).to_owned();
        let remaining_fraction = config
            .pointer("/quotaInfo/remainingFraction")
            .and_then(json_f64);
        let reset_time = config
            .pointer("/quotaInfo/resetTime")
            .and_then(non_empty_str);
        let disabled = config["disabled"].as_bool().unwrap_or(false);
        models.push(ModelQuotaItem {
            id: id.to_owned(),
            label,
            remaining_fraction,
            reset_time,
            disabled,
        });
    }

    let quota_pools = build_quota_pools(&models, quota_summary, now_secs);

    UserQuotaSummary {
        account_name,
        email,
        avatar_url,
        plan_name,
        tier_name,
        tier_id,
        tier_description,
        prompt_credits_remaining,
        prompt_credits_monthly,
        flow_credits_remaining,
        flow_credits_monthly,
        models,
        quota_pools,
        raw_quota_summary: quota_summary.cloned(),
    }
}

pub async fn get_user_quota(remote: &Remote) -> Result<UserQuotaSummary> {
    let user_status = remote.unary("GetUserStatus", json!({})).await?;
    let fetch_quota_summary = async {
        let mut quota_summary: Option<Value> = None;
        for (method, body) in [
            ("RetrieveUserQuotaSummary", json!({ "forceRefresh": false })),
            ("RetrieveUserQuotaSummary", json!({})),
            ("GetUserQuotaSummary", json!({})),
        ] {
            if let Ok(Ok(resp)) = timeout(Duration::from_secs(5), remote.unary(method, body)).await
            {
                if quota_summary_has_groups(&resp) {
                    quota_summary = Some(resp);
                    break;
                }
                if quota_summary.is_none() {
                    quota_summary = Some(resp);
                }
            }
        }
        quota_summary
    };

    let (quota_summary, resolved_avatar) = tokio::join!(
        fetch_quota_summary,
        resolve_user_avatar(remote, &user_status),
    );
    let mut summary = parse_user_quota(&user_status, quota_summary.as_ref());
    if resolved_avatar.is_some() {
        summary.avatar_url = resolved_avatar;
    }
    Ok(summary)
}

pub fn build_workspace_uris(paths: &[String]) -> Result<Vec<String>> {
    let uris = start_cascade_workspace_uris_for_paths(paths)?;
    ensure!(
        !uris.is_empty(),
        "At least one workspace directory path is required"
    );
    Ok(uris)
}

pub fn start_cascade_workspace_uris_for_paths(paths: &[String]) -> Result<Vec<String>> {
    let mut uris = Vec::new();
    for path in paths {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            continue;
        }
        let uri = workspace_uri(trimmed)?;
        if !uris.iter().any(|existing| existing == &uri) {
            uris.push(uri);
        }
    }
    Ok(uris)
}

pub fn start_cascade_workspace_uris(path: &str) -> Result<Vec<String>> {
    start_cascade_workspace_uris_for_paths(&[path.to_owned()])
}

pub fn start_cascade_payload(path: &str) -> Result<Value> {
    Ok(json!({
        "source": "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
        "workspaceUris": start_cascade_workspace_uris(path)?
    }))
}

pub fn validate_dispatch_project(
    configured_projects: Option<&[String]>,
    existing_cascade: Option<&str>,
    project: &str,
) -> Result<String> {
    let project_trimmed = project.trim().to_owned();
    if existing_cascade.is_none() && !project_trimmed.is_empty() {
        let is_configured = configured_projects
            .is_some_and(|paths| paths.iter().any(|path| path == &project_trimmed));
        if !is_configured {
            bail!("This project is not configured for the selected host.");
        }
    }
    Ok(project_trimmed)
}

pub async fn start_with_paths(remote: &Remote, paths: &[String]) -> Result<String> {
    let workspace_uris = start_cascade_workspace_uris_for_paths(paths)?;
    let result = remote
        .unary(
            "StartCascade",
            json!({
                "source": "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
                "workspaceUris": workspace_uris
            }),
        )
        .await?;
    result["cascadeId"]
        .as_str()
        .map(str::to_owned)
        .context("The language server did not return a conversation ID")
}

pub async fn start(remote: &Remote, path: &str) -> Result<String> {
    start_with_paths(remote, &[path.to_owned()]).await
}

fn envelope(body: Value) -> Result<Vec<u8>> {
    let body = serde_json::to_vec(&body)?;
    let mut bytes = Vec::with_capacity(5 + body.len());
    bytes.push(0);
    bytes.extend_from_slice(&(u32::try_from(body.len())?).to_be_bytes());
    bytes.extend_from_slice(&body);
    Ok(bytes)
}

const MAX_CONNECT_FRAME_BYTES: usize = 128 * 1024 * 1024;

fn next_frame(buffer: &[u8]) -> Result<Option<(usize, u8, Value)>> {
    if buffer.len() < 5 {
        return Ok(None);
    }
    let length = u32::from_be_bytes(buffer[1..5].try_into()?) as usize;
    if length > MAX_CONNECT_FRAME_BYTES {
        bail!(
            "The language server sent an oversized frame ({:.1} MB > {} MB).",
            length as f64 / (1024.0 * 1024.0),
            MAX_CONNECT_FRAME_BYTES / (1024 * 1024)
        );
    }
    let end = length + 5;
    if buffer.len() < end {
        return Ok(None);
    }
    if !matches!(buffer[0], 0 | 2) {
        bail!("Unsupported Connect stream encoding.");
    }
    Ok(Some((
        end,
        buffer[0],
        serde_json::from_slice(&buffer[5..end])?,
    )))
}

pub(crate) fn answer(step: &Value) -> Option<&str> {
    step.pointer("/plannerResponse/response")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

pub(crate) fn step_error(step: &Value) -> Option<&str> {
    error_message(
        step.pointer("/errorMessage/error")
            .unwrap_or(&step["error"]),
    )
}

/// Returns an error only for conversation-level fatal error steps (such as
/// `CORTEX_STEP_TYPE_ERROR_MESSAGE` or `errorMessage.error`), ignoring
/// recoverable errors attached to individual tool-call steps.
pub(crate) fn fatal_step_error(step: &Value) -> Option<&str> {
    if let Some(err) = step.pointer("/errorMessage/error").and_then(error_message) {
        return Some(err);
    }
    let step_type = step["type"].as_str().unwrap_or_default();
    if step_type.is_empty() || step_type == "CORTEX_STEP_TYPE_ERROR_MESSAGE" {
        return error_message(&step["error"]);
    }
    None
}

fn error_message(error: &Value) -> Option<&str> {
    ["userErrorMessage", "shortError", "modelErrorMessage"]
        .into_iter()
        .find_map(|field| error[field].as_str().filter(|text| !text.is_empty()))
}

pub(crate) fn update_steps(update: &Value) -> impl Iterator<Item = (usize, &Value)> {
    let table = &update["stepsUpdate"];
    table["indices"]
        .as_array()
        .into_iter()
        .flatten()
        .zip(table["steps"].as_array().into_iter().flatten())
        .filter_map(|(index, step)| Some((step_index(index)? as usize, step)))
}

pub(crate) fn step_index(value: &Value) -> Option<u32> {
    value
        .as_u64()
        .and_then(|index| index.try_into().ok())
        .or_else(|| value.as_str()?.parse().ok())
}

const CONFIRM_VARIANTS: &[&str] = &[
    "openBrowserUrl",
    "runExtensionCode",
    "executeBrowserJavascript",
    "captureBrowserScreenshot",
    "clickBrowserPixel",
    "browserAction",
    "openBrowserSetup",
    "confirmBrowserSetup",
    "sendCommandInput",
    "readUrlContent",
    "mcp",
    "approvalInteraction",
];

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalResponse {
    pub trajectory_id: String,
    pub step_index: u32,
    pub variant: String,
    pub confirm: bool,
    pub proposed_command_line: Option<String>,
    pub submitted_command_line: Option<String>,
    pub path_uri: Option<String>,
    pub scope: Option<String>,
    pub edited_target: Option<String>,
    pub deploy_target: Option<Value>,
    pub subdomain: Option<String>,
    pub responses: Option<Vec<Value>>,
    pub action: Option<String>,
    pub content_json: Option<String>,
}

fn string(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.is_empty())
}

fn approval_payload(cascade: &str, response: ApprovalResponse) -> Result<Value> {
    if response.trajectory_id.is_empty() {
        bail!("The approval is missing its trajectory ID.");
    }
    let mut payload = serde_json::Map::new();
    match response.variant.as_str() {
        "runCommand" => {
            payload.insert("confirm".into(), json!(response.confirm));
            if let Some(command) = response.proposed_command_line {
                payload.insert("proposedCommandLine".into(), json!(command));
            }
            if let Some(command) = response.submitted_command_line {
                payload.insert("submittedCommandLine".into(), json!(command));
            }
        }
        "filePermission" | "permission" => {
            payload.insert("allow".into(), json!(response.confirm));
            if let Some(scope) = response.scope {
                if !matches!(
                    scope.as_str(),
                    "PERMISSION_SCOPE_UNSPECIFIED"
                        | "PERMISSION_SCOPE_ONCE"
                        | "PERMISSION_SCOPE_CONVERSATION"
                        | "PERMISSION_SCOPE_WORKSPACE"
                        | "PERMISSION_SCOPE_GLOBAL"
                        | "PERMISSION_SCOPE_PROJECT"
                ) {
                    bail!("Invalid approval permission scope.");
                }
                payload.insert("scope".into(), json!(scope));
            }
            if response.variant == "filePermission" {
                let path = response
                    .path_uri
                    .filter(|path| !path.is_empty())
                    .context("The approval is missing its file URI.")?;
                payload.insert("absolutePathUri".into(), json!(path));
            } else if let Some(target) = response.edited_target {
                payload.insert("editedTarget".into(), json!(target));
            }
        }
        "deploy" => {
            payload.insert("cancel".into(), json!(!response.confirm));
            if let Some(target) = response.deploy_target {
                payload.insert("deployTarget".into(), target);
            }
            if let Some(subdomain) = response.subdomain {
                payload.insert("subdomain".into(), json!(subdomain));
            }
        }
        "askQuestion" => {
            payload.insert("cancelled".into(), json!(!response.confirm));
            if let Some(responses) = response.responses {
                payload.insert("responses".into(), json!(responses));
            }
        }
        "elicitation" => {
            let action = response
                .action
                .filter(|action| !action.is_empty())
                .context("The approval is missing its elicitation action.")?;
            payload.insert("action".into(), json!(action));
            if let Some(content) = response.content_json {
                payload.insert("contentJson".into(), json!(content));
            }
        }
        variant if CONFIRM_VARIANTS.contains(&variant) => {
            payload.insert("confirm".into(), json!(response.confirm));
        }
        _ => bail!("Unsupported approval variant."),
    }
    let mut body = json!({
        "cascadeId": cascade,
        "interaction": {
            "trajectoryId": response.trajectory_id,
            "stepIndex": response.step_index,
        }
    });
    body["interaction"][response.variant] = Value::Object(payload);
    Ok(body)
}

pub async fn cancel(remote: &Remote, cascade: &str) -> Result<()> {
    remote
        .unary(
            "CancelCascadeInvocation",
            json!({"cascadeId": cascade, "killBackgroundTasks": true}),
        )
        .await?;
    Ok(())
}

pub async fn respond_approval(
    remote: &Remote,
    cascade: &str,
    response: ApprovalResponse,
) -> Result<()> {
    remote
        .unary(
            "HandleCascadeUserInteraction",
            approval_payload(cascade, response)?,
        )
        .await?;
    Ok(())
}

pub async fn get_diffs(remote: &Remote, cascade: &str, project: &str) -> Result<Vec<FileDiffItem>> {
    get_diffs_in_roots(remote, cascade, &[project.to_owned()]).await
}

fn strip_root_prefix<'a>(path: &'a str, prefix: &str) -> Option<&'a str> {
    if let Some(rest) = path.strip_prefix(prefix) {
        return (!rest.is_empty()).then_some(rest);
    }
    if is_windows_drive_path(prefix) && is_windows_drive_path(path) {
        let path_lower = path.to_lowercase();
        let pref_lower = prefix.to_lowercase();
        if path_lower.starts_with(&pref_lower) && path.is_char_boundary(prefix.len()) {
            let rest = &path[prefix.len()..];
            return (!rest.is_empty()).then_some(rest);
        }
    }
    None
}

pub async fn get_diffs_in_roots(
    remote: &Remote,
    cascade: &str,
    roots: &[String],
) -> Result<Vec<FileDiffItem>> {
    let response = remote
        .unary("GetTrajectoryFileDiffs", json!({"conversationId": cascade}))
        .await?;
    let mut root_prefixes: Vec<(String, String)> = Vec::new();
    for project in roots {
        if let Ok(uri) = workspace_uri(project)
            && let Some(root) = workspace_path_from_uri(&uri)
        {
            let prefix = format!("{}/", root.trim_end_matches('/'));
            root_prefixes.push((project.clone(), prefix));
        }
    }
    ensure!(!root_prefixes.is_empty(), "Invalid project path");
    // Longest prefix first so nested roots resolve to the most specific root.
    root_prefixes.sort_by_key(|item| std::cmp::Reverse(item.1.len()));

    let raw_diffs: Vec<FileDiffItem> = response["diffs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(file_diff)
        .collect();
    let mut diffs = Vec::with_capacity(raw_diffs.len());
    for chunk in raw_diffs.chunks(6) {
        let mut futs = Vec::with_capacity(chunk.len());
        for diff in chunk {
            let diff = diff.clone();
            let prefixes = &root_prefixes;
            futs.push(async move {
                let path = workspace_path_from_uri(&diff.uri);
                if let Some((matched_project, rel)) = path.as_deref().and_then(|p| {
                    prefixes.iter().find_map(|(proj, pref)| {
                        strip_root_prefix(p, pref.as_str()).map(|r| (proj.as_str(), r))
                    })
                }) {
                    let disk = files::read(remote, matched_project, rel).await;
                    if !diff.matches_workspace(disk.as_deref()) {
                        return None;
                    }
                }
                Some(diff)
            });
        }
        for kept in futures_join_small(futs).await.into_iter().flatten() {
            diffs.push(kept);
        }
    }
    Ok(diffs)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedDiff {
    uri: String,
    original_content: String,
    modified_content: String,
}

impl ReviewedDiff {
    pub fn from_file_diff(diff: &FileDiffItem) -> Self {
        Self {
            uri: diff.uri.clone(),
            original_content: diff.original_content.clone(),
            modified_content: diff.modified_content.clone(),
        }
    }

    fn path_in(&self, prefix: &str) -> Result<String> {
        let uri = Url::parse(&self.uri)?;
        ensure!(
            uri.scheme() == "file"
                && uri.host_str().is_none()
                && uri.query().is_none()
                && uri.fragment().is_none(),
            "只能撤销工作区文件中的 agent 更改。"
        );
        let path = workspace_path_from_uri(&self.uri).context("无效的文件地址。")?;
        let relative = strip_root_prefix(&path, prefix).context("文件不在当前工作区内。")?;
        files::validate_relative_path(relative)
    }

    fn matches(&self, diff: &Value) -> bool {
        diff["uri"].as_str() == Some(&self.uri)
            && diff["isNoop"].as_bool() != Some(true)
            && diff["originalContent"].as_str() == Some(&self.original_content)
            && diff["modifiedContent"].as_str() == Some(&self.modified_content)
    }
}

pub async fn discard_diff(
    remote: &Remote,
    cascade: &str,
    project: &str,
    diffs: Vec<ReviewedDiff>,
) -> Result<()> {
    discard_diff_in_roots(remote, cascade, &[project.to_owned()], diffs).await
}

pub async fn discard_diff_in_roots(
    remote: &Remote,
    cascade: &str,
    roots: &[String],
    diffs: Vec<ReviewedDiff>,
) -> Result<()> {
    let mut root_prefixes: Vec<(String, String)> = Vec::new();
    for project in roots {
        if let Ok(root) = files::normalize_project_root(project) {
            let prefix = format!("{}/", root.trim_end_matches('/'));
            root_prefixes.push((project.clone(), prefix));
        }
    }
    ensure!(!root_prefixes.is_empty(), "invalidProjectPath");
    root_prefixes.sort_by_key(|item| std::cmp::Reverse(item.1.len()));

    let mut seen_targets = HashSet::new();
    let mut edits = Vec::new();
    for diff in diffs {
        let mut matched: Option<(String, String)> = None;
        let mut last_err = None;
        for (proj, prefix) in &root_prefixes {
            match diff.path_in(prefix) {
                Ok(rel) => {
                    matched = Some((proj.clone(), rel));
                    break;
                }
                Err(err) => last_err = Some(err),
            }
        }
        let (matched_project, path) = matched
            .ok_or_else(|| last_err.unwrap_or_else(|| anyhow::anyhow!("文件不在当前工作区内。")))?;
        ensure!(
            seen_targets.insert((matched_project.clone(), path.clone())),
            "不能重复撤销同一个文件。"
        );
        edits.push((matched_project, path, diff));
    }
    if edits.is_empty() {
        return Ok(());
    }
    let response = remote
        .unary("GetTrajectoryFileDiffs", json!({"conversationId": cascade}))
        .await?;
    let current = response["diffs"]
        .as_array()
        .context("无法读取当前会话的文件差异。")?;
    for (matched_project, path, diff) in &edits {
        ensure!(
            current.iter().any(|item| diff.matches(item)),
            "「{path}」的会话差异已变化，或缺少可安全撤销的文本快照。"
        );
        let disk = files::read(remote, matched_project, path)
            .await
            .with_context(|| format!("无法验证「{path}」的当前内容，未撤销。"))?;
        ensure!(
            disk == diff.modified_content,
            "「{path}」在 agent 编辑后又有更改，未撤销。"
        );
    }
    for (matched_project, path, diff) in edits {
        files::write(
            remote,
            &matched_project,
            &path,
            &diff.original_content,
            &diff.modified_content,
        )
        .await
        .with_context(|| format!("无法安全撤销「{path}」，请刷新差异。"))?;
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskQuestionOption {
    pub id: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskQuestionEntry {
    pub question: String,
    pub options: Vec<AskQuestionOption>,
    #[serde(default)]
    pub is_multi_select: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApproval {
    pub trajectory_id: String,
    pub step_index: u32,
    pub variant: String,
    pub title: String,
    pub detail: Option<String>,
    pub command_line: Option<String>,
    pub path_uri: Option<String>,
    pub supports_scope: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<AskQuestionEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_server: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_url: Option<String>,
}

fn parse_ask_questions(spec: &Value, step: &Value) -> Option<Vec<AskQuestionEntry>> {
    let raw_questions = spec
        .get("questions")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .or_else(|| {
            step.get("askQuestion")
                .and_then(|v| v.get("questions"))
                .and_then(Value::as_array)
                .filter(|arr| !arr.is_empty())
        })?;
    let mut entries = Vec::with_capacity(raw_questions.len());
    for q in raw_questions {
        let Some(question) = q
            .get("question")
            .or_else(|| q.get("prompt"))
            .and_then(string)
            .map(str::to_owned)
        else {
            continue;
        };
        let is_multi_select = q
            .get("isMultiSelect")
            .or_else(|| q.get("multiSelect"))
            .or_else(|| q.get("allowMultiple"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let options = q
            .get("options")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .enumerate()
                    .filter_map(|(idx, item)| {
                        if let Some(text) = string(item) {
                            return Some(AskQuestionOption {
                                id: text.to_owned(),
                                text: text.to_owned(),
                            });
                        }
                        let text = item
                            .get("text")
                            .or_else(|| item.get("label"))
                            .and_then(string)?;
                        let id = item
                            .get("id")
                            .and_then(string)
                            .map(str::to_owned)
                            .unwrap_or_else(|| format!("option_{idx}"));
                        Some(AskQuestionOption {
                            id,
                            text: text.to_owned(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        entries.push(AskQuestionEntry {
            question,
            options,
            is_multi_select,
        });
    }
    (!entries.is_empty()).then_some(entries)
}

fn extract_url_from_json_value(val: &Value) -> Option<String> {
    if let Some(s) = string(val).map(str::trim)
        && !s.is_empty()
    {
        return Some(s.to_owned());
    }
    if let Some(obj) = val.as_object() {
        for key in ["url", "targetUrl", "uri", "href"] {
            if let Some(s) = obj.get(key).and_then(string).map(str::trim)
                && !s.is_empty()
            {
                return Some(s.to_owned());
            }
        }
    }
    None
}

fn extract_url_from_args_json(raw: Option<&str>) -> Option<String> {
    let parsed: Value = serde_json::from_str(raw?.trim()).ok()?;
    extract_url_from_json_value(&parsed)
}

fn looks_like_url(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("file://")
        || lower.starts_with("chrome://")
        || lower.starts_with("about:")
}

pub fn pending_approval(trajectory_id: &str, index: u32, step: &Value) -> Option<PendingApproval> {
    let interaction = step["requestedInteraction"].as_object()?;
    if interaction.len() != 1 {
        return None;
    }
    let (variant, spec) = interaction.iter().next()?;
    if !spec.is_object() {
        return None;
    }
    let mut command_line = None;
    let mut path_uri = None;
    let mut supports_scope = false;
    let mut questions = None;
    let mut permission_action = None;
    let mut shell_name = None;
    let mut mcp_server: Option<String> = None;
    let mut mcp_tool: Option<String> = None;
    let mut target_url: Option<String> = None;

    let extract_mcp_meta = |spec: &Value, step: &Value| -> (Option<String>, Option<String>, Option<String>) {
        let mut srv = string(&step["mcpTool"]["serverName"])
            .or_else(|| string(&step["mcpToolCall"]["serverName"]))
            .or_else(|| string(&spec["serverName"]))
            .or_else(|| string(&spec["mcpServer"]))
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let mut tool = string(&step["mcpTool"]["toolCall"]["name"])
            .or_else(|| string(&step["mcpToolCall"]["toolName"]))
            .or_else(|| string(&step["mcpTool"]["toolName"]))
            .or_else(|| string(&spec["toolName"]))
            .or_else(|| string(&spec["mcpTool"]))
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        if srv.is_none() || tool.is_none() {
            let candidate = tool
                .as_deref()
                .or_else(|| string(&spec["resource"]["target"]));
            if let Some(raw) = candidate {
                let (parsed_srv, parsed_tool) = crate::approval_policy::split_qualified_mcp_target(raw);
                if srv.is_none() {
                    srv = parsed_srv;
                }
                if tool.is_none() || (srv.is_some() && parsed_tool.is_some()) {
                    tool = parsed_tool;
                }
            }
        }

        let url = extract_url_from_json_value(&step["mcpTool"]["toolCall"]["arguments"])
            .or_else(|| extract_url_from_args_json(string(&step["mcpTool"]["toolCall"]["argumentsJson"])))
            .or_else(|| extract_url_from_args_json(string(&step["mcpToolCall"]["argumentsJson"])))
            .or_else(|| extract_url_from_json_value(&step["mcpToolCall"]["arguments"]))
            .or_else(|| extract_url_from_json_value(spec));

        (srv, tool, url)
    };

    let detail = match variant.as_str() {
        "runCommand" => {
            let command = &step["runCommand"];
            command_line =
                string(&command["proposedCommandLine"]).or_else(|| string(&command["commandLine"]));
            string(&command["cwd"])
        }
        "filePermission" => {
            supports_scope = true;
            path_uri = string(&spec["absolutePathUri"]);
            path_uri
        }
        "permission" => {
            supports_scope = true;
            permission_action = spec
                .pointer("/resource/action")
                .and_then(string)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            shell_name = string(&spec["shellName"])
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if permission_action.is_some_and(|a| a.eq_ignore_ascii_case("mcp")) {
                let (srv, tool, url) = extract_mcp_meta(spec, step);
                mcp_server = srv;
                mcp_tool = tool;
                target_url = url;
            } else if let Some(target) = string(&spec["resource"]["target"])
                && looks_like_url(target)
            {
                target_url = Some(target.trim().to_owned());
            } else {
                target_url = extract_url_from_json_value(spec);
            }
            string(&spec["resource"]["target"])
                .or_else(|| string(&spec["actionDescription"]))
                .or_else(|| string(&spec["reason"]))
        }
        "mcp" => {
            let (srv, tool, url) = extract_mcp_meta(spec, step);
            mcp_server = srv;
            mcp_tool = tool;
            target_url = url;
            string(&step["mcpTool"]["toolCall"]["name"])
                .or_else(|| string(&step["mcpToolCall"]["toolName"]))
                .or_else(|| string(&step["mcpTool"]["serverName"]))
        }
        "elicitation" => string(&spec["message"]),
        "askQuestion" => {
            questions = parse_ask_questions(spec, step);
            string(&step["metadata"]["toolSummary"])
        }
        "deploy" => string(&step["metadata"]["toolSummary"]),
        variant if CONFIRM_VARIANTS.contains(&variant) => {
            target_url = extract_url_from_json_value(spec)
                .or_else(|| extract_url_from_json_value(&step[variant]))
                .or_else(|| extract_url_from_json_value(&step["openBrowserUrl"]))
                .or_else(|| extract_url_from_json_value(&step["browserAction"]))
                .or_else(|| extract_url_from_json_value(&step["executeBrowserJavascript"]))
                .or_else(|| extract_url_from_json_value(&step["metadata"]));
            string(&step["metadata"]["toolSummary"])
        }
        _ => return None,
    };
    Some(PendingApproval {
        trajectory_id: trajectory_id.to_owned(),
        step_index: index,
        variant: variant.clone(),
        title: format!("approval.{variant}"),
        detail: detail.map(str::to_owned),
        command_line: command_line.map(str::to_owned),
        path_uri: path_uri.map(str::to_owned),
        supports_scope,
        questions,
        permission_action: permission_action.map(str::to_owned),
        shell_name: shell_name.map(str::to_owned),
        mcp_server,
        mcp_tool,
        target_url,
    })
}

fn update_approvals(
    approvals: &mut BTreeMap<u32, PendingApproval>,
    trajectory: &Value,
    trajectory_id: &str,
    offset: usize,
) -> bool {
    if trajectory_id.is_empty() {
        return false;
    }
    if let Some(waiting) = trajectory["waitingSteps"].as_array() {
        let snapshot = waiting
            .iter()
            .filter_map(|entry| {
                let index = step_index(&entry["stepIndex"])?;
                let step = &entry["step"];
                if (index as usize) < offset
                    || string(&step["status"]).is_some_and(|status| status != WAITING)
                {
                    return None;
                }
                Some((index, pending_approval(trajectory_id, index, step)?))
            })
            .collect();
        if *approvals == snapshot {
            return false;
        }
        *approvals = snapshot;
        return true;
    }

    let mut changed = false;
    for (index, step) in update_steps(trajectory).filter(|(index, _)| *index >= offset) {
        let index = index as u32;
        let approval = (step["status"].as_str() == Some(WAITING))
            .then(|| pending_approval(trajectory_id, index, step))
            .flatten();
        match approval {
            Some(approval) if approvals.get(&index) != Some(&approval) => {
                approvals.insert(index, approval);
                changed = true;
            }
            None => changed |= approvals.remove(&index).is_some(),
            _ => (),
        }
    }
    changed
}

const WAITING: &str = "CORTEX_STEP_STATUS_WAITING";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiffItem {
    pub uri: String,
    pub path: String,
    pub original_content: String,
    pub modified_content: String,
    pub additions: usize,
    pub deletions: usize,
}

impl FileDiffItem {
    fn matches_workspace(&self, disk: Result<&str, &anyhow::Error>) -> bool {
        match disk {
            Ok(contents) => contents == self.modified_content,
            Err(err) if err.to_string() == "missingEntry" => self.modified_content.is_empty(),
            Err(_) => true,
        }
    }
}

fn line_changes(original: &str, modified: &str) -> (usize, usize) {
    let mut old: Vec<_> = original.split_inclusive('\n').collect();
    let mut new: Vec<_> = modified.split_inclusive('\n').collect();
    let prefix = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let suffix = old[prefix..]
        .iter()
        .rev()
        .zip(new[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let old_len = old.len() - prefix - suffix;
    let new_len = new.len() - prefix - suffix;
    old.truncate(old.len() - suffix);
    new.truncate(new.len() - suffix);
    old.drain(..prefix);
    new.drain(..prefix);
    let old_lines: HashSet<_> = old.iter().copied().collect();
    let new_lines: HashSet<_> = new.iter().copied().collect();
    old.retain(|line| new_lines.contains(line));
    new.retain(|line| old_lines.contains(line));
    if old.is_empty() || new.is_empty() {
        return (new_len, old_len);
    }

    let max = old.len() + new.len();
    let center = max as isize + 1;
    let mut furthest = vec![0; 2 * max + 3];
    for distance in 0..=max as isize {
        for diagonal in (-distance..=distance).step_by(2) {
            let k = (center + diagonal) as usize;
            let mut x = if diagonal == -distance
                || (diagonal != distance && furthest[k - 1] < furthest[k + 1])
            {
                furthest[k + 1]
            } else {
                furthest[k - 1] + 1
            };
            let mut y = (x as isize - diagonal) as usize;
            while x < old.len() && y < new.len() && old[x] == new[y] {
                x += 1;
                y += 1;
            }
            furthest[k] = x;
            if x >= old.len() && y >= new.len() {
                let common = (max - distance as usize) / 2;
                return (new_len - common, old_len - common);
            }
        }
    }
    unreachable!()
}

fn file_diff(value: &Value) -> Option<FileDiffItem> {
    let uri = string(&value["uri"])?;
    if value["isNoop"].as_bool() == Some(true) {
        return None;
    }
    let original = value["originalContent"].as_str().unwrap_or_default();
    let modified = value["modifiedContent"].as_str().unwrap_or_default();
    let (additions, deletions) = line_changes(original, modified);
    let path = workspace_path_from_uri(uri).unwrap_or_else(|| uri.to_owned());
    Some(FileDiffItem {
        uri: uri.to_owned(),
        path,
        original_content: original.to_owned(),
        modified_content: modified.to_owned(),
        additions,
        deletions,
    })
}

fn update_diffs(diffs: &mut BTreeMap<u32, FileDiffItem>, update: &Value) -> bool {
    let mut changed = false;
    if let Some(length) = step_index(&update["totalLength"]) {
        let previous = diffs.len();
        diffs.retain(|index, _| *index < length);
        changed = diffs.len() != previous;
    }
    let indices = update["indices"].as_array().into_iter().flatten();
    let items = update["trajectoryFileDiffs"]
        .as_array()
        .into_iter()
        .flatten();
    for (index, value) in indices.zip(items) {
        let Some(index) = step_index(index) else {
            continue;
        };
        match file_diff(value) {
            Some(item) if diffs.get(&index) != Some(&item) => {
                diffs.insert(index, item);
                changed = true;
            }
            None => changed |= diffs.remove(&index).is_some(),
            _ => (),
        }
    }
    changed
}

fn cancelled_step(step: &Value) -> bool {
    matches!(
        step["status"].as_str(),
        Some("CORTEX_STEP_STATUS_CANCELED" | "CORTEX_STEP_STATUS_INTERRUPTED")
    )
}

fn cancellation_detected(update: &Value, offset: usize) -> bool {
    update["status"].as_str() == Some("CASCADE_RUN_STATUS_CANCELING")
        || update_steps(&update["mainTrajectoryUpdate"])
            .any(|(index, step)| index >= offset && cancelled_step(step))
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ConversationStreamEvent {
    Snapshot {
        #[serde(rename = "cascadeId")]
        cascade_id: String,
        running: bool,
        messages: Vec<HistoryMessage>,
        #[serde(rename = "liveActivities")]
        live_activities: Vec<LiveActivityEvent>,
        #[serde(rename = "planSteps")]
        plan_steps: Vec<PlanStepItem>,
        approvals: Vec<PendingApproval>,
        diffs: Vec<FileDiffItem>,
        telemetry: Option<StreamTelemetry>,
        error: Option<String>,
        #[serde(rename = "workspacePaths")]
        workspace_paths: Vec<String>,
    },
    TurnDelta {
        #[serde(rename = "cascadeId")]
        cascade_id: String,
        running: bool,
        #[serde(rename = "baseIndex")]
        base_index: usize,
        #[serde(rename = "tailMessages")]
        tail_messages: Vec<HistoryMessage>,
        #[serde(rename = "liveActivities")]
        live_activities: Vec<LiveActivityEvent>,
        #[serde(rename = "planSteps")]
        plan_steps: Vec<PlanStepItem>,
        approvals: Vec<PendingApproval>,
        #[serde(skip_serializing_if = "Option::is_none")]
        diffs: Option<Vec<FileDiffItem>>,
        telemetry: Option<StreamTelemetry>,
        error: Option<String>,
    },
    Diffs {
        #[serde(rename = "cascadeId")]
        cascade_id: String,
        diffs: Vec<FileDiffItem>,
    },
    Reconnecting {
        #[serde(rename = "cascadeId")]
        cascade_id: String,
        reason: String,
    },
}

pub(crate) fn strip_and_cache_step_images(
    index: usize,
    step: &mut Value,
    image_cache: &mut BTreeMap<usize, Vec<HistoryImage>>,
) {
    let mut imgs = user_input_images(step);
    if !imgs.is_empty() {
        if let Some(prev) = image_cache.get(&index) {
            for (slot, img) in imgs.iter_mut().enumerate() {
                let prev_match = prev
                    .iter()
                    .find(|p| p.index == img.index)
                    .or_else(|| prev.get(slot));
                if let Some(old) = prev_match {
                    if img.data_url.is_empty() && !old.data_url.is_empty() {
                        img.data_url = old.data_url.clone();
                    }
                    if img.path.is_none() && old.path.is_some() {
                        img.path = old.path.clone();
                    }
                }
            }
        }
        image_cache.insert(index, imgs);
    }
    for pointer in ["/userInput/media", "/userInput/images"] {
        if let Some(items) = step.pointer_mut(pointer).and_then(Value::as_array_mut) {
            for item in items {
                if let Some(obj) = item.as_object_mut() {
                    obj.remove("inlineData");
                    obj.remove("base64Data");
                    obj.remove("data");
                    obj.remove("thumbnail");
                }
            }
        }
    }
}

fn is_active_run_status(status: &str) -> bool {
    matches!(
        status,
        "CASCADE_RUN_STATUS_RUNNING"
            | "CASCADE_RUN_STATUS_BUSY"
            | "CASCADE_RUN_STATUS_WAITING"
            | "CASCADE_RUN_STATUS_CANCELING"
    )
}

fn latest_user_turn_offset(steps: &BTreeMap<usize, Value>) -> usize {
    steps
        .iter()
        .rev()
        .find_map(|(&idx, step)| {
            (step["type"].as_str() == Some("CORTEX_STEP_TYPE_USER_INPUT")
                && describe_system_event_step(step).is_none())
            .then_some(idx)
        })
        .unwrap_or(0)
}

fn build_live_activities_for_turn(
    steps: &BTreeMap<usize, Value>,
    turn_offset: usize,
) -> Vec<LiveActivityEvent> {
    let mut map: BTreeMap<usize, LiveActivityEvent> = BTreeMap::new();
    let mut highest_idx: Option<usize> = None;
    for (&idx, step) in steps.range(turn_offset..) {
        highest_idx = Some(highest_idx.map_or(idx, |prev| prev.max(idx)));
        if let Some(ev) = chat_ops::extract_live_activity_step(idx, step) {
            map.insert(idx, ev);
        }
    }
    if let Some(highest) = highest_idx {
        for (&idx, ev) in map.iter_mut() {
            if idx < highest
                && ev.kind == "thinking"
                && (ev.status == "running" || ev.status == "pending")
            {
                ev.status = "done".into();
                if ev.label == "思考中" {
                    ev.label = "已思考".into();
                }
            }
        }
    }
    map.into_values().collect()
}

fn has_useful_telemetry(telemetry: &StreamTelemetry) -> bool {
    telemetry.context_tokens.is_some()
        || telemetry.context_limit.is_some()
        || telemetry.ttft_ms.is_some()
        || telemetry.decode_tok_per_sec.is_some()
        || telemetry.cache_hit_rate.is_some()
        || !telemetry.token_groups.is_empty()
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_conversation_snapshot(
    cascade_id: &str,
    steps: &BTreeMap<usize, Value>,
    image_cache: &BTreeMap<usize, Vec<HistoryImage>>,
    running: bool,
    approvals: &BTreeMap<u32, PendingApproval>,
    diffs: &BTreeMap<u32, FileDiffItem>,
    telemetry: &StreamTelemetry,
    error: Option<String>,
    workspace_paths: &[String],
) -> ConversationStreamEvent {
    let indexed: Vec<(usize, &Value)> = steps.iter().map(|(&i, v)| (i, v)).collect();
    let mut messages = parse_indexed_steps(&indexed, Some(image_cache), true);

    if running && messages.last().is_some_and(|m| m.role == "you") {
        messages.push(HistoryMessage {
            role: "assistant".into(),
            text: String::new(),
            images: Vec::new(),
            preserve_images: false,
            activities: Vec::new(),
            tool_count: 0,
            segments: Vec::new(),
            step_index: None,
        });
    }

    let turn_offset = latest_user_turn_offset(steps);
    let turn_steps: Vec<Value> = steps.range(turn_offset..).map(|(_, v)| v.clone()).collect();
    let plan_steps = chat_ops::extract_plan_steps(&turn_steps);

    let live_activities = if running {
        build_live_activities_for_turn(steps, turn_offset)
    } else {
        Vec::new()
    };

    let approval_items: Vec<PendingApproval> = if running || !approvals.is_empty() {
        approvals
            .iter()
            .filter(|(idx, _)| (**idx as usize) >= turn_offset)
            .map(|(_, v)| v.clone())
            .collect()
    } else {
        Vec::new()
    };

    ConversationStreamEvent::Snapshot {
        cascade_id: cascade_id.to_owned(),
        running: running || !approval_items.is_empty(),
        messages,
        live_activities,
        plan_steps,
        approvals: approval_items,
        diffs: diffs.values().cloned().collect(),
        telemetry: has_useful_telemetry(telemetry).then(|| telemetry.clone()),
        error,
        workspace_paths: workspace_paths.to_vec(),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_turn_delta(
    cascade_id: &str,
    steps: &BTreeMap<usize, Value>,
    image_cache: &BTreeMap<usize, Vec<HistoryImage>>,
    turn_offset: usize,
    base_index: usize,
    include_turn_images: bool,
    running: bool,
    approvals: &BTreeMap<u32, PendingApproval>,
    diffs_if_changed: Option<Vec<FileDiffItem>>,
    telemetry: &StreamTelemetry,
    error: Option<String>,
) -> ConversationStreamEvent {
    let tail_indexed: Vec<(usize, &Value)> =
        steps.range(turn_offset..).map(|(&i, v)| (i, v)).collect();
    let mut tail_messages =
        parse_indexed_steps(&tail_indexed, Some(image_cache), include_turn_images);

    if running && tail_messages.last().is_some_and(|m| m.role == "you") {
        tail_messages.push(HistoryMessage {
            role: "assistant".into(),
            text: String::new(),
            images: Vec::new(),
            preserve_images: false,
            activities: Vec::new(),
            tool_count: 0,
            segments: Vec::new(),
            step_index: None,
        });
    }

    let turn_steps: Vec<Value> = tail_indexed.iter().map(|(_, v)| (*v).clone()).collect();
    let plan_steps = chat_ops::extract_plan_steps(&turn_steps);

    let live_activities = if running {
        build_live_activities_for_turn(steps, turn_offset)
    } else {
        Vec::new()
    };

    let approval_items: Vec<PendingApproval> = if running || !approvals.is_empty() {
        approvals
            .iter()
            .filter(|(idx, _)| (**idx as usize) >= turn_offset)
            .map(|(_, v)| v.clone())
            .collect()
    } else {
        Vec::new()
    };

    ConversationStreamEvent::TurnDelta {
        cascade_id: cascade_id.to_owned(),
        running: running || !approval_items.is_empty(),
        base_index,
        tail_messages,
        live_activities,
        plan_steps,
        approvals: approval_items,
        diffs: diffs_if_changed,
        telemetry: has_useful_telemetry(telemetry).then(|| telemetry.clone()),
        error,
    }
}

fn count_prefix_messages(
    steps: &BTreeMap<usize, Value>,
    turn_offset: usize,
    image_cache: &BTreeMap<usize, Vec<HistoryImage>>,
) -> usize {
    if turn_offset == 0 {
        return 0;
    }
    let prefix: Vec<(usize, &Value)> = steps.range(..turn_offset).map(|(&i, v)| (i, v)).collect();
    parse_indexed_steps(&prefix, Some(image_cache), false).len()
}

enum ResolvedSlashDispatch {
    AlreadyCompacted,
    StructuredSlash {
        info: Value,
        trailing: String,
        expanded_fallback: Option<String>,
    },
    PlainText(String),
}

async fn resolve_slash_command_dispatch(
    remote: &Remote,
    cascade: &str,
    model: &str,
    input: String,
) -> Result<ResolvedSlashDispatch> {
    let Some((cmd_name, trailing)) = chat_ops::parse_leading_slash_command(&input) else {
        return Ok(ResolvedSlashDispatch::PlainText(input));
    };

    if cmd_name == "compact" && trailing.is_empty() {
        if remote
            .unary("CompactConversation", json!({"cascadeId": cascade}))
            .await
            .is_ok()
        {
            crate::logging::info(&format!(
                "CompactConversation RPC succeeded for {cascade}"
            ));
            return Ok(ResolvedSlashDispatch::AlreadyCompacted);
        }
    }

    let base_config = chat_ops::build_cascade_config(model, None, None, None)?;
    let commands_resp = timeout(
        Duration::from_secs(6),
        remote.unary(
            "GetSlashCommands",
            json!({"cascadeId": cascade, "cascadeConfig": base_config}),
        ),
    )
    .await
    .ok()
    .and_then(Result::ok);

    let matched_entry = commands_resp
        .as_ref()
        .and_then(|resp| {
            resp["commands"]
                .as_array()
                .or_else(|| resp["slashCommands"].as_array())
                .or_else(|| resp.as_array())
        })
        .into_iter()
        .flatten()
        .find(|entry| {
            entry
                .pointer("/info/name")
                .or_else(|| entry.get("name"))
                .and_then(Value::as_str)
                .map(|n| n.trim().trim_start_matches('/').to_ascii_lowercase())
                .as_deref()
                == Some(cmd_name.as_str())
        });

    if cmd_name == "compact" {
        let info = matched_entry
            .and_then(|entry| entry.get("info"))
            .cloned()
            .unwrap_or_else(|| json!({"name": "compact", "type": 1, "icon": "collapse_all"}));
        return Ok(ResolvedSlashDispatch::StructuredSlash {
            info,
            trailing,
            expanded_fallback: None,
        });
    }

    if let Some(entry) = matched_entry {
        let model_text = entry
            .pointer("/info/modelFacingText")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let expanded_fallback = model_text.map(|instruction| {
            if trailing.is_empty() {
                format!("/{cmd_name} {instruction}")
            } else {
                format!("/{cmd_name} {instruction}\n{trailing}")
            }
        });
        if let Some(info) = entry.get("info").cloned() {
            return Ok(ResolvedSlashDispatch::StructuredSlash {
                info,
                trailing,
                expanded_fallback,
            });
        }
        if let Some(expanded) = expanded_fallback {
            return Ok(ResolvedSlashDispatch::PlainText(expanded));
        }
    } else if cmd_name == "swarm" {
        bail!("This language server did not expose the native /swarm skill.");
    }

    Ok(ResolvedSlashDispatch::PlainText(input))
}

async fn send_user_message_with_slash_support(
    remote: &Remote,
    cascade: &str,
    model: &str,
    input: String,
    config: Value,
    opts: &SendOptions,
) -> Result<bool> {
    let resolved = resolve_slash_command_dispatch(remote, cascade, model, input).await?;
    match resolved {
        ResolvedSlashDispatch::AlreadyCompacted => Ok(true),
        ResolvedSlashDispatch::PlainText(text) => {
            chat_ops::send_user_cascade_message_with_fallback(
                remote, cascade, &text, model, config, opts, None, None,
            )
            .await?;
            Ok(false)
        }
        ResolvedSlashDispatch::StructuredSlash {
            info,
            trailing,
            expanded_fallback,
        } => {
            if let Err(err) = chat_ops::send_user_cascade_message_with_fallback(
                remote,
                cascade,
                &trailing,
                model,
                config,
                opts,
                Some(&info),
                Some(&trailing),
            )
            .await
            {
                if let Some(fallback_text) = expanded_fallback {
                    crate::logging::info(&format!(
                        "Structured slashCommand rejected for {cascade} ({err:#}); falling back to expanded command text"
                    ));
                    let fallback_config = chat_ops::build_cascade_config(
                        model,
                        None,
                        opts.response_language.as_deref(),
                        opts.approval_policy.as_deref(),
                    )?;
                    chat_ops::send_user_cascade_message_with_fallback(
                        remote,
                        cascade,
                        &fallback_text,
                        model,
                        fallback_config,
                        opts,
                        None,
                        None,
                    )
                    .await?;
                } else {
                    return Err(err);
                }
            }
            Ok(false)
        }
    }
}

pub async fn dispatch_message(
    remote: &Remote,
    cascade: &str,
    model: &str,
    input: String,
    opts: SendOptions,
) -> Result<()> {
    let cascade = validate_cascade_id(cascade)?;
    let config = chat_ops::build_cascade_config(
        model,
        opts.effort.as_deref(),
        opts.response_language.as_deref(),
        opts.approval_policy.as_deref(),
    )?;
    let _ = chat_ops::build_send_user_message_payload(cascade, &input, config.clone(), &opts)?;

    if remote
        .unary("GetCascadeTrajectorySteps", json!({"cascadeId": cascade}))
        .await
        .is_err()
    {
        let _ = load_trajectory(remote, cascade).await;
    }

    let _ = send_user_message_with_slash_support(remote, cascade, model, input, config, &opts)
        .await?;
    Ok(())
}

async fn fetch_trajectory_steps_map(
    remote: &Remote,
    cascade_id: &str,
    image_cache: &mut BTreeMap<usize, Vec<HistoryImage>>,
) -> Result<BTreeMap<usize, Value>> {
    let mut steps_resp = match remote
        .unary(
            "GetCascadeTrajectorySteps",
            json!({"cascadeId": cascade_id}),
        )
        .await
    {
        Ok(resp) if resp["steps"].as_array().is_some_and(|arr| !arr.is_empty()) => resp,
        first => match load_trajectory(remote, cascade_id).await {
            Ok(()) => {
                remote
                    .unary(
                        "GetCascadeTrajectorySteps",
                        json!({"cascadeId": cascade_id}),
                    )
                    .await?
            }
            Err(_) => first?,
        },
    };
    let mut map = BTreeMap::new();
    if let Some(Value::Array(steps)) = steps_resp.get_mut("steps").map(Value::take) {
        for (idx, mut step) in steps.into_iter().enumerate() {
            strip_and_cache_step_images(idx, &mut step, image_cache);
            map.insert(idx, step);
        }
    }
    Ok(map)
}

struct SubscriptionActiveGuard {
    counter: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    counted: bool,
}

impl SubscriptionActiveGuard {
    fn new(counter: std::sync::Arc<std::sync::atomic::AtomicUsize>) -> Self {
        Self {
            counter,
            counted: false,
        }
    }

    fn set(&mut self, is_running: bool) {
        if is_running && !self.counted {
            self.counter
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.counted = true;
        } else if !is_running && self.counted {
            self.counter
                .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            self.counted = false;
        }
    }
}

impl Drop for SubscriptionActiveGuard {
    fn drop(&mut self) {
        self.set(false);
    }
}

fn collect_effective_diff_roots(
    workspace_paths: &[String],
    extra_roots: &[String],
    effective_project: &str,
) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for path in workspace_paths
        .iter()
        .map(String::as_str)
        .chain(extra_roots.iter().map(String::as_str))
        .chain(std::iter::once(effective_project))
    {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = crate::ssh::normalize_project_path_key(trimmed);
        if !key.is_empty() && seen.insert(key) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

pub async fn subscribe_conversation(
    remote: &Remote,
    cascade_id: String,
    project: String,
    extra_roots: Vec<String>,
    active_streams: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    mut cancel: tokio::sync::watch::Receiver<bool>,
    stream: Channel<ConversationStreamEvent>,
) {
    if *cancel.borrow() || remote.closed() {
        return;
    }
    let Ok(valid_id) = validate_cascade_id(&cascade_id) else {
        return;
    };
    let cascade = valid_id.to_owned();
    let subscriber_id = Uuid::new_v4().to_string();

    let mut steps: BTreeMap<usize, Value> = BTreeMap::new();
    let mut image_cache: BTreeMap<usize, Vec<HistoryImage>> = BTreeMap::new();
    let mut trajectory_id = String::new();
    let mut approvals: BTreeMap<u32, PendingApproval> = BTreeMap::new();
    let mut diffs: BTreeMap<u32, FileDiffItem> = BTreeMap::new();
    let mut telemetry = StreamTelemetry::default();
    let mut running = false;
    let mut active_guard = SubscriptionActiveGuard::new(active_streams);
    let mut last_error: Option<String> = None;
    let mut workspace_paths: Vec<String> = Vec::new();
    let mut effective_project = project;
    let mut turn_started: Option<std::time::Instant> = None;
    let mut first_token_ms: Option<u64> = None;

    let (initial_steps_res, mut meta_res) = tokio::select! {
        biased;
        _ = cancel.changed() => return,
        pair = async {
            tokio::join!(
                fetch_trajectory_steps_map(remote, &cascade, &mut image_cache),
                remote.unary("GetCascadeTrajectory", json!({"cascadeId": &cascade})),
            )
        } => pair,
    };
    if let Ok(initial_steps) = initial_steps_res {
        steps = initial_steps;
    }
    if *cancel.borrow() || remote.closed() {
        return;
    }

    // If this was a cold trajectory loaded from disk inside `fetch_trajectory_steps_map`,
    // retry metadata once when the concurrent `GetCascadeTrajectory` raced before load.
    let meta_incomplete = match &meta_res {
        Ok(meta) => {
            meta["status"].as_str().is_none_or(str::is_empty)
                && string(&meta["trajectoryId"]).is_none()
        }
        Err(_) => true,
    };
    if meta_incomplete && !steps.is_empty() {
        meta_res = tokio::select! {
            biased;
            _ = cancel.changed() => return,
            res = remote.unary("GetCascadeTrajectory", json!({"cascadeId": &cascade})) => res,
        };
    }
    if let Ok(meta) = meta_res {
        let uris = collect_workspace_uris(&meta);
        workspace_paths = uris
            .iter()
            .filter_map(|u| workspace_path_from_uri(u))
            .collect();
        if effective_project.is_empty()
            && let Some(first_ws) = workspace_paths.first()
        {
            effective_project = first_ws.clone();
        }
        if let Some(st) = meta["status"].as_str() {
            running = is_active_run_status(st);
        }
        if let Some(tid) = string(&meta["trajectoryId"]) {
            trajectory_id = tid.to_owned();
        }
    }
    if *cancel.borrow() || remote.closed() {
        return;
    }

    let mut cached_turn_offset = latest_user_turn_offset(&steps);
    let mut cached_prefix_count = count_prefix_messages(&steps, cached_turn_offset, &image_cache);
    let mut sent_images_turn_offset: Option<usize> = Some(cached_turn_offset);

    let init_tail: Vec<Value> = steps
        .range(cached_turn_offset..)
        .map(|(_, v)| v.clone())
        .collect();
    let _ = chat_ops::merge_stream_telemetry_from_steps(
        &mut telemetry,
        &init_tail,
        0,
        None,
        None,
        chat_ops::now_epoch_ms(),
    );

    active_guard.set(running);
    let initial_snap = build_conversation_snapshot(
        &cascade,
        &steps,
        &image_cache,
        running,
        &approvals,
        &diffs,
        &telemetry,
        last_error.clone(),
        &workspace_paths,
    );
    if stream.send(initial_snap).is_err() {
        return;
    }

    let effective_roots =
        collect_effective_diff_roots(&workspace_paths, &extra_roots, &effective_project);

    // Fetch workspace diffs asynchronously AFTER delivering initial chat messages so
    // opening a conversation never stalls on per-file disk/WSL/SSH diff verification.
    let mut initial_diffs_fut: Option<
        std::pin::Pin<Box<dyn std::future::Future<Output = Result<Vec<FileDiffItem>>> + Send + '_>>,
    > = if !effective_roots.is_empty() {
        let c = cascade.clone();
        let roots = effective_roots.clone();
        Some(Box::pin(async move {
            get_diffs_in_roots(remote, &c, &roots).await
        }))
    } else {
        None
    };

    let mut last_delta_emit = Instant::now();
    let mut pending_throttled_delta = false;
    let mut backoff_ms: u64 = 500;

    while !*cancel.borrow() && !remote.closed() {
        let open_res = tokio::select! {
            biased;
            _ = cancel.changed() => break,
            res = async {
                let body = envelope(json!({
                    "conversationId": cascade,
                    "subscriberId": subscriber_id,
                }))?;
                remote.stream("StreamAgentStateUpdates", body).await
            } => res,
        };

        let mut response = match open_res {
            Ok(resp) => resp,
            Err(err) => {
                if *cancel.borrow() || remote.closed() {
                    break;
                }
                let _ = stream.send(ConversationStreamEvent::Reconnecting {
                    cascade_id: cascade.clone(),
                    reason: err.to_string(),
                });
                tokio::select! {
                    biased;
                    _ = cancel.changed() => break,
                    _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                }
                backoff_ms = (backoff_ms * 2).min(10_000);
                continue;
            }
        };

        let stream_opened_at = Instant::now();
        let mut received_data_frame = false;
        let mut buffer = Vec::new();
        loop {
            let timer_dur = if pending_throttled_delta {
                Duration::from_millis(60)
            } else if !running {
                Duration::from_secs(8)
            } else {
                Duration::from_secs(10)
            };

            let next_ev = tokio::select! {
                biased;
                _ = cancel.changed() => None,
                Some(diffs_res) = async {
                    match initial_diffs_fut.as_mut() {
                        Some(fut) => Some(fut.await),
                        None => std::future::pending().await,
                    }
                } => {
                    initial_diffs_fut = None;
                    if let Ok(initial_diffs) = diffs_res {
                        diffs.clear();
                        for (i, item) in initial_diffs.into_iter().enumerate() {
                            diffs.insert(i as u32, item);
                        }
                        if stream
                            .send(ConversationStreamEvent::Diffs {
                                cascade_id: cascade.clone(),
                                diffs: diffs.values().cloned().collect(),
                            })
                            .is_err()
                        {
                            return;
                        }
                    }
                    continue;
                }
                _ = tokio::time::sleep(timer_dur) => Some(Ok(None)),
                res = response.chunk() => Some(res.map(Some)),
            };

            let Some(chunk_or_tick) = next_ev else {
                break;
            };

            let chunk = match chunk_or_tick {
                Ok(Some(Some(bytes))) => bytes,
                Ok(Some(None)) => break,
                Ok(None) => {
                    if pending_throttled_delta {
                        pending_throttled_delta = false;
                        last_delta_emit = Instant::now();
                        let include_imgs = sent_images_turn_offset != Some(cached_turn_offset);
                        sent_images_turn_offset = Some(cached_turn_offset);
                        let delta = build_turn_delta(
                            &cascade,
                            &steps,
                            &image_cache,
                            cached_turn_offset,
                            cached_prefix_count,
                            include_imgs,
                            running,
                            &approvals,
                            None,
                            &telemetry,
                            last_error.clone(),
                        );
                        if stream.send(delta).is_err() {
                            return;
                        }
                        continue;
                    }
                    // Safety reconciliation on quiet streams:
                    // - when idle (!running): catch background task/subagent wakeups (every 8s)
                    // - when active (running): catch dropped final status frames or silent completion (every 10s)
                    let check_res = tokio::select! {
                        biased;
                        _ = cancel.changed() => return,
                        res = remote.unary("GetCascadeTrajectory", json!({"cascadeId": cascade})) => res,
                    };
                    if let Ok(meta) = check_res {
                        let meta_running =
                            meta["status"].as_str().is_some_and(is_active_run_status);
                        let meta_steps = meta["numTotalSteps"]
                            .as_u64()
                            .or_else(|| meta["stepCount"].as_u64())
                            .map(|n| n as usize)
                            .unwrap_or(steps.len());
                        if meta_running != running || meta_steps > steps.len() {
                            let fresh_res = tokio::select! {
                                biased;
                                _ = cancel.changed() => return,
                                res = fetch_trajectory_steps_map(remote, &cascade, &mut image_cache) => res,
                            };
                            if let Ok(fresh) = fresh_res
                                && (fresh != steps || meta_running != running)
                            {
                                let prev_turn = cached_turn_offset;
                                let finished_now = running && !meta_running;
                                steps = fresh;
                                running = meta_running;
                                active_guard.set(running);
                                cached_turn_offset = latest_user_turn_offset(&steps);
                                if cached_turn_offset != prev_turn {
                                    cached_prefix_count = count_prefix_messages(
                                        &steps,
                                        cached_turn_offset,
                                        &image_cache,
                                    );
                                }
                                let next_diffs = if finished_now && !effective_roots.is_empty() {
                                    get_diffs_in_roots(remote, &cascade, &effective_roots)
                                        .await
                                        .ok()
                                } else {
                                    None
                                };
                                let include_imgs =
                                    sent_images_turn_offset != Some(cached_turn_offset);
                                sent_images_turn_offset = Some(cached_turn_offset);
                                let delta = build_turn_delta(
                                    &cascade,
                                    &steps,
                                    &image_cache,
                                    cached_turn_offset,
                                    cached_prefix_count,
                                    include_imgs,
                                    running,
                                    &approvals,
                                    next_diffs,
                                    &telemetry,
                                    last_error.clone(),
                                );
                                if stream.send(delta).is_err() {
                                    return;
                                }
                                // Reopen a fresh stream if LS progressed without pushing on this socket
                                break;
                            }
                        }
                    }
                    continue;
                }
                Err(err) => {
                    if !*cancel.borrow() && !remote.closed() {
                        let _ = stream.send(ConversationStreamEvent::Reconnecting {
                            cascade_id: cascade.clone(),
                            reason: err.to_string(),
                        });
                    }
                    break;
                }
            };

            buffer.extend_from_slice(&chunk);
            let mut consumed = 0;
            let mut stream_ended = false;
            let mut batch_changed = false;
            let mut urgent_emit = false;
            let mut diffs_changed_in_batch = false;
            let mut older_history_mutated = false;

            loop {
                let (size, flag, frame) = match next_frame(&buffer[consumed..]) {
                    Ok(Some(parsed)) => parsed,
                    Ok(None) => break,
                    Err(err) => {
                        crate::logging::info(&format!(
                            "subscribe_conversation frame decode error for {cascade}: {err:#}"
                        ));
                        buffer.clear();
                        consumed = 0;
                        stream_ended = true;
                        break;
                    }
                };
                consumed += size;
                if flag == 2 {
                    stream_ended = true;
                    break;
                }
                received_data_frame = true;
                let update = &frame["update"];
                let trajectory = &update["mainTrajectoryUpdate"];
                if let Some(id) = string(&update["trajectoryId"]) {
                    trajectory_id = id.to_owned();
                }

                if let Some(total_len) = step_index(&trajectory["stepsUpdate"]["totalLength"]) {
                    let total = total_len as usize;
                    if steps
                        .keys()
                        .next_back()
                        .is_some_and(|&max_i| max_i >= total)
                    {
                        steps.retain(|&idx, _| idx < total);
                        image_cache.retain(|&idx, _| idx < total);
                        older_history_mutated = true;
                        batch_changed = true;
                        urgent_emit = true;
                    }
                }

                for (index, raw_step) in update_steps(trajectory) {
                    let mut stripped = raw_step.clone();
                    strip_and_cache_step_images(index, &mut stripped, &mut image_cache);
                    if steps.get(&index) != Some(&stripped) {
                        if index < cached_turn_offset {
                            older_history_mutated = true;
                        }
                        if running
                            && first_token_ms.is_none()
                            && answer(&stripped).is_some()
                            && let Some(started) = turn_started
                        {
                            first_token_ms =
                                Some(started.elapsed().as_millis().min(u64::MAX as u128) as u64);
                        }
                        steps.insert(index, stripped);
                        batch_changed = true;
                    }
                }

                let new_turn_offset = latest_user_turn_offset(&steps);
                if new_turn_offset != cached_turn_offset {
                    cached_turn_offset = new_turn_offset;
                    cached_prefix_count =
                        count_prefix_messages(&steps, cached_turn_offset, &image_cache);
                    urgent_emit = true;
                }

                if update_approvals(
                    &mut approvals,
                    trajectory,
                    &trajectory_id,
                    cached_turn_offset,
                ) {
                    batch_changed = true;
                    urgent_emit = true;
                }
                if update_diffs(&mut diffs, &update["trajectoryFileDiffsUpdate"]) {
                    batch_changed = true;
                    diffs_changed_in_batch = true;
                }

                let prev_running = running;
                let mut transitioned_idle = false;
                if let Some(status) = update["status"].as_str() {
                    let next_running = is_active_run_status(status);
                    if next_running != running {
                        running = next_running;
                        batch_changed = true;
                        urgent_emit = true;
                        if running {
                            last_error = None;
                            turn_started = Some(std::time::Instant::now());
                            first_token_ms = None;
                        } else {
                            transitioned_idle = true;
                        }
                    }
                    if status == "CASCADE_RUN_STATUS_ERROR" {
                        if let Some(err) = error_message(&trajectory["lastStepError"]) {
                            last_error = Some(err.to_owned());
                            batch_changed = true;
                            urgent_emit = true;
                        }
                    } else if status.ends_with("_IDLE") {
                        approvals.clear();
                    }
                }

                let elapsed_ms =
                    turn_started.map(|s| s.elapsed().as_millis().min(u64::MAX as u128) as u64);
                if chat_ops::merge_stream_telemetry(
                    &mut telemetry,
                    update,
                    cached_turn_offset,
                    elapsed_ms,
                    first_token_ms,
                    chat_ops::now_epoch_ms(),
                ) {
                    batch_changed = true;
                }

                if transitioned_idle {
                    let fresh_steps_res = tokio::select! {
                        biased;
                        _ = cancel.changed() => return,
                        res = fetch_trajectory_steps_map(remote, &cascade, &mut image_cache) => res,
                    };
                    if let Ok(fresh_steps) = fresh_steps_res {
                        steps = fresh_steps;
                        let fresh_offset = latest_user_turn_offset(&steps);
                        if fresh_offset != cached_turn_offset {
                            cached_turn_offset = fresh_offset;
                            cached_prefix_count =
                                count_prefix_messages(&steps, cached_turn_offset, &image_cache);
                        }
                    }
                    if !effective_roots.is_empty() {
                        let fresh_diffs_res = tokio::select! {
                            biased;
                            _ = cancel.changed() => return,
                            res = get_diffs_in_roots(remote, &cascade, &effective_roots) => res,
                        };
                        if let Ok(fresh_diffs) = fresh_diffs_res {
                            diffs.clear();
                            for (i, item) in fresh_diffs.into_iter().enumerate() {
                                diffs.insert(i as u32, item);
                            }
                            diffs_changed_in_batch = true;
                        }
                    }
                    let tail_vals: Vec<Value> = steps
                        .range(cached_turn_offset..)
                        .map(|(_, v)| v.clone())
                        .collect();
                    let _ = chat_ops::merge_stream_telemetry_from_steps(
                        &mut telemetry,
                        &tail_vals,
                        0,
                        elapsed_ms,
                        first_token_ms,
                        chat_ops::now_epoch_ms(),
                    );
                    let mut fatal_after_reply: Option<String> = None;
                    for (_, step) in steps.range(cached_turn_offset..) {
                        if answer(step).is_some() {
                            fatal_after_reply = None;
                        } else if let Some(err) = fatal_step_error(step) {
                            fatal_after_reply = Some(err.to_owned());
                        }
                    }
                    if fatal_after_reply.is_some() {
                        last_error = fatal_after_reply;
                    }
                    approvals.clear();
                    turn_started = None;
                    first_token_ms = None;
                    batch_changed = true;
                    urgent_emit = true;
                }

                if prev_running != running {
                    active_guard.set(running);
                }
            }

            if consumed > 0 {
                buffer.drain(..consumed);
            }

            if batch_changed {
                if older_history_mutated {
                    pending_throttled_delta = false;
                    last_delta_emit = Instant::now();
                    sent_images_turn_offset = Some(cached_turn_offset);
                    let snap = build_conversation_snapshot(
                        &cascade,
                        &steps,
                        &image_cache,
                        running,
                        &approvals,
                        &diffs,
                        &telemetry,
                        last_error.clone(),
                        &workspace_paths,
                    );
                    if stream.send(snap).is_err() {
                        return;
                    }
                } else if urgent_emit || last_delta_emit.elapsed() >= Duration::from_millis(60) {
                    pending_throttled_delta = false;
                    last_delta_emit = Instant::now();
                    let include_imgs = sent_images_turn_offset != Some(cached_turn_offset);
                    sent_images_turn_offset = Some(cached_turn_offset);
                    let delta = build_turn_delta(
                        &cascade,
                        &steps,
                        &image_cache,
                        cached_turn_offset,
                        cached_prefix_count,
                        include_imgs,
                        running,
                        &approvals,
                        diffs_changed_in_batch.then(|| diffs.values().cloned().collect()),
                        &telemetry,
                        last_error.clone(),
                    );
                    if stream.send(delta).is_err() {
                        return;
                    }
                } else {
                    pending_throttled_delta = true;
                }
            }

            if stream_ended {
                break;
            }
        }

        if *cancel.borrow() || remote.closed() {
            break;
        }
        if received_data_frame || stream_opened_at.elapsed() >= Duration::from_secs(5) {
            backoff_ms = 500;
        }
        let fresh_res = tokio::select! {
            biased;
            _ = cancel.changed() => break,
            res = fetch_trajectory_steps_map(remote, &cascade, &mut image_cache) => res,
        };
        if let Ok(fresh_steps) = fresh_res
            && fresh_steps != steps
        {
            steps = fresh_steps;
            let prev_offset = cached_turn_offset;
            cached_turn_offset = latest_user_turn_offset(&steps);
            if cached_turn_offset != prev_offset {
                cached_prefix_count =
                    count_prefix_messages(&steps, cached_turn_offset, &image_cache);
            }
            let include_imgs = sent_images_turn_offset != Some(cached_turn_offset);
            sent_images_turn_offset = Some(cached_turn_offset);
            let delta = build_turn_delta(
                &cascade,
                &steps,
                &image_cache,
                cached_turn_offset,
                cached_prefix_count,
                include_imgs,
                running,
                &approvals,
                None,
                &telemetry,
                last_error.clone(),
            );
            if stream.send(delta).is_err() {
                return;
            }
        }
        tokio::select! {
            biased;
            _ = cancel.changed() => break,
            _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
        }
        backoff_ms = (backoff_ms * 2).min(10_000);
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ChatEvent {
    Started {
        #[serde(rename = "cascadeId")]
        cascade_id: String,
    },
    Reply {
        text: String,
    },
    Approvals {
        items: Vec<PendingApproval>,
    },
    Diffs {
        items: Vec<FileDiffItem>,
    },
    Activity {
        items: Vec<LiveActivityEvent>,
    },
    PlanSteps {
        steps: Vec<PlanStepItem>,
    },
    Telemetry {
        telemetry: StreamTelemetry,
    },
    Cancelled,
}

fn publish(replies: &BTreeMap<usize, String>, stream: &Channel<ChatEvent>) -> Result<()> {
    let text = replies
        .values()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join("\n\n");
    if !text.is_empty() {
        stream.send(ChatEvent::Reply { text })?;
    }
    Ok(())
}

pub async fn send(
    remote: &Remote,
    cascade: &str,
    project: &str,
    model: &str,
    input: String,
    stream: Channel<ChatEvent>,
) -> Result<()> {
    send_message(
        remote,
        cascade,
        project,
        model,
        input,
        SendOptions::default(),
        stream,
    )
    .await
}

pub async fn send_message(
    remote: &Remote,
    cascade: &str,
    project: &str,
    model: &str,
    input: String,
    opts: SendOptions,
    stream: Channel<ChatEvent>,
) -> Result<()> {
    let roots = if project.trim().is_empty() {
        Vec::new()
    } else {
        vec![project.to_owned()]
    };
    send_message_in_roots(remote, cascade, &roots, model, input, opts, stream).await
}

pub async fn send_message_in_roots(
    remote: &Remote,
    cascade: &str,
    roots: &[String],
    model: &str,
    input: String,
    opts: SendOptions,
    stream: Channel<ChatEvent>,
) -> Result<()> {
    let cascade = validate_cascade_id(cascade)?;
    let config = chat_ops::build_cascade_config(
        model,
        opts.effort.as_deref(),
        opts.response_language.as_deref(),
        opts.approval_policy.as_deref(),
    )?;
    // Validate input and image attachments before opening the stream.
    let _ = chat_ops::build_send_user_message_payload(cascade, &input, config.clone(), &opts)?;

    let prior = match remote
        .unary("GetCascadeTrajectorySteps", json!({"cascadeId": cascade}))
        .await
    {
        Ok(resp) => resp,
        Err(first_err) => {
            if load_trajectory(remote, cascade).await.is_ok() {
                remote
                    .unary("GetCascadeTrajectorySteps", json!({"cascadeId": cascade}))
                    .await?
            } else {
                return Err(first_err);
            }
        }
    };
    let offset = prior["steps"].as_array().map_or(0, Vec::len);
    let response = remote
        .stream(
            "StreamAgentStateUpdates",
            envelope(json!({
                "conversationId": cascade,
                "subscriberId": Uuid::new_v4().to_string(),
            }))?,
        )
        .await?;
    if send_user_message_with_slash_support(remote, cascade, model, input, config, &opts).await? {
        return Ok(());
    }

    let turn = receive_turn(remote, cascade, roots, response, offset, &stream).await;
    let cleared = stream.send(ChatEvent::Approvals { items: Vec::new() });
    let cancelled = turn?;
    cleared?;
    if cancelled {
        stream.send(ChatEvent::Cancelled)?;
    }
    Ok(())
}

async fn receive_turn(
    remote: &Remote,
    cascade: &str,
    roots: &[String],
    mut response: reqwest::Response,
    offset: usize,
    stream: &Channel<ChatEvent>,
) -> Result<bool> {
    let mut buffer = Vec::new();
    let mut replies = BTreeMap::new();
    let mut approvals = BTreeMap::new();
    let mut diffs = BTreeMap::new();
    let mut activities = BTreeMap::new();
    let mut plan_steps: Vec<PlanStepItem> = Vec::new();
    let mut telemetry = StreamTelemetry::default();
    let turn_started = Instant::now();
    let mut first_token_ms: Option<u64> = None;
    let mut trajectory_id = String::new();
    let mut busy = false;
    let mut cancelled = false;
    loop {
        let chunk = if approvals.is_empty() {
            timeout(Duration::from_secs(150), response.chunk())
                .await
                .context("Timed out waiting for agent updates")??
        } else {
            response.chunk().await?
        };
        let Some(chunk) = chunk else {
            bail!("The chat stream disconnected.");
        };
        buffer.extend_from_slice(&chunk);
        let mut consumed = 0;
        while let Some((size, flag, frame)) = next_frame(&buffer[consumed..])? {
            consumed += size;
            if flag == 2 {
                if let Some(error) = frame["error"]["message"].as_str() {
                    bail!("{error}");
                }
                bail!("The chat stream ended before the agent finished.");
            }
            let update = &frame["update"];
            let trajectory = &update["mainTrajectoryUpdate"];
            if let Some(id) = string(&update["trajectoryId"]) {
                trajectory_id = id.to_owned();
            }
            if update_approvals(&mut approvals, trajectory, &trajectory_id, offset) {
                stream.send(ChatEvent::Approvals {
                    items: approvals.values().cloned().collect(),
                })?;
            }
            if update_diffs(&mut diffs, &update["trajectoryFileDiffsUpdate"]) {
                stream.send(ChatEvent::Diffs {
                    items: diffs.values().cloned().collect(),
                })?;
            }
            if chat_ops::update_live_activities(&mut activities, trajectory, offset) {
                stream.send(ChatEvent::Activity {
                    items: activities.values().cloned().collect(),
                })?;
            }
            if let Some(next_steps) = chat_ops::extract_plan_steps_from_update(trajectory, offset)
                && next_steps != plan_steps
            {
                plan_steps = next_steps;
                stream.send(ChatEvent::PlanSteps {
                    steps: plan_steps.clone(),
                })?;
            }
            cancelled |= cancellation_detected(update, offset);
            let mut changed = false;
            for (index, step) in update_steps(trajectory).filter(|(index, _)| *index >= offset) {
                if !cancelled && let Some(error) = fatal_step_error(step) {
                    bail!("{error}");
                }
                if let Some(text) = answer(step)
                    && !replies.get(&index).is_some_and(|previous| previous == text)
                {
                    if first_token_ms.is_none() {
                        first_token_ms =
                            Some(turn_started.elapsed().as_millis().min(u64::MAX as u128) as u64);
                    }
                    replies.insert(index, text.to_owned());
                    changed = true;
                }
            }
            let elapsed_ms = Some(turn_started.elapsed().as_millis().min(u64::MAX as u128) as u64);
            let now_ms = chat_ops::now_epoch_ms();
            if chat_ops::merge_stream_telemetry(
                &mut telemetry,
                update,
                offset,
                elapsed_ms,
                first_token_ms,
                now_ms,
            ) {
                stream.send(ChatEvent::Telemetry {
                    telemetry: telemetry.clone(),
                })?;
            }
            if changed {
                publish(&replies, stream)?;
            }
            if let Some(status) = update["status"].as_str() {
                if matches!(
                    status,
                    "CASCADE_RUN_STATUS_RUNNING" | "CASCADE_RUN_STATUS_BUSY"
                ) {
                    busy = true;
                }
                let run_errored = status == "CASCADE_RUN_STATUS_ERROR";
                if (status.ends_with("_IDLE") || run_errored)
                    && (busy || cancelled || run_errored || !replies.is_empty())
                {
                    if !roots.is_empty()
                        && let Ok(items) = get_diffs_in_roots(remote, cascade, roots).await
                        && !items.iter().eq(diffs.values())
                    {
                        stream.send(ChatEvent::Diffs { items })?;
                    }
                    if cancelled {
                        return Ok(true);
                    }
                    let last_step_err =
                        error_message(&trajectory["lastStepError"]).map(str::to_owned);
                    if run_errored && let Some(error) = last_step_err.as_deref() {
                        bail!("{error}");
                    }
                    let result = remote
                        .unary("GetCascadeTrajectorySteps", json!({"cascadeId": cascade}))
                        .await?;
                    let final_steps = result["steps"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                    let turn_slice = &final_steps[offset.min(final_steps.len())..];
                    if turn_slice.iter().any(cancelled_step) {
                        return Ok(true);
                    }
                    let final_plan = chat_ops::extract_plan_steps(turn_slice);
                    if !final_plan.is_empty() && final_plan != plan_steps {
                        plan_steps = final_plan;
                        stream.send(ChatEvent::PlanSteps {
                            steps: plan_steps.clone(),
                        })?;
                    }
                    if !activities.is_empty() {
                        let mut settled_changed = false;
                        for ev in activities.values_mut() {
                            if ev.status == "running" || ev.status == "pending" {
                                ev.status = "done".into();
                                if ev.kind == "thinking" && ev.label == "思考中" {
                                    ev.label = "已思考".into();
                                }
                                settled_changed = true;
                            }
                        }
                        if settled_changed {
                            stream.send(ChatEvent::Activity {
                                items: activities.values().cloned().collect(),
                            })?;
                        }
                    }
                    let final_elapsed_ms =
                        Some(turn_started.elapsed().as_millis().min(u64::MAX as u128) as u64);
                    if chat_ops::merge_stream_telemetry_from_steps(
                        &mut telemetry,
                        final_steps,
                        offset,
                        final_elapsed_ms,
                        first_token_ms,
                        chat_ops::now_epoch_ms(),
                    ) {
                        stream.send(ChatEvent::Telemetry {
                            telemetry: telemetry.clone(),
                        })?;
                    }
                    let mut fatal_err: Option<(usize, String)> = None;
                    let mut last_reply_idx: Option<usize> = None;
                    for (index, step) in final_steps.iter().enumerate().skip(offset) {
                        if let Some(error) = fatal_step_error(step) {
                            fatal_err = Some((index, error.to_owned()));
                        }
                        if let Some(text) = answer(step) {
                            replies.insert(index, text.to_owned());
                            last_reply_idx = Some(index);
                        }
                    }
                    publish(&replies, stream)?;
                    if let Some((err_idx, error)) = fatal_err
                        && (replies.is_empty() || last_reply_idx.is_none_or(|idx| err_idx > idx))
                    {
                        bail!("{error}");
                    }
                    if run_errored {
                        let fallback = turn_slice
                            .iter()
                            .rev()
                            .find_map(step_error)
                            .unwrap_or("The agent stopped with an error.");
                        bail!("{fallback}");
                    }
                    if replies.is_empty() {
                        if let Some(error) = last_step_err {
                            bail!("{error}");
                        }
                        if let Some(error) = turn_slice.iter().rev().find_map(step_error) {
                            bail!("{error}");
                        }
                        bail!("The agent stopped without returning a text reply.");
                    }
                    return Ok(false);
                }
            }
        }
        buffer.drain(..consumed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streams_fragmented_connect_envelopes() {
        let value = json!({"answer": "hello"});
        let bytes = envelope(value.clone()).unwrap();
        assert!(next_frame(&bytes[..6]).unwrap().is_none());
        assert_eq!(next_frame(&bytes).unwrap(), Some((bytes.len(), 0, value)));
        assert!(next_frame(&[0, 255, 255, 255, 255]).is_err());
    }

    #[test]
    fn encodes_remote_project_path_not_local_host() {
        assert_eq!(
            workspace_uri("/tmp/my project#1").unwrap(),
            "file:///tmp/my%20project%231"
        );
        assert_eq!(
            workspace_uri("/tmp/100%20").unwrap(),
            "file:///tmp/100%2520"
        );
        assert!(workspace_uri("~/project").is_err());
    }

    #[test]
    fn encodes_windows_drive_paths_and_normalizes_uri_case() {
        assert_eq!(
            workspace_uri(r"D:\code\antigravity-desktop").unwrap(),
            "file:///D:/code/antigravity-desktop"
        );
        assert_eq!(
            workspace_uri("d:/my project#1/sub/../a").unwrap(),
            "file:///D:/my%20project%231/a"
        );
        assert_eq!(workspace_uri(r"C:\").unwrap(), "file:///C:/");
        assert!(workspace_uri("D:relative").is_err());

        assert_eq!(
            workspace_path_from_uri("file:///d%3A/code/antigravity-desktop").as_deref(),
            Some("D:/code/antigravity-desktop")
        );
        assert_eq!(
            workspace_path_from_uri("file:///D:/").as_deref(),
            Some("D:/")
        );
        assert_eq!(
            normalize_uri_key("file:///d%3A/code/antigravity-desktop/"),
            normalize_uri_key("file:///D:/code/antigravity-desktop")
        );
    }

    #[test]
    fn resolves_parent_segments_without_escaping_root() {
        assert_eq!(
            workspace_uri("/tmp/sub//.././my project").unwrap(),
            "file:///tmp/my%20project"
        );
        assert_eq!(workspace_uri("/../tmp/../..").unwrap(), "file:///");
    }

    #[test]
    fn start_cascade_workspace_uris_allows_empty_and_validates_non_empty_paths() {
        assert_eq!(start_cascade_workspace_uris("").unwrap(), Vec::<String>::new());
        assert_eq!(
            start_cascade_workspace_uris("   \t ").unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            start_cascade_payload("").unwrap(),
            json!({
                "source": "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
                "workspaceUris": []
            })
        );
        assert_eq!(
            start_cascade_workspace_uris(" /tmp/my project ").unwrap(),
            vec!["file:///tmp/my%20project"]
        );
        assert_eq!(
            start_cascade_workspace_uris(r"D:\code\app").unwrap(),
            vec!["file:///D:/code/app"]
        );
        assert!(start_cascade_workspace_uris("relative/path").is_err());
        assert!(start_cascade_workspace_uris("~/project").is_err());
        assert!(start_cascade_workspace_uris("/tmp/bad\0path").is_err());
    }

    #[test]
    fn validate_dispatch_project_allows_empty_standalone_and_enforces_configured_projects() {
        let configured = vec!["/home/dev/app".to_owned()];
        // Standalone project-less new chats succeed even with zero configured projects.
        assert_eq!(validate_dispatch_project(None, None, "").unwrap(), "");
        assert_eq!(validate_dispatch_project(Some(&[]), None, "   ").unwrap(), "");
        assert_eq!(
            validate_dispatch_project(Some(&configured), None, "").unwrap(),
            ""
        );
        // Configured projects succeed (and trim outer whitespace).
        assert_eq!(
            validate_dispatch_project(Some(&configured), None, " /home/dev/app ").unwrap(),
            "/home/dev/app"
        );
        // Unregistered non-empty projects remain blocked for new chats.
        assert!(validate_dispatch_project(None, None, "/home/dev/other").is_err());
        assert!(validate_dispatch_project(Some(&configured), None, "/home/dev/other").is_err());
        // Existing cascades can continue regardless of whether the project is configured.
        assert_eq!(
            validate_dispatch_project(None, Some("cid-123"), "/home/dev/other").unwrap(),
            "/home/dev/other"
        );
        assert_eq!(
            validate_dispatch_project(None, Some("cid-123"), "").unwrap(),
            ""
        );
    }

    #[test]
    fn uses_only_enabled_models_from_the_cascade_catalog() {
        let status = json!({"userStatus": {"cascadeModelConfigData": {
            "clientModelConfigs": [
                {"label": "Available", "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M1"}},
                {"label": "Unavailable", "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M2"}, "disabled": true}
            ],
            "battleModeModelConfigs": [{"label": "Other", "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M3"}}]
        }}});
        assert_eq!(
            models(&status),
            [Model {
                id: "MODEL_PLACEHOLDER_M1".into(),
                label: "Available".into()
            }]
        );
        assert!(catalog_ready(&status));
        assert!(!catalog_ready(&json!({
            "userStatus": {"cascadeModelConfigData": {"errorMessage": "You are not logged into Antigravity."}}
        })));
    }

    #[test]
    fn extracts_approvals_from_waiting_snapshots_and_step_deltas() {
        let cases = [
            (
                "runCommand",
                json!({"requestedInteraction": {"runCommand": {}}, "runCommand": {
                    "proposedCommandLine": "echo example", "commandLine": "echo other", "cwd": "/project"
                }}),
                Some("/project"),
                Some("echo example"),
                None,
                false,
            ),
            (
                "filePermission",
                json!({"requestedInteraction": {"filePermission": {"absolutePathUri": "file:///example"}}}),
                Some("file:///example"),
                None,
                Some("file:///example"),
                true,
            ),
            (
                "permission",
                json!({"requestedInteraction": {"permission": {"resource": {"target": "/example"}}}}),
                Some("/example"),
                None,
                None,
                true,
            ),
            (
                "mcp",
                json!({"requestedInteraction": {"mcp": {}}, "mcpTool": {"toolCall": {"name": "read_example"}}}),
                Some("read_example"),
                None,
                None,
                false,
            ),
        ];
        for (variant, mut step, detail, command_line, path_uri, supports_scope) in cases {
            let mut approvals = BTreeMap::new();
            let snapshot = json!({"waitingSteps": [{"stepIndex": 2, "step": step}]});
            assert!(update_approvals(&mut approvals, &snapshot, "trajectory", 2));
            assert!(!update_approvals(
                &mut approvals,
                &snapshot,
                "trajectory",
                2
            ));
            assert_eq!(
                approvals.get(&2),
                Some(&PendingApproval {
                    trajectory_id: "trajectory".into(),
                    step_index: 2,
                    variant: variant.into(),
                    title: format!("approval.{variant}"),
                    detail: detail.map(str::to_owned),
                    command_line: command_line.map(str::to_owned),
                    path_uri: path_uri.map(str::to_owned),
                    supports_scope,
                    questions: None,
                    permission_action: None,
                    shell_name: None,
                    mcp_server: None,
                    mcp_tool: (variant == "mcp").then(|| "read_example".to_owned()),
                    target_url: None,
                })
            );
            let from_snapshot = approvals.clone();
            let empty = json!({"waitingSteps": []});
            assert!(update_approvals(&mut approvals, &empty, "trajectory", 2));
            assert!(approvals.is_empty());

            step["status"] = json!(WAITING);
            let delta = json!({"stepsUpdate": {"indices": ["2"], "steps": [step]}});
            assert!(!update_approvals(&mut approvals, &delta, "trajectory", 3));
            assert!(update_approvals(&mut approvals, &delta, "trajectory", 2));
            assert_eq!(approvals, from_snapshot);
            assert!(!update_approvals(
                &mut approvals,
                &json!({}),
                "trajectory",
                2
            ));

            step["status"] = json!("CORTEX_STEP_STATUS_DONE");
            let done = json!({"stepsUpdate": {"indices": [2], "steps": [step]}});
            assert!(update_approvals(&mut approvals, &done, "trajectory", 2));
            assert!(approvals.is_empty());
        }
    }

    #[test]
    fn ignores_missing_or_invalid_approval_details() {
        let mut approvals = BTreeMap::new();
        let empty = json!({
            "waitingSteps": [
                {"stepIndex": 0, "step": {"requestedInteraction": {}}},
                {"stepIndex": 1, "step": {"requestedInteraction": {"unknown": {}}}},
                {"stepIndex": 2, "step": {"requestedInteraction": {"mcp": {}, "runCommand": {}}}},
                {"stepIndex": 3, "step": {"requestedInteraction": {"mcp": null}}},
                {"stepIndex": -1, "step": {"requestedInteraction": {"mcp": {}}}}
            ]
        });
        assert!(!update_approvals(&mut approvals, &empty, "trajectory", 0));
        assert!(approvals.is_empty());
    }

    #[test]
    fn builds_variant_specific_approval_responses() {
        let cases = [
            (
                "runCommand",
                json!({"confirm": true, "proposedCommandLine": "echo original", "submittedCommandLine": "echo edited"}),
                json!({"confirm": true, "proposedCommandLine": "echo original", "submittedCommandLine": "echo edited"}),
            ),
            (
                "filePermission",
                json!({"confirm": true, "pathUri": "file:///example", "scope": "PERMISSION_SCOPE_ONCE"}),
                json!({"allow": true, "absolutePathUri": "file:///example", "scope": "PERMISSION_SCOPE_ONCE"}),
            ),
            (
                "permission",
                json!({"confirm": false, "scope": "PERMISSION_SCOPE_CONVERSATION"}),
                json!({"allow": false, "scope": "PERMISSION_SCOPE_CONVERSATION"}),
            ),
            ("mcp", json!({"confirm": false}), json!({"confirm": false})),
            (
                "approvalInteraction",
                json!({"confirm": true}),
                json!({"confirm": true}),
            ),
            (
                "askQuestion",
                json!({
                    "confirm": true,
                    "responses": [{
                        "question": "新版本号定为多少？",
                        "options": [{"id": "opt_0", "text": "0.4.0"}],
                        "isMultiSelect": false,
                        "selectedOptionIds": ["opt_0"],
                        "writeInResponse": "",
                        "skipped": false
                    }]
                }),
                json!({
                    "cancelled": false,
                    "responses": [{
                        "question": "新版本号定为多少？",
                        "options": [{"id": "opt_0", "text": "0.4.0"}],
                        "isMultiSelect": false,
                        "selectedOptionIds": ["opt_0"],
                        "writeInResponse": "",
                        "skipped": false
                    }]
                }),
            ),
            (
                "askQuestion",
                json!({"confirm": false}),
                json!({"cancelled": true}),
            ),
        ];
        for (variant, mut response, expected) in cases {
            response["variant"] = json!(variant);
            response["trajectoryId"] = json!("trajectory");
            response["stepIndex"] = json!(0);
            let mut body = json!({
                "cascadeId": "cascade",
                "interaction": {"trajectoryId": "trajectory", "stepIndex": 0}
            });
            body["interaction"][variant] = expected;
            assert_eq!(
                approval_payload("cascade", serde_json::from_value(response).unwrap()).unwrap(),
                body
            );
        }
    }

    #[test]
    fn parses_ask_question_entries_from_spec_and_step_fallback() {
        let step = json!({
            "requestedInteraction": {
                "askQuestion": {
                    "questions": [
                        {
                            "question": "新版本号定为多少？",
                            "isMultiSelect": false,
                            "options": [
                                {"id": "opt_0", "text": "0.3.13"},
                                {"id": "opt_1", "text": "0.4.0"}
                            ]
                        },
                        {
                            "question": "需要执行哪些发布动作？",
                            "isMultiSelect": true,
                            "options": [
                                {"id": "tag", "text": "推送标签"},
                                {"id": "draft", "text": "草稿构建"}
                            ]
                        }
                    ]
                }
            },
            "metadata": {"toolSummary": "请确认发布配置"}
        });
        let approval = pending_approval("traj-ask", 7, &step).expect("askQuestion approval");
        assert_eq!(approval.variant, "askQuestion");
        assert_eq!(approval.detail.as_deref(), Some("请确认发布配置"));
        let questions = approval.questions.expect("parsed questions");
        assert_eq!(questions.len(), 2);
        assert_eq!(questions[0].question, "新版本号定为多少？");
        assert!(!questions[0].is_multi_select);
        assert_eq!(questions[0].options[1].id, "opt_1");
        assert_eq!(questions[0].options[1].text, "0.4.0");
        assert!(questions[1].is_multi_select);

        let fallback_step = json!({
            "requestedInteraction": {"askQuestion": {}},
            "askQuestion": {
                "questions": [
                    {
                        "question": "继续吗？",
                        "options": [{"id": "yes", "text": "继续"}]
                    }
                ]
            }
        });
        let fallback = pending_approval("traj-ask", 8, &fallback_step).expect("fallback approval");
        assert_eq!(fallback.questions.as_ref().map(Vec::len), Some(1));
    }

    #[test]
    fn rejects_unsupported_or_incomplete_approval_responses() {
        for (variant, trajectory, scope) in [
            ("filePermission", "trajectory", None),
            ("permission", "trajectory", Some("NOT_A_SCOPE")),
            ("codeAction", "trajectory", None),
            ("mcp", "", None),
        ] {
            let response = serde_json::from_value(json!({
                "variant": variant, "trajectoryId": trajectory, "stepIndex": 0,
                "confirm": false, "scope": scope
            }))
            .unwrap();
            assert!(approval_payload("cascade", response).is_err());
        }
    }

    #[test]
    fn extracts_indexed_file_diffs_and_removes_noops() {
        let mut diffs = BTreeMap::new();
        let delta = json!({
            "indices": [0, "1", 2, -1],
            "trajectoryFileDiffs": [
                {"uri": "file:///my%20file", "originalContent": "keep\nold\nend\n",
                 "modifiedContent": "keep\nnew\nextra\nend\n"},
                {"uri": "file:///noop", "isNoop": true},
                {"uri": "file:///created", "modifiedContent": "new"},
                {"uri": "file:///invalid"}
            ],
            "totalLength": 3
        });
        assert!(update_diffs(&mut diffs, &delta));
        assert!(!update_diffs(&mut diffs, &delta));
        assert_eq!(diffs.keys().copied().collect::<Vec<_>>(), [0, 2]);
        assert_eq!(
            diffs[&0],
            FileDiffItem {
                uri: "file:///my%20file".into(),
                path: "/my file".into(),
                original_content: "keep\nold\nend\n".into(),
                modified_content: "keep\nnew\nextra\nend\n".into(),
                additions: 2,
                deletions: 1,
            }
        );
        assert_eq!((diffs[&2].additions, diffs[&2].deletions), (1, 0));
        assert!(update_diffs(
            &mut diffs,
            &json!({
                "indices": [0],
                "trajectoryFileDiffs": [{"uri": "file:///my%20file", "isNoop": true}]
            })
        ));
        assert!(update_diffs(&mut diffs, &json!({"totalLength": 0})));
        assert!(diffs.is_empty());
        assert!(!update_diffs(&mut diffs, &json!({})));
    }

    #[test]
    fn omits_agent_diffs_that_no_longer_match_the_workspace() {
        let diff = file_diff(&json!({
            "uri": "file:///fixture.txt",
            "originalContent": "previous agent turn\n",
            "modifiedContent": "new agent turn\n",
        }))
        .unwrap();
        assert!(diff.matches_workspace(Ok("new agent turn\n")));
        assert!(!diff.matches_workspace(Ok("workspace baseline\n")));
        let missing = anyhow::anyhow!("missingEntry");
        assert!(!diff.matches_workspace(Err(&missing)));
        let unavailable = anyhow::anyhow!("Timed out");
        assert!(diff.matches_workspace(Err(&unavailable)));

        let deletion = FileDiffItem {
            modified_content: String::new(),
            ..diff
        };
        assert!(deletion.matches_workspace(Err(&missing)));
        assert!(!deletion.matches_workspace(Ok("workspace baseline\n")));
    }

    #[tokio::test]
    async fn undo_agent_edit_preserves_user_edits_in_git_worktree() {
        use base64::{Engine, engine::general_purpose::STANDARD};
        use tokio::{
            io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };

        let root = std::env::temp_dir().join(format!("agd-undo-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .current_dir(&root)
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            String::from_utf8(output.stdout).unwrap()
        };
        let baseline = "user original\nagent original\n";
        let user_edit = "user uncommitted\nagent original\n";
        let agent_edit = "user uncommitted\nagent changed\n";
        let later_edit = "user uncommitted\nuser edited agent line\n";
        let file = root.join("fixture.txt");
        git(&["init", "-q"]);
        std::fs::write(&file, baseline).unwrap();
        git(&["add", "fixture.txt"]);
        git(&[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "baseline",
        ]);
        std::fs::write(&file, user_edit).unwrap();
        std::fs::write(&file, agent_edit).unwrap();

        let project = root.to_str().unwrap();
        let uri = workspace_uri(file.to_str().unwrap()).unwrap();
        let diff = json!({"uri": uri, "originalContent": user_edit, "modifiedContent": agent_edit});
        let reviewed = || vec![serde_json::from_value(diff.clone()).unwrap()];
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let remote = Remote::for_test_rpc(format!("http://{}", listener.local_addr().unwrap()));
        let rpc_file = file.clone();
        let snapshot = diff.clone();
        let server = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(&mut socket);
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                let request = line.split_whitespace().nth(1).unwrap().to_owned();
                let mut len = 0;
                loop {
                    line.clear();
                    reader.read_line(&mut line).await.unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    let (name, value) = line.split_once(':').unwrap();
                    if name.eq_ignore_ascii_case("content-length") {
                        len = value.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; len];
                reader.read_exact(&mut body).await.unwrap();
                let payload: Value = serde_json::from_slice(&body).unwrap();
                let reply = match request.rsplit('/').next().unwrap() {
                    "GetTrajectoryFileDiffs" => {
                        assert_eq!(payload, json!({"conversationId": "cascade"}));
                        json!({"diffs": [snapshot]})
                    }
                    "ReadDir" => json!({"entries": [
                        {"uri": snapshot["uri"], "fileType": "FILE_TYPE_FILE"}
                    ]}),
                    "StatUri" => json!({
                        "fileType": "FILE_TYPE_FILE",
                        "size": std::fs::metadata(&rpc_file).unwrap().len()
                    }),
                    "ReadFile" => json!({
                        "content": STANDARD.encode(std::fs::read(&rpc_file).unwrap())
                    }),
                    "WriteFile" => {
                        assert_eq!(payload["uri"], snapshot["uri"]);
                        let content = STANDARD
                            .decode(payload["content"].as_str().unwrap())
                            .unwrap();
                        std::fs::write(&rpc_file, content).unwrap();
                        json!({})
                    }
                    other => panic!("unexpected RPC: {other}"),
                };
                let body = reply.to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });

        discard_diff(&remote, "cascade", project, reviewed())
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), user_edit);
        let remaining = git(&["diff", "--", "fixture.txt"]);
        assert!(remaining.contains("+user uncommitted"));
        assert!(!remaining.contains("agent changed"));
        assert!(git(&["diff", "--cached"]).is_empty());

        std::fs::write(&file, later_edit).unwrap();
        let error = discard_diff(&remote, "cascade", project, reviewed())
            .await
            .unwrap_err();
        assert!(error.to_string().contains("在 agent 编辑后又有更改"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), later_edit);
        assert!(!server.is_finished());
        server.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn undo_rejects_git_preview_before_any_rpc() {
        let remote = Remote::for_test_rpc("http://127.0.0.1:0".into());
        let preview = ReviewedDiff {
            uri: "git://working/fixture.txt".into(),
            original_content: "user original".into(),
            modified_content: "user edit".into(),
        };
        let error = discard_diff(&remote, "cascade", "/project", vec![preview])
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "只能撤销工作区文件中的 agent 更改。");
    }

    #[test]
    fn counts_diff_lines_using_an_ordered_match() {
        for (old, new, expected) in [
            ("", "", (0, 0)),
            ("last line", "", (0, 1)),
            ("line", "line\n", (1, 1)),
            ("a\nb\na\n", "b\na\nb\n", (1, 1)),
            ("a\nb\nc\nd\n", "b\nc\nd\na\n", (1, 1)),
            ("x\na\nb\ny\n", "z\nb\na\nw\n", (3, 3)),
        ] {
            assert_eq!(line_changes(old, new), expected);
        }
    }

    #[test]
    fn detects_stream_cancellation_only_for_current_turn_steps() {
        assert!(cancellation_detected(
            &json!({"status": "CASCADE_RUN_STATUS_CANCELING"}),
            2
        ));
        for status in [
            "CORTEX_STEP_STATUS_CANCELED",
            "CORTEX_STEP_STATUS_INTERRUPTED",
        ] {
            let update = json!({
                "status": "CASCADE_RUN_STATUS_IDLE",
                "mainTrajectoryUpdate": {"stepsUpdate": {"indices": [2], "steps": [{"status": status}]}}
            });
            assert!(cancellation_detected(&update, 2));
            assert!(!cancellation_detected(&update, 3));
        }
        assert!(!cancellation_detected(
            &json!({"status": "CASCADE_RUN_STATUS_IDLE"}),
            0
        ));
        assert!(!cancellation_detected(&json!({}), 0));
    }

    #[test]
    fn round_trips_workspace_uri_and_path() {
        let path = "/tmp/my project#1/100%20";
        let uri = workspace_uri(path).unwrap();
        assert_eq!(workspace_path_from_uri(&uri).as_deref(), Some(path));
        assert_eq!(workspace_path_from_uri("https://example.com/a"), None);
    }

    #[test]
    fn parses_and_filters_conversation_summaries() {
        let response = json!({
            "trajectorySummaries": {
                "older": {
                    "summary": "Fix auth race",
                    "stepCount": 4,
                    "status": "CASCADE_RUN_STATUS_IDLE",
                    "createdTime": "2026-12-14T10:00:00Z",
                    "lastModifiedTime": "2026-12-14T11:00:00Z",
                    "workspaces": [{"workspaceFolderAbsoluteUri": "file:///home/dev/my%20app"}]
                },
                "newer": {
                    "summary": "Auto title",
                    "annotations": {"title": "Custom title", "pinned": true},
                    "stepCount": 2,
                    "status": "CASCADE_RUN_STATUS_RUNNING",
                    "createdTime": "2026-12-14T12:00:00Z",
                    "workspaces": [{"workspaceFolderAbsoluteUri": "file:///home/dev/my%20app/"}]
                },
                "subagent": {
                    "summary": "Worker",
                    "trajectoryMetadata": {
                        "parentConversationId": "newer",
                        "workspaceUris": ["file:///home/dev/my%20app"]
                    }
                },
                "other-project": {
                    "summary": "Other repo",
                    "lastModifiedTime": "2026-12-14T13:00:00Z",
                    "workspaces": [{"workspaceFolderAbsoluteUri": "file:///home/dev/other"}]
                }
            }
        });

        let all = parse_conversations(&response, None);
        assert_eq!(
            all.iter()
                .map(|c| c.cascade_id.as_str())
                .collect::<Vec<_>>(),
            ["newer", "other-project", "older"]
        );
        assert_eq!(all[0].title, "Custom title");
        assert_eq!(all[0].status, "running");
        assert_eq!(all[0].workspace_paths, ["/home/dev/my app"]);

        let filtered = parse_conversations(&response, Some("file:///home/dev/my%20app"));
        assert_eq!(
            filtered
                .iter()
                .map(|c| c.cascade_id.as_str())
                .collect::<Vec<_>>(),
            ["newer", "older"]
        );
    }

    #[test]
    fn parses_history_steps_into_transcript() {
        let steps = vec![
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {"items": [{"text": "Hello "}, {"text": "world"}]}
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                "plannerResponse": {"response": "Part 1"}
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                "plannerResponse": {"response": "Part 2"}
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {"userResponse": "Second turn"}
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
                "errorMessage": {"error": {"userErrorMessage": "Upstream 403"}}
            }),
        ];
        assert_eq!(
            parse_history_steps(&steps),
            vec![
                HistoryMessage {
                    role: "you".into(),
                    text: "Hello world".into(),
                    images: Vec::new(),
                    preserve_images: false,
                    activities: Vec::new(),
                    tool_count: 0,
                    segments: Vec::new(),
                    step_index: Some(0),
                },
                HistoryMessage {
                    role: "assistant".into(),
                    text: "Part 1\n\nPart 2".into(),
                    images: Vec::new(),
                    preserve_images: false,
                    activities: Vec::new(),
                    tool_count: 0,
                    segments: Vec::new(),
                    step_index: Some(2),
                },
                HistoryMessage {
                    role: "you".into(),
                    text: "Second turn".into(),
                    images: Vec::new(),
                    preserve_images: false,
                    activities: Vec::new(),
                    tool_count: 0,
                    segments: Vec::new(),
                    step_index: Some(3),
                },
                HistoryMessage {
                    role: "error".into(),
                    text: "Upstream 403".into(),
                    images: Vec::new(),
                    preserve_images: false,
                    activities: Vec::new(),
                    tool_count: 0,
                    segments: Vec::new(),
                    step_index: Some(4),
                },
            ]
        );

        let img_steps = vec![json!({
            "type": "CORTEX_STEP_TYPE_USER_INPUT",
            "userInput": {
                "items": [{"text": "看下 [Image #1]"}],
                "media": [{
                    "mimeType": "image/png",
                    "inlineData": "iVBORw0KGgo=",
                    "description": "[Image #1] shot.png"
                }]
            }
        })];
        let parsed_img = parse_history_steps(&img_steps);
        assert_eq!(parsed_img.len(), 1);
        assert_eq!(parsed_img[0].images.len(), 1);
        assert_eq!(parsed_img[0].images[0].index, 1);
        assert_eq!(parsed_img[0].images[0].name, "shot.png");
        assert_eq!(
            parsed_img[0].images[0].data_url,
            "data:image/png;base64,iVBORw0KGgo="
        );
    }

    #[test]
    fn separates_intermediate_commentary_and_tools_from_final_reply_and_discovers_projects() {
        let steps = vec![
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {"items": [{"text": "帮我改一下"}]}
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                "plannerResponse": {"response": "我先读取 main.tsx 看看。"}
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_VIEW_FILE",
                "viewFile": {"absolutePathUri": "file:///code/antigravity-desktop/src/main.tsx"}
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_RUN_COMMAND",
                "runCommand": {"commandLine": "npm run build"}
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                "plannerResponse": {"response": "已经改完并通过编译。"}
            }),
        ];
        let msgs = parse_history_steps(&steps);
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[1].role, "assistant");
        assert_eq!(msgs[1].text, "已经改完并通过编译。");
        assert_eq!(msgs[1].tool_count, 2);
        assert_eq!(msgs[1].activities.len(), 3);
        assert_eq!(msgs[1].activities[0].kind, "commentary");
        assert_eq!(msgs[1].activities[1].kind, "tool");
        assert!(msgs[1].activities[1].text.contains("main.tsx"));
        assert!(msgs[1].activities[2].text.contains("npm run build"));

        // Recoverable tool-step error must not trigger fatal_step_error or split history with an error notice
        let recoverable_tool_step = json!({
            "type": "CORTEX_STEP_TYPE_MCP_TOOL",
            "status": "CORTEX_STEP_STATUS_ERROR",
            "mcpToolCall": {"toolName": "fast_apply_edits"},
            "error": {"modelErrorMessage": "Partial edit applied (5/6 file(s) written)"}
        });
        assert!(step_error(&recoverable_tool_step).is_some());
        assert!(fatal_step_error(&recoverable_tool_step).is_none());

        let recovered_steps = vec![
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {"items": [{"text": "改代码"}]}
            }),
            recoverable_tool_step,
            json!({
                "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                "plannerResponse": {"response": "已重试并完成修改。"}
            }),
        ];
        let recovered_msgs = parse_history_steps(&recovered_steps);
        assert_eq!(recovered_msgs.len(), 2);
        assert_eq!(recovered_msgs[1].role, "assistant");
        assert_eq!(recovered_msgs[1].text, "已重试并完成修改。");
        assert_eq!(recovered_msgs[1].tool_count, 1);

        let discovered = parse_discovered_projects(&json!({
            "projects": [
                {
                    "id": "proj-1",
                    "name": "antigravity-desktop",
                    "defaultEnvironment": {"path": "/code/antigravity-desktop"}
                },
                {
                    "id": "proj-2",
                    "workspaceUri": "file:///D:/code/agy-max"
                }
            ]
        }));
        assert_eq!(discovered.len(), 2);
        assert_eq!(discovered[0].id, "proj-1");
        assert_eq!(discovered[0].path, "/code/antigravity-desktop");
        assert_eq!(discovered[1].id, "proj-2");
        assert_eq!(discovered[1].path, "D:/code/agy-max");
    }

    #[test]
    fn parses_product_conversation_service_and_merges_with_trajectories() {
        let product = json!({
            "conversations": [
                {
                    "id": "conv-1",
                    "metadata": {"createTime": "2026-12-14T10:00:00Z"},
                    "annotations": {"title": "检查C盘D盘占用", "pinned": true},
                    "state": {"summary": "Disk check", "runState": "RUN_STATE_IDLE", "updateTime": "2026-12-15T04:00:00Z"}
                },
                {
                    "id": "conv-2",
                    "metadata": {"createTime": "2026-12-14T08:00:00Z"},
                    "annotations": {},
                    "state": {"summary": "Review New Project", "runState": "RUN_STATE_RUNNING", "updateTime": "2026-12-15T05:00:00Z"}
                },
                {
                    "id": "child-1",
                    "metadata": {"parentConversationId": "conv-2"},
                    "state": {"summary": "Subagent"}
                }
            ]
        });
        let parsed = parse_product_conversations(&product);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].cascade_id, "conv-1");
        assert_eq!(parsed[0].title, "检查C盘D盘占用");
        assert!(parsed[0].pinned);
        assert_eq!(parsed[1].cascade_id, "conv-2");
        assert_eq!(parsed[1].title, "Review New Project");
        assert_eq!(parsed[1].status, "running");

        let traj = parse_conversations(
            &json!({
                "trajectorySummaries": {
                    "conv-2": {
                        "summary": "",
                        "stepCount": 12,
                        "status": "CASCADE_RUN_STATUS_IDLE",
                        "workspaces": [{"workspaceFolderAbsoluteUri": "file:///D:/code/antigravity-desktop"}]
                    }
                }
            }),
            None,
        );
        let merged = merge_conversation_summaries(traj, &parsed);
        assert_eq!(merged.len(), 2);
        let conv2 = merged.iter().find(|c| c.cascade_id == "conv-2").unwrap();
        assert_eq!(conv2.title, "Review New Project");
        assert_eq!(conv2.step_count, 12);
        assert_eq!(conv2.workspace_paths, ["D:/code/antigravity-desktop"]);
    }

    #[test]
    fn builds_annotation_patch_and_parses_user_quota() {
        assert!(build_annotation_patch(&UpdateConversationInput::default()).is_err());
        let patch = build_annotation_patch(&UpdateConversationInput {
            title: Some("  Refactor auth  ".into()),
            pinned: Some(true),
            archived: None,
            starred: Some(false),
        })
        .unwrap();
        assert_eq!(patch.get("title"), Some(&json!("Refactor auth")));
        assert_eq!(patch.get("pinned"), Some(&json!(true)));
        assert_eq!(patch.get("starred"), Some(&json!(false)));
        assert!(!patch.contains_key("archived"));

        let user_status = json!({
            "userStatus": {
                "name": "Dev User",
                "email": "dev@example.com",
                "userTier": {"id": "pro", "name": "Pro"},
                "planStatus": {
                    "availablePromptCredits": 420,
                    "availableFlowCredits": 800,
                    "planInfo": {
                        "planName": "Google AI Pro",
                        "monthlyPromptCredits": 500,
                        "monthlyFlowCredits": 1000
                    }
                },
                "cascadeModelConfigData": {
                    "clientModelConfigs": [
                        {
                            "label": "Gemini 4 Neon (High)",
                            "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M1"},
                            "quotaInfo": {
                                "remainingFraction": 0.75,
                                "resetTime": "2026-12-16T00:00:00Z"
                            }
                        }
                    ]
                }
            }
        });
        let quota = parse_user_quota(&user_status, Some(&json!({"ok": true})));
        assert_eq!(quota.account_name.as_deref(), Some("Dev User"));
        assert_eq!(quota.email.as_deref(), Some("dev@example.com"));
        assert_eq!(quota.plan_name.as_deref(), Some("Google AI Pro"));
        assert_eq!(quota.tier_name.as_deref(), Some("Pro"));
        assert_eq!(quota.prompt_credits_remaining, Some(420));
        assert_eq!(quota.prompt_credits_monthly, Some(500));
        assert_eq!(quota.models.len(), 1);
        assert_eq!(quota.models[0].remaining_fraction, Some(0.75));
        assert_eq!(
            quota.models[0].reset_time.as_deref(),
            Some("2026-12-16T00:00:00Z")
        );
    }

    #[test]
    fn extracts_and_validates_user_avatar_sources() {
        let png_bytes: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
            b'I', b'H', b'D', b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00,
            0x0A, b'I', b'D', b'A', b'T', 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
            0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00,
            b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82,
        ];
        let png_b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
        let png_data_url = format!("data:image/png;base64,{png_b64}");

        let status_with_https = json!({
            "userStatus": {
                "name": "Alice",
                "email": "alice@example.com",
                "profilePictureUrl": "https://lh3.googleusercontent.com/a/example=s96-c"
            }
        });
        assert_eq!(
            extract_avatar_source(&status_with_https).as_deref(),
            Some("https://lh3.googleusercontent.com/a/example=s96-c")
        );
        // Synchronous parser does not leak external https URLs directly past CSP
        let parsed_https = parse_user_quota(&status_with_https, None);
        assert_eq!(parsed_https.avatar_url, None);

        let profile_resp = json!({
            "profilePictureUrl": png_data_url
        });
        assert_eq!(
            extract_avatar_source(&profile_resp).as_deref(),
            Some(png_data_url.as_str())
        );

        let status_with_inline = json!({
            "userStatus": {
                "name": "Alice",
                "profilePictureUrl": png_data_url
            }
        });
        let parsed_inline = parse_user_quota(&status_with_inline, None);
        assert_eq!(
            parsed_inline.avatar_url.as_deref(),
            Some(png_data_url.as_str())
        );

        // Bare base64 PNG also normalizes cleanly
        assert_eq!(
            normalize_inline_avatar(&png_b64).as_deref(),
            Some(png_data_url.as_str())
        );
        // SVG data URLs must be rejected
        assert_eq!(
            normalize_inline_avatar("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="),
            None
        );

        assert!(is_safe_remote_avatar_url(
            &Url::parse("https://lh3.googleusercontent.com/a/ACg8oc=s96-c").unwrap()
        ));
        assert!(!is_safe_remote_avatar_url(
            &Url::parse("http://lh3.googleusercontent.com/a/ACg8oc=s96-c").unwrap()
        ));
        assert!(!is_safe_remote_avatar_url(
            &Url::parse("https://127.0.0.1/avatar.png").unwrap()
        ));
        assert!(!is_safe_remote_avatar_url(
            &Url::parse("https://localhost/avatar.png").unwrap()
        ));
        assert!(!is_safe_remote_avatar_url(
            &Url::parse("https://internal.local/avatar.png").unwrap()
        ));
        assert!(!is_safe_remote_avatar_url(
            &Url::parse("https://lh3.googleusercontent.com:8443/a/avatar.png").unwrap()
        ));
    }

    #[test]
    fn serializes_extended_chat_events_in_camel_case() {
        let activity = serde_json::to_value(ChatEvent::Activity {
            items: vec![LiveActivityEvent {
                step_id: "step-1".into(),
                kind: "command".into(),
                label: "运行命令".into(),
                detail: "cargo test".into(),
                status: "running".into(),
            }],
        })
        .unwrap();
        assert_eq!(activity["type"], "activity");
        assert_eq!(activity["items"][0]["stepId"], "step-1");

        let plan = serde_json::to_value(ChatEvent::PlanSteps {
            steps: vec![PlanStepItem {
                title: "验证编译".into(),
                status: "done".into(),
            }],
        })
        .unwrap();
        assert_eq!(plan["type"], "planSteps");
        assert_eq!(plan["steps"][0]["title"], "验证编译");

        let telemetry = serde_json::to_value(ChatEvent::Telemetry {
            telemetry: StreamTelemetry {
                ttft_ms: Some(320),
                decode_tok_per_sec: Some(68.5),
                context_tokens: Some(12000),
                context_limit: Some(200000),
                token_groups: vec![TokenGroup {
                    label: "Tools".into(),
                    tokens: 3000,
                }],
                cache_hit_rate: Some(0.85),
                cache_expires_at: Some(1_700_000_300_000),
            },
        })
        .unwrap();
        assert_eq!(telemetry["type"], "telemetry");
        assert_eq!(telemetry["telemetry"]["ttftMs"], 320);
        assert_eq!(telemetry["telemetry"]["decodeTokPerSec"], 68.5);
        assert_eq!(telemetry["telemetry"]["cacheHitRate"], 0.85);
    }

    #[test]
    fn parses_retrieve_user_quota_summary_groups_with_5h_and_weekly_buckets() {
        let now_secs = parse_iso8601_to_unix_secs("2026-12-15T10:00:00Z").unwrap();
        let user_status = json!({
            "userStatus": {
                "name": "Dev User",
                "email": "dev@example.com",
                "planStatus": {
                    "availablePromptCredits": 500,
                    "planInfo": {
                        "planName": "Google AI Ultra",
                        "monthlyPromptCredits": 50000
                    }
                },
                "cascadeModelConfigData": {
                    "clientModelConfigs": [
                        {"label": "Gemini 4 Neon (XHigh)", "modelOrAlias": {"model": "MODEL_NEON_XH"}, "quotaInfo": {"remainingFraction": 0.84, "resetTime": "2026-12-15T14:30:00Z"}},
                        {"label": "Gemini 4 Neon (High)", "modelOrAlias": {"model": "MODEL_NEON_H"}, "quotaInfo": {"remainingFraction": 0.84, "resetTime": "2026-12-15T14:30:00Z"}},
                        {"label": "Gemini 4 Neon (Medium)", "modelOrAlias": {"model": "MODEL_NEON_M"}, "quotaInfo": {"remainingFraction": 0.84, "resetTime": "2026-12-15T14:30:00Z"}},
                        {"label": "Gemini 4 Neon (Low)", "modelOrAlias": {"model": "MODEL_NEON_L"}, "quotaInfo": {"remainingFraction": 0.84, "resetTime": "2026-12-15T14:30:00Z"}},
                        {"label": "Gemini 4 Hydrogen (Extra High)", "modelOrAlias": {"model": "MODEL_HYD_XH"}, "quotaInfo": {"remainingFraction": 0.84, "resetTime": "2026-12-15T14:30:00Z"}},
                        {"label": "Gemini 4 Carbon (High)", "modelOrAlias": {"model": "MODEL_CARB_H"}, "quotaInfo": {"remainingFraction": 0.62, "resetTime": "2026-12-15T13:00:00Z"}},
                        {"label": "Orchestrator (Carbon) (High)", "modelOrAlias": {"model": "MODEL_ORCH_C"}, "quotaInfo": {"remainingFraction": 0.62, "resetTime": "2026-12-15T13:00:00Z"}},
                        {"label": "Claude Opus 4.6 (Thinking)", "modelOrAlias": {"model": "MODEL_OPUS"}, "quotaInfo": {"remainingFraction": 0.91, "resetTime": "2026-12-15T15:00:00Z"}},
                        {"label": "Claude Sonnet 4.6 (High)", "modelOrAlias": {"model": "MODEL_SONNET_H"}, "quotaInfo": {"remainingFraction": 0.91, "resetTime": "2026-12-15T15:00:00Z"}},
                        {"label": "Claude Sonnet 4.6 (Low)", "modelOrAlias": {"model": "MODEL_SONNET_L"}, "quotaInfo": {"remainingFraction": 0.91, "resetTime": "2026-12-15T15:00:00Z"}},
                        {"label": "GPT-5.2 (High)", "modelOrAlias": {"model": "MODEL_GPT"}, "quotaInfo": {"remainingFraction": 0.91, "resetTime": "2026-12-15T15:00:00Z"}}
                    ]
                }
            }
        });
        let quota_summary = json!({
            "response": {
                "groups": [
                    {
                        "displayName": "Claude / GPT Models",
                        "buckets": [
                            {
                                "bucketId": "3p-5h",
                                "remaining": {"case": "remainingFraction", "value": 0.91},
                                "resetTime": {"seconds": "1797346800", "nanos": 0}
                            },
                            {
                                "bucketId": "3p-weekly",
                                "window": "weekly",
                                "remainingFraction": 0.72,
                                "resetTime": {"seconds": 1797847200, "nanos": 500000000}
                            }
                        ]
                    },
                    {
                        "displayName": "Carbon",
                        "buckets": [
                            {
                                "bucketId": "carbon-5h",
                                "remaining": {"remainingFraction": 0.62},
                                "resetTime": "2026-12-15T13:00:00Z"
                            },
                            {
                                "bucketId": "carbon-weekly",
                                "remainingFraction": 0.55,
                                "resetTime": "2026-12-20T00:00:00Z"
                            }
                        ]
                    },
                    {
                        "displayName": "Gemini Models",
                        "buckets": [
                            {
                                "bucketId": "gemini-5h",
                                "remainingFraction": 0.84,
                                "resetTime": "2026-12-15T14:30:00Z"
                            },
                            {
                                "bucketId": "gemini-weekly",
                                "remainingFraction": 0.68,
                                "resetTime": "2026-12-21T10:00:00Z"
                            }
                        ]
                    }
                ]
            }
        });

        let summary = parse_user_quota_at(&user_status, Some(&quota_summary), now_secs);
        assert_eq!(summary.quota_pools.len(), 3);
        // Canonical ordering: gemini -> carbon -> claude
        assert_eq!(summary.quota_pools[0].key, "gemini");
        assert_eq!(summary.quota_pools[0].label, "Gemini");
        assert_eq!(
            summary.quota_pools[0].model_labels,
            vec!["Gemini 4 Neon", "Gemini 4 Hydrogen"]
        );
        assert_eq!(
            summary.quota_pools[0]
                .window_5h
                .as_ref()
                .unwrap()
                .remaining_fraction,
            Some(0.84)
        );
        assert_eq!(
            summary.quota_pools[0]
                .window_weekly
                .as_ref()
                .unwrap()
                .remaining_fraction,
            Some(0.68)
        );

        assert_eq!(summary.quota_pools[1].key, "carbon");
        assert_eq!(summary.quota_pools[1].label, "Carbon");
        assert_eq!(
            summary.quota_pools[1].model_labels,
            vec!["Gemini 4 Carbon", "Orchestrator (Carbon)"]
        );
        // Gemini Helium and Orchestrator (Helium) route to the Gemini pool, not Carbon
        assert_eq!(
            resolve_model_pool_key("Gemini Helium (High)", true, true),
            Some("gemini")
        );
        assert_eq!(
            resolve_model_pool_key("Orchestrator (Helium)", true, true),
            Some("gemini")
        );
        assert_eq!(
            resolve_model_pool_key("gemini-helium-medium", true, true),
            Some("gemini")
        );
        assert_eq!(
            summary.quota_pools[1]
                .window_5h
                .as_ref()
                .unwrap()
                .remaining_fraction,
            Some(0.62)
        );
        assert_eq!(
            summary.quota_pools[1]
                .window_weekly
                .as_ref()
                .unwrap()
                .remaining_fraction,
            Some(0.55)
        );

        assert_eq!(summary.quota_pools[2].key, "claude");
        assert_eq!(summary.quota_pools[2].label, "Claude / GPT");
        assert_eq!(
            summary.quota_pools[2].model_labels,
            vec!["Claude Opus 4.6", "Claude Sonnet 4.6", "GPT-5.2"]
        );
        let claude_5h = summary.quota_pools[2].window_5h.as_ref().unwrap();
        assert_eq!(claude_5h.remaining_fraction, Some(0.91));
        assert_eq!(
            claude_5h.reset_time.as_deref(),
            Some("2026-12-15T15:00:00Z")
        );
        assert!(!claude_5h.is_reset);
        let claude_weekly = summary.quota_pools[2].window_weekly.as_ref().unwrap();
        assert_eq!(claude_weekly.window, "weekly");
        assert_eq!(claude_weekly.remaining_fraction, Some(0.72));
        assert_eq!(
            claude_weekly.reset_time.as_deref(),
            Some("2026-12-21T10:00:00Z")
        );

        // Verify camelCase serialization matches TypeScript QuotaPoolItem / QuotaBucketItem
        let serialized = serde_json::to_value(&summary).unwrap();
        assert_eq!(serialized["quotaPools"][0]["key"], "gemini");
        assert_eq!(
            serialized["quotaPools"][0]["window5h"]["bucketId"],
            "gemini-5h"
        );
        assert_eq!(
            serialized["quotaPools"][0]["windowWeekly"]["bucketId"],
            "gemini-weekly"
        );
        assert_eq!(
            serialized["quotaPools"][0]["windowWeekly"]["isReset"],
            false
        );
        assert_eq!(
            serialized["quotaPools"][0]["modelLabels"][0],
            "Gemini 4 Neon"
        );
    }

    #[test]
    fn iso8601_parser_rejects_non_ascii_without_panicking() {
        assert_eq!(parse_iso8601_to_unix_secs("2026-12-15T12:34:5\u{e9}"), None);
        assert_eq!(
            parse_iso8601_to_unix_secs("2026-12-15T12:34:56+\u{e9}\u{e9}00"),
            None
        );
    }

    #[test]
    fn parses_protobuf_timestamp_and_marks_expired_bucket_as_reset() {
        assert_eq!(unix_seconds_to_iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(parse_iso8601_to_unix_secs("1970-01-01T00:00:00Z"), Some(0));
        let sample_secs = parse_iso8601_to_unix_secs("2026-12-15T12:34:56Z").unwrap();
        assert_eq!(unix_seconds_to_iso8601(sample_secs), "2026-12-15T12:34:56Z");
        assert_eq!(
            parse_iso8601_to_unix_secs("2026-12-15T20:34:56+08:00"),
            Some(sample_secs)
        );

        let now_secs = sample_secs + 60; // 1 minute past resetTime
        let quota_summary = json!({
            "quotaSummary": {
                "groups": [
                    {
                        "displayName": "Gemini Models",
                        "buckets": [
                            {
                                "bucketId": "gemini-5h",
                                "remainingFraction": 0.15,
                                "resetTime": {"seconds": sample_secs, "nanos": 0}
                            },
                            {
                                "bucketId": "gemini-weekly",
                                "remainingFraction": 1.0,
                                "resetTime": {"seconds": sample_secs, "nanos": 0}
                            }
                        ]
                    }
                ]
            }
        });
        let summary =
            parse_user_quota_at(&json!({"userStatus": {}}), Some(&quota_summary), now_secs);
        assert_eq!(summary.quota_pools.len(), 1);
        let b5h = summary.quota_pools[0].window_5h.as_ref().unwrap();
        assert!(b5h.is_reset);
        assert_eq!(b5h.reset_time.as_deref(), Some("2026-12-15T12:34:56Z"));
        // Already at 1.0 does not need is_reset flag
        let bweek = summary.quota_pools[0].window_weekly.as_ref().unwrap();
        assert!(!bweek.is_reset);
    }

    #[test]
    fn synthesizes_consolidated_pools_from_models_without_fake_weekly_quota() {
        let now_secs = parse_iso8601_to_unix_secs("2026-12-15T10:00:00Z").unwrap();
        let user_status = json!({
            "userStatus": {
                "planStatus": {
                    "availablePromptCredits": 500,
                    "availableFlowCredits": 100,
                    "planInfo": {
                        "planName": "Google AI Pro",
                        "monthlyPromptCredits": 50000,
                        "monthlyFlowCredits": 150000
                    }
                },
                "cascadeModelConfigData": {
                    "clientModelConfigs": [
                        {"label": "Gemini 4 Neon (High)", "modelOrAlias": {"model": "MODEL_1"}, "quotaInfo": {"remainingFraction": 0.84, "resetTime": "2026-12-15T14:00:00Z"}},
                        {"label": "Gemini 4 Neon (XHigh)", "modelOrAlias": {"model": "MODEL_2"}, "quotaInfo": {"remainingFraction": 0.84, "resetTime": "2026-12-15T14:00:00Z"}},
                        {"label": "Gemini 4 Neon (Low)", "modelOrAlias": {"model": "MODEL_3"}, "quotaInfo": {"remainingFraction": 0.84, "resetTime": "2026-12-15T14:00:00Z"}},
                        {"label": "Gemini 4 Carbon (High)", "modelOrAlias": {"model": "MODEL_4"}, "quotaInfo": {"remainingFraction": 0.84, "resetTime": "2026-12-15T14:00:00Z"}},
                        {"label": "Claude Opus 4.6 (High)", "modelOrAlias": {"model": "MODEL_5"}, "quotaInfo": {"remainingFraction": 0.50, "resetTime": "2026-12-15T13:30:00Z"}},
                        {"label": "Claude Sonnet 4.6 (Medium)", "modelOrAlias": {"model": "MODEL_6"}, "quotaInfo": {"remainingFraction": 0.50, "resetTime": "2026-12-15T13:30:00Z"}},
                        {"label": "GPT-5.2 (High)", "modelOrAlias": {"model": "MODEL_7"}, "quotaInfo": {"remainingFraction": 0.50, "resetTime": "2026-12-15T13:30:00Z"}}
                    ]
                }
            }
        });

        let summary = parse_user_quota_at(&user_status, None, now_secs);
        assert_eq!(summary.quota_pools.len(), 2);

        let gemini = &summary.quota_pools[0];
        assert_eq!(gemini.key, "gemini");
        assert_eq!(gemini.label, "Gemini");
        assert_eq!(
            gemini.window_5h.as_ref().unwrap().remaining_fraction,
            Some(0.84)
        );
        assert!(
            gemini.window_weekly.is_none(),
            "must never fabricate weekly quota from legacy promptCredits"
        );
        assert_eq!(
            gemini.model_labels,
            vec!["Gemini 4 Neon", "Gemini 4 Carbon"]
        );

        let claude = &summary.quota_pools[1];
        assert_eq!(claude.key, "claude");
        assert_eq!(claude.label, "Claude / GPT");
        assert_eq!(
            claude.window_5h.as_ref().unwrap().remaining_fraction,
            Some(0.50)
        );
        assert!(
            claude.window_weekly.is_none(),
            "must never fabricate weekly quota from legacy promptCredits"
        );
        assert_eq!(
            claude.model_labels,
            vec!["Claude Opus 4.6", "Claude Sonnet 4.6", "GPT-5.2"]
        );
    }

    #[test]
    fn builds_single_source_persistent_snapshots_for_running_and_idle_turns() {
        let mut live_steps = BTreeMap::new();
        let mut image_cache = BTreeMap::new();
        let mut user_step = json!({
            "type": "CORTEX_STEP_TYPE_USER_INPUT",
            "userInput": {
                "items": [{"text": "Run build [Image #1]"}],
                "media": [{"mimeType": "image/png", "inlineData": "iVBORw0KGgo=", "description": "[Image #1] shot.png"}]
            }
        });
        strip_and_cache_step_images(0, &mut user_step, &mut image_cache);
        assert!(user_step.pointer("/userInput/media/0/inlineData").is_none());
        assert_eq!(image_cache.get(&0).map(Vec::len), Some(1));
        live_steps.insert(0, user_step);

        // Also verify URI-only and thumbnail+URI media steps (LS 2.43+ uploaded_media_*)
        let mut uri_step = json!({
            "type": "CORTEX_STEP_TYPE_USER_INPUT",
            "userInput": {
                "items": [{"text": "[Image #1] 这种是期望行为么"}],
                "media": [{
                    "mimeType": "image/jpeg",
                    "uri": "file:///Users/demo/.gemini/antigravity/brain/cid-1/.user_uploaded/uploaded_media_1.jpg",
                    "thumbnail": "/9j/4AAQSkZJRg==",
                    "description": ""
                }]
            }
        });
        let mut uri_cache = BTreeMap::new();
        strip_and_cache_step_images(0, &mut uri_step, &mut uri_cache);
        assert!(uri_step.pointer("/userInput/media/0/thumbnail").is_none());
        let cached_uri = uri_cache.get(&0).expect("uri image cached");
        assert_eq!(cached_uri.len(), 1);
        assert_eq!(
            cached_uri[0].path.as_deref(),
            Some("/Users/demo/.gemini/antigravity/brain/cid-1/.user_uploaded/uploaded_media_1.jpg")
        );
        assert_eq!(cached_uri[0].name, "uploaded_media_1.jpg");
        assert_eq!(cached_uri[0].data_url, "data:image/jpeg;base64,/9j/4AAQSkZJRg==");

        // Subsequent URI-only update must preserve previously cached data_url
        let mut uri_only_update = json!({
            "type": "CORTEX_STEP_TYPE_USER_INPUT",
            "userInput": {
                "items": [{"text": "[Image #1] 这种是期望行为么"}],
                "media": [{
                    "mimeType": "image/jpeg",
                    "uri": "file:///Users/demo/.gemini/antigravity/brain/cid-1/.user_uploaded/uploaded_media_1.jpg"
                }]
            }
        });
        strip_and_cache_step_images(0, &mut uri_only_update, &mut uri_cache);
        assert_eq!(
            uri_cache.get(&0).unwrap()[0].data_url,
            "data:image/jpeg;base64,/9j/4AAQSkZJRg=="
        );

        let snap_running = build_conversation_snapshot(
            "cid-1",
            &live_steps,
            &image_cache,
            true,
            &BTreeMap::new(),
            &BTreeMap::new(),
            &StreamTelemetry::default(),
            None,
            &[],
        );
        match snap_running {
            ConversationStreamEvent::Snapshot {
                running,
                messages,
                live_activities,
                ..
            } => {
                assert!(running);
                assert_eq!(messages.len(), 2);
                assert_eq!(messages[0].role, "you");
                assert_eq!(messages[0].images.len(), 1);
                assert_eq!(messages[1].role, "assistant");
                assert!(live_activities.is_empty());
            }
            _ => panic!("expected snapshot"),
        }

        let delta = build_turn_delta(
            "cid-1",
            &live_steps,
            &image_cache,
            0,
            0,
            false,
            true,
            &BTreeMap::new(),
            None,
            &StreamTelemetry::default(),
            None,
        );
        match delta {
            ConversationStreamEvent::TurnDelta {
                base_index,
                tail_messages,
                ..
            } => {
                assert_eq!(base_index, 0);
                assert!(tail_messages[0].images.is_empty());
                assert!(tail_messages[0].preserve_images);
            }
            _ => panic!("expected turn delta"),
        }

        live_steps.insert(
            1,
            json!({
                "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                "status": "CORTEX_STEP_STATUS_DONE",
                "plannerResponse": {"response": "Starting 2 designers."}
            }),
        );
        live_steps.insert(
            2,
            json!({
                "type": "CORTEX_STEP_TYPE_GENERIC",
                "metadata": {"toolCall": {"name": "invoke_subagent", "argumentsJson": "{\"Role\":\"Icon A\"}"}}
            }),
        );
        live_steps.insert(
            3,
            json!({
                "type": "CORTEX_STEP_TYPE_GENERIC",
                "metadata": {"toolCall": {"name": "invoke_subagent", "argumentsJson": "{\"Role\":\"Icon B\"}"}}
            }),
        );
        live_steps.insert(
            4,
            json!({
                "type": "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
                "systemMessage": {"message": "<SYSTEM_MESSAGE>[Message] sender=icon-a content=done</SYSTEM_MESSAGE>"}
            }),
        );
        live_steps.insert(
            5,
            json!({
                "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                "status": "CORTEX_STEP_STATUS_DONE",
                "plannerResponse": {"response": "All icons ready."}
            }),
        );
        let snap_idle = build_conversation_snapshot(
            "cid-1",
            &live_steps,
            &image_cache,
            false,
            &BTreeMap::new(),
            &BTreeMap::new(),
            &StreamTelemetry::default(),
            None,
            &[],
        );
        match snap_idle {
            ConversationStreamEvent::Snapshot {
                running, messages, ..
            } => {
                assert!(!running);
                assert_eq!(messages.len(), 2);
                assert_eq!(messages[1].text, "All icons ready.");
                assert_eq!(messages[1].segments.len(), 4);
                assert!(
                    matches!(&messages[1].segments[0], HistorySegment::Text { text } if text == "Starting 2 designers.")
                );
                assert!(
                    matches!(&messages[1].segments[1], HistorySegment::Tools { summary, items } if summary == "启动了 2 个子 Agent" && items.len() == 2)
                );
                assert!(
                    matches!(&messages[1].segments[2], HistorySegment::Event { label, .. } if label.contains("icon-a"))
                );
                assert!(
                    matches!(&messages[1].segments[3], HistorySegment::Text { text } if text == "All icons ready.")
                );
            }
            _ => panic!("expected snapshot"),
        }
    }

    #[test]
    fn subscription_active_guard_decrements_on_drop() {
        let counter = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        {
            let mut guard = SubscriptionActiveGuard::new(std::sync::Arc::clone(&counter));
            guard.set(true);
            guard.set(true); // idempotent
            assert_eq!(counter.load(std::sync::atomic::Ordering::SeqCst), 1);
        }
        // Dropping guard while active must release active_streams count
        assert_eq!(counter.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[test]
    fn extracts_running_and_completed_background_tasks_into_timeline_segments() {
        let launch_step = json!({
            "type": "CORTEX_STEP_TYPE_GENERIC",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": {
                "toolCall": {
                    "name": "run_command",
                    "argumentsJson": "{\"CommandLine\":\"npm run tauri -- build\",\"toolSummary\":\"Build Windows x64 bundle\"}"
                }
            },
            "generic": {
                "result": {
                    "result": "Tool is running as a background task with task id: conv-1/task-99\nTask logs are available at: file:///root/.gemini/antigravity/brain/conv-1/.system_generated/tasks/task-99.log\nLog output:\ncompiling..."
                }
            }
        });
        let running_msgs = parse_history_steps(std::slice::from_ref(&launch_step));
        assert_eq!(running_msgs.len(), 1);
        assert!(matches!(
            &running_msgs[0].segments[0],
            HistorySegment::Task {
                task_id,
                title,
                status,
                log_path: Some(lp),
                output: Some(out),
                ..
            } if task_id == "conv-1/task-99"
                && title == "Build Windows x64 bundle"
                && status == "running"
                && lp.ends_with("task-99.log")
                && out.contains("compiling...")
        ));

        let done_event = json!({
            "type": "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
            "systemMessage": {
                "content": "<SYSTEM_MESSAGE>\n[Message] content=Task id \"conv-1/task-99\" finished with result:\nDuration: 1m20s\nCommand exited with code 0.\nCommand output:\nPE_OK\nLog: file:///root/.gemini/antigravity/brain/conv-1/.system_generated/tasks/task-99.log\n</SYSTEM_MESSAGE>"
            }
        });
        let completed_msgs = parse_history_steps(&[launch_step, done_event]);
        assert!(matches!(
            &completed_msgs[0].segments[0],
            HistorySegment::Task {
                status,
                duration: Some(dur),
                exit_code: Some(0),
                output: Some(out),
                ..
            } if status == "done" && dur == "1m20s" && out.contains("PE_OK")
        ));
    }

    #[test]
    fn extracts_background_task_from_task_details_and_live_generic_run_command() {
        // Case 1: Live running generic run_command before taskDetails is even populated
        let live_step = json!({
            "type": "CORTEX_STEP_TYPE_GENERIC",
            "status": "CORTEX_STEP_STATUS_RUNNING",
            "metadata": {
                "toolCall": {
                    "name": "run_command",
                    "argumentsJson": "{\"CommandLine\":\"cargo build\",\"toolSummary\":\"Build release binary\"}"
                }
            }
        });
        let live_msgs = parse_history_steps(std::slice::from_ref(&live_step));
        assert!(matches!(
            &live_msgs[0].segments[0],
            HistorySegment::Task {
                title,
                status,
                ..
            } if title == "Build release binary" && status == "running"
        ));

        // Case 2: Completed step whose generic.result was overwritten, relying on top-level taskDetails
        let td_step = json!({
            "type": "CORTEX_STEP_TYPE_GENERIC",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": {
                "toolCall": {
                    "name": "run_command",
                    "argumentsJson": "{\"CommandLine\":\"npm run tauri -- build\",\"toolSummary\":\"Build Windows x64\"}"
                }
            },
            "taskDetails": {
                "taskId": "conv-2/task-2505",
                "logUri": "file:///root/.gemini/antigravity/brain/conv-2/.system_generated/tasks/task-2505.log",
                "logOutput": "compiling crate...",
                "toolSummary": "Build Windows x64"
            },
            "generic": {
                "result": {
                    "output": "The tool's output was truncated due to being too long."
                }
            }
        });
        let running_td = parse_history_steps(std::slice::from_ref(&td_step));
        assert!(matches!(
            &running_td[0].segments[0],
            HistorySegment::Task {
                task_id,
                status,
                log_path: Some(lp),
                ..
            } if task_id == "conv-2/task-2505"
                && status == "running"
                && lp.ends_with("task-2505.log")
        ));

        let done_td_event = json!({
            "type": "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
            "systemMessage": {
                "content": "<SYSTEM_MESSAGE>\n[Message] content=Task id \"conv-2/task-2505\" finished with result:\nDuration: 1m48s\nCommand exited with code 0.\nCommand output:\nARCH=AMD64\nLog: file:///root/.gemini/antigravity/brain/conv-2/.system_generated/tasks/task-2505.log\n</SYSTEM_MESSAGE>"
            }
        });
        let done_td = parse_history_steps(&[td_step, done_td_event]);
        assert!(matches!(
            &done_td[0].segments[0],
            HistorySegment::Task {
                task_id,
                status,
                duration: Some(dur),
                exit_code: Some(0),
                ..
            } if task_id == "conv-2/task-2505" && status == "done" && dur == "1m48s"
        ));

        // Case 3: Search/read tool whose output quotes the background marker in source code
        // must NOT be misclassified as a background task.
        let search_step = json!({
            "type": "CORTEX_STEP_TYPE_GENERIC",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": {
                "toolCall": {
                    "name": "mcp_agy-fast_fast_batch_search",
                    "argumentsJson": "{\"toolSummary\":\"Inspect sidebar status badges\"}"
                }
            },
            "generic": {
                "result": {
                    "output": "src-tauri/src/chat.rs\n  1090: let bg_marker = \"Tool is running as a background task with task id:\";"
                }
            }
        });
        let search_msgs = parse_history_steps(std::slice::from_ref(&search_step));
        assert!(
            !search_msgs[0]
                .segments
                .iter()
                .any(|s| matches!(s, HistorySegment::Task { .. }))
        );
    }

    #[test]
    fn closes_one_shot_timer_on_sender_wakeup_and_respects_cron_and_manage_task_kill() {
        // 1) One-shot timer stays running before wakeup, closes to "done" once sender=<task_id> arrives
        let timer_launch = json!({
            "type": "CORTEX_STEP_TYPE_GENERIC",
            "status": "CORTEX_STEP_STATUS_RUNNING",
            "metadata": {
                "toolCall": {
                    "name": "schedule",
                    "argumentsJson": "{\"DurationSeconds\":20,\"Prompt\":\"检查构建状态\"}"
                }
            },
            "generic": {
                "result": {
                    "result": "Tool is running as a background task with task id: conv-9/task-548\nTask Description: Timer: 20s, Prompt: 检查构建状态\nTask logs are available at: file:///tmp/task-548.log"
                }
            }
        });
        let before_fire = parse_history_steps(std::slice::from_ref(&timer_launch));
        assert!(matches!(
            &before_fire[0].segments[0],
            HistorySegment::Task { task_id, status, title, .. }
                if task_id == "conv-9/task-548" && status == "running" && title.contains("Timer: 20s")
        ));

        let timer_wakeup = json!({
            "type": "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
            "status": "CORTEX_STEP_STATUS_DONE",
            "systemMessage": {
                "content": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T01:57:36Z sender=conv-9/task-548 priority=MESSAGE_PRIORITY_HIGH content=检查构建状态\n</SYSTEM_MESSAGE>"
            }
        });
        let after_fire = parse_history_steps(&[timer_launch, timer_wakeup]);
        assert!(matches!(
            &after_fire[0].segments[0],
            HistorySegment::Task { task_id, status, output: Some(out), .. }
                if task_id == "conv-9/task-548" && status == "done" && out.contains("检查构建状态")
        ));

        // 2) Recurring cron job stays "running" after a trigger, then closes to "canceled" on manage_task(kill)
        let cron_launch = json!({
            "type": "CORTEX_STEP_TYPE_GENERIC",
            "status": "CORTEX_STEP_STATUS_RUNNING",
            "metadata": {
                "toolCall": {
                    "name": "schedule",
                    "argumentsJson": "{\"CronExpression\":\"*/5 * * * *\",\"Prompt\":\"巡检队列\"}"
                }
            },
            "generic": {
                "result": {
                    "result": "Tool is running as a background task with task id: conv-9/task-600\nTask Description: Cron: */5 * * * *, Prompt: 巡检队列"
                }
            }
        });
        let cron_tick = json!({
            "type": "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
            "status": "CORTEX_STEP_STATUS_DONE",
            "systemMessage": {
                "content": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T02:00:00Z sender=conv-9/task-600 priority=MESSAGE_PRIORITY_HIGH content=巡检队列\n</SYSTEM_MESSAGE>"
            }
        });
        let after_tick = parse_history_steps(&[cron_launch.clone(), cron_tick.clone()]);
        assert!(matches!(
            &after_tick[0].segments[0],
            HistorySegment::Task { task_id, status, .. }
                if task_id == "conv-9/task-600" && status == "running"
        ));

        let kill_step = json!({
            "type": "CORTEX_STEP_TYPE_GENERIC",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": {
                "toolCall": {
                    "name": "manage_task",
                    "argumentsJson": "{\"Action\":\"kill\",\"TaskId\":\"conv-9/task-600\"}"
                }
            }
        });
        let after_kill = parse_history_steps(&[cron_launch, cron_tick, kill_step]);
        assert!(matches!(
            &after_kill[0].segments[0],
            HistorySegment::Task { task_id, status, .. }
                if task_id == "conv-9/task-600" && status == "canceled"
        ));
    }

    #[test]
    fn bubbles_child_subagent_running_status_to_parent_and_classifies_swarm_states() {
        let traj = json!({
            "trajectorySummaries": {
                "parent-active": {
                    "summary": "Swarm Coordinator",
                    "status": "CASCADE_RUN_STATUS_IDLE",
                    "stepCount": 12
                },
                "worker-running": {
                    "summary": "Worker 1",
                    "status": "CASCADE_RUN_STATUS_RUNNING",
                    "trajectoryMetadata": {
                        "parentConversationId": "parent-active"
                    }
                },
                "parent-approval": {
                    "summary": "Subagent Approval",
                    "status": "CASCADE_RUN_STATUS_IDLE"
                },
                "worker-approval": {
                    "summary": "Worker Waiting",
                    "status": "CASCADE_RUN_STATUS_WAITING_FOR_USER",
                    "trajectoryMetadata": {
                        "parentConversationId": "parent-approval"
                    }
                }
            }
        });
        let parsed = parse_conversations(&traj, None);
        assert_eq!(parsed.len(), 2);
        let active = parsed.iter().find(|c| c.cascade_id == "parent-active").unwrap();
        assert_eq!(active.status, "background");
        let approval = parsed.iter().find(|c| c.cascade_id == "parent-approval").unwrap();
        assert_eq!(approval.status, "waiting");

        // Waiting steps on a running conversation must surface as "waiting", while canceled/error stay terminal.
        let waiting_traj = json!({
            "trajectorySummaries": {
                "run-with-waiting": {
                    "summary": "Running approval",
                    "status": "CASCADE_RUN_STATUS_RUNNING",
                    "waitingSteps": [{"stepIndex": 1}]
                },
                "direct-waiting": {
                    "summary": "Direct waiting",
                    "status": "CASCADE_RUN_STATUS_WAITING"
                },
                "canceled-with-waiting": {
                    "summary": "Canceled approval",
                    "status": "CASCADE_RUN_STATUS_CANCELED",
                    "waitingSteps": [{"stepIndex": 1}]
                },
                "run-without-waiting": {
                    "summary": "Pure running",
                    "status": "CASCADE_RUN_STATUS_RUNNING",
                    "notFullyIdle": true
                }
            }
        });
        let waiting_parsed = parse_conversations(&waiting_traj, None);
        assert_eq!(
            waiting_parsed.iter().find(|c| c.cascade_id == "run-with-waiting").unwrap().status,
            "waiting"
        );
        assert_eq!(
            waiting_parsed.iter().find(|c| c.cascade_id == "direct-waiting").unwrap().status,
            "waiting"
        );
        assert_eq!(
            waiting_parsed.iter().find(|c| c.cascade_id == "canceled-with-waiting").unwrap().status,
            "canceled"
        );
        assert_eq!(
            waiting_parsed.iter().find(|c| c.cascade_id == "run-without-waiting").unwrap().status,
            "running"
        );

        let mut live = std::collections::HashMap::new();
        live.insert("w-run".to_owned(), "running".to_owned());
        live.insert("w-idle".to_owned(), "idle".to_owned());

        let working_doc = json!({
            "title": "Plugin Host v1",
            "members": {
                "coordinator": { "conversation_id": "root", "role": "coordinator", "killed": false, "phase": "RUNNING", "wake_mode": "mentions" },
                "rust-host": { "conversation_id": "w-run", "role": "worker", "killed": false, "phase": "RUNNING", "wake_mode": "working" },
                "frontend-host": { "conversation_id": "w-idle", "role": "worker", "killed": false, "phase": "RUNNING", "wake_mode": "mentions" }
            }
        });
        let working = parse_swarm_summary_badge(&working_doc, &live).unwrap();
        assert_eq!(working.state, "working");
        assert_eq!(working.working_count, 1);
        assert_eq!(working.standby_count, 1);
        assert_eq!(working.total_workers, 2);

        let standby_doc = json!({
            "title": "Standby Swarm",
            "members": {
                "coordinator": { "conversation_id": "root", "role": "coordinator", "killed": false, "phase": "RUNNING", "wake_mode": "mentions" },
                "rust-host": { "conversation_id": "w-idle", "role": "worker", "killed": false, "phase": "RUNNING", "wake_mode": "mentions" }
            }
        });
        let standby = parse_swarm_summary_badge(&standby_doc, &live).unwrap();
        assert_eq!(standby.state, "standby");
        assert_eq!(standby.working_count, 0);
        assert_eq!(standby.standby_count, 1);

        // Leftover un-killed monitor after all real workers are killed counts as finished, not standby.
        let finished_doc = json!({
            "title": "Finished Swarm",
            "members": {
                "coordinator": { "conversation_id": "root", "role": "coordinator", "killed": false, "phase": "RUNNING", "wake_mode": "mentions" },
                "rust-host": { "conversation_id": "w-done", "role": "worker", "killed": true, "phase": "KILLED", "wake_mode": "working" },
                "monitor": { "conversation_id": "w-mon", "role": "worker", "killed": false, "phase": "RUNNING", "wake_mode": "anything" }
            }
        });
        let finished = parse_swarm_summary_badge(&finished_doc, &live).unwrap();
        assert_eq!(finished.state, "finished");
        assert_eq!(finished.standby_count, 0);
    }

    #[test]
    fn preserves_structured_slash_commands_in_user_input_history_and_live_stream() {
        let trailing = "处理pr 和3个BUG 4个功能。一起做。自己安排如何协作。";
        let steps = vec![
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "swarm", "type": 2}}}},
                        {"text": format!(" {trailing}")}
                    ]
                }
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "/grill-me"}}}},
                        {"text": "帮我梳理登录方案"}
                    ]
                }
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "plan"}}}},
                        {"text": "\n拆解迁移步骤"}
                    ]
                }
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"workflow": {"name": "deploy"}}},
                        {"text": " staging"}
                    ]
                }
            }),
        ];

        let history = parse_history_steps(&steps);
        assert_eq!(history.len(), 4);
        assert_eq!(history[0].role, "you");
        assert_eq!(history[0].text, format!("/swarm {trailing}"));
        assert_eq!(history[1].text, "/grill-me 帮我梳理登录方案");
        assert_eq!(history[2].text, "/plan\n拆解迁移步骤");
        assert_eq!(history[3].text, "/deploy staging");

        // Verify live snapshot and turn delta paths use the exact same reconstruction.
        let mut live_steps = BTreeMap::new();
        live_steps.insert(0, steps[0].clone());
        let cache = BTreeMap::new();
        let approvals = BTreeMap::new();
        let diffs = BTreeMap::new();
        let telemetry = StreamTelemetry::default();
        let snapshot = build_conversation_snapshot(
            "11111111-1111-4111-8111-111111111111",
            &live_steps,
            &cache,
            true,
            &approvals,
            &diffs,
            &telemetry,
            None,
            &[],
        );
        match snapshot {
            ConversationStreamEvent::Snapshot { messages, .. } => {
                assert_eq!(messages[0].role, "you");
                assert_eq!(messages[0].text, format!("/swarm {trailing}"));
            }
            other => panic!("expected Snapshot, got {other:?}"),
        }
        let delta = build_turn_delta(
            "11111111-1111-4111-8111-111111111111",
            &live_steps,
            &cache,
            0,
            0,
            true,
            true,
            &approvals,
            None,
            &telemetry,
            None,
        );
        match delta {
            ConversationStreamEvent::TurnDelta { tail_messages, .. } => {
                assert_eq!(tail_messages[0].role, "you");
                assert_eq!(tail_messages[0].text, format!("/swarm {trailing}"));
            }
            other => panic!("expected TurnDelta, got {other:?}"),
        }
    }

    #[test]
    fn preserves_standalone_structured_slash_commands_without_falling_back_to_prompt() {
        let steps = vec![
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "compact", "type": 1}}}}
                    ],
                    "userResponse": "Expanded internal compaction instructions"
                }
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"slashCommand": {"name": "learn"}},
                        {"text": "   "}
                    ]
                }
            }),
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "code-review"}}}},
                        {"text": " [Image #1]"}
                    ],
                    "media": [{
                        "mimeType": "image/png",
                        "inlineData": "iVBORw0KGgo=",
                        "description": "[Image #1] diff.png"
                    }]
                }
            }),
        ];

        let parsed = parse_history_steps(&steps);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].text, "/compact");
        assert_eq!(parsed[1].text, "/learn");
        assert_eq!(parsed[2].text, "/code-review [Image #1]");
        assert_eq!(parsed[2].images.len(), 1);
    }

    #[test]
    fn deduplicates_slash_commands_and_handles_slash_skill_combinations() {
        let steps = vec![
            // Text already starts with /swarm (dedup case-insensitively, strip stray leading space)
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "SWARM"}}}},
                        {"text": " /swarm 处理pr"}
                    ]
                }
            }),
            // Prefix name mismatch (/swarm vs /swarm-extra) must NOT falsely dedup
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "swarm"}}}},
                        {"text": " /swarm-extra 任务"}
                    ]
                }
            }),
            // Same-name inline <SKILL> block avoids duplicating /swarm
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "swarm"}}}},
                        {"text": " <SKILL>You are requested to use the \"swarm\" skill. The path to the skill file is: /skills/swarm/SKILL.md</SKILL>\n处理pr"}
                    ]
                }
            }),
            // Aliased native_swarm <SKILL> preserves /swarm prefix so frontend renders /swarm
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "swarm"}}}},
                        {"text": " <SKILL>You are requested to use the \"native_swarm\" skill. The path to the skill file is: /builtin/native_swarm/SKILL.md</SKILL>\n处理pr"}
                    ]
                }
            }),
            // Slash command + DIFFERENT <SKILL> preserves both
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "plan"}}}},
                        {"text": " <SKILL>You are requested to use the \"plugin-first\" skill. The path to the skill file is: /repo/.agents/skills/plugin-first/SKILL.md</SKILL>\n重构菜单"}
                    ]
                }
            }),
            // Structured slashCommand + structured skill + trailing text
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "swarm"}}}},
                        {"item": {"skill": {"info": {"name": "plugin-first"}}}},
                        {"text": " 一起做"}
                    ]
                }
            }),
            // Inline @[/swarm] avoids duplicate prefix
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"slashCommand": {"info": {"name": "swarm"}}}},
                        {"text": " @[/swarm] 一起做"}
                    ]
                }
            }),
            // Non-slash scope item (file) must not become a /command
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"item": {"file": {"name": "chat.rs"}}},
                        {"text": "检查这个文件"}
                    ]
                }
            }),
            // Recover leading /command from userResponse when LS dropped slashCommand from items
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {
                    "items": [
                        {"text": " 处理pr"}
                    ],
                    "userResponse": "/swarm 处理pr"
                }
            }),
        ];

        let parsed = parse_history_steps(&steps);
        assert_eq!(parsed.len(), 9);
        assert_eq!(parsed[0].text, "/swarm 处理pr");
        assert_eq!(parsed[1].text, "/swarm /swarm-extra 任务");
        assert_eq!(
            parsed[2].text,
            "<SKILL>You are requested to use the \"swarm\" skill. The path to the skill file is: /skills/swarm/SKILL.md</SKILL>\n处理pr"
        );
        assert_eq!(
            parsed[3].text,
            "/swarm <SKILL>You are requested to use the \"native_swarm\" skill. The path to the skill file is: /builtin/native_swarm/SKILL.md</SKILL>\n处理pr"
        );
        assert_eq!(
            parsed[4].text,
            "/plan <SKILL>You are requested to use the \"plugin-first\" skill. The path to the skill file is: /repo/.agents/skills/plugin-first/SKILL.md</SKILL>\n重构菜单"
        );
        assert_eq!(parsed[5].text, "/swarm /plugin-first 一起做");
        assert_eq!(parsed[6].text, "@[/swarm] 一起做");
        assert_eq!(parsed[7].text, "检查这个文件");
        assert_eq!(parsed[8].text, "/swarm 处理pr");
    }

    #[test]
    fn build_workspace_uris_preserves_primary_order_and_deduplicates() {
        let uris = build_workspace_uris(&[
            "/home/dev/web/".into(),
            "/home/dev/api".into(),
            "/home/dev/web".into(),
            "   ".into(),
            "/home/dev/my app".into(),
        ])
        .unwrap();
        assert_eq!(
            uris,
            vec![
                "file:///home/dev/web",
                "file:///home/dev/api",
                "file:///home/dev/my%20app",
            ]
        );
        assert!(build_workspace_uris(&[]).is_err());
        assert!(build_workspace_uris(&["  ".into()]).is_err());
    }

    #[test]
    fn collect_effective_diff_roots_merges_and_deduplicates_all_sources() {
        let merged = collect_effective_diff_roots(
            &["/home/dev/web/".into(), "/home/dev/api".into()],
            &["/home/dev/web".into(), "/home/dev/shared".into()],
            "/home/dev/api/",
        );
        assert_eq!(
            merged,
            vec!["/home/dev/web/", "/home/dev/api", "/home/dev/shared"]
        );
        assert!(collect_effective_diff_roots(&[], &[], "   ").is_empty());
        assert_eq!(
            collect_effective_diff_roots(&[], &[], "/home/dev/solo"),
            vec!["/home/dev/solo"]
        );
    }

    #[test]
    fn history_segment_task_serializes_camel_case_fields_and_accepts_legacy_aliases() {
        let seg = HistorySegment::Task {
            task_id: "conv/task-1496".into(),
            title: "Run tests".into(),
            command: Some("cargo test".into()),
            status: "failed".into(),
            duration: Some("20s".into()),
            exit_code: Some(101),
            log_path: Some("/tmp/task-1496.log".into()),
            output: Some("boom".into()),
        };
        let encoded = serde_json::to_value(&seg).unwrap();
        assert_eq!(encoded["kind"], "task");
        assert_eq!(encoded["taskId"], "conv/task-1496");
        assert_eq!(encoded["exitCode"], 101);
        assert_eq!(encoded["logPath"], "/tmp/task-1496.log");
        assert!(encoded.get("task_id").is_none());
        assert!(encoded.get("exit_code").is_none());
        assert!(encoded.get("log_path").is_none());

        let legacy: HistorySegment = serde_json::from_value(json!({
            "kind": "task",
            "task_id": "conv/task-old",
            "title": "Legacy",
            "status": "done",
            "exit_code": 0,
            "log_path": "/tmp/old.log"
        }))
        .unwrap();
        match legacy {
            HistorySegment::Task {
                task_id,
                exit_code,
                log_path,
                ..
            } => {
                assert_eq!(task_id, "conv/task-old");
                assert_eq!(exit_code, Some(0));
                assert_eq!(log_path.as_deref(), Some("/tmp/old.log"));
            }
            _ => panic!("expected HistorySegment::Task"),
        }
    }

    #[test]
    fn parses_v2_permission_action_and_shell_name_with_camel_case_json() {
        let step = json!({
            "requestedInteraction": {
                "permission": {
                    "resource": {
                        "target": "rm -rf /tmp/demo",
                        "action": "command"
                    },
                    "shellName": "zsh"
                }
            }
        });
        let approval = pending_approval("traj-v2", 9, &step).expect("permission approval");
        assert_eq!(approval.variant, "permission");
        assert!(approval.supports_scope);
        assert_eq!(approval.detail.as_deref(), Some("rm -rf /tmp/demo"));
        assert_eq!(approval.permission_action.as_deref(), Some("command"));
        assert_eq!(approval.shell_name.as_deref(), Some("zsh"));

        let encoded = serde_json::to_value(&approval).unwrap();
        assert_eq!(encoded["permissionAction"], "command");
        assert_eq!(encoded["shellName"], "zsh");

        // Omitted when absent or whitespace-only
        let empty_meta_step = json!({
            "requestedInteraction": {
                "permission": {
                    "resource": {
                        "target": "/repo/src/lib.rs",
                        "action": "   "
                    },
                    "shellName": ""
                }
            }
        });
        let minimal = pending_approval("traj-v2", 10, &empty_meta_step).unwrap();
        assert_eq!(minimal.permission_action, None);
        assert_eq!(minimal.shell_name, None);
        let minimal_json = serde_json::to_value(&minimal).unwrap();
        assert!(minimal_json.get("permissionAction").is_none());
        assert!(minimal_json.get("shellName").is_none());
        assert!(minimal_json.get("mcpServer").is_none());
        assert!(minimal_json.get("mcpTool").is_none());
        assert!(minimal_json.get("targetUrl").is_none());
    }

    #[test]
    fn extracts_mcp_server_tool_and_target_url_for_browser_and_mcp_approvals() {
        let mcp_step = json!({
            "requestedInteraction": { "mcp": {} },
            "mcpTool": {
                "serverName": "anticode-browser",
                "toolCall": {
                    "name": "browser_navigate",
                    "argumentsJson": "{\"url\":\"https://example.com/app\"}"
                }
            }
        });
        let mcp_approval = pending_approval("traj-mcp", 3, &mcp_step).unwrap();
        assert_eq!(mcp_approval.mcp_server.as_deref(), Some("anticode-browser"));
        assert_eq!(mcp_approval.mcp_tool.as_deref(), Some("browser_navigate"));
        assert_eq!(
            mcp_approval.target_url.as_deref(),
            Some("https://example.com/app")
        );
        let encoded = serde_json::to_value(&mcp_approval).unwrap();
        assert_eq!(encoded["mcpServer"], "anticode-browser");
        assert_eq!(encoded["mcpTool"], "browser_navigate");
        assert_eq!(encoded["targetUrl"], "https://example.com/app");

        let v2_mcp_step = json!({
            "requestedInteraction": {
                "permission": {
                    "resource": {
                        "action": "mcp",
                        "target": "anticode-browser:browser_state"
                    }
                }
            }
        });
        let v2_approval = pending_approval("traj-mcp2", 4, &v2_mcp_step).unwrap();
        assert_eq!(v2_approval.mcp_server.as_deref(), Some("anticode-browser"));
        assert_eq!(v2_approval.mcp_tool.as_deref(), Some("browser_state"));

        let legacy_browser = json!({
            "requestedInteraction": {
                "openBrowserUrl": { "url": "http://localhost:5173/" }
            },
            "metadata": { "toolSummary": "Open local dev server" }
        });
        let browser_approval = pending_approval("traj-br", 5, &legacy_browser).unwrap();
        assert_eq!(
            browser_approval.target_url.as_deref(),
            Some("http://localhost:5173/")
        );
    }

    #[test]
    fn maps_approval_policy_to_permission_preset_case_insensitively() {
        assert_eq!(
            approval_policy_to_permission_preset("auto_all"),
            "AGENT_PERMISSION_PRESET_TURBO"
        );
        assert_eq!(
            approval_policy_to_permission_preset("  AUTO_ALL "),
            "AGENT_PERMISSION_PRESET_TURBO"
        );
        assert_eq!(
            approval_policy_to_permission_preset("ask"),
            "AGENT_PERMISSION_PRESET_REQUEST_REVIEW"
        );
        assert_eq!(
            approval_policy_to_permission_preset("auto_safe"),
            "AGENT_PERMISSION_PRESET_REQUEST_REVIEW"
        );
        assert_eq!(
            approval_policy_to_permission_preset("unknown_policy"),
            "AGENT_PERMISSION_PRESET_REQUEST_REVIEW"
        );
        assert_eq!(
            approval_policy_to_permission_preset(""),
            "AGENT_PERMISSION_PRESET_REQUEST_REVIEW"
        );
    }

    #[tokio::test]
    async fn sync_conversation_approval_policy_sends_merged_annotations_and_degrades_gracefully() {
        use std::sync::{Arc, Mutex as StdMutex};
        use tokio::{
            io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let remote = Remote::for_test_rpc(format!("http://{}", listener.local_addr().unwrap()));
        let seen: Arc<StdMutex<Vec<(String, Value)>>> = Arc::new(StdMutex::new(Vec::new()));
        let seen_clone = seen.clone();

        let server = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(&mut socket);
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                let method = line
                    .split_whitespace()
                    .nth(1)
                    .unwrap()
                    .rsplit('/')
                    .next()
                    .unwrap()
                    .to_owned();
                let mut len = 0usize;
                loop {
                    line.clear();
                    assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    let (name, value) = line.split_once(':').unwrap();
                    if name.eq_ignore_ascii_case("content-length") {
                        len = value.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; len];
                reader.read_exact(&mut body).await.unwrap();
                let payload: Value = serde_json::from_slice(&body).unwrap();
                seen_clone.lock().unwrap().push((method, payload.clone()));

                let (status, reply) = if payload["cascadeId"] == "conv-legacy" {
                    (
                        "400 Bad Request",
                        json!({"message": "invalid_argument: unknown field \"permissionPreset\""}),
                    )
                } else {
                    ("200 OK", json!({}))
                };
                let body = reply.to_string();
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let synced_turbo = timeout(
            Duration::from_secs(5),
            sync_conversation_approval_policy(&remote, "conv-turbo", "AUTO_ALL"),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(synced_turbo);

        let synced_review = timeout(
            Duration::from_secs(5),
            sync_conversation_approval_policy(&remote, "conv-safe", "auto_safe"),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(synced_review);

        // Legacy LS error degrades cleanly to Ok(false) without failing caller
        let synced_legacy = timeout(
            Duration::from_secs(5),
            sync_conversation_approval_policy(&remote, "conv-legacy", "auto_all"),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(!synced_legacy);

        // Invalid cascade ID still returns Err without invoking RPC
        assert!(
            sync_conversation_approval_policy(&remote, "   ", "ask")
                .await
                .is_err()
        );
        assert!(
            sync_conversation_approval_policy(&remote, "bad\nid", "ask")
                .await
                .is_err()
        );

        server.abort();

        let recorded = seen.lock().unwrap().clone();
        assert_eq!(recorded.len(), 3);
        assert_eq!(recorded[0].0, "UpdateConversationAnnotations");
        assert_eq!(
            recorded[0].1,
            json!({
                "cascadeId": "conv-turbo",
                "annotations": { "permissionPreset": "AGENT_PERMISSION_PRESET_TURBO" },
                "mergeAnnotations": true
            })
        );
        assert_eq!(recorded[1].0, "UpdateConversationAnnotations");
        assert_eq!(
            recorded[1].1,
            json!({
                "cascadeId": "conv-safe",
                "annotations": { "permissionPreset": "AGENT_PERMISSION_PRESET_REQUEST_REVIEW" },
                "mergeAnnotations": true
            })
        );
        assert_eq!(recorded[2].0, "UpdateConversationAnnotations");
        assert_eq!(
            recorded[2].1,
            json!({
                "cascadeId": "conv-legacy",
                "annotations": { "permissionPreset": "AGENT_PERMISSION_PRESET_TURBO" },
                "mergeAnnotations": true
            })
        );
    }

    #[test]
    fn extract_project_ids_parses_deduplicates_and_caps() {
        let mut raw_ids: Vec<Value> = vec![
            json!(""),
            json!("   "),
            json!("p-1"),
            json!(" p-1 "),
            json!("p-2"),
        ];
        for idx in 0..250 {
            raw_ids.push(json!(format!("extra-{idx}")));
        }
        let ids = extract_project_ids(&json!({ "projectIds": raw_ids }));
        assert_eq!(ids.len(), MAX_DISCOVERED_PROJECT_IDS);
        assert_eq!(ids[0], "p-1");
        assert_eq!(ids[1], "p-2");

        let snake = extract_project_ids(&json!({ "project_ids": ["a", "b", "a"] }));
        assert_eq!(snake, vec!["a", "b"]);
    }

    #[test]
    fn parse_discovered_projects_supports_ls_243_project_pb_and_single_read_project() {
        let batch_resp = json!({
            "projects": [
                {
                    "id": "e2598775-c38b-4c2d-af05-4c8d99605bc5",
                    "name": "one-host-pilot",
                    "projectResources": {
                        "resources": [
                            { "remoteResource": { "url": "https://github.com/org/repo" } },
                            { "google3": { "forkType": "FORK_TYPE_PIPER" } },
                            { "folderUri": "file:///programs/one-host-pilot" }
                        ]
                    },
                    "environments": {
                        "environments": [
                            {
                                "id": "env-1",
                                "name": "default",
                                "resources": {
                                    "resources": [
                                        {
                                            "gitFolder": {
                                                "folderUri": "file:///programs/one-host-pilot",
                                                "defaultBranch": "main"
                                            }
                                        },
                                        {
                                            "gitFolder": {
                                                "folderUri": "file:///programs/shared%20lib"
                                            }
                                        }
                                    ]
                                }
                            }
                        ]
                    },
                    "archived": false
                },
                {
                    "id": "deep-env-only",
                    "name": "DeepEnv",
                    "environments": {
                        "environments": [
                            {
                                "id": "env-deep",
                                "resources": {
                                    "resources": [
                                        {
                                            "gitFolder": {
                                                "folderUri": "file:///home/dev/%E9%A1%B9%E7%9B%AE"
                                            }
                                        }
                                    ]
                                }
                            }
                        ]
                    }
                },
                {
                    "id": "archived-proj",
                    "name": "Archived",
                    "archived": true,
                    "projectResources": {
                        "resources": [{ "folderUri": "file:///tmp/archived" }]
                    }
                }
            ]
        });

        let parsed = parse_discovered_projects(&batch_resp);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "e2598775-c38b-4c2d-af05-4c8d99605bc5");
        assert_eq!(parsed[0].name, "one-host-pilot");
        assert_eq!(parsed[0].path, "/programs/one-host-pilot");
        assert_eq!(
            parsed[0].paths,
            vec!["/programs/one-host-pilot", "/programs/shared lib"]
        );
        assert_eq!(parsed[1].id, "deep-env-only");
        assert_eq!(parsed[1].path, "/home/dev/项目");

        // Single ReadProjectResponse object support + notFoundOnDisk filtering
        let single_ok = parse_discovered_projects(&json!({
            "project": {
                "id": "win-proj",
                "name": "WinApp",
                "projectResources": {
                    "resources": [{ "folderUri": "file:///D:/code/win%20app" }]
                }
            },
            "notFoundOnDisk": false
        }));
        assert_eq!(single_ok.len(), 1);
        assert_eq!(single_ok[0].id, "win-proj");
        assert_eq!(single_ok[0].path, "D:/code/win app");

        let single_missing = parse_discovered_projects(&json!({
            "project": {
                "id": "gone-proj",
                "projectResources": {
                    "resources": [{ "folderUri": "file:///tmp/gone" }]
                }
            },
            "notFoundOnDisk": true
        }));
        assert!(single_missing.is_empty());

        // Deprecated GetWorkspaceInfos with only home/gemini dirs returns empty
        let empty_ws = parse_discovered_projects(&json!({
            "homeDirPath": "/root",
            "homeDirUri": "file:///root",
            "geminiDirUri": "file:///root/.gemini"
        }));
        assert!(empty_ws.is_empty());
    }

    #[test]
    fn parse_discovered_projects_preserves_distinct_project_ids_for_same_path_and_backfills() {
        let projects = parse_discovered_projects(&json!({
            "projects": [
                {
                    "id": "proj-old",
                    "name": "one-host-pilot",
                    "projectResources": {
                        "resources": [{ "folderUri": "file:///programs/one-host-pilot" }]
                    }
                },
                {
                    "id": "proj-new",
                    "name": "one-host-pilot",
                    "projectResources": {
                        "resources": [
                            { "folderUri": "file:///programs/one-host-pilot" },
                            { "folderUri": "file:///programs/extra" }
                        ]
                    }
                }
            ]
        }));
        assert_eq!(projects.len(), 2);
        assert_eq!(projects[0].id, "proj-old");
        assert_eq!(projects[1].id, "proj-new");

        let mut convs = vec![
            ConversationSummary {
                cascade_id: "c1".into(),
                title: "Old".into(),
                step_count: 0,
                status: "idle".into(),
                created_at: None,
                updated_at: None,
                workspace_uris: vec![],
                workspace_paths: vec![],
                project_id: Some("proj-old".into()),
                archived: false,
                pinned: false,
                swarm: None,
            },
            ConversationSummary {
                cascade_id: "c2".into(),
                title: "New".into(),
                step_count: 0,
                status: "idle".into(),
                created_at: None,
                updated_at: None,
                workspace_uris: vec![],
                workspace_paths: vec![],
                project_id: Some("proj-new".into()),
                archived: false,
                pinned: false,
                swarm: None,
            },
            ConversationSummary {
                cascade_id: "c3".into(),
                title: "Unknown".into(),
                step_count: 0,
                status: "idle".into(),
                created_at: None,
                updated_at: None,
                workspace_uris: vec![],
                workspace_paths: vec![],
                project_id: Some("proj-unknown".into()),
                archived: false,
                pinned: false,
                swarm: None,
            },
        ];

        let unmatched = backfill_workspace_paths_from_projects(&mut convs, &projects);
        assert_eq!(convs[0].workspace_paths, vec!["/programs/one-host-pilot"]);
        assert_eq!(
            convs[1].workspace_paths,
            vec!["/programs/one-host-pilot", "/programs/extra"]
        );
        assert!(convs[2].workspace_paths.is_empty());
        assert_eq!(unmatched, vec!["proj-unknown"]);
    }

    #[tokio::test]
    async fn list_discovered_projects_checked_follows_ls_243_and_fallback_chains() {
        use std::sync::{Arc, Mutex as StdMutex};
        use tokio::{
            io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };

        async fn spawn_mock(
            handler: impl Fn(&str, &Value) -> (&'static str, Value) + Send + Sync + 'static,
        ) -> (
            Remote,
            Arc<StdMutex<Vec<(String, Value)>>>,
            tokio::task::JoinHandle<()>,
        ) {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let remote = Remote::for_test_rpc(format!("http://{}", listener.local_addr().unwrap()));
            let seen: Arc<StdMutex<Vec<(String, Value)>>> = Arc::new(StdMutex::new(Vec::new()));
            let seen_clone = seen.clone();
            let handler = Arc::new(handler);
            let server = tokio::spawn(async move {
                loop {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut reader = BufReader::new(&mut socket);
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                        continue;
                    }
                    let method = line
                        .split_whitespace()
                        .nth(1)
                        .unwrap()
                        .rsplit('/')
                        .next()
                        .unwrap()
                        .to_owned();
                    let mut len = 0usize;
                    loop {
                        line.clear();
                        if reader.read_line(&mut line).await.unwrap_or(0) == 0 || line == "\r\n" {
                            break;
                        }
                        if let Some((name, value)) = line.split_once(':')
                            && name.eq_ignore_ascii_case("content-length")
                        {
                            len = value.trim().parse().unwrap();
                        }
                    }
                    let mut body = vec![0; len];
                    reader.read_exact(&mut body).await.unwrap();
                    let payload: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
                    seen_clone.lock().unwrap().push((method.clone(), payload.clone()));
                    let (status, reply) = handler(&method, &payload);
                    let body = reply.to_string();
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                }
            });
            (remote, seen, server)
        }

        // 1. LS 2.43.0: ListProjects -> {"projectIds"} -> ReadProjects({"ids": [...]}) -> skips GetWorkspaceInfos
        let (remote, seen, server) = spawn_mock(|method, payload| match method {
            "ListProjects" => ("200 OK", json!({ "projectIds": ["p-a", "p-b"] })),
            "ReadProjects" => {
                assert_eq!(payload, &json!({ "ids": ["p-a", "p-b"] }));
                (
                    "200 OK",
                    json!({
                        "projects": [
                            {
                                "id": "p-a",
                                "name": "alpha",
                                "projectResources": { "resources": [{ "folderUri": "file:///programs/one-host-pilot" }] }
                            },
                            {
                                "id": "p-b",
                                "name": "alpha-dup-dir",
                                "projectResources": { "resources": [{ "folderUri": "file:///programs/one-host-pilot" }] }
                            }
                        ]
                    }),
                )
            }
            other => panic!("unexpected RPC {other}"),
        })
        .await;
        let fetched = list_discovered_projects_checked(&remote).await;
        server.abort();
        assert!(fetched.succeeded);
        assert_eq!(fetched.projects.len(), 2);
        let calls: Vec<String> = seen.lock().unwrap().iter().map(|(m, _)| m.clone()).collect();
        assert_eq!(calls, vec!["ListProjects", "ReadProjects"]);

        // 2. ReadProjects RPC error -> falls back to ReadProject({"id": ...})
        let (remote, seen, server) = spawn_mock(|method, payload| match method {
            "ListProjects" => ("200 OK", json!({ "projectIds": ["p-1"] })),
            "ReadProjects" => ("404 Not Found", json!({ "message": "unimplemented" })),
            "ReadProject" => {
                assert_eq!(payload, &json!({ "id": "p-1" }));
                (
                    "200 OK",
                    json!({
                        "project": {
                            "id": "p-1",
                            "name": "single",
                            "environments": {
                                "environments": [{
                                    "resources": {
                                        "resources": [{ "gitFolder": { "folderUri": "file:///srv/app" } }]
                                    }
                                }]
                            }
                        }
                    }),
                )
            }
            other => panic!("unexpected RPC {other}"),
        })
        .await;
        let fetched = list_discovered_projects_checked(&remote).await;
        server.abort();
        assert!(fetched.succeeded);
        assert_eq!(fetched.projects.len(), 1);
        assert_eq!(fetched.projects[0].path, "/srv/app");
        let calls: Vec<String> = seen.lock().unwrap().iter().map(|(m, _)| m.clone()).collect();
        assert_eq!(calls, vec!["ListProjects", "ReadProjects", "ReadProject"]);

        // 3. Very old LS: ListProjects fails -> falls back directly to GetWorkspaceInfos (never calls ReadProjects({}))
        let (remote, seen, server) = spawn_mock(|method, _payload| match method {
            "ListProjects" => ("404 Not Found", json!({ "message": "unimplemented" })),
            "GetWorkspaceInfos" => (
                "200 OK",
                json!({
                    "workspaceInfos": [{ "workspaceUri": "file:///legacy/repo" }]
                }),
            ),
            other => panic!("unexpected RPC {other}"),
        })
        .await;
        let fetched = list_discovered_projects_checked(&remote).await;
        server.abort();
        assert!(fetched.succeeded);
        assert_eq!(fetched.projects.len(), 1);
        assert_eq!(fetched.projects[0].path, "/legacy/repo");
        let calls: Vec<String> = seen.lock().unwrap().iter().map(|(m, _)| m.clone()).collect();
        assert_eq!(calls, vec!["ListProjects", "GetWorkspaceInfos"]);
    }
}
