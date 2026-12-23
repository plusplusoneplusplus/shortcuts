//! How an agent's CLI runs inside a WSL distribution (`wsl/*.ts`): its
//! environment, command line, paths and MCP servers, and what a probe of the
//! distribution says. Running `wsl.exe` stays with the caller.

use std::sync::LazyLock;

use coc_base::paths::to_wsl_unc_path;
use coc_base::workspace::{
    build_wsl_command_args, translate_for_execution, win32_normalize, wsl_env, wsl_executable_path,
    ExecutionContext, Host,
};
use regex::Regex;
use url::Url;

use super::claude_cli::binary_packages;
use super::text;
use crate::devtunnel::js::utf16_prefix;
use crate::ralph::json::Js;
use crate::schedules::js_trim;

/// Marks every process of one run, so the caller finds those that left its session.
const RUN_ID_ENV: &str = "COC_WSL_RUN";

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("a valid pattern")
}

/// A whole path only Windows programs can open.
static HOST_PATH: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i)^(?:[a-z]:[\\/]|[\\/]{2}wsl(?:\$|\.localhost)[\\/])[^\r\n]*$"));
static ENV_NAME: LazyLock<Regex> = LazyLock::new(|| pattern("^[A-Za-z_][A-Za-z0-9_]*$"));
/// Variables of the server's own environment that configure an agent or its network access.
static AGENT_ENV: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"(?ix)^(?:ANTHROPIC|CLAUDE|CODEX|OPENAI|AZURE_OPENAI|COPILOT|GH|GITHUB|AWS|GOOGLE|VERTEX
            |CLOUD_ML|DISABLE|ENABLE|MCP|BASH_[A-Z0-9_]+_TIMEOUT)(?:_|$)
        |^(?:HTTPS?|ALL|NO)_PROXY$
        |^(?:NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|MAX_THINKING_TOKENS|API_TIMEOUT_MS)$",
    )
});
/// Variables that only make sense to Windows programs.
static HOST_ONLY_ENV: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"(?ix)^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE
            |APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|SHELL|PWD|WSLENV|WSL_UTF8|NODE_OPTIONS
            |ELECTRON_RUN_AS_NODE|CLAUDE_CODE_GIT_BASH_PATH|COPILOT_HOME
            |GITHUB_(?:PATH|ENV|OUTPUT|STEP_SUMMARY|STATE|WORKSPACE))$",
    )
});

fn string(value: &Js) -> String {
    text(value).unwrap_or_default().to_owned()
}

/// The distribution and Linux path of a UNC path into WSL.
fn folder(dir: &str) -> Option<(String, String)> {
    match (Host { win32: false, default_distro: None }).resolve_context(Some(dir)) {
        ExecutionContext::Wsl { distro: Some(distro), linux_working_directory, .. } => {
            Some((distro, linux_working_directory))
        }
        _ => None,
    }
}

/// Whether `dir` is one of `roots` or below it, in the same distribution.
pub fn agent_folder(args: &Js) -> Js {
    let Some((distro, path)) = text(&args.prop("dir")).and_then(folder) else {
        return Js::Bool(false);
    };
    let inside = super::list(&args.prop("roots")).iter().filter_map(text).filter_map(folder).any(
        |(root_distro, root)| {
            root_distro.to_lowercase() == distro.to_lowercase()
                && (path == root || path.starts_with(&format!("{root}/")))
        },
    );
    Js::Bool(inside)
}

/// A whole Windows path as the distribution opens it. Any other text, and
/// another distribution's file, stays as it is.
fn linux_path(distro: &str, value: &str) -> String {
    if !HOST_PATH.is_match(value) {
        return value.to_owned();
    }
    let context = ExecutionContext::Wsl {
        distro: Some(distro.to_owned()),
        linux_working_directory: "/".to_owned(),
        original_working_directory: "/".to_owned(),
    };
    translate_for_execution(value, &context).unwrap_or_else(|_| value.to_owned())
}

