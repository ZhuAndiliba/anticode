use crate::remote::{Remote, SwarmDiskState};
use anyhow::{Result, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmGoal {
    pub title: String,
    pub line: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmThread {
    pub id: String,
    pub title: String,
    pub goal: String,
    pub tasks: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    goal: Option<SwarmGoal>,
    threads: Vec<SwarmThread>,
    members: Vec<Member>,
    messages: Vec<Message>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Running,
    Stopping,
    Idle,
    Killed,
    Unknown,
}

impl Status {
    fn from_ls(status: &Value) -> Self {
        match status.as_str() {
            Some("CASCADE_RUN_STATUS_RUNNING" | "CASCADE_RUN_STATUS_BUSY") => Self::Running,
            Some("CASCADE_RUN_STATUS_CANCELING") => Self::Stopping,
            Some("CASCADE_RUN_STATUS_IDLE") => Self::Idle,
            _ => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Member {
    id: String,
    name: Option<String>,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    brief: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_post_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_post_preview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    seq: u64,
    agent: String,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    time: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "role", content = "text", rename_all = "camelCase")]
pub enum Entry {
    User(String),
    Agent(String),
    Error(String),
}

fn list(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn input_items(step: &Value) -> impl Iterator<Item = &str> {
    list(&step["userInput"]["items"]).filter_map(|item| item["text"].as_str())
}

fn sequence(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| value.as_str()?.parse().ok())
}

fn non_empty_str(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", head.trim_end())
    } else {
        head
    }
}

fn summarize_line(text: &str, max_chars: usize) -> Option<String> {
    for raw_line in text.lines() {
        let mut line = raw_line.trim();
        if line.is_empty()
            || line.starts_with("```")
            || line.chars().all(|c| c == '-' || c == '=' || c == '*')
        {
            continue;
        }
        line = line.trim_start_matches('#').trim();
        if let Some(rest) = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")) {
            line = rest.trim();
        }
        let cleaned = line.replace("**", "").replace('`', "");
        let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
        if !collapsed.is_empty() {
            return Some(truncate_chars(&collapsed, max_chars));
        }
    }
    None
}

fn strip_mention_prefix<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let trimmed = text.trim_start();
    let rest = trimmed.strip_prefix('@')?.strip_prefix(name)?;
    let next = rest.chars().next();
    match next {
        None => Some(""),
        Some(ch) if ch.is_whitespace() || matches!(ch, ':' | '：' | ',' | '，' | '-') => {
            Some(rest.trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, ':' | '：' | ',' | '，' | '-')
            }))
        }
        _ => None,
    }
}

fn extract_model(value: &Value) -> Option<String> {
    non_empty_str(&value["model_display_name"])
        .or_else(|| non_empty_str(&value["modelDisplayName"]))
        .or_else(|| non_empty_str(&value["model"]))
        .map(String::from)
}

fn parse_json_arg(value: &Value) -> Option<Value> {
    if value.is_object() {
        Some(value.clone())
    } else {
        value
            .as_str()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
    }
}

fn is_plan_json_path(path: &str) -> bool {
    let normalized = path.trim().replace('\\', "/");
    normalized.ends_with("/swarm/plan.json") || normalized == "swarm/plan.json"
}

fn parse_plan_json(raw: &str) -> Option<(Option<SwarmGoal>, Vec<SwarmThread>)> {
    let parsed = serde_json::from_str::<Value>(raw).ok()?;
    let obj = parsed.as_object()?;

    let goal = obj.get("goal").and_then(|g| {
        if let Some(s) = non_empty_str(g) {
            Some(SwarmGoal {
                title: s.to_string(),
                line: String::new(),
            })
        } else if g.is_object() {
            let title = non_empty_str(&g["title"]).unwrap_or_default().to_string();
            let line = non_empty_str(&g["line"])
                .or_else(|| non_empty_str(&g["summary"]))
                .or_else(|| non_empty_str(&g["description"]))
                .unwrap_or_default()
                .to_string();
            if title.is_empty() && line.is_empty() {
                None
            } else {
                Some(SwarmGoal { title, line })
            }
        } else {
            None
        }
    });

    let mut threads = Vec::new();
    for (idx, item) in list(obj.get("threads").unwrap_or(&Value::Null)).enumerate() {
        let Some(t_obj) = item.as_object() else {
            continue;
        };
        let id = non_empty_str(t_obj.get("id").unwrap_or(&Value::Null))
            .map(String::from)
            .unwrap_or_else(|| format!("thread-{}", idx + 1));
        let title = non_empty_str(t_obj.get("title").unwrap_or(&Value::Null))
            .or_else(|| non_empty_str(t_obj.get("name").unwrap_or(&Value::Null)))
            .unwrap_or(&id)
            .to_string();
        let thread_goal = non_empty_str(t_obj.get("goal").unwrap_or(&Value::Null))
            .or_else(|| non_empty_str(t_obj.get("line").unwrap_or(&Value::Null)))
            .or_else(|| non_empty_str(t_obj.get("summary").unwrap_or(&Value::Null)))
            .unwrap_or_default()
            .to_string();
        let raw_tasks = t_obj
            .get("tasks")
            .or_else(|| t_obj.get("members"))
            .or_else(|| t_obj.get("workers"))
            .unwrap_or(&Value::Null);
        let tasks = list(raw_tasks)
            .filter_map(|task| {
                if let Some(s) = non_empty_str(task) {
                    Some(s.to_string())
                } else {
                    non_empty_str(&task["owner"])
                        .or_else(|| non_empty_str(&task["worker"]))
                        .or_else(|| non_empty_str(&task["member"]))
                        .or_else(|| non_empty_str(&task["agent"]))
                        .or_else(|| non_empty_str(&task["name"]))
                        .or_else(|| non_empty_str(&task["title"]))
                        .or_else(|| non_empty_str(&task["id"]))
                        .map(String::from)
                }
            })
            .collect::<Vec<_>>();
        threads.push(SwarmThread {
            id,
            title,
            goal: thread_goal,
            tasks,
        });
    }

    if goal.is_none() && threads.is_empty() {
        None
    } else {
        Some((goal, threads))
    }
}

fn extract_plan_from_step(step: &Value) -> Option<(Option<SwarmGoal>, Vec<SwarmThread>)> {
    // 1. Direct writeFile / writeToFile / codeAction step payloads
    for (path_ptrs, content_ptrs) in [
        (
            &[
                "/writeFile/path",
                "/writeFile/Path",
                "/writeFile/targetFile",
                "/writeFile/absolutePathUri",
                "/writeFile/filePath",
            ][..],
            &[
                "/writeFile/content",
                "/writeFile/Content",
                "/writeFile/codeContent",
                "/writeFile/CodeContent",
                "/writeFile/modifiedContent",
            ][..],
        ),
        (
            &[
                "/writeToFile/targetFile",
                "/writeToFile/TargetFile",
                "/writeToFile/path",
                "/writeToFile/Path",
                "/writeToFile/absolutePathUri",
            ][..],
            &[
                "/writeToFile/codeContent",
                "/writeToFile/CodeContent",
                "/writeToFile/content",
                "/writeToFile/Content",
                "/writeToFile/modifiedContent",
            ][..],
        ),
        (
            &[
                "/codeAction/targetFile",
                "/codeAction/uri",
                "/codeAction/actionSpec/createFile/path/absoluteUri",
                "/codeAction/actionSpec/createFile/path",
            ][..],
            &[
                "/codeAction/modifiedContent",
                "/codeAction/content",
                "/codeAction/actionSpec/createFile/replacementContent",
                "/codeAction/actionSpec/createFile/content",
            ][..],
        ),
    ] {
        let path = path_ptrs
            .iter()
            .find_map(|ptr| step.pointer(ptr).and_then(non_empty_str));
        if let Some(path) = path
            && is_plan_json_path(path)
            && let Some(content) = content_ptrs
                .iter()
                .find_map(|ptr| step.pointer(ptr).and_then(non_empty_str))
            && let Some(plan) = parse_plan_json(content)
        {
            return Some(plan);
        }
    }

    // 2. Generic write_file step arguments
    for ptr in [
        "/generic/arguments",
        "/generic/args",
        "/generic/input",
        "/generic/toolCall/arguments",
        "/generic/call/arguments",
    ] {
        if let Some(args) = step.pointer(ptr).and_then(parse_json_arg) {
            let path = non_empty_str(&args["Path"])
                .or_else(|| non_empty_str(&args["path"]))
                .or_else(|| non_empty_str(&args["TargetFile"]))
                .or_else(|| non_empty_str(&args["targetFile"]));
            let content = non_empty_str(&args["Content"])
                .or_else(|| non_empty_str(&args["content"]))
                .or_else(|| non_empty_str(&args["CodeContent"]))
                .or_else(|| non_empty_str(&args["codeContent"]));
            if let (Some(path), Some(content)) = (path, content)
                && is_plan_json_path(path)
                && let Some(plan) = parse_plan_json(content)
            {
                return Some(plan);
            }
        }
    }

    // 3. plannerResponse.toolCalls (write_file / write_to_file)
    let mut latest = None;
    for call in list(&step["plannerResponse"]["toolCalls"]) {
        let tool_name = call["name"].as_str().unwrap_or_default();
        if !(tool_name.ends_with("write_file") || tool_name.ends_with("write_to_file")) {
            continue;
        }
        let args = call
            .get("argumentsJson")
            .and_then(parse_json_arg)
            .or_else(|| call.get("arguments").and_then(parse_json_arg));
        let Some(args) = args else {
            continue;
        };
        let path = non_empty_str(&args["Path"])
            .or_else(|| non_empty_str(&args["path"]))
            .or_else(|| non_empty_str(&args["TargetFile"]))
            .or_else(|| non_empty_str(&args["targetFile"]));
        let content = non_empty_str(&args["Content"])
            .or_else(|| non_empty_str(&args["content"]))
            .or_else(|| non_empty_str(&args["CodeContent"]))
            .or_else(|| non_empty_str(&args["codeContent"]));
        if let (Some(path), Some(content)) = (path, content)
            && is_plan_json_path(path)
            && let Some(plan) = parse_plan_json(content)
        {
            latest = Some(plan);
        }
    }
    latest
}

