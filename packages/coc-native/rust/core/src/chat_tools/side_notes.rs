//! Quick Ask side notes: a short AI answer about a selection in a chat turn,
//! kept beside the chat in
//! `<dataDir>/repos/<workspaceId>/chat-sidenotes/<sha256(chat id)>.json`.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use super::{items, text};
use crate::canvas::js::{utf16_len, utf16_prefix};
use crate::forge_utils::{is_js_whitespace, js_trim};
use crate::ralph::json::Js;
use crate::ralph::text::js_trim_end;
use crate::storage_snapshot::layout::repo_data_path;

/// Folder of a workspace's side notes.
pub const DIR_NAME: &str = "chat-sidenotes";
/// Notes kept per chat; the oldest go first.
const MAX_NOTES: usize = 200;
/// Turns in one note's thread: the first question and nine follow-ups.
pub const MAX_TURNS: usize = 10;

const MAX_LABEL: usize = 22;
/// Longest selection, and context on each side of it, a prompt quotes.
const MAX_QUOTE: usize = 400;
/// Longest earlier question or answer a prompt quotes.
const MAX_HISTORY_TEXT: usize = 2000;

fn hex(value: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(value.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A selection with every run of whitespace as one space.
fn collapse(selection: &str) -> String {
    selection.split(is_js_whitespace).filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ")
}

/// The chip label: the start of the selection.
pub fn label(selection: &str) -> String {
    let collapsed = collapse(selection);
    if utf16_len(&collapsed) <= MAX_LABEL {
        return collapsed;
    }
    format!("{}…", js_trim_end(&utf16_prefix(&collapsed, MAX_LABEL)))
}

/// Identifies the selected text when its turn renders again.
pub fn fingerprint(selection: &str) -> String {
    hex(&collapse(selection))[..16].to_owned()
}

fn shorten(value: &str, max: usize) -> String {
    let trimmed = js_trim(value);
    if utf16_len(trimmed) > max {
        format!("{}…", utf16_prefix(trimmed, max))
    } else {
        trimmed.to_owned()
    }
}

fn joined(parts: &[&str], separator: &str) -> String {
    parts.iter().filter(|part| !part.is_empty()).copied().collect::<Vec<_>>().join(separator)
}

/// The prompt for a question about a text selection.
pub fn prompt(input: &Js) -> String {
    let selection = shorten(text(&input.prop("selectedText")), MAX_QUOTE);
    let before = shorten(text(&input.prop("contextBefore")), MAX_QUOTE);
    let after = shorten(text(&input.prop("contextAfter")), MAX_QUOTE);
    let question = input.prop("question");
    let ask = match js_trim(text(&question)) {
        "" => format!("Briefly explain \"{selection}\" in 1-3 sentences."),
        question => question.to_owned(),
    };
    let mut lines = vec![
        "You are answering a quick side-question about a phrase highlighted inside a chat message."
            .to_owned(),
        "Answer concisely in Markdown. Do not restate the question. No preamble.".to_owned(),
        String::new(),
        "Surrounding passage (the highlighted phrase is wrapped in ⟦ ⟧):".to_owned(),
        joined(&[&before, &format!("⟦{selection}⟧"), &after], " "),
    ];
    let history = input.prop("history");
    if !items(&history).is_empty() {
        lines.push(String::new());
        lines.push("Conversation so far:".to_owned());
        for turn in items(&history) {
            let question = shorten(text(&turn.prop("question")), MAX_HISTORY_TEXT);
            let answer = shorten(text(&turn.prop("answer")), MAX_HISTORY_TEXT);
            let question =
                if question.is_empty() { "(explain the highlighted passage)" } else { &question };
            lines.push(format!("Q: {question}"));
            lines.push(format!("A: {answer}"));
        }
    }
    lines.push(String::new());
    lines.push(format!("Question: {ask}"));
    lines.join("\n")
}

/// The prompt for a question about a cropped figure, which the model gets as
/// an attached image.
pub fn region_prompt(input: &Js) -> String {
    let before = shorten(text(&input.prop("contextBefore")), MAX_QUOTE);
    let after = shorten(text(&input.prop("contextAfter")), MAX_QUOTE);
    let context = joined(&[&before, &after], " … ");
    let question = input.prop("question");
    let ask = match js_trim(text(&question)) {
        "" => "Explain this figure or equation from the paper in 1-3 sentences.",
        question => question,
    };
    let mut lines = vec![
        "You are answering a question about a figure or equation region cropped from a research paper.",
        "The cropped region is attached as an image. Read it and answer concisely in Markdown. Do not restate the question. No preamble.",
    ];
    if !context.is_empty() {
        lines.extend(["", "Nearby page text (for context):", &context]);
    }
    let ask = format!("Question: {ask}");
    lines.extend(["", &ask]);
    lines.join("\n")
}

/// A note's turns; one without a thread is its own question and answer.
pub fn turns(note: &Js) -> Vec<Js> {
    match note.prop("turns") {
        Js::Arr(turns) if !turns.is_empty() => turns,
        _ => vec![Js::obj(vec![
            ("question", note.prop("question")),
            ("answer", note.prop("answer")),
        ])],
    }
}

/// Name of a chat's note file.
pub fn file_name(process_id: &str) -> String {
    format!("{}.json", hex(process_id))
}

/// One change of a note file at a time: each rewrites the whole file.
static WRITING: Mutex<()> = Mutex::new(());

/// The side notes of one chat.
#[derive(Clone, Debug)]
pub struct SideNotes {
    process_id: String,
    file: PathBuf,
}

impl SideNotes {
    pub fn new(data_dir: &str, workspace_id: &str, process_id: &str) -> Self {
        let dir = repo_data_path(data_dir, workspace_id, DIR_NAME);
        Self {
            process_id: process_id.to_owned(),
            file: Path::new(&dir).join(file_name(process_id)),
        }
    }

    /// Every note, oldest first; none when the file is missing or unreadable.
    pub fn list(&self) -> Vec<Js> {
        let stored = std::fs::read(&self.file).unwrap_or_default();
        match Js::parse(&String::from_utf8_lossy(&stored)).map(|file| file.prop("sidenotes")) {
            Some(Js::Arr(notes)) => notes,
            _ => Vec::new(),
        }
    }

    fn write(&self, notes: Vec<Js>) -> io::Result<()> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let file = Js::obj(vec![("sidenotes", Js::Arr(notes))]);
        std::fs::write(&self.file, file.to_pretty_json().unwrap_or_default())
    }

    /// Adds a note and returns it with its id, chat and creation time.
    pub fn add(&self, note: &Js, id: &str, now: &str) -> io::Result<Js> {
        let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
        let created = note.spread(vec![
            ("id", Js::str(id)),
            ("processId", Js::str(&self.process_id)),
            ("createdAt", Js::str(now)),
        ]);
        let mut notes = self.list();
        notes.push(created.clone());
        let extra = notes.len().saturating_sub(MAX_NOTES);
        self.write(notes.split_off(extra))?;
        Ok(created)
    }

    /// Adds an answered follow-up to a note's thread and returns the note, or
    /// `None` when the note is gone or its thread is full.
    pub fn append_turn(&self, id: &str, turn: &Js) -> io::Result<Option<Js>> {
        let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
        let mut notes = self.list();
        let is_note = |note: &&mut Js| text(&note.prop("id")) == id;
        let Some(note) = notes.iter_mut().find(is_note) else { return Ok(None) };
        let mut thread = turns(note);
        if thread.len() >= MAX_TURNS {
            return Ok(None);
        }
        thread.push(turn.clone());
        *note = note.spread(vec![("turns", Js::Arr(thread))]);
        let updated = note.clone();
        self.write(notes)?;
        Ok(Some(updated))
    }

    /// Whether there was a note to delete.
    pub fn delete(&self, id: &str) -> io::Result<bool> {
        let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
        let mut notes = self.list();
        let before = notes.len();
        notes.retain(|note| text(&note.prop("id")) != id);
        if notes.len() == before {
            return Ok(false);
        }
        self.write(notes)?;
        Ok(true)
    }
}
