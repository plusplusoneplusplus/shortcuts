//! The network side of skill installs: `gh` through the shell and plain HTTP
//! GET, behind [`Remote`] so tests can answer from a table.
//!
//! [`NodeRemote`] keeps the old TypeScript behaviour: `gh --version` checked
//! once per process, commands run through the shell like Node's `exec` (30 s,
//! `Command failed: <cmd>\n<stderr>`), HTTP with `User-Agent: Pipeline-Core`
//! and `Accept: application/json`, no proxy (Node's `https` used none), a 30 s
//! timeout, redirects followed (up to 5) only by downloads, and non-2xx
//! answers failing as `HTTP <status>: <first 200 units of the body>`.

use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;

/// What the scanner, installer and ClawHub lookup need from the outside.
pub trait Remote: Sync {
    /// Whether `gh --version` succeeds (cached by the real implementation).
    fn gh_available(&self) -> bool;
    /// `execAsync(command)`: stdout, or the error message.
    fn exec(&self, command: &str) -> Result<String, String>;
    /// `httpGetJson(url)`: the parsed body, or the error message.
    fn get_json(&self, url: &str) -> Result<Value, String>;
    /// `httpDownload(url)`: the body as text, or the error message.
    fn download(&self, url: &str) -> Result<String, String>;
}

static GH_AVAILABLE: Mutex<Option<bool>> = Mutex::new(None);

/// Forget the cached `gh --version` answer.
pub fn reset_gh_cache() {
    *GH_AVAILABLE.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REDIRECTS: usize = 5;

/// The real remote.
pub struct NodeRemote;

fn runtime() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())
}

/// The innermost cause of a transport error, as Node reported its socket errors.
fn transport_message(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return "Request timed out".into();
    }
    let mut message = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        message = cause.to_string();
        source = cause.source();
    }
    message
}

/// The first `n` UTF-16 code units of `text` (`String.prototype.substring`).
fn utf16_prefix(text: &str, n: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

struct Response {
    status: u16,
    location: Option<String>,
    body: String,
}

async fn http_get(client: &reqwest::Client, url: &str) -> Result<Response, String> {
    let response = client
        .get(url)
        .header("User-Agent", "Pipeline-Core")
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| transport_message(&e))?;
    let status = response.status().as_u16();
    let location =
        response.headers().get("location").and_then(|v| v.to_str().ok()).map(str::to_owned);
    let bytes = response.bytes().await.map_err(|e| transport_message(&e))?;
    Ok(Response { status, location, body: String::from_utf8_lossy(&bytes).into_owned() })
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(TIMEOUT)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())
}

impl Remote for NodeRemote {
    fn gh_available(&self) -> bool {
        let mut cached = GH_AVAILABLE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(available) = *cached {
            return available;
        }
        let available = self.exec("gh --version").is_ok();
        *cached = Some(available);
        available
    }

    fn exec(&self, command: &str) -> Result<String, String> {
        let options = coc_base::exec::ExecOptions::default();
        let result = runtime()?.block_on(coc_base::exec::exec(command, &options));
        match result {
            Ok(output) => Ok(output.stdout),
            // Node's message for a non-zero exit: the command, then stderr as is.
            Err(error) if error.exit_code.is_some() => {
                Err(format!("Command failed: {command}\n{}", error.stderr))
            }
            Err(error) => Err(error.message),
        }
    }

    fn get_json(&self, url: &str) -> Result<Value, String> {
        let client = client()?;
        let response = runtime()?.block_on(http_get(&client, url))?;
        if (200..300).contains(&response.status) {
            return serde_json::from_str(&response.body).map_err(|e| e.to_string());
        }
        Err(format!("HTTP {}: {}", response.status, utf16_prefix(&response.body, 200)))
    }

    fn download(&self, url: &str) -> Result<String, String> {
        let client = client()?;
        let rt = runtime()?;
        let mut current = url.to_owned();
        for _ in 0..MAX_REDIRECTS {
            let response = rt.block_on(http_get(&client, &current))?;
            if (300..400).contains(&response.status) {
                if let Some(location) = response.location {
                    current = location;
                    continue;
                }
            }
            if (200..300).contains(&response.status) {
                return Ok(response.body);
            }
            return Err(format!("HTTP {}: {}", response.status, utf16_prefix(&response.body, 200)));
        }
        Err(format!("Too many redirects (max: {MAX_REDIRECTS})"))
    }
}

/// Node's lenient `Buffer.from(text, 'base64')`, decoded as UTF-8: both
/// alphabets, anything else (line breaks) skipped, stops at `=`.
pub fn decode_base64_text(text: &str) -> String {
    let mut bits: u32 = 0;
    let mut count = 0;
    let mut bytes = Vec::new();
    for c in text.chars() {
        let value = match c {
            'A'..='Z' => c as u32 - 'A' as u32,
            'a'..='z' => c as u32 - 'a' as u32 + 26,
            '0'..='9' => c as u32 - '0' as u32 + 52,
            '+' | '-' => 62,
            '/' | '_' => 63,
            '=' => break,
            _ => continue,
        };
        bits = (bits << 6) | value;
        count += 6;
        if count >= 8 {
            count -= 8;
            bytes.push((bits >> count) as u8);
            bits &= (1 << count) - 1;
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_is_lenient() {
        assert_eq!(decode_base64_text("aGVs\nbG8="), "hello");
        assert_eq!(decode_base64_text("aGVsbG8"), "hello");
        assert_eq!(decode_base64_text("aGk=junk"), "hi");
        assert_eq!(decode_base64_text(""), "");
        assert_eq!(utf16_prefix("a😀b", 2), "a\u{FFFD}");
    }
}
