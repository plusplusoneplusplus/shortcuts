//! When to ask a server for diagnostics (`textDocument/diagnostic`), for
//! servers that never publish them on their own. Sans-IO: the connection
//! reports what it sends and receives, sends the requests this answers, and
//! passes each result on as the `textDocument/publishDiagnostics` such a
//! server would have sent.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use crate::transcripts::json::Json;

pub const PULL_METHOD: &str = "textDocument/diagnostic";
pub const PUBLISH_METHOD: &str = "textDocument/publishDiagnostics";
/// The server's request to ask again for every open document.
pub const REFRESH_METHOD: &str = "workspace/diagnostic/refresh";

/// Quiet time after an edit, so typing asks once.
const EDIT_DELAY: Duration = Duration::from_millis(300);
/// Wait before asking again when the server gave up on a request.
const RETRY_DELAY: Duration = Duration::from_millis(1_000);
const MAX_RETRIES: u8 = 5;

/// LSP `ServerCancelled` and `ContentModified`: ask again.
const RETRY_CODES: [f64; 2] = [-32802.0, -32801.0];

#[derive(Debug, Default)]
struct Document {
    version: Option<Json>,
    due: Option<Instant>,
    in_flight: Option<u32>,
    result_id: Option<Json>,
    retries: u8,
}

/// The open documents of one connection and what is asked about each.
#[derive(Debug, Default)]
pub struct PullDiagnostics {
    documents: BTreeMap<String, Document>,
}

impl PullDiagnostics {
    /// The host sent a notification. Answers the id of a request it outdated.
    pub fn sent(&mut self, method: &str, params: Option<&str>, now: Instant) -> Option<u32> {
        let delay = match method {
            "textDocument/didOpen" | "textDocument/didSave" => Duration::ZERO,
            "textDocument/didChange" => EDIT_DELAY,
            "textDocument/didClose" => Duration::ZERO,
            _ => return None,
        };
        let params = Json::parse(params?)?;
        let document = params.get("textDocument")?;
        let uri = document.get("uri")?.as_str()?;
        if method == "textDocument/didClose" {
            return self.documents.remove(uri)?.in_flight;
        }
        if method == "textDocument/didOpen" {
            self.documents.insert(uri.to_owned(), Document::default());
        }
        let entry = self.documents.get_mut(uri)?;
        if let Some(version) = document.get("version") {
            entry.version = Some(version.clone());
        }
        entry.due = Some(now + delay);
        entry.retries = 0;
        entry.in_flight.take()
    }

    /// Ask again for every open document. Answers the ids of the requests
    /// this outdates.
    pub fn refresh(&mut self, now: Instant) -> Vec<u32> {
        self.documents
            .values_mut()
            .filter_map(|document| {
                document.due.get_or_insert(now);
                document.in_flight.take()
            })
            .collect()
    }

    /// When the next request is due.
    pub fn next_due(&self) -> Option<Instant> {
        self.documents.values().filter_map(|document| document.due).min()
    }

    /// The documents due by `now`, each with its request's params.
    pub fn take_due(&mut self, now: Instant) -> Vec<(String, String)> {
        self.documents
            .iter_mut()
            .filter(|(_, document)| document.due.is_some_and(|due| due <= now))
            .map(|(uri, document)| {
                document.due = None;
                let identifier = Json::Obj(vec![("uri".to_owned(), Json::Str(uri.clone()))]);
                let mut params = vec![("textDocument".to_owned(), identifier)];
                if let Some(id) = &document.result_id {
                    params.push(("previousResultId".to_owned(), id.clone()));
                }
                (uri.clone(), Json::Obj(params).stringify())
            })
            .collect()
    }

    /// The request for `uri` left with this id.
    pub fn requested(&mut self, uri: &str, id: u32) {
        if let Some(document) = self.documents.get_mut(uri) {
            document.in_flight = Some(id);
        }
    }

    /// A reply arrived. `None` when `id` is not one of these requests;
    /// otherwise the params to publish, if the reply has any.
    pub fn answered(
        &mut self,
        id: u32,
        reply: Result<Option<&str>, Option<&str>>,
        now: Instant,
    ) -> Option<Option<String>> {
        let (uri, document) =
            self.documents.iter_mut().find(|(_, document)| document.in_flight == Some(id))?;
        document.in_flight = None;
        let report = match reply {
            Ok(report) => report.and_then(Json::parse),
            Err(code) => {
                let code = code.and_then(|code| code.parse::<f64>().ok());
                let again = code.is_some_and(|code| RETRY_CODES.contains(&code));
                if again && document.retries < MAX_RETRIES {
                    document.retries += 1;
                    document.due = Some(now + RETRY_DELAY);
                }
                return Some(None);
            }
        };
        document.retries = 0;
        let Some(report) = report else {
            return Some(None);
        };
        document.result_id = report.get("resultId").cloned();
        // An `unchanged` report has no items: what was published stands.
        let Some(Json::Arr(items)) = report.get("items") else {
            return Some(None);
        };
        let mut params = vec![("uri".to_owned(), Json::Str(uri.clone()))];
        if let Some(version) = &document.version {
            params.push(("version".to_owned(), version.clone()));
        }
        params.push(("diagnostics".to_owned(), Json::Arr(items.clone())));
        Some(Some(Json::Obj(params).stringify()))
    }
}

