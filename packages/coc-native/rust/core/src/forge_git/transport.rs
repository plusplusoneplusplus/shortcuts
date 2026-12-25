//! Where one repository's git commands run: on the host (`git -C <repo>`) or
//! inside a WSL distro through `wsl.exe` — the two paths forge's
//! `BranchService.runGit` chose between in TypeScript.
//!
//! Both paths take an argv array (no shell), layer the caller's environment on
//! the inherited one, strip one trailing line ending (only LF for patches) and fail as
//! `git <args> failed: <stderr>`, so nothing above can tell them apart. The
//! WSL path keeps what Node's `execFile` did: `env K=V ... git <args>` inside
//! the distro, path-shaped arguments translated into the distro's namespace,
//! the error naming the untranslated arguments, and Node's 1 MiB default
//! output cap.

use std::path::PathBuf;

use coc_base::workspace::{
    build_wsl_command_args, translate_for_execution, wsl_env, wsl_executable_path, ExecutionContext,
};

use crate::git::{
    run_git, run_git_bytes, run_git_patch, run_program, run_program_bytes, run_program_patch,
    GitCommandOptions, GitError, GitErrorKind,
};

/// Node's `execFile` default `maxBuffer`, which the WSL path never overrode.
const NODE_DEFAULT_MAX_BUFFER: usize = 1024 * 1024;

/// Where a repository's commands run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route {
    Host,
    Wsl {
        linux_working_directory: String,
        distro: Option<String>,
        /// `wsl.exe`'s path, or why it could not be found (`SystemRoot` unset).
        executable: Result<String, String>,
        context: ExecutionContext,
    },
}

impl Route {
    /// Route a repository by its execution context; `system_root` locates
    /// `wsl.exe` for a WSL one.
    pub fn from_context(context: ExecutionContext, system_root: Option<&str>) -> Route {
        match &context {
            ExecutionContext::Windows { .. } => Route::Host,
            ExecutionContext::Wsl { linux_working_directory, distro, .. } => Route::Wsl {
                linux_working_directory: linux_working_directory.clone(),
                distro: distro.clone(),
                executable: wsl_executable_path(system_root).map_err(|e| e.0),
                context,
            },
        }
    }

    pub fn is_wsl(&self) -> bool {
        matches!(self, Route::Wsl { .. })
    }
}

/// One process to run, already resolved to a program and its arguments.
#[derive(Debug, Clone)]
pub struct Invocation {
    /// `git` for the host; `wsl.exe` for a distro.
    pub program: String,
    /// For the host, the arguments after `git -C <repo>`; otherwise the whole
    /// argument list.
    pub argv: Vec<String>,
    /// What a failure names: `git <error_args> failed: ...`.
    pub error_args: Vec<String>,
    /// The host repository `-C` points at; `None` for `wsl.exe`.
    pub repo_root: Option<PathBuf>,
    pub options: GitCommandOptions,
}

/// Runs invocations; a test double records them instead.
pub trait Spawner: Send + Sync {
    fn run(&self, invocation: &Invocation) -> Result<String, GitError>;

    /// Continue operations can report failure details on stdout.
    fn run_continue(&self, invocation: &Invocation) -> Result<String, String> {
        self.run(invocation).map_err(|error| error.to_string())
    }

    /// Patch text retains the CR in a final content line.
    fn run_patch(&self, invocation: &Invocation) -> Result<String, GitError> {
        self.run(invocation)
    }

    /// Raw stdout, the child stopped once it passes `max_buffer_bytes`
    /// (`BlobTooLarge`). A double that only records text answers its bytes.
    fn run_bytes(&self, invocation: &Invocation) -> Result<Vec<u8>, GitError> {
        self.run(invocation).map(String::into_bytes)
    }
}

/// The real thing.
pub struct ProcessSpawner;

impl Spawner for ProcessSpawner {
    fn run(&self, invocation: &Invocation) -> Result<String, GitError> {
        match &invocation.repo_root {
            Some(repo_root) => run_git(repo_root, &invocation.argv, &invocation.options),
            None => run_program(
                &invocation.program,
                &invocation.argv,
                &invocation.error_args,
                &invocation.options,
            ),
        }
    }

