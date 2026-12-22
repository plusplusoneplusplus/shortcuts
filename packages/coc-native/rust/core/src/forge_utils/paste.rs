//! Large pasted prompt content: the heuristics, and moving it to a file
//! under `<dataDir>/repos/<workspaceId>/paste-context/` that the prompt then
//! references (forge's `paste-context-manager`).

use std::fs;
use std::io;
use std::sync::LazyLock;
use std::time::SystemTime;

use coc_base::workspace::node_path_join;

use regress::Regex;
use serde::de::IgnoredAny;

use super::js_trim_start;

/// Minimum length (UTF-16 units) before pasted content moves to a temp file.
pub const PASTE_THRESHOLD: usize = 16_384;
const MAX_QUESTION_PREFIX_LENGTH: usize = 500;
const JSON_SNIFF_LIMIT: usize = 10_000;

static ARRAY_OF_STRUCTURE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^\[\s*["{\[\[]"#).expect("valid pattern"));
static MARKDOWN_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::with_flags(r"^#{1,6}\s", "m").expect("valid pattern"));
static BLANK_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n\s*\n").expect("valid pattern"));

pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `.json`, `.md` or `.txt`.
pub fn sniff_content_extension(content: &str) -> &'static str {
    let trimmed = js_trim_start(content);
    if trimmed.starts_with(['{', '[']) {
        let head: String = if utf16_len(trimmed) > JSON_SNIFF_LIMIT {
            let units: Vec<u16> = trimmed.encode_utf16().take(JSON_SNIFF_LIMIT).collect();
            String::from_utf16_lossy(&units)
        } else {
            trimmed.to_string()
        };
        if serde_json::from_str::<IgnoredAny>(&head).is_ok() {
            return ".json";
        }
        if trimmed.starts_with('{') || ARRAY_OF_STRUCTURE.find(trimmed).is_some() {
            return ".json";
        }
    }
    if MARKDOWN_HEADER.find(trimmed).is_some() || trimmed.contains("```") {
        return ".md";
    }
    ".txt"
}

/// Split a short question that precedes a large pasted block.
pub fn separate_question_from_paste(text: &str) -> (Option<String>, String) {
    let whole = || (None, text.to_string());
    let Some(m) = BLANK_LINE.find(text) else { return whole() };
    if utf16_len(&text[..m.start()]) > MAX_QUESTION_PREFIX_LENGTH {
        return whole();
    }
    let question = super::js_trim(&text[..m.start()]);
    let rest = super::js_trim(&text[m.start()..]);
    let question_len = utf16_len(question);
    if question_len > 0
        && question_len <= MAX_QUESTION_PREFIX_LENGTH
        && utf16_len(rest) > PASTE_THRESHOLD
    {
        return (Some(question.to_string()), rest.to_string());
    }
    whole()
}

pub fn build_paste_file_reference(
    file_path: &str,
    char_count: f64,
    question: Option<&str>,
) -> String {
    let reference = format!(
        "The user provided a large text content (approximately {} characters).\n\
         It has been saved to: {file_path}\n\
         Read the file to examine its contents. Focus on the parts relevant to the user's question.",
        char_count as u64
    );
    match question {
        Some(q) if !q.is_empty() => format!("{q}\n\n{reference}"),
        _ => reference,
    }
}

/// Subdirectory of a repo's data directory that holds externalized pastes.
pub const PASTE_CONTEXT_DIR: &str = "paste-context";
/// Default age after which a paste file counts as stale (1 hour).
pub const DEFAULT_MAX_AGE_MS: f64 = 3_600_000.0;

fn join(parts: &[&str]) -> String {
    node_path_join(cfg!(windows), parts)
}

/// `<dataDir>/repos/<workspaceId>/paste-context`, joined like Node's `path.join`.
pub fn paste_dir(data_dir: &str, workspace_id: &str) -> String {
    join(&[data_dir, "repos", workspace_id, PASTE_CONTEXT_DIR])
}

