//! The tool-call ledger fold (was coc `server/executors/tool-call-ledger.ts`):
//! one process's tool calls in time order, read by the `system_one` tool to
//! resolve refs like `{ tool: "bash", nth: -1 }`.
//!
//! Timeline items are folded by `toolCall.id`: the last status wins and a
//! later item's `result`/`error` win over an earlier one's. The live timeline
//! of the in-flight turn wins over a stored copy of the same id. Nested calls
//! (`parentToolCallId` set) are skipped: the chat model never saw their
//! results, only the parent's summary.

use std::collections::HashMap;

use crate::transcripts::json::Json;

/// JavaScript truthiness of an optional value (absent is `undefined`).
fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Num(n)) => *n != 0.0 && !n.is_nan(),
        Some(Json::Str(s)) => !s.is_empty(),
        Some(Json::Arr(_) | Json::Obj(_)) => true,
    }
}

/// `a ?? b`.
fn nullish_or<'a>(a: Option<&'a Json>, b: Option<&'a Json>) -> Option<&'a Json> {
    match a {
        None | Some(Json::Null) => b,
        some => some,
    }
}

/// A `Map` keyed by `toolCall.id`: setting an existing id keeps its
/// first-seen position, deleting one and setting it again moves it last.
#[derive(Default)]
struct Entries {
    slots: Vec<Option<(Json, Ledger)>>,
    index: HashMap<String, usize>,
}

#[derive(Clone)]
struct Ledger {
    name: Json,
    status: &'static str,
    result: Option<Json>,
    error: Option<Json>,
    current: bool,
}

impl Entries {
    fn get(&self, key: &str) -> Option<&Ledger> {
        self.index.get(key).and_then(|i| self.slots[*i].as_ref()).map(|(_, e)| e)
    }

    fn set(&mut self, key: String, id: Json, entry: Ledger) {
        match self.index.get(&key) {
            Some(i) => self.slots[*i] = Some((id, entry)),
            None => {
                self.index.insert(key, self.slots.len());
                self.slots.push(Some((id, entry)));
            }
        }
    }

    fn delete(&mut self, key: &str) {
        if let Some(i) = self.index.remove(key) {
            self.slots[i] = None;
        }
    }

    fn iter(&self) -> impl Iterator<Item = (&Json, &Ledger)> {
        self.slots.iter().flatten().map(|(id, e)| (id, e))
    }
}

fn fold(items: &[Json], current: bool, into: &mut Entries) {
    for item in items {
        let call = item.get("toolCall");
        let id = call.and_then(|c| c.get("id"));
        if !truthy(id) || truthy(call.and_then(|c| c.get("parentToolCallId"))) {
            continue;
        }
        let status = match item.get("type").and_then(Json::as_str) {
            Some("tool-start") => "running",
            Some("tool-complete") => "completed",
            Some("tool-failed") => "failed",
            _ => continue,
        };
        let (call, id) = (call.unwrap(), id.unwrap());
        let key = id.stringify();
        let prev = into.get(&key);
        let tool_name = call.get("toolName").filter(|v| truthy(Some(v)));
        let name = tool_name
            .or_else(|| call.get("name").filter(|v| truthy(Some(v))))
            .or_else(|| prev.map(|p| &p.name).filter(|v| truthy(Some(v))))
            .cloned()
            .unwrap_or_else(|| Json::Str(String::new()));
        let result = nullish_or(call.get("result"), prev.and_then(|p| p.result.as_ref())).cloned();
        let error = nullish_or(call.get("error"), prev.and_then(|p| p.error.as_ref())).cloned();
        into.set(key, id.clone(), Ledger { name, status, result, error, current });
    }
}

/// The ledger's entries, oldest first, without `exclude_id`. `stored` holds
/// the stored turns' timelines and is read only for the `any` scope (pass
/// `None` for `current`).
pub fn list(live: &[Json], stored: Option<&[Json]>, exclude_id: Option<&Json>) -> Vec<Json> {
    let mut live_entries = Entries::default();
    fold(live, true, &mut live_entries);

    let mut entries = Entries::default();
    if let Some(turns) = stored {
        for timeline in turns {
            fold(timeline.as_array().unwrap_or_default(), false, &mut entries);
        }
        for (id, _) in live_entries.iter() {
            entries.delete(&id.stringify());
        }
    }
    for (id, entry) in live_entries.iter() {
        entries.set(id.stringify(), id.clone(), entry.clone());
    }

    entries
        .iter()
        .filter(|(id, _)| exclude_id != Some(*id))
        .map(|(id, e)| {
            let mut fields = vec![
                ("id".to_owned(), id.clone()),
                ("name".to_owned(), e.name.clone()),
                ("status".to_owned(), Json::Str(e.status.to_owned())),
            ];
            if let Some(result) = &e.result {
                fields.push(("result".to_owned(), result.clone()));
            }
            if let Some(error) = &e.error {
                fields.push(("error".to_owned(), error.clone()));
            }
            fields.push(("current".to_owned(), Json::Bool(e.current)));
            Json::Obj(fields)
        })
        .collect()
}
