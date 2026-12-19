//! `azure-devops-node-api`'s `ContractSerializer.deserialize` and
//! `ClientApiBase.formatResponse` over `serde_json::Value`: dates become ISO
//! strings, enum names (`"active"`, `"succeeded, failed"`) become their numbers
//! and a `{ count, value }` collection becomes its array. Only the contracts
//! of the responses the adapters read are described.

use serde_json::{Number, Value};

use crate::providers::util::iso;

type Enum = &'static [(&'static str, i64)];

pub enum Field {
    Date,
    Enum(Enum),
    Type(&'static Ty),
    List(&'static Ty),
}

pub struct Ty(pub &'static [(&'static str, Field)]);

pub const PULL_REQUEST_STATUS: Enum =
    &[("notSet", 0), ("active", 1), ("abandoned", 2), ("completed", 3), ("all", 4)];
pub const PULL_REQUEST_ASYNC_STATUS: Enum = &[
    ("notSet", 0),
    ("queued", 1),
    ("conflicts", 2),
    ("succeeded", 3),
    ("rejectedByPolicy", 4),
    ("failure", 5),
];
pub const GIT_STATUS_STATE: Enum = &[
    ("notSet", 0),
    ("pending", 1),
    ("succeeded", 2),
    ("failed", 3),
    ("error", 4),
    ("notApplicable", 5),
    ("partiallySucceeded", 6),
];
const COMMENT_THREAD_STATUS: Enum = &[
    ("unknown", 0),
    ("active", 1),
    ("fixed", 2),
    ("wontFix", 3),
    ("closed", 4),
    ("byDesign", 5),
    ("pending", 6),
];
const COMMENT_TYPE: Enum = &[("unknown", 0), ("text", 1), ("codeChange", 2), ("system", 3)];
pub const VERSION_CONTROL_CHANGE_TYPE: Enum = &[
    ("none", 0),
    ("add", 1),
    ("edit", 2),
    ("encoding", 4),
    ("rename", 8),
    ("delete", 16),
    ("undelete", 32),
    ("branch", 64),
    ("merge", 128),
    ("lock", 256),
    ("rollback", 512),
    ("sourceRename", 1024),
    ("targetRename", 2048),
    ("property", 4096),
    ("all", 8191),
];
const GIT_PULL_REQUEST_MERGE_STRATEGY: Enum =
    &[("noFastForward", 1), ("squash", 2), ("rebase", 3), ("rebaseMerge", 4)];
const ITEM_CONTENT_TYPE: Enum = &[("rawText", 0), ("base64Encoded", 1)];
const PROJECT_VISIBILITY: Enum = &[("private", 0), ("organization", 1), ("public", 2)];
const MERGE_FAILURE_TYPE: Enum =
    &[("none", 0), ("unknown", 1), ("caseSensitive", 2), ("objectTooLarge", 3)];
const ITERATION_REASON: Enum = &[
    ("push", 0),
    ("forcePush", 1),
    ("create", 2),
    ("rebase", 4),
    ("unknown", 8),
    ("retarget", 16),
    ("resolveConflicts", 32),
];
const QUERY_RESULT_TYPE: Enum = &[("workItem", 1), ("workItemLink", 2)];
const QUERY_TYPE: Enum = &[("flat", 1), ("tree", 2), ("oneHop", 3)];
const COMMENT_FORMAT: Enum = &[("markdown", 0), ("html", 1)];
const COMMENT_REACTION_TYPE: Enum =
    &[("like", 0), ("dislike", 1), ("heart", 2), ("hooray", 3), ("smile", 4), ("confused", 5)];

static TEAM_PROJECT_REFERENCE: Ty =
    Ty(&[("lastUpdateTime", Field::Date), ("visibility", Field::Enum(PROJECT_VISIBILITY))]);
