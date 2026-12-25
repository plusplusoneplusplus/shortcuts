//! `CreateSandboxThread` and `RestartSandboxThread` for `sandbox_service`,
//! when this process owns the sandboxes. Was `start` and `restart` of coc's
//! `server/sandboxes/remote-project-chats.ts`, which Node still uses for its
//! own tools. The rules are core's `sandboxes::project_threads`.
//!
//! A thread is worked out and its link stored here. Node is asked for
//! - what it knows of the server the thread runs on (`sandbox-thread-host`);
//! - what another server gets along: plugins, Global skills and the project's
//!   own MCP servers and skills (`sandbox-thread-extras`);
//! - the ask for the sandbox (`sandbox-thread-ask`), unless
//!   `sandbox_thread_asks` runs here. Whoever asks also repeats an ask that got
//!   no answer and queues the first message once the sandbox is ready, so only
//!   one process works on a waiting link.

use coc_api::v1::{
    CreateSandboxThreadRequest, CreateSandboxThreadResponse, DeleteSandboxThreadRequest,
    RestartSandboxThreadRequest, RestartSandboxThreadResponse, SandboxThread,
};
use coc_native_core::dreams::now_millis;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::chat_context::files_root;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::repo_groups::{context, Registry};
use coc_native_core::saved_environments;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{get_process_head_json, get_workspaces_json};
use coc_native_core::workspaces::project_files;
use serde_json::{json, Value};

use super::chat_create::{attachments, MAX_ATTACHMENT_BYTES};
use super::sandbox_messages::{items, text, thread_message};
use super::sandbox_reads::{rule, rule_at, unreadable, Reads};
use super::sandbox_results::THREADS;
use super::sandbox_service::{blocking, invalid, is_sandbox_id};
use super::sandbox_thread_asks::chat_images;
use super::sandbox_threads::{LOCAL, NO_THREADS};
use super::sandbox_writes::{detached, refusal};
use super::{failed, Answer, Code, ConnectError};

const STARTING: &str = "starting the thread";

/// A new thread as far as this server can work it out without the other one.
struct Plan {
    environment: Js,
    /// `startRepos`: the repos, title and request.
    repos: Js,
    /// Files of this server that go to another one with the first message.
    paths: Js,
    instructions: Js,
    /// The images of the asking chat that go along.
    images: Vec<Js>,
}

/// A rule's answer, or the refusal in it.
fn allowed(answer: Result<Js, String>) -> Result<Js, Answer> {
    let answer = answer.map_err(|error| failed(STARTING, error))?;
    let refused = answer.prop("refusal");
    if refused.truthy() {
        let status = refused.prop("status").to_number() as u16;
        return Err(refusal(status, text(&refused.prop("message"))));
    }
    Ok(answer)
}

fn from_node(value: &Value) -> Result<Js, Answer> {
    let parsed = value.as_str().and_then(Js::parse);
    parsed.ok_or_else(|| failed(STARTING, "Node's answer is not JSON"))
}

/// `value` when it holds something, else no key at all.
fn some_of(value: Js) -> Js {
    if items(&value).is_empty() {
        Js::Undef
    } else {
        value
    }
}

/// `StartRemoteProjectChatRequest` of the call.
fn asked(request: CreateSandboxThreadRequest) -> Result<Js, Answer> {
    let mut asked = vec![("content", Js::Str(request.content))];
    if !request.attachments.is_empty() {
        asked.push(("attachments", attachments(&request.attachments)?));
    }
    let mode = Some(request.mode).filter(|mode| mode == "ask" || mode == "autopilot");
    let options = [
        ("mode", mode.unwrap_or_default()),
        ("provider", request.provider),
        ("model", request.model),
        ("reasoningEffort", request.reasoning_effort),
        ("effortTier", request.effort_tier),
        ("title", request.title),
        ("timeZone", request.time_zone),
    ];
    let options = options.into_iter().filter(|(_, value)| !value.is_empty());
    asked.extend(options.map(|(key, value)| (key, Js::Str(value))));
    Ok(Js::obj(asked))
}

/// The id of a thread not started yet.
pub(super) fn new_id() -> String {
    format!("rc{}", &uuid::Uuid::new_v4().simple().to_string()[20..])
}

