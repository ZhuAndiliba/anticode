use crate::{
    chat::{self, LoadedConversation},
    remote::Remote,
};
use anyhow::{Context, Result, bail};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::ipc::Channel;
use tokio::time::timeout;
use uuid::Uuid;

const DEFAULT_CACHE_TTL_MS: u64 = 300_000;
const MAX_IMAGES_PER_MESSAGE: usize = 10;
const MAX_IMAGE_BASE64_BYTES: usize = 20 * 1024 * 1024;
const MAX_MESSAGE_BYTES: usize = 128 * 1024;
const MAX_DIAGNOSIS_RAW_CHARS: usize = 2000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkResult {
    pub cascade_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestedUserInputResult {
    pub suggested_user_input: String,
    pub step_index: i32,
    pub supported: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditResendResult {
    pub cascade_id: String,
    pub strategy: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reverted_to_step: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommandItem {
    pub name: String,
    pub description: String,
    pub source: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageAttachment {
    #[serde(default)]
    pub name: String,
    pub mime_type: String,
    pub base64: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_language: Option<String>,
    #[serde(default)]
    pub images: Vec<ImageAttachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveActivityEvent {
    pub step_id: String,
    pub kind: String,
    pub label: String,
    pub detail: String,
    pub status: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanStepItem {
    pub title: String,
    pub status: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenGroup {
    pub label: String,
    pub tokens: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamTelemetry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decode_tok_per_sec: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_limit: Option<u64>,
    #[serde(default)]
    pub token_groups: Vec<TokenGroup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_hit_rate: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_expires_at: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorDiagnosis {
    pub category: String,
    pub title: String,
    pub suggestion: String,
    pub raw: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BtwMessage {
    pub id: String,
    pub role: String,
    pub text: String,
    pub created_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BtwSideThread {
    pub id: String,
    pub parent_cascade_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_cascade_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub messages: Vec<BtwMessage>,
    pub created_at: String,
    pub updated_at: String,
}

impl BtwSideThread {
    pub fn new(parent_cascade_id: impl Into<String>, title: impl Into<String>) -> Self {
        let now = crate::logging::now_utc_iso8601();
        let raw_title = title.into();
        let trimmed = raw_title.trim();
        let final_title = if trimmed.is_empty() {
            "侧边追问".to_owned()
        } else {
            chat::truncate_activity(trimmed, 80)
        };
        Self {
            id: Uuid::new_v4().to_string(),
            parent_cascade_id: parent_cascade_id.into(),
            side_cascade_id: None,
            title: final_title,
            collapsed: false,
            messages: Vec::new(),
            created_at: now.clone(),
            updated_at: now,
        }
    }

    pub fn push_message(
        &mut self,
        role: impl Into<String>,
        text: impl Into<String>,
    ) -> &BtwMessage {
        let now = crate::logging::now_utc_iso8601();
        self.updated_at = now.clone();
        self.messages.push(BtwMessage {
            id: Uuid::new_v4().to_string(),
            role: role.into(),
            text: text.into(),
            created_at: now,
        });
        // Safe because we just pushed an element.
        &self.messages[self.messages.len() - 1]
    }

    pub fn build_main_thread_summary(&self) -> String {
        let mut out = String::new();
        out.push_str(&format!("【侧边追问总结】{}\n", self.title));
        for msg in &self.messages {
            let trimmed = msg.text.trim();
            if trimmed.is_empty() {
                continue;
            }
            let prefix = match msg.role.as_str() {
                "user" | "you" => "问：",
                "assistant" => "答：",
                "error" => "错误：",
                _ => "记录：",
            };
            out.push_str(prefix);
            out.push_str(trimmed);
            out.push('\n');
        }
        out.trim_end().to_owned()
    }
}

pub fn parse_btw_threads_json(raw: &str) -> Result<Vec<BtwSideThread>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(trimmed).context("Failed to parse /btw side-chat persistence file")
}

pub fn serialize_btw_threads_json(threads: &[BtwSideThread]) -> Result<String> {
    serde_json::to_string_pretty(threads).context("Failed to serialize /btw side-chat threads")
}

pub async fn load_btw_threads(path: &Path) -> Result<Vec<BtwSideThread>> {
    match tokio::fs::read_to_string(path).await {
        Ok(content) => parse_btw_threads_json(&content),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(err).with_context(|| format!("Failed to read {}", path.display())),
    }
}

pub async fn save_btw_threads(path: &Path, threads: &[BtwSideThread]) -> Result<()> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .with_context(|| format!("Failed to create directory {}", parent.display()))?;
    }
    let data = serialize_btw_threads_json(threads)?;
    tokio::fs::write(path, data)
        .await
        .with_context(|| format!("Failed to write {}", path.display()))?;
    Ok(())
}

pub async fn remove_btw_threads_file(path: &Path) {
    let _ = tokio::fs::remove_file(path).await;
}

pub async fn collect_btw_side_cascade_ids_for_parent(path: &Path) -> Vec<String> {
    let Ok(threads) = load_btw_threads(path).await else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for thread in threads {
        if let Some(id) = thread
            .side_cascade_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if seen.insert(id.to_owned()) {
                out.push(id.to_owned());
            }
        }
    }
    out
}

pub async fn collect_all_btw_side_cascade_ids(btw_dir: &Path) -> HashSet<String> {
    let mut ids = HashSet::new();
    let Ok(mut entries) = tokio::fs::read_dir(btw_dir).await else {
        return ids;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(threads) = load_btw_threads(&path).await else {
            continue;
        };
        for thread in threads {
            if let Some(id) = thread
                .side_cascade_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                ids.insert(id.to_owned());
            }
        }
    }
    ids
}

/// Extracts `side_question_cascade_ids: "<uuid>"` entries from official Antigravity
/// `annotations/*.pbtxt` text so native `/btw` side questions are also hidden from the sidebar.
pub fn extract_annotation_side_question_ids(raw: &str) -> Vec<String> {
    const KEY: &str = "side_question_cascade_ids:";
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in raw.lines() {
        let mut rest = line;
        while let Some(pos) = rest.find(KEY) {
            let after_key = rest[pos + KEY.len()..].trim_start();
            let Some(after_quote) = after_key.strip_prefix('"') else {
                rest = after_key;
                continue;
            };
            let Some(end_quote) = after_quote.find('"') else {
                break;
            };
            let candidate = after_quote[..end_quote].trim();
            if !candidate.is_empty()
                && candidate.len() <= 128
                && candidate
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                && seen.insert(candidate.to_owned())
            {
                out.push(candidate.to_owned());
            }
            rest = &after_quote[end_quote + 1..];
        }
    }
    out
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

// Fork conversation

pub fn build_fork_request(cascade_id: &str, step_index: Option<usize>) -> Result<Value> {
    let cascade_id = chat::validate_cascade_id(cascade_id)?;
    let fork_at: i64 = match step_index {
        Some(idx) => i64::try_from(idx).context("Fork step index is out of range")?,
        None => -1,
    };
    Ok(json!({
        "sourceCascadeId": cascade_id,
        "forkAtStepIndex": fork_at,
        "targetForkWorkspace": 1,
    }))
}

pub fn parse_fork_response(response: &Value) -> Result<ForkResult> {
    let candidate = [
        "newCascadeId",
        "cascadeId",
        "conversationId",
        "forkedCascadeId",
    ]
    .into_iter()
    .find_map(|field| response[field].as_str())
    .or_else(|| response.pointer("/conversation/id").and_then(Value::as_str));
    let raw = candidate.context("语言服务未返回分叉后的新会话 ID。")?;
    let cascade_id = chat::validate_cascade_id(raw)?.to_owned();
    Ok(ForkResult { cascade_id })
}

pub async fn fork_conversation(
    remote: &Remote,
    cascade_id: &str,
    step_index: Option<usize>,
) -> Result<ForkResult> {
    let cascade_id = chat::validate_cascade_id(cascade_id)?;
    let body = build_fork_request(cascade_id, step_index)?;
    let first = remote.unary("ForkConversation", body.clone()).await;
    let resp = match first {
        Ok(resp) => resp,
        Err(first_err) => {
            if chat::load_trajectory(remote, cascade_id).await.is_ok() {
                match remote.unary("ForkConversation", body).await {
                    Ok(resp) => resp,
                    Err(retry_err) => {
                        return Err(format_fork_fallback_error(&retry_err));
                    }
                }
            } else {
                return Err(format_fork_fallback_error(&first_err));
            }
        }
    };
    let forked = parse_fork_response(&resp)?;
    if forked.cascade_id == cascade_id {
        bail!("语言服务返回了原会话 ID，无法分叉。");
    }
    Ok(forked)
}

fn format_fork_fallback_error(err: &anyhow::Error) -> anyhow::Error {
    let msg = format!("{err:#}");
    let lower = msg.to_ascii_lowercase();
    if lower.contains("unimplemented") || lower.contains("404") || lower.contains("not found") {
        anyhow::anyhow!(
            "当前语言服务版本暂不支持原生会话分叉（ForkConversation）。可导出 Markdown 后在目标项目中新建会话继续。原始错误：{msg}"
        )
    } else if lower.contains("invoked subagents") || lower.contains("subagent") {
        anyhow::anyhow!(
            "该会话包含已派生的子代理步骤，当前语言服务限制直接分叉。可选择更早的步骤分叉，或导出 Markdown 后开启新会话。原始错误：{msg}"
        )
    } else {
        anyhow::anyhow!("会话分叉失败：{msg}")
    }
}

// Suggested user input (LS >= 2.43.0)

pub fn unsupported_suggested_user_input() -> SuggestedUserInputResult {
    SuggestedUserInputResult {
        suggested_user_input: String::new(),
        step_index: -1,
        supported: false,
    }
}

pub fn is_suggested_user_input_unsupported_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("unimplemented")
        || lower.contains("404")
        || lower.contains("not found")
        || lower.contains("unknown method")
}

pub fn parse_suggested_user_input_response(response: &Value) -> SuggestedUserInputResult {
    let suggested_user_input = response
        .get("suggestedUserInput")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_owned();
    let step_index = response
        .get("stepIndex")
        .and_then(|v| {
            v.as_i64()
                .and_then(|n| i32::try_from(n).ok())
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i32>().ok()))
        })
        .unwrap_or(-1);
    SuggestedUserInputResult {
        suggested_user_input,
        step_index,
        supported: true,
    }
}

pub async fn get_suggested_user_input(
    remote: &Remote,
    cascade_id: &str,
) -> Result<SuggestedUserInputResult> {
    let cascade_id = chat::validate_cascade_id(cascade_id)?;
    let short_id = &cascade_id[..cascade_id.len().min(8)];
    let resp = match remote
        .unary_with_timeout(
            "GetSuggestedUserInput",
            json!({ "cascadeId": cascade_id }),
            Duration::from_secs(15),
        )
        .await
    {
        Ok(val) => val,
        Err(err) => {
            let msg = format!("{err:#}");
            if is_suggested_user_input_unsupported_message(&msg) {
                crate::logging::info(&format!(
                    "get_suggested_user_input cascade={short_id} supported=false reason={msg}"
                ));
                return Ok(unsupported_suggested_user_input());
            }
            crate::logging::info(&format!(
                "get_suggested_user_input cascade={short_id} err={msg}"
            ));
            return Err(err);
        }
    };
    let parsed = parse_suggested_user_input_response(&resp);
    let raw_keys: Vec<&str> = resp
        .as_object()
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    crate::logging::info(&format!(
        "get_suggested_user_input cascade={short_id} supported=true step_index={} len={} keys={raw_keys:?}",
        parsed.step_index,
        parsed.suggested_user_input.chars().count()
    ));
    Ok(parsed)
}

// Move conversation project

fn strip_wsl_unc_prefix(path: &str) -> Option<String> {
    let normalized = path.replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();
    let rest = if lower.starts_with("//wsl.localhost/") {
        &normalized["//wsl.localhost/".len()..]
    } else if lower.starts_with("//wsl$/") {
        &normalized["//wsl$/".len()..]
    } else {
        return None;
    };
    let mut parts = rest.splitn(2, '/');
    let distro = parts.next()?.trim();
    if distro.is_empty() {
        return None;
    }
    let tail = parts.next().unwrap_or_default().trim_start_matches('/');
    if tail.is_empty() {
        Some("/".to_owned())
    } else {
        Some(format!("/{tail}"))
    }
}

fn has_traversal_segment(raw: &str) -> bool {
    raw.split(['/', '\\']).any(|segment| {
        let trimmed = segment.trim();
        if trimmed == ".." {
            return true;
        }
        let lower = trimmed.to_ascii_lowercase();
        lower == "%2e%2e" || lower == ".%2e" || lower == "%2e."
    })
}

pub fn normalize_project_workspace_uri(project_path: &str) -> Result<String> {
    let trimmed = project_path.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        bail!("请输入有效的绝对项目路径，例如 /home/me/project 或 D:\\code\\project。");
    }
    if has_traversal_segment(trimmed) {
        bail!("项目路径不允许包含上级目录遍历片段（..）。");
    }
    if trimmed.starts_with("file://") {
        let decoded =
            chat::workspace_path_from_uri(trimmed).context("项目工作区 URI 格式无效。")?;
        if has_traversal_segment(&decoded) {
            bail!("项目路径不允许包含上级目录遍历片段（..）。");
        }
        return chat::workspace_uri(&decoded);
    }
    if let Some(wsl_linux_path) = strip_wsl_unc_prefix(trimmed) {
        return chat::workspace_uri(&wsl_linux_path);
    }
    chat::workspace_uri(trimmed)
}

pub async fn move_conversation_project(
    remote: &Remote,
    cascade_id: &str,
    project_path: &str,
) -> Result<String> {
    let uris = move_conversation_workspace(remote, cascade_id, &[project_path.to_owned()]).await?;
    uris.into_iter()
        .next()
        .context("项目工作区路径不能为空。")
}

pub async fn move_conversation_workspace(
    remote: &Remote,
    cascade_id: &str,
    project_paths: &[String],
) -> Result<Vec<String>> {
    let cascade_id = chat::validate_cascade_id(cascade_id)?;
    let mut uris = Vec::new();
    for raw_path in project_paths {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            continue;
        }
        let uri = normalize_project_workspace_uri(trimmed)?;
        if !uris.iter().any(|existing| existing == &uri) {
            uris.push(uri);
        }
    }
    if uris.is_empty() {
        bail!("项目工作区路径不能为空。");
    }

    let primary_uri = uris[0].clone();
    let normalized_primary = chat::workspace_path_from_uri(&primary_uri)
        .unwrap_or_else(|| project_paths[0].trim().to_owned());

    // Best-effort workspace tracking registration for all attached directories.
    for uri in &uris {
        let _ = timeout(
            Duration::from_secs(4),
            remote.unary("AddTrackedWorkspace", json!({"workspace": uri})),
        )
        .await;
    }

    let annotations = json!({
        "workspaceUri": primary_uri,
        "projectPath": normalized_primary,
    });
    let product_body = json!({
        "conversationId": cascade_id,
        "metadata": {
            "workspaceUris": uris,
        },
        "annotations": annotations,
    });

    if let Err(product_err) = remote
        .unary_service(
            "product.v1.ConversationService",
            "UpdateConversation",
            product_body,
        )
        .await
    {
        crate::logging::info(&format!(
            "ConversationService/UpdateConversation workspace move fallback for {cascade_id}: {product_err:#}"
        ));
        if let Err(ann_err) = remote
            .unary(
                "UpdateConversationAnnotations",
                json!({
                    "cascadeId": cascade_id,
                    "annotations": annotations,
                }),
            )
            .await
        {
            crate::logging::info(&format!(
                "UpdateConversationAnnotations workspace move skipped for {cascade_id} (caller should persist local mapping): {ann_err:#}"
            ));
        }
    }

    Ok(uris)
}

// Export conversation Markdown

fn extract_file_refs_from_text(text: &str, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    let mut rest = text;
    while let Some(idx) = rest.find("file://") {
        let candidate = &rest[idx..];
        let end = candidate
            .find(|c: char| c.is_whitespace() || matches!(c, ')' | ']' | '>' | '"' | '\'' | '`'))
            .unwrap_or(candidate.len());
        let raw_ref = candidate[..end].trim_end_matches([',', '.', ';']);
        if !raw_ref.is_empty() {
            let (base_uri, fragment) = match raw_ref.split_once('#') {
                Some((base, frag)) => (base, Some(frag)),
                None => (raw_ref, None),
            };
            let display = match chat::workspace_path_from_uri(base_uri) {
                Some(path) => match fragment {
                    Some(frag) if !frag.is_empty() => format!("{path}#{frag}"),
                    _ => path,
                },
                None => raw_ref.to_owned(),
            };
            if seen.insert(display.clone()) {
                out.push(display);
            }
        }
        rest = &candidate[end.max(7)..];
    }
}

pub fn export_conversation_markdown(
    loaded: &LoadedConversation,
    title: &str,
    include_tools: bool,
) -> String {
    let clean_title = title.trim();
    let heading = if clean_title.is_empty() {
        "未命名对话"
    } else {
        clean_title
    };
    let exported_at = crate::logging::now_utc_iso8601();

    let mut out = String::new();
    out.push_str(&format!("# {heading}\n\n"));
    out.push_str(&format!("- 会话 ID：`{}`\n", loaded.cascade_id));
    out.push_str(&format!("- 当前状态：{}\n", loaded.status));
    out.push_str(&format!("- 总步骤数：{}\n", loaded.step_count));
    out.push_str(&format!("- 导出时间：{exported_at}\n"));
    if !loaded.workspace_paths.is_empty() {
        let joined = loaded
            .workspace_paths
            .iter()
            .map(|p| format!("`{p}`"))
            .collect::<Vec<_>>()
            .join(", ");
        out.push_str(&format!("- 工作区路径：{joined}\n"));
    }
    out.push_str("\n---\n");

    if loaded.messages.is_empty() {
        out.push_str("\n*暂无对话消息*\n");
        return out;
    }

    let mut all_file_refs = Vec::new();
    let mut seen_file_refs = HashSet::new();

    for (idx, msg) in loaded.messages.iter().enumerate() {
        let role_label = match msg.role.as_str() {
            "you" | "user" => "用户",
            "assistant" => "助手",
            "error" => "错误",
            other => other,
        };
        out.push_str(&format!("\n## {} ({})\n\n", role_label, idx + 1));

        let mut turn_file_refs = Vec::new();
        let mut turn_seen = HashSet::new();
        extract_file_refs_from_text(&msg.text, &mut turn_file_refs, &mut turn_seen);

        if include_tools && !msg.activities.is_empty() {
            for item in &msg.activities {
                extract_file_refs_from_text(&item.text, &mut turn_file_refs, &mut turn_seen);
            }
            let tool_summary = if msg.tool_count > 0 {
                format!(
                    "执行轨迹（{} 项活动，{} 次工具调用）",
                    msg.activities.len(),
                    msg.tool_count
                )
            } else {
                format!("执行轨迹（{} 项活动）", msg.activities.len())
            };
            out.push_str("<details>\n");
            out.push_str(&format!("<summary>{tool_summary}</summary>\n\n"));
            for item in &msg.activities {
                let tag = match item.kind.as_str() {
                    "tool" => "工具",
                    "commentary" => "说明",
                    "thinking" => "思考",
                    other => other,
                };
                out.push_str(&format!("- [{tag}] {}\n", item.text.trim()));
            }
            out.push_str("\n</details>\n\n");
        }

        for r in turn_file_refs {
            if seen_file_refs.insert(r.clone()) {
                all_file_refs.push(r);
            }
        }

        let body = msg.text.trim();
        if !body.is_empty() {
            out.push_str(body);
            out.push('\n');
        } else if include_tools && !msg.activities.is_empty() {
            out.push_str("*（本轮仅包含工具调用轨迹）*\n");
        }
    }

    if include_tools && !all_file_refs.is_empty() {
        out.push_str("\n---\n\n## 参考文件\n\n");
        for file_ref in all_file_refs {
            out.push_str(&format!("- `{file_ref}`\n"));
        }
    }

    out
}

// Slash commands

pub fn builtin_slash_commands() -> Vec<SlashCommandItem> {
    vec![
        SlashCommandItem {
            name: "/goal".into(),
            description: "设定或更新当前对话的置顶任务目标".into(),
            source: "builtin".into(),
        },
        SlashCommandItem {
            name: "/btw".into(),
            description: "在不打断主线程的情况下发起侧边追问".into(),
            source: "builtin".into(),
        },
        SlashCommandItem {
            name: "/compact".into(),
            description: "压缩当前对话历史以释放上下文窗口".into(),
            source: "builtin".into(),
        },
        SlashCommandItem {
            name: "/code-review".into(),
            description: "对当前变更或指定文件执行代码审查".into(),
            source: "builtin".into(),
        },
    ]
}

fn normalize_slash_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    if trimmed.starts_with('/') {
        Some(trimmed.to_owned())
    } else {
        Some(format!("/{trimmed}"))
    }
}

