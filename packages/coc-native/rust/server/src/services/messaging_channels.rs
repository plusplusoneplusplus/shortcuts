//! The Teams channel methods of `coc.v1.MessagingService`, over
//! [`Graph`](crate::teams_chats::channels::Graph). The Node implementation is
//! coc's `server/rpc/messaging-channels.ts`.

use std::borrow::Cow;
use std::sync::LazyLock;

use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use base64::engine::DecodePaddingMode;
use base64::{alphabet, Engine};
use chrono::{DateTime, Utc};
use coc_api::v1::{
    ChannelPost, ChatMessage, ListChannelPostsRequest, ListChannelPostsResponse,
    ListPostRepliesRequest, ListPostRepliesResponse, ListTeamsRequest, ListTeamsResponse,
    MessagingState, SendChannelMessageRequest, SendChannelMessageResponse,
};
use coc_connector::graph_images::graph_decode_html_entities;
use coc_native_core::github::request::encode_uri_component;
use coc_native_core::schedules::js_trim;
use regex::Regex;
use serde_json::Value;

use super::messaging_service::{invalid, required, time, Answered};
use super::{Code, ConnectError};
use crate::teams_chats::channels::{sign_in_again, Access, Graph};
use crate::teams_chats::TeamsChats;

/// Replies shown under each post in a channel page.
const LATEST_REPLIES: usize = 3;
/// Longest text a channel message may be sent with, in UTF-16 units.
const MAX_SEND_TEXT: usize = 28_000;
/// Longest message text answered, in UTF-16 units.
const MAX_TEXT: usize = 20_000;
/// Page tokens start with this; the rest is Graph's next link.
const PAGE_TOKEN: &str = "graph:";
const BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::URL_SAFE,
    GeneralPurposeConfig::new()
        .with_encode_padding(false)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

fn graph(chats: &TeamsChats) -> Answered<Box<Graph>> {
    let not_ready = |message: &str| Err(ConnectError::new(Code::FailedPrecondition, message));
    match chats.channels() {
        Access::Ready(graph) => Ok(graph),
        Access::SignedOut => Err(sign_in_again().into()),
        Access::Off => not_ready("Teams messages are turned off in Admin > Teams"),
        Access::NotSetUp => not_ready(
            "Teams channels are not set up: add the tenant ID in Admin > Teams and sign in",
        ),
    }
}

pub async fn list_teams(
    chats: TeamsChats,
    request: ListTeamsRequest,
) -> Answered<ListTeamsResponse> {
    let (state, teams) = match chats.channels() {
        Access::Off | Access::NotSetUp => (MessagingState::NotConfigured, Vec::new()),
        Access::SignedOut => (MessagingState::SignedOut, Vec::new()),
        Access::Ready(graph) => {
            (MessagingState::Ready, chats.teams(&graph, request.refresh).await?)
        }
    };
    Ok(ListTeamsResponse { state: state.into(), teams })
}

pub async fn list_posts(
    chats: TeamsChats,
    request: ListChannelPostsRequest,
) -> Answered<ListChannelPostsResponse> {
    let team = required(&request.team_id, "team_id")?;
    let channel = required(&request.channel_id, "channel_id")?;
    let next_link = next_link(&request.page_token)?;
    let graph = graph(&chats)?;
    let page = graph.posts(team, channel, next_link).await?;
    let conversation = conversation_id(team, channel);
    let posts = page.posts.into_iter().map(|mut post| {
        let mut replies = match post["replies"].take() {
            Value::Array(replies) => replies,
            _ => Vec::new(),
        };
        sort_oldest_first(&mut replies);
        let root = post["id"].as_str().unwrap_or_default();
        let latest = &replies[replies.len().saturating_sub(LATEST_REPLIES)..];
        ChannelPost {
            latest_replies: latest
                .iter()
                .map(|reply| message(&graph, reply, &conversation, root))
                .collect(),
            reply_count: replies.len() as i32,
            message: Some(message(&graph, &post, &conversation, "")),
        }
    });
    Ok(ListChannelPostsResponse {
        posts: posts.collect(),
        next_page_token: page
            .next_link
            .map_or_else(String::new, |link| format!("{PAGE_TOKEN}{}", BASE64.encode(link))),
    })
}

pub async fn list_replies(
    chats: TeamsChats,
    request: ListPostRepliesRequest,
) -> Answered<ListPostRepliesResponse> {
    let team = required(&request.team_id, "team_id")?;
    let channel = required(&request.channel_id, "channel_id")?;
    let post = required(&request.post_id, "post_id")?;
    let graph = graph(&chats)?;
    let mut replies = graph.replies(team, channel, post).await?;
    sort_oldest_first(&mut replies);
    let conversation = conversation_id(team, channel);
    let replies = replies.iter().map(|reply| message(&graph, reply, &conversation, post));
    Ok(ListPostRepliesResponse { replies: replies.collect() })
}

