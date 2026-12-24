//! What a start does to the data folder when no Node server runs
//! (`without_node`), as coc's `server/index.ts` does: the Global and My Work
//! workspaces, the skills CoC ships, copied to the folders they are used from,
//! old pasted texts and where the GitHub tokens are.

use std::path::{Path, PathBuf};

use coc_native_core::forge_skills::bundled::{
    auto_install_default_skills, auto_install_my_work_skills, auto_update_bundled_skills,
    AutoInstallResult,
};
use coc_native_core::forge_utils::paste::{cleanup_all_stale_paste_files, DEFAULT_MAX_AGE_MS};
use coc_native_core::ralph::json::Js;
use coc_native_core::skills::mirror::{mirror_skills, Layout, Mirrored};
use coc_native_core::store::process_ops::register_workspace_json;
use coc_native_core::workspaces::ensure_root;

use crate::chats::GLOBAL_WORKSPACE;
use crate::credentials::{token_store, TokenStoreScope};
use crate::live_config::LiveConfig;
use crate::services::work_item_service::MY_WORK;
use crate::stores::Stores;

/// Where the skills of a workspace are (`DEFAULT_SKILLS_SETTINGS`).
const WORKSPACE_SKILLS: [&str; 2] = [".github", "skills"];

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
fn shipped(coc_dist: &Path) -> Option<PathBuf> {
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