/// [`linux_path`] of `value` in `distro`.
pub fn to_linux(args: &Js) -> Js {
    Js::Str(linux_path(&string(&args.prop("distro")), &string(&args.prop("value"))))
}

/// [`linux_path`] of every text in `value`.
fn deep_linux(distro: &str, value: &Js) -> Js {
    match value {
        Js::Str(text) => Js::Str(linux_path(distro, text)),
        Js::Arr(items) => Js::Arr(items.iter().map(|item| deep_linux(distro, item)).collect()),
        Js::Obj(entries) => Js::Obj(
            entries.iter().map(|(key, item)| (key.clone(), deep_linux(distro, item))).collect(),
        ),
        other => other.clone(),
    }
}

/// The note that tells the agent where it runs and how Windows paths map.
pub fn note(args: &Js) -> Js {
    let (distro, cwd) = (string(&args.prop("distro")), string(&args.prop("cwd")));
    let home = linux_path(&distro, &string(&args.prop("homeDir")));
    let host_cwd = to_wsl_unc_path(&cwd, Some(&distro));
    Js::Str(format!(
        "You are running inside the WSL distribution \"{distro}\" on a Windows computer. \
         Windows paths you are given open here as /mnt/<drive letter>/..., for example {home} for the user's Windows home folder. \
         Paths that start with \\\\wsl$\\{distro}\\ or \\\\wsl.localhost\\{distro}\\ are this distribution's own files: {host_cwd} is {cwd}."
    ))
}

fn loopback_url(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]" | "0.0.0.0")).then_some(url)
}

/// MCP servers as the CLI in WSL can use them: `servers`, and the names of
/// those `skipped` because WSL does not reach this computer's loopback
/// addresses. Windows programs keep their arguments, which they read themselves.
pub fn mcp_servers(args: &Js) -> Js {
    let distro = args.prop("distro");
    let (mut servers, mut skipped) = (Js::obj(Vec::new()), Vec::new());
    for (name, server) in args.prop("servers").spread_entries() {
        let url = server.prop("url");
        let Some(url) = text(&url) else {
            let command = mcp_command(&server, &distro, &args.prop("systemRoot"));
            servers.set(&name, command);
            continue;
        };
        if loopback_url(url).is_some() && !distro.prop("sharesLoopback").truthy() {
            skipped.push(Js::Str(name));
        } else {
            servers.set(&name, server);
        }
    }
    Js::obj(vec![("servers", servers), ("skipped", Js::Arr(skipped))])
}

fn mcp_command(server: &Js, distro: &Js, system_root: &Js) -> Js {
    let distro = string(&distro.prop("name"));
    let (command, args) = (server.prop("command"), server.prop("args"));
    let mut mapped = server.clone();
    for key in ["command", "args", "cwd"] {
        mapped.remove(key);
    }
    let windows = text(&command).filter(|command| is_windows_program(command));
    if let Some(command) = windows {
        let lower = command.to_ascii_lowercase();
        // WSL starts .exe files itself; scripts need cmd.exe.
        let script = lower.ends_with(".cmd") || lower.ends_with(".bat");
        let program = if script {
            let root = text(system_root).unwrap_or("C:\\Windows");
            win32_normalize(&format!("{root}\\System32\\cmd.exe"))
        } else {
            command.to_owned()
        };
        let mut program_args = Vec::new();
        if script {
            program_args.extend([Js::str("/d"), Js::str("/c"), Js::str(command)]);
        }
        program_args.extend(super::list(&args));
        mapped.set("command", Js::Str(linux_path(&distro, &program)));
        mapped.set("args", Js::Arr(program_args));
    } else {
        mapped.set("command", deep_linux(&distro, &command));
        if args != Js::Undef {
            mapped.set("args", deep_linux(&distro, &args));
        }
    }
    if let Some(cwd) = text(&server.prop("cwd")) {
        mapped.set("cwd", Js::Str(linux_path(&distro, cwd)));
    }
    let env = server.prop("env");
    let names: Vec<String> = env.spread_entries().into_iter().map(|(name, _)| name).collect();
    if windows.is_some() && !names.is_empty() {
        // Windows programs only see the variables WSLENV names.
        mapped.set("env", env.spread(vec![("WSLENV", Js::Str(names.join(":")))]));
    }
    mapped
}