/// The project's pinned files that are inside its files folder.
fn pinned_files(data_dir: &str, project: &str, group: &Js) -> Vec<Js> {
    let root = files_root(data_dir, project);
    let resolve = |pinned: &Js| {
        let args = Js::obj(vec![("op", Js::str("resolve")), ("path", pinned.clone())]);
        project_files::run(&root, &args).ok().map(|found| found.prop("absolute"))
    };
    items(&group.prop("pinnedFiles")).iter().filter_map(resolve).collect()
}

/// The pins of the project's repos, `{ name, files }` each.
fn repo_pins(data_dir: &str, project: &str, group: &Js, workspaces: &Js) -> Result<Js, String> {
    if !group.prop("repoPins").truthy() {
        return Ok(Js::Arr(vec![]));
    }
    // The computer's name and the running clones only show in fields not read here.
    let registry = Registry::from_js(workspaces);
    let listed = context::list(data_dir, &registry, project, "", &Js::Undef)
        .map_err(|error| error.to_js().prop("message").js_string())?;
    let pins = items(&listed).iter().filter(|item| item.prop("url").truthy()).map(|item| {
        let files = item.prop("pinnedFiles");
        let files = if files.is_nullish() { Js::Arr(vec![]) } else { files };
        Js::obj(vec![("name", item.prop("name")), ("files", files)])
    });
    Ok(Js::Arr(pins.collect()))
}

impl Reads {
    pub async fn create_thread(
        self,
        request: CreateSandboxThreadRequest,
    ) -> Result<CreateSandboxThreadResponse, Answer> {
        self.writable()?;
        let project = request.project_id.clone();
        let asked = asked(request)?;
        if project.is_empty() {
            return Err(invalid("a project id is required"));
        }
        let thread = detached(async move { self.start(&project, new_id(), asked).await }).await?;
        Ok(CreateSandboxThreadResponse { thread: Some(thread) })
    }

    /// Start a lost thread again with the options it first started with, then
    /// forget the lost one.
    pub async fn restart_thread(
        self,
        request: RestartSandboxThreadRequest,
    ) -> Result<RestartSandboxThreadResponse, Answer> {
        self.writable()?;
        let RestartSandboxThreadRequest { project_id: project, id, .. } = request;
        if project.is_empty() {
            return Err(invalid("a project id is required"));
        }
        if !is_sandbox_id(&id) {
            return Err(invalid("a sandbox id is required"));
        }
        let thread = detached(async move {
            let link = self.thread(&project, &id).await?;
            if link == Js::Undef {
                return Err(refusal(404, "Remote chat not found"));
            }
            let brief = link.prop("startRequest");
            if !brief.truthy() {
                return Err(refusal(409, "This thread has no saved brief to start again"));
            }
            let started = self.start(&project, new_id(), brief).await?;
            let lost = DeleteSandboxThreadRequest { project_id: project, id };
            match self.delete_thread(lost).await {
                // Someone else forgot it meanwhile.
                Err(Answer::Error(error)) if error.code == Code::NotFound => {}
                removed => drop(removed?),
            }
            Ok(started)
        });
        Ok(RestartSandboxThreadResponse { thread: Some(thread.await?) })
    }

    /// Stores the thread, then has its server asked for a sandbox. A server
    /// that refuses leaves nothing behind; one that does not answer leaves the
    /// thread preparing. `id` is a [`new_id`].
    pub(super) async fn start(
        &self,
        project: &str,
        id: String,
        request: Js,
    ) -> Result<SandboxThread, Answer> {
        let (row, machine) = self.start_row(project, id, request).await?;
        thread_message(&row, &machine).map_err(unreadable)
    }

    /// [`Self::start`] for an agent's tool: the thread as `threads.list` has it.
    pub(crate) async fn start_for_agent(self, project: String, request: Js) -> Result<Js, Answer> {
        self.writable()?;
        let started = async move { self.start_row(&project, new_id(), request).await };
        detached(started).await.map(|(row, _)| row)
    }

    /// A thread that a chat starts is for the user of that chat.
    async fn in_parents_zone(&self, mut request: Js) -> Result<Js, Answer> {
        let parent = text(&request.prop("parentProcessId"));
        if parent.is_empty() || request.prop("timeZone").truthy() {
            return Ok(request);
        }
        let database = self.store()?.database;
        let read = move || get_process_head_json(&database, &parent, false);
        let parent = blocking(move || read().map_err(|error| error.to_string())).await;
        let parent = parent.map_err(|error| failed("reading a thread's parent chat", error))?;
        let parent = parent.as_deref().and_then(Js::parse).unwrap_or(Js::Undef);
        let zone = parent.prop("metadata").prop("timeZone");
        if zone.truthy() {
            request.set("timeZone", zone);
        }
        Ok(request)
    }

