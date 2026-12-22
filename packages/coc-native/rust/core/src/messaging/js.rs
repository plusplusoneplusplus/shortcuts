//! JavaScript string and `RegExp` operations over UTF-16 text.

use regress::{Match, Regex};

use crate::connector::js::is_js_whitespace;

/// Text as JavaScript indexes it.
pub(super) type Units = Vec<u16>;

pub(super) fn units(text: &str) -> Units {
    text.encode_utf16().collect()
}

pub(super) fn string(text: &[u16]) -> String {
    String::from_utf16_lossy(text)
}

/// A `RegExp`; matches run over UTF-16 code units, or code points with `u`.
pub(super) struct Re {
    regex: Regex,
    unicode: bool,
}

impl Re {
    pub(super) fn new(source: &str, flags: &str) -> Re {
        Re {
            regex: Regex::with_flags(source, flags).expect("a valid pattern"),
            unicode: flags.contains('u'),
        }
    }

    /// `re.exec(text)` with `lastIndex = start`.
    pub(super) fn exec_from(&self, text: &[u16], start: usize) -> Option<Match> {
        if start > text.len() {
            return None;
        }
        if self.unicode {
            self.regex.find_from_utf16(text, start).next()
        } else {
            self.regex.find_from_ucs2(text, start).next()
        }
    }

    pub(super) fn exec(&self, text: &[u16]) -> Option<Match> {
        self.exec_from(text, 0)
    }

    pub(super) fn test(&self, text: &[u16]) -> bool {
        self.exec(text).is_some()
    }

    /// `text.replace(re, …)` with a `g` flag; `write` appends each replacement.
    pub(super) fn replace_all(
        &self,
        text: &[u16],
        mut write: impl FnMut(&Match, &mut Units),
    ) -> Units {
        let mut out = Units::with_capacity(text.len());
        let mut copied = 0;
        let mut next = 0;
        while let Some(found) = self.exec_from(text, next) {
            out.extend_from_slice(&text[copied..found.start()]);
            write(&found, &mut out);
            copied = found.end();
            next = if found.end() == found.start() { found.end() + 1 } else { found.end() };
        }
        out.extend_from_slice(&text[copied..]);
        out
    }

    /// `text.replace(re, '$1')` with a `g` flag.
    pub(super) fn replace_with_first_group(&self, text: &[u16]) -> Units {
        self.replace_all(text, |found, out| {
            if let Some(range) = found.group(1) {
                out.extend_from_slice(&text[range]);
            }
        })
    }

    /// `text.replace(re, '')` without a `g` flag.
    pub(super) fn strip(&self, text: &[u16]) -> Units {
        match self.exec(text) {
            Some(found) => [&text[..found.start()], &text[found.end()..]].concat(),
            None => text.to_vec(),
        }
    }
}

/// Group `n` of `found`, or empty text when it took no part in the match.
pub(super) fn group<'t>(text: &'t [u16], found: &Match, n: usize) -> &'t [u16] {
    found.group(n).map_or(&[], |range| &text[range])
}

fn is_space(unit: u16) -> bool {
    char::from_u32(u32::from(unit)).is_some_and(is_js_whitespace)
}

pub(super) fn trim_end(text: &[u16]) -> &[u16] {
    let end = text.iter().rposition(|&u| !is_space(u)).map_or(0, |i| i + 1);
    &text[..end]
}

pub(super) fn trim(text: &[u16]) -> &[u16] {
    let text = trim_end(text);
    let start = text.iter().position(|&u| !is_space(u)).unwrap_or(text.len());
    &text[start..]
}

/// `text.slice(start)`; a negative start counts from the end.
pub(super) fn slice_from(text: &[u16], start: i64) -> &[u16] {
    let length = text.len() as i64;
    let start = if start < 0 { (length + start).max(0) } else { start.min(length) };
    &text[start as usize..]
}

/// `text.slice(0, end)` for a non-negative `end`.
pub(super) fn slice_to(text: &[u16], end: usize) -> &[u16] {
    &text[..end.min(text.len())]
}

/// `text.indexOf(needle, from)`.
pub(super) fn index_of(text: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() {
        return Some(from.min(text.len()));
    }
    let tail = text.get(from..)?;
    tail.windows(needle.len()).position(|w| w == needle).map(|i| i + from)
}

/// Text up to the first `\n`.
pub(super) fn first_line(text: &[u16]) -> &[u16] {
    let end = text.iter().position(|&u| u == NL).unwrap_or(text.len());
    &text[..end]
}

pub(super) const NL: u16 = b'\n' as u16;

/// Number of code points, as `[...text].length` counts them.
pub(super) fn code_points(text: &[u16]) -> usize {
    char::decode_utf16(text.iter().copied()).count()
}
