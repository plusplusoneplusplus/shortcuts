//! What a start does to the data folder when no Node server runs
//! (`without_node`), as coc's `server/index.ts` does: the Global and My Work
//! workspaces, the skills CoC ships, copied to the folders they are used from,
//! old pasted texts, what deleted or cut off chats left behind and where the
//! GitHub tokens are. The plugins it looks after from then on.

use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use coc_native_core::forge_skills::bundled::{
    auto_install_default_skills, auto_install_my_work_skills, auto_update_bundled_skills,
    AutoInstallResult,
};
use coc_native_core::forge_utils::paste::{cleanup_all_stale_paste_files, DEFAULT_MAX_AGE_MS};
use coc_native_core::processes::output_pruner::{
    cleanup_orphan_outputs, cleanup_stale_queue_entries, QueueCleanupError,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::skills::mirror::{mirror_skills, Layout, Mirrored};
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::store::process::{clear_residual_statuses, get_process_ids};
use coc_native_core::store::process_ops::register_workspace_json;
use coc_native_core::workspaces::ensure_root;
use serde_json::json;

use crate::chats::GLOBAL_WORKSPACE;
use crate::credentials::{token_store, AccountScope, TokenStoreScope};
use crate::live_config::LiveConfig;
use crate::services::plugin_store::Plugins;
use crate::services::work_item_service::MY_WORK;
use crate::stores::Stores;

/// Where the skills of a workspace are (`DEFAULT_SKILLS_SETTINGS`).
const WORKSPACE_SKILLS: [&str; 2] = [".github", "skills"];

/// How often the plugins are checked for updates, and how soon again after a
/// check that failed.
const PLUGIN_CHECKS: Duration = Duration::from_secs(6 * 60 * 60);
const PLUGIN_RETRY: Duration = Duration::from_secs(15 * 60);

/// Make the two workspaces that are there without a repo, and register them.
pub fn workspaces(stores: &Stores, data_dir: &Path) -> Result<(), String> {
    let Some(database) = stores.chats.as_ref().and_then(|chats| chats.get()) else {
        return Ok(());
    };
    let config = stores.settings.as_ref().and_then(LiveConfig::snapshot);
    let with_notes = config.is_some_and(|live| my_work_is_on(&live.config));
    for (id, name, root, with_notes) in [
        (GLOBAL_WORKSPACE, "Global", data_dir.join("global-workspace"), false),
        (MY_WORK, "My Work", my_work(data_dir), with_notes),
    ] {
        let root = shown(&root);
        ensure_root(&root, with_notes).map_err(|error| error.message)?;
        let workspace = Js::obj(vec![
            ("id", Js::str(id)),
            ("name", Js::str(name)),
            ("rootPath", Js::Str(root)),
            ("virtual", Js::Bool(true)),
        ]);
        register_workspace_json(&database, &workspace.to_json())
            .map_err(|error| format!("cannot register the workspace {name}: {error}"))?;
    }
    Ok(())
}

/// Write My Work's first notes once it is turned on while the server runs.
pub async fn my_work_notes(live: LiveConfig, data_dir: PathBuf) {
    let is_on = || live.snapshot().is_some_and(|live| my_work_is_on(&live.config));
    let mut changes = live.changes();
    let mut was_on = is_on();
    while changes.changed().await.is_ok() {
        let on = is_on();
        if on && !was_on {
            let root = shown(&my_work(&data_dir));
            let seeded = tokio::task::spawn_blocking(move || ensure_root(&root, true)).await;
            if let Ok(Err(error)) = seeded {
                eprintln!("[my-work] cannot write the first notes: {}", error.message);
            }
        }
        was_on = on;
    }
}

/// Install and update the skills CoC ships. Takes a while, and a failure is
/// only logged. `coc_dist` is the coc package's `dist`.
pub fn skills(config: &Js, data_dir: &Path, coc_dist: &Path) {
    let Some(shipped) = shipped(coc_dist) else {
        eprintln!("[skills] the skills CoC ships are not beside {}", coc_dist.display());
        return;
    };
    let bundled = shown(&shipped.join("bundled-skills"));
    let installed = shown(&data_dir.join("skills"));
    let settings = config.prop("skills");
    if settings.prop("autoUpdate").truthy() {
        let done = auto_update_bundled_skills(&bundled, &installed, false);
        for skill in done["updated"].as_array().into_iter().flatten() {
            let version = |key: &str| skill[key].as_str().unwrap_or_default();
            let (from, to) = (version("previousVersion"), version("newVersion"));
            eprintln!("[skills] updated {} from {from} to {to}", skill["name"]);
        }
        for skill in done["errors"].as_array().into_iter().flatten() {
            eprintln!("[skills] cannot update {}: {}", skill["name"], skill["error"]);
        }
    }
    if let Js::Arr(names) = settings.prop("defaultSkills") {
        // Its tools are there only with the setting.
        let has_crons = config.prop("cron").prop("enabled").truthy();
        let names = names.iter().map(Js::js_string).filter(|name| name != "cron" || has_crons);
        let names: Vec<String> = names.collect();
        tell(auto_install_default_skills(&bundled, &installed, &names));
    }
    let of_my_work = WORKSPACE_SKILLS.iter().fold(my_work(data_dir), |dir, part| dir.join(part));
    tell(auto_install_my_work_skills(&shown(&shipped.join("my-work-skills")), &shown(&of_my_work)));
    // Codex and Claude load skills from folders of their own.
    for (provider, layout, home, own_home, folder) in [
        ("codex", Layout::Folders, "CODEX_HOME", ".codex", "skills"),
        ("claude", Layout::Commands, "CLAUDE_HOME", ".claude", "commands"),
    ] {
        if !config.prop(provider).prop("enabled").truthy() {
            continue;
        }
        let home = std::env::var_os(home).filter(|home| !home.is_empty()).map(PathBuf::from);
        let home =
            home.unwrap_or_else(|| coc_base::paths::home_dir().unwrap_or_default().join(own_home));
        match mirror_skills(layout, &installed, &shown(&home.join(folder))) {
            Ok(skills) => {
                for (name, done) in skills {
                    match done {
                        Mirrored::Failed(error) => {
                            eprintln!("[skills] cannot copy {name} for {provider}: {error}");
                        }
                        _ => eprintln!("[skills] copied {name} for {provider}"),
                    }
                }
            }
            Err(error) => eprintln!("[skills] cannot copy the skills for {provider}: {error}"),
        }
    }
}

/// Delete the files that hold long pasted texts of chats long gone.
pub fn old_pastes(data_dir: &Path) {
    cleanup_all_stale_paste_files(&shown(data_dir), DEFAULT_MAX_AGE_MS);
}

/// Delete the output files and old queue entries of chats that are gone, and
/// take the "still running" line off those whose commands ended with the last
/// server. A failure is only logged. Call it before any chat can start.
pub fn old_chats(stores: &Stores, data_dir: &Path) {
    let Some(database) = stores.chats.as_ref().and_then(|chats| chats.get()) else { return };
    match get_process_ids(&database, &ProcessFilter::default()) {
        Ok(chats) => {
            let (data_dir, chats) = (shown(data_dir), HashSet::from_iter(chats));
            cleanup_orphan_outputs(&data_dir, &chats);
            if let Err(QueueCleanupError::Null(error)) =
                cleanup_stale_queue_entries(&data_dir, &chats)
            {
                eprintln!("[chats] cannot tidy queue.json: {error}");
            }
        }
        // Without the list every output would look left over.
        Err(error) => eprintln!("[chats] cannot tidy old outputs: {error}"),
    }
    if let Err(error) = clear_residual_statuses(&database) {
        eprintln!("[chats] cannot tidy old status lines: {error}");
    }
}

/// Check the plugins for updates regularly while they are turned on, and apply
/// those that may be applied unasked.
pub async fn plugin_updates(live: LiveConfig, data_dir: PathBuf) {
    let is_on = || {
        let live = live.snapshot();
        live.is_some_and(|live| live.config.prop("plugins").prop("enabled") == Js::Bool(true))
    };
    regularly(is_on, || check_plugins(data_dir.clone())).await;
}

async fn check_plugins(data_dir: PathBuf) -> Result<(), String> {
    let runtime = tokio::runtime::Handle::current();
    let check = move || {
        let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
        let token_store = TokenStoreScope::of(&data_dir).map_err(|error| error.to_string())?;
        let plugins = Plugins {
            root: shown(&data_dir.join("plugins")),
            scope: AccountScope { data_dir, token_store, context: None },
            cwd: shown(&cwd),
            home: shown(&coc_base::paths::home_dir().unwrap_or_default()),
        };
        let done = plugins.run_here(&runtime, "checkUpdates", &json!({}));
        done.map(drop).map_err(|error| error.message)
    };
    tokio::task::spawn_blocking(check).await.map_err(|error| error.to_string())?
}

/// Run `check` every [`PLUGIN_CHECKS`] while `is_on`, and sooner after failures.
async fn regularly<F: Future<Output = Result<(), String>>>(
    is_on: impl Fn() -> bool,
    check: impl Fn() -> F,
) {
    let mut pause = PLUGIN_CHECKS;
    let mut retry = PLUGIN_RETRY;
    loop {
        tokio::time::sleep(pause).await;
        let done = if is_on() { check().await } else { Ok(()) };
        (pause, retry) = match done {
            Ok(()) => (PLUGIN_CHECKS, PLUGIN_RETRY),
            Err(error) => {
                eprintln!("[plugins] cannot check for updates: {error}");
                (retry, (retry * 2).min(PLUGIN_CHECKS))
            }
        };
    }
}

/// Move the GitHub tokens an older version kept in a file to the system's
/// secret store, where there is one. Those it refuses keep working.
pub async fn tokens(data_dir: PathBuf) {
    let moved = async {
        let scope = TokenStoreScope::of(&data_dir).map_err(|error| error.to_string())?;
        let store = token_store(&scope).map_err(|error| error.to_string())?;
        store.move_to_os_store().await.map_err(|error| error.to_string())
    };
    if let Err(error) = moved.await {
        eprintln!("[accounts] cannot move the GitHub tokens to the system's store: {error}");
    }
}

fn my_work_is_on(config: &Js) -> bool {
    config.prop("myWork").prop("enabled").truthy()
}

fn my_work(data_dir: &Path) -> PathBuf {
    data_dir.join("repos").join(MY_WORK)
}

fn shown(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// The forge package's `resources`, installed where the coc package finds it.
pub fn shipped(coc_dist: &Path) -> Option<PathBuf> {
    let forge = Path::new("node_modules").join("@plusplusoneplusplus").join("forge");
    let mut places = coc_dist.ancestors().map(|dir| dir.join(&forge).join("resources"));
    places.find(|dir| dir.is_dir())
}

fn tell(done: AutoInstallResult) {
    for name in done.installed {
        eprintln!("[skills] installed {name}");
    }
    for failed in done.errors {
        eprintln!("[skills] cannot install {}: {}", failed.name, failed.error);
    }
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};

    use super::*;

    #[tokio::test(start_paused = true)]
    async fn checks_plugins_while_they_are_on_and_sooner_after_failures() {
        let started = tokio::time::Instant::now();
        let minutes = || started.elapsed().as_secs() / 60;
        let looks = Cell::new(0);
        let checks = RefCell::new(Vec::new());
        // Turned off at the first look; the second and third checks fail.
        let is_on = || looks.replace(looks.get() + 1) > 0;
        let check = || {
            checks.borrow_mut().push(minutes());
            let failed = [2, 3].contains(&checks.borrow().len());
            async move {
                if failed {
                    Err("offline".to_owned())
                } else {
                    Ok(())
                }
            }
        };
        let day = Duration::from_secs(25 * 60 * 60);
        assert!(tokio::time::timeout(day, regularly(is_on, check)).await.is_err());
        assert_eq!(*checks.borrow(), [720, 1080, 1095, 1125, 1485]);
    }
}
