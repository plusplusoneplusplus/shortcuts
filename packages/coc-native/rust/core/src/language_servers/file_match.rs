//! Path normalization and glob matching for definition file patterns.
//!
//! Patterns are matched against the workspace-relative path in POSIX form so
//! one definition behaves the same on Linux, macOS and Windows. A pattern is
//! translated into JavaScript `RegExp` source and run with JavaScript regex
//! semantics over UTF-16 code units, as the TypeScript did.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use regress::{Flags, Regex};

/// The workspace-relative path in the POSIX form used for matching:
/// backslashes become `/`, runs of `/` collapse, and one leading `./` and one
/// leading `/` are dropped. Case and `..` segments are kept.
pub fn normalize_relative_path(file_path: &str) -> String {
    let mut out = String::with_capacity(file_path.len());
    for ch in file_path.chars() {
        let ch = if ch == '\\' { '/' } else { ch };
        if ch == '/' && out.ends_with('/') {
            continue;
        }
        out.push(ch);
    }
    let out = out.strip_prefix("./").map(str::to_owned).unwrap_or(out);
    out.strip_prefix('/').map(str::to_owned).unwrap_or(out)
}

/// Lowercase extension including the dot, or `""` when the file name has
/// none (a leading dot alone is not an extension).
pub fn file_extension(file_path: &str) -> String {
    let normalized = normalize_relative_path(file_path);
    let name = normalized.rsplit('/').next().unwrap_or("");
    match name.rfind('.') {
        Some(dot) if dot > 0 => name[dot..].to_lowercase(),
        _ => String::new(),
    }
}

/// Glob to regex source. `**/` matches zero or more segments, `**` anything,
/// `*` a run inside one segment, `?` one unit inside one segment, `{a,b}`
/// alternation; everything else is literal.
fn translate(pattern: &[char]) -> String {
    let mut source = String::new();
    let mut i = 0;
    while i < pattern.len() {
        let ch = pattern[i];
        if ch == '*' {
            if pattern.get(i + 1) == Some(&'*') {
                i += 1;
                if pattern.get(i + 1) == Some(&'/') {
                    i += 1;
                    source.push_str("(?:[^/]*/)*");
                } else {
                    source.push_str(".*");
                }
            } else {
                source.push_str("[^/]*");
            }
        } else if ch == '?' {
            source.push_str("[^/]");
        } else if let Some(end) = (ch == '{').then(|| find_from(pattern, '}', i)).flatten() {
            let inner = &pattern[i + 1..end];
            let alternatives: Vec<String> = inner.split(|c| *c == ',').map(translate).collect();
            source.push_str("(?:");
            source.push_str(&alternatives.join("|"));
            source.push(')');
            i = end;
        } else {
            if matches!(ch, '.' | '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\')
            {
                source.push('\\');
            }
            source.push(ch);
        }
        i += 1;
    }
    source
}

fn find_from(pattern: &[char], needle: char, from: usize) -> Option<usize> {
    pattern[from..].iter().position(|c| *c == needle).map(|offset| from + offset)
}

static PATTERN_CACHE: LazyLock<Mutex<HashMap<String, Option<Regex>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn with_regex<T>(pattern: &str, f: impl FnOnce(Option<&Regex>) -> T) -> T {
    let mut cache = PATTERN_CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let regex = cache.entry(pattern.to_owned()).or_insert_with(|| {
        let chars: Vec<char> = pattern.chars().collect();
        let source = format!("^{}$", translate(&chars));
        Regex::from_unicode(source.encode_utf16().map(u32::from), Flags::default()).ok()
    });
    f(regex.as_ref())
}

/// True when the workspace-relative path matches the glob pattern.
pub fn matches_pattern(pattern: &str, file_path: &str) -> bool {
    let units: Vec<u16> = normalize_relative_path(file_path).encode_utf16().collect();
    with_regex(pattern, |regex| {
        regex.is_some_and(|regex| regex.find_from_ucs2(&units, 0).next().is_some())
    })
}

/// Count of literal (non-wildcard) UTF-16 units in a pattern.
pub fn pattern_specificity(pattern: &str) -> usize {
    pattern.chars().filter(|c| !matches!(c, '*' | '?' | '{' | '}' | ',')).map(char::len_utf16).sum()
}

/// Most specific matching pattern (most literal units, first wins a tie), or
/// `None` when none match.
pub fn best_matching_pattern<'a>(patterns: &'a [String], file_path: &str) -> Option<&'a str> {
    let mut best: Option<&str> = None;
    for pattern in patterns {
        if !matches_pattern(pattern, file_path) {
            continue;
        }
        if best.is_none_or(|b| pattern_specificity(pattern) > pattern_specificity(b)) {
            best = Some(pattern);
        }
    }
    best
}
