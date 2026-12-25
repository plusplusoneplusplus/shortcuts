//! A chat's canvases of its extensions: opening, reloading and closing the
//! saved ones, and publishing the ones an agent makes. The changes of one chat
//! run one after the other, each with its saved record.

use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use coc_native_core::canvas_extensions::discovery::discover_directory;
use coc_native_core::canvas_extensions::generated::{list_generated_packages, SourceContext};
use coc_native_core::canvas_extensions::instances::{
    list_instances, read_instance, resolve_instance, Record, EXTENSION_CANVAS_TYPE,
};
use coc_native_core::canvas_extensions::paths::Flavor;
use coc_native_core::canvas_extensions::publication::{
    begin_deletion, confirm_package, finish_deletion, reconcile, update_record, Opening,
    Publication,
};
use coc_native_core::canvas_extensions::{Failure, Owner};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::OwnedMutexGuard;
use tokio_util::sync::CancellationToken;

use super::registry::{Extension, Instance, Listed};
use super::{failure, list, off_thread, text, to_js, to_json, CanvasExtensions, Done, Fail};
use crate::rpc;

const SYNTAX_LIMIT: Duration = Duration::from_secs(60);

/// A folder whose child folders are extensions (`canvas-extension-folders`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Folder {
    directory: String,
    owner_workspace_id: String,
    repo_root: Option<String>,
}

fn check(signal: &CancellationToken) -> Done<()> {
    match signal.is_cancelled() {
        true => Err(Fail::cancelled()),
        false => Ok(()),
    }
}

fn unavailable(key: &str) -> Fail {
    format!("Canvas extension is unavailable: {key}").into()
}

fn find(extensions: Vec<Extension>, key: &str) -> Done<Extension> {
    extensions.into_iter().find(|extension| extension.key == key).ok_or_else(|| unavailable(key))
}

fn embed(id: &str) -> Js {
    Js::Str(format!("canvas://{id}"))
}

/// What a page or tool asks to open.
#[derive(Default)]
pub struct Open {
    /// `<extension key>/<declared canvas id>`.
    pub canvas_id: Js,
    pub instance_id: Js,
    pub input: Js,
}

/// An optional value that has to be an object.
pub fn object(value: &Js, name: &str) -> Done<Option<Js>> {
    match value {
        Js::Undef => Ok(None),
        Js::Obj(_) => Ok(Some(value.clone())),
        _ => Err(format!("{name} must be an object").into()),
    }
}

pub fn required<'a>(value: &'a Js, name: &str) -> Done<&'a str> {
    match value {
        Js::Str(text) if !text.trim().is_empty() => Ok(text),
        _ => Err(format!("{name} must be a non-empty string").into()),
    }
}

impl CanvasExtensions {
    /// The extensions a chat can use: its workspace's, the user's, and those an
    /// agent made in it. None while extensions are off.
    pub(super) async fn resolve(&self, owner: &Owner) -> Done<Vec<Extension>> {
        let mut found = self.installed(&owner.workspace_id).await?;
        let (data_dir, owner) = (self.data_dir()?, owner.clone());
        for package in off_thread(move || list_generated_packages(&data_dir, &owner)).await?? {
            let package = to_js(&package);
            if package.prop("status") != Js::str("deleting") {
                found.push(Extension::generated(&package.prop("extension")));
            }
        }
        Ok(found)
    }

    /// The extensions of the workspace and the user.
    pub(super) async fn installed(&self, workspace: &str) -> Done<Vec<Extension>> {
        self.check_enabled()?;
        let query = json!({ "repoId": workspace });
        let folders: Vec<Folder> = rpc::query_as(self.node()?, "canvas-extension-folders", &query)
            .await
            .map_err(|error| Fail::from(format!("the CoC server did not answer: {error}")))?;
        let found = off_thread(move || {
            let mut found = Vec::new();
            for folder in &folders {
                let (id, root) = (&folder.owner_workspace_id, folder.repo_root.as_deref());
                found.extend(discover_directory(Flavor::host(), &folder.directory, id, root)?);
            }
            Ok::<_, Failure>(found.into_iter().map(Extension::from).collect())
        });
        Ok(found.await??)
    }

