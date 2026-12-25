//! Quick Ask side notes, for `chat_service`: `ListMessages` with
//! `side_notes_only`, `SendMessage` with `side_note`, and `DeleteMessage` of a
//! note. A note is a short answer about a selection in a reply, kept beside the
//! chat (core's `chat_tools::side_notes`); without a chat the answer is not
//! kept. The rules are those of coc's `processes/chat-sidenotes/side-note-ops.ts`
//! and `rpc/side-notes.ts`. The model is asked here (`transforms`) when this
//! process starts the agents' tools, else by Node (`side-note-ask`).

use std::path::PathBuf;
use std::time::Duration;

use coc_api::v1::{
    part, Message, Part, Role, SendMessageRequest, SendMessageResponse, SideNote, SideNoteAnchor,
    SideNoteTurn,
};
use coc_native_core::attachments::{is_image_data_url, save_images};
use coc_native_core::chat_tools::side_notes::{self, SideNotes, MAX_TURNS};
use coc_native_core::comments::stored::is_valid_workspace_id;
use coc_native_core::dreams::now_millis;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::preferences::{read_repo_preferences, resolve_default_model, ToolPolicy};
use coc_native_core::ralph::json::Js;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::process_ops::get_process_head_json;
use coc_native_core::store::task_group_domain::now_iso;
use serde::Deserialize;
use serde_json::json;

use super::chat_acts::invalid;
use super::chat_queue::refuse;
use super::chat_reads::{blocking, ChatReads};
use super::chat_service::resolve_with;
use super::{failed, node_query_failed, Answer, Code};
use crate::chat_messages::units;
use crate::chat_messages::values::{date, int32, items, slice, string, text, text_of, timestamp, Read};
use crate::rpc::{slow_query, Upstream};
use crate::transforms::{Failure, Transform, Transforms};

/// UTF-16 units kept of the text on each side of a selection.
const MAX_CONTEXT: usize = 400;
/// Shortest selection to ask about.
const MIN_SELECTION: usize = 2;
/// Earlier turns a question without a chat may carry; the last ones count.
const MAX_HISTORY: usize = 10;
/// How long the model may take, and the model without a choice of the repo:
/// those of coc's `core/one-shot-ai.ts`.
const LIMIT: Duration = Duration::from_secs(60);
const DEFAULT_MODEL: &str = "gpt-6-luna";
/// The model has no way over Copilot's own endpoint.
const UNSUPPORTED_MODEL: &str = "DIRECT_UNSUPPORTED_MODEL";
const READING: &str = "Failed to read side-notes";
const SAVING: &str = "Failed to persist side-note";

/// Node's `side-note-ask` answer.
#[derive(Deserialize)]
#[serde(untagged)]
enum Asked {
    Answer { response: String },
    Refused { error: String, unavailable: bool },
}

/// What a question is about.
struct Selection {
    text: String,
    before: String,
    after: String,
}

impl Selection {
    fn of(anchor: Option<SideNoteAnchor>) -> Self {
        let anchor = anchor.unwrap_or_default();
        let before = units(&anchor.context_before);
        let before = &before[before.len().saturating_sub(MAX_CONTEXT)..];
        Self {
            text: js_trim(&anchor.selected_text).to_owned(),
            before: String::from_utf16_lossy(before),
            after: slice(&anchor.context_after, MAX_CONTEXT).into_owned(),
        }
    }

    fn check(self) -> Read<Self> {
        match units(&self.text).len() < MIN_SELECTION {
            true => Err(invalid("Selection too short")),
            false => Ok(self),
        }
    }

    fn prompt(&self, question: &Js, history: Js) -> String {
        side_notes::prompt(&Js::obj(vec![
            ("selectedText", Js::str(&*self.text)),
            ("contextBefore", Js::str(&*self.before)),
            ("contextAfter", Js::str(&*self.after)),
            ("question", question.clone()),
            ("history", history),
        ]))
    }
}

/// The question without the space around it; `Undef` for none.
fn question(text: &str) -> Js {
    match js_trim(text) {
        "" => Js::Undef,
        text => Js::str(text),
    }
}

fn given(value: Option<&str>) -> Js {
    value.map_or(Js::Undef, Js::str)
}

