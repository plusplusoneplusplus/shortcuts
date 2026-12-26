//! The runtimes: one for each chat and extension, started when it is first
//! needed. Its calls run one after the other; one with no open canvas stops
//! after [`IDLE`]. Turning extensions off, deleting or archiving a chat,
//! removing a workspace and wiping the data stop the runtimes concerned and
//! revoke what waits for them.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use coc_native_core::canvas::fsx::remove_managed_path;
use coc_native_core::canvas::CanvasStore;
use coc_native_core::canvas_extensions::discovery::DiscoveredExtension;
use coc_native_core::canvas_extensions::generated::generated_owner_root;
use coc_native_core::canvas_extensions::host::{HostOptions, HostRequest};
use coc_native_core::canvas_extensions::instances::{delete_generated_records, list_instances};
use coc_native_core::canvas_extensions::paths::{process_cwd, Flavor};
use coc_native_core::canvas_extensions::session_workspace::{
    list_session_workspace_owners, session_workspace_path,
};
use coc_native_core::canvas_extensions::Owner;
use coc_native_core::child_process::inherited_env;
use coc_native_core::jsonrpc_stdio::SpawnOptions;
use coc_native_core::language_servers::host::HostFacts;
use coc_native_core::language_servers::runtimes::needs_node;
use coc_native_core::processes::waiting_message::{Kind, Note};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use coc_native_core::sqlite::Error as SqliteError;
use coc_native_core::store::process_ops::{get_process_head_json, get_workspaces_json};
use futures_util::future::join_all;
use serde_json::json;
use tokio::sync::OwnedMutexGuard;
use tokio_util::sync::CancellationToken;

use super::running::{Answers, Registrations, Running};
use super::{lock, off_thread, parsed, to_js, CanvasExtensions, Done, Fail};
use crate::chat_delivery::{Message, NO_CANVASES};
use crate::pr_watches::workspace_of_chat;
use crate::rpc;

const IDLE: Duration = Duration::from_secs(600);
/// The longest idle time `COC_CANVAS_EXT_IDLE_TTL_MS` may set, a timer's in Node.
const MAX_IDLE_MS: f64 = 2_147_483_647.0;

const DISABLED: &str = "Canvas extensions are disabled";
const REMOVING: &str = "Canvas workspace is being removed";
const NO_CHAT: &str = "Canvas conversation is missing, archived or owned by another workspace";

/// What the host's calls that Node answers are.
const CALLBACKS: [&str; 9] = [
    "send",
    "ephemeralQuery",
    "read",
    "listCanvases",
    "listExtensions",
    "listMcpServers",
    "getToolMetadata",
    "executeTool",
    "runScript",
];

/// How long a runtime without an open canvas stays.
pub fn idle_time() -> Duration {
    let set = std::env::var("COC_CANVAS_EXT_IDLE_TTL_MS").ok();
    let set = set.and_then(|ms| ms.trim().parse::<f64>().ok());
    set.filter(|ms| (0.0..=MAX_IDLE_MS).contains(ms))
        .map_or(IDLE, |ms| Duration::from_secs_f64(ms / 1000.0))
}

/// How Node starts an extension; Node says so with whether extensions are on.
#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Runtime {
    /// The Node command line.
    pub command: String,
    /// Its arguments before the extension's file.
    pub args: Vec<String>,
    /// What the extension gets on top of this process's environment.
    pub env: Vec<(String, String)>,
    pub protocol_version: f64,
}

impl Runtime {
    /// Fails when this machine has no Node.js to run an extension.
    pub(super) fn check_node(&self) -> Done<()> {
        let facts = HostFacts { node_path: self.command.clone(), ..HostFacts::default() };
        facts.has_node().then_some(()).ok_or_else(|| needs_node("A canvas extension").into())
    }
}

/// An extension as found on disk.
#[derive(Clone, Debug, PartialEq)]
pub struct Extension {
    pub key: String,
    pub name: String,
    pub description: Option<String>,
    pub owner_workspace_id: String,
    pub path: String,
    pub cwd: String,
    pub hash: String,
    /// The package id of one an agent made in the chat.
    pub generated_id: Option<String>,
    /// Starts without the canvases saved as open, which a publication opens.
    pub skip_saved: bool,
}

impl From<DiscoveredExtension> for Extension {
    fn from(found: DiscoveredExtension) -> Self {
        Self {
            key: found.extension_key,
            name: found.name,
            description: found.description,
            owner_workspace_id: found.owner_workspace_id,
            path: found.extension_path,
            cwd: found.cwd,
            hash: found.content_hash,
            generated_id: None,
            skip_saved: false,
        }
    }
}

