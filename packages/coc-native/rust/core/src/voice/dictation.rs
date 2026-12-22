//! Dictation fixes without AI (`dictation_ai` adds the AI pass): cheap,
//! general rules that clean up what the speech engine heard.
//!
//! - Terms: names and code-like words pulled from the text around the
//!   dictation (the chat so far, the draft). They go into whisper's prompt as
//!   a glossary and fix split or mis-cased words ("get hub" -> "GitHub").
//! - Learned fixes: when the user edits a dictated word before sending, the
//!   heard -> meant pair is counted; from the second time on it is applied.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regress::Regex;
use serde_json::Value;

use super::js;

/// At most this many terms are kept from the context.
pub const MAX_DICTATION_TERMS: usize = 60;
/// A learned fix is applied once the user made it this many times.
pub const LEARNED_FIX_MIN_COUNT: f64 = 2.0;
/// At most this many learned pairs are kept (least used dropped first).
const MAX_LEARNED_FIXES: usize = 500;
/// Longest heard or meant run, in words, that counts as one fix.
const MAX_FIX_WORDS: usize = 3;

static WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| js::regex(r"[\p{L}\p{N}][\p{L}\p{N}'’._-]*[\p{L}\p{N}]|[\p{L}\p{N}]", "gu"));
static URL_RE: LazyLock<Regex> = LazyLock::new(|| js::regex(r"\b[a-z][a-z0-9+.-]*:\/\/\S+", "gi"));
static TRAILING_JOINERS: LazyLock<Regex> = LazyLock::new(|| js::regex(r"[._-]+$", ""));
static LOWER_UPPER: LazyLock<Regex> = LazyLock::new(|| js::regex(r"[\p{Ll}][\p{Lu}]", "u"));
static JOINED: LazyLock<Regex> =
    LazyLock::new(|| js::regex(r"^[\p{L}\p{N}]+([-_.][\p{L}\p{N}]+)+$", "u"));
static LETTER: LazyLock<Regex> = LazyLock::new(|| js::regex(r"\p{L}", "u"));
static NUMBER: LazyLock<Regex> = LazyLock::new(|| js::regex(r"\p{N}", "u"));
static CAPITALISED: LazyLock<Regex> = LazyLock::new(|| js::regex(r"^\p{Lu}\p{Ll}+$", "u"));
static NAME_BEFORE: LazyLock<Regex> = LazyLock::new(|| js::regex(r"[\p{L}\p{N},;:)]\s+$", "u"));
static TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| js::regex(r"[\p{L}\p{N}']+", "gu"));
static BARE_EDGES: LazyLock<Regex> =
    LazyLock::new(|| js::regex(r"^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$", "gu"));
static NOT_LETTER_OR_NUMBER: LazyLock<Regex> = LazyLock::new(|| js::regex(r"[^\p{L}\p{N}]", "gu"));

/// A word that speech engines tend to get wrong: mixed case inside (GitHub,
/// iOS), joined by - _ . (coc-ios, voice_ops, README.md), or letters with
/// digits (v3, gpt4).
pub fn is_code_like_term(word: &str) -> bool {
    if js::len16(word) < 3 {
        return false;
    }
    if js::test(&LOWER_UPPER, word) {
        return true;
    }
    if js::test(&JOINED, word) && js::test(&LETTER, word) {
        return true;
    }
    js::test(&LETTER, word) && js::test(&NUMBER, word)
}

/// The (at most) three UTF-16 units before byte offset `index`, never half a
/// surrogate pair (a lone half matches none of the classes tested on it).
fn three_units_before(text: &str, index: usize) -> &str {
    let mut start = index;
    let mut units = 0;
    for c in text[..index].chars().rev() {
        let n = c.len_utf16();
        if units + n > 3 {
            break;
        }
        units += n;
        start -= c.len_utf8();
    }
    &text[start..index]
}

/// A capitalised word in the middle of a sentence: a name (Yiheng, Kubernetes).
fn is_name_at(text: &str, index: usize, word: &str) -> bool {
    if js::len16(word) < 3 || !js::test(&CAPITALISED, word) {
        return false;
    }
    js::test(&NAME_BEFORE, three_units_before(text, index))
}

struct TermEntry {
    count: usize,
    first: usize,
    forms: Vec<(String, usize)>,
}

