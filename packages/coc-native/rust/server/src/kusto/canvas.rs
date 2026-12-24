//! One run of a Kusto canvas, as coc's `server/kusto/kusto-service.ts`: the
//! stored query, or the caller's, is run, and its result or error is stored
//! in the canvas. A canvas that changed meanwhile is left as it is.

use coc_native_core::canvas::kusto::parse_kusto_state;
use coc_native_core::canvas::{js, CanvasStore, UpdateResult};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::transcripts::json::Json;

use super::{Query, Results};

/// What a caller puts in place of the stored query.
#[derive(Clone, Debug, Default)]
pub struct Overrides {
    pub query: Option<String>,
    pub cluster_url: Option<String>,
    pub database: Option<String>,
}

/// Why a run stored nothing.
#[derive(Debug, PartialEq)]
pub enum NotSaved {
    WrongType,
    /// The canvas is at this revision now.
    Changed(String),
    Failed(String),
}

/// A canvas about to run.
pub struct CanvasRun {
    record: Json,
    state: Json,
    query: Query,
}

impl CanvasRun {
    pub fn of(record: Json, overrides: Overrides) -> Result<Self, NotSaved> {
        if js::str_of(js::get(&record, "type")) != Some("kusto") {
            return Err(NotSaved::WrongType);
        }
        let mut state = parse_kusto_state(js::str_of(js::get(&record, "content")));
        let mut settle = |key: &str, given: Option<String>| {
            let stored = || js::str_of(js::get(&state, key)).unwrap_or_default().to_owned();
            let value = given.unwrap_or_else(stored);
            js::set(&mut state, key, Json::Str(value.clone()));
            value
        };
        let query = Query {
            text: settle("query", overrides.query),
            cluster_url: settle("clusterUrl", overrides.cluster_url),
            database: settle("database", overrides.database),
        };
        Ok(Self { record, state, query })
    }

    /// The query to run, or the error a run without all of its parts stores.
    pub fn query(&self) -> Result<Query, String> {
        let Query { text, cluster_url, database } = &self.query;
        if [text, cluster_url, database].iter().any(|part| part.trim().is_empty()) {
            return Err("Cluster URL, database, and query are all required to run.".to_owned());
        }
        Ok(self.query.clone())
    }