impl Extension {
    /// The `extension` of a generated package.
    pub fn generated(found: &Js) -> Self {
        let text = |key: &str| found.prop(key).js_string();
        let set = |key: &str| super::text(found, key);
        Self {
            key: text("extensionKey"),
            name: text("name"),
            description: set("description"),
            owner_workspace_id: text("ownerWorkspaceId"),
            path: text("extensionPath"),
            cwd: text("cwd"),
            hash: text("contentHash"),
            generated_id: set("generatedId"),
            skip_saved: false,
        }
    }
}

/// An open canvas, with the input it was opened with.
#[derive(Clone, Debug, PartialEq)]
pub struct Instance {
    pub canvas_id: String,
    pub instance_id: String,
    pub input: Option<Js>,
}

impl Instance {
    fn params(&self) -> Js {
        let mut params = Js::obj(vec![
            ("canvasId", Js::str(&self.canvas_id)),
            ("instanceId", Js::str(&self.instance_id)),
        ]);
        if let Some(input) = &self.input {
            params.set("input", input.clone());
        }
        params
    }
}

#[derive(Default)]
struct Uses {
    /// The calls that run or wait.
    pending: usize,
    /// Counts the calls, so an idle timer knows one came.
    calls: u64,
}

struct Entry {
    owner: Owner,
    extension: Mutex<Extension>,
    /// Held by the call that runs.
    queue: Arc<tokio::sync::Mutex<()>>,
    uses: Mutex<Uses>,
    host: Mutex<Option<Arc<Running>>>,
    /// The open canvases in the order they were opened; `None` before the
    /// saved ones were read.
    instances: Mutex<Option<Vec<Instance>>>,
    /// Set once the runtime stops for good.
    retired: CancellationToken,
}

impl Entry {
    fn host(&self) -> Option<Arc<Running>> {
        lock(&self.host).clone()
    }

    async fn dispose(&self) {
        if let Some(host) = self.host() {
            host.dispose().await;
        }
    }

    fn open_instances(&self) -> Vec<Instance> {
        lock(&self.instances).clone().unwrap_or_default()
    }

    fn instance(&self, id: &str) -> Done<Instance> {
        let found = self.open_instances().into_iter().find(|open| open.instance_id == id);
        found.ok_or_else(|| format!("Unknown canvas instance: {id}").into())
    }
}

type Key = (Owner, String);

/// A publication under way; stopping its chat cancels it and waits for it.
struct Publishing {
    owner: Owner,
    stop: CancellationToken,
    done: CancellationToken,
}

/// What may still be published: revoked when the chat's runtimes stop.
#[derive(Clone, Copy, PartialEq)]
pub struct Lease {
    epoch: u64,
    owner_epoch: u64,
}

#[derive(Default)]
pub struct State {
    enabled: bool,
    pub runtime: Runtime,
    stopped: bool,
    /// The data wipes under way.
    wipes: usize,
    epoch: u64,
    owner_epochs: HashMap<Owner, u64>,
    removing: HashSet<String>,
    entries: HashMap<Key, Arc<Entry>>,
    /// What each extension file declared, with its hash.
    declared: HashMap<String, (String, Vec<Js>)>,
    publications: Vec<Arc<Publishing>>,
}

impl State {
    fn check_enabled(&self) -> Done<()> {
        match () {
            () if self.stopped => Err("Canvas extension registry is disposed".into()),
            () if self.wipes > 0 => Err("Canvas extension data is being wiped".into()),
            () if !self.enabled => Err(DISABLED.into()),
            () => Ok(()),
        }
    }

    fn lease(&self, owner: &Owner) -> Lease {
        let owner_epoch = self.owner_epochs.get(owner).copied().unwrap_or_default();
        Lease { epoch: self.epoch, owner_epoch }
    }
}

/// Ends a use of a runtime; the last one starts the idle time.
struct Use {
    extensions: CanvasExtensions,
    entry: Arc<Entry>,
}

impl Use {
    fn begin(extensions: &CanvasExtensions, entry: &Arc<Entry>) -> Self {
        let mut uses = lock(&entry.uses);
        uses.pending += 1;
        uses.calls += 1;
        Self { extensions: extensions.clone(), entry: Arc::clone(entry) }
    }
}