fn set(object: &mut Vec<(String, Json)>, key: &str, value: Json) {
    match object.iter_mut().find(|(name, _)| name == key) {
        Some(entry) => entry.1 = value,
        None => object.push((key.to_owned(), value)),
    }
}

/// `initialize` params that also announce pull diagnostics.
pub fn announce(params: &str) -> Option<String> {
    let mut params = Json::parse(params)?;
    let flag = |name: &str| Json::Obj(vec![(name.to_owned(), Json::Bool(true))]);
    for (section, key, value) in [
        ("textDocument", "diagnostic", flag("dynamicRegistration")),
        ("workspace", "diagnostics", flag("refreshSupport")),
    ] {
        let Json::Obj(root) = &mut params else { return None };
        let (_, Json::Obj(capabilities)) = root.iter_mut().find(|(k, _)| k == "capabilities")?
        else {
            return None;
        };
        match capabilities.iter_mut().find(|(k, _)| k == section) {
            Some((_, Json::Obj(fields))) => set(fields, key, value),
            _ => set(capabilities, section, Json::Obj(vec![(key.to_owned(), value)])),
        }
    }
    Some(params.stringify())
}

#[cfg(test)]
mod tests {
    use super::*;

    const URI: &str = r#"{"textDocument":{"uri":"file:///a.cs","version":1}}"#;
    const EDIT: &str = r#"{"textDocument":{"uri":"file:///a.cs","version":2}}"#;
    const REPORT: &str = r#"{"kind":"full","resultId":"r1","items":[{"message":"no"}]}"#;

    fn opened(now: Instant) -> PullDiagnostics {
        let mut pull = PullDiagnostics::default();
        assert_eq!(pull.sent("textDocument/didOpen", Some(URI), now), None);
        pull
    }

    #[test]
    fn an_opened_document_is_asked_for_and_published_with_its_version() {
        let now = Instant::now();
        let mut pull = opened(now);
        let due = pull.take_due(now);
        assert_eq!(
            due,
            [("file:///a.cs".into(), r#"{"textDocument":{"uri":"file:///a.cs"}}"#.into())]
        );
        assert_eq!(pull.next_due(), None);
        pull.requested("file:///a.cs", 7);
        assert_eq!(pull.answered(6, Ok(Some(REPORT)), now), None);
        assert_eq!(
            pull.answered(7, Ok(Some(REPORT)), now).unwrap().unwrap(),
            r#"{"uri":"file:///a.cs","version":1,"diagnostics":[{"message":"no"}]}"#
        );
        // Asked again, it names the last result; `unchanged` publishes nothing.
        assert!(pull.refresh(now).is_empty());
        assert!(pull.take_due(now)[0].1.contains(r#""previousResultId":"r1""#));
        pull.requested("file:///a.cs", 8);
        let unchanged = r#"{"kind":"unchanged","resultId":"r2"}"#;
        assert_eq!(pull.answered(8, Ok(Some(unchanged)), now), Some(None));
    }

    #[test]
    fn an_edit_outdates_the_request_and_waits_for_a_pause() {
        let now = Instant::now();
        let mut pull = opened(now);
        pull.take_due(now);
        pull.requested("file:///a.cs", 7);
        assert_eq!(pull.sent("textDocument/didChange", Some(EDIT), now), Some(7));
        assert_eq!(pull.answered(7, Ok(Some(REPORT)), now), None);
        assert!(pull.take_due(now).is_empty());
        assert_eq!(pull.next_due(), Some(now + EDIT_DELAY));
        assert_eq!(pull.take_due(now + EDIT_DELAY).len(), 1);
    }

    #[test]
    fn a_request_the_server_gave_up_on_is_retried_a_few_times() {
        let mut now = Instant::now();
        let mut pull = opened(now);
        for id in 1..=u32::from(MAX_RETRIES) + 1 {
            assert_eq!(pull.take_due(now).len(), 1);
            pull.requested("file:///a.cs", id);
            assert_eq!(pull.answered(id, Err(Some("-32802")), now), Some(None));
            now += RETRY_DELAY;
        }
        assert_eq!(pull.next_due(), None);
        // Any other error is final until the next edit or refresh.
        let mut pull = opened(now);
        pull.take_due(now);
        pull.requested("file:///a.cs", 1);
        assert_eq!(pull.answered(1, Err(Some("-32603")), now), Some(None));
        assert_eq!(pull.next_due(), None);
    }

    #[test]
    fn a_closed_document_is_forgotten() {
        let now = Instant::now();
        let mut pull = opened(now);
        pull.take_due(now);
        pull.requested("file:///a.cs", 7);
        assert_eq!(pull.sent("textDocument/didClose", Some(URI), now), Some(7));
        assert!(pull.refresh(now).is_empty());
        assert_eq!(pull.next_due(), None);
        assert_eq!(pull.sent("textDocument/didChange", Some(EDIT), now), None);
        assert_eq!(pull.next_due(), None);
    }

    #[test]
    fn initialize_announces_the_capability() {
        let announced =
            announce(r#"{"rootUri":"file:///r","capabilities":{"textDocument":{"hover":{}}}}"#);
        assert_eq!(
            announced.unwrap(),
            concat!(
                r#"{"rootUri":"file:///r","capabilities":{"textDocument":{"hover":{},"#,
                r#""diagnostic":{"dynamicRegistration":true}},"#,
                r#""workspace":{"diagnostics":{"refreshSupport":true}}}}"#
            )
        );
        assert_eq!(announce("{}"), None);
    }
}
