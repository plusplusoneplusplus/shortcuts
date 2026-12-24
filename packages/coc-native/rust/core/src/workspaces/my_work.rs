//! My Work: the checkbox lines of the notes `Action Items.md` and
//! `Follow Ups.md`, which stay the only record of these tasks. Reading strips
//! a line's inline metadata (`@due(YYYY-MM-DD)`, `#tag`, a `[↗](url)` source
//! link) from its display text; every write is a minimal line rewrite that
//! keeps the other lines byte for byte. Lines are split on `\n` only, so a
//! CRLF file keeps its `\r` on each line.
//!
//! `## Synced <date>` headings are batch boundaries: they give the items under
//! them their `addedAt`, and in Follow Ups they are never a person.

use std::collections::HashMap;
use std::sync::LazyLock;

use regress::{Match, Regex};
use sha1::{Digest, Sha1};

use super::{join, make_dir, write_file, OpError, Outcome};
use crate::forge_skills::node_fs;
use crate::forge_skills::node_path::dirname;
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;
use crate::ralph::text::js_trim_end;

const ACTION_ITEMS: &str = "Action Items.md";
const FOLLOW_UPS: &str = "Follow Ups.md";

const DEFAULT_ACTION_ITEMS: &str = "# Action Items\n\nTrack your tasks and action items here. Use checkboxes to mark progress.\n\n- [ ] Example: Add your first action item\n";
const DEFAULT_FOLLOW_UPS: &str = "# Follow Ups\n\nTrack items you're waiting on from others, grouped by person.\n\n## Example Person\n- [ ] Waiting on reply about project timeline\n";

/// Writes the default notes and the `Weekly` folder, only when the workspace
/// has no `notes/` yet, so a note the user deleted never comes back. Answers
/// whether it did.
pub fn seed_default_notes(root: &str) -> Result<bool, OpError> {
    let notes = join(root, &["notes"]);
    if node_fs::exists(&notes) {
        return Ok(false);
    }
    make_dir(&join(&notes, &["Weekly"]))?;
    for (name, content) in [(ACTION_ITEMS, DEFAULT_ACTION_ITEMS), (FOLLOW_UPS, DEFAULT_FOLLOW_UPS)]
    {
        write_file(&join(&notes, &[name]), content.as_bytes())?;
    }
    Ok(true)
}

macro_rules! regex {
    ($name:ident, $pattern:expr, $flags:expr) => {
        static $name: LazyLock<Regex> =
            LazyLock::new(|| Regex::with_flags($pattern, $flags).expect("valid pattern"));
    };
}

regex!(CHECKBOX, r"^(\s*)- \[([ xX])\] (.*?)(\r?)$", "");
regex!(HEADING, r"^(#{1,6})\s+(.*?)\r?$", "");
regex!(ARCHIVE, r"^archive$", "i");
regex!(SPACES, r"\s+", "");
regex!(BREAKS, r"[\r\n]+", "");
regex!(DUE, r"(?:^|\s)@due\(\s*(\d{4}-\d{2}-\d{2})\s*\)(?=\s|$)", "");
regex!(TAG, r"(?:^|\s)#([A-Za-z0-9][A-Za-z0-9._/-]*)(?=\s|$)", "");
regex!(SOURCE_LINK, r"(?:^|\s)\[↗\]\(([^)\s]+)\)(?=\s|$)", "");
regex!(SYNC_HEADING, r"^synced\s+(.+)$", "i");
regex!(MONTH_DAY, r"^([a-z]{3,9})\.?\s+(\d{1,2})(?:\s*,\s*(\d{4}))?$", "i");
regex!(ISO_DATE, r"^(\d{4})-(\d{2})-(\d{2})$", "");

fn group<'t>(m: &Match, text: &'t str, index: usize) -> Option<&'t str> {
    m.group(index).map(|range| &text[range])
}

