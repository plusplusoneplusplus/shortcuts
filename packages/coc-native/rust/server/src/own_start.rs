//! A start without Node (`without_node`): find the data folder and the config
//! file, and open the stores there, which Node's first calls do otherwise.
//!
//! Stores that need more than the folder open later; [`OwnAnswers`] answers
//! the questions that only need the folder.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use coc_native_core::ralph::json::Js;
use coc_native_core::store::queue_persistence::RestartPolicy;
use coc_native_core::store::tool_inventory::ensure_tool_inventory_table;
use coc_native_core::store::turn_performance::ensure_turn_performance_table;

use crate::command_line::{self, Parsed};
use crate::live_config::Snapshot;
use crate::log_lines::LogPlace;
use crate::mcp_sign_ins::refresh::keep_fresh;
use crate::own_answers::OwnAnswers;
use crate::own_queues::QueueOptions;
use crate::own_stop::DRAIN;
use crate::services::Registry;
use crate::start_chores;
use crate::stores::Stores;

/// Where the built dashboard is in the coc package.
const DASHBOARD: [&str; 4] = ["server", "spa", "client", "dist"];

/// Where this server's data is.
pub struct Home {
    data_dir: PathBuf,
    config_file: String,
    config: Js,
    log: LogPlace,
    mcp: bool,
    queues: QueueOptions,
    drain: Option<Duration>,
}

impl Home {
    /// `options`: those of `coc serve`; `desktop`: the desktop app is the
    /// parent, which names the folder in `COC_DESKTOP_DATA_DIR`.
    pub fn find(options: &[OsString], desktop: bool) -> Result<Self, String> {
        let chosen = std::env::var("COC_DESKTOP_DATA_DIR").ok();
        let chosen = chosen.filter(|dir| desktop && !dir.is_empty());
        let mut words = vec!["serve".to_owned()];
        words.extend(options.iter().map(|word| word.to_string_lossy().into_owned()));
        if let Some(dir) = chosen {
            words.extend(["--data-dir".to_owned(), dir]);
        }
        let command_line::ServePlace { data_dir, config_file, config, options } =
            command_line::serve_place(&words)?;
        let data_dir = PathBuf::from(data_dir);
        // The desktop app's level has a variable of its own.
        let level = match desktop {
            true => std::env::var("COC_DESKTOP_LOG_LEVEL").ok().filter(|level| !level.is_empty()),
            false => options.text("log-level").map(str::to_owned),
        };
        let folder = options.text("log-dir").map_or_else(|| data_dir.join("logs"), PathBuf::from);
        let log = LogPlace::of(level.as_deref(), folder, &config);
        let queues = queue_options(&options, &config)?;
        let mcp = options.flag("mcp");
        let drain = drain(&options)?;
        Ok(Self { log, mcp, data_dir, config_file, config, queues, drain })
    }

    pub fn log(&self) -> &LogPlace {
        &self.log
    }

    /// How long the queues may finish when this server is told to stop.
    pub fn drain(&self) -> Option<Duration> {
        self.drain
    }

    /// `--mcp`: CoC's own MCP server is on whatever the settings say.
    pub fn mcp(&self) -> bool {
        self.mcp
    }
}

/// The options about the queues, else what the config file says of them.
fn queue_options(options: &Parsed, config: &Js) -> Result<QueueOptions, String> {
    let default = QueueOptions::default();
    let kept = config.prop("queue");
    let number =
        |option: &str, key: &str, default: f64| match (options.text(option), kept.prop(key)) {
            (Some(given), _) => {
                given.parse().map_err(|_| format!("--{option} needs a number, not {given}"))
            }
            (None, Js::Num(kept)) => Ok(kept),
            _ => Ok(default),
        };
    let policy = match (options.text("queue-restart-policy"), kept.prop("restartPolicy")) {
        (Some(given), _) => Some(given.to_owned()),
        (None, Js::Str(kept)) => Some(kept),
        _ => None,
    };
    let unknown = |name: &str| format!("--queue-restart-policy can't be '{name}'");
    Ok(QueueOptions {
        history: number("queue-history-limit", "historyLimit", default.history)?,
        restart_policy: match policy {
            Some(name) => RestartPolicy::parse(&name).ok_or_else(|| unknown(&name))?,
            None => default.restart_policy,
        },
        restart_delay: number(
            "queue-restart-delay",
            "restartPickupDelayMs",
            default.restart_delay,
        )?,
    })
}

