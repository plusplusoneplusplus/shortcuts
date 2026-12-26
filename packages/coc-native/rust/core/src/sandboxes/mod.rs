//! Sandboxes and project threads (was coc's `server/sandboxes`), except the
//! sandbox manager's plans, paths and quotas, which are the `sandbox_*` modules.
//!
//! [`run`] runs one operation by name. What an operation reads or changes
//! outside the file system (stores, git, commands, AI) goes through
//! [`Host`] operations coc answers; each module lists its own.
//! Operations that call no asynchronous host operation can run to the end on
//! the calling thread ([`run_ready`]).

mod attachments;
pub mod chats;
pub mod engine;
mod execution_path;
mod hosting;
pub mod local_files;
mod plugins;
mod pr_record;
mod pr_text;
mod project_threads;
pub mod run_reports;
mod simulators;
mod worktrees;
mod wsl;

use std::future::Future;
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use crate::llm_tools::{Host, ToolError, ToolResult};
use crate::ralph::json::Js;
use crate::sandbox_manager::{git_auth_env, wants_auth_header};
use crate::sandbox_repo_url::ParsedRepoUrl;

/// The host's `git` options for clone, fetch and push: no time limit, and for
/// `https` URLs the connected account's sign-in (`credentialHeader`).
pub async fn network_options(repo: &ParsedRepoUrl, host: &impl Host) -> Result<Js, ToolError> {
    let mut options = Js::obj(vec![("network", Js::Bool(true))]);
    if wants_auth_header(&repo.url) {
        let args = vec![Js::str(&repo.host), Js::str(&repo.url)];
        if let Js::Str(header) = host.call("credentialHeader", args).await? {
            if !header.is_empty() {
                let env = git_auth_env(&repo.host, &header).into_iter();
                options
                    .set("env", Js::Obj(env.map(|(key, value)| (key, Js::Str(value))).collect()));
            }
        }
    }
    Ok(options)
}

/// Run the operation `op`; `ctx` holds what the server binds, such as `nowMs`.
pub async fn run(op: &str, args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    match op {
        "attachments.roots" => Ok(attachments::temp_roots(&args.prop("tmpDir").js_string())),
        "attachments.find" => Ok(attachments::find(args)),
        "attachments.forward" => Ok(attachments::forward(args)),
        "attachments.warning" => Ok(attachments::omission_warning(args)),
        "paths.sandbox" => execution_path::sandbox_path(args),
        "paths.execution" => execution_path::execution_paths(args),
        "plugins.validate" => plugins::validate(args),
        "plugins.save" => plugins::save(args),
        "plugins.prepare" => plugins::prepare(args, host).await,
        "pullRequests.selectRepo" => Ok(pr_record::select_repo(args)),
        "pullRequests.repoInfo" => pr_record::repo_info(args),
        "pullRequests.record" => pr_record::record(args, ctx),
        "pullRequests.recordOpened" => pr_record::record_opened(args, ctx),
        "pullRequests.owners" => pr_record::owners(args),
        "pullRequests.context" => pr_text::read_context(args, host).await,
        "pullRequests.prompt" => Ok(Js::Str(pr_text::prompt(args))),
        "pullRequests.parseText" => Ok(pr_text::parse(&args.prop("raw").js_string())),
        "pullRequests.fallbackTitle" => Ok(Js::Str(pr_text::fallback_title(args))),
        "pullRequests.writeText" => Ok(pr_text::write(args, host).await),
        "pullRequests.open" => worktrees::open_pull_request(args, host).await,
        "pullRequests.changed" => hosting::changed_pull_requests(args, host).await,
        "pullRequests.recordChanged" => Ok(hosting::record_pull_requests(args)),
        "chats.rows" => Ok(chats::rows(args)),
        "chats.progress" => chats::progress(args),
        "chats.allResolved" => Ok(chats::all_resolved(args)),
        "chats.lastActivity" => Ok(chats::last_activity(args)),
        "chats.toResolve" => Ok(chats::to_resolve(args)),
        "host.finished" => hosting::finished(args, ctx, host).await,
        "host.closeCheck" => hosting::close_check(args, host).await,
        "host.explainCapacity" => hosting::explain_capacity(args, ctx, host).await,
        "host.overview" => Ok(hosting::overview(args)),
        "host.firstChat" => hosting::first_chat(args),
        "host.origin" => hosting::origin(args),
        "worktrees.list" => worktrees::list(args, host).await,
        "worktrees.work" => worktrees::list_work(args, host).await,
        "worktrees.heldBranches" => worktrees::held_branches(args, host).await,
        "worktrees.hasUnsavedWork" => Ok(worktrees::has_unsaved_work(args, host).await),
        "worktrees.snapshot" => worktrees::snapshot(args, host).await,
        "worktrees.unpushedCount" => worktrees::unpushed_count(args, host).await,
        "worktrees.resolveBase" => worktrees::resolve_base(args, host).await,
        "worktrees.checkExisting" => worktrees::check_existing(args, host).await,
        "worktrees.apply" => worktrees::apply(args, host).await,
        "simulators.belongs" => Ok(Js::Bool(simulators::belongs(
            &args.prop("name").js_string(),
            &args.prop("sandboxId").js_string(),
        ))),
        "simulators.cleanup" => simulators::cleanup(args, host).await,
        "reports.receipt" => Ok(Js::Str(run_reports::receipt(args))),
        "reports.batchReceipt" => Ok(Js::Str(run_reports::batch_receipt(args))),
        "reports.result" => Ok(run_reports::result(args)),
        "reports.content" => Ok(Js::Str(run_reports::content(args))),
        "reports.batchContent" => Ok(Js::Str(run_reports::batch_content(args))),
        "reports.notice" => Ok(Js::Str(run_reports::notice(args))),
        _ => match op.strip_prefix("threads.") {
            Some(thread) => project_threads::run(thread, args, ctx),
            None => Err(ToolError::new(format!("unknown sandbox operation {op}"))),
        },
    }
}

/// [`run`] for a host that answers every operation at once; `None` when the
/// operation had to wait.
pub fn run_ready(op: &str, args: &Js, ctx: &Js, host: &impl Host) -> Option<ToolResult> {
    let call = pin!(run(op, args, ctx, host));
    match call.poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => Some(result),
        Poll::Pending => None,
    }
}