fn replace_all(re: &Regex, text: &str, with: &str) -> String {
    take_all(re, text, with, |_| {})
}

/// Replaces every match with `with`, handing each one's first group to `seen`.
fn take_all<'t>(re: &Regex, text: &'t str, with: &str, mut seen: impl FnMut(&'t str)) -> String {
    let mut out = String::new();
    let mut at = 0;
    for m in re.find_iter(text) {
        if let Some(first) = group(&m, text, 1) {
            seen(first);
        }
        out.push_str(&text[at..m.start()]);
        out.push_str(with);
        at = m.end();
    }
    out.push_str(&text[at..]);
    out
}

fn normalize_text(text: &str) -> String {
    replace_all(&SPACES, js_trim(text), " ")
}

// ---------------------------------------------------------------- metadata

/// A line's inline metadata.
#[derive(Clone, Debug, Default, PartialEq)]
struct Metadata {
    due: Option<String>,
    tags: Vec<String>,
    source_url: Option<String>,
}

impl Metadata {
    fn is_empty(&self) -> bool {
        *self == Metadata::default()
    }

    fn from_js(value: &Js) -> Metadata {
        let text = |key: &str| match value.get(key) {
            Some(Js::Str(text)) => Some(text.clone()),
            _ => None,
        };
        let tags = match value.prop("tags") {
            Js::Arr(items) => items.iter().map(Js::js_string).collect(),
            _ => Vec::new(),
        };
        Metadata { due: text("due"), tags, source_url: text("sourceUrl") }
    }

    /// The metadata as it trails a line (leading space, or nothing): due date,
    /// tags, source link.
    fn suffix(&self) -> String {
        let mut out = String::new();
        if let Some(due) = self.due.as_deref().filter(|due| !due.is_empty()) {
            out.push_str(&format!(" @due({due})"));
        }
        for tag in &self.tags {
            let clean = js_trim(tag.trim_start_matches('#'));
            if !clean.is_empty() {
                out.push_str(&format!(" #{clean}"));
            }
        }
        if let Some(url) = self.source_url.as_deref().filter(|url| !url.is_empty()) {
            // The characters that would end the link or the line.
            let url = replace_all(&SPACES, js_trim(url), "%20");
            out.push_str(&format!(" [↗]({})", url.replace('(', "%28").replace(')', "%29")));
        }
        out
    }
}

/// A line's display text and its metadata, found anywhere on the line. Spacing
/// changes only when a token was removed.
fn split_metadata(raw: &str) -> (String, Metadata) {
    let mut meta = Metadata::default();
    let text = take_all(&SOURCE_LINK, raw, " ", |url| {
        meta.source_url.get_or_insert_with(|| url.to_owned());
    });
    let text = take_all(&DUE, &text, " ", |due| {
        meta.due.get_or_insert_with(|| due.to_owned());
    });
    let text = take_all(&TAG, &text, " ", |tag| {
        if !meta.tags.iter().any(|kept| kept == tag) {
            meta.tags.push(tag.to_owned());
        }
    });
    let text = if meta.is_empty() { text } else { normalize_text(&text) };
    (text, meta)
}

/// A whole unchecked checkbox line. Line breaks in the text become spaces, so
/// one item stays one line.
fn format_line(text: &str, meta: &Metadata) -> String {
    let body = normalize_text(&replace_all(&BREAKS, text, " "));
    format!("- [ ] {body}{}", meta.suffix())
}

// ------------------------------------------------------------ sync headings

/// The reader's calendar day, which resolves headings without a year.
#[derive(Clone, Copy, Debug)]
pub struct Today {
    year: i64,
    month: i64,
    day: i64,
}

impl Today {
    /// From local `YYYY-MM-DD`.
    fn parse(text: &str) -> Option<Today> {
        let mut parts = text.split('-').map(|part| part.parse().ok());
        Some(Today { year: parts.next()??, month: parts.next()??, day: parts.next()?? })
    }
}