fn is_windows_program(command: &str) -> bool {
    let drive = matches!(command.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic());
    let lower = command.to_ascii_lowercase();
    drive || [".exe", ".cmd", ".bat"].iter().any(|extension| lower.ends_with(extension))
}

/// A variable of an environment; Windows ignores the name's case.
fn variable(env: &Js, name: &str) -> Js {
    match env.get(name) {
        Some(value) => value.clone(),
        None if cfg!(windows) => env
            .spread_entries()
            .into_iter()
            .find_map(|(key, value)| key.eq_ignore_ascii_case(name).then_some(value))
            .unwrap_or(Js::Undef),
        None => Js::Undef,
    }
}

/// The variables a CLI in WSL gets out of `env`, the environment it would get
/// on Windows: what differs from the server's own (`serverEnv`), and what
/// configures the agent. `configDir` is the provider's folder under the
/// Windows home, shared with chats outside WSL. `Err` when the API address
/// points at this computer, which WSL does not reach.
pub fn launch_env(args: &Js) -> Result<Js, String> {
    let (env, server_env, distro) = (args.prop("env"), args.prop("serverEnv"), args.prop("distro"));
    let name = string(&distro.prop("name"));
    let shares_loopback = distro.prop("sharesLoopback").truthy();
    let mut passed = Js::obj(Vec::new());
    for (key, value) in env.spread_entries() {
        let Some(value) = text(&value) else { continue };
        if !ENV_NAME.is_match(&key) || HOST_ONLY_ENV.is_match(&key) {
            continue;
        }
        if text(&variable(&server_env, &key)) == Some(value) && !AGENT_ENV.is_match(&key) {
            continue;
        }
        if let Some(url) = loopback_url(value).filter(|_| !shares_loopback) {
            let upper = key.to_ascii_uppercase();
            if upper.ends_with("_PROXY") {
                continue;
            }
            if upper.ends_with("_BASE_URL") || upper.ends_with("_ENDPOINT") {
                let port = url.port().map(|port| format!(":{port}")).unwrap_or_default();
                let host = url.host_str().unwrap_or_default();
                return Err(format!(
                    "{key} points at this computer ({host}{port}), which WSL distribution \"{name}\" can't reach. \
                     Set `networkingMode=mirrored` under [wsl2] in %UserProfile%\\.wslconfig, run `wsl --shutdown`, then restart CoC."
                ));
            }
        }
        passed.set(&key, Js::Str(linux_path(&name, value)));
    }
    let config_dir = |key: &str| {
        let configured = variable(&env, key);
        let dir = if configured.truthy() { configured } else { args.prop("configDir") };
        Js::Str(linux_path(&name, &string(&dir)))
    };
    match text(&args.prop("provider")) {
        Some("claude") => passed.set("CLAUDE_CONFIG_DIR", config_dir("CLAUDE_CONFIG_DIR")),
        Some("codex") => {
            passed.set("CODEX_HOME", config_dir("CODEX_HOME"));
            // SQLite files can't be shared between Windows and Linux processes.
            let home = string(&distro.prop("home"));
            passed.set("CODEX_SQLITE_HOME", Js::Str(format!("{home}/.coc/agents/codex-state")));
        }
        _ => {}
    }
    Ok(passed)
}

