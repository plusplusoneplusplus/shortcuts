//! What a file-editing tool call changed, one unified diff per file (coc-api's
//! `file-edits.ts`): Claude's Edit, MultiEdit and Write, Copilot's edit and
//! create, and apply_patch of Codex and Copilot. Empty for every other call
//! and for an edit that changes nothing.

use std::sync::LazyLock;

use coc_api::v1::FileEdit;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::text::js_trim_end;
use regress::Regex;

use super::values::string;

/// Lines kept around a change as context.
const CONTEXT: usize = 3;
const PATHS: [&str; 4] = ["file_path", "path", "filePath", "filename"];
const CONTENTS: [&str; 3] = ["content", "file_text", "contents"];
const PAIRS: [(&str, &str); 3] =
    [("old_string", "new_string"), ("old_str", "new_str"), ("oldString", "newString")];
const REST: &str = "\\ The rest is too long to show";

static GIT_NAMES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^diff --git (?:a\/)?(.+?) (?:b\/(.+)|\/dev\/null)$").expect("a pattern")
});
static PATCH_FILE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\*\*\* (Add|Update|Delete) File: (.+)$").expect("a pattern"));
static HAS_PATCH_FILE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"^\*\*\* (Add|Update|Delete) File: ", "m").expect("a pattern")
});

pub fn file_edits(input_json: &str, max_bytes: usize) -> Vec<FileEdit> {
    let Some(input) = Js::parse(input_json) else { return Vec::new() };
    let patches = match &input {
        Js::Str(text) => vec![text.as_str()],
        input => ["diff", "patch", "input"].iter().filter_map(|key| string(input, key)).collect(),
    };
    for patch in patches {
        let edits = if !git_sections(patch).is_empty() {
            git_diff_edits(patch)
        } else if HAS_PATCH_FILE.find(patch).is_some() {
            patch_edits(patch)
        } else {
            Vec::new()
        };
        if !edits.is_empty() {
            return capped(edits, max_bytes);
        }
    }
    capped(text_edits(&input), max_bytes)
}

fn edit(path: &str, diff: String) -> FileEdit {
    FileEdit { path: path.to_owned(), diff }
}

fn note(text: &str) -> String {
    format!("@@ -0,0 +0,0 @@\n\\ {text}\n")
}

/// A text's lines, without the empty one after a final newline.
fn lines_of(text: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    lines
}

/// A hunk of a unified diff. The tool never says where in the file it is, so
/// it starts at line 1.
fn hunk<S: AsRef<str>>(lines: &[S]) -> String {
    let count = |sign: char| lines.iter().filter(|line| line.as_ref().starts_with(sign)).count();
    let (added, removed, context) = (count('+'), count('-'), count(' '));
    let range = |count: usize| format!("{},{count}", usize::from(count > 0));
    let mut out = format!("@@ -{} +{} @@\n", range(removed + context), range(added + context));
    for line in lines {
        out.push_str(line.as_ref());
        out.push('\n');
    }
    out
}

/// One replacement: the lines both sides share at the ends are context, the
/// rest is removed, then added.
fn replacement(old: &str, new: &str) -> String {
    let (before, after) = (lines_of(old), lines_of(new));
    let shorter = before.len().min(after.len());
    let head = before.iter().zip(&after).take_while(|(a, b)| a == b).count();
    let tail = before.iter().rev().zip(after.iter().rev()).take(shorter - head);
    let tail = tail.take_while(|(a, b)| a == b).count();
    let (end, after_end) = (before.len() - tail, after.len() - tail);
    if head == end && head == after_end {
        return String::new();
    }
    let signed = |sign: char, lines: &[&str]| -> Vec<String> {
        lines.iter().map(|line| format!("{sign}{line}")).collect()
    };
    hunk(
        &[
            signed(' ', &before[head.saturating_sub(CONTEXT)..head]),
            signed('-', &before[head..end]),
            signed('+', &after[head..after_end]),
            signed(' ', &before[end..before.len().min(end + CONTEXT)]),
        ]
        .concat(),
    )
}

/// The parts of a git diff, one per file.
fn git_sections(text: &str) -> Vec<&str> {
    let starts: Vec<usize> = text
        .match_indices("diff --git ")
        .map(|(at, _)| at)
        .filter(|&at| at == 0 || text[..at].ends_with(['\n', '\r', '\u{2028}', '\u{2029}']))
        .collect();
    let ends = starts.iter().skip(1).copied().chain([text.len()]);
    starts.iter().zip(ends).map(|(&start, end)| &text[start..end]).collect()
}

/// The files of a git diff, each with its hunks as they are.
fn git_diff_edits(text: &str) -> Vec<FileEdit> {
    git_sections(text).into_iter().filter_map(git_file_edit).collect()
}

