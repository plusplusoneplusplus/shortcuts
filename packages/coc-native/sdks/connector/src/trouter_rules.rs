//! Trouter frame parsing and recovery rules. Notifications carry no
//! admission authority: this module only reads what a frame says. The owner
//! decides whether a conversation is of interest.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::DateTime;
#[cfg(feature = "napi")]
use napi_derive::napi;
use percent_encoding::percent_decode_str;
use serde_json::{Map, Value};
use url::Url;

const MAX_FRAME: usize = 256 * 1024;

fn fail<T>(message: &str) -> Result<T, String> {
    Err(message.into())
}

/// JSON text is parsed first; anything but an object reads as empty.
fn object(value: Option<&Value>) -> Result<Map<String, Value>, String> {
    let parsed;
    let value = match value {
        Some(Value::String(text)) => {
            parsed = serde_json::from_str::<Value>(text).map_err(|e| e.to_string())?;
            Some(&parsed)
        }
        other => other,
    };
    Ok(match value {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    })
}

/// The first non-empty string of at most 4096 UTF-16 units.
fn text(values: &[Option<&Value>]) -> Option<String> {
    values
        .iter()
        .flatten()
        .filter_map(|v| v.as_str())
        .find(|s| !s.is_empty() && s.encode_utf16().count() <= 4096)
        .map(str::to_owned)
}

fn conversation(value: &str) -> Result<String, String> {
    let bytes = value.as_bytes();
    let malformed = bytes.iter().enumerate().any(|(i, b)| {
        *b == b'%'
            && !(bytes.get(i + 1).is_some_and(u8::is_ascii_hexdigit)
                && bytes.get(i + 2).is_some_and(u8::is_ascii_hexdigit))
    });
    if malformed {
        return fail("URI malformed");
    }
    let decoded = percent_decode_str(value)
        .decode_utf8()
        .map_err(|_| "URI malformed".to_string())?
        .into_owned();
    let inner = decoded.split("/conversations/").nth(1).unwrap_or(&decoded);
    let cut = ["/messages/", ";messageid=", "?", "#"]
        .iter()
        .filter_map(|marker| inner.find(marker))
        .min()
        .unwrap_or(inner.len());
    Ok(inner[..cut].to_owned())
}

