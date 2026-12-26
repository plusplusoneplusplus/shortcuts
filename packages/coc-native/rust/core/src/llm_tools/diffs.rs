//! `add_diff_comment`: a review comment on lines of a commit's diff.
//!
//! The dashboard numbers every line it renders for a file's diff (hunk
//! headers included) from 0, so a comment on source lines is anchored by
//! finding them in the parsed diff.
//!
//! Host operations:
//! - `git.exec(args)`: a git command's output in the repo;
//! - `diffComments.add(context, comment)`: stores it, tells open dashboards
//!   and answers the stored comment;
//! - `diffComments.added({ commentId, filePath, lineStart, lineEnd, category })`.
//!
//! `ctx`: `workspaceId`, `commitHash`, `parentHash`.

use std::sync::LazyLock;

use regex::Regex;

use super::{failure, first_set, is, notify, or, Host, ToolError, ToolResult};
use crate::ralph::json::Js;

static HUNK_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^@@\s+-([0-9]+)(?:,[0-9]+)?\s+\+([0-9]+)(?:,[0-9]+)?\s+@@").expect("valid")
});

struct Line<'a> {
    /// `hunk-header`, `context`, `added` or `removed`.
    kind: &'static str,
    /// The text without its `+`, `-` or space.
    content: &'a str,
    /// 1-based line in the old and new file, where it is in them.
    old: Option<f64>,
    new: Option<f64>,
}

/// The rendered lines of a unified diff, in order.
fn parse(diff: &str) -> Vec<Line<'_>> {
    let mut lines = Vec::new();
    let (mut old, mut new, mut in_hunk) = (0.0, 0.0, false);
    for raw in diff.split('\n') {
        if let Some(header) = HUNK_HEADER.captures(raw) {
            let start = |group: usize| header[group].parse().unwrap_or(f64::NAN);
            (old, new, in_hunk) = (start(1), start(2), true);
            lines.push(Line { kind: "hunk-header", content: raw, old: None, new: None });
            continue;
        }
        if !in_hunk {
            continue;
        }
        let kind = match raw.bytes().next() {
            Some(b'+') => "added",
            Some(b'-') => "removed",
            Some(b' ') => "context",
            // An empty line is what the final newline leaves; `\` is git's
            // "No newline at end of file". Neither is rendered.
            _ => {
                if raw.starts_with("diff ") || raw.starts_with("index ") {
                    in_hunk = false;
                }
                continue;
            }
        };
        let (in_old, in_new) = (kind != "added", kind != "removed");
        lines.push(Line {
            kind,
            content: &raw[1..],
            old: in_old.then_some(old),
            new: in_new.then_some(new),
        });
        old += f64::from(in_old);
        new += f64::from(in_new);
    }
    lines
}

/// Where the source lines `start..=end` of one `side` are in the rendered
/// diff, and the old and new lines there.
fn locate(lines: &[Line], side: &Js, start: &Js, end: &Js) -> ToolResult {
    let (first, last) = (start.to_number(), end.to_number());
    let context = is(side, "context");
    let found: Vec<(usize, &Line)> = lines
        .iter()
        .enumerate()
        .filter(|(_, line)| {
            let on_side = line.kind == "context"
                || is(side, line.kind)
                || context && line.kind != "hunk-header";
            let number = if is(side, "removed") { line.old } else { line.new };
            on_side && number.is_some_and(|number| number >= first && number <= last)
        })
        .collect();
    let (Some((from, _)), Some((to, _))) = (found.first(), found.last()) else {
        return Err(ToolError::new(format!(
            "Lines {}–{} ({}) not found in any diff hunk",
            start.js_string(),
            end.js_string(),
            side.js_string()
        )));
    };
    let old: Vec<f64> = found.iter().filter_map(|(_, line)| line.old).collect();
    let new: Vec<f64> = found.iter().filter_map(|(_, line)| line.new).collect();
    Ok(Js::obj(vec![
        ("diffLineStart", Js::Num(*from as f64)),
        ("diffLineEnd", Js::Num(*to as f64)),
        ("side", side.clone()),
        ("oldLineStart", least(&old)),
        ("oldLineEnd", greatest(&old)),
        ("newLineStart", least(&new)),
        ("newLineEnd", greatest(&new)),
    ]))
}

fn least(numbers: &[f64]) -> Js {
    Js::opt_num(numbers.iter().copied().reduce(f64::min))
}

fn greatest(numbers: &[f64]) -> Js {
    Js::opt_num(numbers.iter().copied().reduce(f64::max))
}

