//! The connected GitHub accounts for Git that others run: in terminals, in
//! shell scripts and by agents (coc's `accounts/git-credential-helper.ts`).
//!
//! Such a process gets a credential helper in its environment ([`env`]), which
//! is this program's `coc git-credential`
//! ([`command_line`](crate::command_line)). It holds no token: the helper finds
//! the account when Git asks, for the repo that `accounts-git-roots.json` says
//! a folder is ([`GitRoots`]).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use coc_native_core::accounts;
use coc_native_core::forge_skills::node_path::resolve;
use coc_native_core::git::remote::remote_url;
use coc_native_core::providers::accounts::{AccountContext, AccountProvider};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::{members_of, read as read_group};
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_workspaces_json;
use serde::{Deserialize, Serialize};

use crate::chat_database::ChatDatabase;

const GIT_ROOTS_FILE: &str = "accounts-git-roots.json";

/// What to add to the environment of a process so that its Git asks this
/// program for the accounts connected in `data_dir`. Read for each process, so
/// a changed account applies to the next one.
///
/// While the accounts can't be read the helper is there for every host: Git
/// fails then, instead of using the computer's own sign-in.
pub fn env(data_dir: &Path) -> Vec<(String, String)> {
    let count = std::env::var("GIT_CONFIG_COUNT").ok();
    let program = std::env::current_exe();
    let program = program.map_or("coc-server".into(), |file| file.to_string_lossy().into_owned());
    helper_env(github_hosts(data_dir).ok(), &program, data_dir, count.as_deref())
}

/// [`env`] for the data directory of `chats`, which is empty until it is open.
pub fn env_of(chats: &ChatDatabase) -> Vec<(String, String)> {
    chats.data_dir().map(|data_dir| env(&data_dir)).unwrap_or_default()
}

/// `hosts`: `None` for every host. `count`: the inherited `GIT_CONFIG_COUNT`.
fn helper_env(
    hosts: Option<Vec<String>>,
    program: &str,
    data_dir: &Path,
    count: Option<&str>,
) -> Vec<(String, String)> {
    if hosts.as_ref().is_some_and(Vec::is_empty) {
        return Vec::new();
    }
    let hosts = hosts.map(|hosts| Js::Arr(hosts.into_iter().map(Js::Str).collect()));
    let helper = Js::obj(vec![
        ("cocServer", Js::str(program)),
        ("dataDir", Js::Str(data_dir.to_string_lossy().into_owned())),
    ]);
    let env = accounts::run(&Js::obj(vec![
        ("op", Js::str("helperEnv")),
        ("hosts", hosts.unwrap_or(Js::Null)),
        ("helper", helper),
        ("count", Js::opt_str(count)),
    ]));
    let Ok(Js::Obj(env)) = env else { unreachable!("the operation is known") };
    env.into_iter().map(|(name, value)| (name, value.js_string())).collect()
}

/// The hosts with a connected GitHub account.
fn github_hosts(data_dir: &Path) -> Result<Vec<String>, String> {
    let accounts = accounts::read(data_dir)?.accounts.into_iter();
    let github = accounts.filter(|account| account.provider == AccountProvider::Github);
    Ok(github.map(|account| account.host).collect())
}

/// Which repo and project a folder is, for the helper.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRoot {
    pub root: String,
    pub repo_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

/// The folders' repos as last written; none when there is no such file.
pub fn read_roots(data_dir: &Path) -> Option<Vec<GitRoot>> {
    let text = std::fs::read(data_dir.join(GIT_ROOTS_FILE)).ok()?;
    serde_json::from_slice(&text).ok()
}

/// Writes which repo each folder is, when no Node server does.
#[derive(Clone)]
pub struct GitRoots {
    chats: ChatDatabase,
    data_dir: PathBuf,
    writing: Arc<Mutex<()>>,
}

impl GitRoots {
    pub fn new(chats: ChatDatabase, data_dir: PathBuf) -> Self {
        Self { chats, data_dir, writing: Arc::default() }
    }

    /// Write them as they are now. Without a connected GitHub account nobody
    /// reads them. A failure is only logged.
    pub async fn refresh(&self) {
        let roots = self.clone();
        let written = tokio::task::spawn_blocking(move || roots.write()).await;
        if let Ok(Err(error)) = written {
            eprintln!("[coc-server] cannot write which repos Git's folders are: {error}");
        }
    }