fn is_guid(value: &str) -> bool {
    let groups: Vec<&str> = value.split('-').collect();
    groups.len() == 5
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(&groups)
            .all(|(len, g)| g.len() == *len && g.bytes().all(|b| b.is_ascii_hexdigit()))
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeTrouterAccount {
    pub tenant_id: String,
    pub object_id: String,
}

/// Tenant and object identity of a reader token; `None` unless both are GUIDs.
#[cfg_attr(feature = "napi", napi)]
pub fn trouter_account(token: String) -> Option<NativeTrouterAccount> {
    let payload = URL_SAFE_NO_PAD.decode(token.split('.').nth(1)?).ok()?;
    let claims = object(Some(&Value::String(String::from_utf8(payload).ok()?))).ok()?;
    let tid = claims.get("tid")?.as_str()?;
    let oid = claims.get("oid")?.as_str()?;
    (is_guid(tid) && is_guid(oid)).then(|| NativeTrouterAccount {
        tenant_id: tid.to_lowercase(),
        object_id: oid.to_lowercase(),
    })
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeTrouterMessage {
    /// `message` for a new message, `update` for a reaction update.
    pub kind: String,
    pub conversation_id: String,
    pub root_message_id: Option<String>,
    pub message_id: Option<String>,
    pub emotions_json: Option<String>,
    pub event_time_json: Option<String>,
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeTrouterFrame {
    pub send: Vec<String>,
    pub registration_path: Option<String>,
    pub message_loss: bool,
    pub message: Option<NativeTrouterMessage>,
}

fn valid_source_chat(id: &str) -> bool {
    id == "48:notes"
        || id.strip_prefix("19:").is_some_and(|rest| {
            ["@thread.v2", "@unq.gbl.spaces"].iter().any(|suffix| {
                rest.strip_suffix(suffix).is_some_and(|name| {
                    !name.is_empty()
                        && !name
                            .chars()
                            .any(|c| c.is_whitespace() || "/\\?#".contains(c))
                })
            })
        })
}

/// Reads one frame. Errors mean the connection must be dropped.
pub fn parse_frame(raw: &str) -> Result<NativeTrouterFrame, String> {
    if raw.len() > MAX_FRAME {
        return fail("Trouter frame exceeds limit");
    }
    let mut parts = raw.splitn(4, ':');
    let (kind, ack, third) = (parts.next().unwrap_or(""), parts.next(), parts.next());
    let payload = parts.next();
    if kind.len() != 1
        || !matches!(kind.as_bytes()[0], b'0'..=b'8')
        || ack.is_none()
        || third.is_none()
    {
        return fail("Invalid Trouter frame");
    }
    let ack = ack.unwrap_or("");
    let mut frame = NativeTrouterFrame {
        send: vec![],
        registration_path: None,
        message_loss: false,
        message: None,
    };
    match kind {
        "0" | "7" => return fail("Trouter disconnected"),
        "2" => frame.send.push("2::".into()),
        "5" => {
            let event = object(Some(&Value::String(payload.unwrap_or("").into())))?;
            if ack.len() > 1
                && ack.ends_with('+')
                && ack[..ack.len() - 1].bytes().all(|b| b.is_ascii_digit())
            {
                frame.send.push(format!("6:::{}+[]", &ack[..ack.len() - 1]));
            }
            match event.get("name").and_then(Value::as_str) {
                Some("trouter.connected") => {
                    let first = event
                        .get("args")
                        .and_then(Value::as_array)
                        .and_then(|a| a.first());
                    let connection = object(first)?;
                    let path = text(&[connection.get("surl"), connection.get("url")]);
                    let Some(path) = path.filter(|p| !p.chars().any(|c| c <= '\u{1f}')) else {
                        return fail("Invalid Trouter registration path");
                    };
                    let url = Url::parse(&path)
                        .map_err(|_| "Invalid Trouter registration path".to_string())?;
                    if !matches!(url.scheme(), "https" | "wss")
                        || !url.username().is_empty()
                        || url.password().is_some()
                    {
                        return fail("Invalid Trouter registration path");
                    }
                    frame.registration_path = Some(path);
                }
                Some("trouter.message_loss") => frame.message_loss = true,
                _ => {}
            }
        }
        "3" => read_request(payload, &mut frame)?,
        _ => {}
    }
    Ok(frame)
}

/// [`parse_frame`] for the TypeScript client.
#[cfg(feature = "napi")]
#[napi]
pub fn trouter_parse_frame(raw: String) -> Result<NativeTrouterFrame, napi::Error> {
    parse_frame(&raw).map_err(napi::Error::from_reason)
}

fn read_request(payload: Option<&str>, frame: &mut NativeTrouterFrame) -> Result<(), String> {
    let request = object(Some(&Value::String(payload.unwrap_or("").into())))?;
    let id = match request.get("id") {
        Some(id @ (Value::String(_) | Value::Number(_))) => id.to_string(),
        _ => return fail("Invalid Trouter request"),
    };
    frame
        .send
        .push(format!(r#"3:::{{"id":{id},"status":200,"headers":{{}}}}"#));
    let body = object(request.get("body"))?;
    if text(&[body.get("type")])
        .map(|t| t.to_lowercase())
        .as_deref()
        != Some("eventmessage")
    {
        return Ok(());
    }
    let resource_type = text(&[body.get("resourceType")]).map(|t| t.to_lowercase());
    let Some(resource_type) = resource_type.filter(|t| t == "newmessage" || t == "messageupdate")
    else {
        return Ok(());
    };
    let resource = object(body.get("resource"))?;
    let properties = object(resource.get("properties"))?;
    let activity = object(properties.get("activity"))?;
    let source = text(&[activity.get("sourceThreadId")]);
    let stream = text(&[
        resource.get("to"),
        body.get("to"),
        resource.get("conversationLink"),
        body.get("conversationLink"),
        body.get("resourceLink"),
    ]);
    let id = match (source, stream) {
        (Some(source), _) => Some(conversation(&source)?),
        (None, Some(stream)) => Some(conversation(&stream)?),
        _ => None,
    };
    let Some(id) = id.filter(|id| !id.is_empty()) else {
        return Ok(());
    };
    if id.to_lowercase().starts_with("48:") && id != "48:notes" {
        return Ok(());
    }
    let root = text(&[
        activity.get("sourceReplyChainId"),
        body.get("parentmessageid"),
        body.get("parentMessageId"),
        resource.get("parentmessageid"),
        resource.get("parentMessageId"),
        resource.get("replyToId"),
    ]);
    if resource_type == "newmessage" {
        frame.message = Some(NativeTrouterMessage {
            kind: "message".into(),
            conversation_id: id,
            root_message_id: root,
            message_id: None,
            emotions_json: None,
            event_time_json: None,
        });
        return Ok(());
    }
    let message_id = text(&[resource.get("id")]);
    if let (Some(message_id), Some(emotions)) = (message_id, properties.get("emotions")) {
        let bad = message_id.chars().any(|c| c <= ' ' || "/\\?#".contains(c));
        if !bad && valid_source_chat(&id) {
            frame.message = Some(NativeTrouterMessage {
                kind: "update".into(),
                conversation_id: id,
                root_message_id: root,
                message_id: Some(message_id),
                emotions_json: Some(emotions.to_string()),
                event_time_json: body.get("time").map(Value::to_string),
            });
        }
    }
    Ok(())
}

/// The safe text of a failure code.
#[cfg_attr(feature = "napi", napi)]
pub fn trouter_failure_message(code: String) -> String {
    match code.as_str() {
        "credentials" => "IC3 credential unavailable or invalid; verify Azure CLI sign-in and reader account identity",
        "authentication" => "Trouter authentication rejected; verify IC3 account permissions",
        "socket" => "Trouter socket unavailable; fallback reads remain active",
        "disconnected" => "Trouter disconnected; fallback reads remain active",
        "protocol" => "Trouter protocol failure; fallback reads remain active",
        "heartbeat-timeout" => "Trouter heartbeat timed out; fallback reads remain active",
        "registration-timeout" => "Trouter registration timed out; fallback reads remain active",
        "registration-rejected" => "Trouter registration rejected; verify account permissions",
        "registration-unavailable" => "Trouter registrar unavailable; fallback reads remain active",
        "rate-limited" => "Trouter registration throttled; reconnect respects Retry-After",
        _ => "Trouter failure",
    }
    .into()
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeRegistrarFailure {
    pub code: String,
    pub retry_after_ms: f64,
}

/// Failure of a registrar reply. Only a throttle (429) with a readable
/// Retry-After asks the next attempt to wait.
#[cfg_attr(feature = "napi", napi)]
pub fn trouter_registrar_failure(
    status: u32,
    retry_after: Option<String>,
    now_ms: f64,
) -> NativeRegistrarFailure {
    let code = match status {
        401 | 403 => "authentication",
        429 => "rate-limited",
        _ => "registration-rejected",
    };
    let delay = retry_after.as_deref().map(|value| {
        let numeric = {
            let (whole, frac) = value
                .split_once('.')
                .map_or((value, None), |(w, f)| (w, Some(f)));
            !whole.is_empty()
                && whole.bytes().all(|b| b.is_ascii_digit())
                && frac.is_none_or(|f| !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()))
        };
        if numeric {
            value.parse::<f64>().ok().map(|s| s * 1000.0)
        } else {
            DateTime::parse_from_rfc2822(value.trim())
                .or_else(|_| DateTime::parse_from_rfc3339(value.trim()))
                .ok()
                .map(|d| d.timestamp_millis() as f64 - now_ms)
        }
    });
    let retry = match (status, delay) {
        (429, Some(Some(ms))) => ms.max(0.0),
        _ => 0.0,
    };
    NativeRegistrarFailure {
        code: code.into(),
        retry_after_ms: retry,
    }
}

/// Reconnect delay: exponential with a 30s cap and jitter in `[0.5, 1)`,
/// never below the registrar's Retry-After. `jitter` is in `[0, 1)`.
#[cfg_attr(feature = "napi", napi)]
pub fn trouter_retry_delay_ms(failures: u32, retry_after_ms: f64, jitter: f64) -> f64 {
    let cap = (500.0 * 2f64.powi(failures.min(8) as i32)).min(30_000.0);
    retry_after_ms.max((cap * (0.5 + jitter * 0.5)).round())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(raw: &str) -> NativeTrouterFrame {
        parse_frame(raw).unwrap()
    }

    fn message_frame(body: &str) -> String {
        format!("3:::{{\"id\":7,\"body\":{body}}}")
    }

    #[test]
    fn control_frames() {
        assert_eq!(parse("2::").send, vec!["2::"]);
        assert!(trouter_parse_frame("0::".into()).is_err());
        assert!(trouter_parse_frame("7::".into()).is_err());
        assert!(trouter_parse_frame("9::".into()).is_err());
        assert!(trouter_parse_frame("nope".into()).is_err());
        assert!(trouter_parse_frame(message_frame(
            r#"{"type":"eventmessage","resourceType":"newmessage","resource":{"to":"%ZZ"}}"#
        ))
        .is_err());
        assert!(trouter_parse_frame(format!("1::{}", "x".repeat(MAX_FRAME))).is_err());
        assert!(parse("1::").send.is_empty());
    }

    #[test]
    fn events_ack_and_register() {
        let frame =
            parse(r#"5:12+::{"name":"trouter.connected","args":[{"surl":"https://x.example/p"}]}"#);
        assert_eq!(frame.send, vec!["6:::12+[]"]);
        assert_eq!(
            frame.registration_path.as_deref(),
            Some("https://x.example/p")
        );
        assert!(parse(r#"5:::{"name":"trouter.message_loss"}"#).message_loss);
        for bad in [
            r#"5:::{"name":"trouter.connected","args":[{}]}"#,
            r#"5:::{"name":"trouter.connected","args":[{"url":"http://x.example"}]}"#,
            r#"5:::{"name":"trouter.connected","args":[{"url":"https://u:p@x.example"}]}"#,
            "5:::",
        ] {
            assert!(trouter_parse_frame(bad.into()).is_err(), "{bad}");
        }
    }

    #[test]
    fn requests_answer_and_report_messages() {
        let frame = parse(&message_frame(
            r#"{"type":"EventMessage","resourceType":"NewMessage","resource":{"to":"https://x/v1/users/ME/conversations/19:abc@thread.v2/messages/9","parentMessageId":"5"}}"#,
        ));
        assert_eq!(
            frame.send,
            vec![r#"3:::{"id":7,"status":200,"headers":{}}"#]
        );
        let message = frame.message.unwrap();
        assert_eq!(
            (message.kind.as_str(), message.conversation_id.as_str()),
            ("message", "19:abc@thread.v2")
        );
        assert_eq!(message.root_message_id.as_deref(), Some("5"));
        assert!(parse(&message_frame(r#"{"type":"other"}"#))
            .message
            .is_none());
        assert!(trouter_parse_frame("3:::{}".into()).is_err());
        let other_chat = parse(&message_frame(
            r#"{"type":"eventmessage","resourceType":"newmessage","resource":{"properties":{"activity":{"sourceThreadId":"48:calls"}}}}"#,
        ));
        assert!(other_chat.message.is_none());
    }

    #[test]
    fn reaction_updates_need_a_valid_chat_and_emotions() {
        let body = |chat: &str, extra: &str| {
            message_frame(&format!(
                r#"{{"type":"EventMessage","resourceType":"MessageUpdate","time":"t","resource":{{"id":"77","to":"{chat}","properties":{{{extra}}}}}}}"#
            ))
        };
        let update = parse(&body("19:a@thread.v2", r#""emotions":[]"#))
            .message
            .unwrap();
        assert_eq!(
            (update.kind.as_str(), update.message_id.as_deref()),
            ("update", Some("77"))
        );
        assert_eq!(update.emotions_json.as_deref(), Some("[]"));
        assert_eq!(update.event_time_json.as_deref(), Some("\"t\""));
        assert!(parse(&body("19:a@thread.v2", "")).message.is_none());
        assert!(parse(&body("19:a b@thread.v2", r#""emotions":[]"#))
            .message
            .is_none());
        assert!(parse(&body("48:notes", r#""emotions":null"#))
            .message
            .is_some());
    }

    #[test]
    fn accounts() {
        let part = |s: &str| URL_SAFE_NO_PAD.encode(s);
        let token = format!(
            "h.{}.s",
            part(r#"{"tid":"11111111-1111-4111-8111-111111111111","oid":"22222222-2222-4222-8222-222222222222"}"#.to_uppercase().to_lowercase().as_str())
        );
        assert_eq!(
            trouter_account(token).unwrap().object_id,
            "22222222-2222-4222-8222-222222222222"
        );
        assert!(trouter_account(format!("h.{}.s", part(r#"{"tid":"x","oid":"y"}"#))).is_none());
        assert!(trouter_account("nope".into()).is_none());
    }

    #[test]
    fn recovery_rules() {
        let f = trouter_registrar_failure(429, Some("3".into()), 0.0);
        assert_eq!(
            (f.code.as_str(), f.retry_after_ms),
            ("rate-limited", 3000.0)
        );
        assert_eq!(
            trouter_registrar_failure(500, Some("3".into()), 0.0).retry_after_ms,
            0.0
        );
        assert_eq!(
            trouter_registrar_failure(429, Some("1.5".into()), 0.0).retry_after_ms,
            1500.0
        );
        assert_eq!(
            trouter_registrar_failure(429, Some("junk".into()), 0.0).retry_after_ms,
            0.0
        );
        assert_eq!(
            trouter_registrar_failure(403, None, 0.0).code,
            "authentication"
        );
        assert_eq!(trouter_retry_delay_ms(0, 0.0, 0.0), 250.0);
        assert_eq!(trouter_retry_delay_ms(20, 0.0, 0.998), 29_970.0);
        assert_eq!(trouter_retry_delay_ms(0, 9000.0, 0.5), 9000.0);
        assert!(trouter_failure_message("socket".into()).contains("socket"));
    }
}
