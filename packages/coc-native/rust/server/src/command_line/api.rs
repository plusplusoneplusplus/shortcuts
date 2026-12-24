//! One call to a CoC server's public API, in Connect's JSON format. What
//! fails is worded as `coc-api`'s client words it.

use std::fmt;

use coc_native_core::ralph::json::Js;
use reqwest::header::CONTENT_TYPE;
use reqwest::StatusCode;

/// Why a command failed, in the words the person sees.
#[derive(Debug)]
pub enum Failure {
    /// The server has no such thing.
    NotFound(String),
    /// No server answered, or it can't now.
    Unavailable(String),
    Refused(String),
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(message) | Self::Refused(message) => f.write_str(message),
            Self::Unavailable(message) => write!(f, "{message}. Is the CoC server running?"),
        }
    }
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self::Refused(message)
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Self::Refused(message.to_owned())
    }
}

pub struct Api {
    base: String,
    client: reqwest::Client,
    runtime: tokio::runtime::Runtime,
}

impl Api {
    pub fn new(server_url: &str) -> Result<Self, String> {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build();
        // Like Node's `fetch`: no proxy from the environment.
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build();
        Ok(Self {
            base: format!("{}/rpc/coc.v1", server_url.trim_end_matches('/')),
            client: client.map_err(|error| error.to_string())?,
            runtime: runtime.map_err(|error| error.to_string())?,
        })
    }

    /// The answer of `coc.v1.<service>/<method>`; fields with nothing in them are
    /// not there.
    pub fn call(&self, service: &str, method: &str, body: &Js) -> Result<Js, Failure> {
        self.runtime.block_on(self.send(&format!("{}.{service}/{method}", self.base), body))
    }

    async fn send(&self, url: &str, body: &Js) -> Result<Js, Failure> {
        let url: reqwest::Url =
            url.parse().map_err(|_| Failure::Refused(format!("Failed to parse URL from {url}")))?;
        let unreachable = |_| Failure::Unavailable("fetch failed".into());
        let asked = self.client.post(url).header(CONTENT_TYPE, "application/json");
        let asked = asked.header("connect-protocol-version", "1").body(body.to_json());
        let answer = asked.send().await.map_err(unreachable)?;
        let status = answer.status();
        let content_type = answer.headers().get(CONTENT_TYPE).and_then(|value| value.to_str().ok());
        let content_type = content_type.unwrap_or("null").to_owned();
        let json = content_type
            .split(';')
            .next()
            .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("application/json"));
        let bytes = answer.bytes().await.map_err(unreachable)?;
        let read = Js::parse(&String::from_utf8_lossy(&bytes)).filter(|_| json);
        if status != StatusCode::OK {
            return Err(refusal(status, read.as_ref()));
        }
        match read {
            Some(message @ Js::Obj(_)) => Ok(message),
            _ if !json => Err(format!("unsupported content type {content_type}").into()),
            _ => Err("the server's answer is not a JSON message".into()),
        }
    }
}

/// The error in an answer; without one, what its HTTP status says.
fn refusal(status: StatusCode, body: Option<&Js>) -> Failure {
    let (code, message) = match body {
        Some(body @ Js::Obj(_)) => (body.prop("code"), body.prop("message")),
        _ => (Js::Undef, Js::Str(format!("HTTP {}", status.as_u16()))),
    };
    let message = match message {
        Js::Str(message) => message,
        _ => String::new(),
    };
    match (&code, status.as_u16()) {
        (Js::Str(code), _) if code == "not_found" => Failure::NotFound(message),
        (Js::Str(code), _) if code == "unavailable" => Failure::Unavailable(message),
        (Js::Str(_), _) => Failure::Refused(message),
        (_, 429 | 502..=504) => Failure::Unavailable(message),
        _ => Failure::Refused(message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(status: u16, body: &str) -> String {
        refusal(StatusCode::from_u16(status).unwrap(), Js::parse(body).as_ref()).to_string()
    }

    #[test]
    fn words_a_refusal_as_the_server_does() {
        assert_eq!(said(404, r#"{"code":"not_found","message":"no such chat"}"#), "no such chat");
        assert_eq!(
            said(503, r#"{"code":"unavailable","message":"starting"}"#),
            "starting. Is the CoC server running?"
        );
        assert_eq!(said(502, "<html>"), "HTTP 502. Is the CoC server running?");
        assert_eq!(said(401, "<html>"), "HTTP 401");
        assert_eq!(said(500, "{}"), "");
    }
}
