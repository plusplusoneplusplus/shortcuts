//! What becomes of a sandbox's work, for `sandbox_service` when this process
//! owns the sandboxes: `CreateSandboxPullRequests` and `ApplySandboxThread`.
//! Was `createPullRequests` and `applyToFolders` of coc's
//! `server/sandboxes/sandbox-service.ts` and `apply` of its
//! `remote-project-chats.ts`.
//!
//! The rules and Git are here. Node writes a pull request's text with AI, and
//! pushes and opens it with the connected account (`pullRequestText` and
//! `createPr`, asked like the rest the engine needs of Node).

use coc_api::v1::{
    ApplySandboxThreadRequest, ApplySandboxThreadResponse, CreateSandboxPullRequestsRequest,
    CreateSandboxPullRequestsResponse, SandboxApplyMode, SandboxApplyResult,
    SandboxPullRequestResult,
};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::llm_tools::{Host, HostFuture};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::sandboxes::run;
use coc_native_core::schedules::js_trim;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::get_workspaces_json;

use super::sandbox_messages::{items, one_of, sandbox_message, text};
use super::sandbox_reads::{rule, unreadable, Reads, Rules};
use super::sandbox_service::{blocking, invalid, is_sandbox_id};
use super::sandbox_writes::{assert_enabled, detached, refusal, status_is};
use super::{failed, Answer};

/// The `documents` collection of the projects' threads, by project.
pub const THREADS: &str = "remote-project-chats";
/// The longest title a caller can give, in UTF-16 units.
const TITLE_MAX: usize = 200;

const OPENED: [&str; 5] = ["created", "existing", "no-changes", "uncommitted", "failed"];
const APPLIED: [&str; 7] =
    ["applied", "no-changes", "uncommitted", "no-folder", "folder-dirty", "conflict", "failed"];

/// The rules' host for one repo's pull request, which adds its text.
struct Opening<'a> {
    rules: &'a Rules,
    record: &'a Js,
    repo: &'a Js,
    title: &'a str,
    body: &'a str,
}

impl Opening<'_> {
    /// A title the caller gave wins. An open pull request keeps its own (it is
    /// only pushed to). Otherwise Node writes it from the branch.
    async fn text(&self) -> Result<Js, coc_native_core::llm_tools::ToolError> {
        let given = |title: Js| {
            let mut text = vec![("title", title)];
            if !self.body.is_empty() {
                text.push(("body", Js::str(self.body)));
            }
            Js::obj(text)
        };
        if !self.title.is_empty() {
            return Ok(given(Js::str(self.title)));
        }
        let known = self.repo.prop("pullRequest");
        let state = known.prop("state");
        if known.truthy() && state != Js::str("merged") && state != Js::str("closed") {
            return Ok(Js::obj(vec![("title", self.record.prop("title"))]));
        }
        let asked = vec![self.record.clone(), self.repo.clone()];
        let written = self.rules.engine.call("pullRequestText", asked).await?;
        Ok(if self.body.is_empty() { written } else { given(written.prop("title")) })
    }
}

impl Host for Opening<'_> {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        if op == "text" {
            return Box::pin(self.text());
        }
        self.rules.call(op, args)
    }
}

/// `value.trim().slice(0, TITLE_MAX)`.
fn title(value: &str) -> String {
    let units: Vec<u16> = js_trim(value).encode_utf16().take(TITLE_MAX).collect();
    String::from_utf16_lossy(&units)
}

