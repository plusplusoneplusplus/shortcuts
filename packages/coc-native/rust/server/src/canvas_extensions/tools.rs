//! The agents' canvas tools, and the tools and commands extensions bring.

use coc_native_core::canvas_extensions::host::HostRequest;
use coc_native_core::canvas_extensions::instances::Record;
use coc_native_core::canvas_extensions::Owner;
use coc_native_core::ralph::json::Js;
use futures_util::future::join_all;
use tokio_util::sync::CancellationToken;

use super::canvases::{object, required, Open};
use super::registry::Extension;
use super::running::Registrations;
use super::{failure, to_js, CanvasExtensions, Done, Fail};

/// The tools every agent gets while extensions are on.
pub const TOOLS: [&str; 4] =
    ["extension_canvas", "list_canvas_capabilities", "manage_canvas", "invoke_canvas_action"];

/// What a tool answers when it failed.
fn failed(text: String) -> Js {
    Js::obj(vec![("resultType", Js::str("failure")), ("textResultForLlm", Js::Str(text))])
}

/// Why a publication failed, by its message.
fn publication_code(message: &str, cancelled: bool) -> &'static str {
    let message = message.to_lowercase();
    let says = |words: &[&str]| words.iter().any(|word| message.contains(word));
    match () {
        () if cancelled => "cancelled",
        () if says(&["disabled"]) => "disabled",
        () if says(&["owner", "conversation", "revoked"]) => "owner-unavailable",
        () if says(&[
            "invalid",
            "required",
            "must be",
            "exceeds",
            "at most",
            "authorized",
            "declaration",
            "write-capable",
        ]) =>
        {
            "invalid-input"
        }
        () => "startup-failure",
    }
}

impl CanvasExtensions {
    /// Runs one of [`TOOLS`]. Dropping it cancels the call.
    pub async fn tool(&self, owner: Owner, name: &str, args: Js) -> Js {
        let name = name.to_owned();
        self.detached(move |this, signal| async move {
            let done = this.run_tool(&owner, &name, &args, &signal).await;
            Ok(done.unwrap_or_else(|error| failed(failure(&error).stringify().unwrap_or_default())))
        })
        .await
        .unwrap_or_else(|error| failed(error.message))
    }

    async fn run_tool(
        &self,
        owner: &Owner,
        name: &str,
        args: &Js,
        signal: &CancellationToken,
    ) -> Done<Js> {
        match name {
            "extension_canvas" => {
                self.publish(owner, args, signal).await.map_err(|error| match error.data {
                    Some(_) => error,
                    None => Fail::coded(
                        publication_code(&error.message, signal.is_cancelled()),
                        error.message,
                    ),
                })
            }
            "list_canvas_capabilities" => {
                let _turn = self.operation(owner).await?;
                self.capabilities(owner).await
            }
            "manage_canvas" => {
                let _turn = self.operation(owner).await?;
                self.manage(owner, args, signal).await
            }
            "invoke_canvas_action" => {
                let _turn = self.operation(owner).await?;
                if signal.is_cancelled() {
                    return Err(Fail::cancelled());
                }
                self.act(owner, args, signal).await
            }
            _ => Err(format!("unknown canvas tool {name}").into()),
        }
    }

    async fn capabilities(&self, owner: &Owner) -> Done<Js> {
        let failed = self.unpublished(owner).await?;
        let mut canvases = Vec::new();
        for extension in self.resolve(owner).await? {
            if failed.contains(&extension.key) {
                continue;
            }
            for declared in self.declarations(owner, &extension).await? {
                let id = format!("{}/{}", extension.key, declared.prop("id").js_string());
                canvases.push(
                    declared.spread(vec![
                        ("id", Js::Str(id)),
                        ("extensionKey", Js::str(&extension.key)),
                    ]),
                );
            }
        }
        Ok(Js::obj(vec![("success", Js::Bool(true)), ("canvases", Js::Arr(canvases))]))
    }

    async fn find_saved(&self, owner: &Owner, id: &Js) -> Done<Record> {
        let id = required(id, "instanceId")?;
        let mut saved = self.saved(owner).await?.into_iter();
        saved
            .find(|record| to_js(&record.instance).prop("instanceId") == Js::str(id))
            .ok_or_else(|| format!("Unknown canvas instance: {id}").into())
    }

    async fn manage(&self, owner: &Owner, args: &Js, signal: &CancellationToken) -> Done<Js> {
        let action = args.prop("action").js_string();
        if action == "open" {
            let asked = Open {
                canvas_id: args.prop("canvasId"),
                instance_id: args.prop("instanceId"),
                input: args.prop("input"),
            };
            // An open that started is saved, however the call ends.
            return self.open(owner, asked, &CancellationToken::new(), false).await;
        }
        if !["close", "reload", "delete"].contains(&action.as_str()) {
            return Err("action must be \"open\", \"close\" or \"reload\"".into());
        }
        for name in ["canvasId", "input"] {
            if args.get(name).is_some() {
                return Err(format!("{name} is not supported for action \"{action}\"").into());
            }
        }
        let record = self.find_saved(owner, &args.prop("instanceId")).await?;
        let key = record.extension_key().to_owned();
        if action == "delete" {
            return self.delete_generated(owner, &key).await;
        }
        if action == "reload" {
            if signal.is_cancelled() {
                return Err(Fail::cancelled());
            }
            if record.closed() {
                return Err("Canvas instance is closed; reopen it before reloading".into());
            }
            return self.reload(owner, record, signal).await;
        }
        let mut instance = to_js(&record.instance);
        let id = instance.prop("instanceId");
        if !record.closed() {
            let extension = self.extension(owner, &key).await?;
            self.close_canvas(owner, &extension, &id.js_string()).await?;
            instance.set("closed", Js::Bool(true));
            self.persist(owner, instance, Some(record.canvas), false).await?;
        }
        Ok(Js::obj(vec![("success", Js::Bool(true)), ("instanceId", id)]))
    }

