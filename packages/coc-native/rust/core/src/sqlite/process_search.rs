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
/// folds case and diacritics inside each quoted term or phrase. An unfinished
/// final word of at least four characters also matches longer words.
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
    let mut unclosed_quote = false;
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
                } else {
                    unclosed_quote = true;
                }
            }
            '\0' => push_term(&mut terms, &mut term),
            ch if js_whitespace(ch) => push_term(&mut terms, &mut term),
            ch => term.push(ch),
        }
    }
    let last_word = term
        .chars()
        .rev()
        .take_while(|ch| {
            ch.is_alphanumeric() || unicode_normalization::char::is_combining_mark(*ch)
        })
        .filter(|ch| ch.is_alphanumeric())
        .count();
    let prefix = !unclosed_quote && last_word >= 4;
    push_term(&mut terms, &mut term);
    if prefix {
        if let Some(last) = terms.last_mut() {
            last.push('*');
        }
    }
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
        reader.snapshot(|| {
            let count = |asked: &str| {
                let mut parameters = values.clone();
                parameters[0] = Value::Text(asked.to_owned());
                reader.integer(&format!("SELECT COUNT(*) {from}"), &Parameters::Positional(parameters))
            };
            let fetch = |asked: &str, exclude: Option<&str>, limit: i64, offset: i64| {
                let mut parameters = values.clone();
                parameters[0] = Value::Text(asked.to_owned());
                let exclusion = if let Some(exact) = exclude {
                    parameters.push(Value::Text(exact.to_owned()));
                    if postgres {
                        " AND NOT (cs.words @@ coc_search_query(?))"
                    } else {
                        " AND cs.rowid NOT IN (SELECT rowid FROM conversation_search WHERE conversation_search MATCH ?)"
                    }
                } else {
                    ""
                };
                parameters.push(Value::Integer(limit));
                parameters.push(Value::Integer(offset));
                let sql = format!(
                    "SELECT ct.process_id, ct.turn_index, ct.role, \
                     {shown}, {rank}, \
                     p.title, p.prompt_preview, p.status, p.type, p.workspace_id, p.start_time, \
                     ct.timestamp \
                     {from}{exclusion} ORDER BY {rank}, ct.id LIMIT ? OFFSET ?"
                );
                let mut results = Vec::new();
                reader.each(&sql, &Parameters::Positional(parameters), |row| {
                    results.push(SearchHit {
                        process_id: text(row, 0)?,
                        turn_index: integer(row, 1)?,
                        role: text(row, 2)?,
                        snippet: if postgres {
                            snippet(&text(row, 3)?, asked, &MARKS)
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
                Ok::<_, Error>(results)
            };
            let exact = sanitized.strip_suffix('*');
            let first = exact.unwrap_or(&sanitized);
            let mut results = fetch(first, None, filter.limit, filter.offset)?;
            let total = count(&sanitized)?;
            if let Some(exact) = exact {
                let remaining = if filter.limit < 0 {
                    -1
                } else {
                    filter.limit.saturating_sub(results.len() as i64)
                };
                if remaining != 0 {
                    let exact_count = count(exact)?;
                    let offset = filter.offset.saturating_sub(exact_count).max(0);
                    results.extend(fetch(&sanitized, Some(exact), remaining, offset)?);
                }
            }
            Ok(SearchPage { results, total })
        })
    })
}

/// The unarchived chats of a workspace whose title or prompt contains `query` (case-insensitive), most recently
/// active first. They have no matching message: the full-text index covers message text only.
pub fn search_chat_titles(
    database: &Database,
    query: &str,
    workspace_id: &str,
    limit: i64,
) -> Result<Vec<SearchHit>> {
    let asked = query.trim().to_lowercase();
    if asked.is_empty() {
        return Ok(vec![]);
    }
    database.read(|reader| {
        check_process_schema(reader.schema_version()?)?;
        let find = if database.is_postgres() { "strpos" } else { "instr" };
        let sql = format!(
            "SELECT p.id, p.title, p.prompt_preview, p.status, p.type, p.workspace_id, p.start_time \
             FROM processes p \
             WHERE p.workspace_id = ? AND p.archived = 0 \
             AND ({find}(lower(COALESCE(p.title, '')), ?) > 0 \
                  OR {find}(lower(COALESCE(p.prompt_preview, '')), ?) > 0) \
             ORDER BY p.last_event_at DESC LIMIT ?"
        );
        let parameters = Parameters::Positional(vec![
            Value::Text(workspace_id.to_owned()),
            Value::Text(asked.clone()),
            Value::Text(asked),
            Value::Integer(limit),
        ]);
        let mut hits = Vec::new();
        reader.each(&sql, &parameters, |row| {
            let start_time = text(row, 6)?;
            hits.push(SearchHit {
                process_id: text(row, 0)?,
                turn_index: 0,
                role: String::new(),
                snippet: String::new(),
                rank: 0.0,
                process_title: optional_text(row, 1)?,
                prompt_preview: optional_text(row, 2)?,
                process_status: text(row, 3)?,
                process_type: text(row, 4)?,
                workspace_id: text(row, 5)?,
                timestamp: start_time.clone(),
                start_time,
            });
            Ok(())
        })?;
        Ok(hits)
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