fn normalize_slash_source(raw: Option<&str>) -> String {
    match raw.unwrap_or_default() {
        "SLASH_COMMAND_TYPE_SKILL" | "skill" => "skill".into(),
        "SLASH_COMMAND_TYPE_WORKFLOW" | "workflow" => "workflow".into(),
        "SLASH_COMMAND_TYPE_BUILTIN" | "builtin" => "builtin".into(),
        "SLASH_COMMAND_TYPE_PROMPT" | "prompt" => "prompt".into(),
        other if !other.trim().is_empty() => other
            .trim()
            .strip_prefix("SLASH_COMMAND_TYPE_")
            .unwrap_or(other.trim())
            .to_ascii_lowercase(),
        _ => "remote".into(),
    }
}

pub fn parse_slash_commands(response: &Value) -> Vec<SlashCommandItem> {
    let mut items = Vec::new();
    let mut seen = HashSet::new();

    let entries = response["commands"]
        .as_array()
        .or_else(|| response["slashCommands"].as_array())
        .into_iter()
        .flatten();

    for entry in entries {
        let raw_name = entry
            .pointer("/info/name")
            .or_else(|| entry.get("name"))
            .and_then(Value::as_str);
        let Some(name) = raw_name.and_then(normalize_slash_name) else {
            continue;
        };
        let key = name.to_ascii_lowercase();
        if !seen.insert(key) {
            continue;
        }
        let description = entry
            .pointer("/info/description")
            .or_else(|| entry.get("description"))
            .or_else(|| entry.pointer("/info/summary"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| chat::truncate_activity(s, 140))
            .unwrap_or_else(|| format!("执行 {name} 命令"));
        let source = normalize_slash_source(
            entry["type"]
                .as_str()
                .or_else(|| entry.pointer("/info/source").and_then(Value::as_str))
                .or_else(|| entry["source"].as_str()),
        );
        items.push(SlashCommandItem {
            name,
            description,
            source,
        });
    }

    for builtin in builtin_slash_commands() {
        if seen.insert(builtin.name.to_ascii_lowercase()) {
            items.push(builtin);
        }
    }

    items
}

pub async fn get_slash_commands(
    remote: &Remote,
    project: Option<&str>,
) -> Result<Vec<SlashCommandItem>> {
    let mut body = serde_json::Map::new();
    if let Some(proj) = project.map(str::trim).filter(|p| !p.is_empty())
        && let Ok(uri) = normalize_project_workspace_uri(proj)
    {
        body.insert("workspaceUri".into(), json!(uri));
    }

    // `GetSlashCommands` often expects a requestedModel in `cascadeConfig`.
    if let Ok(Ok(status)) = timeout(
        Duration::from_secs(3),
        remote.unary("GetUserStatus", json!({})),
    )
    .await
        && let Some(first_model) = chat::models(&status).first()
        && let Ok(cfg) = build_cascade_config(&first_model.id, None, None, None)
    {
        body.insert("cascadeConfig".into(), cfg);
    }

    match timeout(
        Duration::from_secs(5),
        remote.unary("GetSlashCommands", Value::Object(body)),
    )
    .await
    {
        Ok(Ok(resp)) => Ok(parse_slash_commands(&resp)),
        Ok(Err(err)) => {
            crate::logging::info(&format!(
                "GetSlashCommands fallback to built-in commands: {err:#}"
            ));
            Ok(builtin_slash_commands())
        }
        Err(_) => {
            crate::logging::info("GetSlashCommands timed out; using built-in commands");
            Ok(builtin_slash_commands())
        }
    }
}

// Multimodal image & reasoning effort payload builders

pub fn normalize_effort(raw: &str) -> Result<(&'static str, &'static str, u32)> {
    let clean = raw.trim().to_ascii_lowercase().replace([' ', '_'], "-");
    match clean.as_str() {
        "minimal" => Ok(("minimal", "REASONING_EFFORT_MINIMAL", 1024)),
        "low" => Ok(("low", "REASONING_EFFORT_LOW", 2048)),
        "medium" | "med" | "default" => Ok(("medium", "REASONING_EFFORT_MEDIUM", 8192)),
        "high" => Ok(("high", "REASONING_EFFORT_HIGH", 16384)),
        "xhigh" | "extra-high" | "max" => Ok(("xhigh", "REASONING_EFFORT_XHIGH", 32768)),
        _ => bail!("不支持的推理强度选项：{raw}（可选：low、medium、high、xhigh）。"),
    }
}

pub fn approval_policy_to_v1_auto_execution(approval_policy: Option<&str>) -> &'static str {
    match approval_policy.map(chat::normalize_approval_policy) {
        Some("auto_all") => "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
        _ => "CASCADE_COMMANDS_AUTO_EXECUTION_OFF",
    }
}

pub fn build_cascade_config(
    model: &str,
    effort: Option<&str>,
    response_language: Option<&str>,
    approval_policy: Option<&str>,
) -> Result<Value> {
    if !model.starts_with("MODEL_") || model.len() > 128 || model.chars().any(char::is_control) {
        bail!("Choose a model from this host's catalog.");
    }
    let auto_execution_policy = approval_policy_to_v1_auto_execution(approval_policy);
    let mut planner = json!({
        "requestedModel": {"model": model},
        "conversational": {
            "plannerMode": "CONVERSATIONAL_PLANNER_MODE_DEFAULT",
            "agenticMode": true
        },
        "toolConfig": {
            "runCommand": {
                "autoCommandConfig": {
                    "autoExecutionPolicy": auto_execution_policy
                }
            }
        }
    });
    if let Some(raw_effort) = effort.map(str::trim).filter(|s| !s.is_empty()) {
        let (canonical, proto_enum, thinking_budget) = normalize_effort(raw_effort)?;
        planner["reasoningConfig"] = json!({
            "effort": canonical,
            "reasoningEffort": proto_enum,
            "thinkingBudget": thinking_budget,
        });
    }
    if let Some(clean_lang) = response_language
        .map(crate::ssh::sanitize_response_language)
        .filter(|s| !s.is_empty())
    {
        planner["responseLanguage"] = Value::String(clean_lang);
    }
    Ok(json!({ "plannerConfig": planner }))
}

fn sanitize_image_mime(mime: &str) -> Result<String> {
    let clean = mime.trim().to_ascii_lowercase();
    if !clean.starts_with("image/")
        || clean.len() > 64
        || !clean
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'+' | b'.'))
    {
        bail!("仅支持合法的图片 MIME 类型（如 image/png、image/jpeg、image/webp）。");
    }
    Ok(clean)
}

fn sanitize_image_base64(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    let without_prefix = if let Some(rest) = trimmed.strip_prefix("data:") {
        match rest.split_once(";base64,") {
            Some((_, data)) => data,
            None => bail!("图片 Data URL 缺少 ;base64, 数据段。"),
        }
    } else {
        trimmed
    };
    let compact: String = without_prefix
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    if compact.is_empty() {
        bail!("图片附件数据为空。");
    }
    if compact.len() > MAX_IMAGE_BASE64_BYTES {
        bail!("单张图片编码体积超出上限（20 MiB）。");
    }
    base64::engine::general_purpose::STANDARD
        .decode(&compact)
        .context("图片附件不是有效的 Base64 编码。")?;
    Ok(compact)
}

fn sanitize_image_name(raw: &str, index: usize) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(120)
        .collect();
    if cleaned.is_empty() {
        format!("image-{index}")
    } else {
        cleaned
    }
}

pub fn build_media_parts(images: &[ImageAttachment]) -> Result<Vec<Value>> {
    if images.len() > MAX_IMAGES_PER_MESSAGE {
        bail!("单条消息最多附带 {MAX_IMAGES_PER_MESSAGE} 张图片。");
    }
    let mut media = Vec::with_capacity(images.len());
    for (i, image) in images.iter().enumerate() {
        let num = i + 1;
        let mime_type = sanitize_image_mime(&image.mime_type)?;
        let inline_data = sanitize_image_base64(&image.base64)?;
        let name = sanitize_image_name(&image.name, num);
        media.push(json!({
            "mimeType": mime_type,
            "inlineData": inline_data,
            "description": format!("[Image #{num}] {name}"),
        }));
    }
    Ok(media)
}

pub fn parse_leading_slash_command(input: &str) -> Option<(String, String)> {
    let trimmed = input.trim();
    let rest = trimmed.strip_prefix('/')?;
    if rest.is_empty() {
        return None;
    }
    let split_idx = rest
        .find(|c: char| c.is_whitespace())
        .unwrap_or(rest.len());
    let name = &rest[..split_idx];
    if name.is_empty()
        || name.len() > 64
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':'))
    {
        return None;
    }
    let trailing = rest[split_idx..].trim().to_owned();
    Some((name.to_ascii_lowercase(), trailing))
}