impl Reads {
    /// Push each writable repo's branch and open its pull request. Repos with
    /// no commits or with uncommitted changes are reported, not touched.
    pub async fn create_pull_requests(
        self,
        request: CreateSandboxPullRequestsRequest,
    ) -> Result<CreateSandboxPullRequestsResponse, Answer> {
        self.writable()?;
        if !is_sandbox_id(&request.id) {
            return Err(invalid("a sandbox id is required"));
        }
        detached(async move {
            let id = &request.id;
            let (record, context) = self.known(id).await?;
            assert_enabled(&record, &context)?;
            check_ready(id, &record)?;
            let (rules, title) = (self.rules()?, title(&request.title));
            let (mut results, mut opened) = (vec![], vec![]);
            let repos = record.prop("repos");
            for repo in items(&repos).iter().filter(|repo| !repo.prop("readOnly").truthy()) {
                let host = Opening {
                    rules: &rules,
                    record: &record,
                    repo,
                    title: &title,
                    body: &request.body,
                };
                let args = vec![("repo", repo.clone()), ("draft", Js::Bool(request.draft))];
                let done = run("pullRequests.open", &Js::obj(args), &Js::obj(vec![]), &host).await;
                let done = done.map_err(|e| failed("opening a pull request", e.message))?;
                let result = done.prop("result");
                results.push(SandboxPullRequestResult {
                    repo: text(&result.prop("name")),
                    outcome: one_of(&result.prop("outcome"), &OPENED),
                    url: text(&result.prop("url")),
                    error: text(&result.prop("error")),
                });
                opened.push((repo.prop("name"), done.prop("pullRequest")));
            }
            // As it is now: opening takes a while, and Node also records on it.
            let mut latest = self.record(id).await?;
            if latest == Js::Undef || status_is(&latest, "removed") {
                latest = record;
            } else {
                let mut repos = latest.prop("repos");
                if let Js::Arr(repos) = &mut repos {
                    for (name, pull_request) in opened {
                        let repo = repos.iter_mut().find(|repo| repo.prop("name") == name);
                        if let Some(repo) = repo.filter(|_| pull_request.truthy()) {
                            repo.set("pullRequest", pull_request);
                        }
                    }
                }
                latest.set("repos", repos);
                latest.set("updatedAt", Js::Str(iso_from_millis(now_millis())));
                let saved = rules.engine.call("putRecord", vec![latest.clone()]).await;
                saved.map_err(|error| failed("saving the sandbox", error.message))?;
            }
            let record = self.count_unpushed(id, latest).await?;
            let store = self.store()?;
            let sandbox = blocking(move || {
                sandbox_message(&store.with_chats(&record, &context.last_output)?)
            });
            let sandbox = Some(sandbox.await.map_err(unreadable)?);
            Ok(CreateSandboxPullRequestsResponse { results, sandbox })
        })
        .await
    }

    /// Bring a local sandbox chat's work into the project's own folders: each
    /// repo goes to the member folder with the same repo URL.
    pub async fn apply_thread(
        self,
        request: ApplySandboxThreadRequest,
    ) -> Result<ApplySandboxThreadResponse, Answer> {
        self.writable()?;
        if request.project_id.is_empty() {
            return Err(invalid("a project id is required"));
        }
        if !is_sandbox_id(&request.id) {
            return Err(invalid("a sandbox id is required"));
        }
        detached(async move {
            let link = self.thread(&request.project_id, &request.id).await?;
            if link == Js::Undef {
                return Err(refusal(404, "Chat not found"));
            }
            if link.prop("serverId") != Js::str("local") {
                let message =
                    "Only chats in sandboxes on this computer can be applied to its folders";
                return Err(refusal(400, message));
            }
            let id = text(&link.prop("sandboxId"));
            // Also refuses a server without sandboxes, as Node does.
            let (record, _) = self.known(&id).await?;
            if record == Js::Undef {
                return Err(refusal(404, "The sandbox was removed"));
            }
            let folders = self.folders(&request.project_id, record.prop("repos")).await?;
            if status_is(&record, "removed") {
                return Err(refusal(404, format!("Sandbox \"{id}\" not found")));
            }
            if !record.prop("local").truthy() {
                let message = "Only sandboxes on this computer can be applied to its folders";
                return Err(refusal(400, message));
            }
            check_ready(&id, &record)?;
            let rules = self.rules()?;
            let busy = rules.engine.call("isBusy", vec![record.clone()]).await;
            if busy.map_err(|e| failed("looking for running chats", e.message))?.truthy() {
                return Err(refusal(409, "A chat in this sandbox is still running"));
            }
            let mode = match request.mode() {
                SandboxApplyMode::Merge => "merge",
                _ => "squash",
            };
            let mut results = vec![];
            let repos = record.prop("repos");
            for repo in items(&repos).iter().filter(|repo| !repo.prop("readOnly").truthy()) {
                let pair = items(&folders).iter().find(|pair| items(pair)[0] == repo.prop("name"));
                let args = Js::obj(vec![
                    ("record", record.clone()),
                    ("repo", repo.clone()),
                    ("folder", pair.map_or(Js::Undef, |pair| items(pair)[1].clone())),
                    ("mode", Js::str(mode)),
                ]);
                let done = run("worktrees.apply", &args, &Js::obj(vec![]), &rules).await;
                let done = done.map_err(|e| failed("applying the sandbox", e.message))?;
                results.push(SandboxApplyResult {
                    repo: text(&done.prop("name")),
                    outcome: one_of(&done.prop("outcome"), &APPLIED),
                    folder: text(&done.prop("folder")),
                    commit: text(&done.prop("commit")),
                    error: text(&done.prop("error")),
                });
            }
            Ok(ApplySandboxThreadResponse { results })
        })
        .await
    }