impl Drop for Use {
    fn drop(&mut self) {
        let mut uses = lock(&self.entry.uses);
        uses.pending -= 1;
        if uses.pending > 0
            || self.entry.retired.is_cancelled()
            || !self.entry.open_instances().is_empty()
        {
            return;
        }
        let (calls, extensions, entry) =
            (uses.calls, self.extensions.clone(), Arc::clone(&self.entry));
        tokio::spawn(async move {
            tokio::time::sleep(extensions.0.idle).await;
            {
                let uses = lock(&entry.uses);
                if uses.calls != calls {
                    return;
                }
                entry.retired.cancel();
            }
            extensions.retire(&entry).await;
        });
    }
}

/// A runtime while one call has it to itself.
pub struct Held {
    entry: Arc<Entry>,
    pub host: Arc<Running>,
    // Dropped in this order: the next call may start before the use ends.
    queue: Option<OwnedMutexGuard<()>>,
    used: Use,
}

impl Held {
    /// Fails once the runtime has stopped.
    fn check(&self) -> Done<()> {
        self.used.extensions.check_entry(&self.entry)
    }

    /// Lets the next call start while this one goes on.
    fn share(&mut self) {
        self.queue = None;
    }
}

impl CanvasExtensions {
    pub(super) fn check_enabled(&self) -> Done<()> {
        self.state().check_enabled()
    }

    fn check_entry(&self, entry: &Entry) -> Done<()> {
        self.check_enabled()?;
        match entry.retired.is_cancelled() {
            true => Err("Canvas conversation runtime has stopped".into()),
            false => Ok(()),
        }
    }

    /// Fails unless the chat may have canvases now.
    pub(super) async fn check_owner(&self, owner: &Owner) -> Done<()> {
        {
            let state = self.state();
            state.check_enabled()?;
            if state.removing.contains(&owner.workspace_id) {
                return Err(REMOVING.into());
            }
        }
        let (known, chat) = self.chat(owner).await?;
        let state = self.state();
        state.check_enabled()?;
        if !known || state.removing.contains(&owner.workspace_id) {
            return Err("Canvas workspace is unavailable".into());
        }
        chat.filter(|chat| !chat.prop("archived").truthy()).map(|_| ()).ok_or(NO_CHAT.into())
    }

    /// Whether the workspace exists, and the chat's record when it is there.
    async fn chat(&self, owner: &Owner) -> Done<(bool, Option<Js>)> {
        let database = self.0.chats.get().ok_or("the chat database is not open yet")?;
        let owner = owner.clone();
        let read = off_thread(move || {
            let workspaces = parsed(&get_workspaces_json(&database)?);
            let head = get_process_head_json(&database, &owner.process_id, true)?;
            let here = |value: &Js, key: &str| value.prop(key) == Js::str(&owner.workspace_id);
            let known = super::list(workspaces).iter().any(|workspace| here(workspace, "id"));
            let head = head.map(|head| parsed(&head));
            Ok((known, head.filter(|head| here(&head.prop("metadata"), "workspaceId"))))
        });
        read.await?.map_err(|error: SqliteError| error.to_string().into())
    }

    pub(super) fn records(&self) -> Done<Arc<CanvasStore>> {
        Ok(Arc::new(CanvasStore::new(&self.data_dir()?)))
    }

    /// The runtime of an extension for one call, started if need be, once the
    /// calls before it are done.
    async fn hold(&self, owner: &Owner, extension: &Extension) -> Done<Held> {
        let key = (owner.clone(), extension.key.clone());
        let (entry, used) = loop {
            let ending = {
                let mut state = self.state();
                state.check_enabled()?;
                let entry = state.entries.entry(key.clone()).or_insert_with(|| {
                    Arc::new(Entry {
                        owner: owner.clone(),
                        extension: Mutex::new(extension.clone()),
                        queue: Arc::default(),
                        uses: Mutex::default(),
                        host: Mutex::default(),
                        instances: Mutex::default(),
                        retired: CancellationToken::new(),
                    })
                });
                if !entry.retired.is_cancelled() {
                    break (Arc::clone(entry), Use::begin(self, entry));
                }
                Arc::clone(entry)
            };
            // The one before is still stopping: this call starts after it.
            self.retire(&ending).await;
        };
        let queue = Arc::clone(&entry.queue).lock_owned().await;
        self.check_entry(&entry)?;
        self.check_owner(owner).await?;
        self.check_entry(&entry)?;
        let changed = {
            let known = lock(&entry.extension);
            known.path != extension.path || known.hash != extension.hash
        };
        if changed {
            entry.dispose().await;
            self.check_entry(&entry)?;
            *lock(&entry.extension) = extension.clone();
        }
        if lock(&entry.instances).is_none() {
            let saved = self.saved_instances(&entry).await?;
            *lock(&entry.instances) = Some(saved);
        }
        let host = self.running(&entry).await?;
        self.check_entry(&entry)?;
        Ok(Held { entry, host, queue: Some(queue), used })
    }