/// `Date.UTC(year, month0, day)` in days since the epoch: overflow rolls
/// over, and years 0 to 99 mean 1900 to 1999.
fn utc_day(year: i64, month0: i64, day: i64) -> i64 {
    let year = if (0..=99).contains(&year) { year + 1900 } else { year };
    let (year, month) = (year + month0.div_euclid(12), month0.rem_euclid(12) + 1);
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * ((month + 9) % 12) + 2) / 5;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy + day - 1 - 719_468
}

/// `new Date(ms).toISOString().slice(0, 10)`.
fn iso_day(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    if year > 9999 {
        format!("+{year:06}-{month:02}-{day:02}")[..10].to_owned()
    } else {
        format!("{year:04}-{month:02}-{day:02}")
    }
}

/// The date of a heading such as `Synced Aug 12`; `None` when it is not one.
/// Without a year it is this year, or last year when that would be more than a
/// day ahead (a December sync read in January).
fn parse_sync_heading(label: &str, today: Today) -> Option<String> {
    let label = js_trim(label);
    let m = SYNC_HEADING.find(label)?;
    let value = js_trim(group(&m, label, 1)?);
    let number = |m: &Match, index: usize| group(m, value, index).and_then(|n| n.parse().ok());
    if let Some(iso) = ISO_DATE.find(value) {
        return Some(iso_day(utc_day(number(&iso, 1)?, number(&iso, 2)? - 1, number(&iso, 3)?)));
    }
    let md = MONTH_DAY.find(value)?;
    let name = group(&md, value, 1)?.get(..3)?.to_lowercase();
    let month = "janfebmaraprmayjunjulaugsepoctnovdec"
        .as_bytes()
        .chunks(3)
        .position(|month| month == name.as_bytes())? as i64;
    let day: i64 = number(&md, 2)?;
    if !(1..=31).contains(&day) {
        return None;
    }
    if let Some(year) = number(&md, 3) {
        return Some(iso_day(utc_day(year, month, day)));
    }
    let this_year = utc_day(today.year, month, day);
    let ahead = this_year > utc_day(today.year, today.month - 1, today.day) + 1;
    Some(iso_day(if ahead { utc_day(today.year - 1, month, day) } else { this_year }))
}

// ---------------------------------------------------------------- scanning

#[derive(Clone, Copy, Debug, PartialEq)]
enum List {
    Action,
    FollowUp,
}

struct Item {
    line: usize,
    id: String,
    checked: bool,
    text: String,
    person: Option<String>,
    added_at: Option<String>,
    meta: Metadata,
}

/// An item's id: a hash of the raw line text, metadata included, and a count
/// for repeats. It addresses the line within one reading of the file.
fn hash_id(list_key: &str, text: &str, repeat: usize) -> String {
    let digest = Sha1::digest(format!("{list_key}\0{}\0{repeat}", normalize_text(text)));
    digest.iter().take(6).map(|byte| format!("{byte:02x}")).collect()
}

fn heading(line: &str) -> Option<(usize, &str)> {
    let m = HEADING.find(line)?;
    Some((group(&m, line, 1)?.len(), group(&m, line, 2)?))
}

fn is_archive(label: &str) -> bool {
    ARCHIVE.find(js_trim(label)).is_some()
}

