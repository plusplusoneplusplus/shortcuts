//! Title and description of a sandbox repo's pull request, written by AI from
//! what the branch changed (commits, files, diff) and what the chat was asked
//! to do. When that fails the title falls back to the newest commit's
//! subject, then to the sandbox title.
//!
//! Host operations: `git(args, cwd)` answers git's output; `ai(prompt)` asks
//! the model and answers `{ success, response }`.

use std::sync::LazyLock;

use regress::Regex;

use crate::devtunnel::js::{regex, utf16_len, utf16_prefix};
use crate::llm_tools::{items, trimmed, Host, ToolResult};
use crate::ralph::json::Js;
use crate::ralph::text::js_trim_end;
use crate::schedules::js_trim;

/// Longest diff sent to the model; commits and the file list are always sent.
const DIFF_MAX: usize = 60_000;
/// Longest part of the chat's first request sent to the model.
const REQUEST_MAX: usize = 2_000;
/// Most commits read.
const COMMITS_MAX: usize = 50;
/// Most changed files listed.
const FILES_MAX: usize = 200;
/// Longest title kept.
const TITLE_MAX: usize = 100;

const RULES: &str = "\
Rules:
- First line: the title. Imperative mood, at most 72 characters, says what the change does for a reader of the PR list. No prefix like \"PR:\", no trailing period, no quotes.
- Then one blank line, then the description in Markdown: one or two sentences on what changed and why, then a few bullets with the notable changes. Keep it short; do not list every file.
- Describe only what the diff and commits show. Do not mention the chat, the AI, or this prompt.
- Output ONLY the title line and the description. No code fences around the whole answer, no preamble.
";

/// The branch's commits (newest first), changed files and diff against its
/// base commit.
pub async fn read_context(args: &Js, host: &impl Host) -> ToolResult {
    let repo = args.prop("repo");
    let (path, base) = (repo.prop("path"), repo.prop("baseSha").js_string());
    let git = |args: &[&str]| {
        let args = Js::Arr(args.iter().copied().map(Js::str).collect());
        host.call("git", vec![args, path.clone()])
    };
    let count = format!("--max-count={COMMITS_MAX}");
    let range = format!("{base}..HEAD");
    let log = git(&["log", &count, "--format=%s\x1f%b\x1e", &range]).await?.js_string();
    let commits =
        log.split('\x1e').map(|entry| entry.trim_start_matches('\n')).filter_map(|entry| {
            let mut fields = entry.split('\x1f').map(|field| Js::str(js_trim(field)));
            (!js_trim(entry).is_empty()).then(|| {
                let subject = fields.next().unwrap_or(Js::Undef);
                Js::obj(vec![
                    ("subject", subject),
                    ("body", fields.next().unwrap_or_else(|| Js::str(""))),
                ])
            })
        });
    let commits = Js::Arr(commits.collect());
    let files = git(&["diff", "--name-status", "-z", &base, "HEAD"]).await?.js_string();
    let files = name_status_lines(&files).into_iter().map(Js::str).collect();
    let diff = git(&["diff", &base, "HEAD"]).await?;
    let request = args.prop("request");
    let request = Some(trimmed(&request)).filter(|request| !request.is_empty());
    Ok(Js::obj(vec![
        ("repoName", repo.prop("name")),
        ("commits", commits),
        ("files", Js::Arr(files)),
        ("diff", diff),
        ("request", Js::opt_str(request)),
    ]))
}

/// `git diff --name-status -z` as one `status<TAB>path` line per file (two paths for a rename or copy).
fn name_status_lines(output: &str) -> Vec<String> {
    let mut fields = output.split('\0').filter(|field| !field.is_empty());
    let mut lines = Vec::new();
    while let Some(status) = fields.next() {
        let paths = if status.starts_with(['R', 'C']) { 2 } else { 1 };
        let mut line = status.to_owned();
        for path in fields.by_ref().take(paths) {
            line.push('\t');
            line.push_str(path);
        }
        lines.push(line);
    }
    lines
}