    /// The project's thread; `Undef` when there is none.
    pub async fn thread(&self, project: &str, id: &str) -> Result<Js, Answer> {
        let (database, project, id) = (self.store()?.database, project.to_owned(), id.to_owned());
        let link = blocking(move || {
            let threads = Documents::new(database, THREADS);
            let link = threads.and_then(|threads| threads.get(&project, &id));
            let Some(link) = link.map_err(|error| error.to_string())? else {
                return Ok(Js::Undef);
            };
            Js::parse(&link).ok_or_else(|| format!("the thread {id} is not JSON"))
        });
        link.await.map_err(|error| failed("reading the thread", error))
    }

    /// The project's thread with this id, or whose chat has it, as agents name
    /// threads both ways; `Undef` when there is none.
    pub async fn named_thread(&self, project: &str, id: &str) -> Result<Js, Answer> {
        let link = self.thread(project, id).await?;
        if link != Js::Undef {
            return Ok(link);
        }
        let (database, project) = (self.store()?.database, project.to_owned());
        let links = blocking(move || {
            let threads = Documents::new(database, THREADS);
            threads.and_then(|threads| threads.list(&project)).map_err(|error| error.to_string())
        });
        let links = links.await.map_err(|error| failed("reading the threads", error))?;
        let mut links = links.iter().filter_map(|(_, link)| Js::parse(link));
        Ok(links.find(|link| link.prop("processId") == Js::str(id)).unwrap_or(Js::Undef))
    }

    /// `[repo name, { name, path }]` for each of `repos` the project has a folder of.
    async fn folders(&self, project: &str, repos: Js) -> Result<Js, Answer> {
        let (database, project) = (self.store()?.database, project.to_owned());
        let data_dir = self.chats.data_dir().unwrap_or_default();
        let folders = blocking(move || {
            let group = read_group(&data_dir.to_string_lossy(), &project, false);
            let workspaces = get_workspaces_json(&database).map_err(|error| error.to_string())?;
            let args = Js::obj(vec![
                ("members", group.map_or(Js::Undef, |group| group.prop("members"))),
                ("workspaces", Js::parse(&workspaces).ok_or("the workspaces are not JSON")?),
                ("repos", repos),
            ]);
            rule("threads.applyFolders", args)
        });
        folders.await.map_err(|error| failed("reading the project's folders", error))
    }
}

fn check_ready(id: &str, record: &Js) -> Result<(), Answer> {
    if *record == Js::Undef || status_is(record, "removed") {
        return Err(refusal(404, format!("Sandbox \"{id}\" not found")));
    }
    if !status_is(record, "ready") {
        return Err(refusal(409, "The sandbox is not ready"));
    }
    Ok(())
}