pub fn build_send_user_message_payload_with_slash(
    cascade_id: &str,
    input: &str,
    config: Value,
    opts: &SendOptions,
    slash_info: Option<&Value>,
    trailing_text: Option<&str>,
) -> Result<Value> {
    let cascade_id = chat::validate_cascade_id(cascade_id)?;
    if input.len() > MAX_MESSAGE_BYTES {
        bail!("Enter a non-empty message under 128 KiB.");
    }
    let media = build_media_parts(&opts.images)?;
    if slash_info.is_none() && input.trim().is_empty() && media.is_empty() {
        bail!("Enter a non-empty message under 128 KiB.");
    }

    let items = if let Some(info) = slash_info {
        let mut out = vec![json!({
            "item": {
                "slashCommand": {
                    "info": info,
                }
            }
        })];
        let trailing = trailing_text.map(str::trim).unwrap_or("");
        if !trailing.is_empty() {
            out.push(json!({"text": format!(" {trailing}")}));
        } else if !media.is_empty() {
            let placeholders = (1..=media.len())
                .map(|idx| format!("[Image #{idx}]"))
                .collect::<Vec<_>>()
                .join(" ");
            out.push(json!({"text": format!(" {placeholders}")}));
        }
        out
    } else if input.trim().is_empty() {
        let placeholders = (1..=media.len())
            .map(|idx| format!("[Image #{idx}]"))
            .collect::<Vec<_>>()
            .join(" ");
        vec![json!({"text": placeholders})]
    } else {
        vec![json!({"text": input})]
    };

    let mut body = json!({
        "cascadeId": cascade_id,
        "items": items,
        "cascadeConfig": config,
    });
    if !media.is_empty() {
        body["media"] = Value::Array(media);
    }
    Ok(body)
}

pub fn build_send_user_message_payload(
    cascade_id: &str,
    input: &str,
    config: Value,
    opts: &SendOptions,
) -> Result<Value> {
    build_send_user_message_payload_with_slash(cascade_id, input, config, opts, None, None)
}

pub fn is_effort_field_rejected_error(err: &anyhow::Error) -> bool {
    let lower = format!("{err:#}").to_ascii_lowercase();
    (lower.contains("unknown field")
        || lower.contains("invalid_argument")
        || lower.contains("invalid argument")
        || lower.contains("unmarshal"))
        && (lower.contains("reasoning") || lower.contains("effort") || lower.contains("thinking"))
}

pub fn is_response_language_field_rejected_error(err: &anyhow::Error) -> bool {
    let lower = format!("{err:#}").to_ascii_lowercase();
    (lower.contains("unknown field")
        || lower.contains("invalid_argument")
        || lower.contains("invalid argument")
        || lower.contains("unmarshal"))
        && (lower.contains("responselanguage") || lower.contains("response_language"))
}

#[allow(clippy::too_many_arguments)]
pub async fn send_user_cascade_message_with_fallback(
    remote: &Remote,
    cascade_id: &str,
    input: &str,
    model: &str,
    initial_config: Value,
    opts: &SendOptions,
    slash_info: Option<&Value>,
    trailing_text: Option<&str>,
) -> Result<()> {
    let mut current_effort = if initial_config
        .pointer("/plannerConfig/reasoningConfig")
        .is_some()
    {
        opts.effort.as_deref()
    } else {
        None
    };
    let mut current_lang = initial_config
        .pointer("/plannerConfig/responseLanguage")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut current_config = initial_config;

    for _ in 0..3 {
        let payload = build_send_user_message_payload_with_slash(
            cascade_id,
            input,
            current_config,
            opts,
            slash_info,
            trailing_text,
        )?;
        match remote.unary("SendUserCascadeMessage", payload).await {
            Ok(_) => return Ok(()),
            Err(err) => {
                let drop_effort =
                    current_effort.is_some() && is_effort_field_rejected_error(&err);
                let drop_lang = current_lang.is_some()
                    && is_response_language_field_rejected_error(&err);
                if !drop_effort && !drop_lang {
                    return Err(err);
                }
                if drop_effort {
                    current_effort = None;
                }
                if drop_lang {
                    current_lang = None;
                }
                current_config = build_cascade_config(
                    model,
                    current_effort,
                    current_lang.as_deref(),
                    opts.approval_policy.as_deref(),
                )?;
            }
        }
    }
    unreachable!("at most two optional plannerConfig fields can be stripped")
}

// Edit & Resend

pub fn build_revert_step_request(cascade_id: &str, step_index: usize) -> Result<Value> {
    let cascade_id = chat::validate_cascade_id(cascade_id)?;
    let revert_to = step_index.saturating_sub(1);
    let revert_to_u32 = u32::try_from(revert_to).context("Step index is out of range")?;
    Ok(json!({
        "cascadeId": cascade_id,
        "stepIndex": revert_to_u32,
        "conversationOnly": true,
    }))
}

async fn prepare_edit_target(
    remote: &Remote,
    cascade_id: &str,
    step_index: usize,
) -> Result<EditResendResult> {
    let cascade_id = chat::validate_cascade_id(cascade_id)?;
    // Best-effort cancel any in-flight generation before rewinding.
    let _ = chat::cancel(remote, cascade_id).await;

    let reverted_to_step = Some(step_index.saturating_sub(1));
    let revert_body = build_revert_step_request(cascade_id, step_index)?;
    let revert_err = match remote.unary("RevertToCascadeStep", revert_body).await {
        Ok(_) => {
            return Ok(EditResendResult {
                cascade_id: cascade_id.to_owned(),
                strategy: "revert".into(),
                reverted_to_step,
            });
        }
        Err(err) => err,
    };

    if step_index > 0 {
        crate::logging::info(&format!(
            "RevertToCascadeStep failed for {cascade_id} at step {step_index}: {revert_err:#}; trying ForkConversation fallback"
        ));
        let forked = fork_conversation(remote, cascade_id, reverted_to_step)
            .await
            .with_context(|| format!(
                "无法回退到步骤 {step_index} 并重发消息（RevertToCascadeStep 与分叉回退均不可用）：{revert_err:#}"
            ))?;
        return Ok(EditResendResult {
            cascade_id: forked.cascade_id,
            strategy: "fork".into(),
            reverted_to_step,
        });
    }

    // A failed first-step revert falls back to a new conversation without deleting the source.
    let loaded = chat::load_conversation(remote, cascade_id)
        .await
        .context("无法从首条消息回退重发：语言服务不支持回退且无法读取原会话信息。")?;
    let fresh_id = chat::start_with_paths(remote, &loaded.workspace_paths).await?;
    let fresh_id = chat::validate_cascade_id(&fresh_id)?;
    if fresh_id == cascade_id {
        bail!("语言服务返回了原会话 ID，无法在新会话中重发。");
    }
    Ok(EditResendResult {
        cascade_id: fresh_id.to_owned(),
        strategy: "recreate".into(),
        reverted_to_step,
    })
}

pub async fn edit_and_resend(
    remote: &Remote,
    cascade_id: &str,
    step_index: usize,
    text: &str,
    model: &str,
    opts: SendOptions,
) -> Result<EditResendResult> {
    let cascade_id = chat::validate_cascade_id(cascade_id)?;
    let config = build_cascade_config(
        model,
        opts.effort.as_deref(),
        opts.response_language.as_deref(),
        opts.approval_policy.as_deref(),
    )?;
    // Validate text + images upfront before mutating remote trajectory state!
    let _ = build_send_user_message_payload(cascade_id, text, config.clone(), &opts)?;

    let target = prepare_edit_target(remote, cascade_id, step_index).await?;
    if let Some(policy) = opts
        .approval_policy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let _ = chat::sync_conversation_approval_policy(remote, &target.cascade_id, policy).await;
    }
    send_user_cascade_message_with_fallback(
        remote,
        &target.cascade_id,
        text,
        model,
        config,
        &opts,
        None,
        None,
    )
    .await?;
    Ok(target)
}

#[allow(clippy::too_many_arguments)]
pub async fn edit_and_resend_streaming(
    remote: &Remote,
    cascade_id: &str,
    project: &str,
    step_index: usize,
    text: &str,
    model: &str,
    opts: SendOptions,
    stream: Channel<chat::ChatEvent>,
) -> Result<EditResendResult> {
    let cascade_id = chat::validate_cascade_id(cascade_id)?;
    let config = build_cascade_config(
        model,
        opts.effort.as_deref(),
        opts.response_language.as_deref(),
        opts.approval_policy.as_deref(),
    )?;
    let _ = build_send_user_message_payload(cascade_id, text, config, &opts)?;

    let target = prepare_edit_target(remote, cascade_id, step_index).await?;
    if let Some(policy) = opts
        .approval_policy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let _ = chat::sync_conversation_approval_policy(remote, &target.cascade_id, policy).await;
    }
    stream.send(chat::ChatEvent::Started {
        cascade_id: target.cascade_id.clone(),
    })?;
    chat::send_message(
        remote,
        &target.cascade_id,
        project,
        model,
        text.to_owned(),
        opts,
        stream,
    )
    .await?;
    Ok(target)
}

// Live activity extraction

fn normalize_step_status(step: &Value) -> String {
    match step["status"].as_str().unwrap_or_default() {
        "CORTEX_STEP_STATUS_RUNNING"
        | "CORTEX_STEP_STATUS_GENERATING"
        | "CORTEX_STEP_STATUS_IN_PROGRESS" => "running".into(),
        "CORTEX_STEP_STATUS_DONE" | "CORTEX_STEP_STATUS_COMPLETED" => "done".into(),
        "CORTEX_STEP_STATUS_WAITING" | "CORTEX_STEP_STATUS_WAITING_FOR_USER" => "waiting".into(),
        "CORTEX_STEP_STATUS_ERROR" | "CORTEX_STEP_STATUS_FAILED" => "failed".into(),
        "CORTEX_STEP_STATUS_CANCELED"
        | "CORTEX_STEP_STATUS_CANCELLED"
        | "CORTEX_STEP_STATUS_INTERRUPTED" => "canceled".into(),
        "CORTEX_STEP_STATUS_PENDING" | "CORTEX_STEP_STATUS_QUEUED" => "pending".into(),
        _ => {
            if chat::step_error(step).is_some() {
                "failed".into()
            } else {
                "done".into()
            }
        }
    }
}

fn extract_partial_tool_args(raw: &str) -> Option<Value> {
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut depth = 0usize;
    let mut map = serde_json::Map::new();

    let parse_string = |start: usize| -> Option<(String, usize)> {
        if start >= len || bytes[start] != b'"' {
            return None;
        }
        let mut idx = start + 1;
        let mut escaped = false;
        while idx < len {
            let b = bytes[idx];
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                let parsed = serde_json::from_str::<String>(&raw[start..=idx]).ok()?;
                return Some((parsed, idx + 1));
            }
            idx += 1;
        }
        None
    };

    while i < len {
        match bytes[i] {
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b'"' => {
                let Some((key, mut next)) = parse_string(i) else {
                    break;
                };
                if depth == 1 {
                    while next < len && bytes[next].is_ascii_whitespace() {
                        next += 1;
                    }
                    if next < len && bytes[next] == b':' {
                        next += 1;
                        while next < len && bytes[next].is_ascii_whitespace() {
                            next += 1;
                        }
                        if next < len && bytes[next] == b'"' {
                            if let Some((val, after_val)) = parse_string(next) {
                                map.insert(key, Value::String(val));
                                i = after_val;
                                continue;
                            }
                            break;
                        }
                    }
                }
                i = next;
            }
            _ => i += 1,
        }
    }

    if map.is_empty() {
        None
    } else {
        Some(Value::Object(map))
    }
}

fn parse_tool_args_json(step: &Value) -> Option<Value> {
    for ptr in [
        "/metadata/toolCall/argumentsJson",
        "/generic/toolCall/argumentsJson",
        "/generic/argumentsJson",
        "/mcpToolCall/argumentsJson",
        "/mcpTool/toolCall/argumentsJson",
    ] {
        if let Some(raw) = step.pointer(ptr).and_then(Value::as_str) {
            if let Ok(val) = serde_json::from_str::<Value>(raw) {
                return Some(val);
            }
            if let Some(partial) = extract_partial_tool_args(raw) {
                return Some(partial);
            }
        }
    }
    for ptr in [
        "/generic/arguments",
        "/generic/args",
        "/mcpToolCall/arguments",
    ] {
        if let Some(val) = step.pointer(ptr)
            && val.is_object()
        {
            return Some(val.clone());
        }
    }
    None
}

