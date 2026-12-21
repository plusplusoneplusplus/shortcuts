//! forge's `src/skills` and `src/discovery`, ported: SKILL.md version and
//! metadata parsing, `## Section:` extraction, frontmatter stripping,
//! GitHub/ClawHub URL parsing and the first-line description (this file); the
//! skill resolver (`resolver`), source detection (`source`), scanning
//! (`scanner`), installs from local folders and GitHub (`installer`, through
//! `remote`), the bundled and My Work skills with their auto-install and
//! auto-update (`bundled`), and repo instructions and prompt files
//! (`discovery`). Paths and errors follow Node (`node_path`, `node_fs`).
//! Pinned to the TypeScript by `tests/fixtures/forge_skills_io/golden.json`.

use std::sync::LazyLock;

pub mod bundled;
pub mod discovery;
pub mod installer;
pub mod node_fs;
pub mod node_path;
pub mod remote;
pub mod resolver;
pub mod scanner;
pub mod source;

use regress::Regex;
use serde_json::{Map, Value};

use crate::forge_utils::{is_js_whitespace, js_trim};

fn re(pattern: &str, flags: &str) -> Regex {
    Regex::with_flags(pattern, flags).expect("valid forge skills regex")
}

fn group<'a>(text: &'a str, found: &regress::Match, n: usize) -> Option<&'a str> {
    found.group(n).map(|range| &text[range])
}

static FRONTMATTER: LazyLock<Regex> = LazyLock::new(|| re(r"^---\r?\n([\s\S]*?)\r?\n---", ""));
static STRIP_FRONTMATTER: LazyLock<Regex> =
    LazyLock::new(|| re(r"^---\r?\n[\s\S]*?\r?\n---\r?\n?", ""));