    async fn saved_instances(&self, entry: &Entry) -> Done<Vec<Instance>> {
        let extension = lock(&entry.extension).clone();
        if extension.skip_saved {
            return Ok(Vec::new());
        }
        let (store, owner) = (self.records()?, entry.owner.clone());
        let saved = off_thread(move || list_instances(&store, &owner)).await??;
        let open =
            saved.iter().filter(|saved| saved.extension_key() == extension.key && !saved.closed());
        Ok(open.map(|saved| super::instance_of(&to_js(&saved.instance))).collect())
    }

    /// The entry's extension, running, with the canvases that were open.
    async fn running(&self, entry: &Arc<Entry>) -> Done<Arc<Running>> {
        if let Some(host) = entry.host().filter(|host| host.is_running()) {
            return Ok(host);
        }
        entry.dispose().await;
        self.check_entry(entry)?;
        let extension = lock(&entry.extension).clone();
        let host = self.start(entry, &extension).await?;
        *lock(&entry.host) = Some(Arc::clone(&host));
        let reopened = async {
            self.check_entry(entry)?;
            let declared = (extension.hash, host.registered().declarations);
            self.state().declared.insert(extension.path, declared);
            for instance in entry.open_instances() {
                host.request(HostRequest::Open, &instance.params()).await?;
                self.check_entry(entry)?;
            }
            Ok(())
        };
        if let Err(error) = reopened.await {
            host.dispose().await;
            return Err(error);
        }
        Ok(host)
    }

    async fn start(&self, entry: &Arc<Entry>, extension: &Extension) -> Done<Arc<Running>> {
        let (node, data_dir) = (self.node()?.clone(), self.data_dir()?);
        let runtime = self.state().runtime.clone();
        runtime.check_node()?;
        let id = uuid::Uuid::new_v4().to_string();
        // Node knows the host by its stream, which also reports what the chat does.
        let opening = json!({
            "host": id, "workspaceId": entry.owner.workspace_id,
            "chatId": entry.owner.process_id, "extensionKey": extension.key,
        });
        let mut output = rpc::stream(&node, "canvas-extension-host", &opening)
            .await
            .map_err(|error| Fail::from(format!("the CoC server did not answer: {error}")))?;
        let mut env = inherited_env();
        env.retain(|(key, _)| !runtime.env.iter().any(|(name, _)| name == key));
        env.extend(runtime.env);
        env.retain(|(key, _)| key != "SESSION_ID");
        env.push(("SESSION_ID".to_owned(), entry.owner.process_id.clone()));
        let options = HostOptions {
            spawn: SpawnOptions {
                command: runtime.command,
                args: runtime.args.into_iter().chain([extension.path.clone()]).collect(),
                cwd: Some(extension.cwd.clone()),
                env: Some(env),
            },
            workspace_id: entry.owner.workspace_id.clone(),
            process_id: entry.owner.process_id.clone(),
            data_dir,
            extension_key: extension.key.clone(),
            extension_path: extension.path.clone(),
            working_directory: extension.cwd.clone(),
            generated_id: extension.generated_id.clone(),
            protocol_version: runtime.protocol_version,
            timeout_ms: None,
            callbacks: CALLBACKS.map(str::to_owned).to_vec(),
        };
        let over = CancellationToken::new();
        let answers = self.answers(entry, id);
        let host = Running::start(options, answers, over.clone(), &entry.retired).await?;
        let followed = Arc::downgrade(&host);
        tokio::spawn(async move {
            loop {
                let line = tokio::select! {
                    line = output.next_js() => line,
                    () = over.cancelled() => return,
                };
                let (Ok(line), Some(host)) = (line, followed.upgrade()) else { return };
                host.output(line.prop("event").js_string(), super::text(&line, "snapshot"));
            }
        });
        Ok(host)
    }

