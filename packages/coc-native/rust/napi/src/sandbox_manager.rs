use coc_native_core::sandbox_manager as core;
use napi::bindgen_prelude::{AsyncTask, Error, Result};
use napi_derive::napi;
use std::collections::HashMap;

use crate::task::Blocking;

fn io_error(context: &str, error: std::io::Error) -> Error {
    Error::from_reason(format!("{context}: {error}"))
}

/// Where sandboxes and shared clones go (`sandboxes.location`): empty means
/// `<dataDir>/sandboxes`, a leading `~` is the home folder, a relative path
/// is taken from the data directory.
#[napi]
pub fn sandbox_resolve_location(data_dir: String, location: Option<String>) -> String {
    let home = coc_base::paths::home_dir().unwrap_or_default();
    let cwd = std::env::current_dir().unwrap_or_default();
    core::resolve_location(&data_dir, location.as_deref(), &home, &cwd)
}

/// The shared bare clone of a repo URL under a sandbox location (a clone made
/// before slugs, at `repos/<host>/<path>.git`, where one exists). Throws the
/// URL's parse error.
#[napi]
pub fn sandbox_clone_path(location: String, url: String) -> Result<String> {
    core::clone_path(&location, &url).map_err(Error::from_reason)
}

/// `<location>/warm/<clone slug>.json`.
#[napi]
pub fn sandbox_warm_state_path(location: String, clone: String) -> String {
    core::warm_state_path(&location, &clone)
}

#[napi(object)]
pub struct NativeSandboxKeyLimit {
    pub repo: String,
    pub limit: f64,
}

/// `sandboxes.repoLimits` keyed by repo key, in first-seen order.
#[napi]
pub fn sandbox_repo_limits_by_key(text: String) -> Vec<NativeSandboxKeyLimit> {
    core::repo_limits(&text)
        .into_iter()
        .map(|(repo, limit)| NativeSandboxKeyLimit { repo, limit })
        .collect()
}

/// Why a sandbox holding the `requested` repo URLs may not start (HTTP 429),
/// given the repo URLs of every sandbox taking a slot; null admits it.
#[napi]
pub fn sandbox_admission_error(
    active: Vec<Vec<String>>,
    max_sandboxes: f64,
    max_per_repo: f64,
    repo_limits: String,
    requested: Vec<String>,
) -> Option<String> {
    core::admission_error(&active, max_sandboxes, max_per_repo, &repo_limits, &requested)
}

/// The refusal for a checkout the disk cannot take, or null.
#[napi]
pub fn sandbox_disk_shortfall(
    free: Option<f64>,
    held: f64,
    bytes: f64,
    reserve: f64,
    location: String,
) -> Option<String> {
    core::disk_shortfall(free, held, bytes, reserve, &location)
}

/// Whether writing `bytes` leaves `reserve` free (`held` taken by others).
#[napi]
pub fn sandbox_fits_disk(free: f64, held: f64, bytes: f64, reserve: f64) -> bool {
    core::fits_disk(free, held, bytes, reserve)
}

/// Bytes a checkout takes, from `git ls-tree -r -l` output.
#[napi]
pub fn sandbox_checkout_bytes(ls_tree: String) -> f64 {
    core::checkout_bytes(&ls_tree)
}

/// Free bytes on the disk holding `dir` (its nearest existing ancestor).
#[napi(ts_return_type = "Promise<number | null>")]
pub fn sandbox_disk_free_bytes(dir: String) -> AsyncTask<Blocking<Option<f64>>> {
    AsyncTask::new(Blocking::new(move || {
        core::disk_free_bytes(&dir).map_err(|e| io_error(&format!("statfs {dir}"), e))
    }))
}

