//! `coc git-credential`: the credential helper that Git run by agents asks, as
//! `packages/coc/src/server/accounts/git-credential-helper.ts` does. The server
//! puts it into its agents' environment, and writes which repo each folder is
//! to `accounts-git-roots.json`.

use std::io::Read;
use std::path::{Path, PathBuf};

use coc_native_core::accounts::{credential_remote, credential_request};
use coc_native_core::forge_skills::node_path::resolve;
use coc_native_core::git::repo::discover_workdir;
use coc_native_core::providers::accounts::AccountContext;
use serde::Deserialize;

use super::parser::Parsed;
use super::{err, write};
use crate::credentials::github_sign_in;

const GIT_ROOTS_FILE: &str = "accounts-git-roots.json";

pub fn run(parsed: &Parsed) -> u8 {
    match answer(parsed) {
        Ok(text) => {
            write(&mut std::io::stdout(), &text);
            0
        }
        // Git fails then, instead of trying other credentials.
        Err(error) => {
            err(&format!("coc git-credential: {error}"));
            1
        }
    }
}

/// What Git reads; empty when there is nothing to say.
fn answer(parsed: &Parsed) -> Result<String, String> {
    let mut input = Vec::new();
    std::io::stdin().lock().read_to_end(&mut input).map_err(|error| error.to_string())?;
    let data_dir = coc_base::paths::coc_data_dir(parsed.text("data-dir"));
    let data_dir = data_dir.map_err(|error| error.to_string())?;
    // `store` and `erase` are for helpers that keep credentials.
    if parsed.arg(0) != Some("get") {
        return Ok(String::new());
    }
    let request = credential_request(&String::from_utf8_lossy(&input));
    let Some(remote_url) = credential_remote(&request) else { return Ok(String::new()) };
    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
    let repo = repo_of(&data_dir, &cwd);
    let context = AccountContext {
        remote_url,
        repo_id: repo.as_ref().map(|repo| repo.repo_id.clone()),
        project_id: repo.and_then(|repo| repo.project_id).filter(|id| !id.is_empty()),
    };
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build();
    let runtime = runtime.map_err(|error| error.to_string())?;
    let found = runtime.block_on(github_sign_in(&data_dir, &context));
    Ok(match found.map_err(|error| error.to_string())? {
        Some(found) => {
            format!("username={}\npassword={}\n", found.account.login, found.token.expose())
        }
        None => String::new(),
    })
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Root {
    root: String,
    repo_id: String,
    project_id: Option<String>,
}

/// The repo whose work tree `cwd` is in, when the server knows it.
fn repo_of(data_dir: &Path, cwd: &Path) -> Option<Root> {
    let top = discover_workdir(cwd).ok()??;
    let roots = std::fs::read(data_dir.join(GIT_ROOTS_FILE)).ok()?;
    let roots: Vec<Root> = serde_json::from_slice(&roots).ok()?;
    let same = |spelled: fn(&str) -> String| {
        let top = spelled(&top);
        roots.iter().find(|entry| spelled(&entry.root) == top)
    };
    same(compared).or_else(|| same(real)).cloned()
}

fn compared(path: &str) -> String {
    let cwd = std::env::current_dir().unwrap_or_default();
    let path = resolve(&cwd.to_string_lossy(), &[path]);
    let path = path.trim_end_matches(['/', '\\']);
    if cfg!(any(windows, target_os = "macos")) {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}

/// Git names a folder without the links or Windows short names in it.
fn real(path: &str) -> String {
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
    compared(&real.to_string_lossy())
}