fn message_text(answer: &str) -> Vec<Part> {
    let kind = Some(part::Kind::Text(answer.to_owned()));
    vec![Part { id: "p1".into(), kind, ..Default::default() }]
}

/// A stored note as a message.
fn message(note: &Js) -> Read<Message> {
    let anchor = note.prop("anchor");
    let anchored = |key| text(&anchor, key).to_owned();
    let own = |key| string(note, key).map(str::to_owned);
    let turns = items(note, "turns")?.iter().map(|turn| {
        let question = string(turn, "question").map(str::to_owned);
        Ok(SideNoteTurn { question, answer: text_of(turn, "answer")?.to_owned() })
    });
    Ok(Message {
        id: text_of(note, "id")?.to_owned(),
        chat_id: text_of(note, "processId")?.to_owned(),
        role: Role::SideNote as i32,
        parts: message_text(text_of(note, "answer")?),
        created_at: date(note, "createdAt")?.map(timestamp),
        side_note: Some(SideNote {
            turn_index: int32("turnIndex", note.prop("turnIndex").to_number())?,
            anchor: Some(SideNoteAnchor {
                selected_text: anchored("selectedText"),
                context_before: anchored("contextBefore"),
                context_after: anchored("contextAfter"),
                fingerprint: anchored("fingerprint"),
            }),
            question: own("question"),
            label: text(note, "label").to_owned(),
            model: own("model"),
            turns: turns.collect::<Read<_>>()?,
            ..Default::default()
        }),
        ..Default::default()
    })
}

fn no_note() -> Answer {
    refuse(Code::NotFound, "Side-note not found")
}

impl ChatReads {
    fn notes_dir(&self, workspace: &str) -> Read<PathBuf> {
        if !is_valid_workspace_id(workspace) {
            return Err(invalid("Missing or invalid workspaceId"));
        }
        self.chats.data_dir().ok_or(Answer::Decline)
    }