/// `--no-drain` and `--drain-timeout` in seconds.
fn drain(options: &Parsed) -> Result<Option<Duration>, String> {
    if options.turned_off("drain") {
        return Ok(None);
    }
    let Some(given) = options.text("drain-timeout") else { return Ok(Some(DRAIN)) };
    let seconds: f64 = given
        .parse()
        .map_err(|_| format!("--drain-timeout needs a number of seconds, not {given}"))?;
    Ok(Some(match seconds > 0.0 {
        true => Duration::try_from_secs_f64(seconds).unwrap_or(Duration::MAX),
        false => DRAIN,
    }))
}

/// Open what this process owns in `home`. `entry` is the script that would
/// have started Node, `host` and `port` where this server listens, `served` the
/// calls it answers.
pub async fn open(
    stores: Stores,
    home: Home,
    entry: PathBuf,
    (host, port): (String, u16),
    served: Arc<OnceLock<Registry>>,
) -> Result<OwnAnswers, String> {
    let entry = coc_base::paths::real_entry(&entry);
    let live = stores.settings.clone();
    let (with_accounts, tokens_of) = (stores.accounts.is_some(), home.data_dir.clone());
    let pasted = tokens_of.clone();
    tokio::task::spawn_blocking(move || start_chores::old_pastes(&pasted));
    let (folder, dist) = (home.data_dir.clone(), coc_dist(&entry));
    let work = move || {
        open_all(&stores, &home, &entry, &host, port)?;
        let Home { data_dir, config_file, queues, .. } = home;
        start_chores::workspaces(&stores, &data_dir)?;
        start_chores::old_chats(&stores, &data_dir);
        let place = (data_dir.to_string_lossy().into_owned(), config_file);
        let answers = OwnAnswers::new(stores, served, place, host, &coc_dist(&entry), queues)?;
        answers.restore()?;
        Ok::<_, String>(answers)
    };
    let opened = tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())??;
    if let Some(live) = live {
        if let Some(Snapshot { config, .. }) = live.snapshot() {
            let folder = folder.clone();
            tokio::task::spawn_blocking(move || start_chores::skills(&config, &folder, &dist));
        }
        tokio::spawn(start_chores::plugin_updates(live.clone(), folder.clone()));
        if let Some(user) = coc_base::paths::home_dir() {
            tokio::spawn(keep_fresh(live.clone(), user));
        }
        tokio::spawn(start_chores::my_work_notes(live, folder));
    }
    opened.open_phones(port).await?;
    opened.open_links().await?;
    opened.open_chat_apps().await;
    opened.refresh_git_roots().await;
    opened.watch_folders().await;
    if with_accounts {
        tokio::spawn(start_chores::tokens(tokens_of));
    }
    Ok(opened)
}

fn open_all(
    stores: &Stores,
    home: &Home,
    entry: &Path,
    host: &str,
    port: u16,
) -> Result<(), String> {
    let Home { data_dir, config_file, config, .. } = home;
    let shown = data_dir.display();
    std::fs::create_dir_all(data_dir).map_err(|error| format!("cannot make {shown}: {error}"))?;
    let folder = data_dir.to_str().ok_or_else(|| format!("{shown} is not valid Unicode"))?;
    if let Some(live) = &stores.settings {
        let config = (!config.is_nullish()).then(|| config.clone());
        live.open(config_file, config)?;
        live.set_address(host, port.into());
    }
    for files in [&stores.comments, &stores.schedules, &stores.accounts].into_iter().flatten() {
        files.open(folder);
    }
    if let Some(chats) = &stores.chats {
        chats.open(folder).map_err(|error| error.message)?;
        // Pages read these before the first turn writes one.
        if let Some(database) = chats.get() {
            let made = ensure_turn_performance_table(&database)
                .and_then(|()| ensure_tool_inventory_table(&database));
            made.map_err(|error| format!("cannot prepare the chat database: {error}"))?;
        }
    }
    if let Some(git_ops) = &stores.git_ops {
        git_ops.open_in(folder).map_err(|error| error.message)?;
    }
    if let Some(pages) = &stores.web_pages {
        pages.open(data_dir.clone(), dashboard(entry), host)?;
    }
    eprintln!("[coc-server] data folder: {shown}");
    Ok(())
}

