//! What is asked of a remote CoC over HTTP.

use std::error::Error;
use std::time::Duration;

use coc_native_core::ralph::json::Js;
use coc_native_core::remote_connectors::health::HealthWait;
use serde_json::Value;

use super::{filled, now, RemoteServers};

const REQUEST: Duration = Duration::from_secs(5);

/// What went wrong, down to its cause (`connection refused`).
pub(super) fn describe(error: reqwest::Error) -> String {
    if error.is_timeout() {
        return "This operation was aborted".into();
    }
    let mut cause: &dyn Error = &error;
    while let Some(next) = cause.source() {
        cause = next;
    }
    format!("fetch failed: {cause}")
}

impl RemoteServers {
    /// Calls a `ServerService` method without arguments; answers its body.
    pub(super) async fn ask(&self, url: &str, method: &str) -> Result<String, String> {
        let answer = self
            .inner
            .http
            .post(format!("{url}/rpc/coc.v1.ServerService/{method}"))
            .header("Content-Type", "application/json")
            .body("{}")
            .timeout(REQUEST)
            .send()
            .await
            .map_err(describe)?;
        if !answer.status().is_success() {
            return Err(format!("HTTP {}", answer.status().as_u16()));
        }
        answer.text().await.map_err(describe)
    }

    /// Asks a remote's `GetServer` how it is.
    pub(super) async fn check_health(&self, target: Js) -> Js {
        let mut op = Js::obj(vec![("op", Js::str("healthReport"))]);
        if let Some(url) = filled(&target, "baseUrl") {
            let answer = self.ask(&url, "GetServer").await.and_then(|body| {
                serde_json::from_str::<Value>(&body).map_err(|error| error.to_string())
            });
            match answer {
                Ok(body) => op.set("server", Js::from_value(&body["server"])),
                Err(error) => op.set("error", Js::Str(error)),
            }
        }
        op.set("target", target);
        op.set("now", Js::Num(now()));
        coc_native_core::remote_servers::run(&op).expect("a known operation")
    }

    /// The durable identity of the CoC at `url`, if one answers.
    pub(super) async fn identity_at(&self, url: &str) -> Option<String> {
        let target = Js::obj(vec![("baseUrl", Js::str(url)), ("kind", Js::str("ssh"))]);
        filled(&self.check_health(target).await, "serverIdentity")
    }

    /// Asks `/api/health` until `accept` takes an answer (whether it was
    /// healthy); the error says why it never did.
    pub(super) async fn wait_healthy(
        &self,
        url: &str,
        label: &str,
        limit: Duration,
        mut accept: impl FnMut(bool) -> bool,
    ) -> Result<(), String> {
        let ms = |duration: Duration| duration.as_millis() as f64;
        let mut wait = HealthWait::new(label, ms(limit), ms(REQUEST), now());
        while let Some(budget) = wait.next_attempt(now()) {
            let budget = Duration::from_millis(budget as u64);
            let request = self.inner.http.get(format!("{url}/api/health")).timeout(budget);
            let healthy = match request.send().await {
                Ok(answer) => answer.status().is_success(),
                Err(error) => {
                    wait.record_error(&describe(error));
                    false
                }
            };
            if accept(healthy) {
                return Ok(());
            }
            if !wait.should_poll_again(now()) {
                break;
            }
            tokio::time::sleep(self.inner.options.poll).await;
        }
        Err(wait.timeout_message())
    }
}
