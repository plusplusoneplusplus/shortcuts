//! The `browser` tool: which browser a command goes to, and the screenshots it
//! saves. The server's own Chromium takes them while Node's settings say so,
//! and the desktop window that shows the chat's workspace otherwise. Both run
//! in this process, or Node runs the tool.

use std::fs::{create_dir_all, remove_file, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use base64::prelude::{Engine, BASE64_STANDARD};
use chrono::Utc;
use coc_native_core::live_relays::browser::is_read_action;
use coc_native_core::ralph::json::Js;
use coc_native_core::storage_snapshot::layout::repo_data_path;

use super::{off_thread, text, BoundHost, ToolError, ToolResult};
use crate::page_sockets::PageSockets;
use crate::server_browser::ServerBrowser;

/// The two browsers of the `browser` tool.
#[derive(Clone)]
pub struct Browsers {
    pub desktop: PageSockets,
    pub server: ServerBrowser,
}

/// A command as the server's browser takes it.
fn check(action: &str, input_allowed: bool) -> Result<(), ToolError> {
    if !input_allowed && !is_read_action(action) {
        return Err(ToolError::new("demo-no-input: ask the user before acting in the browser"));
    }
    if matches!(action, "request_human" | "paste_html") {
        let refusal = format!("{action} is not available in the server's browser");
        return Err(ToolError::new(refusal));
    }
    Ok(())
}

/// Writes an image as `<time>-<number>.<png|jpg>`, a name nothing has yet.
fn save(folder: &Path, image: &Js) -> Result<PathBuf, String> {
    let data = BASE64_STANDARD.decode(text(image, "data").unwrap_or_default());
    let data = data.map_err(|error| error.to_string())?;
    let extension =
        if text(image, "mimeType").as_deref() == Some("image/png") { "png" } else { "jpg" };
    let time = Utc::now().format("%Y%m%d-%H%M%S");
    create_dir_all(folder).map_err(|error| error.to_string())?;
    let mut number = 1;
    loop {
        let path = folder.join(format!("{time}-{number}.{extension}"));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                return file.write_all(&data).map(|()| path.clone()).map_err(|error| {
                    let _ = remove_file(&path);
                    error.to_string()
                });
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => number += 1,
            Err(error) => return Err(error.to_string()),
        }
    }
}

impl BoundHost<'_> {
    /// `None` for another tool's operation.
    pub(super) async fn browser_answer(&self, op: &str, args: &[Js]) -> Option<ToolResult> {
        let arg = |index: usize| args.get(index).cloned().unwrap_or(Js::Undef);
        Some(match op {
            "browser.start" => self.browser_enabled().map(|_| Js::Undef),
            "browser.execute" => {
                self.browser_command(arg(0), arg(1), arg(2) == Js::Bool(true)).await
            }
            "browser.saveScreenshot" => self.save_screenshot(arg(0)).await,
            _ => return None,
        })
    }

    /// The browsers, and whether the server's own takes the commands.
    fn browser_enabled(&self) -> Result<(&Browsers, bool), ToolError> {
        let browsers = self.host.tools.0.browsers.get();
        let browsers = browsers.ok_or_else(|| ToolError::new("no browser runs here"))?;
        let known = browsers.desktop.enabled().zip(browsers.server.enabled());
        match known.ok_or_else(|| ToolError::new("the CoC server is still starting"))? {
            (false, _) => Err(ToolError::new("Browser control is disabled")),
            (true, server) => Ok((browsers, server)),
        }
    }

    async fn browser_command(&self, command: Js, tab: Js, queued: bool) -> ToolResult {
        let (browsers, server) = self.browser_enabled()?;
        let chat = |key| (key, self.context.prop(key));
        let input_allowed = self.context.prop("inputAllowed") != Js::Bool(false);
        let mut request = Js::obj(vec![chat("workspaceId"), chat("processId")]);
        let action = text(&command, "action").unwrap_or_default();
        request.set("command", command);
        if !tab.is_nullish() {
            request.set("selectedTab", tab);
        }
        let answer = if server {
            check(&action, input_allowed)?;
            browsers.server.execute(request).await
        } else {
            let turn = self.context.prop("turnId");
            request.set("controllingTurnId", turn.clone());
            request.set("newTurnId", turn.clone());
            request.set("turnId", turn);
            request.set("inputAllowed", input_allowed.into());
            if let Some(revision) = self.takeovers.filter(|_| queued) {
                request.set("observedTakeoverRevision", Js::Num(revision));
            }
            browsers.desktop.execute(request).await
        };
        answer.map_err(ToolError::new)
    }

    async fn save_screenshot(&self, image: Js) -> ToolResult {
        let failed = |error| ToolError::new(format!("Failed to save browser screenshot: {error}"));
        if matches!(&*self.chat, "" | "." | "..") || self.chat.contains(['/', '\\']) {
            return Err(ToolError::new("Invalid browser screenshot process ID"));
        }
        let workspace = self.context.prop("workspaceId").js_string();
        let shots = repo_data_path(&self.data_dir()?, &workspace, "browser-screenshots");
        let folder = Path::new(&shots).join(&self.chat);
        let saved = off_thread(move || save(&folder, &image)).await?;
        saved.map(|path| Js::Str(path.to_string_lossy().into_owned())).map_err(failed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_s_browser_refuses_what_it_can_t_do() {
        let refusal = |action, input| check(action, input).err().map(|error| error.message);
        assert_eq!(refusal("click", true), None);
        assert_eq!(refusal("snapshot", false), None);
        assert!(refusal("click", false).unwrap().starts_with("demo-no-input"));
        assert!(refusal("request_human", true).unwrap().contains("server's browser"));
    }

    #[test]
    fn a_screenshot_never_replaces_another() {
        let folder = tempfile::tempdir().unwrap();
        let shot = |data: &str, kind: &str| {
            let image = vec![("data", Js::str(data)), ("mimeType", Js::str(kind))];
            save(&folder.path().join("chat"), &Js::obj(image))
        };
        let [first, second] = [shot("YQ==", "image/png"), shot("Yg==", "image/png")];
        let (first, second) = (first.unwrap(), second.unwrap());
        assert_ne!(first, second);
        assert_eq!(std::fs::read(first).unwrap(), b"a");
        assert_eq!(std::fs::read(second).unwrap(), b"b");
        assert_eq!(shot("", "image/jpeg").unwrap().extension().unwrap(), "jpg");
        assert!(shot("no base64!", "image/png").is_err());
    }
}