#[napi(object)]
pub struct NativeSandboxStatusRecord {
    pub status: String,
    pub urls: Vec<String>,
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeSandboxCachedRepo {
    pub repo: String,
    pub last_fetch_at: Option<String>,
}

#[napi(object)]
pub struct NativeSandboxStatusInput {
    pub enabled: bool,
    pub free_bytes: Option<f64>,
    pub min_free_bytes: f64,
    pub max_sandboxes: f64,
    pub max_per_repo: f64,
    pub repo_limits: String,
    pub records: Vec<NativeSandboxStatusRecord>,
    pub cached: Vec<NativeSandboxCachedRepo>,
    pub auth_hosts: Vec<String>,
}

#[napi(object)]
pub struct NativeSandboxRepoUsage {
    pub repo: String,
    pub active: f64,
    pub limit: f64,
}

#[napi(object)]
pub struct NativeSandboxStatusSummary {
    pub state: String,
    pub active: f64,
    pub preparing: f64,
    pub parked: f64,
    pub usage: Vec<NativeSandboxRepoUsage>,
    pub cached: Vec<NativeSandboxCachedRepo>,
    pub hosts: Vec<String>,
}

/// Status state, capacity, per-repo usage (by `localeCompare`), the cache
/// sorted the same way and the hosts to check sign-ins for (`sort()`).
#[napi]
pub fn sandbox_status_summary(input: NativeSandboxStatusInput) -> NativeSandboxStatusSummary {
    let summary = core::status_summary(core::StatusInput {
        enabled: input.enabled,
        free_bytes: input.free_bytes,
        min_free_bytes: input.min_free_bytes,
        max_sandboxes: input.max_sandboxes,
        max_per_repo: input.max_per_repo,
        repo_limits: input.repo_limits,
        records: input
            .records
            .into_iter()
            .map(|r| core::StatusRecord { status: r.status, urls: r.urls })
            .collect(),
        cached: input
            .cached
            .into_iter()
            .map(|c| core::CachedRepo { repo: c.repo, last_fetch_at: c.last_fetch_at })
            .collect(),
        auth_hosts: input.auth_hosts,
    });
    NativeSandboxStatusSummary {
        state: summary.state.to_owned(),
        active: summary.active,
        preparing: summary.preparing,
        parked: summary.parked,
        usage: summary
            .usage
            .into_iter()
            .map(|u| NativeSandboxRepoUsage { repo: u.repo, active: u.active, limit: u.limit })
            .collect(),
        cached: summary
            .cached
            .into_iter()
            .map(|c| NativeSandboxCachedRepo { repo: c.repo, last_fetch_at: c.last_fetch_at })
            .collect(),
        hosts: summary.hosts,
    }
}

#[napi(object)]
pub struct NativeSandboxCache {
    pub repos: Vec<NativeSandboxCachedRepo>,
    pub cache_bytes: f64,
}

/// The shared clones under a location (repo key, last fetch) and their size.
#[napi(ts_return_type = "Promise<NativeSandboxCache>")]
pub fn sandbox_cached_repos(location: String) -> AsyncTask<Blocking<NativeSandboxCache>> {
    AsyncTask::new(Blocking::new(move || {
        let (repos, cache_bytes) = core::cached_repos(&location).map_err(|e| {
            io_error(&format!("Cannot read the sandbox clone cache in {location}"), e)
        })?;
        Ok(NativeSandboxCache {
            repos: repos
                .into_iter()
                .map(|c| NativeSandboxCachedRepo { repo: c.repo, last_fetch_at: c.last_fetch_at })
                .collect(),
            cache_bytes,
        })
    }))
}

#[napi(object)]
pub struct NativeSandboxHostLimits {
    pub max_busy: f64,
    pub min_available_mem_bytes: f64,
}

/// `maxBusy` (unset or 0: half the CPUs, at least 1) and the memory to keep.
#[napi]
pub fn sandbox_host_limits(
    cpus: f64,
    max_busy: Option<f64>,
    min_available: Option<f64>,
) -> NativeSandboxHostLimits {
    let (max_busy, min_available_mem_bytes) = core::host_limits(cpus, max_busy, min_available);
    NativeSandboxHostLimits { max_busy, min_available_mem_bytes }
}

/// Whether a parked sandbox outlived `parkDays` (default 30).
#[napi]
pub fn sandbox_parked_expired(
    parked_at: Option<String>,
    updated_at: String,
    now: String,
    park_days: Option<f64>,
) -> bool {
    core::parked_expired(parked_at.as_deref(), &updated_at, &now, park_days)
}

/// Whether a sandbox has been idle `idleDays` (0 or less: never by time).
#[napi]
pub fn sandbox_idle(updated_at: String, activity: f64, now: String, idle_days: f64) -> bool {
    core::sandbox_idle(&updated_at, activity, &now, idle_days)
}

#[napi(object)]
pub struct NativeSandboxUpkeepRecord {
    pub root_path: String,
    pub status: String,
    pub urls: Vec<String>,
    pub updated_at: String,
}

fn upkeep(records: Vec<NativeSandboxUpkeepRecord>) -> Vec<core::UpkeepRecord> {
    records
        .into_iter()
        .map(|r| core::UpkeepRecord {
            root_path: r.root_path,
            status: r.status,
            urls: r.urls,
            updated_at: r.updated_at,
        })
        .collect()
}

/// Shared clones to drop: unused by any sandbox and older than `cacheDays`.
#[napi(ts_return_type = "Promise<string[]>")]
pub fn sandbox_cache_to_drop(
    location: String,
    records: Vec<NativeSandboxUpkeepRecord>,
    busy: Vec<String>,
    now: String,
    cache_days: Option<f64>,
) -> AsyncTask<Blocking<Vec<String>>> {
    let records = upkeep(records);
    AsyncTask::new(Blocking::new(move || {
        core::cache_to_drop(&location, &records, &busy, &now, cache_days)
            .map_err(|e| io_error(&format!("Cannot scan the sandbox clone cache in {location}"), e))
    }))
}

#[napi(object)]
pub struct NativeSandboxTrashEntry {
    pub id: String,
    pub path: String,
}

/// Named sandbox folders waiting in `<location>/.trash`.
#[napi]
pub fn sandbox_trash_entries(location: String) -> Result<Vec<NativeSandboxTrashEntry>> {
    core::trash_entries(&location)
        .map(|entries| {
            entries.into_iter().map(|(id, path)| NativeSandboxTrashEntry { id, path }).collect()
        })
        .map_err(|e| io_error("Cannot read sandbox trash", e))
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeSandboxSetup {
    pub command: String,
    pub ok: bool,
    pub output: Option<String>,
}

#[napi(object)]
pub struct NativeSandboxSpare {
    pub id: String,
    pub url: String,
    pub name: String,
    pub path: String,
    pub state: String,
    pub environment_id: Option<String>,
    pub created_at: String,
    pub base_sha: Option<String>,
    pub setup: Option<NativeSandboxSetup>,
}

fn setup_to_core(s: NativeSandboxSetup) -> core::SetupInfo {
    core::SetupInfo { command: s.command, ok: s.ok, output: s.output }
}

fn setup_from_core(s: core::SetupInfo) -> NativeSandboxSetup {
    NativeSandboxSetup { command: s.command, ok: s.ok, output: s.output }
}

fn spare_to_core(s: NativeSandboxSpare) -> core::WarmSpare {
    core::WarmSpare {
        id: s.id,
        url: s.url,
        name: s.name,
        path: s.path,
        state: s.state,
        environment_id: s.environment_id,
        created_at: s.created_at,
        base_sha: s.base_sha,
        setup: s.setup.map(setup_to_core),
    }
}

fn spare_from_core(s: core::WarmSpare) -> NativeSandboxSpare {
    NativeSandboxSpare {
        id: s.id,
        url: s.url,
        name: s.name,
        path: s.path,
        state: s.state,
        environment_id: s.environment_id,
        created_at: s.created_at,
        base_sha: s.base_sha,
        setup: s.setup.map(setup_from_core),
    }
}

/// A spare state file, or null when unreadable or incomplete.
#[napi]
pub fn sandbox_read_spare(file: String) -> Option<NativeSandboxSpare> {
    core::read_spare(&file).map(spare_from_core)
}

/// Write a spare state file (its folder made first).
#[napi]
pub fn sandbox_write_spare(file: String, spare: NativeSandboxSpare) -> Result<()> {
    core::write_spare(&file, &spare_to_core(spare))
        .map_err(|e| io_error(&format!("Cannot write {file}"), e))
}

#[napi(object)]
pub struct NativeSandboxPlannedRepoRef {
    pub url: String,
    pub name: String,
}

#[napi(object)]
pub struct NativeSandboxSpareCandidate {
    pub index: u32,
    pub file: String,
    pub spare: NativeSandboxSpare,
}

/// Ready spares the planned repos could take, in plan order.
#[napi]
pub fn sandbox_spare_candidates(
    location: String,
    planned: Vec<NativeSandboxPlannedRepoRef>,
    warming: Vec<String>,
) -> Vec<NativeSandboxSpareCandidate> {
    let planned: Vec<(String, String)> = planned.into_iter().map(|p| (p.url, p.name)).collect();
    core::spare_candidates(&location, &planned, &warming)
        .into_iter()
        .map(|c| NativeSandboxSpareCandidate {
            index: c.index as u32,
            file: c.file,
            spare: spare_from_core(c.spare),
        })
        .collect()
}

/// Take a spare by deleting its state file; false when that fails.
#[napi]
pub fn sandbox_claim_spare_file(file: String) -> bool {
    core::claim_spare_file(&file)
}

#[napi(object)]
pub struct NativeSandboxSpareFile {
    pub file: String,
    pub spare: NativeSandboxSpare,
}

#[napi(object)]
pub struct NativeSandboxWarmTarget {
    pub record: u32,
    pub repo: u32,
}

#[napi(object)]
pub struct NativeSandboxPrewarmPlan {
    pub drop: Vec<NativeSandboxSpareFile>,
    pub warm: Vec<NativeSandboxWarmTarget>,
}

/// The spares `prewarm()` drops and the repos (record and repo index) it warms.
#[napi(ts_return_type = "Promise<NativeSandboxPrewarmPlan>")]
pub fn sandbox_prewarm_plan(
    location: String,
    enabled: bool,
    records: Vec<NativeSandboxUpkeepRecord>,
    warming: Vec<String>,
    now: String,
    cache_days: Option<f64>,
) -> AsyncTask<Blocking<NativeSandboxPrewarmPlan>> {
    let records = upkeep(records);
    AsyncTask::new(Blocking::new(move || {
        let plan = core::prewarm_plan(&location, enabled, &records, &warming, &now, cache_days)
            .map_err(|e| {
                io_error(&format!("Cannot scan the sandbox clone cache in {location}"), e)
            })?;
        Ok(NativeSandboxPrewarmPlan {
            drop: plan
                .drop
                .into_iter()
                .map(|(file, spare)| NativeSandboxSpareFile { file, spare: spare_from_core(spare) })
                .collect(),
            warm: plan
                .warm
                .into_iter()
                .map(|(record, repo)| NativeSandboxWarmTarget {
                    record: record as u32,
                    repo: repo as u32,
                })
                .collect(),
        })
    }))
}

/// The sandbox folder of a dropped spare to delete, or null when it is not safe.
#[napi]
pub fn sandbox_spare_root(location: String, spare: NativeSandboxSpare) -> Option<String> {
    core::spare_root(&location, &spare_to_core(spare))
}

/// The spare's setup run to reuse (same commit, command and environment), or null.
#[napi]
pub fn sandbox_reusable_warm_setup(
    spare_setup: Option<NativeSandboxSetup>,
    spare_base_sha: Option<String>,
    spare_environment_id: Option<String>,
    base_sha: Option<String>,
    command: Option<String>,
    environment_id: Option<String>,
) -> Option<NativeSandboxSetup> {
    let setup = spare_setup.map(setup_to_core);
    core::reusable_warm_setup(
        setup.as_ref(),
        spare_base_sha.as_deref(),
        spare_environment_id.as_deref(),
        base_sha.as_deref(),
        command.as_deref(),
        environment_id.as_deref(),
    )
    .map(setup_from_core)
}

#[napi(object)]
pub struct NativeSandboxSetupRun {
    pub ok: bool,
    pub output: String,
}

/// A repo's recorded setup from the copy error, a reused spare run or its own run.
#[napi]
pub fn sandbox_setup_outcome(
    command: Option<String>,
    copy_error: Option<String>,
    warm: Option<NativeSandboxSetup>,
    run: Option<NativeSandboxSetupRun>,
) -> Option<NativeSandboxSetup> {
    let warm = warm.map(setup_to_core);
    core::setup_outcome(
        command.as_deref(),
        copy_error.as_deref(),
        warm.as_ref(),
        run.as_ref().map(|r| (r.ok, r.output.as_str())),
    )
    .map(setup_from_core)
}

/// `Copying ignored files failed: <message>`.
#[napi]
pub fn sandbox_copy_error_message(message: String) -> String {
    core::copy_error_message(&message)
}

/// The ignored entries to copy, from `git ls-files ... --directory -z`.
#[napi]
pub fn sandbox_copy_candidates(listed: String, patterns: Vec<String>) -> Vec<String> {
    core::copy_candidates(&listed, &patterns)
}

/// The most ignored entries copied into one checkout.
#[napi]
pub fn sandbox_max_copied() -> u32 {
    core::MAX_COPIED as u32
}

/// A new sandbox's title: the request's trimmed and cut to 120, else `fallback`.
#[napi]
pub fn sandbox_record_title(title: Option<String>, fallback: String) -> String {
    core::record_title(title.as_deref(), &fallback)
}

/// Git config carrying `header` for clone/fetch of an https `url`; null for
/// other URLs or no header.
#[napi]
pub fn sandbox_git_auth_env(
    url: String,
    host: String,
    header: Option<String>,
) -> Option<HashMap<String, String>> {
    let header = header.filter(|h| !h.is_empty())?;
    if !core::wants_auth_header(&url) {
        return None;
    }
    Some(core::git_auth_env(&host, &header).into_iter().collect())
}

/// Whether clone/fetch of `url` may carry a sign-in header (https only).
#[napi]
pub fn sandbox_wants_auth_header(url: String) -> bool {
    core::wants_auth_header(&url)
}

#[napi(object)]
pub struct NativeSandboxWorktreeEntry {
    pub dir: String,
    pub branch: Option<String>,
    pub real: String,
}

#[napi(object)]
pub struct NativeSandboxWorktrees {
    pub entries: Vec<NativeSandboxWorktreeEntry>,
    pub mine: String,
}

/// A repo's worktrees inside the sandbox root, from the shared clone's
/// porcelain list; throws when the repo's surviving checkout is not a
/// registered worktree.
#[napi]
pub fn sandbox_worktrees(
    porcelain: String,
    root_path: String,
    repo_path: String,
    repo_name: String,
) -> Result<NativeSandboxWorktrees> {
    let (entries, mine) = core::sandbox_worktrees(&porcelain, &root_path, &repo_path, &repo_name)
        .map_err(Error::from_reason)?;
    Ok(NativeSandboxWorktrees {
        entries: entries
            .into_iter()
            .map(|w| NativeSandboxWorktreeEntry { dir: w.dir, branch: w.branch, real: w.real })
            .collect(),
        mine,
    })
}

/// `realpathSync.native(p)`, else `path.resolve(p)`.
#[napi]
pub fn sandbox_real_path(p: String) -> String {
    core::real_path(&p)
}

/// Whether `child` is `parent` or inside it (`path.relative` neither climbs nor is absolute).
#[napi]
pub fn sandbox_is_inside(child: String, parent: String) -> bool {
    core::is_inside(&child, &parent)
}

/// Make a sandbox root to restore into; throws when it is a symbolic link.
#[napi]
pub fn sandbox_prepare_root(root: String) -> Result<()> {
    core::prepare_root(&root).map_err(Error::from_reason)
}

/// Whether a checkout's Git common dir is the shared clone itself.
#[napi]
pub fn sandbox_common_dir_is_clone(
    checkout: String,
    common_dir: String,
    clone: String,
) -> Result<bool> {
    core::common_dir_is_clone(&checkout, &common_dir, &clone).map_err(Error::from_reason)
}
