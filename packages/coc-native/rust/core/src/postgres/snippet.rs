//! The piece of a message around a search match, with the matching words
//! marked: what SQLite's `snippet()` gives. Postgres's `ts_headline` splits
//! words in its own way and doesn't find words with accents.

use std::ops::Range;

use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

/// How a match is marked and what stands for text left out.
pub struct Marks<'a> {
    pub open: &'a str,
    pub close: &'a str,
    pub cut: &'a str,
    /// How many words to show.
    pub words: usize,
}

struct Word<'a> {
    start: usize,
    end: usize,
    text: &'a str,
}

/// The runs of letters and digits, as `coc_plain_words` splits them.
fn words(text: &str) -> Vec<Word<'_>> {
    let mut found = Vec::new();
    let mut start = None;
    for (at, character) in text.char_indices() {
        let inside = character.is_alphanumeric() || (start.is_some() && is_accent(character));
        match (inside, start) {
            (true, None) => start = Some(at),
            (false, Some(from)) => {
                found.push(Word { start: from, end: at, text: &text[from..at] });
                start = None;
            }
            _ => {}
        }
    }
    if let Some(from) = start {
        found.push(Word { start: from, end: text.len(), text: &text[from..] });
    }
    found
}

fn is_accent(character: char) -> bool {
    matches!(character, '\u{300}'..='\u{36f}') && is_combining_mark(character)
}

fn plain(word: &str) -> String {
    word.nfkd().filter(|character| !is_accent(*character)).flat_map(char::to_lowercase).collect()
}

/// `query` is what `sanitize_fts_query` wrote: phrases in quotes.
pub fn snippet(content: &str, query: &str, marks: &Marks<'_>) -> String {
    let parts: Vec<&str> = query.split('"').collect();
    let phrases: Vec<(Vec<String>, bool)> = parts
        .chunks(2)
        .filter_map(|pair| pair.get(1))
        .enumerate()
        .map(|(index, phrase)| {
            let prefix = parts.get(index * 2 + 2).is_some_and(|part| part.starts_with('*'));
            (words(phrase).iter().map(|word| plain(word.text)).collect(), prefix)
        })
        .filter(|(phrase, _): &(Vec<String>, bool)| !phrase.is_empty())
        .collect();
    let found = words(content);
    let plain_words: Vec<String> = found.iter().map(|word| plain(word.text)).collect();
    let mut matches: Vec<Range<usize>> = Vec::new();
    for at in 0..plain_words.len() {
        for (phrase, _) in phrases.iter().filter(|(phrase, prefix)| {
            let Some(candidate) = plain_words.get(at..at + phrase.len()) else { return false };
            let last = phrase.len() - 1;
            candidate[..last] == phrase[..last]
                && if *prefix {
                    candidate[last].starts_with(&phrase[last])
                } else {
                    candidate[last] == phrase[last]
                }
        }) {
            let end = at + phrase.len();
            // Matches that share a word get one mark; neighbours one each.
            match matches.last_mut().filter(|before| at < before.end) {
                Some(before) => before.end = before.end.max(end),
                None => matches.push(at..end),
            }
        }
    }
    let first = matches.first().map_or(0, |matched| matched.start);
    let last = found.len().min(marks.words);
    // From the start when the match is in there, else with the match a
    // quarter of the way in.
    let from = if first < last {
        0
    } else {
        first.saturating_sub(marks.words / 4).min(found.len() - last)
    };
    let to = (from + marks.words).min(found.len());
    let mut out = String::new();
    let mut at = 0;
    if from > 0 {
        at = found[from].start;
        out.push_str(marks.cut);
    }
    for matched in &matches {
        let (start, end) = (matched.start.max(from), matched.end.min(to));
        if start >= end {
            continue;
        }
        out.push_str(&content[at..found[start].start]);
        out.push_str(marks.open);
        out.push_str(&content[found[start].start..found[end - 1].end]);
        out.push_str(marks.close);
        at = found[end - 1].end;
    }
    if to < found.len() {
        out.push_str(&content[at..found[to - 1].end.max(at)]);
        out.push_str(marks.cut);
    } else {
        out.push_str(&content[at..]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn marked(content: &str, query: &str, words: usize) -> String {
        snippet(content, query, &Marks { open: "<", close: ">", cut: "…", words })
    }

    #[test]
    fn marks_words_whatever_their_case_and_accents() {
        assert_eq!(
            marked("The CAFÉ, a cafe\u{301}!", "\"café\"", 8),
            "The <CAFÉ>, a <cafe\u{301}>!"
        );
        assert_eq!(marked("one two", "\"two\" \"one\"", 8), "<one> <two>");
        assert_eq!(marked("red fox, fox red", "\"fox red\"", 8), "red fox, <fox red>");
        assert_eq!(marked("diagnostic diagnose", "\"diagnos\"*", 8), "<diagnostic> <diagnose>");
        assert_eq!(marked("node.javascript", "\"node.js\"*", 8), "<node.javascript>");
    }

    #[test]
    fn cuts_a_long_text_around_the_match() {
        let text = "a b c d e f g h i j k l";
        assert_eq!(marked(text, "\"b\"", 4), "a <b> c d…");
        assert_eq!(marked(text, "\"h\"", 4), "…g <h> i j…");
        assert_eq!(marked(text, "\"l\"", 4), "…i j k <l>");
        assert_eq!(marked("", "\"l\"", 4), "");
    }
}