    /// Read or change the notes of `chat` in its file.
    async fn with_notes<T: Send + 'static>(
        &self,
        workspace: &str,
        chat: &str,
        failure: &'static str,
        work: impl FnOnce(SideNotes) -> std::io::Result<T> + Send + 'static,
    ) -> Read<T> {
        let data_dir = self.notes_dir(workspace)?;
        let notes = SideNotes::new(&data_dir.to_string_lossy(), workspace, chat);
        let refusal = move |error| {
            eprintln!("[coc-server] {failure}: {error}");
            refuse(Code::Internal, failure)
        };
        blocking(move || work(notes).map_err(refusal)).await
    }

    pub async fn side_notes(&self, workspace: &str, chat: &str) -> Read<Vec<Message>> {
        let notes = self.with_notes(workspace, chat, READING, |notes| Ok(notes.list())).await?;
        notes.iter().map(message).collect()
    }

    /// Whether `id` was a note of the chat.
    pub async fn delete_side_note(&self, workspace: &str, chat: &str, id: &str) -> Read<bool> {
        let id = id.to_owned();
        self.with_notes(workspace, chat, "Failed to delete side-note", move |notes| notes.delete(&id)).await
    }

    pub async fn ask_side_note(&self, req: SendMessageRequest) -> Read<SendMessageResponse> {
        let ask = req.side_note.clone().unwrap_or_default();
        self.notes_dir(&req.workspace_id)?;
        let message = if !ask.side_note_id.is_empty() {
            self.reply_to_note(req, &ask.side_note_id).await?
        } else if !req.chat_id.is_empty() {
            self.create_note(req, ask.turn_index, Selection::of(ask.anchor)).await?
        } else {
            self.quick_answer(req, ask).await?
        };
        Ok(SendMessageResponse { message: Some(message), ..Default::default() })
    }

    async fn create_note(&self, req: SendMessageRequest, turn: i32, about: Selection) -> Read<Message> {
        if turn < 0 {
            return Err(invalid("Invalid turnIndex"));
        }
        let about = about.check()?;
        let database = self.chats.get().ok_or(Answer::Decline)?;
        let chat = req.chat_id.clone();
        // Any repo's: the note goes to the one the caller names.
        let known = blocking(move || {
            resolve_with(&chat, "", |id| get_process_head_json(&database, id, true))
        });
        known.await?.ok_or_else(|| refuse(Code::NotFound, "Process not found"))?;

        let question = question(&req.text);
        let model = self.note_model(&req.workspace_id).await?;
        let prompt = about.prompt(&question, Js::Undef);
        let answer = self.ask_model(&prompt, model.as_deref(), None).await?;
        let note = Js::obj(vec![
            ("turnIndex", Js::Num(turn.into())),
            (
                "anchor",
                Js::obj(vec![
                    ("selectedText", Js::str(&*about.text)),
                    ("contextBefore", Js::str(about.before)),
                    ("contextAfter", Js::str(about.after)),
                    ("fingerprint", Js::str(side_notes::fingerprint(&about.text))),
                ]),
            ),
            ("question", question),
            ("answer", Js::str(answer)),
            ("label", Js::str(side_notes::label(&about.text))),
            ("model", given(model.as_deref())),
        ]);
        let id = uuid::Uuid::new_v4().to_string();
        let added = move |notes: SideNotes| notes.add(&note, &id, &now_iso());
        message(&self.with_notes(&req.workspace_id, &req.chat_id, SAVING, added).await?)
    }

    /// Ask on in a note's thread.
    async fn reply_to_note(&self, req: SendMessageRequest, id: &str) -> Read<Message> {
        let question = question(&req.text);
        if question == Js::Undef {
            return Err(invalid("Missing question"));
        }
        let (workspace, chat) = (req.workspace_id.as_str(), req.chat_id.as_str());
        let notes = self.with_notes(workspace, chat, READING, |notes| Ok(notes.list())).await?;
        let note = notes.iter().find(|note| text(note, "id") == id).ok_or_else(no_note)?;
        let history = side_notes::turns(note);
        if history.len() >= MAX_TURNS {
            return Err(refuse(Code::ResourceExhausted, "Follow-up limit reached"));
        }
        let anchor = note.prop("anchor");
        let anchored = |key| text(&anchor, key).to_owned();
        let about = Selection {
            text: anchored("selectedText"),
            before: anchored("contextBefore"),
            after: anchored("contextAfter"),
        };
        let model = self.note_model(workspace).await?;
        let prompt = about.prompt(&question, Js::Arr(history));
        let answer = self.ask_model(&prompt, model.as_deref(), None).await?;
        let turn = Js::obj(vec![("question", question), ("answer", Js::str(answer))]);
        let id = id.to_owned();
        let added = move |notes: SideNotes| notes.append_turn(&id, &turn);
        let changed = self.with_notes(workspace, chat, "Failed to persist follow-up", added);
        // Deleted, or filled up, while the model answered.
        message(&changed.await?.ok_or_else(no_note)?)
    }

    /// An answer that is not kept: about a note, a PDF, or a part of a picture.
    async fn quick_answer(
        &self,
        req: SendMessageRequest,
        ask: coc_api::v1::SideNoteRequest,
    ) -> Read<Message> {
        let asked = question(&req.text);
        let about = Selection::of(ask.anchor);
        let model = self.note_model(&req.workspace_id).await?;
        let used_vision = !ask.image.is_empty();
        let answer = if !used_vision {
            let about = about.check()?;
            let history: Vec<Js> = ask
                .history
                .iter()
                .filter(|turn| !js_trim(&turn.answer).is_empty())
                .map(|turn| {
                    let question = question(turn.question());
                    Js::obj(vec![("question", question), ("answer", Js::str(&*turn.answer))])
                })
                .collect();
            let history = history[history.len().saturating_sub(MAX_HISTORY)..].to_vec();
            self.ask_model(&about.prompt(&asked, Js::Arr(history)), model.as_deref(), None).await?
        } else {
            if !is_image_data_url(&ask.image) {
                return Err(invalid("Invalid image"));
            }
            let temp = std::env::temp_dir().to_string_lossy().into_owned();
            let saved = blocking(move || {
                let (dir, files) = save_images([ask.image.as_str()], &temp)
                    .map_err(|error| failed("saving the picture", error.message))?;
                Ok((TempDir(dir.into()), files.into_iter().next()))
            });
            let (_dir, file) = saved.await?;
            let file = file.ok_or_else(|| invalid("Invalid or oversized image"))?;
            let prompt = side_notes::region_prompt(&Js::obj(vec![
                ("question", asked.clone()),
                ("contextBefore", Js::str(about.before)),
                ("contextAfter", Js::str(about.after)),
            ]));
            self.ask_model(&prompt, model.as_deref(), Some(&file.path)).await?
        };
        let question = (asked != Js::Undef).then_some(req.text);
        Ok(Message {
            role: Role::SideNote as i32,
            parts: message_text(&answer),
            created_at: Some(timestamp(now_millis() as f64)),
            side_note: Some(SideNote {
                question,
                model,
                used_vision,
                ..Default::default()
            }),
            ..Default::default()
        })
    }

    /// The repo's model for quick questions; `None` leaves it to Node.
    async fn note_model(&self, workspace: &str) -> Read<Option<String>> {
        quick_model(&self.notes_dir(workspace)?.to_string_lossy(), workspace).await
    }

    async fn ask_model(&self, prompt: &str, model: Option<&str>, image: Option<&str>) -> Read<String> {
        const ASKING: &str = "asking the model";
        if let Some(transforms) = &self.transforms {
            let answer = ask_copilot(transforms, &self.node, prompt, model, image).await;
            return answer.map_err(|error| refuse(Code::Unknown, error));
        }
        let body = json!({ "prompt": prompt, "model": model, "image": image });
        let asked = slow_query(&self.node, "side-note-ask", &body).await;
        let asked = asked.map_err(|error| node_query_failed(ASKING, error))?;
        match serde_json::from_value(asked).map_err(|error| failed(ASKING, error))? {
            Asked::Answer { response } => Ok(response),
            Asked::Refused { error, unavailable: true } => Err(refuse(Code::Unavailable, error)),
            Asked::Refused { error, .. } => Err(refuse(Code::Unknown, error)),
        }
    }
}