fn friendly_tool_activity(
    tool: &str,
    args: Option<&Value>,
    meta_summary: Option<&str>,
) -> Option<(String, String, String)> {
    let trimmed = tool.trim();
    let clean_name = trimmed.strip_prefix("default_api:").unwrap_or(trimmed);
    let lower = clean_name.to_ascii_lowercase();
    if lower == "update_steps" {
        return None;
    }
    if lower == "update_focus" {
        let focus = args
            .and_then(|v| v.get("focus").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        return Some((
            "focus".into(),
            chat::truncate_activity(focus, 96),
            String::new(),
        ));
    }
    let arg_summary = args
        .and_then(|v| v.get("toolSummary").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let summary = arg_summary.or(meta_summary);
    let path_arg = args
        .and_then(|v| {
            v.get("Path")
                .or_else(|| v.get("path"))
                .or_else(|| v.get("targetFile"))
                .or_else(|| v.get("TargetFile"))
                .or_else(|| v.get("directoryPath"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if lower.contains("read_file")
        || lower.contains("read_slices")
        || lower.contains("quick_outline")
        || lower.contains("view_file")
    {
        let detail = path_arg
            .map(chat::short_path_label)
            .or_else(|| summary.map(|s| chat::truncate_activity(s, 80)))
            .unwrap_or_default();
        return Some(("read".into(), "读取文件".into(), detail));
    }
    if lower.contains("write_file") || lower.contains("write_to_file") {
        let detail = path_arg
            .map(chat::short_path_label)
            .or_else(|| summary.map(|s| chat::truncate_activity(s, 80)))
            .unwrap_or_default();
        return Some(("edit".into(), "写入文件".into(), detail));
    }
    if lower.contains("edit_file")
        || lower.contains("apply_edits")
        || lower.contains("replace_file")
    {
        let detail = path_arg
            .map(chat::short_path_label)
            .or_else(|| summary.map(|s| chat::truncate_activity(s, 80)))
            .unwrap_or_default();
        return Some(("edit".into(), "编辑文件".into(), detail));
    }
    if lower == "list_dir" || lower.ends_with("_list_dir") {
        let detail = path_arg
            .map(chat::short_path_label)
            .or_else(|| summary.map(|s| chat::truncate_activity(s, 80)))
            .unwrap_or_default();
        return Some(("list".into(), "列出目录".into(), detail));
    }
    if lower.contains("search") || lower.contains("grep") || lower.contains("find") {
        let detail = summary
            .or_else(|| args.and_then(|v| v.get("query").and_then(Value::as_str)))
            .map(|s| chat::truncate_activity(s, 80))
            .unwrap_or_default();
        return Some(("search".into(), "检索代码".into(), detail));
    }
    if lower.contains("run_command") || lower.contains("run_checks") {
        let detail = summary
            .or_else(|| args.and_then(|v| v.get("CommandLine").and_then(Value::as_str)))
            .map(|s| chat::truncate_activity(s, 96))
            .unwrap_or_default();
        return Some(("command".into(), "运行命令".into(), detail));
    }
    if lower.contains("invoke_subagent") {
        let detail = args
            .and_then(|v| {
                v.get("Role")
                    .or_else(|| v.get("role"))
                    .and_then(Value::as_str)
            })
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(summary)
            .map(|s| chat::truncate_activity(s, 80))
            .unwrap_or_default();
        return Some(("agent".into(), "启动子 Agent".into(), detail));
    }
    if lower == "swarm" {
        let detail = args
            .and_then(|v| {
                v.get("name")
                    .or_else(|| v.get("title"))
                    .or_else(|| v.get("action"))
                    .and_then(Value::as_str)
            })
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(summary)
            .map(|s| chat::truncate_activity(s, 80))
            .unwrap_or_default();
        return Some(("agent".into(), "管理蜂群".into(), detail));
    }
    if lower == "read_board" {
        let detail = summary
            .map(|s| chat::truncate_activity(s, 80))
            .unwrap_or_default();
        return Some(("agent".into(), "查看蜂群看板".into(), detail));
    }
    if lower == "post_message" {
        let detail = summary
            .map(|s| chat::truncate_activity(s, 80))
            .unwrap_or_default();
        return Some(("agent".into(), "发送蜂群消息".into(), detail));
    }
    if lower == "swarm_wait" {
        let detail = summary
            .map(|s| chat::truncate_activity(s, 80))
            .unwrap_or_default();
        return Some(("agent".into(), "等待蜂群消息".into(), detail));
    }

    let label = if let Some(s) = summary {
        chat::truncate_activity(s, 96)
    } else {
        clean_name.to_owned()
    };
    let detail = if summary.is_some() {
        String::new()
    } else {
        path_arg.map(chat::short_path_label).unwrap_or_default()
    };
    Some(("tool".into(), label, detail))
}

pub fn extract_live_activity_step(step_index: usize, step: &Value) -> Option<LiveActivityEvent> {
    let step_id = step["stepId"]
        .as_str()
        .or_else(|| step["id"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("step-{step_index}"));
    let status = normalize_step_status(step);

    if let Some(cmd) = step
        .pointer("/runCommand/commandLine")
        .or_else(|| step.pointer("/runCommand/proposedCommandLine"))
        .or_else(|| step.pointer("/runCommand/command"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Some(LiveActivityEvent {
            step_id,
            kind: "command".into(),
            label: "运行命令".into(),
            detail: chat::truncate_activity(cmd, 120),
            status,
        });
    }

    for (ptr, kind, label, is_path) in [
        ("/viewFile/absolutePathUri", "read", "查看文件", true),
        ("/viewFile/path", "read", "查看文件", true),
        ("/readFile/absolutePathUri", "read", "读取文件", true),
        ("/readFile/path", "read", "读取文件", true),
        ("/writeToFile/targetFile", "edit", "写入文件", true),
        ("/writeToFile/path", "edit", "写入文件", true),
        ("/codeAction/targetFile", "edit", "编辑文件", true),
        ("/replaceFileContent/targetFile", "edit", "编辑文件", true),
        (
            "/multiReplaceFileContent/targetFile",
            "edit",
            "编辑文件",
            true,
        ),
        ("/editFile/path", "edit", "编辑文件", true),
        ("/listDir/directoryPath", "search", "列出目录", true),
        ("/findByName/pattern", "search", "查找文件", false),
        ("/grepSearch/query", "search", "搜索代码", false),
        ("/searchWeb/query", "search", "搜索网页", false),
    ] {
        if let Some(target) = step
            .pointer(ptr)
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            let detail = if is_path {
                chat::short_path_label(target)
            } else {
                chat::truncate_activity(target, 96)
            };
            return Some(LiveActivityEvent {
                step_id,
                kind: kind.into(),
                label: label.into(),
                detail,
                status,
            });
        }
    }

    let meta_summary = step
        .pointer("/metadata/toolSummary")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let tool_args = parse_tool_args_json(step);

    if let Some(tool) = step
        .pointer("/metadata/toolCall/name")
        .or_else(|| step.pointer("/mcpToolCall/toolName"))
        .or_else(|| step.pointer("/mcpTool/toolCall/name"))
        .or_else(|| step.pointer("/generic/toolCall/name"))
        .or_else(|| step.pointer("/generic/toolName"))
        .or_else(|| step.pointer("/generic/name"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        let (kind, label, detail) = friendly_tool_activity(tool, tool_args.as_ref(), meta_summary)?;
        return Some(LiveActivityEvent {
            step_id,
            kind,
            label,
            detail,
            status,
        });
    }

    // Planner streaming toolCalls & thinking (skip duplicating commentary already streamed into message.text).
    if let Some(planner) = step.get("plannerResponse") {
        let has_response = chat::answer(step).is_some();

        // 1. While the planner step is still running/generating, surface the latest in-flight toolCall
        // (e.g. model generating large edit_file/write_file/swarm args before the tool step exists).
        if status == "running" {
            let tool_calls = planner
                .get("toolCalls")
                .or_else(|| planner.get("tool_calls"))
                .and_then(Value::as_array);
            if let Some(calls) = tool_calls {
                for call in calls.iter().rev() {
                    let Some(name) = call
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let raw_args = call
                        .get("argumentsJson")
                        .or_else(|| call.get("arguments"))
                        .and_then(Value::as_str);
                    let parsed_args = call
                        .get("argumentsJson")
                        .and_then(Value::as_str)
                        .and_then(|s| serde_json::from_str::<Value>(s).ok())
                        .or_else(|| call.get("arguments").filter(|v| v.is_object()).cloned())
                        .or_else(|| raw_args.and_then(extract_partial_tool_args));
                    if let Some((kind, label, detail)) =
                        friendly_tool_activity(name, parsed_args.as_ref(), meta_summary)
                    {
                        return Some(LiveActivityEvent {
                            step_id,
                            kind,
                            label,
                            detail,
                            status,
                        });
                    }
                }
            }
        }

        // 2. Planner thinking: only mark as "running" / "思考中" before response text has started.
        // Once response prose starts streaming in this same plannerResponse, do not emit a stale
        // running thinking row underneath live text.
        let thinking = planner["thinking"]
            .as_str()
            .or_else(|| planner["thought"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if let Some(thought) = thinking {
            if !has_response {
                let label = if status == "running" {
                    "思考中"
                } else {
                    "已思考"
                };
                return Some(LiveActivityEvent {
                    step_id,
                    kind: "thinking".into(),
                    label: label.into(),
                    detail: chat::truncate_activity(thought, 120),
                    status,
                });
            }
            return None;
        }

        // 3. Running plannerResponse with neither response, toolCalls, nor thinking text yet
        // (e.g. TTFT or models that do not expose reasoning tokens).
        if status == "running" && !has_response {
            return Some(LiveActivityEvent {
                step_id,
                kind: "thinking".into(),
                label: "思考中".into(),
                detail: String::new(),
                status,
            });
        }
        return None;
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

    if let Some(s) = meta_summary {
        return Some(LiveActivityEvent {
            step_id,
            kind: "step".into(),
            label: chat::truncate_activity(s, 96),
            detail: String::new(),
            status,
        });
    }

    let nice = step_type
        .strip_prefix("CORTEX_STEP_TYPE_")
        .unwrap_or(step_type)
        .to_ascii_lowercase()
        .replace('_', " ");
    if nice.is_empty() || nice == "generic" {
        return Some(LiveActivityEvent {
            step_id,
            kind: "tool".into(),
            label: "调用工具".into(),
            detail: String::new(),
            status,
        });
    }
    Some(LiveActivityEvent {
        step_id,
        kind: "step".into(),
        label: nice,
        detail: String::new(),
        status,
    })
}

pub fn update_live_activities(
    activities: &mut BTreeMap<usize, LiveActivityEvent>,
    trajectory: &Value,
    offset: usize,
) -> bool {
    let mut changed = false;
    let mut max_seen_index: Option<usize> = None;
    for (index, step) in chat::update_steps(trajectory).filter(|(index, _)| *index >= offset) {
        max_seen_index = Some(max_seen_index.map_or(index, |prev| prev.max(index)));
        if let Some(event) = extract_live_activity_step(index, step)
            && activities.get(&index) != Some(&event)
        {
            activities.insert(index, event);
            changed = true;
        }
    }
    if let Some(highest) = max_seen_index {
        for (&idx, ev) in activities.iter_mut() {
            if idx < highest
                && ev.kind == "thinking"
                && (ev.status == "running" || ev.status == "pending")
            {
                ev.status = "done".into();
                if ev.label == "思考中" {
                    ev.label = "已思考".into();
                }
                changed = true;
            }
        }
    }
    changed
}

pub fn extract_live_activities(update: &Value, offset: usize) -> Vec<LiveActivityEvent> {
    let trajectory = update.get("mainTrajectoryUpdate").unwrap_or(update);
    let mut map = BTreeMap::new();
    update_live_activities(&mut map, trajectory, offset);
    map.into_values().collect()
}

// Plan steps (`update_steps` / checklist) extraction

fn normalize_plan_step_status(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "done" | "complete" | "completed" => "done".into(),
        "in_progress" | "in-progress" | "running" | "active" => "in_progress".into(),
        "skipped" => "skipped".into(),
        "failed" | "error" => "failed".into(),
        _ => "pending".into(),
    }
}

pub fn parse_plan_steps_from_value(raw_steps: &Value) -> Vec<PlanStepItem> {
    let owned_array;
    let array = match raw_steps {
        Value::Array(arr) => arr,
        Value::String(s) => match serde_json::from_str::<Value>(s) {
            Ok(Value::Array(arr)) => {
                owned_array = arr;
                &owned_array
            }
            _ => return Vec::new(),
        },
        _ => return Vec::new(),
    };

    let mut out = Vec::new();
    for item in array {
        let title = item["title"]
            .as_str()
            .or_else(|| item["label"].as_str())
            .or_else(|| item["text"].as_str())
            .or_else(|| item["task"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(title) = title else {
            continue;
        };
        let status = item["status"]
            .as_str()
            .map(normalize_plan_step_status)
            .unwrap_or_else(|| "pending".into());
        out.push(PlanStepItem {
            title: title.to_owned(),
            status,
        });
    }
    out
}

pub fn parse_plan_steps_from_checklist_markdown(markdown: &str) -> Vec<PlanStepItem> {
    let mut out = Vec::new();
    for line in markdown.lines() {
        let trimmed = line.trim_start();
        let after_bullet = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("+ "));
        let Some(rest) = after_bullet else {
            continue;
        };
        let bytes = rest.as_bytes();
        if bytes.len() < 5 || bytes[0] != b'[' || bytes[2] != b']' || bytes[3] != b' ' {
            continue;
        }
        let status = match bytes[1] as char {
            'x' | 'X' => "done",
            '/' | '-' => "in_progress",
            '!' => "failed",
            ' ' => "pending",
            _ => continue,
        };
        let title = rest[4..]
            .replace("**", "")
            .replace('`', "")
            .trim()
            .to_owned();
        if !title.is_empty() {
            out.push(PlanStepItem {
                title,
                status: status.into(),
            });
        }
    }
    out
}

fn is_update_steps_tool_name(name: &str) -> bool {
    let clean = name.trim();
    clean == "update_steps"
        || clean.ends_with(":update_steps")
        || clean.ends_with(".update_steps")
        || clean.ends_with("/update_steps")
}

fn parse_steps_from_args_value(args: &Value) -> Vec<PlanStepItem> {
    match args {
        Value::Object(map) => map
            .get("steps")
            .or_else(|| map.get("items"))
            .map(parse_plan_steps_from_value)
            .unwrap_or_default(),
        Value::String(s) => match serde_json::from_str::<Value>(s) {
            Ok(parsed) => parse_steps_from_args_value(&parsed),
            Err(_) => Vec::new(),
        },
        _ => Vec::new(),
    }
}

pub fn extract_plan_steps_from_step(step: &Value) -> Option<Vec<PlanStepItem>> {
    // 1. Direct protobuf field (if exposed natively).
    if let Some(direct) = step
        .pointer("/updateSteps/steps")
        .or_else(|| step.get("planSteps"))
    {
        let parsed = parse_plan_steps_from_value(direct);
        if !parsed.is_empty() {
            return Some(parsed);
        }
    }

    // 2. Planner tool calls (`update_steps`).
    let mut latest: Option<Vec<PlanStepItem>> = None;
    for calls_source in [
        step.pointer("/plannerResponse/toolCalls")
            .and_then(Value::as_array),
        step.pointer("/plannerResponse/tool_calls")
            .and_then(Value::as_array),
        step.get("toolCalls").and_then(Value::as_array),
        step.get("tool_calls").and_then(Value::as_array),
    ]
    .into_iter()
    .flatten()
    {
        for call in calls_source {
            let name = call["name"]
                .as_str()
                .or_else(|| call["functionName"].as_str())
                .or_else(|| call["toolName"].as_str())
                .unwrap_or_default();
            if !is_update_steps_tool_name(name) {
                continue;
            }
            for args_key in ["argumentsJson", "argsJson", "arguments", "args", "input"] {
                if let Some(args) = call.get(args_key) {
                    let parsed = parse_steps_from_args_value(args);
                    if !parsed.is_empty() {
                        latest = Some(parsed);
                        break;
                    }
                }
            }
        }
    }
    if latest.is_some() {
        return latest;
    }

    // 3. Generic / MCP tool step for `update_steps`.
    for container_key in ["generic", "mcpToolCall"] {
        if let Some(container) = step.get(container_key) {
            let name = container["toolName"]
                .as_str()
                .or_else(|| container["name"].as_str())
                .unwrap_or_default();
            if is_update_steps_tool_name(name) {
                for args_key in [
                    "argumentsJson",
                    "argsJson",
                    "arguments",
                    "args",
                    "input",
                    "result",
                ] {
                    if let Some(args) = container.get(args_key) {
                        let parsed = parse_steps_from_args_value(args);
                        if !parsed.is_empty() {
                            return Some(parsed);
                        }
                    }
                }
            }
        }
    }

    None
}

pub fn extract_plan_steps(steps: &[Value]) -> Vec<PlanStepItem> {
    let mut latest = Vec::new();
    for step in steps {
        if let Some(parsed) = extract_plan_steps_from_step(step) {
            latest = parsed;
        }
    }
    latest
}

pub fn extract_plan_steps_from_update(
    trajectory: &Value,
    offset: usize,
) -> Option<Vec<PlanStepItem>> {
    let mut latest: Option<Vec<PlanStepItem>> = None;
    for (_, step) in chat::update_steps(trajectory).filter(|(index, _)| *index >= offset) {
        if let Some(parsed) = extract_plan_steps_from_step(step) {
            latest = Some(parsed);
        }
    }
    latest
}

// Stream telemetry extraction

fn json_u64(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_i64().and_then(|v| u64::try_from(v).ok()))
        .or_else(|| value.as_str()?.trim().parse::<u64>().ok())
}

fn json_f64_finite(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
}

fn round_4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

fn round_1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn apply_context_window_usage(acc: &mut StreamTelemetry, usage: &Value) -> bool {
    let mut changed = false;
    if let Some(used) = usage
        .get("estimatedTokensUsed")
        .or_else(|| usage.get("usedTokens"))
        .or_else(|| usage.get("contextTokens"))
        .and_then(json_u64)
        && acc.context_tokens != Some(used)
    {
        acc.context_tokens = Some(used);
        changed = true;
    }
    if let Some(limit) = usage
        .get("maxContextTokens")
        .or_else(|| usage.get("maxTokens"))
        .or_else(|| usage.get("contextLimit"))
        .and_then(json_u64)
        .filter(|&v| v > 0)
        && acc.context_limit != Some(limit)
    {
        acc.context_limit = Some(limit);
        changed = true;
    }
    if let Some(groups) = usage.get("tokenGroups").and_then(Value::as_array) {
        let mut parsed = Vec::new();
        for group in groups {
            let label = group["name"]
                .as_str()
                .or_else(|| group["label"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let tokens = group
                .get("numTokens")
                .or_else(|| group.get("tokens"))
                .and_then(json_u64);
            if let (Some(label), Some(tokens)) = (label, tokens)
                && tokens > 0
            {
                parsed.push(TokenGroup {
                    label: label.to_owned(),
                    tokens,
                });
            }
        }
        if !parsed.is_empty() && acc.token_groups != parsed {
            acc.token_groups = parsed;
            changed = true;
        }
    }
    changed
}

fn apply_step_usage_metrics(
    acc: &mut StreamTelemetry,
    usage: &Value,
    elapsed_ms: Option<u64>,
    now_epoch_ms: u64,
) -> bool {
    let mut changed = false;

    if let Some(ttft) = usage
        .get("ttftMs")
        .or_else(|| usage.get("timeToFirstTokenMs"))
        .or_else(|| usage.get("firstTokenLatencyMs"))
        .and_then(json_u64)
        && acc.ttft_ms != Some(ttft)
    {
        acc.ttft_ms = Some(ttft);
        changed = true;
    }

    if let Some(tps) = usage
        .get("decodeTokPerSec")
        .or_else(|| usage.get("tokensPerSecond"))
        .or_else(|| usage.get("outputTokensPerSecond"))
        .and_then(json_f64_finite)
        .filter(|&v| v > 0.0)
    {
        let rounded = round_1(tps);
        if acc.decode_tok_per_sec != Some(rounded) {
            acc.decode_tok_per_sec = Some(rounded);
            changed = true;
        }
    }

    if let Some(limit) = usage
        .get("maxContextTokens")
        .or_else(|| usage.get("contextWindowSize"))
        .or_else(|| usage.get("contextLimit"))
        .and_then(json_u64)
        .filter(|&v| v > 0)
        && acc.context_limit != Some(limit)
    {
        acc.context_limit = Some(limit);
        changed = true;
    }

    // Token breakdown: handle both Gemini `usageMetadata` (promptTokenCount includes cached)
    // and Anthropic/LS split fields (`inputTokens` + `cacheReadTokens`).
    let gemini_prompt = usage.get("promptTokenCount").and_then(json_u64);
    let gemini_cached = usage.get("cachedContentTokenCount").and_then(json_u64);
    let split_input = usage
        .get("inputTokens")
        .or_else(|| usage.get("uncachedInputTokens"))
        .and_then(json_u64);
    let split_cached = usage
        .get("cacheReadTokens")
        .or_else(|| usage.get("cacheReadInputTokens"))
        .and_then(json_u64);

    let (total_input, cached_tokens) = if let Some(prompt) = gemini_prompt {
        let cached = gemini_cached.unwrap_or(0);
        (Some(prompt.max(cached)), gemini_cached)
    } else if split_input.is_some() || split_cached.is_some() {
        let inp = split_input.unwrap_or(0);
        let cached = split_cached.unwrap_or(0);
        (Some(inp.saturating_add(cached)), split_cached)
    } else {
        (None, None)
    };

    if let Some(total) = total_input
        && total > 0
    {
        if acc.context_tokens.is_none() || acc.context_tokens < Some(total) {
            acc.context_tokens = Some(total);
            changed = true;
        }
        if let Some(cached) = cached_tokens {
            let ratio = round_4((cached as f64 / total as f64).clamp(0.0, 1.0));
            if acc.cache_hit_rate != Some(ratio) {
                acc.cache_hit_rate = Some(ratio);
                changed = true;
            }
        }
    }

    if let Some(explicit_rate) = usage.get("cacheHitRate").and_then(json_f64_finite) {
        let normalized = if explicit_rate > 1.0 && explicit_rate <= 100.0 {
            round_4((explicit_rate / 100.0).clamp(0.0, 1.0))
        } else {
            round_4(explicit_rate.clamp(0.0, 1.0))
        };
        if acc.cache_hit_rate != Some(normalized) {
            acc.cache_hit_rate = Some(normalized);
            changed = true;
        }
    }

    if let Some(expires) = usage
        .get("cacheExpiresAt")
        .or_else(|| usage.get("cacheExpiresAtMs"))
        .and_then(json_u64)
        .filter(|&v| v > 0)
    {
        if acc.cache_expires_at != Some(expires) {
            acc.cache_expires_at = Some(expires);
            changed = true;
        }
    } else if (cached_tokens.unwrap_or(0) > 0 || total_input.unwrap_or(0) > 0) && now_epoch_ms > 0 {
        let estimated_expiry = now_epoch_ms.saturating_add(DEFAULT_CACHE_TTL_MS);
        if acc
            .cache_expires_at
            .is_none_or(|prev| estimated_expiry > prev)
        {
            acc.cache_expires_at = Some(estimated_expiry);
            changed = true;
        }
    }

    // Compute decode_tok_per_sec from output tokens and streaming duration if not explicitly set.
    let output_tokens = usage
        .get("outputTokens")
        .or_else(|| usage.get("candidatesTokenCount"))
        .and_then(json_u64)
        .filter(|&v| v > 0);
    if let Some(out_tok) = output_tokens {
        let decode_ms = usage
            .get("streamingMs")
            .or_else(|| usage.get("decodeDurationMs"))
            .and_then(json_u64)
            .or_else(|| {
                let dur = usage.get("durationMs").and_then(json_u64).or(elapsed_ms)?;
                let ttft = acc.ttft_ms.unwrap_or(0);
                let net = dur.saturating_sub(ttft);
                (net > 0).then_some(net).or((dur > 0).then_some(dur))
            });
        if let Some(ms) = decode_ms
            && ms > 0
            && usage.get("decodeTokPerSec").is_none()
            && usage.get("tokensPerSecond").is_none()
        {
            let tps = round_1((out_tok as f64) * 1000.0 / (ms as f64));
            if tps.is_finite() && tps > 0.0 && acc.decode_tok_per_sec != Some(tps) {
                acc.decode_tok_per_sec = Some(tps);
                changed = true;
            }
        }
    }

    changed
}

pub fn merge_stream_telemetry_from_steps(
    acc: &mut StreamTelemetry,
    steps: &[Value],
    offset: usize,
    elapsed_ms: Option<u64>,
    first_token_ms: Option<u64>,
    now_epoch_ms: u64,
) -> bool {
    let mut changed = false;
    if let Some(ttft) = first_token_ms
        && acc.ttft_ms.is_none()
    {
        acc.ttft_ms = Some(ttft);
        changed = true;
    }
    for step in steps.iter().skip(offset) {
        for ptr in [
            "/contextWindowUsage",
            "/metadata/contextWindowUsage",
            "/plannerResponse/contextWindowUsage",
        ] {
            if let Some(cw) = step.pointer(ptr).filter(|v| v.is_object()) {
                changed |= apply_context_window_usage(acc, cw);
            }
        }
        for ptr in [
            "/metadata/tokenUsage",
            "/metadata/usage",
            "/metadata/llmUsage",
            "/metadata",
            "/usage",
            "/plannerResponse/tokenUsage",
            "/plannerResponse/usageMetadata",
            "/plannerResponse/usage",
        ] {
            if let Some(usage) = step.pointer(ptr).filter(|v| v.is_object()) {
                changed |= apply_step_usage_metrics(acc, usage, elapsed_ms, now_epoch_ms);
            }
        }
    }
    changed
}

pub fn merge_stream_telemetry(
    acc: &mut StreamTelemetry,
    update: &Value,
    offset: usize,
    elapsed_ms: Option<u64>,
    first_token_ms: Option<u64>,
    now_epoch_ms: u64,
) -> bool {
    let mut changed = false;
    if let Some(ttft) = first_token_ms
        && acc.ttft_ms.is_none()
    {
        acc.ttft_ms = Some(ttft);
        changed = true;
    }

    for ptr in [
        "/contextWindowUsage",
        "/mainTrajectoryUpdate/contextWindowUsage",
        "/metadata/contextWindowUsage",
    ] {
        if let Some(cw) = update.pointer(ptr).filter(|v| v.is_object()) {
            changed |= apply_context_window_usage(acc, cw);
        }
    }

    for ptr in [
        "/telemetry",
        "/usage",
        "/metadata/tokenUsage",
        "/metadata/usage",
    ] {
        if let Some(usage) = update.pointer(ptr).filter(|v| v.is_object()) {
            changed |= apply_step_usage_metrics(acc, usage, elapsed_ms, now_epoch_ms);
        }
    }

    let trajectory = update.get("mainTrajectoryUpdate").unwrap_or(update);
    for (_, step) in chat::update_steps(trajectory).filter(|(index, _)| *index >= offset) {
        for ptr in [
            "/contextWindowUsage",
            "/metadata/contextWindowUsage",
            "/plannerResponse/contextWindowUsage",
        ] {
            if let Some(cw) = step.pointer(ptr).filter(|v| v.is_object()) {
                changed |= apply_context_window_usage(acc, cw);
            }
        }
        for ptr in [
            "/metadata/tokenUsage",
            "/metadata/usage",
            "/metadata/llmUsage",
            "/metadata",
            "/usage",
            "/plannerResponse/tokenUsage",
            "/plannerResponse/usageMetadata",
            "/plannerResponse/usage",
        ] {
            if let Some(usage) = step.pointer(ptr).filter(|v| v.is_object()) {
                changed |= apply_step_usage_metrics(acc, usage, elapsed_ms, now_epoch_ms);
            }
        }
    }

    changed
}

pub fn extract_stream_telemetry(
    update: &Value,
    offset: usize,
    now_epoch_ms: u64,
) -> Option<StreamTelemetry> {
    let mut acc = StreamTelemetry::default();
    if merge_stream_telemetry(&mut acc, update, offset, None, None, now_epoch_ms) {
        Some(acc)
    } else {
        None
    }
}

// Chinese error diagnosis

fn contains_any(haystack: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| haystack.contains(needle))
}

pub fn diagnose_error_zh(raw_error: &str) -> ErrorDiagnosis {
    let trimmed = raw_error.trim();
    let raw: String = trimmed.chars().take(MAX_DIAGNOSIS_RAW_CHARS).collect();
    let lower = trimmed.to_ascii_lowercase();

    if trimmed.contains(crate::remote::OFFICIAL_CONFLICT_PREFIX)
        || (lower.contains("official") && lower.contains("conflict"))
    {
        return ErrorDiagnosis {
            category: "conflict".into(),
            title: "检测到官方客户端数据目录占用".into(),
            suggestion: "请先关闭正在运行的官方 Antigravity 客户端后重试，或在设置中切换为隔离数据目录模式。".into(),
            raw,
        };
    }

    if contains_any(
        &lower,
        &[
            "429",
            "resource_exhausted",
            "resource exhausted",
            "rate limit",
            "rate_limit",
            "too many requests",
            "quota",
            "insufficient credits",
        ],
    ) {
        return ErrorDiagnosis {
            category: "quota".into(),
            title: "配额不足或触发请求限流 (429)".into(),
            suggestion:
                "请在用量面板查看当前模型剩余配额与重置时间，稍候重试或切换至其他可用模型。".into(),
            raw,
        };
    }

    if contains_any(&lower, &["validation_required", "verify your account"]) {
        return ErrorDiagnosis {
            category: "auth".into(),
            title: "账号需要完成安全验证 (403)".into(),
            suggestion: "请先在浏览器完成 Google 账号验证，随后重新连接主机并重试对话。".into(),
            raw,
        };
    }

    if contains_any(
        &lower,
        &[
            "not available in your",
            "unsupported region",
            "region",
            "country",
            "location is not supported",
        ],
    ) && (lower.contains("403")
        || lower.contains("permission")
        || lower.contains("unsupported")
        || lower.contains("available"))
    {
        return ErrorDiagnosis {
            category: "auth".into(),
            title: "当前网络区域或账号权限受限 (403)".into(),
            suggestion:
                "请检查当前出口网络所在地区是否受支持，以及账号是否已开通 Antigravity 使用权限。"
                    .into(),
            raw,
        };
    }

    if contains_any(
        &lower,
        &[
            "401",
            "403",
            "unauthenticated",
            "unauthorized",
            "permission_denied",
            "permission denied",
            "csrf",
            "oauth",
            "sign-in",
            "not signed in",
        ],
    ) {
        return ErrorDiagnosis {
            category: "auth".into(),
            title: "身份认证失效或权限不足 (401/403)".into(),
            suggestion: "请重新登录账号并刷新主机连接；若使用远程主机，请确认语言服务会话有效且 CSRF 令牌匹配。".into(),
            raw,
        };
    }

    if contains_any(&lower, &["oversized frame"]) {
        return ErrorDiagnosis {
            category: "stream_frame".into(),
            title: "语言服务返回的单帧数据包过大".into(),
            suggestion:
                "当前会话包含较多图片或大体积差异数据，建议新建或分叉会话以减小单次同步帧体积。"
                    .into(),
            raw,
        };
    }

    if contains_any(
        &lower,
        &[
            "context_length",
            "context length",
            "context window",
            "context limit",
            "token limit",
            "maximum context",
            "prompt is too long",
            "too many tokens",
            "input exceeds",
            "payload too large",
            "413",
        ],
    ) {
        return ErrorDiagnosis {
            category: "context_limit".into(),
            title: "对话上下文超出模型窗口上限".into(),
            suggestion: "请执行 /compact 压缩历史上下文，或使用分叉与新建会话，减少单次附带的大文件或图片体积。".into(),
            raw,
        };
    }

    if contains_any(
        &lower,
        &[
            "sqlite_busy",
            "sqlite_locked",
            "database is locked",
            "database table is locked",
            "sqlite",
            "sqlcipher",
            "busy_timeout",
        ],
    ) {
        return ErrorDiagnosis {
            category: "sqlite_lock".into(),
            title: "本地会话状态库被锁定或并发占用".into(),
            suggestion: "请确认没有其他 Antigravity 进程同时读写同一数据目录，必要时在诊断面板执行平滑重启或切换隔离目录。".into(),
            raw,
        };
    }

    if contains_any(
        &lower,
        &[
            "timed out",
            "timeout",
            "deadline exceeded",
            "context deadline",
            "504",
            "gateway timeout",
        ],
    ) {
        return ErrorDiagnosis {
            category: "timeout".into(),
            title: "请求或响应流等待超时".into(),
            suggestion:
                "请检查网络连接与远程主机负载，稍后重试；若持续超时，可在诊断面板平滑重启语言服务。"
                    .into(),
            raw,
        };
    }

    if contains_any(
        &lower,
        &[
            "503",
            "502",
            "overloaded",
            "high demand",
            "capacity",
            "service unavailable",
            "upstream busy",
        ],
    ) {
        return ErrorDiagnosis {
            category: "upstream".into(),
            title: "上游模型服务暂时繁忙或不可用".into(),
            suggestion: "该问题通常为服务端临时波动，请等待片刻后重试，或临时切换至其他模型。"
                .into(),
            raw,
        };
    }

    if contains_any(
        &lower,
        &[
            "tls",
            "ssl",
            "certificate",
            "handshake",
            "unexpected eof",
            "eof",
            "connection reset",
            "broken pipe",
            "econnrefused",
            "connection refused",
            "no such host",
            "dns",
            "stream disconnected",
            "network",
            "tunnel",
        ],
    ) {
        return ErrorDiagnosis {
            category: "network".into(),
            title: "TLS 握手异常或网络连接中断".into(),
            suggestion:
                "请检查本机网络、SSH 隧道状态与防火墙设置，并尝试重新连接主机以刷新语言服务证书。"
                    .into(),
            raw,
        };
    }

    if contains_any(&lower, &["canceled", "cancelled", "interrupted", "aborted"]) {
        return ErrorDiagnosis {
            category: "canceled".into(),
            title: "本次生成已被取消".into(),
            suggestion: "如需继续任务，可直接重新发送消息或编辑上一条输入后重发。".into(),
            raw,
        };
    }

    ErrorDiagnosis {
        category: "unknown".into(),
        title: "发生未分类错误".into(),
        suggestion: "请复制原始错误信息并前往诊断面板查看运行日志，必要时平滑重启语言服务后重试。"
            .into(),
        raw,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::{HistoryActivityItem, HistoryMessage};

    const TINY_PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    #[test]
    fn builds_and_parses_fork_conversation_rpc() {
        let req = build_fork_request("conv-123", Some(4)).unwrap();
        assert_eq!(req["sourceCascadeId"], "conv-123");
        assert_eq!(req["forkAtStepIndex"], 4);
        assert_eq!(req["targetForkWorkspace"], 1);

        let head_req = build_fork_request("conv-123", None).unwrap();
        assert_eq!(head_req["forkAtStepIndex"], -1);

        let parsed = parse_fork_response(&json!({"newCascadeId": "conv-forked-9"})).unwrap();
        assert_eq!(
            parsed,
            ForkResult {
                cascade_id: "conv-forked-9".into()
            }
        );
        let serialized = serde_json::to_value(&parsed).unwrap();
        assert_eq!(serialized["cascadeId"], "conv-forked-9");

        assert!(parse_fork_response(&json!({})).is_err());
    }

    #[test]
    fn normalizes_project_workspace_uri_and_blocks_traversal() {
        assert_eq!(
            normalize_project_workspace_uri("/home/alice/repo").unwrap(),
            "file:///home/alice/repo"
        );
        assert_eq!(
            normalize_project_workspace_uri(r"d:\Code\App").unwrap(),
            "file:///D:/Code/App"
        );
        assert_eq!(
            normalize_project_workspace_uri(r"\\wsl.localhost\Ubuntu-24.04\home\dev\proj").unwrap(),
            "file:///home/dev/proj"
        );
        assert_eq!(
            normalize_project_workspace_uri(r"\\wsl$\Debian\workspace").unwrap(),
            "file:///workspace"
        );
        assert!(normalize_project_workspace_uri("/home/alice/../etc/passwd").is_err());
        assert!(normalize_project_workspace_uri(r"C:\repo\..\secret").is_err());
        assert!(normalize_project_workspace_uri("file:///home/alice/../etc").is_err());
        assert!(normalize_project_workspace_uri("file:///home/alice/%2e%2e/etc").is_err());
        assert!(normalize_project_workspace_uri("relative/path").is_err());
    }

    #[test]
    fn exports_clean_markdown_with_and_without_tools_and_file_refs() {
        let loaded = LoadedConversation {
            cascade_id: "c-export-1".into(),
            status: "idle".into(),
            step_count: 4,
            workspace_paths: vec!["/code/antigravity-desktop".into()],
            messages: vec![
                HistoryMessage {
                    role: "you".into(),
                    text: "请检查 [chat.rs](file:///code/antigravity-desktop/src-tauri/src/chat.rs#L10-L20)".into(),
                    images: vec![],
                    preserve_images: false,
                    activities: vec![],
                    tool_count: 0,
                    segments: vec![],
                    step_index: None,
                },
                HistoryMessage {
                    role: "assistant".into(),
                    text: "已完成审查，详见 file:///code/antigravity-desktop/src-tauri/src/chat.rs#L10-L20。".into(),
                    images: vec![],
                    preserve_images: false,
                    activities: vec![
                        HistoryActivityItem {
                            kind: "tool".into(),
                            text: "查看文件：file:///code/antigravity-desktop/src-tauri/src/lib.rs".into(),
                        },
                        HistoryActivityItem {
                            kind: "commentary".into(),
                            text: "先核对模块导出".into(),
                        },
                    ],
                    tool_count: 1,
                    segments: vec![],
                    step_index: None,
                },
            ],
        };

        let with_tools = export_conversation_markdown(&loaded, "代码审查记录", true);
        assert!(with_tools.starts_with("# 代码审查记录\n"));
        assert!(with_tools.contains("会话 ID：`c-export-1`"));
        assert!(with_tools.contains("## 用户 (1)"));
        assert!(with_tools.contains("## 助手 (2)"));
        assert!(with_tools.contains("<details>"));
        assert!(with_tools.contains("执行轨迹（2 项活动，1 次工具调用）"));
        assert!(
            with_tools.contains(
                "- [工具] 查看文件：file:///code/antigravity-desktop/src-tauri/src/lib.rs"
            )
        );
        assert!(with_tools.contains("## 参考文件"));
        assert!(with_tools.contains("/code/antigravity-desktop/src-tauri/src/chat.rs#L10-L20"));
        assert!(with_tools.contains("/code/antigravity-desktop/src-tauri/src/lib.rs"));
        assert!(!with_tools.contains('\u{00B7}'));

        let without_tools = export_conversation_markdown(&loaded, "", false);
        assert!(without_tools.starts_with("# 未命名对话\n"));
        assert!(!without_tools.contains("<details>"));
        assert!(!without_tools.contains("## 参考文件"));
        assert!(!without_tools.contains('\u{00B7}'));
    }

    #[test]
    fn parses_remote_slash_commands_and_preserves_builtin_fallback() {
        let builtins = builtin_slash_commands();
        let names: Vec<&str> = builtins.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["/goal", "/btw", "/compact", "/code-review"]);

        let remote_resp = json!({
            "commands": [
                {
                    "type": "SLASH_COMMAND_TYPE_SKILL",
                    "info": {
                        "name": "swarm",
                        "description": "Coordinate multiple agents on a shared board"
                    }
                },
                {
                    "type": "SLASH_COMMAND_TYPE_WORKFLOW",
                    "info": {
                        "name": "/compact",
                        "description": "Server compact workflow"
                    }
                }
            ]
        });
        let merged = parse_slash_commands(&remote_resp);
        assert!(
            merged
                .iter()
                .any(|c| c.name == "/swarm" && c.source == "skill")
        );
        // Server /compact kept once without duplicating built-in /compact
        assert_eq!(merged.iter().filter(|c| c.name == "/compact").count(), 1);
        assert!(
            merged
                .iter()
                .any(|c| c.name == "/goal" && c.source == "builtin")
        );
        assert!(
            merged
                .iter()
                .any(|c| c.name == "/btw" && c.source == "builtin")
        );
        assert!(
            merged
                .iter()
                .any(|c| c.name == "/code-review" && c.source == "builtin")
        );

        // Empty remote response still yields built-in commands safely
        let fallback = parse_slash_commands(&json!({}));
        assert_eq!(fallback.len(), 4);
    }

    #[test]
    fn builds_multimodal_image_and_effort_send_payload() {
        let cfg = build_cascade_config(
            "MODEL_CLAUDE_SONNET",
            Some("high"),
            Some("Simplified Chinese (简体中文)"),
            None,
        )
        .unwrap();
        assert_eq!(
            cfg.pointer("/plannerConfig/requestedModel/model")
                .and_then(Value::as_str),
            Some("MODEL_CLAUDE_SONNET")
        );
        assert_eq!(
            cfg.pointer("/plannerConfig/reasoningConfig/effort")
                .and_then(Value::as_str),
            Some("high")
        );
        assert_eq!(
            cfg.pointer("/plannerConfig/reasoningConfig/reasoningEffort")
                .and_then(Value::as_str),
            Some("REASONING_EFFORT_HIGH")
        );
        assert_eq!(
            cfg.pointer("/plannerConfig/reasoningConfig/thinkingBudget")
                .and_then(Value::as_u64),
            Some(16384)
        );
        assert_eq!(
            cfg.pointer("/plannerConfig/responseLanguage")
                .and_then(Value::as_str),
            Some("Simplified Chinese (简体中文)")
        );
        assert_eq!(
            cfg.pointer("/plannerConfig/toolConfig/runCommand/autoCommandConfig/autoExecutionPolicy")
                .and_then(Value::as_str),
            Some("CASCADE_COMMANDS_AUTO_EXECUTION_OFF")
        );

        let eager_cfg =
            build_cascade_config("MODEL_CLAUDE_SONNET", None, None, Some("AUTO_ALL")).unwrap();
        assert_eq!(
            eager_cfg
                .pointer("/plannerConfig/toolConfig/runCommand/autoCommandConfig/autoExecutionPolicy")
                .and_then(Value::as_str),
            Some("CASCADE_COMMANDS_AUTO_EXECUTION_EAGER")
        );
        for non_eager in [Some("ask"), Some("auto_safe"), Some("invalid"), None] {
            let off_cfg =
                build_cascade_config("MODEL_CLAUDE_SONNET", None, None, non_eager).unwrap();
            assert_eq!(
                off_cfg
                    .pointer("/plannerConfig/toolConfig/runCommand/autoCommandConfig/autoExecutionPolicy")
                    .and_then(Value::as_str),
                Some("CASCADE_COMMANDS_AUTO_EXECUTION_OFF"),
                "policy={non_eager:?}"
            );
        }

        let no_effort_cfg =
            build_cascade_config("MODEL_CLAUDE_SONNET", None, Some("auto"), None).unwrap();
        assert!(
            no_effort_cfg
                .pointer("/plannerConfig/reasoningConfig")
                .is_none()
        );
        assert!(
            no_effort_cfg
                .pointer("/plannerConfig/responseLanguage")
                .is_none()
        );

        assert!(
            build_cascade_config("MODEL_CLAUDE_SONNET", Some("turbo-invalid"), None, None).is_err()
        );

        let opts = SendOptions {
            effort: Some("xhigh".into()),
            response_language: Some("Simplified Chinese (简体中文)".into()),
            images: vec![ImageAttachment {
                name: "screenshot.png".into(),
                mime_type: "image/png".into(),
                base64: format!("data:image/png;base64,{TINY_PNG_BASE64}"),
            }],
            approval_policy: None,
        };
        let payload =
            build_send_user_message_payload("conv-1", "请看这张截图", cfg.clone(), &opts).unwrap();
        assert_eq!(payload["cascadeId"], "conv-1");
        assert_eq!(payload["items"][0]["text"], "请看这张截图");
        assert_eq!(payload["media"].as_array().unwrap().len(), 1);
        assert_eq!(payload["media"][0]["mimeType"], "image/png");
        assert_eq!(payload["media"][0]["inlineData"], TINY_PNG_BASE64);
        assert_eq!(
            payload["media"][0]["description"],
            "[Image #1] screenshot.png"
        );

        // Image-only message is allowed and generates [Image #1] placeholder text
        let img_only =
            build_send_user_message_payload("conv-1", "   ", cfg.clone(), &opts).unwrap();
        assert_eq!(img_only["items"][0]["text"], "[Image #1]");

        // Text-only payload omits `media` field for backwards compatibility
        let text_only = build_send_user_message_payload(
            "conv-1",
            "hello",
            cfg.clone(),
            &SendOptions::default(),
        )
        .unwrap();
        assert!(text_only.get("media").is_none());

        // Rejects invalid MIME and malformed base64
        let bad_mime = SendOptions {
            effort: None,
            response_language: None,
            images: vec![ImageAttachment {
                name: "script.js".into(),
                mime_type: "application/javascript".into(),
                base64: TINY_PNG_BASE64.into(),
            }],
            approval_policy: None,
        };
        assert!(build_send_user_message_payload("conv-1", "hi", cfg.clone(), &bad_mime).is_err());

        let bad_b64 = SendOptions {
            effort: None,
            response_language: None,
            images: vec![ImageAttachment {
                name: "broken.png".into(),
                mime_type: "image/png".into(),
                base64: "%%%not-base64%%%".into(),
            }],
            approval_policy: None,
        };
        assert!(build_send_user_message_payload("conv-1", "hi", cfg, &bad_b64).is_err());
    }

    #[test]
    fn detects_response_language_field_rejection_errors() {
        let err_camel = anyhow::anyhow!(
            "invalid_argument: proto: (line 1:42) unknown field \"responseLanguage\""
        );
        assert!(is_response_language_field_rejected_error(&err_camel));
        assert!(!is_effort_field_rejected_error(&err_camel));

        let err_snake = anyhow::anyhow!("unmarshal error: unknown field response_language");
        assert!(is_response_language_field_rejected_error(&err_snake));

        let unrelated = anyhow::anyhow!("permission_denied: unauthorized");
        assert!(!is_response_language_field_rejected_error(&unrelated));
    }

    #[tokio::test]
    async fn fallback_strips_only_rejected_planner_field_and_preserves_other() {
        use std::sync::{Arc, Mutex};
        use tokio::{
            io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };

        for (reject_effort, reject_lang, expected_attempts) in [
            (false, true, 2usize),
            (true, false, 2usize),
            (true, true, 3usize),
        ] {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let remote = Remote::for_test_rpc(format!("http://{}", listener.local_addr().unwrap()));
            let seen_payloads: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
            let seen_clone = seen_payloads.clone();

            let server = tokio::spawn(async move {
                loop {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut reader = BufReader::new(&mut socket);
                    let mut line = String::new();
                    reader.read_line(&mut line).await.unwrap();
                    let mut len = 0;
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
                    seen_clone.lock().unwrap().push(payload.clone());

                    let has_effort = payload
                        .pointer("/cascadeConfig/plannerConfig/reasoningConfig")
                        .is_some();
                    let has_lang = payload
                        .pointer("/cascadeConfig/plannerConfig/responseLanguage")
                        .is_some();

                    let (status, reply) = if reject_effort && has_effort {
                        (
                            "400 Bad Request",
                            json!({"message": "invalid_argument: unknown field \"reasoningConfig\""}),
                        )
                    } else if reject_lang && has_lang {
                        (
                            "400 Bad Request",
                            json!({"message": "invalid_argument: unknown field \"responseLanguage\""}),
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

            let opts = SendOptions {
                effort: Some("high".into()),
                response_language: Some("Simplified Chinese (简体中文)".into()),
                images: Vec::new(),
                approval_policy: Some("auto_all".into()),
            };
            let initial_cfg = build_cascade_config(
                "MODEL_TEST",
                opts.effort.as_deref(),
                opts.response_language.as_deref(),
                opts.approval_policy.as_deref(),
            )
            .unwrap();
            timeout(
                Duration::from_secs(5),
                send_user_cascade_message_with_fallback(
                    &remote,
                    "conv-fallback",
                    "hello",
                    "MODEL_TEST",
                    initial_cfg,
                    &opts,
                    None,
                    None,
                ),
            )
            .await
            .unwrap()
            .unwrap();
            server.abort();

            let payloads = seen_payloads.lock().unwrap().clone();
            assert_eq!(payloads.len(), expected_attempts);
            let last = payloads.last().unwrap();
            assert_eq!(
                last.pointer("/cascadeConfig/plannerConfig/reasoningConfig").is_some(),
                !reject_effort
            );
            assert_eq!(
                last.pointer("/cascadeConfig/plannerConfig/responseLanguage")
                    .and_then(Value::as_str),
                if reject_lang {
                    None
                } else {
                    Some("Simplified Chinese (简体中文)")
                }
            );
            assert_eq!(
                last.pointer(
                    "/cascadeConfig/plannerConfig/toolConfig/runCommand/autoCommandConfig/autoExecutionPolicy"
                )
                .and_then(Value::as_str),
                Some("CASCADE_COMMANDS_AUTO_EXECUTION_EAGER")
            );
        }
    }

    #[test]
    fn builds_revert_step_request_safely() {
        let req = build_revert_step_request("conv-9", 5).unwrap();
        assert_eq!(req["cascadeId"], "conv-9");
        assert_eq!(req["stepIndex"], 4);
        assert_eq!(req["conversationOnly"], true);

        let zero_req = build_revert_step_request("conv-9", 0).unwrap();
        assert_eq!(zero_req["stepIndex"], 0);
    }

    #[tokio::test]
    async fn first_step_resend_never_deletes_source_or_sends_to_reused_id() {
        use tokio::{
            io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };

        for (created, rejects_send, expected_error) in [
            (Some("fresh"), false, None),
            (Some("fresh"), true, Some("fixture send rejected")),
            (Some(" source "), false, Some("原会话 ID")),
            (None, false, Some("fixture create rejected")),
        ] {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let remote = Remote::for_test_rpc(format!("http://{}", listener.local_addr().unwrap()));
            let server = tokio::spawn(async move {
                loop {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut reader = BufReader::new(&mut socket);
                    let mut line = String::new();
                    reader.read_line(&mut line).await.unwrap();
                    let method = line.split_whitespace().nth(1).unwrap()
                        .rsplit('/').next().unwrap().to_owned();
                    let mut len = 0;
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
                    let (status, reply) = match method.as_str() {
                        "CancelCascadeInvocation" => ("200 OK", json!({})),
                        "RevertToCascadeStep" => {
                            assert_eq!(payload, json!({"cascadeId": "source", "stepIndex": 0, "conversationOnly": true}));
                            ("400 Bad Request", json!({"message": "fixture revert rejected"}))
                        }
                        "GetCascadeTrajectorySteps" => {
                            assert_eq!(payload["cascadeId"], "source");
                            ("200 OK", json!({"steps": [{}]}))
                        }
                        "GetCascadeTrajectory" => {
                            assert_eq!(payload["cascadeId"], "source");
                            ("200 OK", json!({"trajectoryMetadata": {"workspaceUris": ["file:///fixture"]}}))
                        }
                        "StartCascade" => {
                            assert_eq!(payload["workspaceUris"], json!(["file:///fixture"]));
                            match created {
                                Some(id) => ("200 OK", json!({"cascadeId": id})),
                                None => ("400 Bad Request", json!({"message": "fixture create rejected"})),
                            }
                        }
                        "SendUserCascadeMessage" => {
                            assert_eq!(payload["cascadeId"], "fresh");
                            assert_eq!(payload["items"][0]["text"], "edited");
                            if rejects_send {
                                ("400 Bad Request", json!({"message": "fixture send rejected"}))
                            } else {
                                ("200 OK", json!({}))
                            }
                        }
                        unexpected => panic!("unexpected RPC: {unexpected}"),
                    };
                    let body = reply.to_string();
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    socket.write_all(response.as_bytes()).await.unwrap();
                }
            });

            let result = timeout(Duration::from_secs(5), edit_and_resend(
                &remote, "source", 0, "edited", "MODEL_TEST", SendOptions::default(),
            )).await.unwrap();
            assert!(!server.is_finished(), "unexpected RPC or malformed payload");
            server.abort();
            match expected_error {
                Some(message) => assert!(result.unwrap_err().to_string().contains(message)),
                None => {
                    let result = result.unwrap();
                    assert_eq!(result.cascade_id, "fresh");
                    assert_eq!(result.strategy, "recreate");
                    assert_eq!(result.reverted_to_step, Some(0));
                }
            }
        }
    }

    #[tokio::test]
    async fn recreates_first_step_edit_and_resend_for_projectless_conversation() {
        use tokio::{
            io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let remote = Remote::for_test_rpc(format!("http://{}", listener.local_addr().unwrap()));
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
                let mut len = 0;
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
                let (status, reply) = match method.as_str() {
                    "CancelCascadeInvocation" => ("200 OK", json!({})),
                    "RevertToCascadeStep" => ("400 Bad Request", json!({"message": "rejected"})),
                    "GetCascadeTrajectorySteps" => ("200 OK", json!({"steps": [{}]})),
                    "GetCascadeTrajectory" => {
                        ("200 OK", json!({"trajectoryMetadata": {"workspaceUris": []}}))
                    }
                    "StartCascade" => {
                        assert_eq!(payload["workspaceUris"], json!([]));
                        ("200 OK", json!({"cascadeId": "fresh-standalone"}))
                    }
                    "SendUserCascadeMessage" => {
                        assert_eq!(payload["cascadeId"], "fresh-standalone");
                        assert_eq!(payload["items"][0]["text"], "edited standalone");
                        ("200 OK", json!({}))
                    }
                    unexpected => panic!("unexpected RPC: {unexpected}"),
                };
                let body = reply.to_string();
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let result = timeout(
            Duration::from_secs(5),
            edit_and_resend(
                &remote,
                "source-standalone",
                0,
                "edited standalone",
                "MODEL_TEST",
                SendOptions::default(),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(!server.is_finished(), "unexpected RPC or malformed payload");
        server.abort();
        assert_eq!(result.cascade_id, "fresh-standalone");
        assert_eq!(result.strategy, "recreate");
        assert_eq!(result.reverted_to_step, Some(0));
    }

    #[tokio::test]
    async fn edit_and_resend_syncs_target_conversation_approval_policy_before_sending() {
        use std::sync::{Arc, Mutex};
        use tokio::{
            io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let remote = Remote::for_test_rpc(format!("http://{}", listener.local_addr().unwrap()));
        let seen: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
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
                seen_clone
                    .lock()
                    .unwrap()
                    .push((method.clone(), payload.clone()));

                let (status, reply) = match method.as_str() {
                    "CancelCascadeInvocation" => ("200 OK", json!({})),
                    "RevertToCascadeStep" => ("400 Bad Request", json!({"message": "rejected"})),
                    "ForkConversation" => ("200 OK", json!({"newCascadeId": "forked-target"})),
                    "UpdateConversationAnnotations" => ("200 OK", json!({})),
                    "SendUserCascadeMessage" => ("200 OK", json!({})),
                    unexpected => panic!("unexpected RPC: {unexpected}"),
                };
                let body = reply.to_string();
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let opts = SendOptions {
            approval_policy: Some("auto_all".into()),
            ..SendOptions::default()
        };
        let result = timeout(
            Duration::from_secs(5),
            edit_and_resend(&remote, "source-conv", 2, "edited prompt", "MODEL_TEST", opts),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(!server.is_finished(), "unexpected RPC or malformed payload");
        server.abort();

        assert_eq!(result.cascade_id, "forked-target");
        assert_eq!(result.strategy, "fork");

        let recorded = seen.lock().unwrap().clone();
        let sync_pos = recorded
            .iter()
            .position(|(m, _)| m == "UpdateConversationAnnotations")
            .expect("should sync approval policy");
        let send_pos = recorded
            .iter()
            .position(|(m, _)| m == "SendUserCascadeMessage")
            .expect("should send message");
        assert!(sync_pos < send_pos);
        assert_eq!(
            recorded[sync_pos].1,
            json!({
                "cascadeId": "forked-target",
                "annotations": { "permissionPreset": "AGENT_PERMISSION_PRESET_TURBO" },
                "mergeAnnotations": true
            })
        );
        assert_eq!(
            recorded[send_pos].1.pointer(
                "/cascadeConfig/plannerConfig/toolConfig/runCommand/autoCommandConfig/autoExecutionPolicy"
            )
            .and_then(Value::as_str),
            Some("CASCADE_COMMANDS_AUTO_EXECUTION_EAGER")
        );
    }

    #[test]
    fn extracts_live_activities_and_plan_steps_from_stream_updates() {
        let update = json!({
            "mainTrajectoryUpdate": {
                "stepsUpdate": {
                    "indices": [0, 1, 2, 3],
                    "steps": [
                        {
                            "type": "CORTEX_STEP_TYPE_USER_INPUT",
                            "userInput": {"items": [{"text": "修复测试"}]}
                        },
                        {
                            "stepId": "s-plan",
                            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                            "status": "CORTEX_STEP_STATUS_DONE",
                            "plannerResponse": {
                                "response": "先更新计划并运行测试。",
                                "toolCalls": [
                                    {
                                        "name": "default_api:update_steps",
                                        "argumentsJson": "{\"steps\":[{\"title\":\"分析失败原因\",\"status\":\"done\"},{\"title\":\"修复代码并运行测试\",\"status\":\"in_progress\"},{\"title\":\"提交变更\",\"status\":\"pending\"}]}"
                                    }
                                ]
                            }
                        },
                        {
                            "stepId": "s-cmd",
                            "type": "CORTEX_STEP_TYPE_RUN_COMMAND",
                            "status": "CORTEX_STEP_STATUS_RUNNING",
                            "runCommand": {"commandLine": "cargo test --manifest-path src-tauri/Cargo.toml"}
                        },
                        {
                            "stepId": "s-read",
                            "type": "CORTEX_STEP_TYPE_VIEW_FILE",
                            "status": "CORTEX_STEP_STATUS_DONE",
                            "viewFile": {"absolutePathUri": "file:///code/antigravity-desktop/src-tauri/src/chat.rs"}
                        }
                    ]
                }
            }
        });

        let activities = extract_live_activities(&update, 1);
        assert_eq!(activities.len(), 2);
        assert_eq!(activities[0].step_id, "s-cmd");
        assert_eq!(activities[0].kind, "command");
        assert_eq!(activities[0].status, "running");
        assert!(activities[0].detail.contains("cargo test"));

        assert_eq!(activities[1].step_id, "s-read");
        assert_eq!(activities[1].kind, "read");
        assert_eq!(activities[1].detail, "chat.rs");

        // Generic tool with update_focus and toolSummary should map cleanly instead of raw "generic".
        let focus_step = json!({
            "stepId": "s-focus",
            "type": "CORTEX_STEP_TYPE_GENERIC",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": {
                "toolCall": {
                    "name": "update_focus",
                    "argumentsJson": "{\"focus\":\"Inspecting BaoCode settings\"}"
                }
            }
        });
        let focus_ev = extract_live_activity_step(4, &focus_step).unwrap();
        assert_eq!(focus_ev.kind, "focus");
        assert_eq!(focus_ev.label, "Inspecting BaoCode settings");

        let mcp_step = json!({
            "stepId": "s-mcp",
            "type": "CORTEX_STEP_TYPE_GENERIC",
            "status": "CORTEX_STEP_STATUS_RUNNING",
            "metadata": {
                "toolCall": {
                    "name": "mcp_agy-fast_fast_batch_search",
                    "argumentsJson": "{\"toolSummary\":\"List BaoCode settings\"}"
                }
            }
        });
        let mcp_ev = extract_live_activity_step(5, &mcp_step).unwrap();
        assert_eq!(mcp_ev.kind, "search");
        assert_eq!(mcp_ev.label, "检索代码");
        assert_eq!(mcp_ev.detail, "List BaoCode settings");

        let plan = extract_plan_steps_from_update(&update["mainTrajectoryUpdate"], 1).unwrap();
        assert_eq!(
            plan,
            vec![
                PlanStepItem {
                    title: "分析失败原因".into(),
                    status: "done".into(),
                },
                PlanStepItem {
                    title: "修复代码并运行测试".into(),
                    status: "in_progress".into(),
                },
                PlanStepItem {
                    title: "提交变更".into(),
                    status: "pending".into(),
                },
            ]
        );

        let md_plan = parse_plan_steps_from_checklist_markdown(
            "- [x] 完成调研\n- [/] 编写代码\n- [ ] 执行测试\n- [!] 失败示例\n",
        );
        assert_eq!(md_plan.len(), 4);
        assert_eq!(md_plan[0].status, "done");
        assert_eq!(md_plan[1].status, "in_progress");
        assert_eq!(md_plan[2].status, "pending");
        assert_eq!(md_plan[3].status, "failed");
    }

    #[test]
    fn extracts_running_planner_tool_calls_thinking_and_fallback() {
        // 1. Running plannerResponse generating large edit_file args (even with partial JSON) surfaces tool activity
        let streaming_edit_step = json!({
            "stepId": "s-plan-edit",
            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            "status": "CORTEX_STEP_STATUS_GENERATING",
            "plannerResponse": {
                "response": "接下来修改时间线组件。",
                "thinking": "先定位需要改动的行",
                "toolCalls": [
                    {
                        "name": "default_api:edit_file",
                        "argumentsJson": "{\"Path\":\"/repo/src/components/AssistantTimeline.tsx\",\"Replacement\":\"partial..."
                    }
                ]
            }
        });
        let edit_ev = extract_live_activity_step(2, &streaming_edit_step).unwrap();
        assert_eq!(edit_ev.kind, "edit");
        assert_eq!(edit_ev.label, "编辑文件");
        assert_eq!(edit_ev.detail, "AssistantTimeline.tsx");
        assert_eq!(edit_ev.status, "running");

        // 2. Running plannerResponse with write_file / swarm toolCalls maps to readable Chinese labels
        let streaming_write_step = json!({
            "stepId": "s-plan-write",
            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            "status": "CORTEX_STEP_STATUS_RUNNING",
            "plannerResponse": {
                "toolCalls": [
                    {
                        "name": "default_api:update_steps",
                        "argumentsJson": "{\"steps\":[]}"
                    },
                    {
                        "name": "default_api:write_file",
                        "argumentsJson": "{\"Path\":\"/repo/src/lib/newHelper.ts\",\"Content\":\"..."
                    }
                ]
            }
        });
        let write_ev = extract_live_activity_step(3, &streaming_write_step).unwrap();
        assert_eq!(write_ev.kind, "edit");
        assert_eq!(write_ev.label, "写入文件");
        assert_eq!(write_ev.detail, "newHelper.ts");
        assert_eq!(write_ev.status, "running");

        let streaming_swarm_step = json!({
            "stepId": "s-plan-swarm",
            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            "status": "CORTEX_STEP_STATUS_RUNNING",
            "plannerResponse": {
                "toolCalls": [
                    {
                        "name": "default_api:swarm",
                        "argumentsJson": "{\"action\":\"add\",\"name\":\"verifier\"}"
                    }
                ]
            }
        });
        let swarm_ev = extract_live_activity_step(4, &streaming_swarm_step).unwrap();
        assert_eq!(swarm_ev.kind, "agent");
        assert_eq!(swarm_ev.label, "管理蜂群");
        assert_eq!(swarm_ev.detail, "verifier");
        assert_eq!(swarm_ev.status, "running");

        // 3. Running plannerResponse streaming prose (has_response && no toolCalls) must NOT emit stale running thinking
        let streaming_prose_step = json!({
            "stepId": "s-plan-prose",
            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            "status": "CORTEX_STEP_STATUS_RUNNING",
            "plannerResponse": {
                "thinking": "已完成推理准备作答",
                "response": "这是正在流式输出的最终回答……"
            }
        });
        assert_eq!(extract_live_activity_step(5, &streaming_prose_step), None);

        // 4. Running plannerResponse before response starts emits running thinking
        let active_thinking_step = json!({
            "stepId": "s-plan-think",
            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            "status": "CORTEX_STEP_STATUS_RUNNING",
            "plannerResponse": {
                "thinking": "正在梳理前后端数据流"
            }
        });
        let think_ev = extract_live_activity_step(6, &active_thinking_step).unwrap();
        assert_eq!(think_ev.kind, "thinking");
        assert_eq!(think_ev.label, "思考中");
        assert_eq!(think_ev.detail, "正在梳理前后端数据流");
        assert_eq!(think_ev.status, "running");

        // 5. Running plannerResponse with empty thinking/response/toolCalls (TTFT / hidden reasoning) emits fallback thinking
        let empty_running_step = json!({
            "stepId": "s-plan-ttft",
            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            "status": "CORTEX_STEP_STATUS_RUNNING",
            "plannerResponse": {}
        });
        let ttft_ev = extract_live_activity_step(7, &empty_running_step).unwrap();
        assert_eq!(ttft_ev.kind, "thinking");
        assert_eq!(ttft_ev.label, "思考中");
        assert_eq!(ttft_ev.detail, "");
        assert_eq!(ttft_ev.status, "running");

        // 6. default_api:update_focus inside streaming plannerResponse is also recognized
        let plan_focus_step = json!({
            "stepId": "s-plan-focus",
            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            "status": "CORTEX_STEP_STATUS_RUNNING",
            "plannerResponse": {
                "toolCalls": [
                    {
                        "name": "default_api:update_focus",
                        "argumentsJson": "{\"focus\":\"Verifying timeline status\""
                    }
                ]
            }
        });
        let plan_focus_ev = extract_live_activity_step(8, &plan_focus_step).unwrap();
        assert_eq!(plan_focus_ev.kind, "focus");
        assert_eq!(plan_focus_ev.label, "Verifying timeline status");
        assert_eq!(plan_focus_ev.status, "running");
    }

    #[test]
    fn parses_stream_telemetry_context_cache_and_speed() {
        let update = json!({
            "contextWindowUsage": {
                "estimatedTokensUsed": 42000,
                "maxContextTokens": 200000,
                "tokenGroups": [
                    {"name": "System Prompt", "numTokens": 6000},
                    {"name": "Tools", "numTokens": 12000},
                    {"name": "Chat Messages", "numTokens": 24000}
                ]
            },
            "mainTrajectoryUpdate": {
                "stepsUpdate": {
                    "indices": [2],
                    "steps": [
                        {
                            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                            "metadata": {
                                "tokenUsage": {
                                    "inputTokens": 4000,
                                    "cacheReadTokens": 36000,
                                    "outputTokens": 450,
                                    "streamingMs": 5000,
                                    "ttftMs": 620
                                }
                            }
                        }
                    ]
                }
            }
        });

        let mut acc = StreamTelemetry::default();
        let now_ms = 1_700_000_000_000u64;
        assert!(merge_stream_telemetry(
            &mut acc,
            &update,
            0,
            Some(5620),
            Some(700),
            now_ms
        ));

        assert_eq!(acc.ttft_ms, Some(620));
        assert_eq!(acc.decode_tok_per_sec, Some(90.0));
        assert_eq!(acc.context_tokens, Some(42000));
        assert_eq!(acc.context_limit, Some(200000));
        assert_eq!(acc.token_groups.len(), 3);
        assert_eq!(acc.token_groups[0].label, "System Prompt");
        assert_eq!(acc.token_groups[0].tokens, 6000);
        assert_eq!(acc.cache_hit_rate, Some(0.9));
        assert_eq!(acc.cache_expires_at, Some(now_ms + DEFAULT_CACHE_TTL_MS));

        // Verify camelCase serde shape
        let json_val = serde_json::to_value(&acc).unwrap();
        assert_eq!(json_val["ttftMs"], 620);
        assert_eq!(json_val["decodeTokPerSec"], 90.0);
        assert_eq!(json_val["contextTokens"], 42000);
        assert_eq!(json_val["contextLimit"], 200000);
        assert_eq!(json_val["cacheHitRate"], 0.9);
        assert_eq!(json_val["tokenGroups"][1]["label"], "Tools");

        // Gemini usageMetadata style (promptTokenCount includes cachedContentTokenCount)
        let gemini_update = json!({
            "mainTrajectoryUpdate": {
                "stepsUpdate": {
                    "indices": [1],
                    "steps": [{
                        "plannerResponse": {
                            "usageMetadata": {
                                "promptTokenCount": 50000,
                                "cachedContentTokenCount": 40000,
                                "candidatesTokenCount": 200
                            }
                        }
                    }]
                }
            }
        });
        let extracted = extract_stream_telemetry(&gemini_update, 0, now_ms).unwrap();
        assert_eq!(extracted.context_tokens, Some(50000));
        assert_eq!(extracted.cache_hit_rate, Some(0.8));
    }

    #[test]
    fn diagnoses_common_errors_in_chinese_without_middle_dot() {
        let cases = [
            ("HTTP 429 RESOURCE_EXHAUSTED: quota exceeded", "quota"),
            (
                "HTTP 403 VALIDATION_REQUIRED: Verify your account to continue.",
                "auth",
            ),
            (
                "HTTP 401 unauthorized: missing x-codeium-csrf-token",
                "auth",
            ),
            ("TLS handshake failure: unexpected EOF on stream", "network"),
            (
                "prompt is too long: maximum context length exceeded",
                "context_limit",
            ),
            ("SQLITE_BUSY: database is locked", "sqlite_lock"),
            (
                "context deadline exceeded: timed out waiting for agent updates",
                "timeout",
            ),
            ("HTTP 503 upstream overloaded", "upstream"),
            ("OFFICIAL_LS_CONFLICT:{\"host\":\"local\"}", "conflict"),
            ("request was canceled by user", "canceled"),
            ("some brand new mysterious failure", "unknown"),
        ];

        for (raw, expected_cat) in cases {
            let diag = diagnose_error_zh(raw);
            assert_eq!(diag.category, expected_cat, "failed for raw={raw}");
            assert!(!diag.title.is_empty());
            assert!(!diag.suggestion.is_empty());
            assert!(
                !diag.title.contains('\u{00B7}'),
                "middle dot forbidden in title"
            );
            assert!(
                !diag.suggestion.contains('\u{00B7}'),
                "middle dot forbidden in suggestion"
            );
            assert_eq!(diag.raw, raw);
        }
    }

    #[test]
    fn serializes_and_summarizes_btw_side_thread() {
        let mut thread = BtwSideThread::new("conv-main-1", "确认异步锁顺序");
        thread.push_message("user", "这里需要把锁放到 await 前释放吗？");
        thread.push_message("assistant", "是的，避免跨 await 持有非 Send 锁。");

        let json_str = serialize_btw_threads_json(&[thread.clone()]).unwrap();
        assert!(json_str.contains("parentCascadeId"));
        assert!(json_str.contains("createdAt"));

        let round_tripped = parse_btw_threads_json(&json_str).unwrap();
        assert_eq!(round_tripped, vec![thread.clone()]);

        let summary = thread.build_main_thread_summary();
        assert!(summary.contains("【侧边追问总结】确认异步锁顺序"));
        assert!(summary.contains("问：这里需要把锁放到 await 前释放吗？"));
        assert!(summary.contains("答：是的，避免跨 await 持有非 Send 锁。"));
    }

    #[tokio::test]
    async fn persists_and_reloads_btw_threads_on_disk() {
        let dir = std::env::temp_dir().join(format!("ag-btw-test-{}", Uuid::new_v4()));
        let file = dir.join("nested").join("btw-threads.json");

        assert!(load_btw_threads(&file).await.unwrap().is_empty());

        let mut thread = BtwSideThread::new("conv-main-9", "核对缓存策略");
        thread.push_message("user", "缓存窗口是几分钟？");
        thread.push_message("assistant", "默认 5 分钟窗口。");
        save_btw_threads(&file, std::slice::from_ref(&thread))
            .await
            .unwrap();

        let reloaded = load_btw_threads(&file).await.unwrap();
        assert_eq!(reloaded, vec![thread]);

        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn collects_btw_side_ids_and_parses_official_annotations() {
        let dir = std::env::temp_dir().join(format!("ag-btw-hide-test-{}", Uuid::new_v4()));
        let parent_file = dir.join("parent-1.json");
        let mut t1 = BtwSideThread::new("parent-1", "旁路问题一");
        t1.side_cascade_id = Some("11111111-1111-4111-8111-111111111111".to_owned());
        let mut t2 = BtwSideThread::new("parent-1", "旁路问题二");
        t2.side_cascade_id = Some("22222222-2222-4222-8222-222222222222".to_owned());
        save_btw_threads(&parent_file, &[t1, t2]).await.unwrap();

        let parent_ids = collect_btw_side_cascade_ids_for_parent(&parent_file).await;
        assert_eq!(
            parent_ids,
            vec![
                "11111111-1111-4111-8111-111111111111",
                "22222222-2222-4222-8222-222222222222",
            ]
        );

        let all_ids = collect_all_btw_side_cascade_ids(&dir).await;
        assert!(all_ids.contains("11111111-1111-4111-8111-111111111111"));
        assert!(all_ids.contains("22222222-2222-4222-8222-222222222222"));

        remove_btw_threads_file(&parent_file).await;
        assert!(collect_all_btw_side_cascade_ids(&dir).await.is_empty());

        let pbtxt = r#"
title: "Main"
side_question_cascade_ids: "33333333-3333-4333-8333-333333333333"
side_question_cascade_ids: "44444444-4444-4444-8444-444444444444"
side_question_cascade_ids: "../evil"
"#;
        assert_eq!(
            extract_annotation_side_question_ids(pbtxt),
            vec![
                "33333333-3333-4333-8333-333333333333",
                "44444444-4444-4444-8444-444444444444",
            ]
        );

        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[test]
    fn parses_leading_slash_commands_and_builds_structured_payload() {
        assert_eq!(
            parse_leading_slash_command("/compact"),
            Some(("compact".to_owned(), "".to_owned()))
        );
        assert_eq!(
            parse_leading_slash_command("  /Code-Review   check diff  "),
            Some(("code-review".to_owned(), "check diff".to_owned()))
        );
        // Must not treat POSIX file paths as slash commands
        assert_eq!(parse_leading_slash_command("/code/antigravity-desktop/src"), None);
        assert_eq!(parse_leading_slash_command("hello /compact"), None);

        let info = json!({"name": "compact", "type": 1, "icon": "collapse_all"});
        let cfg = build_cascade_config("MODEL_TEST", None, None, None).unwrap();
        let payload = build_send_user_message_payload_with_slash(
            "11111111-1111-4111-8111-111111111111",
            "/compact",
            cfg,
            &SendOptions::default(),
            Some(&info),
            Some(""),
        )
        .unwrap();
        assert_eq!(payload["items"].as_array().unwrap().len(), 1);
        assert_eq!(
            payload["items"][0]["item"]["slashCommand"]["info"]["name"],
            "compact"
        );
    }

    #[test]
    fn parses_suggested_user_input_and_handles_unsupported_errors() {
        let parsed = parse_suggested_user_input_response(&json!({
            "suggestedUserInput": "  继续运行单元测试验证改动  \n",
            "stepIndex": 12
        }));
        assert_eq!(
            parsed,
            SuggestedUserInputResult {
                suggested_user_input: "继续运行单元测试验证改动".into(),
                step_index: 12,
                supported: true,
            }
        );
        let serialized = serde_json::to_value(&parsed).unwrap();
        assert_eq!(serialized["suggestedUserInput"], "继续运行单元测试验证改动");
        assert_eq!(serialized["stepIndex"], 12);
        assert_eq!(serialized["supported"], true);

        // Empty response `{}` (proto3 default / no suggestion)
        let empty = parse_suggested_user_input_response(&json!({}));
        assert_eq!(
            empty,
            SuggestedUserInputResult {
                suggested_user_input: String::new(),
                step_index: -1,
                supported: true,
            }
        );

        // Stringified stepIndex and whitespace-only input
        let str_step = parse_suggested_user_input_response(&json!({
            "suggestedUserInput": "   ",
            "stepIndex": "0"
        }));
        assert_eq!(str_step.suggested_user_input, "");
        assert_eq!(str_step.step_index, 0);
        assert!(str_step.supported);

        // Unimplemented / 404 error classification & fallback value
        assert!(is_suggested_user_input_unsupported_message(
            "exa.language_server_pb.LanguageServerService/GetSuggestedUserInput returned HTTP 404 Not Found"
        ));
        assert!(is_suggested_user_input_unsupported_message(
            "unimplemented: local: GetSuggestedUserInput: unimplemented"
        ));
        assert!(is_suggested_user_input_unsupported_message(
            "unknown method GetSuggestedUserInput"
        ));
        assert!(!is_suggested_user_input_unsupported_message("deadline exceeded"));

        let unsupported = unsupported_suggested_user_input();
        assert_eq!(
            unsupported,
            SuggestedUserInputResult {
                suggested_user_input: String::new(),
                step_index: -1,
                supported: false,
            }
        );
        let unsupported_json = serde_json::to_value(&unsupported).unwrap();
        assert_eq!(unsupported_json["suggestedUserInput"], "");
        assert_eq!(unsupported_json["stepIndex"], -1);
        assert_eq!(unsupported_json["supported"], false);
    }
}