/// The checkbox items of a file. Action items under `## Archive` are left out.
/// A follow-up belongs to the last heading below the title; a sync heading
/// starts a batch instead.
fn scan(lines: &[String], list: List, today: Today) -> Vec<Item> {
    let mut items = Vec::new();
    let mut repeats: HashMap<String, usize> = HashMap::new();
    let mut in_archive = false;
    let mut person: Option<String> = None;
    let mut added_at: Option<String> = None;
    for (at, line) in lines.iter().enumerate() {
        if let Some((level, label)) = heading(line) {
            let synced = parse_sync_heading(label, today);
            match list {
                List::Action => in_archive |= is_archive(label),
                List::FollowUp => {
                    person = (synced.is_none() && level >= 2).then(|| js_trim(label).to_owned());
                }
            }
            added_at = synced.or(added_at);
            continue;
        }
        if in_archive {
            continue;
        }
        let Some(m) = CHECKBOX.find(line) else { continue };
        let raw = group(&m, line, 3).unwrap_or_default();
        let list_key = match list {
            List::Action => "action".to_owned(),
            List::FollowUp => format!("followup:{}", person.as_deref().unwrap_or_default()),
        };
        let repeat = repeats.entry(format!("{list_key}\0{}", normalize_text(raw))).or_default();
        let id = hash_id(&list_key, raw, *repeat);
        *repeat += 1;
        let (text, meta) = split_metadata(raw);
        items.push(Item {
            line: at,
            id,
            checked: group(&m, line, 2) != Some(" "),
            text,
            person: person.clone(),
            added_at: added_at.clone(),
            meta,
        });
    }
    items
}

fn split(content: &str) -> Vec<String> {
    content.split('\n').map(str::to_owned).collect()
}

fn parse(content: &str, list: List, today: Today) -> Js {
    let task = |item: Item| {
        let tags = item.meta.tags;
        Js::obj(vec![
            ("id", Js::Str(item.id)),
            ("text", Js::Str(item.text)),
            ("checked", Js::Bool(item.checked)),
            ("person", Js::opt_str(item.person.as_deref())),
            ("addedAt", Js::opt_str(item.added_at.as_deref())),
            ("due", Js::opt_str(item.meta.due.as_deref())),
            (
                "tags",
                if tags.is_empty() {
                    Js::Undef
                } else {
                    Js::Arr(tags.into_iter().map(Js::Str).collect())
                },
            ),
            ("sourceUrl", Js::opt_str(item.meta.source_url.as_deref())),
        ])
    };
    Js::Arr(scan(&split(content), list, today).into_iter().map(task).collect())
}

// ---------------------------------------------------------------- rewrites

/// One checkbox line with a patch applied, indent and `\r` kept. Metadata the
/// new text names wins; what it leaves out is carried over from the line. An
/// explicit `due` (null clears) beats both.
fn rewrite_line(line: &str, patch: &Js) -> String {
    let Some(m) = CHECKBOX.find(line) else { return line.to_owned() };
    let part = |index: usize| group(&m, line, index).unwrap_or_default();
    let state = match patch.prop("checked") {
        Js::Undef => part(2),
        checked if checked.truthy() => "x",
        _ => " ",
    };
    let (new_text, due) = (patch.prop("text"), patch.prop("due"));
    let mut text = part(3).to_owned();
    if new_text != Js::Undef || due != Js::Undef {
        let (current_text, mut meta) = split_metadata(&text);
        let mut body = None;
        if new_text != Js::Undef {
            let (incoming_text, incoming) = split_metadata(&new_text.js_string());
            meta.due = incoming.due.or(meta.due);
            meta.source_url = incoming.source_url.or(meta.source_url);
            if !incoming.tags.is_empty() {
                meta.tags = incoming.tags;
            }
            body = Some(incoming_text);
        }
        match due {
            Js::Undef => {}
            Js::Null => meta.due = None,
            due => meta.due = Some(due.js_string()),
        }
        let suffix = meta.suffix();
        let body = body.unwrap_or_else(|| {
            if suffix.is_empty() {
                current_text
            } else {
                js_trim_end(&current_text).to_owned()
            }
        });
        text = format!("{body}{suffix}");
    }
    format!("{}- [{state}] {text}{}", part(1), part(4))
}

/// The content with one item patched; `None` when no line has the id.
fn patch(content: &str, list: List, id: &str, change: &Js, today: Today) -> Option<String> {
    let mut lines = split(content);
    let at = scan(&lines, list, today).into_iter().find(|item| item.id == id)?.line;
    lines[at] = rewrite_line(&lines[at], change);
    Some(lines.join("\n"))
}