    /// Waits for the chat's changes before this one.
    pub(super) async fn operation(&self, owner: &Owner) -> Done<OwnedMutexGuard<()>> {
        let turn = self.queue(owner).lock_owned().await;
        self.check_owner(owner).await?;
        Ok(turn)
    }

    pub(super) async fn saved(&self, owner: &Owner) -> Done<Vec<Record>> {
        let (store, owner) = (self.records()?, owner.clone());
        Ok(off_thread(move || list_instances(&store, &owner)).await??)
    }

    /// The keys of the chat's own extensions whose last publication failed.
    pub(super) async fn unpublished(&self, owner: &Owner) -> Done<Vec<String>> {
        let (data_dir, owner) = (self.data_dir()?, owner.clone());
        let packages = off_thread(move || list_generated_packages(&data_dir, &owner)).await??;
        let failed = packages
            .iter()
            .map(to_js)
            .filter(|package| package.prop("status") != Js::str("committed"));
        Ok(failed
            .map(|package| package.prop("extension").prop("extensionKey").js_string())
            .collect())
    }

    /// Tells the open pages of a saved record.
    async fn announce(&self, owner: &Owner, canvas: &Json, refresh: bool) -> Done<()> {
        let saved = json!({
            "repoId": owner.workspace_id,
            "artifactId": to_js(canvas).prop("id").js_string(),
            "change": if refresh { "refreshed" } else { "saved" },
        });
        rpc::send_event(self.node()?, "canvas-extension-saved", &saved).await;
        Ok(())
    }

    /// Saves an instance, over its record when it has one. `refresh`: only the
    /// open pages have to know, not the chat's timeline.
    pub(super) async fn persist(
        &self,
        owner: &Owner,
        instance: Js,
        existing: Option<Json>,
        refresh: bool,
    ) -> Done<Json> {
        let (store, of) = (self.records()?, owner.clone());
        let canvas = off_thread(move || match existing {
            Some(existing) => update_record(&store, &of, &existing, &to_json(&instance)),
            None => {
                let input = Js::obj(vec![
                    ("workspaceId", Js::Str(of.workspace_id)),
                    ("processId", Js::Str(of.process_id)),
                    ("title", instance.prop("title")),
                    ("content", Js::Str(instance.stringify().unwrap_or_default())),
                    ("type", Js::str(EXTENSION_CANVAS_TYPE)),
                    ("editor", Js::str("ai")),
                ]);
                store.create_canvas(&to_json(&input), &iso_from_millis(now_millis()))
            }
        });
        let canvas = canvas.await??;
        self.announce(owner, &canvas, refresh).await?;
        Ok(canvas)
    }

    async fn confirm(&self, owner: &Owner, key: &str) -> Done<()> {
        let (store, owner, key) = (self.records()?, owner.clone(), key.to_owned());
        Ok(off_thread(move || confirm_package(&store, &owner, &key)).await??)
    }

    pub(super) async fn reconcile(&self, owner: &Owner) -> Done<()> {
        let (store, owner) = (self.records()?, owner.clone());
        Ok(off_thread(move || reconcile(&store, &owner)).await??)
    }