    /// The thread's row, and this server's name.
    async fn start_row(
        &self,
        project: &str,
        id: String,
        request: Js,
    ) -> Result<(Js, String), Answer> {
        let request = self.in_parents_zone(request).await?;
        let data_dir = self.data_dir();
        let of = project.to_owned();
        let group = blocking(move || Ok(read_group(&data_dir, &of, false))).await;
        let group = group.map_err(|error| failed(STARTING, error))?.unwrap_or(Js::Undef);
        let place = vec![("request", request.clone()), ("group", group.clone())];
        let place = allowed(rule("threads.startPlace", Js::obj(place)))?;
        let server = place.prop("serverId");

        let known = json!({ "serverId": server.js_string() });
        let known = self.ask_threads("sandbox-thread-host", known).await?;
        if known["threads"] != Value::Bool(true) {
            return Err(ConnectError::new(Code::Unavailable, NO_THREADS).into());
        }
        let mut host = from_node(&known["host"])?;
        if !host.truthy() {
            return Err(refusal(
                409,
                if request.prop("serverId").truthy() {
                    format!("Server '{}' is not registered", server.js_string())
                } else {
                    "The remote server this project runs on is not registered any more".into()
                },
            ));
        }
        let label = host.prop("label");
        if !host.prop("reachable").truthy() {
            return Err(refusal(409, format!("{} is offline", label.js_string())));
        }

        let away = server != Js::str(LOCAL);
        let plan = self.plan(project, request, group, &place, away).await?;
        let (snapshot, extensions) = self.extras(project, away).await?;
        // The name the server is told this one goes by.
        let machine = known["machine"].as_str().unwrap_or_default();
        host.set("machine", Js::str(machine));
        let link = new_link(project, &id, &host, &place, plan, snapshot, extensions)?;

        // On disk before the server hears of it: a stop at any point after
        // this leaves a thread to ask about again.
        self.put_thread(project, &id, &link).await?;
        self.ask_for(project, &id).await?;
        let link = match self.thread(project, &id).await? {
            Js::Undef => link,
            stored => stored,
        };
        let shown = Js::obj(vec![("link", link), ("label", label)]);
        let row = rule("threads.publicLink", shown).map_err(|error| failed(STARTING, error))?;
        Ok((row, machine.to_owned()))
    }

    /// Has the thread's server asked for its sandbox; an error is its refusal.
    async fn ask_for(&self, project: &str, id: &str) -> Result<(), Answer> {
        if let Some(starts) = &self.starts {
            let refused = starts.ask_first(project, id).await;
            let refused = refused.map_err(|error| failed("asking for the sandbox", error))?;
            return refused.map_or(Ok(()), |refused| Err(refused.answer()));
        }
        let asked = json!({ "projectId": project, "id": id });
        let refused = self.ask_threads("sandbox-thread-ask", asked).await?;
        match refused["status"].as_u64() {
            Some(status) => {
                Err(refusal(status as u16, refused["message"].as_str().unwrap_or_default()))
            }
            None => Ok(()),
        }
    }

