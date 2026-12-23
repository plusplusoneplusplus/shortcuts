//! Graph request shapes: URLs, message payloads, page checks and Retry-After.
//! The TypeScript client keeps the transport (fetch, tokens, abort).

use chrono::DateTime;
#[cfg(feature = "napi")]
use napi_derive::napi;
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use url::Url;

/// JavaScript `encodeURIComponent` keeps `A-Za-z0-9 - _ . ! ~ * ' ( )`.
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

pub(crate) fn enc(value: &str) -> String {
    utf8_percent_encode(value, COMPONENT).to_string()
}

fn channel_base(base: &str, team_id: &str, channel_id: &str) -> String {
    format!("{base}/teams/{}/channels/{}", enc(team_id), enc(channel_id))
}

/// `…/messages`, or `…/messages/<root>/replies` for a thread.
#[cfg_attr(feature = "napi", napi)]
pub fn graph_channel_messages_url(
    base: String,
    team_id: String,
    channel_id: String,
    root_id: Option<String>,
) -> String {
    let mut url = format!("{}/messages", channel_base(&base, &team_id, &channel_id));
    if let Some(root) = root_id.filter(|r| !r.is_empty()) {
        url.push_str(&format!("/{}/replies", enc(&root)));
    }
    url
}

/// Reply URL for one thread root.
#[cfg_attr(feature = "napi", napi)]
pub fn graph_channel_replies_url(
    base: String,
    team_id: String,
    channel_id: String,
    root_id: String,
) -> String {
    graph_channel_messages_url(base, team_id, channel_id, Some(root_id))
}

#[cfg_attr(feature = "napi", napi)]
pub fn graph_chat_messages_url(base: String, chat_id: String) -> String {
    format!("{base}/chats/{}/messages", enc(&chat_id))
}

/// `setReaction` URL of a root message, or of a reply when `reply_to` is set.
#[cfg_attr(feature = "napi", napi)]
pub fn graph_reaction_url(
    base: String,
    team_id: String,
    channel_id: String,
    message_id: String,
    reply_to: Option<String>,
) -> String {
    let root = reply_to.clone().unwrap_or_else(|| message_id.clone());
    let mut url = format!(
        "{}/messages/{}",
        channel_base(&base, &team_id, &channel_id),
        enc(&root)
    );
    if reply_to.is_some() {
        url.push_str(&format!("/replies/{}", enc(&message_id)));
    }
    url.push_str("/setReaction");
    url
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeGraphMention {
    pub aad_id: String,
    pub display_name: String,
}

/// JSON body of a message post; mentions are numbered in order.
#[cfg_attr(feature = "napi", napi)]
pub fn graph_message_payload(
    content: String,
    content_type: String,
    mentions: Option<Vec<NativeGraphMention>>,
) -> String {
    let mut body = json!({ "body": { "content": content, "contentType": content_type } });
    if let Some(list) = mentions.filter(|m| !m.is_empty()) {
        body["mentions"] = list
            .iter()
            .enumerate()
            .map(|(id, m)| {
                json!({ "id": id, "mentionText": m.display_name,
                    "mentioned": { "user": { "id": m.aad_id, "displayName": m.display_name } } })
            })
            .collect::<Vec<_>>()
            .into();
    }
    body.to_string()
}

fn same_path(a: &str, b: &str) -> bool {
    let (a, b): (Vec<&str>, Vec<&str>) = (a.split('/').collect(), b.split('/').collect());
    a.len() == b.len()
        && a.iter().zip(&b).all(|(x, y)| {
            match (
                percent_decode_str(x).decode_utf8(),
                percent_decode_str(y).decode_utf8(),
            ) {
                (Ok(x), Ok(y)) => x == y,
                _ => false,
            }
        })
}

/// The page URL to fetch: `next_link` when given, else the first page. `None`
/// when a next link leaves the expected collection, origin or credentials-free form.
#[cfg_attr(feature = "napi", napi)]
pub fn graph_page_url(
    base: String,
    team_id: String,
    channel_id: String,
    root_id: Option<String>,
    next_link: Option<String>,
    top: u32,
    expand_replies: bool,
) -> Option<String> {
    let root = root_id.filter(|r| !r.is_empty());
    let collection = graph_channel_messages_url(base.clone(), team_id, channel_id, root.clone());
    let expand = if expand_replies && root.is_none() {
        "&$expand=replies"
    } else {
        ""
    };
    let wanted = next_link.unwrap_or_else(|| format!("{collection}?$top={top}{expand}"));
    let url = Url::parse(&wanted).ok()?;
    let expected = Url::parse(&collection).ok()?;
    let origin = Url::parse(&base).ok()?.origin();
    let clean = url.origin() == origin
        && same_path(url.path(), expected.path())
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none_or(str::is_empty);
    clean.then(|| url.to_string())
}

fn parses_as_date(value: &str) -> bool {
    DateTime::parse_from_rfc3339(value).is_ok()
        || chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f").is_ok()
        || chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
}

fn message_valid(message: &Value) -> bool {
    let Some(map) = message.as_object() else {
        return false;
    };
    if !map
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.trim().is_empty())
    {
        return false;
    }
    if map.get("createdDateTime").is_some_and(|v| !v.is_string()) {
        return false;
    }
    let deleted = map.get("deletedDateTime").filter(|v| !v.is_null());
    if deleted.is_some_and(|v| !v.as_str().is_some_and(parses_as_date)) {
        return false;
    }
    match map.get("body") {
        None => true,
        Some(Value::Object(body)) => match body.get("content") {
            Some(Value::String(_)) => true,
            Some(Value::Null) => deleted.is_some(),
            _ => false,
        },
        Some(_) => false,
    }
}