pub async fn send_to_channel(
    chats: TeamsChats,
    request: SendChannelMessageRequest,
) -> Answered<SendChannelMessageResponse> {
    let team = required(&request.team_id, "team_id")?;
    let channel = required(&request.channel_id, "channel_id")?;
    let text = required(js_trim(&request.text), "text")?;
    if text.encode_utf16().count() > MAX_SEND_TEXT {
        return Err(invalid(format!("text is longer than {MAX_SEND_TEXT} characters")));
    }
    let reply_to = Some(request.reply_to_id.as_str()).filter(|id| !id.is_empty());
    let message_id = graph(&chats)?.send(team, channel, text, reply_to).await?;
    Ok(SendChannelMessageResponse { message_id })
}

/// coc-api's `channelConversationId`, for Teams.
fn conversation_id(team: &str, channel: &str) -> String {
    format!("channel/{}/{}", encode_uri_component(team), encode_uri_component(channel))
}

fn next_link(token: &str) -> Answered<Option<String>> {
    if token.is_empty() {
        return Ok(None);
    }
    let link = token.strip_prefix(PAGE_TOKEN).and_then(|link| BASE64.decode(link).ok());
    let link = link.and_then(|link| String::from_utf8(link).ok());
    link.map(Some)
        .ok_or_else(|| invalid("page token is not valid; list again from the start"))
}

fn date(message: &Value, name: &str) -> Option<DateTime<Utc>> {
    let text = message[name].as_str()?;
    DateTime::parse_from_rfc3339(text).ok().map(|at| at.to_utc())
}

fn sort_oldest_first(messages: &mut [Value]) {
    messages.sort_by_key(|message| {
        date(message, "createdDateTime").map_or(0, |at| at.timestamp_millis())
    });
}

fn message(graph: &Graph, message: &Value, conversation: &str, root: &str) -> ChatMessage {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let deleted = message["deletedDateTime"].as_str().is_some_and(|at| !at.is_empty());
    let edited = !deleted && message["lastModifiedDateTime"] != message["createdDateTime"];
    let (body, truncated) =
        if deleted { (String::new(), false) } else { plain_text(&message["body"]) };
    let sender = &message["from"]["user"];
    let sender_id = text(&sender["id"]);
    ChatMessage {
        id: text(&message["id"]),
        conversation_id: conversation.to_owned(),
        thread_root_id: root.to_owned(),
        sender_name: text(&sender["displayName"]),
        from_me: !sender_id.is_empty() && graph.is_me(&sender_id),
        sender_id,
        sent_at: date(message, "createdDateTime").map(time),
        edited_at: date(message, "lastModifiedDateTime").filter(|_| edited).map(time),
        deleted,
        text: body,
        truncated,
        ..ChatMessage::default()
    }
}

/// A message body as plain text (line breaks kept, tags dropped, entities
/// decoded), and whether it was cut.
fn plain_text(body: &Value) -> (String, bool) {
    static STEPS: LazyLock<[(Regex, &str); 4]> = LazyLock::new(|| {
        [
            (r"(?i)<br\s*/?>", "\n"),
            (r"(?i)</(p|div|li|h[1-6]|tr)>", "\n"),
            (r"(?i)<attachment\b[^>]*>\s*</attachment>", ""),
            (r"<[^>]*>", ""),
        ]
        .map(|(pattern, with)| (Regex::new(pattern).expect("a valid pattern"), with))
    });
    static BLANK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n{3,}").expect("valid"));
    let content = body["content"].as_str().unwrap_or_default();
    let plain = if body["contentType"] == "text" {
        content.to_owned()
    } else {
        let bare = STEPS.iter().fold(Cow::Borrowed(content), |text, (pattern, with)| {
            Cow::Owned(pattern.replace_all(&text, *with).into_owned())
        });
        graph_decode_html_entities(bare.into_owned())
    };
    let plain = plain.replace("\r\n", "\n").replace('\r', "\n");
    let plain = BLANK.replace_all(&plain, "\n\n");
    let plain = js_trim(&plain);
    let mut units = 0;
    let end = plain.char_indices().find(|(_, c)| {
        units += c.len_utf16();
        units > MAX_TEXT
    });
    match end {
        Some((at, _)) => (plain[..at].to_owned(), true),
        None => (plain.to_owned(), false),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn html_becomes_plain_text() {
        let text = |kind: &str, content: &str| {
            plain_text(&json!({ "contentType": kind, "content": content }))
        };
        let html = "<div>Hi&nbsp;<at id=\"0\">Sam</at></div><div>line<br>two</div>\
            <attachment id=\"a\"></attachment>\r\n\n\n";
        assert_eq!(text("html", html), ("Hi Sam\nline\ntwo".to_owned(), false));
        assert_eq!(text("text", "<b>x</b>"), ("<b>x</b>".to_owned(), false));
        let long = "a".repeat(MAX_TEXT);
        assert_eq!(text("html", &long), (long.clone(), false));
        // Never half of a character.
        let cut = text("html", &format!("{}\u{1F600}", &long[1..]));
        assert_eq!(cut, (long[1..].to_owned(), true));
    }
}
