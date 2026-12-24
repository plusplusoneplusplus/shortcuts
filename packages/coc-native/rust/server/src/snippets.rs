//! Plain-text search excerpts with highlight ranges counted in Unicode code
//! points, as `ChatSearchResult` carries them: coc-api's `src/search.ts`.

use std::sync::LazyLock;

use coc_api::v1::TextRange;
use coc_native_core::schedules::js_trim;
use regress::Regex;

/// Code points shown on each side of the first match.
const RADIUS: usize = 60;

/// What a reader does not see of markdown, and what is left in its place.
static MARKUP: LazyLock<[(Regex, &str); 5]> = LazyLock::new(|| {
    let pattern = |text, flags| Regex::with_flags(text, flags).expect("a pattern");
    [
        (pattern(r"```[^\n]*\n?", ""), ""),
        (pattern(r"!?\[([^\]]*)\]\([^)]*\)", ""), "$1"),
        (pattern(r"^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)", "m"), ""),
        (pattern(r"(\*\*|__|~~|`)", ""), ""),
        (pattern(r"(^|[\s(])[*_](?=\S)([^*_\n]*\S)[*_](?=[\s).,;:!?]|$)", ""), "$1$2"),
    ]
});
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").expect("a pattern"));

#[derive(Debug, Default, PartialEq)]
pub struct Snippet {
    pub text: String,
    pub highlights: Vec<TextRange>,
}

fn range(start: usize, length: usize) -> TextRange {
    TextRange { start: start as i32, length: length as i32 }
}

/// Markdown as the plain text a reader sees.
fn plain_text(markdown: &str) -> String {
    MARKUP.iter().fold(markdown.to_owned(), |text, (markup, left)| markup.replace_all(&text, left))
}

/// Text marked with `<mark>…</mark>` (SQLite's FTS5 snippets) as plain text
/// and ranges.
pub fn from_marked(marked: &str) -> Snippet {
    let mut snippet = Snippet::default();
    let mut length = 0;
    for (index, piece) in marked.replace("</mark>", "<mark>").split("<mark>").enumerate() {
        let piece = plain_text(piece);
        let added = piece.chars().count();
        if index % 2 == 1 && added > 0 {
            snippet.highlights.push(range(length, added));
        }
        length += added;
        snippet.text.push_str(&piece);
    }
    snippet
}

/// An excerpt of `text` around the first match of `query`, ignoring case,
/// with every match in it highlighted; `None` when it has none.
pub fn around(text: &str, query: &str) -> Option<Snippet> {
    around_within(text, query, RADIUS)
}

/// Where `query` is in a whole line, ignoring case.
pub fn ranges(text: &str, query: &str) -> Vec<TextRange> {
    around_within(text, query, 10_000).unwrap_or_default().highlights
}

fn around_within(text: &str, query: &str, radius: usize) -> Option<Snippet> {
    let needle: Vec<String> =
        js_trim(query).to_lowercase().chars().map(|c| c.to_string()).collect();
    if needle.is_empty() {
        return None;
    }
    let text = SPACES.replace_all(&plain_text(text), " ");
    let chars: Vec<char> = js_trim(&text).chars().collect();
    let lower: Vec<String> = chars.iter().map(|c| c.to_lowercase().collect()).collect();
    let find = |from: usize| {
        let found = lower.get(from..)?.windows(needle.len()).position(|at| at == needle)?;
        Some(from + found)
    };
    let first = find(0)?;
    let start = first.saturating_sub(radius);
    let end = chars.len().min(first + needle.len() + radius);
    let cut = |cut: bool| if cut { "…" } else { "" };
    let shown: String = chars[start..end].iter().collect();
    let mut highlights = Vec::new();
    let mut next = Some(first);
    while let Some(at) = next.filter(|at| at + needle.len() <= end) {
        highlights.push(range(at - start + usize::from(start > 0), needle.len()));
        next = find(at + needle.len());
    }
    Some(Snippet {
        text: format!("{}{shown}{}", cut(start > 0), cut(end < chars.len())),
        highlights,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ranges(snippet: &Snippet) -> Vec<(i32, i32)> {
        snippet.highlights.iter().map(|range| (range.start, range.length)).collect()
    }

    #[test]
    fn markdown_reads_as_plain_text() {
        let markdown = "# Title\n- [x] a **bold** `x`\n> see [the *docs*](http://x) (_now_)\n```rust\nlet a\n```";
        assert_eq!(plain_text(markdown), "Title\na bold x\nsee the docs (now)\nlet a\n");
        assert_eq!(plain_text("snake_case_name 2*3*4"), "snake_case_name 2*3*4");
    }

    #[test]
    fn marks_become_ranges_in_code_points() {
        let snippet = from_marked("…😀 the <mark>**Fix**</mark> and <mark></mark><mark>fix</mark>");
        assert_eq!(snippet.text, "…😀 the Fix and fix");
        assert_eq!(ranges(&snippet), [(7, 3), (15, 3)]);
    }

    #[test]
    fn an_excerpt_shows_every_match_it_has_room_for() {
        assert_eq!(around("Nothing here", "x y"), None);
        assert_eq!(around("anything", "  "), None);
        let whole = around(" Fix  the\nfix ", "FIX").unwrap();
        assert_eq!((whole.text.as_str(), ranges(&whole)), ("Fix the fix", vec![(0, 3), (8, 3)]));
        let long = format!("{}needle{}needle", "é".repeat(100), "-".repeat(58));
        let cut = around(&long, "Needle").unwrap();
        assert_eq!(cut.text, format!("…{}needle{}ne…", "é".repeat(60), "-".repeat(58)));
        assert_eq!(ranges(&cut), [(61, 6)]);
    }
}
