//! Kusto queries and management commands, run here for the agents' Kusto
//! tools (`agent_tools`) and for `FileService/RunCanvas`; was Microsoft's
//! `azure-kusto-data` behind coc's `server/kusto/kusto-exec.ts` and
//! `kusto-client-runtime.ts`, whose requests and errors this keeps.
//!
//! The person's Azure CLI sign-in reads the cluster: the account
//! `kusto.azureCli` names, or the one that is signed in. Node is asked for
//! that setting on every run and never for a token. A cluster keeps its
//! audience and its token provider until the setting changes, so a run never
//! uses an account the setting no longer names. Only the clusters
//! `accounts::kusto` trusts are asked anything, a query is read-only for the
//! cluster too, and nothing is tried twice.
//!
//! Who may run a management command is settled before it gets here: its tool
//! always asks the user.
//!
//! Unlike the SDK, a request doesn't name the user of this computer
//! (`x-ms-user`), and of two columns with one name each keeps its own values.

mod canvas;
mod results;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use auth::microsoft::{
    AzureCliOptions, AzureCliSelection, Dependencies, MicrosoftTokenProvider, MicrosoftTokenSource,
    ProviderOptions,
};
use auth::{Account, Refresh};
use coc_native_core::accounts;
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use reqwest::header::{ACCEPT, CACHE_CONTROL, CONTENT_TYPE};
use reqwest::{Client, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

pub use canvas::{CanvasRun, NotSaved, Overrides};
pub use results::Results;

use crate::rpc::{self, Upstream};

const QUERY_TIMEOUT: Duration = Duration::from_secs(270);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(630);
/// The version of Kusto's interface that the SDK speaks.
const API_VERSION: &str = "2024-12-12";
/// The audience of a cluster that doesn't say its own.
const DEFAULT_AUDIENCE: &str = "https://kusto.kusto.windows.net";

/// A query, or a management command.
#[derive(Clone, Debug, PartialEq)]
pub struct Query {
    pub text: String,
    pub cluster_url: String,
    pub database: String,
}

impl Query {
    /// `{ [text]: …, clusterUrl, database }`.
    pub fn of(asked: &Js, text: &str) -> Self {
        Self {
            text: asked.prop(text).js_string(),
            cluster_url: asked.prop("clusterUrl").js_string(),
            database: asked.prop("database").js_string(),
        }
    }
}

/// Node's Kusto settings, as they are now.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub enabled: bool,
    /// `{ account, tenant, subscription }`; none for the active account.
    #[serde(default)]
    pub azure_cli: Value,
}

impl Settings {
    pub async fn ask(node: &Upstream) -> Result<Self, String> {
        rpc::query_as(node, "kusto-settings", &json!({}))
            .await
            .map_err(|error| format!("the CoC server did not answer: {error}"))
    }

    fn check(&self) -> Result<(), String> {
        let disabled = || "Kusto is disabled on the server host.".to_owned();
        self.enabled.then_some(()).ok_or_else(disabled)
    }
}

/// One cluster under one account.
#[derive(Default)]
struct Cluster {
    /// Its audience, once it said it, and who gets tokens for that.
    provider: OnceCell<MicrosoftTokenProvider>,
}

#[derive(Default)]
struct Clusters {
    /// The account they are for.
    account: Value,
    known: HashMap<String, Arc<Cluster>>,
}

struct Inner {
    http: Result<Client, String>,
    /// Keeps the tokens of this server apart from another one's.
    namespace: String,
    /// The Azure CLI, where a test has its own.
    tools: Option<Arc<Dependencies>>,
    /// Where a test's clusters are.
    address: Option<String>,
    clusters: Mutex<Clusters>,
}

/// Runs queries; cheap to clone.
#[derive(Clone)]
pub struct Kusto(Arc<Inner>);

impl Default for Kusto {
    fn default() -> Self {
        Self::new(None, None)
    }
}

