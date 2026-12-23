//! What another server sends along when it makes a sandbox here, for
//! `sandbox_writes`: its project's own MCP servers and skills, and the plugins
//! and Global skills the sandbox's chats run with. Both are kept in the
//! sandbox's data folder, where Node reads them when a chat starts.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use coc_api::v1::SandboxProjectExtensions;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::extensions;

use super::sandbox_reads::rule;
use super::sandbox_service::{blocking, invalid};
use super::{failed, Answer};

const SNAPSHOT_MAX_BYTES: usize = 4 * 1024 * 1024;

pub struct Extras {
    /// The plugin snapshot, or that its text is too large.
    snapshot: Option<Result<Js, String>>,
    extensions: Option<Js>,
}

fn strings(values: Vec<String>) -> Js {
    Js::Arr(values.into_iter().map(Js::Str).collect())
}

/// `projectExtensionsJson`. Servers that are not JSON are left out.
fn extensions_of(sent: SandboxProjectExtensions) -> Js {
    let mut out = vec![];
    if let Some(servers) = Js::parse(&sent.mcp_servers_json).filter(Js::truthy) {
        out.push(("mcpServers", servers));
    }
    out.push(("mcpOff", strings(sent.mcp_off)));
    out.push(("skillsOff", strings(sent.skills_off)));
    let skills = sent.skills.into_iter().map(|skill| {
        let files = skill.files.into_iter().map(|file| {
            let content = Js::Str(STANDARD.encode(&file.content));
            Js::obj(vec![("path", Js::Str(file.path)), ("content", content)])
        });
        Js::obj(vec![("name", Js::Str(skill.name)), ("files", Js::Arr(files.collect()))])
    });
    out.push(("skills", Js::Arr(skills.collect())));
    Js::obj(out)
}

impl Extras {
    /// Declines a snapshot that is not JSON: only Node has its engine's words for it.
    pub fn read(
        snapshot: &str,
        extensions: Option<SandboxProjectExtensions>,
    ) -> Result<Self, Answer> {
        let snapshot = if snapshot.is_empty() {
            None
        } else if snapshot.len() > SNAPSHOT_MAX_BYTES {
            Some(Err("Sandbox plugin snapshot exceeds the 4 MB limit".to_owned()))
        } else {
            Some(Ok(Js::parse(snapshot).ok_or(Answer::Decline)?))
        };
        Ok(Self { snapshot, extensions: extensions.map(extensions_of) })
    }

    pub fn check(&self) -> Result<(), Answer> {
        let checked = match &self.snapshot {
            None => return Ok(()),
            Some(Err(message)) => Err(message.clone()),
            Some(Ok(snapshot)) => {
                rule("plugins.validate", Js::obj(vec![("snapshot", snapshot.clone())])).map(drop)
            }
        };
        checked.map_err(|message| invalid(&format!("Invalid plugin snapshot: {message}")))
    }

    /// Keeps both for the sandbox's workspace. The sandbox is made without the
    /// extensions when they can't be saved, as in Node; not without its plugins.
    pub async fn save(self, data_dir: String, workspace_id: String) -> Result<(), Answer> {
        let saved = blocking(move || {
            if let Some(extensions) = &self.extensions {
                if let Err(error) = extensions::save(&data_dir, &workspace_id, extensions) {
                    let message = error.message;
                    eprintln!(
                        "[coc-server] keeping a sandbox's project extensions failed: {message}"
                    );
                }
            }
            let Some(Ok(snapshot)) = self.snapshot else { return Ok(()) };
            let args = vec![
                ("dataDir", Js::Str(data_dir)),
                ("workspaceId", Js::Str(workspace_id)),
                ("snapshot", snapshot),
            ];
            rule("plugins.save", Js::obj(args)).map(drop)
        });
        saved.await.map_err(|error| failed("keeping the sandbox's plugins", error))
    }
}