fn git_file_edit(section: &str) -> Option<FileEdit> {
    let lines = lines_of(section);
    let at = lines.iter().position(|line| line.starts_with("@@"));
    let head = &lines[..at.unwrap_or(lines.len())];
    let named =
        |prefix: &str| head.iter().find_map(|line| line.strip_prefix(prefix)).map(js_trim_end);
    let from = named("rename from ").filter(|from| !from.is_empty());
    let title = js_trim_end(lines[0]);
    let path = named("rename to ").or_else(|| named("+++ b/")).or_else(|| named("--- a/"));
    let path = path.or_else(|| {
        let names = GIT_NAMES.find(title)?;
        names.group(2).or(names.group(1)).map(|range| &title[range])
    });
    let path = path.filter(|path| !path.is_empty())?;
    if let Some(at) = at {
        return Some(edit(path, format!("{}\n", lines[at..].join("\n"))));
    }
    let has = |prefix: &str| head.iter().any(|line| line.starts_with(prefix));
    let text = match from {
        Some(from) => format!("Renamed from {from}"),
        None if has("Binary files ") => "Binary file".to_owned(),
        None if has("deleted file ") => "File deleted".to_owned(),
        None if has("new file ") => "Empty file added".to_owned(),
        None => return None,
    };
    Some(edit(path, note(&text)))
}

/// The files of an apply_patch patch, whose hunks carry no line numbers.
fn patch_edits(text: &str) -> Vec<FileEdit> {
    struct File<'a> {
        path: &'a str,
        kind: &'a str,
        from: Option<&'a str>,
        hunks: Vec<Vec<&'a str>>,
    }
    let mut files: Vec<File<'_>> = Vec::new();
    for line in lines_of(text) {
        let start = js_trim_end(line);
        if let Some(found) = PATCH_FILE.find(start) {
            let group = |n| found.group(n).map_or("", |range| &start[range]);
            files.push(File { path: js_trim(group(2)), kind: group(1), from: None, hunks: vec![] });
            continue;
        }
        let Some(file) = files.last_mut() else { continue };
        if let Some(moved) = line.strip_prefix("*** Move to: ") {
            file.from = Some(file.path);
            file.path = js_trim(moved);
        } else if line.starts_with("***") {
            continue;
        } else if line.starts_with("@@") {
            file.hunks.push(Vec::new());
        } else {
            if file.hunks.is_empty() {
                file.hunks.push(Vec::new());
            }
            // Some models leave the space off an empty context line.
            let line = if line.is_empty() { " " } else { line };
            file.hunks.last_mut().expect("a hunk").push(line);
        }
    }
    let edits = files.into_iter().filter_map(|file| {
        let changes = |lines: &&Vec<&str>| lines.iter().any(|line| line.starts_with(['+', '-']));
        let diff: String = file.hunks.iter().filter(changes).map(|lines| hunk(lines)).collect();
        if !diff.is_empty() {
            return Some(edit(file.path, diff));
        }
        let text = match (file.from.filter(|from| !from.is_empty()), file.kind) {
            (Some(from), _) => format!("Renamed from {from}"),
            (None, "Delete") => "File deleted".to_owned(),
            (None, "Add") => "Empty file added".to_owned(),
            _ => return None,
        };
        Some(edit(file.path, note(&text)))
    });
    edits.collect()
}

/// The edits of one file given as text to replace, or as the whole new file.
fn text_edits(input: &Js) -> Vec<FileEdit> {
    let first = |keys: &[&str]| keys.iter().find_map(|key| string(input, key));
    let Some(path) = first(&PATHS).filter(|path| !path.is_empty()) else { return Vec::new() };
    fn pair(from: &Js) -> Option<(&str, &str)> {
        PAIRS.iter().find_map(|(old, new)| Some((string(from, old)?, string(from, new)?)))
    }
    // An edit written in a way we don't know: better the raw input than half
    // of the changes.
    let pairs: Option<Vec<_>> = match input.get("edits") {
        Some(Js::Arr(edits)) => edits.iter().map(pair).collect(),
        _ => pair(input).or_else(|| Some(("", first(&CONTENTS)?))).map(|pair| vec![pair]),
    };
    let diff: String =
        pairs.unwrap_or_default().into_iter().map(|(old, new)| replacement(old, new)).collect();
    if diff.is_empty() {
        return Vec::new();
    }
    vec![edit(path, diff)]
}

/// The diffs cut to `max_bytes` in all, at a line's end; a cut one says so.
fn capped(edits: Vec<FileEdit>, max_bytes: usize) -> Vec<FileEdit> {
    let mut left = max_bytes;
    let cap = |FileEdit { path, diff }: FileEdit| {
        if diff.len() <= left {
            left -= diff.len();
            return FileEdit { path, diff };
        }
        let mut kept = Vec::new();
        for line in lines_of(&diff) {
            let Some(rest) = left.checked_sub(line.len() + 1) else { break };
            left = rest;
            kept.push(line);
        }
        left = 0;
        if kept.is_empty() {
            kept.push("@@ -0,0 +0,0 @@");
        }
        kept.push(REST);
        FileEdit { path, diff: format!("{}\n", kept.join("\n")) }
    };
    edits.into_iter().map(cap).collect()
}