/// The `wsl.exe` command that runs `argv` in `cwd`, with only the variables in
/// `env` handed over, by name, so no secret is on a command line.
pub fn command(args: &Js) -> Result<Js, String> {
    let server_env = args.prop("serverEnv");
    let argv: Vec<String> = super::list(&args.prop("argv")).iter().map(string).collect();
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    let mut passed = args.prop("env").spread(Vec::new());
    passed.set(RUN_ID_ENV, args.prop("runId"));
    let passed: Vec<(String, String)> =
        passed.spread_entries().into_iter().map(|(name, value)| (name, string(&value))).collect();
    let mut env = server_env.clone();
    for (name, value) in wsl_env(&passed, text(&variable(&server_env, "WSLENV"))) {
        env.set(&name, Js::Str(value));
    }
    // wsl.exe's own messages are UTF-16 otherwise.
    env.set("WSL_UTF8", Js::str("1"));
    let program = wsl_executable_path(text(&variable(&server_env, "SystemRoot")))
        .map_err(|error| error.to_string())?;
    let distro = args.prop("distro");
    let args = build_wsl_command_args(&string(&args.prop("cwd")), text(&distro), &argv);
    Ok(Js::obj(vec![
        ("command", Js::Str(program)),
        ("args", Js::Arr(args.into_iter().map(Js::Str).collect())),
        ("env", env),
    ]))
}

/// What a distribution's probe printed, or why CoC can't use the distribution.
pub fn read_probe(args: &Js) -> Result<Js, String> {
    let (name, output) = (string(&args.prop("name")), string(&args.prop("output")));
    let fact = |key: &str| {
        let lines = output.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line));
        lines.filter_map(|line| line.split_once('=')).rfind(|(k, _)| *k == key).map(|f| f.1)
    };
    let machine = fact("arch").filter(|machine| !machine.is_empty());
    let (Some(home), Some(machine)) = (fact("home").filter(|home| home.starts_with('/')), machine)
    else {
        let said = utf16_prefix(js_trim(&output), 500);
        return Err(format!("WSL distribution \"{name}\" gave no usable answer: {said}"));
    };
    let arch = match machine {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => {
            return Err(format!(
                "WSL distribution \"{name}\" runs on {machine}, which CoC's agents do not support"
            ))
        }
    };
    if fact("git").is_none() {
        return Err(format!("Git is not installed in WSL distribution \"{name}\". Install it there (for example `sudo apt install git`), or choose another distribution."));
    }
    if fact("drives").is_none() {
        return Err(format!("WSL distribution \"{name}\" does not mount this computer's drives under /mnt. Turn on `automount` in its /etc/wsl.conf, then run `wsl --shutdown`."));
    }
    if fact("interop").is_none() {
        return Err(format!("WSL distribution \"{name}\" can't start Windows programs, which CoC's tools and Git sign-ins need. Turn on `interop` in its /etc/wsl.conf, then run `wsl --shutdown`."));
    }
    Ok(Js::obj(vec![
        ("name", Js::Str(name)),
        ("home", Js::str(home)),
        ("arch", Js::str(arch)),
        ("musl", Js::Bool(fact("musl").is_some())),
        ("sharesLoopback", Js::Bool(fact("network") == Some("mirrored"))),
    ]))
}

/// The npm package with a provider's Linux CLI: `version` is the one this
/// server's own CLI has, `binary` the program's path in the package.
pub fn cli_package(args: &Js) -> Js {
    let (arch, version) = (string(&args.prop("arch")), string(&args.prop("version")));
    let musl = args.prop("musl");
    let (name, version, binary) = match text(&args.prop("provider")) {
        Some("claude") => {
            let platform =
                [("platform", Js::str("linux")), ("arch", Js::str(&*arch)), ("preferMusl", musl)];
            let packages = binary_packages(&Js::obj(platform.into()));
            (string(&super::list(&packages)[0]), version, "claude".to_owned())
        }
        Some("codex") => {
            let cpu = if arch == "x64" { "x86_64" } else { "aarch64" };
            let binary = format!("vendor/{cpu}-unknown-linux-musl/bin/codex");
            ("@openai/codex".to_owned(), format!("{version}-linux-{arch}"), binary)
        }
        _ => {
            let platform = format!("{}-{arch}", if musl.truthy() { "linuxmusl" } else { "linux" });
            let binary = format!("prebuilds/{platform}/copilot-runtime");
            (format!("@github/copilot-sdk-{platform}"), version, binary)
        }
    };
    Js::obj(vec![
        ("name", Js::Str(name)),
        ("version", Js::Str(version)),
        ("binary", Js::Str(binary)),
    ])
}