/// The coc package's `dist`: `entry`'s folder, or in the desktop app, which has
/// its own `entry`, that of the package beside it. What a program outside the
/// app's archive reads is unpacked next to it.
pub(crate) fn coc_dist(entry: &Path) -> PathBuf {
    let dist = entry.parent().unwrap_or(entry);
    let coc = Path::new("node_modules").join("@plusplusoneplusplus").join("coc").join("dist");
    let installed = dist.ancestors().map(|dir| unpacked(&dir.join(&coc)));
    let mut places = [unpacked(dist)].into_iter().chain(installed);
    places.find(|dist| dist.join("server").is_dir()).unwrap_or_else(|| unpacked(dist))
}

/// The built dashboard: of the repository's dashboard package, else the copy in
/// the coc package (coc's `spa/dashboard-dist.ts`).
fn dashboard(entry: &Path) -> PathBuf {
    let dist = coc_dist(entry);
    let packages = dist.ancestors().nth(2);
    let of_the_repository = packages.map(|dir| dir.join("coc-dashboard").join("dist"));
    of_the_repository
        .filter(|dir| dir.join("bundle.js").is_file())
        .unwrap_or_else(|| dist.join(DASHBOARD.iter().collect::<PathBuf>()))
}

fn unpacked(path: &Path) -> PathBuf {
    let parts = path.components().map(|part| match part.as_os_str() {
        name if name == "app.asar" => Path::new("app.asar.unpacked").as_os_str(),
        name => name,
    });
    parts.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn built(root: &Path, place: &str) -> PathBuf {
        let place: PathBuf = root.join(place.split('/').collect::<PathBuf>());
        std::fs::create_dir_all(&place).unwrap();
        std::fs::write(place.join("bundle.js"), "").unwrap();
        place
    }

    #[test]
    fn finds_the_dashboard_of_every_kind_of_install() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let copy = "server/spa/client/dist";
        let entry = root.join("packages").join("coc").join("dist").join("index.js");
        let published = built(root, &format!("packages/coc/dist/{copy}"));
        assert_eq!(dashboard(&entry), published);
        let repository = built(root, "packages/coc-dashboard/dist");
        assert_eq!(dashboard(&entry), repository);

        let coc = "node_modules/@plusplusoneplusplus/coc/dist";
        let desktop = built(root, &format!("app/app.asar.unpacked/{coc}/{copy}"));
        let entry = root.join("app").join("app.asar").join("dist").join("server-entry.js");
        assert_eq!(dashboard(&entry), desktop);
    }

    #[test]
    fn the_options_say_how_long_the_queues_may_finish() {
        let dir = tempfile::tempdir().unwrap();
        let drain = |options: &[&str]| {
            let folder = ["--data-dir", dir.path().to_str().unwrap()];
            let options: Vec<OsString> =
                folder.iter().chain(options).map(|word| OsString::from(*word)).collect();
            Home::find(&options, false).map(|home| home.drain())
        };
        assert_eq!(drain(&[]), Ok(Some(DRAIN)));
        assert_eq!(drain(&["--drain-timeout", "2.5"]), Ok(Some(Duration::from_millis(2500))));
        assert_eq!(drain(&["--drain-timeout", "0"]), Ok(Some(DRAIN)));
        assert_eq!(drain(&["--no-drain"]), Ok(None));
        assert!(drain(&["--drain-timeout", "soon"]).is_err());
    }
}
