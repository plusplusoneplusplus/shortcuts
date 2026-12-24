//! The questions of this process that it answers itself when no Node server
//! runs (`without_node`): where the data is, what the settings page needs to
//! know, and what this server is. Node's words for them are in coc's
//! `server/preferences/front-registration.ts`, `server/rpc/work-item-front.ts`
//! and `server/rpc/server-info-front.ts`.

use std::path::Path;
use std::sync::{Arc, OnceLock};

use chrono::{SecondsFormat, Utc};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::identity;
use coc_native_core::store::process_ops::get_workspaces_json;
use serde_json::{json, Value};

use crate::services::Registry;
use crate::stores::Stores;

/// `API_VERSION` of coc-api's `src/api-version.ts`.
const API_VERSION: i32 = 55;

/// What this server is, fixed at its start.
pub struct OwnAnswers {
    stores: Stores,
    /// The calls this process serves, known once it does.
    served: Arc<OnceLock<Registry>>,
    data_dir: String,
    config_file: String,
    identity: String,
    host: String,
    started_at: String,
    build: Build,
}

impl OwnAnswers {
    /// `dist` is the coc package's `dist`, which says which build it is.
    pub fn new(
        stores: Stores,
        served: Arc<OnceLock<Registry>>,
        (data_dir, config_file): (String, String),
        host: String,
        dist: &Path,
    ) -> Result<Self, String> {
        Ok(Self {
            identity: identity::get_or_create(&data_dir)?,
            started_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            build: Build::read(dist)?,
            stores,
            served,
            data_dir,
            config_file,
            host,
        })
    }

    /// The answer to the query `name`; `None` for one that only Node knows.
    pub async fn answer(&self, name: &str, body: &Value) -> Option<Result<Value, String>> {
        Some(match name {
            "data-dir" => Ok(json!({ "dataDir": self.data_dir })),
            "settings-context" => self.settings(body["repoId"].as_str().unwrap_or_default()).await,
            "server-info" => self.server(body).await,
            _ => return None,
        })
    }

    async fn settings(&self, repo_id: &str) -> Result<Value, String> {
        let live = self.stores.settings.as_ref().and_then(|live| live.snapshot());
        let repo_root = match repo_id {
            "" => None,
            id => self.repo_root(id).await?,
        };
        let home = coc_base::paths::home_dir().unwrap_or_default();
        Ok(json!({
            "dataDir": self.data_dir,
            "configPath": self.config_file,
            "revision": live.map_or(0, |live| live.revision),
            "address": null,
            "repoRoot": repo_root,
            // `TRUSTED_READ_ONLY_DIRS` of coc's `server/tasks/tasks-handler-utils.ts`.
            "trustedDirs": [home.join(".copilot").to_string_lossy(), temp_dir()],
        }))
    }

    async fn repo_root(&self, id: &str) -> Result<Option<String>, String> {
        let chats = self.stores.chats.as_ref().ok_or("the repos are in the chat database")?;
        let repos = chats.transaction(get_workspaces_json).await?;
        let Some(Js::Arr(repos)) = Js::parse(&repos) else {
            return Err("the repos in the chat database are not readable".into());
        };
        let repo = repos.iter().find(|repo| repo.prop("id") == Js::str(id));
        Ok(repo.map(|repo| repo.prop("rootPath").js_string()))
    }

    /// The parts of `Server` that the caller has no store for.
    async fn server(&self, wants: &Value) -> Result<Value, String> {
        for (part, what) in [
            ("dataStats", "what a wipe would delete"),
            ("voice", "voice dictation"),
            ("chatCount", "the number of chats"),
        ] {
            if wants[part] == true {
                return Err(format!("this CoC server runs without Node, which {what} still needs"));
            }
        }
        let dashboard = match &self.stores.web_pages {
            Some(pages) => pages.build_id().await?,
            None => String::new(),
        };
        let served = self.served.get();
        let methods = served.map(|served| served.methods()).unwrap_or_default();
        let methods: Vec<&str> =
            methods.into_iter().filter(|method| method.starts_with("coc.v1.")).collect();
        Ok(json!({
            "version": self.build.version,
            "commit": self.build.commit,
            "identity": self.identity,
            "startedAt": self.started_at,
            "apiVersion": API_VERSION,
            "dataDir": self.data_dir,
            "methods": methods,
            "dashboardBuild": dashboard,
            "bindAddress": self.host,
            "timeZone": time_zone(),
        }))
    }
}

/// Which build of coc this is: its `server/core/build-info.js`, written by the
/// build, else `dev` as in coc's `server/core/build-metadata.ts`.
#[derive(Debug, PartialEq, Eq)]
struct Build {
    version: String,
    commit: String,
}

impl Build {
    fn read(dist: &Path) -> Result<Self, String> {
        let file = dist.join("server").join("core").join("build-info.js");
        let text = match std::fs::read_to_string(&file) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self { version: "dev".into(), commit: "dev".into() });
            }
            Err(error) => return Err(format!("cannot read {}: {error}", file.display())),
        };
        let value = |name: &str| {
            let start = format!("exports.{name} = \"");
            let line = text.lines().find_map(|line| line.strip_prefix(&start));
            line.and_then(|rest| rest.split('"').next())
                .map(str::to_owned)
                .ok_or_else(|| format!("{} has no {name}", file.display()))
        };
        Ok(Self { version: value("BUILD_VERSION")?, commit: value("BUILD_COMMIT")? })
    }
}

/// `os.tmpdir()`.
fn temp_dir() -> String {
    let dir = if cfg!(windows) {
        std::env::temp_dir().to_string_lossy().into_owned()
    } else {
        let named =
            ["TMPDIR", "TMP", "TEMP"].into_iter().filter_map(|name| std::env::var(name).ok());
        named.into_iter().find(|dir| !dir.is_empty()).unwrap_or_else(|| "/tmp".into())
    };
    let trimmed = dir.trim_end_matches(std::path::is_separator);
    // A root keeps its separator.
    if trimmed.is_empty() || trimmed.ends_with(':') {
        dir
    } else {
        trimmed.to_owned()
    }
}

/// The zone this computer is in, `TZ` first.
fn time_zone() -> String {
    let named =
        std::env::var("TZ").ok().filter(|zone| zone.contains('/') && !zone.starts_with([':', '/']));
    named.or_else(|| iana_time_zone::get_timezone().ok()).unwrap_or_else(|| "UTC".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_api_version_is_the_one_of_coc_api() {
        let file =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../coc-api/src/api-version.ts");
        let text = std::fs::read_to_string(file).unwrap();
        assert!(text.contains(&format!("API_VERSION = {API_VERSION};")), "{text}");
    }

    #[test]
    fn reads_which_build_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let build =
            |version: &str, commit: &str| Build { version: version.into(), commit: commit.into() };
        assert_eq!(Build::read(dir.path()), Ok(build("dev", "dev")));
        let core = dir.path().join("server").join("core");
        std::fs::create_dir_all(&core).unwrap();
        let file = core.join("build-info.js");
        let text = "exports.BUILD_VERSION = exports.BUILD_COMMIT = void 0;\nexports.BUILD_COMMIT = \"abc\";\nexports.BUILD_VERSION = \"3.5.91+22\";\n";
        std::fs::write(&file, text).unwrap();
        assert_eq!(Build::read(dir.path()), Ok(build("3.5.91+22", "abc")));
        std::fs::write(&file, "").unwrap();
        assert!(Build::read(dir.path()).unwrap_err().ends_with("has no BUILD_VERSION"));
    }
}