    /// Answers what an extension asks: about the chat's canvases here, the
    /// rest by Node.
    fn answers(&self, entry: &Arc<Entry>, host: String) -> Answers {
        let (extensions, entry) = (self.clone(), Arc::downgrade(entry));
        Arc::new(move |method, params| {
            let (extensions, entry, host) = (extensions.clone(), Weak::clone(&entry), host.clone());
            Box::pin(async move {
                let entry = entry.upgrade().ok_or("Canvas conversation runtime has stopped")?;
                match method {
                    "listCanvases" => Ok(extensions.canvases(&entry.owner).to_json()),
                    "listExtensions" => {
                        extensions.check_entry(&entry)?;
                        extensions.listed(&entry.owner).await.map(|listed| listed.to_json())
                    }
                    "send" if extensions.0.delivery.is_some() => {
                        extensions.check_entry(&entry)?;
                        let key = lock(&entry.extension).key.clone();
                        let prompt = parsed(&params).prop("prompt").js_string();
                        // To its end, also when the extension goes meanwhile.
                        let said = extensions.detached(move |extensions, _| async move {
                            extensions.say(&entry.owner, &key, &prompt).await
                        });
                        said.await.map(|said| said.to_json())
                    }
                    _ => {
                        extensions.check_entry(&entry)?;
                        let call = json!({ "host": host, "method": method, "params": params });
                        extensions.ask("canvas-extension-call", &call).await
                    }
                }
            })
        })
    }

    /// Give the chat what its extension says, once: a turn of its own, also when
    /// a restart comes between (coc's `conversation-callbacks.ts`).
    async fn say(&self, owner: &Owner, extension: &str, prompt: &str) -> Done<Js> {
        if js_trim(prompt).is_empty() {
            return Err("Canvas extension follow-up needs a non-empty prompt".into());
        }
        let (id, workspace) = (owner.process_id.clone(), owner.workspace_id.clone());
        let mine = self.0.chats.transaction(move |database| {
            Ok(workspace_of_chat(database, &id)?.is_some_and(|found| found == workspace))
        });
        if !mine.await? {
            return Err(NO_CANVASES.into());
        }
        let delivery = self.0.delivery.as_ref().ok_or("Node sends the messages")?;
        let receipt = uuid::Uuid::new_v4().to_string();
        let content = format!("[Canvas extension {extension}]\n\n{prompt}");
        let note = Note {
            receipt: &receipt,
            text: &content,
            model: None,
            source: Js::Undef,
            kind: Kind::Canvas,
        };
        let message = Message { chat: &owner.process_id, note, name: None };
        delivery.accept(self.node()?, &message).await??;
        eprintln!(
            "[coc-server] [canvas-extension {extension}] session.send workspace={} process={} message={receipt}",
            owner.workspace_id, owner.process_id
        );
        Ok(Js::obj(vec![
            ("messageId", Js::str(&receipt)),
            // Its turn gets an index once it starts.
            ("turnIndex", Js::Num(-1.0)),
            ("content", Js::str(content)),
        ]))
    }

    /// The canvases of the chat's running extensions; starts none.
    fn canvases(&self, owner: &Owner) -> Js {
        let (mut canvases, mut open) = (Vec::new(), Vec::new());
        for entry in self.entries(|entry| entry.owner == *owner && !entry.retired.is_cancelled()) {
            let Some(host) = entry.host().filter(|host| host.is_running()) else { continue };
            let extension = lock(&entry.extension).clone();
            let named = |fields: Vec<(&str, Js)>| {
                let id = ("extensionId", Js::str(&extension.key));
                let name = ("extensionName", Js::str(&extension.name));
                Js::obj([id, name].into_iter().chain(fields).collect())
            };
            for declared in host.registered().declarations {
                let actions = super::list(declared.prop("actions")).into_iter().map(|action| {
                    let description =
                        Js::Str(super::text(&action, "description").unwrap_or_default());
                    Js::obj(vec![
                        ("name", action.prop("name")),
                        ("description", description),
                        ("inputSchema", action.prop("inputSchema")),
                    ])
                });
                canvases.push(named(vec![
                    ("canvasId", declared.prop("id")),
                    ("displayName", declared.prop("displayName")),
                    ("description", declared.prop("description")),
                    ("inputSchema", declared.prop("inputSchema")),
                    ("actions", Js::Arr(actions.collect())),
                ]));
            }
            for instance in entry.open_instances() {
                open.push(named(vec![
                    ("instanceId", Js::Str(instance.instance_id)),
                    ("canvasId", Js::Str(instance.canvas_id)),
                    ("input", instance.input.unwrap_or(Js::Undef)),
                ]));
            }
        }
        // The text leaves out what is not set.
        let all = Js::obj(vec![("canvases", Js::Arr(canvases)), ("openCanvases", Js::Arr(open))]);
        parsed(&all.stringify().unwrap_or_default())
    }