/// A Graph message-list response with every field the reader relies on.
#[cfg_attr(feature = "napi", napi)]
pub fn graph_page_valid(page_json: String) -> bool {
    let Ok(page) = serde_json::from_str::<Value>(&page_json) else {
        return false;
    };
    let Some(values) = page.get("value").and_then(Value::as_array) else {
        return false;
    };
    values.iter().all(message_valid)
        && page
            .get("@odata.nextLink")
            .is_none_or(|link| link.as_str().is_some_and(|l| !l.is_empty()))
}

/// Retry-After as milliseconds: delta-seconds or an HTTP date relative to `now_ms`.
#[cfg_attr(feature = "napi", napi)]
pub fn graph_retry_after_ms(header: String, now_ms: f64) -> Option<f64> {
    let trimmed = header.trim();
    if trimmed.is_empty() {
        return None;
    }
    let delay = match trimmed.parse::<f64>() {
        Ok(seconds) if seconds.is_finite() => seconds * 1000.0,
        _ => DateTime::parse_from_rfc2822(trimmed)
            .or_else(|_| DateTime::parse_from_rfc3339(trimmed))
            .map(|date| date.timestamp_millis() as f64 - now_ms)
            .ok()?,
    };
    Some(delay.max(0.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "https://graph.microsoft.com/beta";

    #[test]
    fn urls_encode_like_encode_uri_component() {
        assert_eq!(
            graph_channel_messages_url(BASE.into(), "t 1".into(), "19:a@b".into(), None),
            format!("{BASE}/teams/t%201/channels/19%3Aa%40b/messages")
        );
        assert!(graph_channel_messages_url(
            BASE.into(),
            "t".into(),
            "c".into(),
            Some("9/1".into())
        )
        .ends_with("/messages/9%2F1/replies"));
        assert_eq!(
            graph_chat_messages_url(BASE.into(), "19:x(1)!".into()),
            format!("{BASE}/chats/19%3Ax(1)!/messages")
        );
        assert!(graph_reaction_url(
            BASE.into(),
            "t".into(),
            "c".into(),
            "2".into(),
            Some("1".into())
        )
        .ends_with("/messages/1/replies/2/setReaction"));
        assert!(
            graph_reaction_url(BASE.into(), "t".into(), "c".into(), "2".into(), None)
                .ends_with("/messages/2/setReaction")
        );
    }

    #[test]
    fn payload_numbers_mentions() {
        let payload: Value = serde_json::from_str(&graph_message_payload(
            "hi".into(),
            "html".into(),
            Some(vec![NativeGraphMention {
                aad_id: "a".into(),
                display_name: "A".into(),
            }]),
        ))
        .unwrap();
        assert_eq!(payload["mentions"][0]["id"], 0);
        assert_eq!(payload["mentions"][0]["mentioned"]["user"]["id"], "a");
        let plain: Value = serde_json::from_str(&graph_message_payload(
            "x".into(),
            "text".into(),
            Some(vec![]),
        ))
        .unwrap();
        assert!(plain.get("mentions").is_none());
    }

    #[test]
    fn page_url_accepts_only_the_expected_collection() {
        let page = |next: Option<&str>| {
            graph_page_url(
                BASE.into(),
                "t".into(),
                "c".into(),
                None,
                next.map(Into::into),
                50,
                false,
            )
        };
        assert_eq!(
            page(None).unwrap(),
            format!("{BASE}/teams/t/channels/c/messages?$top=50")
        );
        assert!(page(Some(&format!(
            "{BASE}/teams/t/channels/c/messages?$skiptoken=1"
        )))
        .is_some());
        assert!(page(Some(&format!("{BASE}/teams/t/channels/other/messages"))).is_none());
        assert!(page(Some("https://evil.test/beta/teams/t/channels/c/messages")).is_none());
        assert!(page(Some(
            "https://u:p@graph.microsoft.com/beta/teams/t/channels/c/messages"
        ))
        .is_none());
        assert!(page(Some(&format!("{BASE}/teams/t/channels/c/messages#x"))).is_none());
        assert!(page(Some("not a url")).is_none());
        let expanded =
            graph_page_url(BASE.into(), "t".into(), "c".into(), None, None, 5, true).unwrap();
        assert!(expanded.ends_with("?$top=5&$expand=replies"));
    }

    #[test]
    fn page_validation() {
        assert!(graph_page_valid(r#"{"value":[{"id":"1","createdDateTime":"2026-01-01T00:00:00Z","body":{"content":"x"}}]}"#.into()));
        assert!(graph_page_valid(r#"{"value":[{"id":"1","deletedDateTime":"2026-01-01T00:00:00Z","body":{"content":null}}]}"#.into()));
        assert!(!graph_page_valid(
            r#"{"value":[{"id":"1","body":{"content":null}}]}"#.into()
        ));
        assert!(!graph_page_valid(r#"{"value":[{"id":" "}]}"#.into()));
        assert!(!graph_page_valid(
            r#"{"value":[{"id":"1","deletedDateTime":"nope"}]}"#.into()
        ));
        assert!(!graph_page_valid(
            r#"{"value":[],"@odata.nextLink":""}"#.into()
        ));
        assert!(!graph_page_valid(r#"{"value":{}}"#.into()));
        assert!(!graph_page_valid("{".into()));
    }

    #[test]
    fn retry_after() {
        assert_eq!(graph_retry_after_ms("3".into(), 0.0), Some(3000.0));
        assert_eq!(graph_retry_after_ms(" ".into(), 0.0), None);
        assert_eq!(graph_retry_after_ms("-5".into(), 0.0), Some(0.0));
        assert_eq!(
            graph_retry_after_ms("Thu, 01 Jan 1970 00:00:10 GMT".into(), 4000.0),
            Some(6000.0)
        );
        assert_eq!(graph_retry_after_ms("soon".into(), 0.0), None);
    }
}
