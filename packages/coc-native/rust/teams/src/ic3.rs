//! Experimental private chatsvc API. Regions are explicit; requests never cross regions.
use crate::{
    constants::ic3::{ROSTER_VIEW, SELF_CHAT_ID},
    normalize::{self, protocol, string},
    session::OperationContext,
    *,
};
use serde_json::{json, Value};

mod writes;
pub use writes::{Ic3Client, MessageReceipt, WriteCredential};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Region {
    Americas,
    EuropeMiddleEastAfrica,
    AsiaPacific,
}
impl Region {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Americas => "amer",
            Self::EuropeMiddleEastAfrica => "emea",
            Self::AsiaPacific => "apac",
        }
    }
}
/// Explicit IC3 message destination. Authorization and recipient policy belong to the caller.
pub struct MessageTarget {
    pub conversation_id: ChatId,
    pub thread_root_id: Option<MessageId>,
}

/// A protocol reaction key, independent of task or acknowledgment semantics.
pub struct ReactionKey(String);
impl ReactionKey {
    pub fn new(value: impl Into<String>) -> Result<Self> {
        let value = value.into();
        if value.is_empty()
            || value.len() > 128
            || !value
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_')
        {
            return Err(Error::new(ErrorCode::InvalidTarget));
        }
        Ok(Self(value))
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

pub(crate) fn chat_kind(properties: &Value) -> Option<ChatKind> {
    match (
        properties["threadType"].as_str(),
        properties["productThreadType"].as_str(),
    ) {
        (Some("chat"), Some("OneToOneChat")) => Some(ChatKind::OneOnOne),
        (Some("chat"), Some("Chat")) => Some(ChatKind::Group),
        (Some("meeting"), Some("Meeting")) => Some(ChatKind::Meeting),
        _ => None,
    }
}

impl Session {
    /// Read one exact chat thread, retaining its root even when it is outside the reply page.
    pub async fn ic3_thread_history(
        &self,
        reference: &ConversationRef,
        root: &MessageId,
        cursor: Option<&Cursor>,
        ctx: &OperationContext,
    ) -> Result<Page<MessageDetail>> {
        self.validate_ref(reference)?;
        let Conversation::Chat(chat) = &reference.conversation else {
            return Err(Error::new(ErrorCode::Unsupported));
        };
        if reference.backend != Backend::Ic3
            || chat.as_str() == SELF_CHAT_ID
            || root.as_str().len() > 20
            || !root.as_str().bytes().all(|b| b.is_ascii_digit())
        {
            return Err(Error::new(ErrorCode::InvalidTarget));
        }
        let kind = self.ic3_validate_chat(reference, ctx).await?;
        let scoped = format!("{};messageid={}", chat.as_str(), root.as_str());
        let mut url = self.url(Backend::Ic3, &["conversations", &scoped, "messages"])?;
        url.query_pairs_mut().append_pair("pageSize", "50");
        let (value, next) = self.get_page(Backend::Ic3, url, cursor, ctx).await?;
        let rows = crate::session::rows(&value, "messages")?;
        let mut items = Vec::new();
        for row in rows {
            if let Some(mut item) = normalize(row, reference, self)? {
                if item.metadata.reference.id() != root
                    && item.root_message_id.as_ref() != Some(root)
                {
                    return Err(protocol());
                }
                item.chat_kind = kind;
                items.push(item);
            }
        }
        let mut raw_count = rows.len();
        if cursor.is_none()
            && !items
                .iter()
                .any(|item| item.metadata.reference.id() == root)
        {
            let url = self.url(
                Backend::Ic3,
                &["conversations", chat.as_str(), "messages", root.as_str()],
            )?;
            let value = self.get(Backend::Ic3, url, ctx).await?;
            let mut item = normalize(&value, reference, self)?.ok_or_else(protocol)?;
            if item.metadata.reference.id() != root
                || item
                    .root_message_id
                    .as_ref()
                    .is_some_and(|parent| parent != root)
            {
                return Err(protocol());
            }
            item.chat_kind = kind;
            items.push(item);
            raw_count += 1;
        }
        Ok(Page {
            items,
            next,
            raw_count,
        })
    }

    pub(crate) async fn ic3_participants(
        &self,
        reference: &ConversationRef,
        cursor: Option<&Cursor>,
        ctx: &OperationContext,
    ) -> Result<Page<Participant>> {
        let Conversation::Chat(chat) = &reference.conversation else {
            return Err(Error::new(ErrorCode::Unsupported));
        };
        if chat.as_str() == SELF_CHAT_ID {
            return Err(Error::new(ErrorCode::Unsupported));
        }
        if cursor.is_some() {
            return Err(Error::new(ErrorCode::UnsafeCursor));
        }
        self.ic3_validate_chat(reference, ctx).await?;
        let mut url = self.url(Backend::Ic3, &[])?;
        url.path_segments_mut()
            .map_err(|_| protocol())?
            .pop_if_empty()
            .pop()
            .pop()
            .extend(["threads", chat.as_str()]);
        url.query_pairs_mut().append_pair("view", ROSTER_VIEW);
        let value = self.get(Backend::Ic3, url, ctx).await?;
        if value["id"].as_str() != Some(chat.as_str())
            || value["properties"]["threadType"].as_str() != Some("chat")
        {
            return Err(protocol());
        }
        if ["nextLink", "@odata.nextLink", "continuationToken"]
            .iter()
            .any(|key| !value[*key].is_null())
            || [
                "nextLink",
                "forwardLink",
                "backwardLink",
                "continuationToken",
            ]
            .iter()
            .any(|key| !value["_metadata"][*key].is_null())
        {
            return Err(Error::new(ErrorCode::Limit));
        }
        let rows = crate::session::rows(&value, "members")?;
        let mut users = std::collections::HashSet::new();
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let id = string(row, "id")?;
            let id = id
                .strip_prefix("8:orgid:")
                .ok_or_else(|| Error::new(ErrorCode::Unsupported))?;
            let user = UserId::new(id).map_err(|_| protocol())?;
            if !users.insert(user.as_str().to_ascii_lowercase()) {
                return Err(protocol());
            }
            items.push(Participant {
                is_self: user
                    .as_str()
                    .eq_ignore_ascii_case(self.account().user.as_str()),
                user,
                display_name: normalize::name(&row["friendlyName"]),
            });
        }
        Ok(Page {
            items,
            next: None,
            raw_count: rows.len(),
        })
    }

    pub(crate) async fn ic3_validate_chat(
        &self,
        reference: &ConversationRef,
        ctx: &OperationContext,
    ) -> Result<Option<ChatKind>> {
        let Conversation::Chat(chat) = &reference.conversation else {
            return Err(Error::new(ErrorCode::Unsupported));
        };
        let url = self.url(Backend::Ic3, &["conversations", chat.as_str()])?;
        let info = self.get(Backend::Ic3, url, ctx).await?;
        if info["id"].as_str() != Some(chat.as_str()) {
            return Err(protocol());
        }
        // Notes is an account-scoped stream, not an ordinary chat thread.
        if chat.as_str() == SELF_CHAT_ID {
            return Ok(None);
        }
        chat_kind(&info["threadProperties"])
            .map(Some)
            .ok_or_else(|| Error::new(ErrorCode::Unsupported))
    }
    pub(crate) async fn ic3_send(
        &self,
        destination: Destination,
        body: MessageBody,
        ctx: &OperationContext,
    ) -> Result<MessageRef> {
        if !matches!(destination, Destination::SelfChat) || !body.mentions.is_empty() {
            return Err(Error::new(ErrorCode::Unsupported));
        }
        self.ic3_send_message(
            &MessageTarget {
                conversation_id: ChatId::new(SELF_CHAT_ID)?,
                thread_root_id: None,
            },
            body,
            ctx,
        )
        .await
    }
    /// Protocol send. Membership and recipient policy belong to the caller.
    pub async fn ic3_send_message(
        &self,
        target: &MessageTarget,
        body: MessageBody,
        ctx: &OperationContext,
    ) -> Result<MessageRef> {
        let reference = self.conversation(
            Backend::Ic3,
            Conversation::Chat(target.conversation_id.clone()),
        )?;
        let token = self.token(Backend::Ic3, false, ctx).await?;
        let credential = WriteCredential {
            token: token.secret,
            expires_at: token.expires_at,
            sender: Some(self.account().user.clone()),
            display_name: None,
        };
        let receipt = self
            .wait(ctx, true, async {
                Ok(self
                    .ic3_writer()?
                    .send_message(target, body, &credential, ctx)
                    .await)
            })
            .await??;
        Ok(MessageRef {
            conversation: reference,
            id: receipt.message_id,
        })
    }

    fn ic3_writer(&self) -> Result<Ic3Client> {
        self.enabled(Backend::Ic3)?;
        Ok(Ic3Client::with_transport(
            self.inner
                .config
                .region
                .ok_or_else(|| Error::new(ErrorCode::Configuration))?,
            self.inner.config.http.clone(),
        ))
    }
    pub(crate) async fn ic3_like(
        &self,
        message: &MessageRef,
        ctx: &OperationContext,
    ) -> Result<()> {
        let channel = match &message.conversation.conversation {
            Conversation::Channel { channel, .. } | Conversation::Replies { channel, .. } => {
                channel
            }
            _ => return Err(Error::new(ErrorCode::Unsupported)),
        };
        self.ic3_set_reaction(
            &ChatId::new(channel.as_str())?,
            &message.id,
            &ReactionKey::new("like")?,
            ctx,
        )
        .await
    }

    /// Protocol reaction. No task semantics or acknowledgment retry.
    pub async fn ic3_set_reaction(
        &self,
        conversation: &ChatId,
        message: &MessageId,
        reaction: &ReactionKey,
        ctx: &OperationContext,
    ) -> Result<()> {
        let token = self.token(Backend::Ic3, false, ctx).await?;
        let credential = WriteCredential {
            token: token.secret,
            expires_at: token.expires_at,
            sender: Some(self.account().user.clone()),
            display_name: None,
        };
        self.wait(ctx, true, async {
            Ok(self
                .ic3_writer()?
                .set_reaction(conversation, message, reaction, &credential, ctx)
                .await)
        })
        .await?
    }
}
pub(crate) fn normalize(
    raw: &Value,
    reference: &ConversationRef,
    session: &Session,
) -> Result<Option<MessageDetail>> {
    let Conversation::Chat(chat) = &reference.conversation else {
        return Err(Error::new(ErrorCode::Unsupported));
    };
    if raw["conversationid"].as_str() != Some(chat.as_str()) {
        return Err(protocol());
    }
    let id = string(raw, "id")?;
    let version = raw["version"]
        .as_i64()
        .or_else(|| raw["version"].as_str().and_then(|s| s.parse().ok()))
        .filter(|n| *n > 0)
        .ok_or_else(protocol)?;
    let modified = chrono::DateTime::from_timestamp_millis(version).ok_or_else(protocol)?;
    let properties = &raw["properties"];
    let deleted_at = &properties["deletetime"];
    let deleted = properties["isdeleted"] == true
        || properties["isdeleted"] == "true"
        || deleted_at.as_i64().is_some_and(|n| n > 0)
        || deleted_at.as_str().is_some_and(|s| {
            s.parse::<i64>().is_ok_and(|n| n > 0) || chrono::DateTime::parse_from_rfc3339(s).is_ok()
        });
    let kind = raw["messagetype"].as_str().unwrap_or("");
    if !deleted
        && [
            "ThreadActivity/DeleteMessage",
            "ThreadActivity/MessageDelete",
        ]
        .contains(&kind)
    {
        return Err(protocol());
    }
    if !deleted
        && (["ThreadActivity/", "Event/", "Control/"]
            .iter()
            .any(|prefix| kind.starts_with(prefix))
            || matches!(
                kind,
                "RichText/Media_CallRecording" | "RichText/Media_CallTranscript"
            ))
    {
        return Ok(None);
    }
    if !deleted && !["Text", "RichText/Html", "RichText/Media_Card"].contains(&kind) {
        return Err(protocol());
    }
    let from = if deleted {
        Value::Null
    } else {
        let raw_sender = string(raw, "from")?;
        let decoded;
        let sender = if raw_sender.starts_with("https:") {
            let url = url::Url::parse(raw_sender).map_err(|_| protocol())?;
            let expected = session.url(Backend::Ic3, &["contacts"])?;
            if url.origin() != expected.origin()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return Err(protocol());
            }
            let segments = url
                .path_segments()
                .ok_or_else(protocol)?
                .map(|segment| {
                    percent_encoding::percent_decode_str(segment)
                        .decode_utf8()
                        .map(|s| s.into_owned())
                        .map_err(|_| protocol())
                })
                .collect::<Result<Vec<_>>>()?;
            let prefix = expected
                .path_segments()
                .ok_or_else(protocol)?
                .collect::<Vec<_>>();
            if segments.len() != prefix.len() + 1
                || segments
                    .iter()
                    .take(prefix.len())
                    .zip(prefix)
                    .any(|(actual, expected)| {
                        if expected == "ME" {
                            actual != "ME"
                                && !actual.eq_ignore_ascii_case(&format!(
                                    "8:orgid:{}",
                                    session.account().user.as_str()
                                ))
                        } else {
                            actual != expected
                        }
                    })
            {
                return Err(protocol());
            }
            decoded = segments.last().ok_or_else(protocol)?.clone();
            &decoded
        } else {
            raw_sender
        };
        if let Some(user) = sender.strip_prefix("8:orgid:") {
            json!({"user":{"id":user,"displayName":raw["imdisplayname"]}})
        } else if let Some(app) = sender.strip_prefix("28:") {
            json!({"application":{"id":app,"displayName":raw["imdisplayname"]}})
        } else {
            return Err(protocol());
        }
    };
    let created = raw
        .get("originalarrivaltime")
        .or_else(|| raw.get("composetime"))
        .cloned()
        .unwrap_or_else(|| {
            if deleted {
                json!(modified.to_rfc3339())
            } else {
                Value::Null
            }
        });
    let mentions_value = if let Some(text) = properties["mentions"]
        .as_str()
        .filter(|s| s.len() <= 16 * 1024)
    {
        serde_json::from_str(text).unwrap_or(Value::Null)
    } else {
        properties["mentions"].clone()
    };
    let mentions = mentions_value.as_array().map(|items| {
        items
            .iter()
            .map(|item| {
                if let Some(user) = item["mri"]
                    .as_str()
                    .and_then(|s| s.strip_prefix("8:orgid:"))
                {
                    json!({"mentioned":{"user":{"id":user}}})
                } else {
                    item.clone()
                }
            })
            .collect::<Vec<_>>()
    });
    let mut detail = normalize::graph(
        &json!({"id":id,"createdDateTime":created,"lastModifiedDateTime":modified.to_rfc3339(),
        "deletedDateTime":if deleted { json!(modified.to_rfc3339()) } else { Value::Null },
        "from":from,"body":{"content":raw["content"],"contentType":if kind == "RichText/Html" { "html" } else { "text" }},
        "mentions":mentions}),
        reference,
    )?;
    if let Some(detail) = &mut detail {
        detail.root_message_id = match raw.get("rootMessageId").filter(|value| !value.is_null()) {
            None => None,
            Some(value) => {
                let id = value.as_str().ok_or_else(protocol)?;
                if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(protocol());
                }
                Some(MessageId::new(id).map_err(|_| protocol())?)
            }
        };
    }
    Ok(detail)
}
