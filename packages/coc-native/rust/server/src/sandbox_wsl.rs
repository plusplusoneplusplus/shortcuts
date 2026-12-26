//! Sandboxes inside a WSL distribution of this Windows computer
//! (`sandboxes.wslEnabled`, off by default): their folder there, and the
//! setup commands that run in it. The engine's own part is core's
//! `sandboxes::wsl`. Was coc's `server/sandboxes/sandbox-wsl.ts`, which still
//! does it when a Node server answers the engine.

use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use coc_base::paths::{parse_wsl_unc_path, to_wsl_unc_path};
use coc_base::workspace::default_wsl_distro_async;
use coc_native_core::ralph::json::Js;
use tokio::runtime::Handle;

use crate::sandbox_setup;
use crate::wsl_agent::WslAgents;

const NO_DISTRO: &str = "No WSL distribution is installed. Run `wsl --install`, start the distribution once to create its user, then restart CoC.";

pub struct SandboxWsl {
    agents: Result<WslAgents, String>,
    /// The folder's `\\wsl$` path, and the settings it was found for.
    found: Mutex<Option<(Settings, String)>>,
}

/// The distribution's name, empty for the default one, and `sandboxes.location`.
type Settings = (String, String);

/// `None` while sandboxes are not made in WSL. `config` is the `sandboxes` section.
fn settings(config: &Js) -> Option<Settings> {
    let text = |key: &str| match config.prop(key) {
        Js::Str(text) => text.trim().to_owned(),
        _ => String::new(),
    };
    config.prop("wslEnabled").truthy().then(|| (text("wslDistro"), text("location")))
}

impl SandboxWsl {
    pub fn new(agents: Result<WslAgents, String>) -> Self {
        Self { agents, found: Mutex::default() }
    }

    /// The sandbox folder in the distribution; `None` when WSL is off or
    /// [`Self::prepare`] has not found it yet.
    pub fn location(&self, config: &Js) -> Option<String> {
        let settings = settings(config)?;
        let found = self.found.lock().unwrap_or_else(PoisonError::into_inner);
        found.as_ref().filter(|(of, _)| *of == settings).map(|(_, dir)| dir.clone())
    }

    /// Checks the distribution and finds the folder. The error says what to fix.
    pub async fn prepare(&self, config: &Js) -> Result<(), String> {
        let Some((name, location)) = settings(config) else { return Ok(()) };
        if self.location(config).is_some() {
            return Ok(());
        }
        let distro = match name.is_empty() {
            true => default_wsl_distro_async(cfg!(windows)).await.ok_or(NO_DISTRO)?,
            false => name.clone(),
        };
        let known = self.agents.as_ref().map_err(String::clone)?.distro(&distro).await?;
        // Any other location is one of this computer's.
        let folder = if location.starts_with('/') {
            location.clone()
        } else {
            format!("{}/.coc/sandboxes", known.prop("home").js_string())
        };
        let folder = to_wsl_unc_path(&folder, Some(&distro));
        let mut found = self.found.lock().unwrap_or_else(PoisonError::into_inner);
        *found = Some(((name, location), folder));
        Ok(())
    }

    /// Runs `script` in the distribution that `cwd` is in, with the tools the
    /// user's login shell finds; `None` for a folder of this computer. Blocks.
    pub fn run_setup(
        &self,
        script: &str,
        cwd: &str,
        env: &[(String, String)],
        limit: Duration,
        runtime: &Handle,
    ) -> Option<Result<(bool, String), String>> {
        let folder = parse_wsl_unc_path(cwd)?;
        let agents = match &self.agents {
            Ok(agents) => agents,
            Err(error) => return Some(Err(error.clone())),
        };
        let started = agents.login_shell(&folder.distro, script, &folder.linux_path, env);
        Some(started.map(|(launch, run_id)| {
            let mut command = coc_native_core::child_process::command(
                &launch.command,
                &launch.args,
                std::process::Stdio::null(),
            );
            command.env_clear().envs(launch.env);
            let stop = || runtime.block_on(agents.stop_run(&folder.distro, &run_id));
            sandbox_setup::run_command(command, limit, stop)
        }))
    }
}