fn collect_brief_args_from_step(step: &Value, briefs: &mut HashMap<String, String>) {
    let mut record = |args: &Value| {
        if args["action"].as_str() != Some("add") {
            return;
        }
        let Some(name) = non_empty_str(&args["name"]) else {
            return;
        };
        let Some(brief_raw) = non_empty_str(&args["brief"]) else {
            return;
        };
        if let Some(summary) = summarize_line(brief_raw, 140) {
            briefs.insert(name.to_string(), summary.clone());
            // Support sharded workers (<name>-1 .. <name>-k) when tasks or n is set
            if let Some(tasks) = args["tasks"].as_array() {
                for (i, task) in tasks.iter().enumerate() {
                    let shard_name = format!("{}-{}", name, i + 1);
                    let shard_summary = non_empty_str(task)
                        .and_then(|t| summarize_line(t, 140))
                        .unwrap_or_else(|| summary.clone());
                    briefs.insert(shard_name, shard_summary);
                }
            } else if let Some(count) = args["n"].as_u64() {
                for i in 1..=count.min(32) {
                    briefs.insert(format!("{}-{}", name, i), summary.clone());
                }
            }
        }
    };

    for ptr in [
        "/generic/arguments",
        "/generic/args",
        "/generic/input",
        "/generic/toolCall/arguments",
        "/generic/call/arguments",
    ] {
        if let Some(args) = step.pointer(ptr).and_then(parse_json_arg) {
            record(&args);
        }
    }

    for call in list(&step["plannerResponse"]["toolCalls"]) {
        let tool_name = call["name"].as_str().unwrap_or_default();
        if !tool_name.ends_with("swarm") {
            continue;
        }
        if let Some(args) = call
            .get("argumentsJson")
            .and_then(parse_json_arg)
            .or_else(|| call.get("arguments").and_then(parse_json_arg))
        {
            record(&args);
        }
    }
}

fn mark_member_killed(members: &mut [Member], id: Option<&str>, name: Option<&str>) {
    if let Some(target_id) = id
        && let Some(member) = members.iter_mut().find(|m| m.id == target_id)
    {
        member.status = Status::Killed;
        return;
    }
    if let Some(target_name) = name {
        for member in members.iter_mut() {
            if member.name.as_deref() == Some(target_name) {
                member.status = Status::Killed;
            }
        }
    }
}

fn push_or_update_member(
    members: &mut Vec<Member>,
    cascade: &str,
    id: &str,
    name: &str,
    model: Option<String>,
    brief: Option<String>,
) -> bool {
    if name.is_empty() || uuid::Uuid::parse_str(id).is_err() || id == cascade {
        return false;
    }
    if let Some(existing) = members.iter_mut().find(|member| member.id == id) {
        if existing.model.is_none() {
            existing.model = model;
        }
        if existing.brief.is_none() {
            existing.brief = brief;
        }
    } else {
        members.push(Member {
            id: id.into(),
            name: Some(name.into()),
            status: Status::Unknown,
            model,
            brief,
            last_post_seq: None,
            last_post_preview: None,
        });
    }
    true
}

fn board(cascade: &str, trajectory: &Value) -> Board {
    let steps = &trajectory["trajectory"]["steps"];
    let mut invoked = list(steps)
        .flat_map(input_items)
        .any(|text| text.starts_with("/swarm "));
    let mut members = Vec::<Member>::new();
    let mut messages = BTreeMap::<u64, Message>::new();
    let mut title: Option<String> = None;
    let mut goal: Option<SwarmGoal> = None;
    let mut threads: Vec<SwarmThread> = Vec::new();
    let mut brief_by_name = HashMap::<String, String>::new();
    let mut coordinator_model: Option<String> = None;

    for step in list(steps) {
        collect_brief_args_from_step(step, &mut brief_by_name);

        if let Some((plan_goal, plan_threads)) = extract_plan_from_step(step) {
            if plan_goal.is_some() {
                goal = plan_goal;
            }
            if !plan_threads.is_empty() {
                threads = plan_threads;
            }
        }

        let result_str = {
            let result = &step["generic"]["result"];
            result.as_str().or_else(|| result["result"].as_str())
        };
        let Some(result) = result_str.and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        else {
            continue;
        };

        let status_field = result["status"].as_str().unwrap_or_default();

        if status_field == "added"
            && result["open_board"]
                .as_str()
                .is_some_and(|link| link.contains("(sidecar://swarm/swarm_board/"))
        {
            if let (Some(id), Some(name)) =
                (result["conversation_id"].as_str(), result["name"].as_str())
            {
                let model = extract_model(&result);
                let brief = non_empty_str(&result["brief"])
                    .and_then(|b| summarize_line(b, 140))
                    .or_else(|| brief_by_name.get(name).cloned());
                if push_or_update_member(&mut members, cascade, id, name, model, brief) {
                    invoked = true;
                }
            }
            // Handle sharded/batch add responses (`workers` or `members` array)
            for list_key in ["workers", "members"] {
                for entry in list(&result[list_key]) {
                    if let (Some(id), Some(name)) =
                        (entry["conversation_id"].as_str(), entry["name"].as_str())
                    {
                        let model = extract_model(entry).or_else(|| extract_model(&result));
                        let brief = non_empty_str(&entry["brief"])
                            .and_then(|b| summarize_line(b, 140))
                            .or_else(|| brief_by_name.get(name).cloned());
                        if push_or_update_member(&mut members, cascade, id, name, model, brief) {
                            invoked = true;
                        }
                    }
                }
            }
        } else if status_field == "killed" {
            let target_id = non_empty_str(&result["conversation_id"]);
            let target_name = non_empty_str(&result["name"]);
            mark_member_killed(&mut members, target_id, target_name);
        } else if status_field == "titled" {
            if let Some(t) = non_empty_str(&result["title"]) {
                title = Some(t.to_string());
            }
        } else if matches!(status_field, "switched" | "model_switched" | "updated")
            && let Some(model) = extract_model(&result)
        {
            match non_empty_str(&result["name"]) {
                Some("coordinator") | None => coordinator_model = Some(model),
                Some(name) => {
                    for m in members.iter_mut() {
                        if m.name.as_deref() == Some(name) && m.status != Status::Killed {
                            m.model = Some(model.clone());
                        }
                    }
                }
            }
        }

        // Also inspect roster/status tool snapshots for permanent `killed` state & model metadata
        for list_key in ["members", "roster"] {
            if result[list_key].is_array() && status_field != "added" {
                for entry in list(&result[list_key]) {
                    let entry_name = non_empty_str(&entry["name"]);
                    let entry_id = non_empty_str(&entry["conversation_id"]);
                    let entry_state = non_empty_str(&entry["state"])
                        .or_else(|| non_empty_str(&entry["status"]))
                        .unwrap_or_default();
                    if entry_state.eq_ignore_ascii_case("killed") {
                        mark_member_killed(&mut members, entry_id, entry_name);
                    }
                    if let Some(model) = extract_model(entry) {
                        if entry_name == Some("coordinator") {
                            coordinator_model = Some(model);
                        } else if let Some(name) = entry_name {
                            for m in members.iter_mut() {
                                if m.name.as_deref() == Some(name) {
                                    m.model = Some(model.clone());
                                }
                            }
                        }
                    }
                }
            }
        }

        if sequence(&result["head"]).is_some() {
            for message in list(&result["messages"]) {
                if let (Some(seq), Some(agent), Some(text)) = (
                    sequence(&message["seq"]),
                    message["agent"].as_str(),
                    message["text"].as_str(),
                ) {
                    let time = non_empty_str(&message["time"])
                        .or_else(|| non_empty_str(&message["timestamp"]))
                        .or_else(|| non_empty_str(&message["created_at"]))
                        .or_else(|| non_empty_str(&message["createdAt"]))
                        .map(String::from);
                    messages
                        .entry(seq)
                        .and_modify(|existing| {
                            if existing.time.is_none() {
                                existing.time = time.clone();
                            }
                        })
                        .or_insert_with(|| Message {
                            seq,
                            agent: agent.into(),
                            text: text.into(),
                            time,
                        });
                }
            }
        }
    }

    if !invoked {
        return Board::default();
    }

    members.insert(
        0,
        Member {
            id: cascade.into(),
            name: None,
            status: Status::from_ls(&trajectory["status"]),
            model: coordinator_model,
            brief: None,
            last_post_seq: None,
            last_post_preview: None,
        },
    );

    let ordered_messages: Vec<Message> = messages.into_values().collect();

    // Enrich each member with brief (from args or earliest @name board post) and latest post preview
    for member in &mut members {
        if let Some(name) = member.name.as_deref()
            && member.brief.is_none()
        {
            member.brief = brief_by_name.get(name).cloned().or_else(|| {
                ordered_messages.iter().find_map(|msg| {
                    let body = strip_mention_prefix(&msg.text, name)?;
                    summarize_line(body, 140)
                })
            });
        }
        let agent_key = member.name.as_deref().unwrap_or("coordinator");
        if let Some(latest) = ordered_messages
            .iter()
            .rev()
            .find(|msg| msg.agent == agent_key)
        {
            member.last_post_seq = Some(latest.seq);
            member.last_post_preview = summarize_line(&latest.text, 140);
        }
    }

    Board {
        title,
        goal,
        threads,
        members,
        messages: ordered_messages,
    }
}

