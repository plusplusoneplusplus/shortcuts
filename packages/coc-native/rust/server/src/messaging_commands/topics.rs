//! The topics of all repos of this server: coc's
//! `server/messaging/local-topics.ts`. A topic is a saved chat, or a new one
//! that is still in a queue.

use coc_native_core::forge_utils::js_trim;
use coc_native_core::messaging::topics::{
    local_topic_list, pick_local_topics, topic_target, Topic, TopicTarget,
};
use coc_native_core::processes::chat_rules::automation_source;
use coc_native_core::ralph::json::Js;
use coc_native_core::repos::pr_review_state::date_parse;

use super::{name_of, ChatRef, Commands, TopicList};
use crate::chat_messages::values::{number, string, text};
use crate::services::queue_rows::QUEUE_PREFIX;

/// How many chats are read at once.
pub(super) const PAGE: usize = 100;

fn time(value: Option<&str>) -> Option<f64> {
    value.map(date_parse).filter(|ms| !ms.is_nan())
}

/// The topic a stored chat, or a remote server's summary of one, is.
pub(super) fn topic(chat: &Js) -> Topic {
    let own = |key: &str| string(chat, key).map(str::to_owned);
    Topic {
        id: text(chat, "id").to_owned(),
        status: own("status"),
        title: own("title"),
        custom_title: own("customTitle"),
        prompt_preview: own("promptPreview"),
        activity: time(string(chat, "lastEventAt").or_else(|| string(chat, "startTime"))),
        created: time(string(chat, "startTime")),
        pinned: chat.prop("pinnedAt").truthy(),
        workspace_id: text(&chat.prop("metadata"), "workspaceId").to_owned(),
        repo: None,
        current: false,
    }
}

/// The topic of a task that starts a chat a person asked for; `None` for any
/// other task.
pub fn queued_topic(task: &Js) -> Option<Topic> {
    let payload = task.prop("payload");
    let (id, workspace_id) = (string(task, "id")?, string(task, "repoId")?);
    let chat_id = format!("{QUEUE_PREFIX}{id}");
    let status = string(task, "status").filter(|s| matches!(*s, "queued" | "running"))?;
    let prompt = string(&payload, "prompt").filter(|prompt| !js_trim(prompt).is_empty())?;
    let own_chat = match task.prop("processId") {
        Js::Undef => true,
        chat => chat == Js::str(&*chat_id),
    };
    let starts_chat = text(task, "type") == "chat"
        && text(&payload, "kind") == "chat"
        && payload.prop("processId") == Js::Undef
        && string(&payload, "workspaceId") == Some(workspace_id)
        && own_chat
        && automation_source(&payload.prop("context")).is_none();
    let title = string(&payload, "customTitle").or_else(|| string(task, "displayName"));
    let created = number(task, "createdAt");
    starts_chat.then(|| Topic {
        id: chat_id,
        status: Some(status.into()),
        title: Some(title.unwrap_or(prompt).into()),
        prompt_preview: Some(prompt.into()),
        activity: created,
        created,
        workspace_id: workspace_id.into(),
        ..Topic::default()
    })
}

impl Commands {
    /// The topics of the last day that a list shows, the best first. Every
    /// chat of the day is looked at: a pinned one can be on any page.
    async fn local_topics(&self, workspaces: &[Js], now: f64) -> Result<Vec<Topic>, String> {
        if workspaces.is_empty() {
            return Ok(Vec::new());
        }
        let ids: Vec<String> = workspaces.iter().map(|w| text(w, "id").to_owned()).collect();
        let pick = |topics: Vec<Topic>| -> Vec<Topic> {
            pick_local_topics(&topics, &ids, now).into_iter().map(|i| topics[i].clone()).collect()
        };
        let tasks = self.sources.tasks();
        let mut queued: Vec<Topic> = tasks.iter().filter_map(queued_topic).collect();
        let mut best = Vec::new();
        for page in 0.. {
            let chats = self.sources.recent_chats(now, page * PAGE, PAGE).await?;
            let last = chats.len() < PAGE;
            let saved: Vec<Topic> = chats.iter().map(topic).collect();
            queued.retain(|task| {
                !saved.iter().any(|s| s.id == task.id && s.workspace_id == task.workspace_id)
            });
            best.extend(saved);
            best = pick(best);
            if last {
                break;
            }
        }
        best.extend(queued);
        Ok(pick(best))
    }

    /// The `list topics` reply. `selected` answers the topic chosen in a repo.
    pub async fn list_topics(
        &self,
        workspaces: &[Js],
        chat_key: &str,
        selected: &(dyn Fn(&str) -> Option<String> + Sync),
        list: &TopicList<'_>,
    ) -> Result<String, String> {
        let mut topics = self.local_topics(workspaces, list.now).await?;
        self.topics.set(chat_key, topics.iter().map(chat_ref).collect());
        for topic in &mut topics {
            let repo = workspaces.iter().find(|w| text(w, "id") == topic.workspace_id);
            topic.repo = Some(repo.map_or(&*topic.workspace_id, name_of).to_owned());
            topic.current = selected(&topic.workspace_id).as_ref() == Some(&topic.id);
        }
        let segments = local_topic_list(&topics, list.verbose, list.prefix, list.now);
        Ok(list.style.list(&segments))
    }

    /// The topic that `named` is: a number of the list last shown, or an id,
    /// also of an older chat. `None` when there is none or more than one, and
    /// for a topic that failed or was cancelled.
    pub async fn find_topic(
        &self,
        workspaces: &[Js],
        chat_key: &str,
        named: &str,
        now: f64,
    ) -> Result<Option<Topic>, String> {
        let ids: Vec<String> = workspaces.iter().map(|w| text(w, "id").to_owned()).collect();
        let refs = match topic_target(named, &ids) {
            TopicTarget::Chats(refs) => refs,
            TopicTarget::Position(position) => {
                let shown = match self.topics.get(chat_key) {
                    Some(shown) => shown,
                    None => {
                        self.local_topics(workspaces, now).await?.iter().map(chat_ref).collect()
                    }
                };
                shown.into_iter().skip(position as usize - 1).take(1).collect()
            }
        };
        let mut found = Vec::new();
        for (workspace_id, id) in refs {
            if ids.contains(&workspace_id) {
                found.extend(self.topic_of(&workspace_id, &id).await?);
            }
        }
        let topic = if found.len() == 1 { found.pop() } else { None };
        Ok(topic.filter(|t| !matches!(t.status.as_deref(), Some("failed" | "cancelled"))))
    }

    async fn topic_of(&self, workspace_id: &str, id: &str) -> Result<Option<Topic>, String> {
        let saved =
            |chat: Js| Some(topic(&chat)).filter(|topic| topic.workspace_id == workspace_id);
        if let Some(chat) = self.sources.chat(id).await? {
            return Ok(saved(chat));
        }
        let queued = self
            .sources
            .tasks()
            .iter()
            .filter_map(queued_topic)
            .find(|topic| topic.id == id && topic.workspace_id == workspace_id);
        match queued {
            Some(topic) => Ok(Some(topic)),
            // The task may have started in between.
            None => Ok(self.sources.chat(id).await?.and_then(saved)),
        }
    }
}

fn chat_ref(topic: &Topic) -> ChatRef {
    (topic.workspace_id.clone(), topic.id.clone())
}