/// Names and code-like words in `context`, most frequent first. Trailing
/// punctuation is dropped; the casing seen most often wins.
pub fn extract_dictation_terms(context: &str, max: usize) -> Vec<String> {
    let text = js::replace_all_with(&URL_RE, context, |_| " ".to_owned());
    let mut seen: HashMap<String, TermEntry> = HashMap::new();
    let mut order = 0;
    for m in WORD_RE.find_iter(&text) {
        let word =
            js::replace_first_with(&TRAILING_JOINERS, js::matched(&m, &text), |_| String::new());
        if !is_code_like_term(&word) && !is_name_at(&text, m.start(), &word) {
            continue;
        }
        if word.starts_with(|c: char| c.is_ascii_digit()) {
            continue;
        }
        let key = word.to_lowercase();
        let entry = seen.entry(key).or_insert_with(|| {
            order += 1;
            TermEntry { count: 0, first: order - 1, forms: Vec::new() }
        });
        entry.count += 1;
        match entry.forms.iter_mut().find(|(form, _)| *form == word) {
            Some((_, n)) => *n += 1,
            None => entry.forms.push((word, 1)),
        }
    }
    let mut entries: Vec<TermEntry> = seen.into_values().collect();
    entries.sort_by(|a, b| b.count.cmp(&a.count).then(a.first.cmp(&b.first)));
    entries
        .into_iter()
        .take(max)
        .map(|mut e| {
            // Stable: the form seen first wins a tie, as `Map` order did.
            e.forms.sort_by_key(|f| std::cmp::Reverse(f.1));
            e.forms.swap_remove(0).0
        })
        .collect()
}

static SILENT_GH: LazyLock<Regex> = LazyLock::new(|| js::regex("gh(?=t|$)", "g"));
static SOFT_C: LazyLock<Regex> = LazyLock::new(|| js::regex("c(?=[eiy])", "g"));
static REPEAT: LazyLock<Regex> = LazyLock::new(|| js::regex(r"(.)\1+", "g"));

/// A rough sound-alike key: "get hub" and "GitHub" both give "gtb".
pub fn phonetic_key(text: &str) -> String {
    let mut s: String = text
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        .collect();
    if s.is_empty() {
        return String::new();
    }
    // Silent letters: "write" sounds like "right", "know" like "no".
    if let Some(rest) = s.strip_prefix("wr") {
        s = format!("r{rest}");
    }
    if let Some(rest) = s.strip_prefix("kn") {
        s = format!("n{rest}");
    }
    s = js::replace_all_with(&SILENT_GH, &s, |_| String::new());
    s = s.replace("ph", "f").replace("ck", "k").replace("qu", "kw").replace('x', "ks");
    s = js::replace_all_with(&SOFT_C, &s, |_| "s".to_owned());
    s = s
        .replace(['c', 'q'], "k")
        .replace('z', "s")
        .replace("dg", "j")
        .replace("tch", "ch")
        .replace("wh", "w");
    // `s[0]` of an empty string is `undefined`, which the concatenation spells out.
    let (first, rest) = match s.chars().next() {
        Some(c) => (c.to_string(), &s[c.len_utf8()..]),
        None => ("undefined".to_owned(), ""),
    };
    let rest: String = rest.chars().filter(|c| !"aeiouyhw".contains(*c)).collect();
    let joined = first + &rest;
    js::replace_all_with(&REPEAT, &joined, |m| {
        js::group(m, 1, &joined).unwrap_or_default().to_owned()
    })
}

/// A heard -> meant pair the user corrected.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LearnedFix {
    pub heard: String,
    pub meant: String,
}

/// `[.*+?^${}()|[\]\\]` escaped, as the TypeScript `escapeRegExp` did.
fn escape_reg_exp(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if ".*+?^${}()|[]\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Whole words only: not inside another word or identifier (flags `giu`).
pub fn word_pattern(phrase: &str) -> Regex {
    let body: Vec<String> = js::split_words(phrase).into_iter().map(escape_reg_exp).collect();
    js::regex(
        &format!(r"(?<![\p{{L}}\p{{N}}_-]){}(?![\p{{L}}\p{{N}}_-])", body.join(r"\s+")),
        "giu",
    )
}

fn letters16(word: &str) -> i64 {
    js::len16(&js::replace_all_with(&NOT_LETTER_OR_NUMBER, word, |_| String::new())) as i64
}

/// Apply learned fixes, then fix code-like terms the engine split into words
/// or cased differently. Nothing else is touched.
pub fn apply_dictation_fixes(text: &str, terms: &[String], fixes: &[LearnedFix]) -> String {
    let mut out = text.to_owned();
    for fix in fixes {
        if js::trim(&fix.heard).is_empty() || js::trim(&fix.meant).is_empty() {
            continue;
        }
        let re = word_pattern(&fix.heard);
        let src = out.clone();
        out = js::replace_all_with(&re, &src, |m| {
            js::expand_replacement(&fix.meant, &src, m.start(), m.end())
        });
    }
    let terms: Vec<&String> = terms.iter().filter(|t| is_code_like_term(t)).collect();
    if terms.is_empty() {
        return out;
    }
    // A term spelled with other case ("github" -> "GitHub").
    for term in &terms {
        out = js::replace_all_with(&word_pattern(term), &out, |_| (*term).clone());
    }
    // A term heard as two or three words ("get hub" -> "GitHub").
    let mut by_key: Vec<(String, &String)> = Vec::new();
    for term in &terms {
        let key = phonetic_key(term);
        if js::len16(&key) >= 3 && letters16(term) >= 5 && !by_key.iter().any(|(k, _)| *k == key) {
            by_key.push((key, term));
        }
    }
    if by_key.is_empty() {
        return out;
    }
    let tokens: Vec<(usize, usize)> =
        TOKEN_RE.find_iter(&out).map(|m| (m.start(), m.end())).collect();
    let mut edits: Vec<(usize, usize, &String)> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        for n in 2..=MAX_FIX_WORDS {
            if i + n > tokens.len() {
                continue;
            }
            let run = &tokens[i..i + n];
            // Only words separated by plain spaces, never across punctuation.
            if run.windows(2).any(|w| {
                let gap = &out[w[0].1..w[1].0];
                gap.is_empty() || gap.chars().any(|c| c != ' ')
            }) {
                continue;
            }
            let joined: String = run.iter().map(|(s, e)| &out[*s..*e]).collect();
            let key = phonetic_key(&joined);
            let Some((_, term)) = by_key.iter().find(|(k, _)| *k == key) else { continue };
            // Sounds alike and about as long: "get hub" is GitHub, "the type script" is not TypeScript.
            if (letters16(&joined) - letters16(term)).abs() > 2 {
                continue;
            }
            edits.push((run[0].0, run[n - 1].1, term));
            i += n - 1;
            break;
        }
        i += 1;
    }
    for (start, end, term) in edits.into_iter().rev() {
        out = format!("{}{}{}", &out[..start], term, &out[end..]);
    }
    out
}