/// `{ value }` or `{ error }`, as `accounts` answers.
fn checked(op: &str, key: &str, value: Js) -> Result<Js, String> {
    let answer = accounts::run(&Js::obj(vec![("op", Js::str(op)), (key, value)]))?;
    match answer.prop("error") {
        Js::Str(error) => Err(error),
        _ => Ok(answer.prop("value")),
    }
}

/// The one account to use, or `None` for the active one.
fn selection(azure_cli: &Value) -> Result<AzureCliSelection, String> {
    let account = checked("kustoIdentity", "azureCli", Js::from_value(azure_cli))?;
    let part = |key: &str| account.prop(key).js_string();
    Ok(match account.is_nullish() {
        true => AzureCliSelection::ActiveAccount,
        false => AzureCliSelection::Explicit {
            account: Account { id: part("account"), tenant: part("tenant") },
            subscription: part("subscription"),
        },
    })
}

impl Kusto {
    fn new(tools: Option<Arc<Dependencies>>, address: Option<String>) -> Self {
        let http = Client::builder().redirect(reqwest::redirect::Policy::none()).build();
        Self(Arc::new(Inner {
            http: http.map_err(|error| format!("Kusto HTTP client: {error}")),
            namespace: format!("coc-kusto-{}", uuid::Uuid::new_v4()),
            tools,
            address,
            clusters: Mutex::default(),
        }))
    }

    /// Runs a read-only query. Dropping the call gives the request up.
    pub async fn query(&self, settings: &Settings, asked: Query) -> Result<Results, String> {
        settings.check()?;
        if asked.text.trim_start().starts_with('.') {
            return Err("Kusto management commands require explicit approval; use the foreground command tool.".to_owned());
        }
        let text = asked.text.clone();
        if let Some(mock) = read(move || Ok(Results::of_mock(&text))).await? {
            return mock;
        }
        let read_only = json!({ "Options": { "request_readonly": true } });
        let answer = self.post(settings, &asked, "/v2/rest/query", read_only, QUERY_TIMEOUT);
        let body = answer.await?;
        read(move || Results::of_query(&body)).await
    }

    /// Runs a management command that the user approved.
    pub async fn command(&self, settings: &Settings, asked: Query) -> Result<Results, String> {
        settings.check()?;
        if !asked.text.trim_start().starts_with('.') {
            return Err("Kusto management command must start with a dot.".to_owned());
        }
        let answer = self.post(settings, &asked, "/v1/rest/mgmt", Value::Null, COMMAND_TIMEOUT);
        let body = answer.await?;
        read(move || Results::of_command(&body)).await
    }

    /// What is known of a cluster under the account set now.
    fn cluster(&self, origin: &str, account: &Value) -> Arc<Cluster> {
        let mut clusters = self.0.clusters.lock().unwrap_or_else(PoisonError::into_inner);
        if clusters.account != *account {
            *clusters = Clusters { account: account.clone(), known: HashMap::new() };
        }
        Arc::clone(clusters.known.entry(origin.to_owned()).or_default())
    }

    async fn post(
        &self,
        settings: &Settings,
        asked: &Query,
        path: &str,
        properties: Value,
        limit: Duration,
    ) -> Result<String, String> {
        let http = self.0.http.as_ref().map_err(Clone::clone)?;
        // Checked before anything is sent: the cluster says who gets the token.
        let origin =
            checked("kustoCluster", "clusterUrl", Js::str(&asked.cluster_url))?.js_string();
        let selection = selection(&settings.azure_cli)?;
        let address = self.0.address.as_ref().unwrap_or(&origin);
        let cluster = self.cluster(&origin, &settings.azure_cli);
        let provider = cluster.provider.get_or_try_init(|| async {
            let audience = audience(http, address, &origin).await?;
            self.provider(audience, selection)
        });
        let provider = provider.await?;
        let token = provider.get_token(false, &CancellationToken::new()).await;
        let token = token.map_err(|error| error.to_string())?;
        let body = json!({ "db": asked.database, "csl": asked.text, "properties": properties });
        let sent = http
            .post(format!("{address}{path}"))
            .timeout(limit)
            .header(ACCEPT, "application/json")
            .header(CONTENT_TYPE, "application/json; charset=utf-8")
            .header("x-ms-client-request-id", format!("KNC.execute;{}", uuid::Uuid::new_v4()))
            .header("x-ms-version", API_VERSION)
            .header("x-ms-app", "coc")
            .bearer_auth(token.access_token.expose())
            .body(body.to_string())
            .send();
        let failed = |error: reqwest::Error| match error.is_timeout() {
            true => format!("timeout of {}ms exceeded", limit.as_millis()),
            false => format!("Kusto did not answer: {}", cause(error)),
        };
        let response = sent.await.map_err(failed)?;
        match response.status() {
            StatusCode::OK => response.text().await.map_err(failed),
            StatusCode::TOO_MANY_REQUESTS => {
                Err("POST request failed with status 429 (Too Many Requests)".to_owned())
            }
            status => Err(format!("Request failed with status code {}", status.as_u16())),
        }
    }