    /// Stores how the run went. Answers the canvas and its state.
    pub fn save(
        self,
        data_dir: &str,
        editor: &str,
        outcome: Result<Results, String>,
    ) -> Result<(Json, Json), NotSaved> {
        let Self { record, mut state, .. } = self;
        let now = iso_from_millis(now_millis());
        let mut last = vec![("timestamp".to_owned(), Json::Str(now.clone()))];
        match outcome {
            Ok(results) => {
                js::set(&mut state, "columns", results.columns_json());
                js::set(&mut state, "truncated", Json::Bool(results.truncated));
                last.push(("status".to_owned(), Json::Str("success".to_owned())));
                last.push(("rowCount".to_owned(), Json::Num(results.row_count as f64)));
                js::set(&mut state, "rows", Json::Arr(results.rows));
            }
            Err(error) => {
                last.push(("status".to_owned(), Json::Str("error".to_owned())));
                last.push(("error".to_owned(), Json::Str(error)));
            }
        }
        js::set(&mut state, "lastRun", Json::Obj(last));
        let id = |key: &str| js::str_of(js::get(&record, key)).unwrap_or_default();
        let input = Json::Obj(vec![
            ("content".to_owned(), Json::Str(js::pretty(&state))),
            ("editor".to_owned(), Json::Str(editor.to_owned())),
            // Never over an edit made while the query ran.
            (
                "expectedRevision".to_owned(),
                js::get(&record, "revision").cloned().unwrap_or(Json::Null),
            ),
        ]);
        let store = CanvasStore::new(data_dir);
        match store.update_canvas(id("workspaceId"), id("id"), &input, &now) {
            Ok(UpdateResult::Ok(canvas)) => Ok((canvas, state)),
            Ok(UpdateResult::RevisionConflict(revision)) => {
                Err(NotSaved::Changed(js::to_js_string(&revision)))
            }
            Ok(UpdateResult::NotFound) => Err(NotSaved::Failed("not-found".to_owned())),
            Ok(UpdateResult::EditMismatch(error)) => Err(NotSaved::Failed(error)),
            Err(error) => Err(NotSaved::Failed(error.message)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn canvas(data_dir: &str, kind: &str, content: &str) -> Json {
        let text = |text: &str| Json::Str(text.to_owned());
        let input = Json::Obj(vec![
            ("workspaceId".to_owned(), text("ws")),
            ("type".to_owned(), text(kind)),
            ("title".to_owned(), text("Query")),
            ("content".to_owned(), text(content)),
            ("editor".to_owned(), text("user")),
        ]);
        CanvasStore::new(data_dir).create_canvas(&input, "2026-01-01T00:00:00.000Z").unwrap()
    }

    const STORED: &str = r#"{"query":"T","clusterUrl":"https://c.kusto.windows.net","database":"D","columns":[{"name":"old","type":"int"}],"rows":[[1]],"truncated":false,"chartConfig":{"type":"bar"}}"#;

    #[test]
    fn a_run_keeps_its_result_and_an_error_keeps_the_last_rows() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path().to_str().unwrap();
        let record = canvas(dir, "kusto", STORED);
        let own = Overrides { query: Some("T | take 1".to_owned()), ..Default::default() };
        let run = CanvasRun::of(record, own).unwrap();
        let query = run.query().unwrap();
        assert_eq!((query.text.as_str(), query.database.as_str()), ("T | take 1", "D"));
        let results = Results::of_mock("mock: big 2").unwrap();
        let (canvas, state) = run.save(dir, "ai", results).unwrap();
        assert_eq!(js::get(&canvas, "revision"), Some(&Json::Num(2.0)));
        assert_eq!(js::str_of(js::get(&canvas, "lastEditor")), Some("ai"));
        assert_eq!(js::str_of(js::get(&canvas, "content")), Some(js::pretty(&state).as_str()));
        assert_eq!(js::str_of(js::get(&state, "query")), Some("T | take 1"));
        assert!(js::get(&state, "chartConfig").is_some());
        let last = js::get(&state, "lastRun").unwrap();
        assert_eq!(js::str_of(js::get(last, "status")), Some("success"));
        assert_eq!(js::get(last, "rowCount"), Some(&Json::Num(2.0)));

        let run = CanvasRun::of(canvas, Overrides::default()).unwrap();
        let (_, state) = run.save(dir, "user", Err("no luck".to_owned())).unwrap();
        assert_eq!(js::get(&state, "rows").and_then(Json::as_array).unwrap().len(), 2);
        let last = js::get(&state, "lastRun").unwrap();
        assert_eq!(js::str_of(js::get(last, "error")), Some("no luck"));
    }

    #[test]
    fn an_edit_during_the_run_wins() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path().to_str().unwrap();
        let record = canvas(dir, "kusto", STORED);
        let run = |record: &Json| CanvasRun::of(record.clone(), Overrides::default()).unwrap();
        run(&record).save(dir, "user", Err("first".to_owned())).unwrap();
        let late = run(&record).save(dir, "user", Err("late".to_owned()));
        assert_eq!(late, Err(NotSaved::Changed("2".to_owned())));
    }

    #[test]
    fn a_query_needs_all_its_parts_and_a_kusto_canvas() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path().to_str().unwrap();
        let run = CanvasRun::of(canvas(dir, "kusto", ""), Overrides::default()).unwrap();
        assert!(run.query().unwrap_err().contains("all required"));
        let other = CanvasRun::of(canvas(dir, "markdown", "x"), Overrides::default());
        assert_eq!(other.err(), Some(NotSaved::WrongType));
    }
}