/// A word without the punctuation around it.
fn bare(word: &str) -> String {
    js::replace_all_with(&BARE_EDGES, word, |_| String::new())
}

/// Word runs the user changed between what was dictated and what was sent:
/// each a replacement of 1-3 words by 1-3 words. Nothing when most of the
/// text was rewritten, since that is a new message, not a fix.
pub fn diff_dictation_fixes(dictated: &str, sent: &str) -> Vec<LearnedFix> {
    let a: Vec<&str> = js::split_words(dictated).into_iter().filter(|w| !w.is_empty()).collect();
    let b: Vec<&str> = js::split_words(sent).into_iter().filter(|w| !w.is_empty()).collect();
    if a.is_empty() || b.is_empty() {
        return Vec::new();
    }
    let an: Vec<String> = a.iter().map(|w| bare(w)).collect();
    let bn: Vec<String> = b.iter().map(|w| bare(w)).collect();
    // Longest common subsequence on bare words (case counts: github -> GitHub is a fix).
    let mut dp = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for i in (0..a.len()).rev() {
        for j in (0..b.len()).rev() {
            dp[i][j] =
                if an[i] == bn[j] { dp[i + 1][j + 1] + 1 } else { dp[i + 1][j].max(dp[i][j + 1]) };
        }
    }
    if (dp[0][0] as f64) < a.len() as f64 / 2.0 {
        return Vec::new();
    }
    let mut fixes = Vec::new();
    let (mut i, mut j) = (0, 0);
    let same = |i: usize, j: usize| i < a.len() && j < b.len() && an[i] == bn[j];
    while i < a.len() || j < b.len() {
        if same(i, j) {
            i += 1;
            j += 1;
            continue;
        }
        let (si, sj) = (i, j);
        while (i < a.len() || j < b.len()) && !same(i, j) {
            if j >= b.len() || (i < a.len() && dp[i + 1][j] >= dp[i][j + 1]) {
                i += 1;
            } else {
                j += 1;
            }
        }
        let join = |words: &[String]| {
            words.iter().filter(|w| !w.is_empty()).cloned().collect::<Vec<_>>().join(" ")
        };
        let heard = join(&an[si..i]);
        let meant = join(&bn[sj..j]);
        if heard.is_empty() || meant.is_empty() || heard == meant {
            continue;
        }
        if heard.split(' ').count() > MAX_FIX_WORDS || meant.split(' ').count() > MAX_FIX_WORDS {
            continue;
        }
        // A case-only change counts for code-like words (GitHub), not sentence starts (The -> the).
        if heard.to_lowercase() == meant.to_lowercase() && !meant.split(' ').any(is_code_like_term)
        {
            continue;
        }
        fixes.push(LearnedFix { heard, meant });
    }
    fixes
}

/// Whisper's prompt: a short glossary of the terms, then the text before the clip.
pub fn whisper_prompt_with_terms(terms: &[String], prompt: Option<&str>) -> Option<String> {
    let glossary =
        if terms.is_empty() { String::new() } else { format!("Glossary: {}.", terms.join(", ")) };
    let parts: Vec<&str> =
        [glossary.as_str(), prompt.unwrap_or("")].into_iter().filter(|p| !p.is_empty()).collect();
    let joined = parts.join(" ");
    (!joined.is_empty()).then_some(joined)
}