/// Just past the last non-empty line before `end`.
fn trim_end(lines: &[String], end: usize) -> usize {
    lines[..end].iter().rposition(|line| !line.is_empty()).map_or(0, |last| last + 1)
}

/// The `\r` a new line needs in a CRLF file.
fn line_suffix(content: &str) -> &'static str {
    if content.contains("\r\n") {
        "\r"
    } else {
        ""
    }
}

fn find_archive(lines: &[String]) -> Option<usize> {
    lines.iter().position(|line| heading(line).is_some_and(|(_, label)| is_archive(label)))
}

/// Where a heading's region ends: the next heading, less trailing blanks.
fn region_end(lines: &[String], heading_at: usize) -> usize {
    let next = lines[heading_at + 1..].iter().position(|line| heading(line).is_some());
    trim_end(lines, next.map_or(lines.len(), |n| heading_at + 1 + n))
}

/// The joined content and the id of the item now on line `at`.
fn added(lines: &[String], at: usize, list: List, fallback: String, today: Today) -> Js {
    let content = lines.join("\n");
    let id = scan(&split(&content), list, today)
        .into_iter()
        .find(|item| item.line == at)
        .map_or(fallback, |item| item.id);
    Js::obj(vec![("content", Js::Str(content)), ("id", Js::Str(id))])
}

/// Appends an unchecked action item, before `## Archive` when there is one.
fn add_action_item(content: &str, text: &str, today: Today) -> Js {
    let mut lines = split(content);
    let end = find_archive(&lines).unwrap_or(lines.len());
    let at = trim_end(&lines, end);
    lines.insert(at, format!("- [ ] {text}{}", line_suffix(content)));
    added(&lines, at, List::Action, hash_id("action", text, 0), today)
}

/// Appends an unchecked follow-up under `person`, whose heading is added at
/// the end when it is missing.
fn add_follow_up(content: &str, person: &str, text: &str, today: Today) -> Js {
    let mut lines = split(content);
    let suffix = line_suffix(content);
    let name = js_trim(person);
    let own = lines
        .iter()
        .position(|line| heading(line).is_some_and(|(l, label)| l >= 2 && js_trim(label) == name));
    let at = match own {
        Some(heading_at) => region_end(&lines, heading_at),
        None => {
            let end = trim_end(&lines, lines.len());
            lines.insert(end, format!("## {person}{suffix}"));
            end + 1
        }
    };
    lines.insert(at, format!("- [ ] {text}{suffix}"));
    added(&lines, at, List::FollowUp, hash_id(&format!("followup:{name}"), text, 0), today)
}

/// Moves every checked action item to the end of `## Archive`, which is added
/// when missing. Answers the content and how many moved.
fn archive_checked(content: &str, today: Today) -> (String, usize) {
    let mut lines = split(content);
    let checked: Vec<usize> = scan(&lines, List::Action, today)
        .into_iter()
        .filter(|item| item.checked)
        .map(|item| item.line)
        .collect();
    if checked.is_empty() {
        return (content.to_owned(), 0);
    }
    let mut moved: Vec<String> = checked.iter().rev().map(|&at| lines.remove(at)).collect();
    moved.reverse();
    let archive = find_archive(&lines).unwrap_or_else(|| {
        let end = trim_end(&lines, lines.len());
        lines.insert(end, format!("## Archive{}", line_suffix(content)));
        end
    });
    let at = region_end(&lines, archive);
    lines.splice(at..at, moved);
    (lines.join("\n"), checked.len())
}

// -------------------------------------------------------------- operations

struct Args<'a>(&'a Js);

