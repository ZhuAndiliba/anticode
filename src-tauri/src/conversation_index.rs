use crate::chat::{ConversationSummary, HistoryMessage, HistorySegment};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

#[derive(Default)]
pub struct BodyIndex {
    pub index: Mutex<ConversationIndex>,
    refresh: Mutex<()>,
}

impl BodyIndex {
    pub async fn try_refresh<T>(&self, refresh: impl Future<Output = T>) -> Option<T> {
        let _refresh = self.refresh.try_lock().ok()?;
        Some(refresh.await)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BodyHit {
    pub conversation: ConversationSummary,
    pub message_id: String,
    pub snippet: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(id: &str, step_count: u32) -> ConversationSummary {
        ConversationSummary {
            cascade_id: id.into(),
            title: "unrelated title".into(),
            step_count,
            status: "idle".into(),
            created_at: None,
            updated_at: None,
            workspace_uris: vec![],
            workspace_paths: vec![],
            project_id: None,
            archived: false,
            pinned: false,
            swarm: None,
        }
    }

    fn message(text: &str) -> HistoryMessage {
        HistoryMessage {
            role: "assistant".into(),
            text: text.into(),
            images: vec![],
            preserve_images: false,
            activities: vec![],
            tool_count: 0,
            segments: vec![],
            step_index: Some(9),
        }
    }

    #[test]
    fn indexes_every_conversation_by_body_not_title_or_result_rank() {
        let mut index = ConversationIndex::default();
        for n in 0..20 {
            let text = if n == 19 {
                "中文 UniquePhrase"
            } else {
                "ordinary content"
            };
            index.insert(summary(&format!("id-{n}"), 9), vec![message(text)]);
        }
        let hits = index.search(" uniquePHRASE ");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].conversation.cascade_id, "id-19");
        assert_eq!(hits[0].message_id, "assistant:9");
        assert_eq!(hits[0].snippet, "中文 UniquePhrase");
        assert_eq!(index.search("中文").len(), 1);
        assert!(index.search("unrelated title").is_empty());
    }

    #[test]
    fn replacement_and_deletion_remove_stale_postings() {
        let mut index = ConversationIndex::default();
        index.insert(summary("id", 9), vec![message("old body")]);
        assert!(!index.needs_refresh(&summary("id", 9)));
        assert!(index.needs_refresh(&summary("id", 10)));
        index.insert(summary("id", 10), vec![message("changed text")]);
        assert!(index.search("old").is_empty());
        assert_eq!(index.search("changed").len(), 1);
        index.retain(&[]);
        assert!(index.search("changed").is_empty());
    }

    #[test]
    fn indexes_body_activities_and_segments_together() {
        let mut index = ConversationIndex::default();
        let mut turn = message("body content");
        turn.activities.push(crate::chat::HistoryActivityItem {
            kind: "event".into(),
            text: "activity content".into(),
        });
        turn.segments.push(HistorySegment::Text {
            text: "segment content".into(),
        });
        index.insert(summary("id", 9), vec![turn]);
        for query in ["body content", "activity content", "segment content"] {
            assert_eq!(index.search(query)[0].message_id, "assistant:9");
        }
    }

    #[tokio::test]
    async fn search_can_read_existing_hits_while_refresh_is_waiting() {
        let body = BodyIndex::default();
        body.index.lock().await.insert(summary("id", 1), vec![message("existing hit")]);
        let (started, waiting) = tokio::sync::oneshot::channel();
        let (unblock, blocked) = tokio::sync::oneshot::channel();
        let (result, ()) = tokio::join!(
            body.try_refresh(async {
                started.send(()).unwrap();
                blocked.await.unwrap();
                body.index.lock().await.insert(summary("id", 2), vec![message("new hit")]);
            }),
            async {
                waiting.await.unwrap();
                assert!(body.try_refresh(async { panic!("duplicate refresh") }).await.is_none());
                assert_eq!(body.index.try_lock().unwrap().search("existing").len(), 1);
                unblock.send(()).unwrap();
            }
        );
        assert_eq!(result, Some(()));
        assert_eq!(body.index.lock().await.search("new").len(), 1);
    }
}

type Gram = [char; 3];

fn grams(text: &str) -> impl Iterator<Item = Gram> {
    let chars: Vec<char> = text.chars().collect();
    (0..chars.len().saturating_sub(2)).map(move |i| [chars[i], chars[i + 1], chars[i + 2]])
}

struct Part {
    id: String,
    text: String,
    folded: String,
}

struct Document {
    parts: Vec<Part>,
    grams: HashSet<Gram>,
    summary: ConversationSummary,
}

#[derive(Default)]
pub struct ConversationIndex {
    docs: HashMap<String, Document>,
    postings: HashMap<Gram, HashSet<String>>,
    failed: HashMap<String, Instant>,
}