async fn coordinator(remote: &Remote, cascade: &str) -> Result<Board> {
    let response = remote
        .unary("GetCascadeTrajectory", json!({"cascadeId": cascade}))
        .await?;
    Ok(board(cascade, &response))
}

pub async fn snapshot(remote: &Remote, cascade: &str) -> Result<Board> {
    let mut board = coordinator(remote, cascade).await?;
    if board.members.len() > 1 {
        let response = remote.unary("GetAllCascadeTrajectories", json!({})).await?;
        for member in board.members.iter_mut().skip(1) {
            if member.status == Status::Killed {
                continue;
            }
            member.status = Status::from_ls(&response["trajectorySummaries"][&member.id]["status"]);
        }
    }
    Ok(board)
}

async fn require_member(remote: &Remote, cascade: &str, member: &str) -> Result<()> {
    if !coordinator(remote, cascade)
        .await?
        .members
        .iter()
        .any(|entry| entry.id == member)
    {
        bail!("Conversation is not a member of this Swarm.");
    }
    Ok(())
}

pub async fn transcript(remote: &Remote, cascade: &str, member: &str) -> Result<Vec<Entry>> {
    require_member(remote, cascade, member).await?;
    let response = remote
        .unary("GetCascadeTrajectorySteps", json!({"cascadeId": member}))
        .await?;
    Ok(entries(&response["steps"]))
}

fn entries(steps: &Value) -> Vec<Entry> {
    let mut entries = Vec::new();
    for step in list(steps) {
        for text in input_items(step).filter(|text| !text.is_empty()) {
            entries.push(Entry::User(text.into()));
        }
        if let Some(text) = step
            .pointer("/plannerResponse/response")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            entries.push(Entry::Agent(text.into()));
        }
        if let Some(error) = crate::chat::fatal_step_error(step) {
            entries.push(Entry::Error(error.into()));
        }
    }
    entries
}