/// Copilot's answer, or why there is none.
pub(crate) async fn ask_copilot(
    transforms: &Transforms,
    node: &Upstream,
    prompt: &str,
    model: Option<&str>,
    image: Option<&str>,
) -> Result<String, String> {
    let answer = match image {
        Some(path) => {
            let model = named_model(model).map(str::to_owned);
            let prompt = prompt.to_owned();
            let answer = transforms.run_with_picture(node, prompt, model, path, LIMIT).await;
            answer.map(|answer| answer.text)
        }
        None => ask_text(transforms, node, prompt, model).await,
    };
    answer.map_err(|failure| match failure {
        Failure::TimedOut => format!("Request timed out after {}ms", LIMIT.as_millis()),
        Failure::Unavailable { error, .. } => error.unwrap_or_default(),
        Failure::Failed { error, .. } => error,
    })
}

fn named_model(model: Option<&str>) -> Option<&str> {
    model.map(js_trim).filter(|model| !model.is_empty())
}

/// Copilot's answer to a text. A model its own endpoint does not serve, as a
/// chat's may be, is replaced by the default one.
pub(crate) async fn ask_text(
    transforms: &Transforms,
    node: &Upstream,
    prompt: &str,
    model: Option<&str>,
) -> Result<String, Failure> {
    let ask = |model: &str| {
        let (prompt, model) = (prompt.to_owned(), model.to_owned());
        transforms.run(node, Transform { prompt, model, folder: None, limit: LIMIT })
    };
    let model = named_model(model).unwrap_or(DEFAULT_MODEL);
    let answer = match ask(model).await {
        Err(Failure::Unavailable { code: Some(code), .. })
            if code == UNSUPPORTED_MODEL && model != DEFAULT_MODEL =>
        {
            ask(DEFAULT_MODEL).await
        }
        answer => answer,
    };
    answer.map(|answer| answer.text)
}

/// The repo's model for quick questions; `None`: the default one.
pub(crate) async fn quick_model(data_dir: &str, workspace: &str) -> Read<Option<String>> {
    let file = repo_data_path(data_dir, workspace, "preferences.json");
    blocking(move || {
        let preferences = read_repo_preferences(&file, &ToolPolicy::current());
        Ok(resolve_default_model(&preferences, Some("quickAsk")))
    })
    .await
}

/// A folder that goes with the question it was made for.
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
