//! Speech-to-text through a running Microsoft Foundry Local service.
//!
//! Only a loopback endpoint is accepted, so audio stays on this machine. The
//! endpoint is discovered with `foundry service status`, whose output names
//! the service URL; Foundry Local picks its port at start-up.

use std::time::Duration;

use super::proc::{self, Multipart, RunOutcome, Tail};
use super::whisper::{is_loopback_url, parse_foundry_endpoint, pick_foundry_whisper_model};

const STATUS_TIMEOUT: Duration = Duration::from_secs(10);

/// The service's base URL from `foundry service status`, when it runs here.
pub fn discover_foundry_endpoint() -> Option<String> {
    let (out, err) = (Tail::new(0), Tail::new(0));
    match proc::run(
        "foundry",
        &["service".into(), "status".into()],
        None,
        STATUS_TIMEOUT,
        out,
        err.clone(),
    ) {
        RunOutcome::SpawnFailed(_) => None,
        RunOutcome::TimedOut { stdout } => {
            if stdout.is_empty() {
                None
            } else {
                parse_foundry_endpoint(&format!("{stdout}\n{}", err.text()))
            }
        }
        RunOutcome::Exited { code, stdout, stderr } => {
            if code != Some(0) && stdout.is_empty() {
                None
            } else {
                parse_foundry_endpoint(&format!("{stdout}\n{stderr}"))
            }
        }
    }
}

/// Transcribe a WAV clip on the Foundry Local service at `endpoint`.
pub fn transcribe_with_foundry(
    endpoint: &str,
    model: &str,
    wav: &[u8],
    prompt: Option<&str>,
) -> Result<String, String> {
    if !is_loopback_url(endpoint)? {
        return Err("Foundry Local endpoint must be on localhost".into());
    }
    let rt = proc::runtime()?;
    let _enter = rt.enter();
    let client = proc::http_client(true, None)?;
    rt.block_on(async {
        let res = client.get(format!("{endpoint}/v1/models")).send().await.map_err(|_| proc::FETCH_FAILED.to_owned())?;
        let ids: Vec<String> = if res.status().is_success() {
            let text = res.text().await.map_err(|e| e.to_string())?;
            let models: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
            models
                .get("data")
                .and_then(|d| d.as_array())
                .map(|items| items.iter().filter_map(|m| m.get("id")?.as_str().map(str::to_owned)).collect())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let Some(picked) = pick_foundry_whisper_model(&ids, model) else {
            return Err(format!(
                "No Whisper model is available in Foundry Local. Download one first, for example: foundry model download {model}"
            ));
        };
        let mut form = Multipart::new().text("model", &picked).file("file", "clip.wav", "audio/wav", wav);
        if let Some(prompt) = prompt.filter(|p| !p.is_empty()) {
            form = form.text("prompt", prompt);
        }
        let (content_type, body) = form.finish();
        let res = client
            .post(format!("{endpoint}/v1/audio/transcriptions"))
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(body)
            .send()
            .await
            .map_err(|_| proc::FETCH_FAILED.to_owned())?;
        let status = res.status();
        let body = res.text().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!("Foundry Local transcription failed: HTTP {}", status.as_u16()));
        }
        if let Ok(serde_json::Value::Object(parsed)) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(text) = parsed.get("text").and_then(|t| t.as_str()) {
                return Ok(super::js::trim(text).to_owned());
            }
        }
        Ok(super::js::trim(&body).to_owned())
    })
}