    fn provider(
        &self,
        audience: String,
        selection: AzureCliSelection,
    ) -> Result<MicrosoftTokenProvider, String> {
        let scope = format!("{audience}/.default");
        let resource = checked("kustoResource", "scopes", Js::Str(scope))?.js_string();
        // Each provider has a namespace of its own, so none takes a token that
        // another one got before the setting changed.
        let namespace = format!("{}-{}", self.0.namespace, uuid::Uuid::new_v4());
        let options = ProviderOptions::new(
            MicrosoftTokenSource::AzureCli(AzureCliOptions { namespace, resource, selection }),
            Refresh::Auto,
        );
        match &self.0.tools {
            Some(tools) => MicrosoftTokenProvider::with_dependencies(options, Arc::clone(tools)),
            None => MicrosoftTokenProvider::new(options),
        }
        .map_err(|error| error.to_string())
    }
}

/// Reads an answer, which may be large, off the async threads.
async fn read<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())?
}

/// What a request failed of, without its address.
fn cause(error: reqwest::Error) -> String {
    let error = error.without_url();
    let mut cause: &dyn std::error::Error = &error;
    while let Some(inner) = cause.source() {
        cause = inner;
    }
    cause.to_string()
}

/// Whom a cluster's tokens are for, as the cluster says.
async fn audience(http: &Client, address: &str, origin: &str) -> Result<String, String> {
    let failed = |why: String| format!("Failed to get cloud info for cluster {origin} - {why}");
    let asked = http
        .get(format!("{address}/v1/rest/auth/metadata"))
        .timeout(QUERY_TIMEOUT)
        .header(ACCEPT, "application/json")
        .header(CACHE_CONTROL, "no-cache");
    let response = asked.send().await.map_err(|error| failed(cause(error)))?;
    let body = match response.status() {
        StatusCode::OK => response.text().await.map_err(|error| failed(cause(error)))?,
        StatusCode::NOT_FOUND => return Ok(DEFAULT_AUDIENCE.to_owned()),
        status => {
            return Err(failed(format!("Request failed with status code {}", status.as_u16())))
        }
    };
    let body: Value = serde_json::from_str(&body).map_err(|error| failed(error.to_string()))?;
    let cloud = &body["AzureAD"];
    if cloud.is_null() {
        return Ok(DEFAULT_AUDIENCE.to_owned());
    }
    let resource = cloud["KustoServiceResourceId"].as_str();
    let resource = resource.ok_or_else(|| failed("it names no audience".to_owned()))?;
    Ok(match cloud["LoginMfaRequired"].as_bool() {
        Some(true) => resource.replacen(".kusto.", ".kustomfa.", 1),
        _ => resource.to_owned(),
    })
}

