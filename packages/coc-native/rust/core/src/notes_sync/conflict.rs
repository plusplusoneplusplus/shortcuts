//! Steady-state conflict resolution: the textual merge, the AI prompt, and
//! the checks an AI answer must pass.
//!
//! Replaces the pure parts of `packages/coc/src/server/sync/sync-conflict.ts`.
//! The AI call itself, the per-file fallback order (AI, then simple, then
//! `--theirs`) and the logging stay in TypeScript, around these functions.

use crate::transcripts::turns::js_trim;

/// Extract both sides of every conflict region and keep both, deduplicating
/// a region whose two sides are identical (`resolveConflictSimple`).
pub fn resolve_conflict_simple(content: &str) -> String {
    let mut result: Vec<String> = Vec::new();
    let mut in_conflict = false;
    let mut theirs_side = false;
    let mut ours: Vec<&str> = Vec::new();
    let mut theirs: Vec<&str> = Vec::new();

    for line in content.split('\n') {
        if line.starts_with("<<<<<<<") {
            in_conflict = true;
            theirs_side = false;
            ours.clear();
            theirs.clear();
            continue;
        }
        if line.starts_with("=======") && in_conflict {
            theirs_side = true;
            continue;
        }
        if line.starts_with(">>>>>>>") && in_conflict {
            let ours_text = ours.join("\n");
            let theirs_text = theirs.join("\n");
            if ours_text == theirs_text {
                result.push(ours_text);
            } else {
                let both = !ours_text.is_empty() && !theirs_text.is_empty();
                result.push(ours_text);
                if both {
                    result.push(String::new());
                }
                result.push(theirs_text);
            }
            in_conflict = false;
            continue;
        }
        if in_conflict {
            if theirs_side {
                theirs.push(line);
            } else {
                ours.push(line);
            }
        } else {
            result.push(line.to_owned());
        }
    }
    result.join("\n")
}

const CONFLICT_RESOLUTION_PROMPT: &str = r#"You are resolving a Git merge conflict in a personal notes file used in a "My Work / My Life" productivity system.

The file below contains Git conflict markers (<<<<<<< / ======= / >>>>>>>). Each conflict region has two versions:
- "Ours" (between <<<<<<< and =======): changes from this machine
- "Theirs" (between ======= and >>>>>>>): changes from another machine

Your job:
1. Understand the semantic content — these are action items, journal entries, goals, reflections, or follow-ups.
2. Merge intelligently: keep ALL meaningful content from both sides. Do not drop any action items, tasks, or journal entries.
3. If both sides edited the same item (e.g. updated a status or added notes), combine them logically — prefer the more complete or recent version, but preserve any unique details from either side.
4. Remove the conflict markers entirely. Output ONLY the final resolved file content with no markers, no explanations, and no surrounding code fences.

File: {{fileName}}

Content with conflicts:
{{content}}"#;

/// `haystack.replace(needle, replacement)` with a string pattern: the first
/// occurrence only, and the replacement's `$$`, `$&`, `` $` `` and `$'`
/// patterns expanded as `GetSubstitution` does (there are no captures, so
/// `$1` and `$<` stay literal).
pub fn js_replace_first(haystack: &str, needle: &str, replacement: &str) -> String {
    let Some(at) = haystack.find(needle) else {
        return haystack.to_owned();
    };
    let before = &haystack[..at];
    let after = &haystack[at + needle.len()..];
    let mut out = String::with_capacity(haystack.len() + replacement.len());
    out.push_str(before);
    let mut chars = replacement.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        match chars.peek() {
            Some('$') => {
                chars.next();
                out.push('$');
            }
            Some('&') => {
                chars.next();
                out.push_str(needle);
            }
            Some('`') => {
                chars.next();
                out.push_str(before);
            }
            Some('\'') => {
                chars.next();
                out.push_str(after);
            }
            _ => out.push('$'),
        }
    }
    out.push_str(after);
    out
}

/// The prompt `resolveConflictWithAI` sends for one conflicted file.
pub fn conflict_resolution_prompt(file_name: &str, content: &str) -> String {
    let with_name = js_replace_first(CONFLICT_RESOLUTION_PROMPT, "{{fileName}}", file_name);
    js_replace_first(&with_name, "{{content}}", content)
}

/// Turn an AI answer into resolved content, or the error text
/// `resolveConflictWithAI` threw: a failed or blank answer, or one that still
/// carries conflict markers. A fenced answer loses its fences.
pub fn finish_ai_resolution(
    success: bool,
    response: Option<&str>,
    error: Option<&str>,
) -> Result<String, String> {
    let trimmed = response.map(js_trim).unwrap_or("");
    if !success || trimmed.is_empty() {
        return Err(error
            .filter(|e| !e.is_empty())
            .unwrap_or("AI returned empty response for conflict resolution")
            .to_owned());
    }
    let mut resolved = trimmed.to_owned();
    if resolved.starts_with("```") {
        let mut lines: Vec<&str> = resolved.split('\n').collect();
        if lines.last().is_some_and(|last| js_trim(last) == "```") {
            lines.remove(0);
            lines.pop();
            resolved = lines.join("\n");
        }
    }
    if resolved.contains("<<<<<<<") || resolved.contains(">>>>>>>") {
        return Err("AI response still contains conflict markers".to_owned());
    }
    Ok(resolved)
}