    /// Opens a canvas. A chat has one instance of each: one it doesn't know is
    /// the saved one. The caller holds the chat's [`Self::operation`].
    pub(super) async fn open(
        &self,
        owner: &Owner,
        asked: Open,
        signal: &CancellationToken,
        refresh: bool,
    ) -> Done<Js> {
        let full = required(&asked.canvas_id, "canvasId")?;
        let input = object(&asked.input, "input")?;
        let instance_id = match &asked.instance_id {
            Js::Undef => None,
            id => Some(required(id, "instanceId")?.to_owned()),
        };
        let unknown = || Fail::from(format!("Unknown canvas: {full}"));
        let extensions = self.resolve(owner).await?;
        check(signal)?;
        let found = extensions.into_iter().find_map(|extension| {
            let id = full.strip_prefix(&extension.key)?.strip_prefix('/')?.to_owned();
            Some((extension, id))
        });
        let (extension, canvas_id) = found.ok_or_else(unknown)?;
        let declared = self.declarations(owner, &extension).await?;
        check(signal)?;
        let declared = declared.iter().find(|one| one.prop("id") == Js::str(&canvas_id));
        let declared = declared.ok_or_else(unknown)?;

        let (store, of, key) = (self.records()?, owner.clone(), extension.key.clone());
        let (canvas, named) = (canvas_id.clone(), instance_id.clone());
        let existing =
            off_thread(move || resolve_instance(&store, &of, &key, &canvas, named.as_deref()));
        let existing = existing.await??;
        let saved = existing.as_ref().map_or(Js::Undef, |record| to_js(&record.instance));
        let instance_id = text(&saved, "instanceId")
            .or(instance_id)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let input = input.or_else(|| saved.get("input").cloned());
        let instance = Instance {
            canvas_id: canvas_id.clone(),
            instance_id: instance_id.clone(),
            input: input.clone(),
        };
        let opened = self.open_canvas(owner, &extension, instance).await?;
        let title = [&opened.prop("title"), &saved.prop("title"), &declared.prop("displayName")]
            .into_iter()
            .find(|title| !title.is_nullish())
            .cloned()
            .unwrap_or(Js::Undef);
        let reused = existing.is_some();
        let kept = async {
            check(signal)?;
            let mut instance = Js::obj(vec![
                ("extensionKey", Js::str(&extension.key)),
                ("canvasId", Js::Str(canvas_id)),
                ("instanceId", Js::str(&instance_id)),
                ("input", input.unwrap_or(Js::Undef)),
                ("title", title.clone()),
            ]);
            if let Some(reload) = saved.get("runtimeReload") {
                instance.set("runtimeReload", reload.clone());
            }
            self.persist(owner, instance, existing.map(|record| record.canvas), refresh).await
        };
        let canvas = match kept.await {
            Ok(canvas) => to_js(&canvas).prop("id").js_string(),
            Err(error) => {
                // Without a record nobody could find it to close it.
                if !reused {
                    let _ = self.close_canvas(owner, &extension, &instance_id).await;
                }
                return Err(error);
            }
        };
        self.confirm(owner, &extension.key).await?;
        Ok(Js::obj(vec![
            ("success", Js::Bool(true)),
            ("canvasId", Js::str(&canvas)),
            ("instanceId", Js::Str(instance_id)),
            ("reused", Js::Bool(reused)),
            ("title", title),
            ("url", opened.prop("url")),
            ("embed", embed(&canvas)),
        ]))
    }

    /// Opens a saved canvas again for a page; with `reload` in a new runtime.
    pub(super) async fn reopen(
        &self,
        owner: &Owner,
        record: &str,
        reload: bool,
        signal: &CancellationToken,
    ) -> Done<Js> {
        let _turn = self.operation(owner).await?;
        check(signal)?;
        let (store, of, id) = (self.records()?, owner.clone(), record.to_owned());
        let record = off_thread(move || {
            let canvas = store
                .get_canvas(&of.workspace_id, &id)?
                .filter(|canvas| to_js(canvas).prop("processId") == Js::str(&of.process_id));
            let missing = || Failure::error("Canvas is unavailable in this conversation");
            let canvas = canvas.ok_or_else(missing)?;
            let instance = read_instance(&canvas)?;
            Ok::<_, Failure>(Record { canvas, instance })
        });
        let record = record.await??;
        if reload {
            return self.reload(owner, record, signal).await;
        }
        let instance = to_js(&record.instance);
        let key = record.extension_key();
        let asked = Open {
            canvas_id: Js::Str(format!("{key}/{}", instance.prop("canvasId").js_string())),
            instance_id: instance.prop("instanceId"),
            input: instance.prop("input"),
        };
        let mut opened = self.open(owner, asked, signal, true).await?;
        opened.set("extensionKey", Js::str(key));
        Ok(opened)
    }