/// The code on the rendered lines `start..=end`.
fn text(lines: &[Line], start: f64, end: f64) -> String {
    let shown = lines.iter().enumerate().filter(|(index, line)| {
        *index as f64 >= start && *index as f64 <= end && line.kind != "hunk-header"
    });
    shown.map(|(_, line)| line.content).collect::<Vec<_>>().join("\n")
}

/// The diff of `args.filePath` between the commit and its parent.
pub(super) async fn file_diff(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let (file, commit) = (args.prop("filePath"), ctx.prop("commitHash").js_string());
    let range = format!("{}..{commit}", ctx.prop("parentHash").js_string());
    let git = |command: Vec<Js>| host.call("git.exec", vec![Js::Arr(command)]);
    let (dashes, path) = (Js::str("--"), file.clone());
    match git(vec![Js::str("diff"), Js::Str(range), dashes.clone(), path.clone()]).await {
        // Not "no diff for this file": the addon has to be rebuilt.
        Err(err) if err.name.as_deref() == Some("NativeAddonLoadError") => return Err(err),
        Err(_) => {}
        diff => return diff,
    }
    // An initial commit has no parent to compare with.
    git(vec![Js::str("show"), Js::str("--format="), Js::Str(commit), dashes, path])
        .await
        .map_err(|_| ToolError::new(format!("Failed to retrieve diff for {}", file.js_string())))
}

/// `diffs.parse`: the rendered lines of `args.diff`.
pub(super) fn parsed(args: &Js) -> Js {
    let diff = args.prop("diff").js_string();
    let lines = parse(&diff).into_iter().enumerate().map(|(index, line)| {
        Js::obj(vec![
            ("index", Js::Num(index as f64)),
            ("type", Js::str(line.kind)),
            ("content", Js::str(line.content)),
            ("oldLine", Js::opt_num(line.old)),
            ("newLine", Js::opt_num(line.new)),
        ])
    });
    Js::Arr(lines.collect())
}

/// `diffs.locate`: where source lines are in `args.diff`.
pub(super) fn located(args: &Js) -> ToolResult {
    let (diff, start) = (args.prop("diff").js_string(), args.prop("lineStart"));
    let end = first_set(vec![args.prop("lineEnd"), start.clone()]);
    locate(&parse(&diff), &args.prop("side"), &start, &end)
}

/// `diffs.text`: the code on rendered lines of `args.diff`.
pub(super) fn text_of(args: &Js) -> Js {
    let diff = args.prop("diff").js_string();
    let line = |key: &str| args.prop(key).to_number();
    Js::Str(text(&parse(&diff), line("diffLineStart"), line("diffLineEnd")))
}

pub(super) async fn add_comment(args: &Js, ctx: &Js, host: &impl Host) -> Js {
    add(args, ctx, host).await.unwrap_or_else(|err| {
        failure(if err.message.is_empty() {
            "Failed to add diff comment".into()
        } else {
            err.message
        })
    })
}

async fn add(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let (file, start, side) = (args.prop("filePath"), args.prop("lineStart"), args.prop("side"));
    let end = first_set(vec![args.prop("lineEnd"), start.clone()]);
    let category = first_set(vec![args.prop("category"), Js::str("general")]);
    let diff = file_diff(args, ctx, host).await?.js_string();
    let lines = parse(&diff);
    if lines.is_empty() {
        return Ok(failure(format!(
            "No diff content found for {} — file may be binary or unchanged",
            file.js_string()
        )));
    }
    let place = locate(&lines, &side, &start, &end)?;
    let line = |key: &str| place.prop(key).to_number();
    let code = Js::Str(text(&lines, line("diffLineStart"), line("diffLineEnd")));
    let commit = ctx.prop("commitHash");
    let context = Js::obj(vec![
        ("repositoryId", ctx.prop("workspaceId")),
        ("filePath", file.clone()),
        ("oldRef", Js::Str(format!("{}^", commit.js_string()))),
        ("newRef", commit),
    ]);
    let selection = place.spread(vec![("startColumn", Js::Num(0.0)), ("endColumn", Js::Num(0.0))]);
    let comment = Js::obj(vec![
        ("context", context.clone()),
        ("selection", selection),
        ("selectedText", or(args.prop("selectedText"), code)),
        ("comment", args.prop("comment")),
        ("status", Js::str("open")),
        ("author", Js::str("AI")),
        ("tags", Js::Arr(vec![category.clone()])),
    ]);
    let id = host.call("diffComments.add", vec![context, comment]).await?.prop("id");
    let added = Js::obj(vec![
        ("commentId", id.clone()),
        ("filePath", file.clone()),
        ("lineStart", start),
        ("lineEnd", end),
        ("category", category),
    ]);
    notify(host, "diffComments.added", vec![added]).await;
    Ok(Js::obj(vec![("success", Js::Bool(true)), ("commentId", id), ("filePath", file)]))
}
