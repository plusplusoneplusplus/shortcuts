use crate::transcripts::js_trim;
use regress::Regex;

fn re(source: &str) -> Regex {
    Regex::new(source).expect("Markdown patterns are valid JavaScript regexes")
}

fn normalized(content: &str) -> String {
    content.replace("\r\n", "\n").replace('\r', "\n")
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct CodeBlock {
    pub language: String,
    pub start_line: u32,
    pub end_line: u32,
    pub code: String,
    pub id: String,
    pub is_mermaid: bool,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ParsedTable {
    pub start_line: u32,
    pub end_line: u32,
    pub headers: Vec<String>,
    #[cfg_attr(feature = "napi", napi(ts_type = "Array<'left' | 'center' | 'right'>"))]
    pub alignments: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub id: String,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ParsedTableAt {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    #[cfg_attr(feature = "napi", napi(ts_type = "Array<'left' | 'center' | 'right'>"))]
    pub alignments: Vec<String>,
    pub end_index: u32,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct MarkdownLink {
    pub text: String,
    pub url: String,
    pub start: u32,
    pub end: u32,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct MarkdownImage {
    pub alt: String,
    pub url: String,
    pub start: u32,
    pub end: u32,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct InlineCode {
    pub code: String,
    pub start: u32,
    pub end: u32,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct EmphasisSpan {
    pub text: String,
    pub start: u32,
    pub end: u32,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct MarkdownEmphasis {
    pub bold: Vec<EmphasisSpan>,
    pub italic: Vec<EmphasisSpan>,
    pub strikethrough: Vec<EmphasisSpan>,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct TaskListItem {
    pub is_task: bool,
    pub checked: bool,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct CodeFenceStart {
    pub is_fence: bool,
    pub language: String,
}

pub fn parse_code_blocks(content: &str) -> Vec<CodeBlock> {
    let text = normalized(content);
    let opening = re(r"^[ \t]*(`{3,})([^\s`]*)?\s*$");
    let closing = re(r"^[ \t]*(`{3,})\s*$");
    let mut current: Option<(usize, usize, String)> = None;
    let mut code = Vec::new();
    let mut blocks = Vec::new();
    for (i, line) in text.split('\n').enumerate() {
        if current.is_none() {
            if let Some(found) = opening.find(line) {
                let language = found
                    .group(2)
                    .map(|range| &line[range])
                    .filter(|lang| !lang.is_empty())
                    .unwrap_or("plaintext");
                current = Some((i + 1, found.group(1).unwrap().len(), language.into()));
                code.clear();
            }
        } else if closing
            .find(line)
            .is_some_and(|found| found.group(1).unwrap().len() >= current.as_ref().unwrap().1)
        {
            let (start, _, language) = current.take().unwrap();
            blocks.push(CodeBlock {
                is_mermaid: language == "mermaid",
                language,
                start_line: start as u32,
                end_line: (i + 1) as u32,
                code: code.join("\n"),
                id: format!("codeblock-{start}"),
            });
        } else {
            code.push(line);
        }
    }
    blocks
}

pub fn has_mermaid_blocks(content: &str) -> bool {
    re(r"```mermaid[\s\S]*?```").find(content).is_some()
}

pub fn heading_level(line: &str) -> u32 {
    re(r"^(#{1,6})\s+").find(line).map_or(0, |hit| hit.group(1).unwrap().len() as u32)
}

pub fn test_line(line: &str, kind: &str) -> bool {
    let pattern = match kind {
        "blockquote" => r"^>\s*",
        "unordered-list" => r"^\s*[-*+]\s+",
        "ordered-list" => r"^\s*\d+\.\s+",
        "horizontal-rule" => r"^(---+|\*\*\*+|___+)\s*$",
        "code-fence-end" => r"^[ \t]*```\s*$",
        "table-separator" => r"^\|?[\s\-:|]+\|[\s\-:|]*$",
        "external-image" => r"^[hH][tT][tT][pP][sS]?://",
        "data-url" => r"^[dD][aA][tT][aA]:",
        _ => return false,
    };
    re(pattern).find(line).is_some()
}

pub fn task_list_item(line: &str) -> TaskListItem {
    let hit = re(r"^\s*[-*+]\s+\[([ xX])\]").find(line);
    TaskListItem {
        checked: hit
            .as_ref()
            .is_some_and(|hit| line[hit.group(1).unwrap()].eq_ignore_ascii_case("x")),
        is_task: hit.is_some(),
    }
}

pub fn code_fence_start(line: &str) -> CodeFenceStart {
    match re(r"^[ \t]*```(\w*)\s*$").find(line) {
        Some(hit) => CodeFenceStart {
            is_fence: true,
            language: hit
                .group(1)
                .map(|range| &line[range])
                .filter(|lang| !lang.is_empty())
                .unwrap_or("plaintext")
                .into(),
        },
        None => CodeFenceStart { is_fence: false, language: String::new() },
    }
}

pub fn line_type(line: &str, in_block: bool) -> &'static str {
    if in_block {
        return if test_line(line, "code-fence-end") { "code-fence-end" } else { "paragraph" };
    }
    if js_trim(line).is_empty() {
        return "empty";
    }
    if code_fence_start(line).is_fence {
        return "code-fence-start";
    }
    if test_line(line, "horizontal-rule") {
        return "horizontal-rule";
    }
    if heading_level(line) > 0 {
        return "heading";
    }
    if test_line(line, "blockquote") {
        return "blockquote";
    }
    if task_list_item(line).is_task {
        return "task-list";
    }
    if test_line(line, "unordered-list") {
        return "unordered-list";
    }
    if test_line(line, "ordered-list") {
        return "ordered-list";
    }
    if line.contains('|') {
        return "table-row";
    }
    "paragraph"
}

fn spans(text: &str, pattern: &str, group: usize) -> Vec<EmphasisSpan> {
    re(pattern)
        .find_iter(text)
        .map(|hit| {
            let range = hit.range();
            let value = hit.group(group).or_else(|| hit.group(group + 1)).unwrap();
            EmphasisSpan {
                text: text[value].into(),
                start: text[..range.start].encode_utf16().count() as u32,
                end: text[..range.end].encode_utf16().count() as u32,
            }
        })
        .collect()
}

pub fn emphasis(text: &str) -> MarkdownEmphasis {
    MarkdownEmphasis {
        bold: spans(text, r"(\*\*|__)([^*_]+)\1", 2),
        italic: spans(text, r"(?<!\*)\*([^*]+)\*(?!\*)|(?<!_)_([^_]+)_(?!_)", 1),
        strikethrough: spans(text, r"~~([^~]+)~~", 1),
    }
}

pub fn links(text: &str) -> Vec<MarkdownLink> {
    re(r"\[([^\]]+)\]\(([^)]+)\)")
        .find_iter(text)
        .map(|hit| MarkdownLink {
            text: text[hit.group(1).unwrap()].into(),
            url: text[hit.group(2).unwrap()].into(),
            start: text[..hit.start()].encode_utf16().count() as u32,
            end: text[..hit.end()].encode_utf16().count() as u32,
        })
        .collect()
}

pub fn inline_code(text: &str) -> Vec<InlineCode> {
    spans(text, r"`([^`]+)`", 1)
        .into_iter()
        .map(|span| InlineCode { code: span.text, start: span.start, end: span.end })
        .collect()
}

pub fn images(text: &str) -> Vec<MarkdownImage> {
    re(r"!\[([^\]]*)\]\(([^)]+)\)")
        .find_iter(text)
        .map(|hit| MarkdownImage {
            alt: text[hit.group(1).unwrap()].into(),
            url: text[hit.group(2).unwrap()].into(),
            start: text[..hit.start()].encode_utf16().count() as u32,
            end: text[..hit.end()].encode_utf16().count() as u32,
        })
        .collect()
}

pub fn table_row(line: &str) -> Vec<String> {
    let line = line.strip_prefix('|').unwrap_or(line);
    // JS `$` also matches before a final line terminator.
    let line = if let Some(hit) = re(r"\|$").find(line) {
        format!("{}{}", &line[..hit.start()], &line[hit.end()..])
    } else {
        line.into()
    };
    line.split('|').map(|cell| js_trim(cell).into()).collect()
}

pub fn alignments(line: &str) -> Vec<String> {
    table_row(line)
        .iter()
        .map(|cell| {
            if cell.starts_with(':') && cell.ends_with(':') {
                "center"
            } else if cell.ends_with(':') {
                "right"
            } else {
                "left"
            }
            .into()
        })
        .collect()
}

pub fn table_at(lines: &[String], start: usize) -> Option<ParsedTableAt> {
    let header = lines.get(start)?;
    if !header.contains('|') || !test_line(lines.get(start + 1)?, "table-separator") {
        return None;
    }
    let mut i = start + 2;
    let mut rows = Vec::new();
    while let Some(line) = lines.get(i).filter(|line| line.contains('|')) {
        rows.push(table_row(line));
        i += 1;
    }
    Some(ParsedTableAt {
        headers: table_row(header),
        rows,
        alignments: alignments(&lines[start + 1]),
        end_index: (i - 1) as u32,
    })
}

pub fn tables(content: &str) -> Vec<ParsedTable> {
    let normalized = normalized(content);
    let lines: Vec<_> = normalized.split('\n').collect();
    let mut tables = Vec::new();
    let mut i = 0;
    let separator = re(r"^\|?[\s\-:|]+\|");
    while i + 1 < lines.len() {
        if lines[i].contains('|') && separator.find(lines[i + 1]).is_some() {
            let start = i;
            let headers = table_row(lines[i]);
            let aligns = alignments(lines[i + 1]);
            i += 2;
            let mut rows = Vec::new();
            while i < lines.len() && lines[i].contains('|') {
                rows.push(table_row(lines[i]));
                i += 1;
            }
            tables.push(ParsedTable {
                start_line: (start + 1) as u32,
                end_line: (i + 1) as u32,
                headers,
                alignments: aligns,
                rows,
                id: format!("table-{}", start + 1),
            });
        } else {
            i += 1;
        }
    }
    tables
}

pub fn language_display(language: &str) -> String {
    match language.to_lowercase().as_str() {
        "js" | "javascript" => "JavaScript",
        "ts" | "typescript" => "TypeScript",
        "py" | "python" => "Python",
        "rb" | "ruby" => "Ruby",
        "java" => "Java",
        "cs" | "csharp" => "C#",
        "cpp" => "C++",
        "c" => "C",
        "go" => "Go",
        "rust" | "rs" => "Rust",
        "swift" => "Swift",
        "kotlin" | "kt" => "Kotlin",
        "php" => "PHP",
        "sql" => "SQL",
        "html" => "HTML",
        "css" => "CSS",
        "scss" => "SCSS",
        "sass" => "Sass",
        "less" => "Less",
        "json" => "JSON",
        "yaml" | "yml" => "YAML",
        "xml" => "XML",
        "md" | "markdown" => "Markdown",
        "bash" => "Bash",
        "sh" | "shell" => "Shell",
        "powershell" | "ps1" => "PowerShell",
        "dockerfile" | "docker" => "Dockerfile",
        "plaintext" | "text" => "Plain Text",
        "mermaid" => "Mermaid Diagram",
        _ => return language.to_uppercase(),
    }
    .into()
}
