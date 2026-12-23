//! Repo groups (the dashboard's projects): the `group.json` membership file
//! under `<dataDir>/repos/<groupId>/`, every change made to it, and the
//! read-only / read-write access rules between groups. Was coc's
//! `server/workspaces/repo-group-workspace.ts`, `repo-group-access-policy.ts`,
//! `repo-group-exclusive-writer.ts` and `project-order-store.ts`, and the
//! project context, access request, chat context, extensions and remote repo
//! mention files beside them.
//!
//! The workspace registry stays with the caller: operations that need it take
//! a snapshot (`Registry`). Files cross as ordered JSON trees, so what the
//! TypeScript wrote is what this writes, byte for byte.

pub mod access;
pub mod chat_context;
pub mod context;
pub mod extensions;
pub mod file;
pub mod lock;
pub mod ops;
pub mod order;
pub mod project_access;
pub mod remote_refs;
pub mod values;

use crate::forge_skills::node_fs;
use crate::ralph::json::Js;

/// Why an operation was refused.
#[derive(Clone, Debug, PartialEq)]
pub enum GroupError {
    /// A plain `Error`.
    Plain(String),
    /// `RepoGroupValidationError`.
    Validation(String),
    /// `RepoGroupAccessPolicyError`.
    AccessPolicy(String),
    /// An access conflict the API answers with 409, `code` and `details`.
    Conflict { message: String, code: &'static str, details: Js },
    /// A Node `fs` error (`code` empty when libuv has none).
    Fs { code: &'static str, message: String },
}

impl GroupError {
    pub(crate) fn invalid<T>(message: impl Into<String>) -> Result<T, GroupError> {
        Err(GroupError::Validation(message.into()))
    }

    pub(crate) fn fs(error: &std::io::Error, syscall: &str, path: &str) -> GroupError {
        GroupError::Fs {
            code: node_fs::uv_code(error).map_or("", |(code, _)| code),
            message: node_fs::node_error(error, syscall, Some(path), None),
        }
    }

    /// The error as the wrapper rebuilds it.
    pub fn to_js(&self) -> Js {
        match self {
            GroupError::Plain(message) => {
                Js::obj(vec![("kind", Js::str("error")), ("message", Js::str(message))])
            }
            GroupError::Validation(message) => {
                Js::obj(vec![("kind", Js::str("validation")), ("message", Js::str(message))])
            }
            GroupError::AccessPolicy(message) => {
                Js::obj(vec![("kind", Js::str("access-policy")), ("message", Js::str(message))])
            }
            GroupError::Conflict { message, code, details } => Js::obj(vec![
                ("kind", Js::str("conflict")),
                ("message", Js::str(message)),
                ("code", Js::str(*code)),
                ("details", details.clone()),
            ]),
            GroupError::Fs { code, message } => Js::obj(vec![
                ("kind", Js::str("fs")),
                ("message", Js::str(message)),
                ("code", if code.is_empty() { Js::Undef } else { Js::str(*code) }),
            ]),
        }
    }
}

/// One registered workspace, as the caller's registry lists it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub is_virtual: bool,
    /// The checkout's git remote, when the caller's snapshot has it.
    pub remote_url: Option<String>,
}

/// A snapshot of the caller's workspace registry, in its order.
#[derive(Clone, Debug, Default)]
pub struct Registry(pub Vec<Workspace>);

impl Registry {
    pub fn from_js(value: &Js) -> Registry {
        let Js::Arr(items) = value else { return Registry::default() };
        let text = |item: &Js, key: &str| match item.get(key) {
            Some(Js::Str(s)) => s.clone(),
            _ => String::new(),
        };
        Registry(
            items
                .iter()
                .map(|item| Workspace {
                    id: text(item, "id"),
                    name: text(item, "name"),
                    root_path: text(item, "rootPath"),
                    is_virtual: item.prop("virtual").truthy(),
                    remote_url: Some(text(item, "remoteUrl")).filter(|url| !url.is_empty()),
                })
                .collect(),
        )
    }

    /// `new Map(list.map(ws => [ws.id, ws])).get(id)`: the last entry wins.
    pub fn get(&self, id: &str) -> Option<&Workspace> {
        self.0.iter().rev().find(|ws| ws.id == id)
    }
}
