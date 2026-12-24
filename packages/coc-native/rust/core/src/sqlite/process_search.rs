//! Typed, pooled conversation FTS search for the process database.

use crate::postgres::snippet::{snippet, Marks};

use super::{check_process_schema, Database, Error, Parameters, Result, RowRef, Value, ValueRef};

const MARKS: Marks<'static> = Marks { open: "<mark>", close: "</mark>", cut: "…", words: 48 };

#[derive(Clone, Debug, Default)]
pub struct SearchFilter {
    pub workspace_id: Option<String>,
    pub statuses: Vec<String>,
    pub process_type: Option<String>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub limit: i64,
    pub offset: i64,
    pub include_archived: bool,
    /// Search only this chat, archived or not, before its latest user message.
    /// `since` and `until` then bound the messages' own times.
    pub earlier_in: Option<String>,
}

#[derive(Debug, PartialEq)]
pub struct SearchHit {
    pub process_id: String,
    pub turn_index: i64,
    pub role: String,
    pub snippet: String,
    pub rank: f64,
    pub process_title: Option<String>,
    pub prompt_preview: Option<String>,
    pub process_status: String,
    pub process_type: String,
    pub workspace_id: String,
    pub start_time: String,
    /// When the matching message was written.
    pub timestamp: String,
}

#[derive(Debug, PartialEq)]
pub struct SearchPage {
    pub results: Vec<SearchHit>,
    pub total: i64,
}

/// Quote whitespace-separated text for FTS5, keeping paired quotes as phrases.
/// An unmatched quote is a separator. SQLite still tokenizes punctuation and
/// folds case and diacritics inside each quoted term or phrase.
pub fn sanitize_fts_query(raw: &str) -> String {
    fn js_whitespace(ch: char) -> bool {
        matches!(ch,
            '\u{0009}'..='\u{000D}' | '\u{0020}' | '\u{00A0}' | '\u{1680}' |
            '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' |
            '\u{205F}' | '\u{3000}' | '\u{FEFF}'
        )
    }

    fn push_term(terms: &mut Vec<String>, term: &mut String) {
        if !term.is_empty()
            && !term.chars().all(|ch| ch.is_ascii_punctuation() || js_whitespace(ch))
        {
            terms.push(format!("\"{}\"", term));
        }
        term.clear();
    }

    let mut terms = Vec::new();
    let mut term = String::new();
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => {
                push_term(&mut terms, &mut term);
                if chars.as_str().contains('"') {
                    for ch in chars.by_ref() {
                        if ch == '"' {
                            break;
                        }
                        term.push(if ch == '\0' { ' ' } else { ch });
                    }
                    push_term(&mut terms, &mut term);
                }
            }
            '\0' => push_term(&mut terms, &mut term),
            ch if js_whitespace(ch) => push_term(&mut terms, &mut term),
            ch => term.push(ch),
        }
    }
    push_term(&mut terms, &mut term);
    terms.join(" ")
}