    async fn act(&self, owner: &Owner, args: &Js, signal: &CancellationToken) -> Done<Js> {
        let action = args.prop("actionName");
        required(&action, "actionName")?;
        let input = object(&args.prop("input"), "input")?.unwrap_or(Js::Undef);
        let record = self.find_saved(owner, &args.prop("instanceId")).await?;
        if record.closed() {
            return Err(
                "Canvas instance is closed; reopen it with manage_canvas action \"open\"".into()
            );
        }
        let key = record.extension_key();
        if self.unpublished(owner).await?.iter().any(|failed| failed == key) {
            return Err(
                "Publication failed; explicitly reload the canvas before invoking an action".into(),
            );
        }
        let extension = self.extension(owner, key).await?;
        let id = args.prop("instanceId").js_string();
        let result = self.invoke(owner, &extension, &id, action, input).await?;
        if signal.is_cancelled() {
            return Err(Fail::cancelled());
        }
        Ok(Js::obj(vec![("success", Js::Bool(true)), ("result", result)]))
    }

    /// Starts the chat's extensions, as the Copilot CLI does for a session, for
    /// the tools and commands they bring. One that fails or takes longer than
    /// `wait` is left out; a slow one keeps starting, for a later turn.
    pub(super) async fn session(
        &self,
        owner: &Owner,
        wait: std::time::Duration,
    ) -> Done<Vec<(Extension, Registrations)>> {
        self.check_owner(owner).await?;
        let extensions = self.resolve(owner).await?;
        let started = extensions.into_iter().map(|extension| async move {
            let (this, owner, starting) = (self.clone(), owner.clone(), extension.clone());
            let start = tokio::spawn(async move { this.registrations(&owner, &starting).await });
            match tokio::time::timeout(wait, start).await {
                Ok(Ok(Ok(registered))) => Some((extension, registered)),
                Ok(Ok(Err(error))) => {
                    let (key, error) = (extension.key, error.message);
                    eprintln!("[coc-server] Canvas extension {key} did not start: {error}");
                    None
                }
                Ok(Err(_)) | Err(_) => None,
            }
        });
        Ok(join_all(started).await.into_iter().flatten().collect())
    }

    /// The keys and descriptions of the extensions a turn in `workspace` is told
    /// of.
    pub(crate) async fn told(
        &self,
        workspace: &str,
    ) -> Result<Vec<(String, Option<String>)>, String> {
        let installed = self.installed(workspace).await.map_err(|error| error.message)?;
        Ok(installed.into_iter().map(|found| (found.key, found.description)).collect())
    }

    /// The key and name of each extension of the chat, with the tools it brings
    /// to a turn.
    pub(crate) async fn brought(
        &self,
        owner: &Owner,
    ) -> Result<Vec<(String, String, Vec<Js>)>, String> {
        let session = self.session(owner, super::SESSION_WAIT).await;
        let session = session.map_err(|error| error.message)?.into_iter();
        Ok(session.map(|(found, brought)| (found.key, found.name, brought.tools)).collect())
    }

    /// Runs a tool that the chat's extension `key` brought. Dropping it cancels
    /// the call.
    pub async fn session_tool(&self, owner: Owner, key: &str, name: &str, args: Js) -> Js {
        let (key, name) = (key.to_owned(), name.to_owned());
        let answer = self.detached(move |this, signal| async move {
            let args = if matches!(args, Js::Obj(_)) { args } else { Js::obj(Vec::new()) };
            let call = Js::obj(vec![
                ("name", Js::Str(name)),
                ("arguments", args),
                ("toolCallId", Js::Str(uuid::Uuid::new_v4().to_string())),
            ]);
            let extension = this.extension(&owner, &key).await?;
            this.run(&owner, &extension, HostRequest::CallTool, &call, &signal).await
        });
        answer.await.unwrap_or_else(|error| failed(error.message))
    }

    /// Runs `/name args` when an extension of the chat has that command.
    pub(crate) async fn command(
        &self,
        owner: &Owner,
        name: &str,
        args: &str,
        signal: &CancellationToken,
    ) -> Done<bool> {
        let named = |command: &Js| command.prop("name") == Js::str(name);
        let session = self.session(owner, super::SESSION_WAIT).await?;
        let found = session.into_iter().find(|(_, brought)| brought.commands.iter().any(named));
        let Some((extension, _)) = found else { return Ok(false) };
        let params = Js::obj(vec![("name", Js::str(name)), ("args", Js::str(args))]);
        self.run(owner, &extension, HostRequest::RunCommand, &params, signal).await?;
        Ok(true)
    }
}