    /// The extensions the chat can use, and which of them run.
    async fn listed(&self, owner: &Owner) -> Done<Js> {
        let found = self.resolve(owner).await?;
        let running = self.entries(|entry| {
            entry.owner == *owner && entry.host().is_some_and(|host| host.is_running())
        });
        let running: Vec<_> =
            running.iter().map(|entry| lock(&entry.extension).key.clone()).collect();
        let listed = found.into_iter().map(|extension| {
            let source = match extension.generated_id {
                Some(_) => "session",
                None if extension.owner_workspace_id == "global" => "user",
                None => "project",
            };
            let status = if running.contains(&extension.key) { "running" } else { "dormant" };
            Js::obj(vec![
                ("id", Js::Str(extension.key)),
                ("name", Js::Str(extension.name)),
                ("source", Js::str(source)),
                ("status", Js::str(status)),
            ])
        });
        Ok(Js::Arr(listed.collect()))
    }

    /// What the extension declares; starts it only for a file not seen yet.
    pub(super) async fn declarations(&self, owner: &Owner, extension: &Extension) -> Done<Vec<Js>> {
        self.check_owner(owner).await?;
        if let Some((hash, declared)) = self.state().declared.get(&extension.path) {
            if *hash == extension.hash {
                return Ok(declared.clone());
            }
        }
        Ok(self.hold(owner, extension).await?.host.registered().declarations)
    }

    pub(super) async fn registrations(
        &self,
        owner: &Owner,
        extension: &Extension,
    ) -> Done<Registrations> {
        Ok(self.hold(owner, extension).await?.host.registered())
    }

    /// Stops the extension's runtime, so its next use loads its files again.
    pub(super) async fn reset(&self, owner: &Owner, extension: &Extension) -> Done<()> {
        self.check_owner(owner).await?;
        self.abandon(owner, extension).await;
        self.check_owner(owner).await
    }

    /// [`Self::reset`] whatever became of the chat.
    pub(super) async fn abandon(&self, owner: &Owner, extension: &Extension) {
        let entry = {
            let mut state = self.state();
            state.declared.remove(&extension.path);
            state.entries.get(&(owner.clone(), extension.key.clone())).cloned()
        };
        if let Some(entry) = entry {
            let path = lock(&entry.extension).path.clone();
            self.state().declared.remove(&path);
            self.retire(&entry).await;
        }
    }

    /// Opens a canvas, or shows the open one again; what the extension answered.
    pub(super) async fn open_canvas(
        &self,
        owner: &Owner,
        extension: &Extension,
        instance: Instance,
    ) -> Done<Js> {
        let held = self.hold(owner, extension).await?;
        let known = held.entry.instance(&instance.instance_id);
        if known.is_ok_and(|known| known.canvas_id != instance.canvas_id) {
            return Err("Canvas instance belongs to another canvas".into());
        }
        let opened = held.host.request(HostRequest::Open, &instance.params()).await?;
        held.check()?;
        let mut open = lock(&held.entry.instances);
        let open = open.get_or_insert_default();
        match open.iter_mut().find(|open| open.instance_id == instance.instance_id) {
            Some(known) => *known = instance,
            None => open.push(instance),
        }
        Ok(opened)
    }

    pub(super) async fn invoke(
        &self,
        owner: &Owner,
        extension: &Extension,
        instance_id: &str,
        action: Js,
        input: Js,
    ) -> Done<Js> {
        let held = self.hold(owner, extension).await?;
        let instance = held.entry.instance(instance_id)?;
        let params = Js::obj(vec![
            ("instanceId", Js::Str(instance.instance_id)),
            ("actionName", action),
            ("input", input),
            ("canvasId", Js::Str(instance.canvas_id)),
        ]);
        let result = held.host.request(HostRequest::Invoke, &params).await?;
        held.check()?;
        Ok(result)
    }

