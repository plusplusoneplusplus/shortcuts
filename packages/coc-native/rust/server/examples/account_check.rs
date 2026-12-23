//! Checks on a real machine that coc-server's token lookup works with the
//! accounts connected there, without a server and without printing a token:
//!
//!   cargo run -p coc-server --example account_check -- <data dir> <remote url>...
//!
//! For each remote it names the account CoC would use and lets `git ls-remote`
//! prove the token. It only reads, but a GitHub token about to expire is
//! renewed and saved, as CoC itself would.

use std::path::PathBuf;
use std::process::Stdio;

use coc_native_core::providers::accounts::AccountContext;
use coc_server::credentials::{AccountScope, Credentials, TokenStoreScope};

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let data_dir = args.next().map(PathBuf::from).filter(|dir| dir.is_absolute());
    let Some(data_dir) = data_dir else {
        eprintln!("usage: account_check <absolute data dir> <remote url>...");
        std::process::exit(2);
    };
    let scope = AccountScope {
        token_store: TokenStoreScope {
            namespace: data_dir.to_string_lossy().into_owned(),
            file: data_dir.join("accounts-secrets.json"),
            coordination_directory: data_dir.join("auth").join("github").join("locks"),
            // Headless Linux keeps tokens in the file (coc's github-tokens.ts).
            os_store: cfg!(any(target_os = "macos", windows)),
        },
        data_dir,
        context: None,
    };
    let credentials = Credentials::default();
    let mut failed = false;
    for remote_url in args {
        let context = AccountContext { remote_url: remote_url.clone(), ..Default::default() };
        let env = match credentials.find(&scope, &context).await {
            Ok(Some(found)) => {
                println!("{remote_url}: account {}", found.account.login);
                found.git_env(&remote_url)
            }
            Ok(None) => {
                println!("{remote_url}: no connected account");
                continue;
            }
            Err(error) => {
                println!("{remote_url}: {error}");
                failed = true;
                continue;
            }
        };
        let git = tokio::process::Command::new("git")
            .args(["-c", "credential.helper=", "ls-remote", "--exit-code", &remote_url, "HEAD"])
            .envs(env)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
        let ok = git.is_ok_and(|status| status.success());
        println!("{remote_url}: git {}", if ok { "accepted the token" } else { "failed" });
        failed |= !ok;
    }
    std::process::exit(i32::from(failed));
}