pub async fn stop(remote: &Remote, cascade: &str, member: &str) -> Result<()> {
    require_member(remote, cascade, member).await?;
    remote
        .unary("CancelCascadeInvocation", json!({"cascadeId": member}))
        .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Mobile Link v2 Swarm snapshot & worker helpers (additive; desktop API unchanged)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MobileSwarmStatus {
    Running,
    Stopping,
    Idle,
    Killed,
    Unknown,
}

impl MobileSwarmStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::Stopping)
    }

    fn from_ls(status: &Value) -> Self {
        match status.as_str() {
            Some("CASCADE_RUN_STATUS_RUNNING" | "CASCADE_RUN_STATUS_BUSY") => Self::Running,
            Some("CASCADE_RUN_STATUS_CANCELING") => Self::Stopping,
            Some("CASCADE_RUN_STATUS_IDLE") => Self::Idle,
            _ => Self::Unknown,
        }
    }

    fn from_desktop(status: Status) -> Self {
        match status {
            Status::Running => Self::Running,
            Status::Stopping => Self::Stopping,
            Status::Idle => Self::Idle,
            Status::Killed => Self::Killed,
            Status::Unknown => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileSwarmMember {
    pub id: String,
    pub name: String,
    pub is_coordinator: bool,
    pub status: MobileSwarmStatus,
    pub model: Option<String>,
    pub brief: Option<String>,
    pub step_count: Option<u32>,
    pub started_at: Option<String>,
    pub updated_at: Option<String>,
    pub last_post_seq: Option<u64>,
    pub last_post_preview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileSwarmMessage {
    pub seq: u64,
    pub agent: String,
    pub text: String,
    pub time: Option<String>,
    pub is_brief: bool,
    pub mentions: Vec<String>,
    pub is_all: bool,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct MobileSwarmSnapshot {
    pub title: Option<String>,
    pub members: Vec<MobileSwarmMember>,
    pub messages: Vec<MobileSwarmMessage>,
}

const MAX_MOBILE_BRIEF_CHARS: usize = 4_000;

fn parse_step_count(value: &Value) -> Option<u32> {
    value
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .or_else(|| value.as_str()?.trim().parse::<u32>().ok())
}

fn is_mention_boundary_char(ch: char) -> bool {
    !(ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

/// Extracts `@name` and `@all` mentions against a fixed roster (including shard group
/// prefixes like `@worker` matching `worker-1`, `worker-2`).
pub fn parse_board_mentions(text: &str, roster_names: &[String]) -> (Vec<String>, bool) {
    if !text.contains('@') {
        return (Vec::new(), false);
    }
    let mut lower_to_canonical: HashMap<String, String> = HashMap::new();
    let mut shard_groups: HashMap<String, Vec<String>> = HashMap::new();
    for name in roster_names {
        let lower = name.to_ascii_lowercase();
        lower_to_canonical.insert(lower, name.clone());
        if let Some((prefix, suffix)) = name.rsplit_once('-')
            && !prefix.is_empty()
            && !suffix.is_empty()
            && suffix.bytes().all(|b| b.is_ascii_digit())
        {
            shard_groups
                .entry(prefix.to_ascii_lowercase())
                .or_default()
                .push(name.clone());
        }
    }

    let mut mentions = Vec::new();
    let mut seen = HashSet::new();
    let mut is_all = false;
    let bytes = text.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        if bytes[idx] == b'@' {
            let prev_ok = if idx == 0 {
                true
            } else {
                text[..idx]
                    .chars()
                    .next_back()
                    .is_none_or(is_mention_boundary_char)
            };
            if prev_ok && idx + 1 < bytes.len() && bytes[idx + 1].is_ascii_alphanumeric() {
                let start = idx + 1;
                let mut end = start;
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'-')
                    && end - start < 24
                {
                    end += 1;
                }
                let next_ok = end == bytes.len()
                    || !(bytes[end].is_ascii_alphanumeric()
                        || bytes[end] == b'_'
                        || bytes[end] == b'-');
                if next_ok {
                    let token_lower = text[start..end].to_ascii_lowercase();
                    if token_lower == "all" {
                        is_all = true;
                    } else if let Some(canonical) = lower_to_canonical.get(&token_lower) {
                        if seen.insert(canonical.clone()) {
                            mentions.push(canonical.clone());
                        }
                    } else if let Some(shards) = shard_groups.get(&token_lower) {
                        for shard in shards {
                            if seen.insert(shard.clone()) {
                                mentions.push(shard.clone());
                            }
                        }
                    }
                }
                idx = end;
                continue;
            }
        }
        idx += 1;
    }
    (mentions, is_all)
}

fn collect_full_brief_args_from_steps(steps: &[Value]) -> HashMap<String, String> {
    let mut briefs = HashMap::new();
    let mut record = |args: &Value| {
        if args["action"].as_str() != Some("add") {
            return;
        }
        let Some(name) = non_empty_str(&args["name"]) else {
            return;
        };
        let Some(brief_raw) = non_empty_str(&args["brief"]) else {
            return;
        };
        let full = truncate_chars(brief_raw, MAX_MOBILE_BRIEF_CHARS);
        briefs.insert(name.to_owned(), full.clone());
        if let Some(tasks) = args["tasks"].as_array() {
            for (i, task) in tasks.iter().enumerate() {
                let shard_name = format!("{name}-{}", i + 1);
                let shard_brief = match non_empty_str(task) {
                    Some(t) => truncate_chars(&format!("{t}\n\n{brief_raw}"), MAX_MOBILE_BRIEF_CHARS),
                    None => full.clone(),
                };
                briefs.insert(shard_name, shard_brief);
            }
        } else if let Some(count) = args["n"].as_u64() {
            for i in 1..=count.min(32) {
                briefs.insert(format!("{name}-{i}"), full.clone());
            }
        }
    };

    for step in steps {
        for ptr in [
            "/generic/arguments",
            "/generic/args",
            "/generic/input",
            "/generic/toolCall/arguments",
            "/generic/call/arguments",
            "/metadata/toolCall/argumentsJson",
            "/generic/toolCall/argumentsJson",
            "/generic/argumentsJson",
        ] {
            if let Some(args) = step.pointer(ptr).and_then(parse_json_arg) {
                record(&args);
            }
        }
        for call in list(&step["plannerResponse"]["toolCalls"]) {
            let tool_name = call["name"].as_str().unwrap_or_default();
            if !tool_name.ends_with("swarm") {
                continue;
            }
            if let Some(args) = call
                .get("argumentsJson")
                .and_then(parse_json_arg)
                .or_else(|| call.get("arguments").and_then(parse_json_arg))
            {
                record(&args);
            }
        }
    }
    briefs
}

fn extract_disk_member_model(entry: &Value) -> Option<String> {
    non_empty_str(&entry["model_display_name"])
        .or_else(|| non_empty_str(&entry["modelDisplayName"]))
        .or_else(|| non_empty_str(&entry["applied_model"]))
        .or_else(|| non_empty_str(&entry["model"]))
        .or_else(|| non_empty_str(&entry["desired_model"]))
        .map(String::from)
}

fn infer_disk_member_status(entry: &Value) -> MobileSwarmStatus {
    let killed = entry["killed"].as_bool() == Some(true)
        || entry["phase"]
            .as_str()
            .is_some_and(|p| p.eq_ignore_ascii_case("KILLED"))
        || entry["state"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("killed"));
    if killed {
        return MobileSwarmStatus::Killed;
    }
    // `wake_mode` takes precedence: sleeping workers in `swarm_wait` keep `phase: "RUNNING"`
    // while `wake_mode` is `"mentions"` or `"any"` (aligned with chat.rs & BaoCode swarm_model.ts).
    if let Some(wake) = entry["wake_mode"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return if wake.eq_ignore_ascii_case("working") {
            MobileSwarmStatus::Running
        } else {
            MobileSwarmStatus::Idle
        };
    }
    let phase_running = entry["phase"]
        .as_str()
        .is_some_and(|p| p.eq_ignore_ascii_case("RUNNING"));
    let state_working = entry["state"]
        .as_str()
        .is_some_and(|s| s.eq_ignore_ascii_case("working") || s.eq_ignore_ascii_case("running"));
    if phase_running || state_working {
        MobileSwarmStatus::Running
    } else if entry["phase"].is_string() || entry["state"].is_string() {
        MobileSwarmStatus::Idle
    } else {
        MobileSwarmStatus::Unknown
    }
}

fn has_swarm_step_evidence(steps: &[Value]) -> bool {
    for step in steps {
        if let Some(text) = crate::chat::user_input_text(step) {
            let trimmed = text.trim();
            if trimmed == "/swarm" || trimmed.starts_with("/swarm ") || trimmed.starts_with("/swarm\n") {
                return true;
            }
        }
        for ptr in [
            "/metadata/toolCall/name",
            "/generic/toolCall/name",
            "/generic/toolName",
            "/generic/name",
        ] {
            if let Some(name) = step.pointer(ptr).and_then(Value::as_str) {
                let clean = name.trim().strip_prefix("default_api:").unwrap_or(name.trim());
                if matches!(clean, "swarm" | "read_board" | "post_message" | "swarm_wait") {
                    return true;
                }
            }
        }
        for call in list(&step["plannerResponse"]["toolCalls"]) {
            if let Some(name) = call["name"].as_str() {
                let clean = name.trim().strip_prefix("default_api:").unwrap_or(name.trim());
                if matches!(clean, "swarm" | "read_board" | "post_message" | "swarm_wait") {
                    return true;
                }
            }
        }
        let result_str = {
            let result = &step["generic"]["result"];
            result.as_str().or_else(|| result["result"].as_str())
        };
        if let Some(raw) = result_str
            && (raw.contains("sidecar://swarm/swarm_board/")
                || serde_json::from_str::<Value>(raw).ok().is_some_and(|v| {
                    v["status"].as_str() == Some("added")
                        && v["open_board"]
                            .as_str()
                            .is_some_and(|s| s.contains("sidecar://swarm/"))
                }))
        {
            return true;
        }
    }
    false
}

/// Pure fusion builder for mobile Swarm snapshots: merges disk `members.json` + `board.jsonl`,
/// optional coordinator trajectory, and optional `GetAllCascadeTrajectories` live summaries.
pub fn build_mobile_snapshot(
    cascade: &str,
    trajectory: Option<&Value>,
    disk: &SwarmDiskState,
    trajectories: Option<&Value>,
) -> Option<MobileSwarmSnapshot> {
    let traj_steps = trajectory
        .and_then(|t| t["trajectory"]["steps"].as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let traj_board = trajectory
        .map(|t| board(cascade, t))
        .unwrap_or_default();
    let full_briefs = collect_full_brief_args_from_steps(traj_steps);

    let disk_members_map = disk
        .members_doc
        .as_ref()
        .and_then(|doc| doc["members"].as_object());
    let has_disk_members = disk_members_map.is_some_and(|m| !m.is_empty());
    let has_traj_swarm = !traj_board.members.is_empty() || has_swarm_step_evidence(traj_steps);
    if !has_disk_members && !has_traj_swarm {
        return None;
    }

    let mut title = disk
        .members_doc
        .as_ref()
        .and_then(|doc| non_empty_str(&doc["title"]))
        .map(String::from)
        .or(traj_board.title);

    let mut members: Vec<MobileSwarmMember> = Vec::new();
    let coord_status = trajectory
        .map(|t| MobileSwarmStatus::from_ls(&t["status"]))
        .unwrap_or(MobileSwarmStatus::Unknown);
    let coord_model = traj_board
        .members
        .first()
        .filter(|m| m.id == cascade)
        .and_then(|m| m.model.clone());
    members.push(MobileSwarmMember {
        id: cascade.to_owned(),
        name: "coordinator".to_owned(),
        is_coordinator: true,
        status: coord_status,
        model: coord_model,
        brief: None,
        step_count: None,
        started_at: None,
        updated_at: None,
        last_post_seq: None,
        last_post_preview: None,
    });

    // Seed workers discovered from coordinator trajectory
    for m in traj_board.members.into_iter().skip(1) {
        let Some(name) = m.name.filter(|n| !n.trim().is_empty()) else {
            continue;
        };
        let brief = full_briefs.get(&name).cloned().or(m.brief);
        members.push(MobileSwarmMember {
            id: m.id,
            name,
            is_coordinator: false,
            status: MobileSwarmStatus::from_desktop(m.status),
            model: m.model,
            brief,
            step_count: None,
            started_at: None,
            updated_at: None,
            last_post_seq: m.last_post_seq,
            last_post_preview: m.last_post_preview,
        });
    }

    // Merge authoritative disk `members.json` (covers helper workers & latest killed/model metadata)
    if let Some(map) = disk_members_map {
        let mut entries: Vec<(&String, &Value)> = map.iter().collect();
        entries.sort_by(|a, b| a.0.cmp(b.0));
        for (raw_name, entry) in entries {
            let name = raw_name.trim();
            if name.is_empty() || !entry.is_object() {
                continue;
            }
            let conv_id = non_empty_str(&entry["conversation_id"])
                .unwrap_or_default()
                .to_owned();
            let is_coord = name.eq_ignore_ascii_case("coordinator")
                || entry["role"]
                    .as_str()
                    .is_some_and(|r| r.eq_ignore_ascii_case("coordinator"))
                || (!conv_id.is_empty() && conv_id == cascade);
            let disk_model = extract_disk_member_model(entry);
            let disk_status = infer_disk_member_status(entry);

            if is_coord {
                if let Some(coord) = members.first_mut() {
                    if coord.model.is_none() {
                        coord.model = disk_model;
                    }
                    if coord.status == MobileSwarmStatus::Unknown
                        && disk_status != MobileSwarmStatus::Unknown
                    {
                        coord.status = disk_status;
                    }
                }
                continue;
            }

            // Prefer matching by conversation_id first, then by case-insensitive name.
            // Disk `members.json` is authoritative: if a killed worker name was recreated with
            // a new conversation_id / active state, overwrite the stale trajectory record.
            let existing_pos = if !conv_id.is_empty() {
                members
                    .iter()
                    .position(|m| !m.is_coordinator && m.id == conv_id)
            } else {
                None
            }
            .or_else(|| {
                members
                    .iter()
                    .position(|m| !m.is_coordinator && m.name.eq_ignore_ascii_case(name))
            });
            if let Some(pos) = existing_pos {
                let m = &mut members[pos];
                let replaced_conv = !conv_id.is_empty() && !m.id.is_empty() && m.id != conv_id;
                m.name = name.to_owned();
                if !conv_id.is_empty() {
                    m.id = conv_id;
                }
                if replaced_conv {
                    m.model = disk_model.or(m.model.take());
                    m.brief = full_briefs.get(name).cloned().or(m.brief.take());
                    m.last_post_seq = None;
                    m.last_post_preview = None;
                    m.status = disk_status;
                } else {
                    if let Some(model) = disk_model {
                        m.model = Some(model);
                    }
                    if disk_status == MobileSwarmStatus::Killed {
                        m.status = MobileSwarmStatus::Killed;
                    } else if (m.status == MobileSwarmStatus::Unknown
                        || m.status == MobileSwarmStatus::Killed)
                        && disk_status != MobileSwarmStatus::Unknown
                    {
                        m.status = disk_status;
                    }
                }
            } else {
                let brief = full_briefs.get(name).cloned();
                members.push(MobileSwarmMember {
                    id: conv_id,
                    name: name.to_owned(),
                    is_coordinator: false,
                    status: disk_status,
                    model: disk_model,
                    brief,
                    step_count: None,
                    started_at: None,
                    updated_at: None,
                    last_post_seq: None,
                    last_post_preview: None,
                });
            }
        }
    }

    // Merge board messages: start with trajectory reads, overlay authoritative disk `board.jsonl`
    struct RawMsg {
        seq: u64,
        agent: String,
        text: String,
        time: Option<String>,
        is_brief: bool,
    }
    let mut msg_map: BTreeMap<u64, RawMsg> = BTreeMap::new();
    for msg in traj_board.messages {
        msg_map.insert(
            msg.seq,
            RawMsg {
                seq: msg.seq,
                agent: msg.agent,
                text: msg.text,
                time: msg.time,
                is_brief: false,
            },
        );
    }
    for line in disk.board_jsonl.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(raw) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(obj) = raw.as_object() else {
            continue;
        };
        let Some(seq) = obj.get("seq").and_then(sequence) else {
            continue;
        };
        let Some(agent) = obj.get("agent").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        let Some(text) = obj.get("text").and_then(Value::as_str) else {
            continue;
        };
        if agent.is_empty() {
            continue;
        }
        let time = obj
            .get("time")
            .and_then(non_empty_str)
            .or_else(|| obj.get("timestamp").and_then(non_empty_str))
            .or_else(|| obj.get("created_at").and_then(non_empty_str))
            .or_else(|| obj.get("createdAt").and_then(non_empty_str))
            .map(String::from);
        let is_brief = obj
            .get("kind")
            .and_then(Value::as_str)
            .is_some_and(|k| k.eq_ignore_ascii_case("brief"));
        msg_map.insert(
            seq,
            RawMsg {
                seq,
                agent: agent.to_owned(),
                text: text.to_owned(),
                time,
                is_brief,
            },
        );
    }

    // Apply live `GetAllCascadeTrajectories` status, stepCount and timestamps
    if let Some(summaries) = trajectories.and_then(|t| t["trajectorySummaries"].as_object()) {
        for member in &mut members {
            if member.id.is_empty() {
                continue;
            }
            let Some(entry) = summaries.get(&member.id) else {
                continue;
            };
            member.step_count = parse_step_count(&entry["stepCount"]);
            member.started_at = non_empty_str(&entry["createdTime"])
                .or_else(|| {
                    entry
                        .pointer("/trajectoryMetadata/createdAt")
                        .and_then(non_empty_str)
                })
                .map(String::from);
            member.updated_at = non_empty_str(&entry["lastModifiedTime"])
                .or_else(|| non_empty_str(&entry["lastUserInputTime"]))
                .map(String::from);
            if member.status != MobileSwarmStatus::Killed {
                let ls_status = MobileSwarmStatus::from_ls(&entry["status"]);
                let has_waiting = entry["waitingSteps"]
                    .as_array()
                    .is_some_and(|arr| !arr.is_empty());
                if has_waiting {
                    member.status = MobileSwarmStatus::Running;
                } else if ls_status != MobileSwarmStatus::Unknown {
                    member.status = ls_status;
                }
            }
        }
    }

    // Compute mentions, normalize sender casing to canonical roster names, and enrich briefs
    let roster_names: Vec<String> = members.iter().map(|m| m.name.clone()).collect();
    let lower_to_canonical: HashMap<String, String> = members
        .iter()
        .map(|m| (m.name.to_ascii_lowercase(), m.name.clone()))
        .collect();
    let messages: Vec<MobileSwarmMessage> = msg_map
        .into_values()
        .map(|raw| {
            let (mentions, is_all) = parse_board_mentions(&raw.text, &roster_names);
            let canonical_agent = lower_to_canonical
                .get(&raw.agent.to_ascii_lowercase())
                .cloned()
                .unwrap_or(raw.agent);
            MobileSwarmMessage {
                seq: raw.seq,
                agent: canonical_agent,
                text: raw.text,
                time: raw.time,
                is_brief: raw.is_brief,
                mentions,
                is_all,
            }
        })
        .collect();

    let mut disk_brief_by_member: HashMap<String, (String, Option<String>)> = HashMap::new();
    for msg in &messages {
        if !msg.is_brief {
            continue;
        }
        for target in &msg.mentions {
            disk_brief_by_member.entry(target.clone()).or_insert_with(|| {
                let body = strip_mention_prefix(&msg.text, target)
                    .unwrap_or(&msg.text)
                    .trim();
                (truncate_chars(body, MAX_MOBILE_BRIEF_CHARS), msg.time.clone())
            });
        }
    }

    for member in &mut members {
        if !member.is_coordinator {
            if let Some((disk_brief, brief_time)) = disk_brief_by_member.get(&member.name) {
                if !disk_brief.is_empty() {
                    member.brief = Some(disk_brief.clone());
                }
                if member.started_at.is_none() {
                    member.started_at = brief_time.clone();
                }
            } else if member.brief.is_none() {
                member.brief = full_briefs.get(&member.name).cloned().or_else(|| {
                    messages.iter().find_map(|msg| {
                        let body = strip_mention_prefix(&msg.text, &member.name)?;
                        let trimmed = body.trim();
                        (!trimmed.is_empty()).then(|| truncate_chars(trimmed, MAX_MOBILE_BRIEF_CHARS))
                    })
                });
            }
        }
        let agent_key = member.name.as_str();
        if let Some(latest) = messages
            .iter()
            .rev()
            .find(|msg| !msg.is_brief && msg.agent == agent_key)
        {
            member.last_post_seq = Some(latest.seq);
            member.last_post_preview = summarize_line(&latest.text, 140);
        }
    }

    if title.is_none() {
        title = traj_board.goal.map(|g| g.title).filter(|s| !s.is_empty());
    }

    Some(MobileSwarmSnapshot {
        title,
        members,
        messages,
    })
}

/// Fetches a mobile Swarm snapshot fusing disk `{members.json, board.jsonl}` + LS live state,
/// automatically falling back to pure LS RPC when disk files are unavailable.
pub async fn mobile_snapshot(remote: &Remote, cascade: &str) -> Result<Option<MobileSwarmSnapshot>> {
    let cascade = crate::chat::validate_cascade_id(cascade)?;
    let disk = remote.read_swarm_disk_state(cascade).await;
    let has_disk_members = disk
        .members_doc
        .as_ref()
        .and_then(|d| d["members"].as_object())
        .is_some_and(|m| !m.is_empty());

    let trajectory = if has_disk_members {
        None
    } else {
        match remote
            .unary("GetCascadeTrajectory", json!({"cascadeId": cascade}))
            .await
        {
            Ok(resp) => Some(resp),
            Err(_) if !disk.board_jsonl.is_empty() => None,
            Err(err) => return Err(err),
        }
    };

    // Quick probe before issuing GetAllCascadeTrajectories so non-Swarm sessions do zero extra RPC
    let preliminary = build_mobile_snapshot(cascade, trajectory.as_ref(), &disk, None);
    let Some(prelim) = preliminary else {
        return Ok(None);
    };
    let has_workers = prelim
        .members
        .iter()
        .any(|m| !m.is_coordinator && !m.id.is_empty());
    if !has_workers {
        return Ok(Some(prelim));
    }

    let trajectories = remote
        .unary("GetAllCascadeTrajectories", json!({}))
        .await
        .ok();
    Ok(build_mobile_snapshot(
        cascade,
        trajectory.as_ref(),
        &disk,
        trajectories.as_ref(),
    ))
}

/// Fetches raw trajectory steps for a single Swarm worker via `GetCascadeTrajectorySteps`
/// (with automatic `load_trajectory` hydration fallback when unloaded).
pub async fn worker_raw_steps(
    remote: &Remote,
    cascade: &str,
    member_id: &str,
) -> Result<Vec<Value>> {
    let _cascade = crate::chat::validate_cascade_id(cascade)?;
    let member_id = crate::chat::validate_cascade_id(member_id)?;
    let resp = match remote
        .unary("GetCascadeTrajectorySteps", json!({"cascadeId": member_id}))
        .await
    {
        Ok(r) if r["steps"].as_array().is_some_and(|arr| !arr.is_empty()) => r,
        first => match crate::chat::load_trajectory(remote, member_id).await {
            Ok(()) => {
                remote
                    .unary("GetCascadeTrajectorySteps", json!({"cascadeId": member_id}))
                    .await?
            }
            Err(_) => first?,
        },
    };
    Ok(resp["steps"].as_array().cloned().unwrap_or_default())
}

/// Stops a Swarm worker identified by worker name (with optional `swarm-worker:` / `@` prefix)
/// or conversation id, supporting both coordinator-spawned workers and helper workers.
pub async fn stop_mobile_member(remote: &Remote, cascade: &str, member_ref: &str) -> Result<()> {
    let clean = member_ref
        .trim()
        .strip_prefix("swarm-worker:")
        .unwrap_or(member_ref.trim())
        .trim_start_matches('@')
        .trim();
    if clean.is_empty() {
        bail!("Swarm member reference is empty.");
    }
    let Some(snap) = mobile_snapshot(remote, cascade).await? else {
        bail!("Conversation is not an active Swarm.");
    };
    let Some(target) = snap.members.iter().find(|m| {
        !m.is_coordinator && (m.name.eq_ignore_ascii_case(clean) || m.id == clean)
    }) else {
        bail!("Swarm member '{}' not found.", clean);
    };
    if target.id.is_empty() {
        bail!("Swarm member '{}' has no conversation id.", clean);
    }
    let member_id = crate::chat::validate_cascade_id(&target.id)?;
    remote
        .unary("CancelCascadeInvocation", json!({"cascadeId": member_id}))
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORKER: &str = "94535282-23aa-4180-97ba-aa1505949a9f";
    const WORKER_2: &str = "11111111-2222-3333-4444-555555555555";

    #[test]
    fn discovers_native_workers_and_deduplicates_board_reads() {
        let add = json!({
            "status": "added",
            "name": "arithmetic",
            "conversation_id": WORKER,
            "open_board": "[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"
        });
        let read = json!({"head": 3, "messages": [
            {"seq": "3", "agent": "arithmetic", "text": "@coordinator [done] 2+2=4"},
            {"seq": 1, "agent": "coordinator", "text": "Compute 2+2"}
        ]});
        let data = json!({
            "status": "CASCADE_RUN_STATUS_RUNNING",
            "trajectory": {"steps": [
                {"generic": {"result": "{}"}},
                {"generic": {"result": add.to_string()}},
                {"generic": {"result": read.to_string()}},
                {"generic": {"result": add.to_string()}},
                {"generic": {"result": read.to_string()}}
            ]}
        });
        let board = board("root", &data);
        assert_eq!(board.members.len(), 2);
        assert_eq!(board.members[0].status, Status::Running);
        assert_eq!(board.members[1].id, WORKER);
        assert_eq!(board.members[1].status, Status::Unknown);
        assert_eq!(
            board.messages.iter().map(|msg| msg.seq).collect::<Vec<_>>(),
            [1, 3]
        );
    }

    #[test]
    fn distinguishes_a_swarm_launch_from_ordinary_chat() {
        let ordinary = json!({"trajectory": {"steps": [
            {"userInput": {"items": [{"text": "How does /swarm work?"}]}},
            {"generic": {"result": r#"{"status":"added","name":"tool result","conversation_id":"not-native"}"#}}
        ]}});
        assert!(board("root", &ordinary).members.is_empty());
        let launch = json!({"status": "CASCADE_RUN_STATUS_IDLE", "trajectory": {"steps": [
            {"userInput": {"items": [{"text": "/swarm launch instructions\nMake a team"}]}}
        ]}});
        assert_eq!(board("root", &launch).members[0].status, Status::Idle);
    }

    #[test]
    fn reads_wrapped_results_from_live_trajectories() {
        let add = json!({
            "status": "added",
            "name": "arithmetic",
            "conversation_id": WORKER,
            "open_board": "[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"
        });
        let read = json!({"head": 3, "messages": [
            {"seq": 3, "agent": "arithmetic", "text": "@coordinator [done] 19 + 23 = 42"}
        ]});
        let data = json!({"trajectory": {"steps": [
            {"generic": {"result": {"fullOutputUri": "file:///tmp/step/7/output.txt", "result": add.to_string()}}},
            {"generic": {"result": {"fullOutputUri": "file:///tmp/step/13/output.txt", "result": read.to_string()}}}
        ]}});
        let board = board("root", &data);
        assert_eq!(board.members[1].id, WORKER);
        assert_eq!(board.messages[0].text, "@coordinator [done] 19 + 23 = 42");
    }

    #[test]
    fn marks_killed_workers_and_extracts_title() {
        let title_res = json!({
            "status": "titled",
            "title": "Desktop Polish Wave 3"
        });
        let add_old = json!({
            "status": "added",
            "name": "old-worker",
            "conversation_id": WORKER,
            "model_display_name": "Gemini 3.1 Pro",
            "open_board": "[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"
        });
        let add_active = json!({
            "status": "added",
            "name": "fix-swarm-ui",
            "conversation_id": WORKER_2,
            "model": "claude-sonnet-4-6",
            "open_board": "[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"
        });
        let kill_old = json!({
            "status": "killed",
            "name": "old-worker"
        });
        let data = json!({
            "status": "CASCADE_RUN_STATUS_RUNNING",
            "trajectory": {"steps": [
                {"generic": {"result": title_res.to_string()}},
                {"generic": {"result": add_old.to_string()}},
                {"generic": {"result": add_active.to_string()}},
                {"generic": {"result": kill_old.to_string()}}
            ]}
        });
        let b = board("root", &data);
        assert_eq!(b.title.as_deref(), Some("Desktop Polish Wave 3"));
        assert_eq!(b.members.len(), 3);
        assert_eq!(b.members[1].name.as_deref(), Some("old-worker"));
        assert_eq!(b.members[1].status, Status::Killed);
        assert_eq!(b.members[1].model.as_deref(), Some("Gemini 3.1 Pro"));
        assert_eq!(b.members[2].name.as_deref(), Some("fix-swarm-ui"));
        assert_eq!(b.members[2].status, Status::Unknown);
        assert_eq!(b.members[2].model.as_deref(), Some("claude-sonnet-4-6"));
    }

    #[test]
    fn parses_latest_plan_json_goal_and_threads() {
        let add = json!({
            "status": "added",
            "name": "fix-swarm-ui",
            "conversation_id": WORKER,
            "open_board": "[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"
        });
        let plan_v1 = json!({
            "goal": {"title": "Draft Plan", "line": "Initial draft"},
            "threads": [{"id": "t1", "title": "Old Thread", "goal": "Old", "tasks": ["old"]}]
        });
        let plan_v2 = json!({
            "goal": {"title": "UI Polish", "line": "Ship clean Swarm board and quota view"},
            "threads": [
                {
                    "id": "swarm-ui",
                    "title": "Swarm 面板重构",
                    "goal": "区分已结束成员并展示消息板",
                    "tasks": ["fix-swarm-ui", "verifier-polish"]
                }
            ]
        });
        let data = json!({
            "status": "CASCADE_RUN_STATUS_IDLE",
            "trajectory": {"steps": [
                {"generic": {"result": add.to_string()}},
                {
                    "writeFile": {
                        "path": "/root/.gemini/antigravity/brain/abc/swarm/plan.json",
                        "content": plan_v1.to_string()
                    }
                },
                {
                    "plannerResponse": {
                        "toolCalls": [
                            {
                                "name": "write_file",
                                "argumentsJson": json!({
                                    "Path": "/root/.gemini/antigravity/brain/abc/swarm/plan.json",
                                    "Content": plan_v2.to_string()
                                }).to_string()
                            }
                        ]
                    }
                }
            ]}
        });
        let b = board("root", &data);
        assert_eq!(
            b.goal,
            Some(SwarmGoal {
                title: "UI Polish".into(),
                line: "Ship clean Swarm board and quota view".into(),
            })
        );
        assert_eq!(b.threads.len(), 1);
        assert_eq!(b.threads[0].id, "swarm-ui");
        assert_eq!(b.threads[0].title, "Swarm 面板重构");
        assert_eq!(b.threads[0].tasks, vec!["fix-swarm-ui", "verifier-polish"]);
    }

    #[test]
    fn extracts_member_briefs_timestamps_and_latest_post_previews() {
        let add_1 = json!({
            "status": "added",
            "name": "fix-swarm-ui",
            "conversation_id": WORKER,
            "model_display_name": "Gemini 3.1 Pro",
            "open_board": "[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"
        });
        let add_2 = json!({
            "status": "added",
            "name": "verifier-polish",
            "conversation_id": WORKER_2,
            "open_board": "[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"
        });
        let read = json!({
            "head": 12,
            "messages": [
                {
                    "seq": 10,
                    "agent": "coordinator",
                    "time": "2026-12-15T10:08:03Z",
                    "text": "@verifier-polish Verify all UI polish patches before merge.\nCheck light and dark themes."
                },
                {
                    "seq": 11,
                    "agent": "fix-swarm-ui",
                    "time": "2026-12-15T10:15:00Z",
                    "text": "Started implementing backend parser."
                },
                {
                    "seq": 12,
                    "agent": "fix-swarm-ui",
                    "time": "2026-12-15T10:25:00Z",
                    "text": "@coordinator [done] Completed Swarm panel redesign with tests passing."
                }
            ]
        });
        let data = json!({
            "status": "CASCADE_RUN_STATUS_RUNNING",
            "trajectory": {"steps": [
                {
                    "plannerResponse": {
                        "toolCalls": [
                            {
                                "name": "swarm",
                                "argumentsJson": json!({
                                    "action": "add",
                                    "name": "fix-swarm-ui",
                                    "brief": "Redesign Swarm panel across Rust and SolidJS.\nKeep tokens consistent."
                                }).to_string()
                            }
                        ]
                    }
                },
                {"generic": {"result": add_1.to_string()}},
                {"generic": {"result": add_2.to_string()}},
                {"generic": {"result": read.to_string()}}
            ]}
        });
        let b = board("root", &data);
        // Coordinator gets latest post preview
        assert_eq!(b.members[0].last_post_seq, Some(10));
        assert!(
            b.members[0]
                .last_post_preview
                .as_deref()
                .unwrap()
                .contains("@verifier-polish")
        );
        // fix-swarm-ui gets brief from tool call args and latest post #12
        assert_eq!(
            b.members[1].brief.as_deref(),
            Some("Redesign Swarm panel across Rust and SolidJS.")
        );
        assert_eq!(b.members[1].last_post_seq, Some(12));
        assert_eq!(
            b.members[1].last_post_preview.as_deref(),
            Some("@coordinator [done] Completed Swarm panel redesign with tests passing.")
        );
        // verifier-polish falls back to @verifier-polish board post for brief
        assert_eq!(
            b.members[2].brief.as_deref(),
            Some("Verify all UI polish patches before merge.")
        );
        assert_eq!(b.members[2].last_post_seq, None);
        // Messages preserve timestamps
        assert_eq!(b.messages[0].time.as_deref(), Some("2026-12-15T10:08:03Z"));
        assert_eq!(b.messages[2].time.as_deref(), Some("2026-12-15T10:25:00Z"));
    }

    #[test]
    fn returns_conversation_text_without_internal_system_steps() {
        let steps = json!([
            {"systemMessage": {"text": "internal"}},
            {"userInput": {"items": [{"text": "question"}]}},
            {"plannerResponse": {"response": "answer"}},
            {"errorMessage": {"error": {"userErrorMessage": "failed"}}}
        ]);
        assert_eq!(
            serde_json::to_value(entries(&steps)).unwrap(),
            json!([
                {"role": "user", "text": "question"},
                {"role": "agent", "text": "answer"},
                {"role": "error", "text": "failed"}
            ])
        );
    }

    #[test]
    fn mobile_snapshot_fuses_disk_helpers_board_jsonl_and_live_trajectories() {
        let helper_id = "22222222-3333-4444-5555-666666666666";
        let disk = SwarmDiskState {
            members_doc: Some(json!({
                "title": "Mobile Swarm Bridge",
                "members": {
                    "coordinator": {
                        "conversation_id": "root",
                        "role": "coordinator",
                        "phase": "IDLE"
                    },
                    "worker-1": {
                        "conversation_id": WORKER,
                        "role": "worker",
                        "model": "Gemini 3.1 Pro",
                        "wake_mode": "working",
                        "phase": "RUNNING"
                    },
                    "helper-a": {
                        "conversation_id": helper_id,
                        "role": "worker",
                        "applied_model": "Claude Sonnet 4.6",
                        "wake_mode": "mentions",
                        "phase": "IDLE"
                    }
                }
            })),
            board_jsonl: [
                json!({
                    "seq": 1,
                    "agent": "coordinator",
                    "kind": "brief",
                    "time": "2026-12-25T01:00:00Z",
                    "text": "@worker-1 Build the mobile swarm projection.\nKeep legacy tests green."
                })
                .to_string(),
                json!({
                    "seq": 2,
                    "agent": "worker-1",
                    "kind": "brief",
                    "time": "2026-12-25T01:01:00Z",
                    "text": "@helper-a Check edge cases in session_mirror."
                })
                .to_string(),
                json!({
                    "seq": 3,
                    "agent": "helper-a",
                    "time": "2026-12-25T01:03:00Z",
                    "text": "@worker-1 @all Verified common_prefix compatibility."
                })
                .to_string(),
                "{truncated trailing line".to_string(),
            ]
            .join("\n"),
        };
        let trajectories = json!({
            "trajectorySummaries": {
                WORKER: {
                    "status": "CASCADE_RUN_STATUS_RUNNING",
                    "stepCount": 14,
                    "createdTime": "2026-12-25T01:00:01Z",
                    "lastModifiedTime": "2026-12-25T01:04:00Z"
                },
                helper_id: {
                    "status": "CASCADE_RUN_STATUS_IDLE",
                    "stepCount": "6",
                    "createdTime": "2026-12-25T01:01:02Z",
                    "lastModifiedTime": "2026-12-25T01:03:05Z"
                }
            }
        });

        let snap = build_mobile_snapshot("root", None, &disk, Some(&trajectories))
            .expect("should build mobile snapshot from disk state");
        assert_eq!(snap.title.as_deref(), Some("Mobile Swarm Bridge"));
        assert_eq!(snap.members.len(), 3);
        assert!(snap.members[0].is_coordinator);

        let helper = snap.members.iter().find(|m| m.name == "helper-a").unwrap();
        assert_eq!(helper.id, helper_id);
        assert_eq!(helper.status, MobileSwarmStatus::Idle);
        assert_eq!(helper.step_count, Some(6));
        assert_eq!(helper.model.as_deref(), Some("Claude Sonnet 4.6"));
        assert_eq!(
            helper.brief.as_deref(),
            Some("Check edge cases in session_mirror.")
        );
        assert_eq!(helper.last_post_seq, Some(3));

        let w1 = snap.members.iter().find(|m| m.name == "worker-1").unwrap();
        assert_eq!(w1.status, MobileSwarmStatus::Running);
        assert_eq!(w1.step_count, Some(14));
        assert!(w1.brief.as_deref().unwrap().contains("Keep legacy tests green."));

        assert_eq!(snap.messages.len(), 3);
        assert!(snap.messages[0].is_brief);
        assert!(!snap.messages[2].is_brief);
        assert!(snap.messages[2].is_all);
        assert_eq!(snap.messages[2].mentions, vec!["worker-1"]);
    }

    #[test]
    fn mobile_snapshot_falls_back_to_ls_trajectory_when_disk_missing() {
        let add = json!({
            "status": "added",
            "name": "researcher",
            "conversation_id": WORKER,
            "model_display_name": "Gemini 3.1 Pro",
            "open_board": "[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"
        });
        let read = json!({
            "head": 2,
            "messages": [
                {"seq": 2, "agent": "researcher", "text": "@coordinator [done] All findings posted."}
            ]
        });
        let traj = json!({
            "status": "CASCADE_RUN_STATUS_IDLE",
            "trajectory": {"steps": [
                {
                    "plannerResponse": {
                        "toolCalls": [{
                            "name": "swarm",
                            "argumentsJson": json!({
                                "action": "add",
                                "name": "researcher",
                                "brief": "Investigate protocol fields.\nVerify every key."
                            }).to_string()
                        }]
                    }
                },
                {"generic": {"result": add.to_string()}},
                {"generic": {"result": read.to_string()}}
            ]}
        });
        let trajectories = json!({
            "trajectorySummaries": {
                WORKER: { "status": "CASCADE_RUN_STATUS_IDLE", "stepCount": 9 }
            }
        });

        let snap = build_mobile_snapshot(
            "root",
            Some(&traj),
            &SwarmDiskState::default(),
            Some(&trajectories),
        )
        .expect("should fall back cleanly to LS trajectory");
        assert_eq!(snap.members.len(), 2);
        assert_eq!(snap.members[1].name, "researcher");
        assert_eq!(snap.members[1].status, MobileSwarmStatus::Idle);
        assert_eq!(snap.members[1].step_count, Some(9));
        assert!(snap.members[1].brief.as_deref().unwrap().contains("Verify every key."));
        assert_eq!(snap.messages.len(), 1);
        assert_eq!(snap.messages[0].seq, 2);

        // Non-swarm conversation returns None
        let ordinary = json!({
            "status": "CASCADE_RUN_STATUS_IDLE",
            "trajectory": {"steps": [{"userInput": {"items": [{"text": "hello"}]}}]}
        });
        assert!(
            build_mobile_snapshot("root", Some(&ordinary), &SwarmDiskState::default(), None).is_none()
        );
    }

    #[test]
    fn parses_board_mentions_with_shard_groups_and_boundaries() {
        let roster = vec![
            "coordinator".into(),
            "worker-1".into(),
            "worker-2".into(),
            "verifier".into(),
        ];
        let (mentions, is_all) =
            parse_board_mentions("email@worker.com @worker @verifier @all", &roster);
        assert!(is_all);
        assert_eq!(mentions, vec!["worker-1", "worker-2", "verifier"]);
    }

    #[test]
    fn disk_status_respects_wake_mode_and_recreated_worker_overrides_stale_killed() {
        // Sleeping workers in swarm_wait keep phase="RUNNING" with wake_mode="mentions"/"any"
        assert_eq!(
            infer_disk_member_status(&json!({"phase": "RUNNING", "wake_mode": "mentions"})),
            MobileSwarmStatus::Idle
        );
        assert_eq!(
            infer_disk_member_status(&json!({"phase": "RUNNING", "wake_mode": "any"})),
            MobileSwarmStatus::Idle
        );
        assert_eq!(
            infer_disk_member_status(&json!({"phase": "RUNNING", "wake_mode": "working"})),
            MobileSwarmStatus::Running
        );
        assert_eq!(
            infer_disk_member_status(&json!({"phase": "RUNNING"})),
            MobileSwarmStatus::Running
        );
        assert_eq!(
            infer_disk_member_status(&json!({"killed": true, "wake_mode": "working"})),
            MobileSwarmStatus::Killed
        );

        // Trajectory had old killed worker "auditor" (WORKER), then disk recreated "auditor" (WORKER_2)
        let traj = json!({
            "status": "CASCADE_RUN_STATUS_IDLE",
            "trajectory": {"steps": [
                {"generic": {"result": json!({
                    "status": "added",
                    "name": "auditor",
                    "conversation_id": WORKER,
                    "open_board": "[Open](sidecar://swarm/swarm_board/?auto_open=false)"
                }).to_string()}},
                {"generic": {"result": json!({"status": "killed", "name": "auditor"}).to_string()}}
            ]}
        });
        let disk = SwarmDiskState {
            members_doc: Some(json!({
                "members": {
                    "auditor": {
                        "conversation_id": WORKER_2,
                        "wake_mode": "working",
                        "phase": "RUNNING",
                        "model": "Claude Sonnet 4.6"
                    }
                }
            })),
            board_jsonl: json!({
                "seq": 1,
                "agent": "AUDITOR",
                "text": "@coordinator recreated and running"
            })
            .to_string(),
        };

        let snap = build_mobile_snapshot("root", Some(&traj), &disk, None).unwrap();
        let auditor = snap.members.iter().find(|m| m.name == "auditor").unwrap();
        assert_eq!(auditor.id, WORKER_2, "recreated worker must take new conversation_id");
        assert_eq!(auditor.status, MobileSwarmStatus::Running);
        assert_eq!(auditor.model.as_deref(), Some("Claude Sonnet 4.6"));
        // Sender casing in board.jsonl is normalized to roster canonical name
        assert_eq!(snap.messages[0].agent, "auditor");
    }
}