    /// Opens the first canvas an extension declares.
    pub(super) async fn open_by_key(&self, owner: &Owner, key: &str) -> Done<Js> {
        let _turn = self.operation(owner).await?;
        let extension = find(self.resolve(owner).await?, key)?;
        let declared = self.declarations(owner, &extension).await?;
        let first = declared
            .first()
            .ok_or_else(|| Fail::from(format!("Canvas extension declares no canvas: {key}")))?;
        let asked = Open {
            canvas_id: Js::Str(format!("{key}/{}", first.prop("id").js_string())),
            ..Open::default()
        };
        let mut opened = self.open(owner, asked, &CancellationToken::new(), false).await?;
        opened.set("extensionKey", Js::str(key));
        Ok(opened)
    }

    /// Starts the extension of `target` anew with all its open canvases. The
    /// caller holds the chat's [`Self::operation`].
    pub(super) async fn reload(
        &self,
        owner: &Owner,
        target: Record,
        signal: &CancellationToken,
    ) -> Done<Js> {
        check(signal)?;
        let key = target.extension_key().to_owned();
        let affected: Vec<Record> = self
            .saved(owner)
            .await?
            .into_iter()
            .filter(|record| {
                record.extension_key() == key && (!record.closed() || record.id() == target.id())
            })
            .collect();
        let extension = find(self.resolve(owner).await?, &key)?;
        check(signal)?;
        self.reset(owner, &extension).await?;
        let id = Js::Str(uuid::Uuid::new_v4().to_string());
        let opened = async {
            let mut opened = Vec::new();
            for record in &affected {
                check(signal)?;
                let instance = super::instance_of(&to_js(&record.instance));
                opened.push(self.open_canvas(owner, &extension, instance).await?);
            }
            Ok::<_, Fail>(opened)
        };
        let opened = match opened.await {
            Ok(opened) => opened,
            Err(error) => {
                // A cancelled reload shows its failure to nobody.
                check(signal)?;
                self.reset(owner, &extension).await?;
                check(signal)?;
                let reload = Js::obj(vec![("id", id), ("error", Js::Str(error.shown()))]);
                for record in affected {
                    let mut instance = to_js(&record.instance);
                    instance.set("runtimeReload", reload.clone());
                    self.persist(owner, instance, Some(record.canvas), true).await?;
                }
                return Err(error);
            }
        };
        check(signal)?;
        self.check_owner(owner).await?;
        check(signal)?;
        let refreshed = affected.iter().map(|record| Js::str(record.id())).collect();
        let mut result = Js::Undef;
        for (record, opened) in affected.into_iter().zip(opened) {
            let mut instance = to_js(&record.instance);
            let title = Some(opened.prop("title")).filter(|title| !title.is_nullish());
            let title = title.unwrap_or_else(|| instance.prop("title"));
            if record.id() == target.id() {
                result = Js::obj(vec![("title", title.clone()), ("url", opened.prop("url"))]);
            }
            instance.remove("closed");
            instance.set("title", title);
            instance.set("runtimeReload", Js::obj(vec![("id", id.clone())]));
            self.persist(owner, instance, Some(record.canvas), true).await?;
        }
        self.confirm(owner, &key).await?;
        Ok(Js::obj(vec![
            ("success", Js::Bool(true)),
            ("canvasId", Js::str(target.id())),
            ("instanceId", to_js(&target.instance).prop("instanceId")),
            ("reused", Js::Bool(true)),
            ("title", result.prop("title")),
            ("url", result.prop("url")),
            ("embed", embed(target.id())),
            ("extensionKey", Js::Str(key)),
            ("refreshedCanvasIds", Js::Arr(refreshed)),
        ]))
    }

    /// Where a chat's agent may take the files of a canvas from; Node knows
    /// the project's folders.
    async fn source_context(&self, owner: &Owner) -> Done<SourceContext> {
        let query = json!({ "workspaceId": owner.workspace_id, "chatId": owner.process_id });
        let context = parsed_answer(self.ask("canvas-extension-source", &query).await?);
        let roots = list(context.prop("roots")).iter().map(Js::js_string).collect();
        Ok(SourceContext { cwd: context.prop("cwd").js_string(), roots })
    }