static GIT_REPOSITORY_REF: Ty = Ty(&[("project", Field::Type(&TEAM_PROJECT_REFERENCE))]);
static GIT_REPOSITORY: Ty = Ty(&[
    ("creationDate", Field::Date),
    ("parentRepository", Field::Type(&GIT_REPOSITORY_REF)),
    ("project", Field::Type(&TEAM_PROJECT_REFERENCE)),
]);
static GIT_USER_DATE: Ty = Ty(&[("date", Field::Date)]);
static ITEM_CONTENT: Ty = Ty(&[("contentType", Field::Enum(ITEM_CONTENT_TYPE))]);
static GIT_CHANGE: Ty = Ty(&[
    ("changeType", Field::Enum(VERSION_CONTROL_CHANGE_TYPE)),
    ("newContent", Field::Type(&ITEM_CONTENT)),
]);
static GIT_PUSH_REF: Ty = Ty(&[("date", Field::Date)]);
pub static GIT_STATUS: Ty = Ty(&[
    ("creationDate", Field::Date),
    ("state", Field::Enum(GIT_STATUS_STATE)),
    ("updatedDate", Field::Date),
]);
pub static GIT_PULL_REQUEST_STATUS: Ty = Ty(&[
    ("creationDate", Field::Date),
    ("state", Field::Enum(GIT_STATUS_STATE)),
    ("updatedDate", Field::Date),
]);
pub static GIT_COMMIT_REF: Ty = Ty(&[
    ("author", Field::Type(&GIT_USER_DATE)),
    ("changes", Field::List(&GIT_CHANGE)),
    ("committer", Field::Type(&GIT_USER_DATE)),
    ("push", Field::Type(&GIT_PUSH_REF)),
    ("statuses", Field::List(&GIT_STATUS)),
]);
static COMPLETION_OPTIONS: Ty =
    Ty(&[("mergeStrategy", Field::Enum(GIT_PULL_REQUEST_MERGE_STRATEGY))]);
static GIT_FORK_REF: Ty =
    Ty(&[("repository", Field::Type(&GIT_REPOSITORY)), ("statuses", Field::List(&GIT_STATUS))]);
pub static GIT_PULL_REQUEST: Ty = Ty(&[
    ("closedDate", Field::Date),
    ("commits", Field::List(&GIT_COMMIT_REF)),
    ("completionOptions", Field::Type(&COMPLETION_OPTIONS)),
    ("completionQueueTime", Field::Date),
    ("creationDate", Field::Date),
    ("forkSource", Field::Type(&GIT_FORK_REF)),
    ("lastMergeCommit", Field::Type(&GIT_COMMIT_REF)),
    ("lastMergeSourceCommit", Field::Type(&GIT_COMMIT_REF)),
    ("lastMergeTargetCommit", Field::Type(&GIT_COMMIT_REF)),
    ("mergeFailureType", Field::Enum(MERGE_FAILURE_TYPE)),
    ("mergeStatus", Field::Enum(PULL_REQUEST_ASYNC_STATUS)),
    ("repository", Field::Type(&GIT_REPOSITORY)),
    ("status", Field::Enum(PULL_REQUEST_STATUS)),
]);
static GIT_COMMENT: Ty = Ty(&[
    ("commentType", Field::Enum(COMMENT_TYPE)),
    ("lastContentUpdatedDate", Field::Date),
    ("lastUpdatedDate", Field::Date),
    ("publishedDate", Field::Date),
]);
pub static GIT_THREAD: Ty = Ty(&[
    ("comments", Field::List(&GIT_COMMENT)),
    ("lastUpdatedDate", Field::Date),
    ("publishedDate", Field::Date),
    ("status", Field::Enum(COMMENT_THREAD_STATUS)),
]);
static GIT_PULL_REQUEST_CHANGE: Ty = Ty(&[
    ("changeType", Field::Enum(VERSION_CONTROL_CHANGE_TYPE)),
    ("newContent", Field::Type(&ITEM_CONTENT)),
]);
pub static GIT_ITERATION: Ty = Ty(&[
    ("changeList", Field::List(&GIT_PULL_REQUEST_CHANGE)),
    ("commits", Field::List(&GIT_COMMIT_REF)),
    ("commonRefCommit", Field::Type(&GIT_COMMIT_REF)),
    ("createdDate", Field::Date),
    ("push", Field::Type(&GIT_PUSH_REF)),
    ("reason", Field::Enum(ITERATION_REASON)),
    ("sourceRefCommit", Field::Type(&GIT_COMMIT_REF)),
    ("targetRefCommit", Field::Type(&GIT_COMMIT_REF)),
    ("updatedDate", Field::Date),
]);
pub static GIT_ITERATION_CHANGES: Ty =
    Ty(&[("changeEntries", Field::List(&GIT_PULL_REQUEST_CHANGE))]);
pub static GIT_REF: Ty = Ty(&[("statuses", Field::List(&GIT_STATUS))]);
pub static WIQL_RESULT: Ty = Ty(&[
    ("asOf", Field::Date),
    ("queryResultType", Field::Enum(QUERY_RESULT_TYPE)),
    ("queryType", Field::Enum(QUERY_TYPE)),
]);
static WIT_COMMENT_REACTION: Ty = Ty(&[("type", Field::Enum(COMMENT_REACTION_TYPE))]);
pub static WIT_COMMENT: Ty = Ty(&[
    ("createdDate", Field::Date),
    ("createdOnBehalfDate", Field::Date),
    ("format", Field::Enum(COMMENT_FORMAT)),
    ("modifiedDate", Field::Date),
    ("reactions", Field::List(&WIT_COMMENT_REACTION)),
]);
pub static WIT_COMMENT_LIST: Ty = Ty(&[("comments", Field::List(&WIT_COMMENT))]);

