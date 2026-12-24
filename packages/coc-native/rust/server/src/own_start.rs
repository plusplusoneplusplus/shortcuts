//! A start without Node (`without_node`): find the data folder and the config
//! file, and open the stores there, which Node's first calls do otherwise.
//!
//! Stores that need more than the folder (the phones' ports, the chat apps,
//! the queue, ...) stay closed, and each call to them says so.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use coc_native_core::ralph::json::Js;

use crate::command_line;
use crate::stores::Stores;

/// Where the built dashboard is in the coc package.
const DASHBOARD: [&str; 4] = ["server", "spa", "client", "dist"];

/// Where this server's data is.
pub struct Home {
    data_dir: PathBuf,
    config_file: String,
    config: Js,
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
        let (data_dir, config_file, config) = command_line::serve_place(&words)?;
        Ok(Self { data_dir: data_dir.into(), config_file, config })
    }
}

/// Open what this process owns in `home`. `entry` is the script that would
/// have started Node, `host` and `port` where this server listens.
pub async fn open(
    stores: Stores,
    home: Home,
    entry: PathBuf,
    (host, port): (String, u16),
) -> Result<(), String> {
    let work = move || open_all(&stores, home, &entry, &host, port);
    tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())?
}

fn open_all(
    stores: &Stores,
    home: Home,
    entry: &Path,
    host: &str,
    port: u16,
) -> Result<(), String> {
    let Home { data_dir, config_file, config } = home;
    let shown = data_dir.display();
    std::fs::create_dir_all(&data_dir).map_err(|error| format!("cannot make {shown}: {error}"))?;
    let folder = data_dir.to_str().ok_or_else(|| format!("{shown} is not valid Unicode"))?;
    if let Some(live) = &stores.settings {
        let config = (!config.is_nullish()).then_some(config);
        live.open(&config_file, config)?;
        live.set_address(host, port.into());
    }
    for files in [&stores.comments, &stores.schedules, &stores.accounts].into_iter().flatten() {
        files.open(folder);
    }
    if let Some(chats) = &stores.chats {
        chats.open(folder).map_err(|error| error.message)?;
    }
    if let Some(git_ops) = &stores.git_ops {
        git_ops.open_in(folder).map_err(|error| error.message)?;
    }
    if let Some(pages) = &stores.web_pages {
        let entry = coc_base::paths::real_entry(entry);
        pages.open(data_dir.clone(), dashboard(&entry), host)?;
    }
    eprintln!("[coc-server] data folder: {shown}");
    Ok(())
}

/// The built dashboard: of the repository's dashboard package, else the copy in
/// the coc package (coc's `spa/dashboard-dist.ts`). The desktop app has its own
/// `entry` beside the coc package, and leaves the files unpacked next to its
/// archive.
fn dashboard(entry: &Path) -> PathBuf {
    let inside = |dist: &Path| dist.join(DASHBOARD.iter().collect::<PathBuf>());
    let dist = entry.parent().unwrap_or(entry);
    let modules = Path::new("node_modules").join("@plusplusoneplusplus").join("coc").join("dist");
    let of_the_repository =
        dist.ancestors().nth(2).map(|packages| packages.join("coc-dashboard").join("dist"));
    let installed = dist.ancestors().map(|dir| inside(&unpacked(&dir.join(&modules))));
    let copy = inside(&unpacked(dist));
    let mut places = of_the_repository.into_iter().chain([copy.clone()]).chain(installed);
    places.find(|place| place.join("bundle.js").is_file()).unwrap_or(copy)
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
}