    fn write(&self) -> Result<(), String> {
        // Damaged accounts are the helper's to report.
        if github_hosts(&self.data_dir).unwrap_or_default().is_empty() {
            return Ok(());
        }
        // One after the other, so that the last one has read the latest.
        let _writing = self.writing.lock().unwrap_or_else(PoisonError::into_inner);
        let database = self.chats.get().ok_or("the chat database is not open")?;
        let workspaces = Workspaces::read(&database, &self.data_dir)?;
        let roots: Vec<GitRoot> = workspaces
            .0
            .iter()
            .filter_map(|own| {
                let AccountContext { repo_id, project_id, .. } =
                    workspaces.context(&own.root_path, |_| None)?;
                Some(GitRoot { root: own.root_path.clone(), repo_id: repo_id?, project_id })
            })
            .collect();
        let file = self.data_dir.join(GIT_ROOTS_FILE);
        let temporary = self.data_dir.join(format!("{GIT_ROOTS_FILE}.tmp"));
        let text = serde_json::to_string(&roots).map_err(|error| error.to_string())?;
        std::fs::write(&temporary, text)
            .and_then(|()| std::fs::rename(&temporary, &file))
            .map_err(|error| format!("{}: {error}", file.display()))
    }
}

/// Which connected account the folder `root` uses: its `origin`, the repo it
/// is and, when exactly one project has that repo, the project. `None` without
/// an `origin`.
pub fn account_context(
    database: &Database,
    data_dir: &Path,
    root: &str,
) -> Result<Option<AccountContext>, String> {
    let origin = |root: &str| remote_url(Path::new(root), "origin").ok().flatten();
    Ok(Workspaces::read(database, data_dir)?.context(root, origin))
}