static TOP_VERSION: LazyLock<Regex> =
    LazyLock::new(|| re(r#"^version:\s*["']?(.+?)["']?\s*$"#, "m"));
static METADATA_BLOCK: LazyLock<Regex> =
    LazyLock::new(|| re(r"^metadata:\s*\r?\n((?:[ \t]+[^\r\n]+\r?\n?)*)", "m"));
static METADATA_VERSION: LazyLock<Regex> =
    LazyLock::new(|| re(r#"^[ \t]+version:\s*["']?(.+?)["']?\s*$"#, "m"));

/// Top-level `version:` wins over `metadata:\n  version:`.
pub fn parse_version_from_frontmatter(content: &str) -> Option<String> {
    let found = FRONTMATTER.find(content)?;
    let frontmatter = group(content, &found, 1)?;
    if let Some(top) = TOP_VERSION.find(frontmatter) {
        return group(frontmatter, &top, 1).map(str::to_string);
    }
    let block = METADATA_BLOCK.find(frontmatter)?;
    let block_text = group(frontmatter, &block, 1)?;
    let nested = METADATA_VERSION.find(block_text)?;
    group(block_text, &nested, 1).map(str::to_string)
}

static SECTION_HEADER: LazyLock<Regex> =
    LazyLock::new(|| re(r"^##[ \t]+Section:[ \t]*(.+?)[ \t]*$", "m"));

/// Body of the `## Section: <name>` block, trimmed; `None` when absent.
pub fn extract_skill_section(content: &str, section_name: &str) -> Option<String> {
    let normalized = content.replace("\r\n", "\n");
    let target = js_trim(section_name);
    let headers: Vec<(String, usize, usize)> = SECTION_HEADER
        .find_iter(&normalized)
        .map(|found| {
            let name = group(&normalized, &found, 1).unwrap_or("");
            (js_trim(name).to_string(), found.start(), found.end())
        })
        .collect();
    for (i, (name, _, content_start)) in headers.iter().enumerate() {
        if name != target {
            continue;
        }
        let end = headers.get(i + 1).map_or(normalized.len(), |next| next.1);
        return Some(js_trim(&normalized[*content_start..end]).to_string());
    }
    None
}

/// The prompt body without YAML frontmatter, trimmed, and whether there was frontmatter.
pub fn strip_frontmatter(content: &str) -> (String, bool) {
    match STRIP_FRONTMATTER.find(content) {
        Some(found) => (js_trim(&content[found.end()..]).to_string(), true),
        None => (js_trim(content).to_string(), false),
    }
}

static NAME: LazyLock<Regex> = LazyLock::new(|| re(r#"^name:\s*["']?(.+?)["']?\s*$"#, "m"));
static DESCRIPTION: LazyLock<Regex> =
    LazyLock::new(|| re(r#"^description:\s*["']?(.+?)["']?\s*$"#, "m"));
static NESTED_VERSION: LazyLock<Regex> =
    LazyLock::new(|| re(r#"^metadata:\s*\r?\n\s+version:\s*["']?(.+?)["']?\s*$"#, "m"));
static VARIABLES: LazyLock<Regex> = LazyLock::new(|| re(r"^variables:\s*\[([^\]]+)\]", "m"));
static OUTPUT: LazyLock<Regex> = LazyLock::new(|| re(r"^output:\s*\[([^\]]+)\]", "m"));

fn list_field(frontmatter: &str, regex: &Regex) -> Option<Value> {
    let found = regex.find(frontmatter)?;
    let items = group(frontmatter, &found, 1)?
        .split(',')
        .map(|item| js_trim(item).replace(['"', '\''], ""))
        .filter(|item| !item.is_empty())
        .map(Value::String)
        .collect();
    Some(Value::Array(items))
}

/// `name`, `description`, `version`, `variables` and `output` from the frontmatter,
/// as a JSON object holding only the fields found.
pub fn parse_skill_metadata(content: &str) -> Value {
    let mut metadata = Map::new();
    let Some(found) = FRONTMATTER.find(content) else {
        return Value::Object(metadata);
    };
    let Some(frontmatter) = group(content, &found, 1) else {
        return Value::Object(metadata);
    };
    let text = |regex: &Regex| {
        let found = regex.find(frontmatter)?;
        group(frontmatter, &found, 1).map(|value| Value::String(value.to_string()))
    };
    if let Some(value) = text(&NAME) {
        metadata.insert("name".into(), value);
    }
    if let Some(value) = text(&DESCRIPTION) {
        metadata.insert("description".into(), value);
    }
    if let Some(value) = text(&TOP_VERSION).or_else(|| text(&NESTED_VERSION)) {
        metadata.insert("version".into(), value);
    }
    if let Some(value) = list_field(frontmatter, &VARIABLES) {
        metadata.insert("variables".into(), value);
    }
    if let Some(value) = list_field(frontmatter, &OUTPUT) {
        metadata.insert("output".into(), value);
    }
    Value::Object(metadata)
}

/// First prose line of a markdown file, cut to 100 UTF-16 units with `...`.
pub fn extract_description_from_markdown(content: &str) -> Option<String> {
    let lines: Vec<&str> =
        content.split('\n').map(js_trim).filter(|line| !line.is_empty()).collect();
    let first = *lines.first()?;
    let start = usize::from(first.starts_with('#'));
    for line in &lines[start..] {
        if line.starts_with('#') || line.starts_with("---") || line.starts_with("```") {
            continue;
        }
        let units: Vec<u16> = line.encode_utf16().collect();
        if units.len() > 100 {
            // A cut through a surrogate pair becomes U+FFFD; JS would keep a lone surrogate.
            return Some(format!("{}...", String::from_utf16_lossy(&units[..97])));
        }
        return Some((*line).to_string());
    }
    if first.starts_with('#') {
        return Some(
            first.trim_start_matches('#').trim_start_matches(is_js_whitespace).to_string(),
        );
    }
    None
}

fn strip_url_prefix<'a>(url: &'a str, host: &str) -> &'a str {
    let url = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")).unwrap_or(url);
    let url = url.strip_prefix(host).and_then(|rest| rest.strip_prefix('/')).unwrap_or(url);
    url.strip_suffix('/').unwrap_or(url)
}

/// `[owner, repo, branch, path]` from a GitHub URL; `branch` defaults to `main`.
pub fn parse_github_url(url: &str) -> Option<[String; 4]> {
    let normalized = strip_url_prefix(url, "github.com");
    let segments: Vec<&str> = normalized.split('/').collect();
    if segments.len() < 2 {
        return None;
    }
    let (owner, repo) = (segments[0], segments[1]);
    let mut branch = "main";
    let mut path = String::new();
    if segments.len() > 2 {
        if segments[2] == "tree" && segments.len() > 3 {
            branch = segments[3];
            if segments.len() > 4 {
                path = segments[4..].join("/");
            }
        } else if segments[2] == "blob" && segments.len() > 3 {
            branch = segments[3];
            if segments.len() > 4 {
                path = segments[4..segments.len() - 1].join("/");
            }
        } else {
            path = segments[2..].join("/");
        }
    }
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some([owner.into(), repo.into(), branch.into(), path])
}

/// `[owner, slug]` from a ClawHub URL.
pub fn parse_clawhub_url(url: &str) -> Option<[String; 2]> {
    let normalized = strip_url_prefix(url, "clawhub.ai");
    let segments: Vec<&str> = normalized.split('/').collect();
    if segments.len() < 2 || segments[0].is_empty() || segments[1].is_empty() {
        return None;
    }
    Some([segments[0].into(), segments[1].into()])
}

/// Whether the text is a local path: absolute, `~`, relative, drive letter or UNC.
pub fn is_local_path(input: &str) -> bool {
    let mut chars = input.chars();
    let drive = matches!(
        (chars.next(), chars.next(), chars.next()),
        (Some(letter), Some(':'), Some('/' | '\\')) if letter.is_ascii_alphabetic()
    );
    drive || ["/", "~", "./", "../", "\\\\"].iter().any(|prefix| input.starts_with(prefix))
}

static GITHUB_REPO_LINK: LazyLock<Regex> =
    LazyLock::new(|| re(r#"https?://github\.com/([^/\s"'<>]+)/([^/\s"'<>.]+)"#, ""));

/// `[owner, repo]` of every GitHub repository link in a page, in order, without
/// ClawHub's own `openclaw/clawhub` footer link.
pub fn find_github_repos(html: &str) -> Vec<[String; 2]> {
    GITHUB_REPO_LINK
        .find_iter(html)
        .filter_map(|found| {
            let owner = group(html, &found, 1)?;
            let repo = group(html, &found, 2)?;
            (!(owner == "openclaw" && repo == "clawhub"))
                .then(|| [owner.to_string(), repo.to_string()])
        })
        .collect()
}