    pub(super) async fn close_canvas(
        &self,
        owner: &Owner,
        extension: &Extension,
        instance_id: &str,
    ) -> Done<()> {
        // An action whose script this ends must not hold it up.
        let entry = self.state().entries.get(&(owner.clone(), extension.key.clone())).cloned();
        if let Some(entry) = entry.filter(|entry| entry.instance(instance_id).is_ok()) {
            if let Some(host) = entry.host() {
                host.cancel_scripts();
            }
        }
        let held = self.hold(owner, extension).await?;
        let params = held.entry.instance(instance_id)?.params();
        held.host.request(HostRequest::Close, &params).await?;
        held.check()?;
        if let Some(open) = &mut *lock(&held.entry.instances) {
            open.retain(|open| open.instance_id != instance_id);
        }
        Ok(())
    }

    /// Runs a tool or command of the extension beside its other calls.
    pub(super) async fn run(
        &self,
        owner: &Owner,
        extension: &Extension,
        op: HostRequest,
        params: &Js,
        cancel: &CancellationToken,
    ) -> Done<Js> {
        let mut held = self.hold(owner, extension).await?;
        held.share();
        held.host.request_until(op, params, cancel).await
    }

    fn entries(&self, which: impl Fn(&Entry) -> bool) -> Vec<Arc<Entry>> {
        self.state().entries.values().filter(|entry| which(entry)).cloned().collect()
    }

    /// Stops a runtime for good; answers once its process ended. Until then it
    /// stays listed, so a later call waits for it.
    async fn retire(&self, entry: &Arc<Entry>) {
        entry.retired.cancel();
        entry.dispose().await;
        let _last = entry.queue.lock().await;
        entry.dispose().await;
        let key = (entry.owner.clone(), lock(&entry.extension).key.clone());
        let mut state = self.state();
        if state.entries.get(&key).is_some_and(|known| Arc::ptr_eq(known, entry)) {
            state.entries.remove(&key);
        }
    }

    async fn stop_all(&self, entries: Vec<Arc<Entry>>, publications: Vec<Arc<Publishing>>) {
        entries.iter().for_each(|entry| entry.retired.cancel());
        publications.iter().for_each(|publishing| publishing.stop.cancel());
        join_all(entries.iter().map(|entry| self.retire(entry))).await;
        for publishing in publications {
            publishing.done.cancelled().await;
        }
    }

    /// Stops a chat's runtimes and publications. With `deleted` its generated
    /// canvases and what its extensions kept go too.
    pub(crate) async fn stop_chat(&self, owner: &Owner, deleted: bool) -> Done<()> {
        let publications = {
            let mut state = self.state();
            *state.owner_epochs.entry(owner.clone()).or_default() += 1;
            let own = state.publications.iter().filter(|publishing| publishing.owner == *owner);
            own.cloned().collect()
        };
        self.stop_all(self.entries(|entry| entry.owner == *owner), publications).await;
        if !deleted {
            return Ok(());
        }
        // A chat can be deleted twice at once.
        let _one = self.0.deleting.lock().await;
        let (store, owner) = (self.records()?, owner.clone());
        let deleted = off_thread(move || {
            delete_generated_records(&store, &owner)?;
            let (host, cwd, data_dir) = (Flavor::host(), process_cwd(), store.data_dir());
            let state = session_workspace_path(host, &cwd, data_dir, &owner)?;
            remove_managed_path(data_dir, &state)?;
            remove_managed_path(data_dir, &generated_owner_root(host, &cwd, data_dir, &owner)?)
        });
        Ok(deleted.await??)
    }

    /// The chats with a runtime or files of their extensions.
    async fn owners(&self) -> Done<HashSet<Owner>> {
        let data_dir = self.data_dir()?;
        let kept = off_thread(move || {
            list_session_workspace_owners(Flavor::host(), &process_cwd(), &data_dir)
        });
        let mut owners: HashSet<Owner> = kept.await??.into_iter().collect();
        owners.extend(self.entries(|_| true).iter().map(|entry| entry.owner.clone()));
        Ok(owners)
    }

    async fn stop_chats(
        &self,
        owners: impl IntoIterator<Item = &Owner>,
        deleted: bool,
    ) -> Done<()> {
        let stops = owners.into_iter().map(|owner| self.stop_chat(owner, deleted));
        join_all(stops).await.into_iter().collect()
    }