/// `owner/name` of the repos whose remote is on the GitHub host `host`.
pub fn github_repos(database: &Database, host: &str) -> Result<Vec<String>, String> {
    let remotes = workspaces(database)?.into_iter().filter_map(|own| own.remote_url);
    let repo = |remote: String| {
        let op = Js::obj(vec![
            ("op", Js::str("githubRepo")),
            ("remoteUrl", Js::Str(remote)),
            ("host", Js::str(host)),
        ]);
        accounts::run(&op).ok().filter(Js::truthy).map(|repo| repo.js_string())
    };
    Ok(remotes.filter_map(repo).collect())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Workspace {
    id: String,
    root_path: String,
    remote_url: Option<String>,
    /// Of a project: the repos in it.
    #[serde(skip)]
    members: Vec<String>,
}

fn workspaces(database: &Database) -> Result<Vec<Workspace>, String> {
    let all = get_workspaces_json(database).map_err(|error| error.to_string())?;
    serde_json::from_str(&all).map_err(|error| error.to_string())
}

struct Workspaces(Vec<Workspace>);

impl Workspaces {
    fn read(database: &Database, data_dir: &Path) -> Result<Self, String> {
        let mut all = workspaces(database)?;
        for project in all.iter_mut().filter(|own| is_group_id(&own.id)) {
            let file = read_group(&data_dir.to_string_lossy(), &project.id, false);
            project.members = file.as_ref().map(members_of).unwrap_or_default();
        }
        Ok(Self(all))
    }

    fn context(
        &self,
        root: &str,
        origin: impl Fn(&str) -> Option<String>,
    ) -> Option<AccountContext> {
        let folder = comparable(root);
        let mut repos = self.0.iter().filter(|own| !is_group_id(&own.id));
        let repo = repos.find(|own| comparable(&own.root_path) == folder);
        let known = repo.and_then(|repo| repo.remote_url.clone()).filter(|url| !url.is_empty());
        let remote_url = known.or_else(|| origin(root))?.trim().to_owned();
        if remote_url.is_empty() {
            return None;
        }
        let Some(repo) = repo else {
            return Some(AccountContext { remote_url, ..Default::default() });
        };
        let mut projects = self.0.iter().filter(|own| own.members.contains(&repo.id));
        let project = projects.next().filter(|_| projects.next().is_none());
        Some(AccountContext {
            remote_url,
            repo_id: Some(repo.id.clone()),
            project_id: project.map(|project| project.id.clone()),
        })
    }
}

/// A folder's path in the form two spellings of it share.
pub fn comparable(path: &str) -> String {
    let cwd = std::env::current_dir().unwrap_or_default();
    let path = resolve(&cwd.to_string_lossy(), &[path]);
    let path = path.trim_end_matches(['/', '\\']);
    if cfg!(any(windows, target_os = "macos")) {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use coc_native_core::store::process_ops::register_workspace_json;

    pub(crate) fn connect(data_dir: &Path, hosts: &[(&str, &str)]) {
        let accounts: Vec<_> = hosts
            .iter()
            .map(|(provider, host)| {
                serde_json::json!({
                    "id": format!("{provider}:{host}/me"), "provider": provider, "host": host,
                    "login": "me", "source": "pat", "addedAt": "2026-01-01T00:00:00.000Z",
                })
            })
            .collect();
        let file = serde_json::json!({ "version": 1, "accounts": accounts });
        std::fs::write(data_dir.join(accounts::ACCOUNTS_FILE), file.to_string()).unwrap();
    }

    #[test]
    fn git_asks_this_program_for_the_hosts_with_an_account() {
        let dir = tempfile::tempdir().unwrap();
        let of =
            |count| helper_env(github_hosts(dir.path()).ok(), "/x/coc-server", dir.path(), count);
        assert_eq!(of(None), [], "nothing is connected");
        assert_eq!(of(Some("1")), []);

        connect(dir.path(), &[("github", "github.com")]);
        let env = of(Some("1"));
        let value = |name: &str| env.iter().find(|(key, _)| key == name).map(|(_, value)| &**value);
        assert_eq!(value("GIT_CONFIG_COUNT"), Some("4"));
        assert_eq!(value("GIT_CONFIG_KEY_0"), None, "the inherited one stays");
        assert_eq!(value("GIT_CONFIG_KEY_2"), Some("credential.https://github.com.helper"));
        let helper = value("GIT_CONFIG_VALUE_2").unwrap();
        assert!(
            helper.starts_with("!'/x/coc-server' coc -- git-credential --data-dir "),
            "{helper}"
        );

        std::fs::write(dir.path().join(accounts::ACCOUNTS_FILE), "{").unwrap();
        let env = of(None);
        assert!(env.contains(&("GIT_CONFIG_KEY_1".into(), "credential.helper".into())), "{env:?}");
    }

    #[tokio::test]
    async fn says_which_repo_and_project_a_folder_is() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path();
        let chats = ChatDatabase::default();
        chats.open(data_dir.to_str().unwrap()).unwrap();
        let database = chats.get().unwrap();
        let folder = |name: &str| data_dir.join(name).to_str().unwrap().to_owned();
        let register = |id: &str, root: String, remote: &str| {
            let own =
                serde_json::json!({ "id": id, "name": id, "rootPath": root, "remoteUrl": remote });
            register_workspace_json(&database, &own.to_string()).unwrap();
        };
        register("one", folder("one"), "https://github.com/me/one.git");
        register("two", folder("two"), "git@github.com:me/two.git");
        register("three", folder("three"), "https://example.com/me/three");
        for (project, members) in [("group-a", &["one", "two"][..]), ("group-b", &["two"])] {
            let file =
                Js::parse(&serde_json::json!({ "name": project, "members": members }).to_string())
                    .unwrap();
            let root = data_dir.to_str().unwrap();
            coc_native_core::repo_groups::file::write(root, project, &file).unwrap();
            register(project, folder(project), "");
        }

        assert_eq!(github_repos(&database, "github.com").unwrap(), ["me/one", "me/two"]);
        let context = |root: &str| account_context(&database, data_dir, root).unwrap();
        let one = context(&format!("{}/", folder("one"))).unwrap();
        assert_eq!(
            (one.repo_id.as_deref(), one.project_id.as_deref()),
            (Some("one"), Some("group-a"))
        );
        assert_eq!(context(&folder("two")).unwrap().project_id, None, "two projects have it");
        assert_eq!(context(&folder("elsewhere")), None);

        let roots = GitRoots::new(chats.clone(), data_dir.to_owned());
        roots.refresh().await;
        assert_eq!(read_roots(data_dir), None, "nobody would read it");
        connect(data_dir, &[("github", "github.com")]);
        roots.refresh().await;
        let written = read_roots(data_dir).unwrap();
        let ids: Vec<_> = written.iter().map(|root| &*root.repo_id).collect();
        assert_eq!(ids, ["one", "two", "three"]);
        assert_eq!(written[0].project_id.as_deref(), Some("group-a"));
    }
}