    fn run_continue(&self, invocation: &Invocation) -> Result<String, String> {
        let mut args = Vec::new();
        if let Some(root) = &invocation.repo_root {
            args.extend(["-C".to_owned(), root.to_string_lossy().into_owned()]);
        }
        args.extend(invocation.argv.iter().cloned());
        let options = coc_base::exec::ExecOptions {
            timeout: std::time::Duration::from_millis(invocation.options.timeout_ms),
            max_buffer: invocation.options.max_buffer_bytes,
            cwd: invocation.options.cwd.as_ref().map(|path| path.to_string_lossy().into_owned()),
            env: invocation.options.env.iter().cloned().collect(),
        };
        let command = format!("git {} failed: ", invocation.error_args.join(" "));
        std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .map_err(|error| format!("{command}{error}"))?;
                    let args: Vec<&str> = args.iter().map(String::as_str).collect();
                    match runtime.block_on(coc_base::exec::exec_file(
                        &invocation.program,
                        &args,
                        &options,
                    )) {
                        Ok(output) => {
                            let text = output.stdout.strip_suffix('\n').unwrap_or(&output.stdout);
                            Ok(text.strip_suffix('\r').unwrap_or(text).to_owned())
                        }
                        Err(error) => {
                            let detail = if !error.stderr.trim().is_empty() {
                                error.stderr.trim()
                            } else if error.exit_code.is_some() {
                                error.stdout.trim()
                            } else {
                                &error.message
                            };
                            Err(format!("{command}{detail}"))
                        }
                    }
                })
                .join()
                .map_err(|_| format!("{command}Git process worker failed"))?
        })
    }

    fn run_patch(&self, invocation: &Invocation) -> Result<String, GitError> {
        match &invocation.repo_root {
            Some(repo_root) => run_git_patch(repo_root, &invocation.argv, &invocation.options),
            None => run_program_patch(
                &invocation.program,
                &invocation.argv,
                &invocation.error_args,
                &invocation.options,
            ),
        }
    }

    fn run_bytes(&self, invocation: &Invocation) -> Result<Vec<u8>, GitError> {
        match &invocation.repo_root {
            Some(repo_root) => run_git_bytes(repo_root, &invocation.argv, &invocation.options),
            None => run_program_bytes(
                &invocation.program,
                &invocation.argv,
                &invocation.error_args,
                &invocation.options,
            ),
        }
    }
}

/// `{ ...base, ...overrides }`: first-seen key order, last value wins.
pub fn merge_env(
    base: &[(String, String)],
    overrides: &[(String, String)],
) -> Vec<(String, String)> {
    let mut merged: Vec<(String, String)> = Vec::new();
    for (key, value) in base.iter().chain(overrides) {
        match merged.iter_mut().find(|(k, _)| k == key) {
            Some(entry) => entry.1 = value.clone(),
            None => merged.push((key.clone(), value.clone())),
        }
    }
    merged
}

/// Build the invocation for `git <args>` in `repo_root`.
///
/// `env` is the full override set (`GIT_TERMINAL_PROMPT` included); on WSL it
/// is named in `WSLENV`, since `wsl.exe` forwards no other Windows variable.
pub fn git_invocation(
    route: &Route,
    repo_root: &str,
    args: &[String],
    timeout_ms: u64,
    env: Vec<(String, String)>,
) -> Result<Invocation, GitError> {
    match route {
        Route::Host => Ok(Invocation {
            program: "git".into(),
            argv: args.to_vec(),
            error_args: args.to_vec(),
            repo_root: Some(PathBuf::from(repo_root)),
            options: GitCommandOptions { timeout_ms, env, ..GitCommandOptions::default() },
        }),
        Route::Wsl { linux_working_directory, distro, executable, context } => {
            let executable = executable
                .clone()
                .map_err(|_| GitError::from_parts(GitErrorKind::Spawn, args, ""))?;
            let mut inner: Vec<String> = vec!["git".into()];
            inner.extend(
                args.iter().map(|arg| {
                    translate_for_execution(arg, context).unwrap_or_else(|_| arg.clone())
                }),
            );
            let inner_refs: Vec<&str> = inner.iter().map(String::as_str).collect();
            Ok(Invocation {
                program: executable,
                argv: build_wsl_command_args(
                    linux_working_directory,
                    distro.as_deref(),
                    &inner_refs,
                ),
                error_args: args.to_vec(),
                repo_root: None,
                options: GitCommandOptions {
                    timeout_ms,
                    max_buffer_bytes: NODE_DEFAULT_MAX_BUFFER,
                    env: wsl_env(&env, std::env::var("WSLENV").ok().as_deref()),
                    ..GitCommandOptions::default()
                },
            })
        }
    }
}

/// Build the invocation for `sh -lc <command>` inside the distro.
pub fn shell_invocation(
    route: &Route,
    command: &str,
    timeout_ms: u64,
) -> Result<Invocation, GitError> {
    let error_args = vec![command.to_owned()];
    let Route::Wsl { linux_working_directory, distro, executable, .. } = route else {
        return Err(GitError::from_parts(GitErrorKind::Spawn, &error_args, "not a WSL repository"));
    };
    let executable = executable
        .clone()
        .map_err(|_| GitError::from_parts(GitErrorKind::Spawn, &error_args, ""))?;
    Ok(Invocation {
        program: executable,
        argv: build_wsl_command_args(
            linux_working_directory,
            distro.as_deref(),
            &["sh", "-lc", command],
        ),
        error_args,
        repo_root: None,
        options: GitCommandOptions {
            timeout_ms,
            max_buffer_bytes: NODE_DEFAULT_MAX_BUFFER,
            env: vec![("GIT_TERMINAL_PROMPT".into(), "0".into())],
            ..GitCommandOptions::default()
        },
    })
}