/// A stored pair with its use count. Numbers that are not numbers in the
/// file are NaN, which never reaches the minimum count.
#[derive(Clone, Debug)]
struct StoredFix {
    heard: String,
    meant: String,
    count: f64,
    last_used: f64,
}

/// A number as `JSON.stringify` writes it (integers without `.0`, NaN as null).
fn js_number(n: f64) -> Value {
    if !n.is_finite() {
        Value::Null
    } else if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

/// Learned fixes on this machine, in `<dataDir>/voice/dictation-fixes.json`.
pub struct DictationFixStore {
    file: PathBuf,
    cache: Option<Vec<StoredFix>>,
}

impl DictationFixStore {
    pub fn new(file: impl Into<PathBuf>) -> Self {
        Self { file: file.into(), cache: None }
    }

    pub fn for_data_dir(data_dir: &Path) -> Self {
        Self::new(data_dir.join("voice").join("dictation-fixes.json"))
    }

    fn load(&mut self) -> &mut Vec<StoredFix> {
        if self.cache.is_none() {
            let parsed = fs::read_to_string(&self.file)
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
            let fixes = match parsed.as_ref().and_then(|v| v.get("fixes")) {
                Some(Value::Array(items)) => items
                    .iter()
                    .filter_map(|f| {
                        let heard = f.get("heard")?.as_str()?.to_owned();
                        let meant = f.get("meant")?.as_str()?.to_owned();
                        let num =
                            |key: &str| f.get(key).and_then(Value::as_f64).unwrap_or(f64::NAN);
                        Some(StoredFix {
                            heard,
                            meant,
                            count: num("count"),
                            last_used: num("lastUsed"),
                        })
                    })
                    .collect(),
                _ => Vec::new(),
            };
            self.cache = Some(fixes);
        }
        self.cache.as_mut().expect("loaded")
    }

    /// Fixes made often enough to apply, longest heard phrase first.
    pub fn active(&mut self) -> Vec<LearnedFix> {
        let mut active: Vec<&StoredFix> =
            self.load().iter().filter(|f| f.count >= LEARNED_FIX_MIN_COUNT).collect();
        active.sort_by_key(|f| std::cmp::Reverse(js::len16(&f.heard)));
        active
            .into_iter()
            .map(|f| LearnedFix { heard: f.heard.clone(), meant: f.meant.clone() })
            .collect()
    }

    /// Count the fixes between what was dictated and what was sent, at time
    /// `now` (ms); returns them. Fails only when the file cannot be written.
    pub fn record(
        &mut self,
        dictated: &str,
        sent: &str,
        now: f64,
    ) -> std::io::Result<Vec<LearnedFix>> {
        let found = diff_dictation_fixes(dictated, sent);
        if found.is_empty() {
            return Ok(found);
        }
        let fixes = self.load();
        for fix in &found {
            let heard = fix.heard.to_lowercase();
            match fixes.iter_mut().find(|f| f.heard.to_lowercase() == heard && f.meant == fix.meant)
            {
                Some(existing) => {
                    existing.count += 1.0;
                    existing.last_used = now;
                }
                None => fixes.push(StoredFix {
                    heard: fix.heard.clone(),
                    meant: fix.meant.clone(),
                    count: 1.0,
                    last_used: now,
                }),
            }
        }
        // `b.lastUsed - a.lastUsed`: a NaN difference compares as equal.
        fixes.sort_by(|a, b| {
            let d = b.last_used - a.last_used;
            if d > 0.0 {
                std::cmp::Ordering::Greater
            } else if d < 0.0 {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        });
        fixes.truncate(MAX_LEARNED_FIXES);
        // `JSON.stringify({ fixes }, null, 2)`, keys in the order the TypeScript wrote them.
        let str_json = |v: &str| serde_json::to_string(v).expect("string encodes");
        let items: Vec<String> = fixes
            .iter()
            .map(|f| {
                format!(
                    "    {{\n      \"heard\": {},\n      \"meant\": {},\n      \"count\": {},\n      \"lastUsed\": {}\n    }}",
                    str_json(&f.heard),
                    str_json(&f.meant),
                    js_number(f.count),
                    js_number(f.last_used)
                )
            })
            .collect();
        let text = if items.is_empty() {
            "{\n  \"fixes\": []\n}".to_owned()
        } else {
            format!("{{\n  \"fixes\": [\n{}\n  ]\n}}", items.join(",\n"))
        };
        if let Some(dir) = self.file.parent() {
            fs::create_dir_all(dir)?;
        }
        fs::write(&self.file, text)?;
        Ok(found)
    }
}
