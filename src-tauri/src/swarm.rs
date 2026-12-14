use crate::remote::Remote;
use anyhow::{Result, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Debug, Default, Serialize)]
pub struct Board {
    members: Vec<Member>,
    messages: Vec<Message>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Running,
    Stopping,
    Idle,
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

#[derive(Debug, Serialize)]
struct Member {
    id: String,
    name: Option<String>,
    status: Status,
}

#[derive(Debug, Serialize)]
struct Message {
    seq: u64,
    agent: String,
    text: String,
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

fn board(cascade: &str, trajectory: &Value) -> Board {
    let steps = &trajectory["trajectory"]["steps"];
    let mut invoked = list(steps)
        .flat_map(input_items)
        .any(|text| text.starts_with("/swarm "));
    let mut members = Vec::<Member>::new();
    let mut messages = BTreeMap::new();
    for result in list(steps)
        .filter_map(|step| {
            let result = &step["generic"]["result"];
            result.as_str().or_else(|| result["result"].as_str())
        })
        .filter_map(|result| serde_json::from_str::<Value>(result).ok())
    {
        if result["status"] == "added"
            && result["open_board"]
                .as_str()
                .is_some_and(|link| link.contains("(sidecar://swarm/swarm_board/"))
            && let (Some(id), Some(name)) =
                (result["conversation_id"].as_str(), result["name"].as_str())
            && !name.is_empty()
            && uuid::Uuid::parse_str(id).is_ok()
            && id != cascade
        {
            invoked = true;
            if !members.iter().any(|member| member.id == id) {
                members.push(Member {
                    id: id.into(),
                    name: Some(name.into()),
                    status: Status::Unknown,
                });
            }
        }
        if sequence(&result["head"]).is_some() {
            for message in list(&result["messages"]) {
                if let (Some(seq), Some(agent), Some(text)) = (
                    sequence(&message["seq"]),
                    message["agent"].as_str(),
                    message["text"].as_str(),
                ) {
                    messages.insert(
                        seq,
                        Message {
                            seq,
                            agent: agent.into(),
                            text: text.into(),
                        },
                    );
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
        },
    );
    Board {
        members,
        messages: messages.into_values().collect(),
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
        if let Some(error) = crate::chat::step_error(step) {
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

#[cfg(test)]
mod tests {
    use super::*;

    const WORKER: &str = "94535282-23aa-4180-97ba-aa1505949a9f";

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
}