    async fn plan(
        &self,
        project: &str,
        request: Js,
        group: Js,
        place: &Js,
        away: bool,
    ) -> Result<Plan, Answer> {
        let (data_dir, project) = (self.data_dir(), project.to_owned());
        let database = self.store()?.database;
        let (content, environment) = (place.prop("content"), place.prop("environmentId"));
        let (parent, image_ids) =
            (text(&request.prop("parentProcessId")), request.prop("imageIds"));
        let planned = blocking(move || {
            let environment = match environment.truthy() {
                false => None,
                true => saved_environments::get(&data_dir, &environment.js_string())
                    .map_err(|error| error.message)?,
            };
            let environment = environment.unwrap_or(Js::Undef);
            let workspaces = get_workspaces_json(&database).map_err(|error| error.to_string())?;
            let workspaces = Js::parse(&workspaces).ok_or("the workspaces are not JSON")?;
            let args = vec![
                ("request", request),
                ("group", group.clone()),
                ("workspaces", workspaces.clone()),
                ("environment", environment.clone()),
                ("content", content.clone()),
            ];
            let repos = rule("threads.startRepos", Js::obj(args))?;
            if repos.prop("refusal").truthy() {
                let (paths, instructions) = (Js::Undef, Js::Undef);
                return Ok(Ok(Plan { environment, repos, paths, instructions, images: vec![] }));
            }
            let images = match chat_images(&database, &parent, &image_ids)? {
                Ok(images) => images,
                Err(refused) => return Ok(Err(refused)),
            };
            let mut paths = Vec::new();
            if away {
                let tmp = std::env::temp_dir().to_string_lossy().into_owned();
                let roots = rule("attachments.roots", Js::obj(vec![("tmpDir", Js::Str(tmp))]))?;
                let named = Js::obj(vec![("content", content), ("roots", roots)]);
                paths.extend(items(&rule("attachments.find", named)?).to_vec());
                paths.extend(pinned_files(&data_dir, &project, &group));
            }
            let pins = repo_pins(&data_dir, &project, &group, &workspaces)?;
            let told = vec![
                ("folders", repos.prop("folders")),
                ("pins", pins),
                ("instructions", group.prop("instructions")),
            ];
            let instructions = rule("threads.instructions", Js::obj(told))?;
            Ok(Ok(Plan { environment, repos, paths: Js::Arr(paths), instructions, images }))
        });
        let planned = planned.await.map_err(|error| failed(STARTING, error))?;
        let mut plan = planned.map_err(|refused| invalid(&refused))?;
        plan.repos = allowed(Ok(plan.repos))?;
        Ok(plan)
    }

    /// The plugins, with the skills left out of them, and the project's own
    /// MCP servers and skills. A sandbox on this server reads them live.
    async fn extras(&self, project: &str, away: bool) -> Result<(Js, Js), Answer> {
        if !away {
            return Ok((Js::Undef, Js::Undef));
        }
        let body = json!({ "projectId": project });
        let answer = self.ask_threads("sandbox-thread-extras", body).await?;
        if let Some(message) = answer["error"].as_str() {
            // It tells the user which skill or plugin to turn off.
            return Err(ConnectError::new(Code::Internal, message).into());
        }
        let extras = from_node(&answer["extras"])?;
        Ok((extras.prop("plugins"), extras.prop("projectExtensions")))
    }

    /// What `server` is asked to go on with the sandbox `record` of another
    /// one: `CreateSandboxRequest` with its repos as they were asked for.
    pub(super) async fn moved_body(
        &self,
        project: &str,
        server: &str,
        record: &Js,
    ) -> Result<Js, Answer> {
        let (data_dir, of) = (self.data_dir(), project.to_owned());
        let group = blocking(move || Ok(read_group(&data_dir, &of, false))).await;
        let group = group.map_err(|error| failed(STARTING, error))?.unwrap_or(Js::Undef);
        // For the setup commands and the instructions of the project.
        let request = Js::obj(vec![("content", record.prop("title"))]);
        let plan = self.plan(project, request.clone(), group, &request, false).await?;
        let setup = |url: &Js| {
            let known = [plan.repos.prop("checkout"), plan.repos.prop("available")];
            let known = known.iter().flat_map(|repos| items(repos).to_vec());
            let mut known = known.filter(|repo| repo.prop("url") == *url);
            known.next().map_or(Js::Undef, |repo| repo.prop("setupCommand"))
        };
        let wanted = |repos: &Js| {
            let repos = items(repos).iter().map(|repo| {
                let kept = ["url", "name", "readOnly", "baseRef"];
                let mut wanted: Vec<_> = kept.iter().map(|key| (*key, repo.prop(key))).collect();
                wanted.push(("setupCommand", setup(&repo.prop("url"))));
                Js::obj(wanted)
            });
            Js::Arr(repos.collect())
        };
        let mut body = vec![
            ("repos", wanted(&record.prop("repos"))),
            ("available", some_of(wanted(&record.prop("available")))),
            ("title", record.prop("title")),
        ];
        let known = json!({ "serverId": server });
        let known = self.ask_threads("sandbox-thread-host", known).await?;
        let host = from_node(&known["host"])?;
        let (snapshot, extensions) = self.extras(project, server != LOCAL).await?;
        let machine = known["machine"].as_str().map_or(Js::Undef, Js::str);
        body.extend([
            ("origin", origin(project, &host, plan.instructions, machine)),
            ("projectExtensions", extensions),
            ("pluginSnapshot", snapshot.prop("snapshot")),
        ]);
        Ok(Js::obj(body))
    }