    /// Cleans up after chats that are gone and stops those that were archived.
    /// With `recover`, at the start, undoes or finishes what a publication of
    /// the others left; it runs no extension.
    pub(crate) async fn sweep(&self, recover: bool) -> Done<()> {
        let mut failed = None;
        for owner in self.owners().await? {
            let chat = self.chat(&owner).await?.1;
            let done = match chat {
                None => self.stop_chat(&owner, true).await,
                Some(_) if recover => self.reconcile(&owner).await,
                Some(chat) if chat.prop("archived").truthy() => self.stop_chat(&owner, false).await,
                Some(_) => Ok(()),
            };
            if let Err(error) = done {
                eprintln!(
                    "[coc-server] cleaning up the canvases of the chat {} failed: {}",
                    owner.process_id, error.message
                );
                failed.get_or_insert(error);
            }
        }
        // What is left at the start is tried again at the next one.
        failed.filter(|_| !recover).map_or(Ok(()), Err)
    }

    /// Whether extensions are on, and how they start; off stops them all.
    pub(crate) async fn configure(&self, enabled: bool, runtime: Runtime) {
        {
            let mut state = self.state();
            (state.enabled, state.runtime) = (enabled, runtime);
        }
        if !enabled {
            self.stop_everything().await;
        }
    }

    pub(super) async fn stop_everything(&self) {
        let publications = {
            let mut state = self.state();
            state.epoch += 1;
            state.declared.clear();
            state.publications.clone()
        };
        self.stop_all(self.entries(|_| true), publications).await;
    }

    pub(super) fn close(&self) {
        self.state().stopped = true;
    }

    /// Stops the workspace's extensions and starts none until
    /// [`Self::workspace_removed`].
    pub(crate) async fn remove_workspace(&self, workspace_id: &str) -> Done<()> {
        if !self.state().removing.insert(workspace_id.to_owned()) {
            return Err("Workspace removal is already pending".into());
        }
        let stopped = async {
            let owners = self.owners().await?;
            let own = owners.iter().filter(|owner| owner.workspace_id == workspace_id);
            self.stop_chats(own, false).await
        };
        let stopped = stopped.await;
        if stopped.is_err() {
            self.state().removing.remove(workspace_id);
        }
        stopped
    }

    pub(crate) async fn workspace_removed(&self, workspace_id: &str, removed: bool) -> Done<()> {
        let done = async {
            if !removed {
                return Ok(());
            }
            let owners = self.owners().await?;
            let own = owners.iter().filter(|owner| owner.workspace_id == workspace_id);
            self.stop_chats(own, true).await
        };
        let done = done.await;
        self.state().removing.remove(workspace_id);
        done
    }

    /// Stops everything and deletes what the extensions kept; none starts until
    /// [`Self::wiped`].
    pub(super) async fn prepare_wipe(&self) -> Done<()> {
        self.state().wipes += 1;
        self.stop_everything().await;
        let deleted = async { self.stop_chats(&self.owners().await?, true).await }.await;
        if deleted.is_err() {
            self.wiped();
        }
        deleted
    }

    pub(super) fn wiped(&self) {
        let mut state = self.state();
        state.wipes = state.wipes.saturating_sub(1);
    }

    /// Lists a publication, so that stopping its chat cancels and awaits it
    /// until the answer is dropped.
    pub(super) fn publishing(&self, owner: &Owner, signal: &CancellationToken) -> Done<Listed> {
        let mut state = self.state();
        state.check_enabled()?;
        let publishing = Arc::new(Publishing {
            owner: owner.clone(),
            stop: signal.child_token(),
            done: CancellationToken::new(),
        });
        state.publications.push(Arc::clone(&publishing));
        let lease = state.lease(owner);
        Ok(Listed { extensions: self.clone(), publishing, lease })
    }
}

/// A publication while it runs.
pub struct Listed {
    extensions: CanvasExtensions,
    publishing: Arc<Publishing>,
    lease: Lease,
}

impl Listed {
    pub fn stop(&self) -> &CancellationToken {
        &self.publishing.stop
    }

    /// Fails once the chat may not publish any more.
    pub fn lease(&self) -> Done<()> {
        let state = self.extensions.state();
        let owner = &self.publishing.owner;
        state.check_enabled()?;
        if state.removing.contains(&owner.workspace_id) {
            return Err(REMOVING.into());
        }
        match state.lease(owner) == self.lease {
            true => Ok(()),
            false => Err("Canvas publication was revoked".into()),
        }
    }

    pub fn check(&self) -> Done<()> {
        match self.publishing.stop.is_cancelled() {
            true => Err(Fail::cancelled()),
            false => self.lease(),
        }
    }
}

impl Drop for Listed {
    fn drop(&mut self) {
        let mut state = self.extensions.state();
        state.publications.retain(|known| !Arc::ptr_eq(known, &self.publishing));
        drop(state);
        self.publishing.done.cancel();
    }
}