/// What the model is asked.
pub fn prompt(context: &Js) -> String {
    let mut lines = vec![
        format!(
            "You write the title and description of a pull request for the repository \"{}\".",
            context.prop("repoName").js_string()
        ),
        String::new(),
        RULES.to_owned(),
    ];
    if let Some(request) = context.get("request").filter(|request| request.truthy()) {
        let mut request = request.js_string();
        if utf16_len(&request) > REQUEST_MAX {
            request = format!("{}…", utf16_prefix(&request, REQUEST_MAX));
        }
        lines.push(
            "What the work was asked to do (context only; the diff is the source of truth):".into(),
        );
        lines.push(format!("<request>\n{request}\n</request>\n"));
    }
    lines.push("Commits on the branch (newest first):".into());
    let commits = context.prop("commits");
    for commit in items(&commits) {
        lines.push(format!("- {}", commit.prop("subject").js_string()));
        let body = commit.prop("body").js_string();
        if !body.is_empty() {
            lines.extend(body.split('\n').map(|line| format!("  {line}")));
        }
    }
    if items(&commits).is_empty() {
        lines.push("- (none)".into());
    }
    let files = context.prop("files");
    let files = items(&files);
    lines.push(format!("\nChanged files ({}):", files.len()));
    let listed = files.iter().take(FILES_MAX);
    lines.extend(listed.map(|file| format!("- {}", file.js_string().replace('\t', " "))));
    if files.len() > FILES_MAX {
        lines.push(format!("- … and {} more", files.len() - FILES_MAX));
    }
    let diff = context.prop("diff").js_string();
    let length = utf16_len(&diff);
    let shown = if length > DIFF_MAX { utf16_prefix(&diff, DIFF_MAX) } else { diff };
    lines.push(format!("\nDiff:\n<diff>\n{}", js_trim_end(&shown)));
    if length > DIFF_MAX {
        lines.push(format!(
            "[diff truncated: the first {DIFF_MAX} of {length} characters; use the commits and \
             file list for the rest]"
        ));
    }
    lines.push("</diff>".into());
    lines.join("\n")
}

fn clean_title(line: &str) -> String {
    static STEPS: LazyLock<[Regex; 4]> = LazyLock::new(|| {
        [
            regex(r"^#+\s*", ""),
            regex(r"^(title|pr title)\s*:\s*", "i"),
            regex(r#"^["'`*]+|["'`*]+$"#, ""),
            regex(r"\.$", ""),
        ]
    });
    let cleaned =
        STEPS.iter().fold(js_trim(line).to_owned(), |title, step| step.replace_all(&title, ""));
    let title = js_trim(&cleaned);
    if utf16_len(title) > TITLE_MAX {
        return format!("{}…", js_trim_end(&utf16_prefix(title, TITLE_MAX - 1)));
    }
    title.to_owned()
}

/// The model's answer as `{ title, body? }`; null without a usable title.
pub fn parse(raw: &str) -> Js {
    static FENCED: LazyLock<Regex> = LazyLock::new(|| regex(r"^```[^\n]*\n([\s\S]*?)\n```$", ""));
    static BLANK_LINES: LazyLock<Regex> = LazyLock::new(|| regex(r"\n{3,}", ""));
    let text = raw.replace("\r\n", "\n");
    let mut text = js_trim(&text);
    if let Some(inner) = FENCED.find(text).and_then(|fenced| fenced.group(1)) {
        text = js_trim(&text[inner]);
    }
    let (title, body) = text.split_once('\n').unwrap_or((text, ""));
    let title = clean_title(title);
    if title.is_empty() {
        return Js::Null;
    }
    let body = BLANK_LINES.replace_all(body, "\n\n");
    let body = Some(js_trim(&body)).filter(|body| !body.is_empty());
    Js::obj(vec![("title", Js::Str(title)), ("body", Js::opt_str(body))])
}

/// The title when AI gives none.
pub fn fallback_title(args: &Js) -> String {
    let commits = args.prop("commits");
    let newest = items(&commits).first().map(|commit| commit.prop("subject").js_string());
    let title = clean_title(&newest.unwrap_or_default());
    if title.is_empty() {
        args.prop("sandboxTitle").js_string()
    } else {
        title
    }
}

/// `{ title, body? }` for one repo's pull request; never fails.
pub async fn write(args: &Js, host: &impl Host) -> Js {
    let title = |title: Js| Js::obj(vec![("title", title)]);
    let Ok(context) = read_context(args, host).await else {
        return title(args.prop("sandboxTitle"));
    };
    let answer = host.call("ai", vec![Js::Str(prompt(&context))]).await.unwrap_or(Js::Undef);
    if answer.prop("success").truthy() {
        let text = parse(&answer.prop("response").js_string());
        if text.truthy() {
            return text;
        }
    }
    let mut newest = context;
    newest.set("sandboxTitle", args.prop("sandboxTitle"));
    title(Js::Str(fallback_title(&newest)))
}