/// Write `content` to `<8 hex chars><ext>` in the workspace's paste directory
/// (created when missing) and return the file's path. Errors read like Node's.
pub fn save_paste_content(
    data_dir: &str,
    workspace_id: &str,
    content: &str,
) -> Result<String, String> {
    let ext = sniff_content_extension(content);
    let id = uuid::Uuid::new_v4().to_string();
    let dir = paste_dir(data_dir, workspace_id);
    fs::create_dir_all(&dir).map_err(|e| node_error(&e, "mkdir", &dir))?;
    let file_path = join(&[&dir, &format!("{}{ext}", &id[..8])]);
    fs::write(&file_path, content).map_err(|e| node_error(&e, "open", &file_path))?;
    Ok(file_path)
}

fn node_error(error: &io::Error, syscall: &str, path: &str) -> String {
    crate::forge_skills::node_fs::node_error(error, syscall, Some(path), None)
}

/// A prompt whose large pasted part moved to `file_path`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewrittenPrompt {
    pub rewritten_prompt: String,
    pub file_path: String,
}

/// Over [`PASTE_THRESHOLD`] UTF-16 units: save the pasted part (the text after
/// a short leading question, else all of it) and return a prompt that keeps
/// the question and points at the file. `None` when the prompt is small enough.
pub fn rewrite_large_prompt(
    prompt: &str,
    data_dir: &str,
    workspace_id: &str,
) -> Result<Option<RewrittenPrompt>, String> {
    if utf16_len(prompt) <= PASTE_THRESHOLD {
        return Ok(None);
    }
    let (question, pasted) = separate_question_from_paste(prompt);
    let file_path = save_paste_content(data_dir, workspace_id, &pasted)?;
    let rewritten_prompt =
        build_paste_file_reference(&file_path, utf16_len(&pasted) as f64, question.as_deref());
    Ok(Some(RewrittenPrompt { rewritten_prompt, file_path }))
}

/// Best-effort delete of one paste file (`fs.rmSync(path, { force: true })`).
pub fn remove_paste_file(file_path: &str) {
    let _ = fs::remove_file(file_path);
}

/// `Date.now()`: whole milliseconds.
fn now_ms() -> f64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

fn mtime_ms(meta: &fs::Metadata) -> Option<f64> {
    let modified = meta.modified().ok()?;
    Some(match modified.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(d) => d.as_secs_f64() * 1000.0,
        Err(e) => -(e.duration().as_secs_f64() * 1000.0),
    })
}

/// Delete the regular files (links not followed when listing, followed for
/// the age) in `dir` modified more than `max_age_ms` ago. A missing directory
/// or a file that vanishes counts as nothing to do. Returns how many went.
pub fn cleanup_stale_files_in_dir(dir: &str, max_age_ms: f64) -> u32 {
    let Ok(entries) = fs::read_dir(dir) else { return 0 };
    let now = now_ms();
    let mut cleaned = 0;
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let path = join(&[dir, &entry.file_name().to_string_lossy()]);
        let Some(mtime) = fs::metadata(&path).ok().as_ref().and_then(mtime_ms) else {
            continue;
        };
        if now - mtime > max_age_ms && fs::remove_file(&path).is_ok() {
            cleaned += 1;
        }
    }
    cleaned
}

/// [`cleanup_stale_files_in_dir`] for every `<dataDir>/repos/*/paste-context`
/// (real directories only); 0 when there is no `repos` directory yet.
pub fn cleanup_all_stale_paste_files(data_dir: &str, max_age_ms: f64) -> u32 {
    let repos = join(&[data_dir, "repos"]);
    let Ok(entries) = fs::read_dir(&repos) else { return 0 };
    let mut cleaned = 0;
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let dir = join(&[&repos, &entry.file_name().to_string_lossy(), PASTE_CONTEXT_DIR]);
        cleaned += cleanup_stale_files_in_dir(&dir, max_age_ms);
    }
    cleaned
}