    /// Node's check mode reads the file without running it.
    async fn check_syntax(&self, path: &str, signal: &CancellationToken) -> Done<()> {
        let runtime = self.state().runtime.clone();
        runtime.check_node()?;
        let child = tokio::process::Command::new(runtime.command)
            .args(["--check", path])
            .env("ELECTRON_RUN_AS_NODE", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .status();
        let status = tokio::select! {
            status = tokio::time::timeout(SYNTAX_LIMIT, child) => status,
            () = signal.cancelled() => return Err(Fail::cancelled()),
        };
        match status {
            Ok(Ok(status)) if status.success() => Ok(()),
            Ok(Ok(status)) => {
                let code = status.code().map_or("killed".to_owned(), |code| code.to_string());
                Err(format!("Invalid extension syntax ({code})").into())
            }
            Ok(Err(error)) => Err(error.to_string().into()),
            Err(_) => Err("Invalid extension syntax (it took too long to check)".into()),
        }
    }

    /// Publishes the canvas an agent wrote, or a new version of one: runs the
    /// candidate before its record says so, and goes back when that fails.
    pub(super) async fn publish(
        &self,
        owner: &Owner,
        args: &Js,
        signal: &CancellationToken,
    ) -> Done<Js> {
        let listed = self.publishing(owner, signal)?;
        let _turn = self.operation(owner).await?;
        listed.check()?;
        let context = self.source_context(owner).await?;
        listed.check()?;
        let (store, of, args) = (self.records()?, owner.clone(), to_json(args));
        let publication = off_thread(move || Publication::begin(store, of, &context, &args));
        let publication = Arc::new(publication.await??);

        let replaces = publication.previous().is_some();
        let candidate = to_js(publication.candidate());
        let mut extension = Extension::generated(&candidate.prop("extension"));
        extension.skip_saved = true;
        let revision = candidate.prop("revision").js_string();
        // Under a key of its own, so one that doesn't fit leaves the live one running.
        let trial = Extension {
            key: format!("{}:candidate:{revision}", extension.key),
            ..extension.clone()
        };
        let retired = Arc::new(AtomicBool::new(false));

        // Cancelling stops the candidate wherever it hangs.
        let over = CancellationToken::new();
        let _over = over.clone().drop_guard();
        let watcher = {
            let (this, owner, stop) = (self.clone(), owner.clone(), listed.stop().clone());
            let (trial, extension) = (trial.clone(), extension.clone());
            let retired = Arc::clone(&retired);
            async move {
                if !stopped_before(&stop, &over).await {
                    return;
                }
                this.abandon(&owner, &trial).await;
                if !replaces || retired.load(Ordering::SeqCst) {
                    this.abandon(&owner, &extension).await;
                }
            }
        };
        tokio::spawn(watcher);

        let source = candidate.prop("sourcePath").js_string();
        let tried =
            self.try_out(owner, &listed, &publication, &source, (&extension, &trial), &retired);
        let written = match tried.await {
            Ok(titles) => {
                let publication = Arc::clone(&publication);
                off_thread(move || publication.commit(&titles))
                    .await
                    .and_then(|written| written.map_err(Fail::from))
            }
            Err(error) => Err(error),
        };
        let written = match written {
            Ok(written) => written,
            Err(error) => {
                let retired = retired.load(Ordering::SeqCst);
                if !replaces || retired {
                    let _ = self.reset(owner, &extension).await;
                }
                let (active, refresh) = (listed.lease().is_ok(), !listed.stop().is_cancelled());
                let undone =
                    off_thread(move || publication.rollback(retired, active, refresh)).await?;
                for canvas in &undone.canvases {
                    self.announce(owner, canvas, true).await?;
                }
                warn("undoing a canvas publication", undone.cleanup_error);
                return Err(error);
            }
        };
        for canvas in &written.canvases {
            self.announce(owner, canvas, replaces).await?;
        }
        warn("removing the old version of a canvas", written.cleanup_error);
        let canvas = written.canvases.first().map_or(Js::Undef, to_js);
        let id = canvas.prop("id").js_string();
        Ok(Js::obj(vec![
            ("success", Js::Bool(true)),
            ("canvasId", Js::str(&id)),
            ("instanceId", Js::str(&publication.openings()[0].instance_id)),
            ("extensionKey", Js::Str(extension.key)),
            ("declaredCanvasId", Js::str(publication.declared_canvas_id())),
            ("revision", canvas.prop("revision")),
            ("embed", embed(&id)),
        ]))
    }

    /// Runs the candidate and opens its canvases; their titles.
    async fn try_out(
        &self,
        owner: &Owner,
        listed: &Listed,
        publication: &Publication,
        source: &str,
        (extension, trial): (&Extension, &Extension),
        retired: &AtomicBool,
    ) -> Done<Vec<String>> {
        self.check_syntax(source, listed.stop()).await?;
        listed.check()?;
        let declared = self.declarations(owner, trial).await;
        self.reset(owner, trial).await?;
        let declared = declared?;
        listed.check()?;
        let declares = |id: &str| declared.iter().find(|one| one.prop("id") == Js::str(id));
        if publication.required_canvas_ids().iter().any(|id| declares(id).is_none()) {
            return Err("Requested or retained declaration is missing".into());
        }
        if let Some(previous) = publication.previous() {
            retired.store(true, Ordering::SeqCst);
            let previous = Extension::generated(&to_js(previous).prop("extension"));
            self.reset(owner, &previous).await?;
        }
        listed.check()?;
        let mut titles = Vec::new();
        for Opening { canvas_id, instance_id, input, title, .. } in publication.openings() {
            let instance = Instance {
                canvas_id: canvas_id.clone(),
                instance_id: instance_id.clone(),
                input: input.as_ref().map(to_js),
            };
            let opened = self.open_canvas(owner, extension, instance).await?;
            listed.check()?;
            let shown = |value: Js| (!value.is_nullish()).then(|| value.js_string());
            let named = shown(opened.prop("title")).or_else(|| title.clone());
            let named = named.or_else(|| shown(declares(canvas_id)?.prop("displayName")));
            titles.push(named.unwrap_or_default());
        }
        Ok(titles)
    }

    /// Deletes a canvas an agent made, with its saved instances. The caller
    /// holds the chat's [`Self::operation`].
    pub(super) async fn delete_generated(&self, owner: &Owner, key: &str) -> Done<Js> {
        let (store, of, key) = (self.records()?, owner.clone(), key.to_owned());
        let package = off_thread(move || begin_deletion(&store, &of, &key)).await??;
        let package = to_js(&package);
        self.reset(owner, &Extension::generated(&package.prop("extension"))).await?;
        let (store, of, id) = (self.records()?, owner.clone(), package.prop("id").js_string());
        let canvases = off_thread(move || finish_deletion(&store, &of, &id)).await??;
        for canvas in &canvases {
            self.announce(owner, canvas, true).await?;
        }
        let removed = canvases.iter().map(|canvas| to_js(canvas).prop("id")).collect();
        Ok(Js::obj(vec![("success", Js::Bool(true)), ("removedCanvasIds", Js::Arr(removed))]))
    }

    pub(super) async fn extension(&self, owner: &Owner, key: &str) -> Done<Extension> {
        find(self.resolve(owner).await?, key)
    }
}

/// Waits for either; whether it was `stop`. Both can be cancelled by the time
/// this runs, since a caller lets go once it has its answer: then the work was
/// `over` first.
async fn stopped_before(stop: &CancellationToken, over: &CancellationToken) -> bool {
    tokio::select! {
        biased;
        () = over.cancelled() => false,
        () = stop.cancelled() => true,
    }
}

fn parsed_answer(answer: String) -> Js {
    super::parsed(&answer)
}

fn warn(what: &str, error: Option<Failure>) {
    if let Some(error) = error {
        let error = failure(&error.into()).prop("error").prop("message").js_string();
        eprintln!("[coc-server] {what} failed, the next start tries again: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_caller_that_leaves_after_the_answer_stops_nothing() {
        let (stop, over) = (CancellationToken::new(), CancellationToken::new());
        stop.cancel();
        assert!(stopped_before(&stop, &over).await);
        over.cancel();
        for _ in 0..50 {
            assert!(!stopped_before(&stop, &over).await);
        }
    }
}
