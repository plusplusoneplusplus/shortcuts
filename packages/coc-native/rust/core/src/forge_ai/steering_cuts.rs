//! Where a steered message shows inside the reply it was steered into (was
//! forge `ai/steering-cuts.ts`).
//!
//! A steering marker is stored where the message arrived, often mid-sentence
//! in text the model is still streaming. Each marker that landed mid-text
//! moves forward to the end of that text: the next non-content item, the next
//! paragraph break outside a code fence (splitting the content item there),
//! or the end of the turn. A marker already at such a boundary stays.
//!
//! Offsets are UTF-16 code units, as JavaScript's `slice` counts them.

use std::sync::LazyLock;

use regex::Regex;

/// JavaScript's `\s`: WhiteSpace plus LineTerminator.
const JS_SPACE: &str = r"\t\n\x{0B}\x{0C}\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

/// A blank line ends a paragraph: the cut goes after it and any whitespace after.
static PARAGRAPH_BREAK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"\n[ \t]*\n[{JS_SPACE}]*")).expect("paragraph break"));
static ENDS_AT_BREAK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"\n[ \t]*\n[{JS_SPACE}]*\z")).expect("break at end"));

/// What a timeline item is, as far as cutting goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CutItem<'a> {
    Steering,
    /// A content item and its text (`content ?? ''`).
    Content(&'a str),
    Other,
}

/// One item of the result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CutOut {
    /// The input item at this index, unchanged.
    Item(usize),
    /// A copy of the content item at `index` holding `content.slice(start, end)`.
    Slice { index: usize, start: usize, end: usize },
}

fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `text.match(/^[ \t]{0,3}(```|~~~)/gm).length`: fences opening a line
/// (after a start, `\n`, `\r`, U+2028 or U+2029).
fn fence_count(text: &str) -> usize {
    let bytes = text.as_bytes();
    let mut count = 0;
    let mut line_start = true;
    for (i, c) in text.char_indices() {
        if line_start {
            let indent =
                bytes[i..].iter().take(3).take_while(|b| **b == b' ' || **b == b'\t').count();
            let rest = &bytes[i + indent..];
            if rest.starts_with(b"```") || rest.starts_with(b"~~~") {
                count += 1;
            }
        }
        line_start = matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    }
    count
}

/// True when `text` (the reply so far) ends where a cut would split nothing.
fn at_boundary(text: &str) -> bool {
    text.chars().all(is_js_space)
        || (ENDS_AT_BREAK.is_match(text) && fence_count(text).is_multiple_of(2))
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `before.slice(-8)`: the last 8 UTF-16 units. Half a surrogate pair at the
/// start becomes U+FFFD, one unit like the lone half; neither is whitespace.
fn utf16_tail(text: &str, n: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let start = units.len().saturating_sub(n);
    String::from_utf16_lossy(&units[start..])
}

/// UTF-16 offset of byte offset `byte` in `text`.
fn utf16_at(text: &str, byte: usize) -> usize {
    utf16_len(&text[..byte])
}

/// Byte offset of UTF-16 offset `unit` in `text` (a char boundary here: cuts
/// fall after whitespace, which is never a surrogate).
fn byte_at(text: &str, unit: usize) -> usize {
    let mut seen = 0;
    for (i, c) in text.char_indices() {
        if seen >= unit {
            return i;
        }
        seen += c.len_utf16();
    }
    text.len()
}

/// Where in `next` (UTF-16 units) the first paragraph break outside a code
/// fence ends, given the reply text before it.
fn paragraph_cut(before: &str, next: &str) -> Option<usize> {
    // A break can straddle the seam ("...\n" + "\n..."), so look back a little.
    let tail = utf16_tail(before, 8);
    let tail_len = utf16_len(&tail);
    let joined = format!("{tail}{next}");
    for found in PARAGRAPH_BREAK.find_iter(&joined) {
        let end = utf16_at(&joined, found.end());
        if end <= tail_len {
            continue;
        }
        let cut = end - tail_len;
        let mut text = String::with_capacity(before.len() + next.len());
        text.push_str(before);
        text.push_str(&next[..byte_at(next, cut)]);
        if fence_count(&text).is_multiple_of(2) {
            return Some(cut);
        }
    }
    None
}

/// The timeline with each mid-text steering marker moved to the end of the
/// text it interrupted. Content and other items keep their order; nothing
/// is dropped.
pub fn defer_steering_cuts(timeline: &[CutItem<'_>]) -> Vec<CutOut> {
    if !timeline.contains(&CutItem::Steering) {
        return (0..timeline.len()).map(CutOut::Item).collect();
    }
    let mut out = Vec::with_capacity(timeline.len() + 2);
    let mut pending: Vec<CutOut> = Vec::new();
    let mut text = String::new();
    let mut last_was_content = false;
    for (index, item) in timeline.iter().enumerate() {
        match item {
            CutItem::Steering => {
                if pending.is_empty() && (!last_was_content || at_boundary(&text)) {
                    out.push(CutOut::Item(index));
                } else {
                    pending.push(CutOut::Item(index));
                }
            }
            CutItem::Other => {
                out.append(&mut pending);
                out.push(CutOut::Item(index));
                last_was_content = false;
            }
            CutItem::Content(content) => {
                let cut = if pending.is_empty() { None } else { paragraph_cut(&text, content) };
                match cut {
                    Some(cut) => {
                        let len = utf16_len(content);
                        if cut > 0 {
                            out.push(CutOut::Slice { index, start: 0, end: cut });
                        }
                        out.append(&mut pending);
                        if cut < len {
                            out.push(CutOut::Slice { index, start: cut, end: len });
                        }
                    }
                    None => out.push(CutOut::Item(index)),
                }
                text.push_str(content);
                last_was_content = true;
            }
        }
    }
    out.append(&mut pending);
    out
}