impl ConversationIndex {
    pub fn needs_refresh(&self, summary: &ConversationSummary) -> bool {
        if self
            .failed
            .get(&summary.cascade_id)
            .is_some_and(|last| last.elapsed() < Duration::from_secs(30))
        {
            return false;
        }
        !self.docs.get(&summary.cascade_id).is_some_and(|doc| {
            doc.summary.step_count == summary.step_count
                && doc.summary.updated_at == summary.updated_at
        })
    }

    pub fn retain(&mut self, catalog: &[ConversationSummary]) {
        let ids: HashSet<_> = catalog
            .iter()
            .map(|summary| summary.cascade_id.as_str())
            .collect();
        let deleted: Vec<_> = self
            .docs
            .keys()
            .filter(|id| !ids.contains(id.as_str()))
            .cloned()
            .collect();
        for id in deleted {
            self.remove(&id);
        }
        self.failed.retain(|id, _| ids.contains(id.as_str()));
        for summary in catalog {
            if let Some(doc) = self.docs.get_mut(&summary.cascade_id)
                && doc.summary.step_count == summary.step_count
                && doc.summary.updated_at == summary.updated_at
            {
                doc.summary = summary.clone();
            }
        }
    }

    fn remove(&mut self, id: &str) {
        if let Some(document) = self.docs.remove(id) {
            for gram in document.grams {
                if let Some(ids) = self.postings.get_mut(&gram) {
                    ids.remove(id);
                    if ids.is_empty() {
                        self.postings.remove(&gram);
                    }
                }
            }
        }
    }

    pub fn failed(&mut self, id: String) {
        self.remove(&id);
        self.failed.insert(id, Instant::now());
    }

    pub fn failure_count(&self) -> usize {
        self.failed.len()
    }

    pub fn insert(&mut self, summary: ConversationSummary, messages: Vec<HistoryMessage>) {
        let id = summary.cascade_id.clone();
        self.remove(&id);
        self.failed.remove(&id);
        let mut step = "start".to_owned();
        let mut ordinal = 0;
        let mut parts = Vec::new();
        for message in messages {
            let message_id = if let Some(index) = message.step_index {
                step = index.to_string();
                ordinal = 0;
                format!("{}:{step}", message.role)
            } else {
                let id = format!("{}:{step}:{ordinal}", message.role);
                ordinal += 1;
                id
            };
            let mut seen = HashSet::new();
            let texts = std::iter::once(message.text)
                .chain(message.activities.into_iter().map(|item| item.text))
                .chain(message.segments.into_iter().flat_map(|segment| {
                    match segment {
                        HistorySegment::Text { text } => vec![text],
                        HistorySegment::Tools { summary, items } => {
                            std::iter::once(summary).chain(items).collect()
                        }
                        HistorySegment::Event { label, detail } => {
                            std::iter::once(label).chain(detail).collect()
                        }
                        HistorySegment::Task {
                            title,
                            command,
                            output,
                            ..
                        } => std::iter::once(title)
                            .chain(command)
                            .chain(output)
                            .collect(),
                    }
                }));
            parts.extend(
                texts
                    .into_iter()
                    .filter(|text| !text.is_empty() && seen.insert(text.clone()))
                    .map(|text| Part {
                        id: message_id.clone(),
                        folded: text.to_lowercase(),
                        text,
                    }),
            );
        }
        let grams: HashSet<_> = parts.iter().flat_map(|part| grams(&part.folded)).collect();
        for gram in &grams {
            self.postings.entry(*gram).or_default().insert(id.clone());
        }
        self.docs.insert(
            id,
            Document {
                parts,
                grams,
                summary,
            },
        );
    }

    pub fn search(&self, query: &str) -> Vec<BodyHit> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Vec::new();
        }
        let mut candidates = None;
        for gram in grams(&needle) {
            let Some(ids) = self.postings.get(&gram) else {
                return Vec::new();
            };
            if candidates.is_none_or(|current: &HashSet<String>| ids.len() < current.len()) {
                candidates = Some(ids);
            }
        }
        let hits = |doc: &Document| {
            doc.parts.iter().find_map(|part| {
                let (index, _) = part.folded.match_indices(&needle).next()?;
                let offset = part.folded[..index].chars().count();
                let start = offset.saturating_sub(60);
                let width = offset - start + needle.chars().count() + 90;
                let snippet: String = part.text.chars().skip(start).take(width).collect();
                Some(BodyHit {
                    conversation: doc.summary.clone(),
                    message_id: part.id.clone(),
                    snippet: format!(
                        "{}{snippet}{}",
                        if start > 0 { "…" } else { "" },
                        if part.text.chars().skip(start + width).next().is_some() {
                            "…"
                        } else {
                            ""
                        }
                    ),
                })
            })
        };
        let mut results: Vec<_> = match candidates {
            Some(ids) => ids
                .iter()
                .filter_map(|id| self.docs.get(id))
                .filter_map(hits)
                .collect(),
            None => self.docs.values().filter_map(hits).collect(),
        };
        results.sort_by(|a, b| {
            b.conversation
                .updated_at
                .cmp(&a.conversation.updated_at)
                .then_with(|| a.conversation.cascade_id.cmp(&b.conversation.cascade_id))
        });
        results
    }
}