pub fn search_conversations(
    database: &Database,
    query: &str,
    filter: &SearchFilter,
) -> Result<SearchPage> {
    database.read(|reader| {
        check_process_schema(reader.schema_version()?)?;
        let sanitized = sanitize_fts_query(query);
        if sanitized.is_empty() {
            return Ok(SearchPage { results: vec![], total: 0 });
        }
        let postgres = database.is_postgres();
        // Each database's own search: its test, the text or snippet, the rank.
        let (search, matches, shown, rank) = if postgres {
            let search = "coc_search_query(?) AS asked CROSS JOIN conversation_search cs";
            (search, "cs.words @@ asked", "cs.content", "-ts_rank(cs.words, asked)")
        } else {
            (
                "conversation_search cs",
                "conversation_search MATCH ?",
                "snippet(conversation_search, 0, '<mark>', '</mark>', '…', 48)",
                "cs.rank",
            )
        };
        let mut predicates = vec![
            matches.to_string(),
            "ct.interrupted = 0".to_string(),
            "ct.deleted_at IS NULL".to_string(),
        ];
        if !filter.include_archived && filter.earlier_in.is_none() {
            predicates.push("p.archived = 0".to_string());
        }
        let mut values = vec![Value::Text(sanitized.clone())];
        let mut active_at = "p.last_event_at";
        if let Some(chat) = &filter.earlier_in {
            active_at = "ct.timestamp";
            predicates.push(
                "ct.process_id = ? AND ct.turn_index < \
                 (SELECT MAX(turn_index) FROM conversation_turns \
                  WHERE process_id = ct.process_id AND role = 'user')"
                    .into(),
            );
            values.push(Value::Text(chat.clone()));
        }
        if let Some(workspace) = &filter.workspace_id {
            predicates.push("p.workspace_id = ?".into());
            values.push(Value::Text(workspace.clone()));
        }
        if !filter.statuses.is_empty() {
            predicates
                .push(format!("p.status IN ({})", vec!["?"; filter.statuses.len()].join(", ")));
            values.extend(filter.statuses.iter().cloned().map(Value::Text));
        }
        if let Some(process_type) = &filter.process_type {
            predicates.push("p.type = ?".into());
            values.push(Value::Text(process_type.clone()));
        }
        if let Some(since) = &filter.since {
            predicates.push(format!("{active_at} >= ?"));
            values.push(Value::Text(since.clone()));
        }
        if let Some(until) = &filter.until {
            predicates.push(format!("{active_at} < ?"));
            values.push(Value::Text(until.clone()));
        }
        let from = format!(
            "FROM {search} \
             JOIN conversation_turns ct ON ct.id = cs.rowid \
             JOIN processes p ON ct.process_id = p.id WHERE {}",
            predicates.join(" AND ")
        );
        let matching = Parameters::Positional(values.clone());
        let total = reader.integer(&format!("SELECT COUNT(*) {from}"), &matching)?;
        if total == 0 {
            return Ok(SearchPage { results: vec![], total });
        }
        values.push(Value::Integer(filter.limit));
        values.push(Value::Integer(filter.offset));
        let sql = format!(
            "SELECT ct.process_id, ct.turn_index, ct.role, \
             {shown}, {rank}, \
             p.title, p.prompt_preview, p.status, p.type, p.workspace_id, p.start_time, \
             ct.timestamp \
             {from} ORDER BY {rank} LIMIT ? OFFSET ?"
        );
        let mut results = Vec::new();
        reader.each(&sql, &Parameters::Positional(values), |row| {
            results.push(SearchHit {
                process_id: text(row, 0)?,
                turn_index: integer(row, 1)?,
                role: text(row, 2)?,
                snippet: if postgres {
                    snippet(&text(row, 3)?, &sanitized, &MARKS)
                } else {
                    text(row, 3)?
                },
                rank: real(row, 4)?,
                process_title: optional_text(row, 5)?,
                prompt_preview: optional_text(row, 6)?,
                process_status: text(row, 7)?,
                process_type: text(row, 8)?,
                workspace_id: text(row, 9)?,
                start_time: text(row, 10)?,
                timestamp: text(row, 11)?,
            });
            Ok(())
        })?;
        Ok(SearchPage { results, total })
    })
}

fn unexpected(row: &RowRef<'_>, index: usize) -> Error {
    Error::InvalidColumn(row.columns()[index].clone())
}

fn optional_text(row: &RowRef<'_>, index: usize) -> Result<Option<String>> {
    match row.value(index)? {
        ValueRef::Null => Ok(None),
        ValueRef::Text(text) => Ok(Some(text.to_owned())),
        _ => Err(unexpected(row, index)),
    }
}

fn text(row: &RowRef<'_>, index: usize) -> Result<String> {
    optional_text(row, index)?.ok_or_else(|| unexpected(row, index))
}

fn integer(row: &RowRef<'_>, index: usize) -> Result<i64> {
    match row.value(index)? {
        ValueRef::Integer(value) => Ok(value),
        _ => Err(unexpected(row, index)),
    }
}

fn real(row: &RowRef<'_>, index: usize) -> Result<f64> {
    match row.value(index)? {
        ValueRef::Real(value) => Ok(value),
        ValueRef::Integer(value) => Ok(value as f64),
        _ => Err(unexpected(row, index)),
    }
}
