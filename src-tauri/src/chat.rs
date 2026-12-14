use crate::remote::Remote;
use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};
use tauri::ipc::Channel;
use tokio::time::timeout;
use url::Url;
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Model {
    id: String,
    label: String,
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
        ) {
            if id.starts_with("MODEL_") && !found.iter().any(|model: &Model| model.id == id) {
                found.push(Model {
                    id: id.to_owned(),
                    label: label.to_owned(),
                });
            }
        }
    }
    found
}

pub fn workspace_uri(path: &str) -> Result<String> {
    if !path.starts_with('/') || path.chars().any(char::is_control) {
        bail!("Enter an absolute Linux project path such as /home/me/project.");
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

pub async fn start(remote: &Remote, path: &str) -> Result<String> {
    let result = remote
        .unary(
            "StartCascade",
            json!({
                "source": "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
                "workspaceUris": [workspace_uri(path)?]
            }),
        )
        .await?;
    result["cascadeId"]
        .as_str()
        .map(str::to_owned)
        .context("The language server did not return a conversation ID")
}

fn envelope(body: Value) -> Result<Vec<u8>> {
    let body = serde_json::to_vec(&body)?;
    let mut bytes = Vec::with_capacity(5 + body.len());
    bytes.push(0);
    bytes.extend_from_slice(&(u32::try_from(body.len())?).to_be_bytes());
    bytes.extend_from_slice(&body);
    Ok(bytes)
}

fn next_frame(buffer: &[u8]) -> Result<Option<(usize, u8, Value)>> {
    if buffer.len() < 5 {
        return Ok(None);
    }
    let length = u32::from_be_bytes(buffer[1..5].try_into()?) as usize;
    if length > 24 * 1024 * 1024 {
        bail!("The language server sent an oversized frame.");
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

fn answer(step: &Value) -> Option<&str> {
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

fn error_message(error: &Value) -> Option<&str> {
    ["userErrorMessage", "shortError", "modelErrorMessage"]
        .into_iter()
        .find_map(|field| error[field].as_str().filter(|text| !text.is_empty()))
}

fn update_steps<'a>(update: &'a Value) -> impl Iterator<Item = (usize, &'a Value)> {
    let table = &update["stepsUpdate"];
    table["indices"]
        .as_array()
        .into_iter()
        .flatten()
        .zip(table["steps"].as_array().into_iter().flatten())
        .filter_map(|(index, step)| {
            let index = index
                .as_u64()
                .and_then(|i| i.try_into().ok())
                .or_else(|| index.as_str()?.parse().ok())?;
            Some((index, step))
        })
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ChatEvent {
    Reply { text: String },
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
    model: &str,
    input: String,
    stream: Channel<ChatEvent>,
) -> Result<()> {
    if !model.starts_with("MODEL_") || model.len() > 128 {
        bail!("Choose a model from this host's catalog.");
    }
    if input.trim().is_empty() || input.len() > 128 * 1024 {
        bail!("Enter a non-empty message under 128 KiB.");
    }
    let prior = remote
        .unary("GetCascadeTrajectorySteps", json!({"cascadeId": cascade}))
        .await?;
    let offset = prior["steps"].as_array().map_or(0, Vec::len);
    let mut response = remote
        .stream(
            "StreamAgentStateUpdates",
            envelope(json!({
                "conversationId": cascade,
                "subscriberId": Uuid::new_v4().to_string(),
            }))?,
        )
        .await?;
    let config = json!({
        "plannerConfig": {
            "requestedModel": {"model": model},
            "conversational": {"plannerMode": "CONVERSATIONAL_PLANNER_MODE_DEFAULT", "agenticMode": true},
            "toolConfig": {"runCommand": {"autoCommandConfig": {"autoExecutionPolicy": "CASCADE_COMMANDS_AUTO_EXECUTION_OFF"}}}
        }
    });
    let input = if let Some(prompt) = input.trim().strip_prefix("/swarm ") {
        let commands = remote
            .unary(
                "GetSlashCommands",
                json!({"cascadeId": cascade, "cascadeConfig": config}),
            )
            .await?;
        let instruction = commands["commands"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|entry| entry.pointer("/info/name").and_then(Value::as_str) == Some("swarm"))
            .and_then(|entry| entry.pointer("/info/modelFacingText"))
            .and_then(Value::as_str)
            .context("This language server did not expose the native /swarm skill.")?;
        format!("/swarm {instruction}\n{prompt}")
    } else {
        input
    };
    remote
        .unary(
            "SendUserCascadeMessage",
            json!({
                "cascadeId": cascade,
                "items": [{"text": input}],
                "cascadeConfig": config,
            }),
        )
        .await?;

    let mut buffer = Vec::new();
    let mut replies = BTreeMap::new();
    let mut busy = false;
    while let Some(chunk) = timeout(Duration::from_secs(150), response.chunk())
        .await
        .context("Timed out waiting for agent updates")??
    {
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
            let mut changed = false;
            for (index, step) in update_steps(trajectory).filter(|(index, _)| *index >= offset) {
                if let Some(error) = step_error(step) {
                    bail!("{error}");
                }
                if let Some(text) = answer(step) {
                    if !replies.get(&index).is_some_and(|previous| previous == text) {
                        replies.insert(index, text.to_owned());
                        changed = true;
                    }
                }
            }
            if changed {
                publish(&replies, &stream)?;
            }
            if let Some(status) = update["status"].as_str() {
                if matches!(
                    status,
                    "CASCADE_RUN_STATUS_RUNNING" | "CASCADE_RUN_STATUS_BUSY"
                ) {
                    busy = true;
                }
                if status.ends_with("_IDLE") && (busy || !replies.is_empty()) {
                    if let Some(error) = error_message(&trajectory["lastStepError"]) {
                        bail!("{error}");
                    }
                    let result = remote
                        .unary("GetCascadeTrajectorySteps", json!({"cascadeId": cascade}))
                        .await?;
                    for (index, step) in result["steps"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .enumerate()
                        .skip(offset)
                    {
                        if let Some(error) = step_error(step) {
                            bail!("{error}");
                        }
                        if let Some(text) = answer(step) {
                            replies.insert(index, text.to_owned());
                        }
                    }
                    publish(&replies, &stream)?;
                    if replies.is_empty() {
                        bail!("The agent stopped without returning a text reply.");
                    }
                    return Ok(());
                }
            }
        }
        buffer.drain(..consumed);
    }
    bail!("The chat stream disconnected.")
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
    fn resolves_parent_segments_without_escaping_root() {
        assert_eq!(
            workspace_uri("/tmp/sub//.././my project").unwrap(),
            "file:///tmp/my%20project"
        );
        assert_eq!(workspace_uri("/../tmp/../..").unwrap(), "file:///");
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
}