/// A result for a tool, which reads [`Js`].
pub fn to_js(value: &Json) -> Js {
    Js::parse(&value.stringify()).unwrap_or(Js::Undef)
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    use auth::microsoft::{CliOutput, CliRunner};
    use auth::Secret;

    use super::*;

    const TENANT: &str = "11111111-1111-4111-8111-111111111111";
    const SUBSCRIPTION: &str = "22222222-2222-4222-8222-222222222222";

    /// An Azure CLI that is signed in as `ann` and `bob`; its tokens name the
    /// account and the audience.
    #[derive(Default)]
    struct Az(Mutex<Vec<String>>);

    #[async_trait::async_trait]
    impl CliRunner for Az {
        async fn run(&self, arguments: &[String]) -> auth::Result<CliOutput> {
            let line = arguments.join(" ");
            let bob = line.contains(TENANT);
            let (user, subscription) = if bob { ("bob", TENANT) } else { ("ann", SUBSCRIPTION) };
            let stdout = if arguments[1] == "show" {
                json!({ "id": subscription, "tenantId": TENANT, "user": { "name": user, "type": "user" } })
            } else {
                let at = arguments.iter().position(|argument| argument == "--resource").unwrap();
                self.0.lock().unwrap().push(format!("{user} {}", arguments[at + 1]));
                json!({
                    "accessToken": format!("token-of-{user}"), "tokenType": "Bearer", "tenant": TENANT,
                    "subscription": subscription, "expires_on": 4_102_444_800_u64,
                })
            };
            Ok(CliOutput { success: true, stdout: Secret::new(stdout.to_string()) })
        }
    }

    /// A cluster that gives `answers` in turn, and what it was sent.
    fn cluster(answers: Vec<(u16, Value)>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        std::thread::spawn(move || {
            for (status, body) in answers {
                let (mut stream, _) = listener.accept().unwrap();
                let (mut request, mut buffer) = (Vec::new(), [0; 4096]);
                loop {
                    let text = String::from_utf8_lossy(&request).into_owned();
                    let whole = text.split_once("\r\n\r\n").is_some_and(|(head, body)| {
                        let size = head.lines().find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length: ")
                                .map(|size| size.parse::<usize>().unwrap())
                        });
                        body.len() >= size.unwrap_or(0)
                    });
                    if whole {
                        log.lock().unwrap().push(text);
                        break;
                    }
                    let read = stream.read(&mut buffer).unwrap();
                    request.extend_from_slice(&buffer[..read]);
                }
                let body = body.to_string();
                let head = format!(
                    "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                stream.write_all((head + &body).as_bytes()).unwrap();
            }
        });
        (address, seen)
    }

    fn asked(text: &str) -> Query {
        Query {
            text: text.to_owned(),
            cluster_url: "https://c.kusto.windows.net/".to_owned(),
            database: "Samples".to_owned(),
        }
    }

    fn enabled(azure_cli: Value) -> Settings {
        Settings { enabled: true, azure_cli }
    }

    fn kusto(address: String) -> (Kusto, Arc<Az>) {
        let az = Arc::new(Az::default());
        let tools = Dependencies { cli: az.clone(), ..Default::default() };
        (Kusto::new(Some(Arc::new(tools)), Some(address)), az)
    }

    fn metadata(audience: &str, mfa: bool) -> (u16, Value) {
        (200, json!({ "AzureAD": { "KustoServiceResourceId": audience, "LoginMfaRequired": mfa } }))
    }

    fn rows(value: i64) -> (u16, Value) {
        let columns = json!([{ "ColumnName": "n", "ColumnType": "long" }]);
        let table = json!({ "FrameType": "DataTable", "TableKind": "PrimaryResult", "Columns": columns, "Rows": [[value]] });
        (200, json!([table]))
    }

    #[tokio::test]
    async fn queries_a_cluster_as_the_signed_in_account_and_then_as_the_one_set() {
        let (address, seen) = cluster(vec![
            metadata("https://kusto.kusto.windows.net", true),
            rows(1),
            rows(2),
            metadata("https://other.example.net", false),
            rows(3),
        ]);
        let (kusto, az) = kusto(address);
        let first = kusto.query(&enabled(Value::Null), asked("print 1")).await.unwrap();
        assert_eq!(first.rows, [Json::Arr(vec![Json::Num(1.0)])]);
        kusto.query(&enabled(Value::Null), asked("print 2")).await.unwrap();
        let bob = json!({ "account": "bob", "tenant": TENANT, "subscription": TENANT });
        kusto.query(&enabled(bob), asked("print 3")).await.unwrap();

        let seen = seen.lock().unwrap();
        let line = |at: usize| seen[at].lines().next().unwrap_or_default().to_owned();
        assert_eq!(line(0), "GET /v1/rest/auth/metadata HTTP/1.1");
        assert!(!seen[0].contains("token-of"));
        assert_eq!(line(1), "POST /v2/rest/query HTTP/1.1");
        assert!(seen[1].contains("authorization: Bearer token-of-ann"));
        assert!(seen[1].contains("x-ms-client-request-id: KNC.execute;"));
        let body: Value = serde_json::from_str(seen[1].split("\r\n\r\n").nth(1).unwrap()).unwrap();
        let options = json!({ "Options": { "request_readonly": true } });
        assert_eq!(body, json!({ "db": "Samples", "csl": "print 1", "properties": options }));
        assert!(seen[2].contains("print 2"), "the audience is asked for once");
        assert!(seen[4].contains("authorization: Bearer token-of-bob"));
        let asked = az.0.lock().unwrap();
        assert_eq!(asked.first().unwrap(), "ann https://kusto.kustomfa.windows.net");
        assert_eq!(asked.last().unwrap(), "bob https://other.example.net");
    }

    #[tokio::test]
    async fn a_command_goes_to_its_own_address_and_failures_say_why() {
        let table = json!({ "Tables": [{ "Columns": [{ "ColumnName": "T", "ColumnType": "string" }], "Rows": [["x"]] }] });
        let (address, seen) = cluster(vec![
            (503, json!({})),
            (404, json!({})),
            (200, table),
            (400, json!({ "error": "secret detail" })),
            (429, json!({})),
        ]);
        let (kusto, az) = kusto(address);
        let settings = enabled(json!({}));
        let error = kusto.command(&settings, asked(".show tables")).await.unwrap_err();
        assert_eq!(error, "Failed to get cloud info for cluster https://c.kusto.windows.net - Request failed with status code 503");
        let shown = kusto.command(&settings, asked(".show tables")).await.unwrap();
        assert_eq!(shown.columns, [("T".to_owned(), "string".to_owned())]);
        assert!(seen.lock().unwrap()[2].starts_with("POST /v1/rest/mgmt HTTP/1.1"));
        assert_eq!(az.0.lock().unwrap()[0], format!("ann {DEFAULT_AUDIENCE}"));
        let error = kusto.query(&settings, asked("T")).await.unwrap_err();
        assert_eq!(error, "Request failed with status code 400");
        let error = kusto.query(&settings, asked("T")).await.unwrap_err();
        assert_eq!(error, "POST request failed with status 429 (Too Many Requests)");
        // The stand-in is gone now.
        let error = kusto.query(&settings, asked("T")).await.unwrap_err();
        assert!(error.starts_with("Kusto did not answer: "), "{error}");
    }

    #[tokio::test]
    async fn nothing_is_sent_for_what_may_not_run() {
        let (address, seen) = cluster(vec![(500, json!({}))]);
        let (kusto, az) = kusto(address);
        let on = enabled(Value::Null);
        let error = kusto.query(&Settings::default(), asked("mock: big 1")).await.unwrap_err();
        assert_eq!(error, "Kusto is disabled on the server host.");
        let error = kusto.query(&on, asked(" .drop table T")).await.unwrap_err();
        assert!(error.contains("explicit approval"));
        let error = kusto.command(&on, asked("T")).await.unwrap_err();
        assert!(error.contains("start with a dot"));
        let elsewhere = Query { cluster_url: "https://evil.example".to_owned(), ..asked("T") };
        let error = kusto.query(&on, elsewhere).await.unwrap_err();
        assert!(error.contains("requires an HTTPS ADX"), "{error}");
        let half = enabled(json!({ "account": "ann" }));
        let error = kusto.query(&half, asked("T")).await.unwrap_err();
        assert!(error.contains("account, tenant and subscription"), "{error}");
        assert!(kusto.query(&on, asked("mock: big 1")).await.is_ok());
        assert!(seen.lock().unwrap().is_empty() && az.0.lock().unwrap().is_empty());
    }
}
