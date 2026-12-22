//! The Messages view's own settings (`messaging/teams-chats.json`) and how
//! the local message store names Teams chats.

use super::files::{self, replace_file, Saved};
use crate::preferences::Val;

/// Which group messages raise an alert.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum GroupAlerts {
    All,
    #[default]
    MentionsAndReplies,
    Off,
}

impl GroupAlerts {
    pub fn name(self) -> &'static str {
        match self {
            GroupAlerts::All => "all",
            GroupAlerts::MentionsAndReplies => "mentionsAndReplies",
            GroupAlerts::Off => "off",
        }
    }

    pub fn named(name: &str) -> Self {
        match name {
            "all" => GroupAlerts::All,
            "off" => GroupAlerts::Off,
            _ => GroupAlerts::MentionsAndReplies,
        }
    }
}

/// The account whose chats the local store last held.
#[derive(Clone, Debug, PartialEq)]
pub struct StoreAccount {
    pub provider: String,
    pub user_id: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ChatSettings {
    pub groups: GroupAlerts,
    pub do_not_disturb: bool,
    pub muted: Vec<String>,
    pub store_account: Option<StoreAccount>,
}

/// Reads the settings. What is missing or unreadable is at its default, since
/// the user can set it again.
pub fn read_settings(file: &str) -> ChatSettings {
    let Ok(Saved::Value(saved)) = files::read_json(file) else { return ChatSettings::default() };
    let text = |value: Option<&Val>| value.and_then(Val::as_str).map(str::to_owned);
    let account = saved.get("storeAccount").and_then(|account| {
        Some(StoreAccount {
            provider: text(account.get("provider"))?,
            user_id: text(account.get("userId"))?,
        })
    });
    let muted = match saved.get("muted") {
        Some(Val::Arr(ids)) => ids.iter().filter_map(|id| text(Some(id))).collect(),
        _ => Vec::new(),
    };
    ChatSettings {
        groups: GroupAlerts::named(saved.get("groups").and_then(Val::as_str).unwrap_or_default()),
        do_not_disturb: saved.get("doNotDisturb") == Some(&Val::Bool(true)),
        muted,
        store_account: account,
    }
}

pub fn save_settings(file: &str, settings: &ChatSettings) -> Result<(), String> {
    let text = |value: &str| Val::Str(value.to_owned());
    let mut value = Val::Obj(vec![
        ("groups".into(), text(settings.groups.name())),
        ("doNotDisturb".into(), Val::Bool(settings.do_not_disturb)),
        ("muted".into(), Val::Arr(settings.muted.iter().map(|id| text(id)).collect())),
    ]);
    if let Some(account) = &settings.store_account {
        let account = Val::Obj(vec![
            ("provider".into(), text(&account.provider)),
            ("userId".into(), text(&account.user_id)),
        ]);
        value.set("storeAccount", account);
    }
    replace_file(file, &value.pretty().unwrap_or_default())
}

/// The store's id for a chat: `chat/` and the chat id with every byte but
/// ASCII letters and digits percent-encoded.
pub fn store_conversation_id(chat_id: &str) -> String {
    let mut id = String::from("chat/");
    for byte in chat_id.bytes() {
        if byte.is_ascii_alphanumeric() {
            id.push(char::from(byte));
        } else {
            id += &format!("%{byte:02X}");
        }
    }
    id
}

/// The chat a store id names; `None` for channels, threads and malformed ids.
pub fn chat_id_from_store(conversation_id: &str) -> Option<String> {
    let encoded = conversation_id.strip_prefix("chat/")?.as_bytes();
    let mut bytes = Vec::with_capacity(encoded.len());
    let mut at = 0;
    while let Some(&byte) = encoded.get(at) {
        if byte != b'%' {
            bytes.push(byte);
            at += 1;
            continue;
        }
        let digit = |n: usize| encoded.get(at + n).and_then(|b| char::from(*b).to_digit(16));
        bytes.push((digit(1)? * 16 + digit(2)?) as u8);
        at += 3;
    }
    String::from_utf8(bytes).ok().filter(|id| !id.is_empty())
}

/// Whether two ids name the same Teams user; a store's may carry a prefix
/// such as `8:orgid:`.
pub fn same_user(a: &str, b: &str) -> bool {
    let prefixed = |long: &str, short: &str| {
        long.strip_suffix(short).is_some_and(|prefix| prefix.is_empty() || prefix.ends_with(':'))
    };
    prefixed(a, b) || prefixed(b, a)
}
