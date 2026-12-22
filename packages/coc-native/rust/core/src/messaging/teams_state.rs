//! What the Teams bridge remembers: each user's selected repo and chat, and
//! the chat a fixed channel is bound to.

use super::files::{self, filled, json, replace_file, Saved};
use crate::preferences::Val;

/// A user's selection. `None` in a field is a stored `null`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct UserState {
    pub selected_repo: Option<String>,
    pub selected_topic: Option<String>,
    pub last_active_topic: Option<String>,
}

const USER_FIELDS: [&str; 3] = ["selectedRepo", "selectedTopic", "lastActiveTopic"];

/// `teams-user-state.json`. Reading and saving are best effort: a selection
/// is a convenience the user can make again.
pub struct TeamsUserStates {
    file: String,
    users: Val,
}

impl TeamsUserStates {
    pub fn open(file: &str) -> Self {
        let users = match files::read_json(file) {
            Ok(Saved::Value(users @ Val::Obj(_))) => users,
            _ => Val::empty_obj(),
        };
        Self { file: file.into(), users }
    }

    /// The user's state, added with nothing selected when absent; the next
    /// save writes it.
    pub fn get(&mut self, user: &str) -> UserState {
        let state = self.entry(user);
        let field = |key| state.get(key).and_then(Val::as_str).map(str::to_owned);
        let [selected_repo, selected_topic, last_active_topic] = USER_FIELDS.map(field);
        UserState { selected_repo, selected_topic, last_active_topic }
    }

    /// Sets the named fields, saves, and returns the user's state. Names that
    /// are not a selection are left out.
    pub fn update(&mut self, user: &str, patch: &[(String, Option<String>)]) -> UserState {
        let state = self.entry(user);
        for (key, value) in patch {
            if USER_FIELDS.contains(&key.as_str()) {
                state.set(key, value.clone().map_or(Val::Null, Val::Str));
            }
        }
        // Best effort, as reading is.
        let _ = replace_file(&self.file, &self.users.pretty().unwrap_or_default());
        self.get(user)
    }

    fn entry(&mut self, user: &str) -> &mut Val {
        if !self.users.get(user).is_some_and(Val::is_obj) {
            let empty = USER_FIELDS.map(|key| (key.to_owned(), Val::Null)).to_vec();
            self.users.set(user, Val::Obj(empty));
        }
        self.users.get_mut(user).expect("the entry just ensured")
    }
}

/// A Teams channel as one account sees it.
#[derive(Clone, Debug, PartialEq)]
pub struct ChannelIdentity {
    pub account_key: String,
    pub team_id: String,
    pub channel_id: String,
}

/// The chat a channel's messages continue.
#[derive(Clone, Debug, PartialEq)]
pub struct ChannelBinding {
    pub identity: ChannelIdentity,
    pub workspace_id: String,
    pub process_id: String,
}

#[derive(Debug, PartialEq)]
pub enum ChannelBindingError {
    /// The saved bindings are malformed or contradict each other, or the
    /// identity is incomplete.
    Unavailable,
    /// Reading or saving the file failed.
    File(String),
}

fn read_bindings(file: &str) -> Result<Vec<Val>, ChannelBindingError> {
    const KEYS: [&str; 5] = ["accountKey", "teamId", "channelId", "workspaceId", "processId"];
    match files::read_json(file).map_err(ChannelBindingError::File)? {
        Saved::Missing => Ok(Vec::new()),
        Saved::Value(Val::Arr(rows))
            if rows.iter().all(|row| KEYS.iter().all(|key| filled(row.get(key)))) =>
        {
            Ok(rows)
        }
        _ => Err(ChannelBindingError::Unavailable),
    }
}

fn matches(row: &Val, identity: &ChannelIdentity) -> bool {
    let is = |key, value: &str| row.get(key).and_then(Val::as_str) == Some(value);
    is("accountKey", &identity.account_key)
        && is("teamId", &identity.team_id)
        && is("channelId", &identity.channel_id)
}

/// The channel's binding; two for one channel are an error, not a choice.
pub fn channel_binding(
    file: &str,
    identity: &ChannelIdentity,
) -> Result<Option<ChannelBinding>, ChannelBindingError> {
    let rows = read_bindings(file)?;
    let mut found = rows.iter().filter(|row| matches(row, identity));
    let Some(row) = found.next() else { return Ok(None) };
    if found.next().is_some() {
        return Err(ChannelBindingError::Unavailable);
    }
    let text = |key| row.get(key).and_then(Val::as_str).unwrap_or_default().to_owned();
    Ok(Some(ChannelBinding {
        identity: identity.clone(),
        workspace_id: text("workspaceId"),
        process_id: text("processId"),
    }))
}

/// Saves `binding` in place of any the channel had.
pub fn bind_channel(file: &str, binding: &ChannelBinding) -> Result<(), ChannelBindingError> {
    let mut rows = read_bindings(file)?;
    rows.retain(|row| !matches(row, &binding.identity));
    let row = [
        ("accountKey", &binding.identity.account_key),
        ("teamId", &binding.identity.team_id),
        ("channelId", &binding.identity.channel_id),
        ("workspaceId", &binding.workspace_id),
        ("processId", &binding.process_id),
    ];
    if row.iter().any(|(_, value)| value.is_empty()) {
        return Err(ChannelBindingError::Unavailable);
    }
    rows.push(Val::Obj(row.map(|(key, value)| (key.into(), Val::Str(value.clone()))).to_vec()));
    replace_file(file, &json(&Val::Arr(rows))).map_err(ChannelBindingError::File)
}