/// Whether JavaScript would treat the value as falsy.
fn falsy(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Bool(b) => !b,
        Value::Number(n) => n.as_f64().is_none_or(|f| f == 0.0 || f.is_nan()),
        Value::String(s) => s.is_empty(),
        _ => false,
    }
}

fn translate_date(value: &mut Value) {
    if let Value::String(text) = value {
        *value = iso(text).map_or(Value::Null, Value::String);
    }
}

fn translate_enum(table: Enum, value: &mut Value) {
    let Value::String(text) = value else { return };
    let mut result = 0i64;
    for part in text.split(',') {
        let name = part.trim();
        if name.is_empty() {
            continue;
        }
        let found = table
            .iter()
            .find(|(candidate, _)| *candidate == name)
            .or_else(|| table.iter().find(|(candidate, _)| candidate.eq_ignore_ascii_case(name)));
        if let Some((_, number)) = found {
            result |= number;
        }
    }
    *value = Value::Number(Number::from(result));
}

fn translate_object(value: &mut Value, ty: &Ty) {
    let Value::Object(map) = value else { return };
    for (name, field) in ty.0 {
        if let Some(current) = map.get_mut(*name) {
            translate_field(current, field);
        }
    }
}

fn translate_field(value: &mut Value, field: &Field) {
    if falsy(value) {
        return;
    }
    match field {
        Field::Date => translate_date(value),
        Field::Enum(table) => translate_enum(table, value),
        Field::Type(ty) => translate_object(value, ty),
        Field::List(ty) => {
            if let Value::Array(items) = value {
                for item in items {
                    translate_object(item, ty);
                }
            }
        }
    }
}

/// `formatResponse(data, responseTypeMetadata, isCollection)`.
pub fn format_response(data: Option<Value>, ty: Option<&Ty>, is_collection: bool) -> Option<Value> {
    let mut result = data?;
    if falsy(&result) {
        return Some(result);
    }
    if is_collection {
        let inner = match &mut result {
            Value::Object(map) if matches!(map.get("value"), Some(Value::Array(_))) => {
                map.remove("value")
            }
            _ => None,
        };
        if let Some(inner) = inner {
            result = inner;
        }
    }
    if let Some(ty) = ty {
        match &mut result {
            Value::Array(items) => items.iter_mut().for_each(|item| translate_object(item, ty)),
            other => translate_object(other, ty),
        }
    }
    Some(result)
}

/// A mutable field lookup that treats `null` like JavaScript's `??` does.
pub fn get<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key).filter(|v| !v.is_null())
}

pub fn get_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    get(value, key).and_then(Value::as_str)
}

pub fn get_i64(value: &Value, key: &str) -> Option<i64> {
    get(value, key).and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
}

pub fn get_bool(value: &Value, key: &str) -> Option<bool> {
    get(value, key).and_then(Value::as_bool)
}

pub fn get_path<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    path.iter().try_fold(value, |current, key| get(current, key))
}

pub fn get_array<'a>(value: &'a Value, key: &str) -> Option<&'a Vec<Value>> {
    get(value, key).and_then(Value::as_array)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unwraps_collections_and_translates_enums_and_dates() {
        let data = json!({"count": 1, "value": [{
            "status": "active", "mergeStatus": "Succeeded", "creationDate": "2024-01-02T03:04:05.1234567Z",
            "repository": {"creationDate": "bad"},
            "lastMergeSourceCommit": {"author": {"date": "2024-01-02T03:04:05Z"}},
        }]});
        let result = format_response(Some(data), Some(&GIT_PULL_REQUEST), true).unwrap();
        let pr = &result[0];
        assert_eq!(pr["status"], 1);
        assert_eq!(pr["mergeStatus"], 3);
        assert_eq!(pr["creationDate"], "2024-01-02T03:04:05.123Z");
        assert_eq!(pr["repository"]["creationDate"], Value::Null);
        assert_eq!(pr["lastMergeSourceCommit"]["author"]["date"], "2024-01-02T03:04:05.000Z");
    }

    #[test]
    fn combines_flag_names_and_leaves_numbers_alone() {
        let mut flags = json!("sourceRename, Delete, nonsense");
        translate_enum(VERSION_CONTROL_CHANGE_TYPE, &mut flags);
        assert_eq!(flags, 1024 | 16);
        let mut number = json!(3);
        translate_enum(VERSION_CONTROL_CHANGE_TYPE, &mut number);
        assert_eq!(number, 3);
        assert_eq!(format_response(None, None, false), None);
    }
}