impl Args<'_> {
    fn text(&self, key: &str) -> String {
        match self.0.get(key) {
            Some(Js::Str(value)) => value.clone(),
            _ => String::new(),
        }
    }

    fn today(&self) -> Result<Today, OpError> {
        Today::parse(&self.text("today"))
            .ok_or_else(|| OpError::new("error", "today must be YYYY-MM-DD"))
    }

    fn list(&self) -> List {
        if self.text("list") == "followUps" {
            List::FollowUp
        } else {
            List::Action
        }
    }
}

/// Runs one operation on note text; `op` names it.
pub fn run(op: &Js) -> Outcome {
    let args = Args(op);
    let content = args.text("content");
    match args.text("op").as_str() {
        "parse" => Ok(parse(&content, args.list(), args.today()?)),
        "patch" => {
            let id = args.text("id");
            let next = patch(&content, args.list(), &id, &op.prop("patch"), args.today()?);
            Ok(next.map_or(Js::Null, Js::Str))
        }
        "add" => Ok(match args.list() {
            List::Action => add_action_item(&content, &args.text("text"), args.today()?),
            List::FollowUp => {
                add_follow_up(&content, &args.text("person"), &args.text("text"), args.today()?)
            }
        }),
        "archive" => {
            let (content, archived) = archive_checked(&content, args.today()?);
            Ok(Js::obj(vec![("content", Js::Str(content)), ("archived", Js::Num(archived as f64))]))
        }
        "formatLine" => {
            Ok(Js::Str(format_line(&args.text("text"), &Metadata::from_js(&op.prop("meta")))))
        }
        other => Err(OpError::new("error", format!("unknown My Work operation {other}"))),
    }
}

/// Runs `run_on_disk`'s operation `op` on the My Work notes under `data_dir`,
/// on this machine's local day.
pub fn run_today(data_dir: &str, op: &str, mut args: Vec<(&str, Js)>) -> Outcome {
    let today = jiff::Zoned::now().date().to_string();
    args.extend([("op", Js::str(op)), ("today", Js::Str(today))]);
    let op = Js::obj(args);
    run_on_disk(&join(data_dir, &["repos", "my_work", "notes"]), &op)
}

/// Runs one operation on the notes in `notes_dir`, read fresh from disk. A
/// missing file reads as empty.
pub fn run_on_disk(notes_dir: &str, op: &Js) -> Outcome {
    let args = Args(op);
    let today = args.today()?;
    let path = |list: List| {
        join(notes_dir, &[if list == List::Action { ACTION_ITEMS } else { FOLLOW_UPS }])
    };
    let read = |list: List| node_fs::read_text(&path(list)).unwrap_or_default();
    let write = |list: List, content: &str| {
        let path = path(list);
        make_dir(&dirname(&path))?;
        write_file(&path, content.as_bytes())
    };
    match args.text("op").as_str() {
        "list" => Ok(Js::obj(vec![
            ("actionItems", parse(&read(List::Action), List::Action, today)),
            ("followUps", parse(&read(List::FollowUp), List::FollowUp, today)),
        ])),
        "patch" => {
            for list in [List::Action, List::FollowUp] {
                let next = patch(&read(list), list, &args.text("id"), &op.prop("patch"), today);
                if let Some(next) = next {
                    write(list, &next)?;
                    return Ok(Js::Bool(true));
                }
            }
            Ok(Js::Bool(false))
        }
        "add" => {
            let (person, text) = (args.text("person"), args.text("text"));
            let (list, next) = if person.is_empty() {
                (List::Action, add_action_item(&read(List::Action), &text, today))
            } else {
                (List::FollowUp, add_follow_up(&read(List::FollowUp), &person, &text, today))
            };
            write(list, &next.prop("content").js_string())?;
            Ok(Js::obj(vec![("id", next.prop("id"))]))
        }
        "archive" => {
            let (content, archived) = archive_checked(&read(List::Action), today);
            if archived > 0 {
                write(List::Action, &content)?;
            }
            Ok(Js::Num(archived as f64))
        }
        other => Err(OpError::new("error", format!("unknown My Work operation {other}"))),
    }
}