    async fn put_thread(&self, project: &str, id: &str, link: &Js) -> Result<(), Answer> {
        let (database, project, id) = (self.store()?.database, project.to_owned(), id.to_owned());
        let link = link.stringify().ok_or_else(|| failed(STARTING, "its link is empty"))?;
        let stored = blocking(move || {
            Documents::new(database, THREADS)
                .and_then(|threads| threads.put(&project, &id, &link, now_millis()))
                .map_err(|error| error.to_string())
        });
        stored.await.map_err(|error| failed("storing the thread", error))
    }
}

/// Whom a sandbox on another server is made for.
fn origin(project: &str, host: &Js, instructions: Js, machine: Js) -> Js {
    let some = |value: Js| Some(value).filter(Js::truthy).unwrap_or(Js::Undef);
    Js::obj(vec![
        ("server", host.prop("origin")),
        ("project", Js::str(project)),
        ("instructions", some(instructions)),
        ("label", some(machine)),
    ])
}

/// The link to store: what the server is asked, and the first message for a
/// server that does not queue it itself.
fn new_link(
    project: &str,
    id: &str,
    host: &Js,
    place: &Js,
    plan: Plan,
    snapshot: Js,
    extensions: Js,
) -> Result<Js, Answer> {
    let on_host = host.prop("firstChatOnHost");
    let request = plan.repos.prop("request");
    let (mut first_chat, mut warning) = (Js::Undef, Js::Undef);
    let broken = |error| failed(STARTING, error);
    if on_host.truthy() {
        let sent = Js::obj(vec![
            ("content", place.prop("content")),
            ("paths", plan.paths.clone()),
            ("maxSize", Js::Num(MAX_ATTACHMENT_BYTES as f64)),
        ]);
        let sent = rule("attachments.forward", sent).map_err(broken)?;
        warning = rule("attachments.warning", sent.prop("omissions")).map_err(broken)?;
        let mut files = items(&sent.prop("attachments")).to_vec();
        files.extend(plan.images.iter().cloned());
        files.extend(items(&request.prop("attachments")).to_vec());
        let chat = Js::obj(vec![
            ("request", request.clone()),
            ("content", sent.prop("content")),
            ("mode", place.prop("mode")),
            ("attachments", Js::Arr(files)),
        ]);
        first_chat = rule("threads.firstChat", chat).map_err(broken)?;
    }
    let mut image_ids: Vec<Js> = Vec::new();
    if !plan.images.is_empty() {
        for id in items(&request.prop("imageIds")) {
            if !image_ids.contains(id) {
                image_ids.push(id.clone());
            }
        }
    }
    let origin = origin(project, host, plan.instructions, host.prop("machine"));
    let body = Js::obj(vec![
        ("requestId", Js::str(id)),
        ("repos", plan.repos.prop("checkout")),
        ("available", some_of(plan.repos.prop("available"))),
        ("title", plan.repos.prop("title")),
        ("origin", origin),
        ("environmentId", plan.environment.prop("id")),
        ("projectExtensions", extensions),
        ("pluginSnapshot", snapshot.prop("snapshot")),
        ("firstChat", first_chat),
    ]);
    let ask = Js::obj(vec![
        ("body", body),
        ("copy", plan.repos.prop("checkoutCopy")),
        ("identity", host.prop("identity")),
    ]);
    let link = Js::obj(vec![
        ("id", Js::str(id)),
        ("projectId", Js::str(project)),
        ("serverId", place.prop("serverId")),
        ("title", plan.repos.prop("title")),
        ("content", place.prop("content")),
        ("mode", place.prop("mode")),
        ("request", request),
        ("attachmentWarning", warning),
        ("imageIds", some_of(Js::Arr(image_ids))),
        ("skippedSkills", snapshot.prop("skipped")),
        ("reports", host.prop("reports")),
        ("firstChatOnHost", on_host),
        ("attachmentPaths", plan.paths),
        ("ask", ask),
    ]);
    let now = Js::obj(vec![("nowMs", Js::Num(now_millis() as f64))]);
    rule_at("threads.newLink", link, &now).map_err(broken)
}
