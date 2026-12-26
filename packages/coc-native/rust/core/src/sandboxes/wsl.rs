//! Sandboxes inside a WSL distribution on Windows. Their records hold the
//! distribution's `\\wsl$\<distro>\...` paths, which this process opens as any
//! other; what Windows can't do there (Linux links, file modes) and what the
//! distribution's own Git needs is here.
//!
//! Git in the distribution borrows this computer's sign-ins through Windows'
//! own `git credential`, so a private repository needs no second sign-in.

use std::io::Write;
use std::path::Path;
use std::process::Stdio;
use std::sync::mpsc;
use std::time::Duration;

use coc_base::paths::parse_wsl_unc_path;
use coc_base::workspace::{
    build_wsl_command_args, translate_for_execution, wsl_executable_path, ExecutionContext,
};

use crate::child_process::{command, kill_tree, SIGKILL};
use crate::ralph::json::Js;
use crate::sandbox_manager as rules;

/// How long one read or write of a file may take.
pub const FILE_TIMEOUT: Duration = Duration::from_secs(60);

/// A WSL distribution, as the programs that run in it are started.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Distro {
    name: String,
}

impl Distro {
    /// The distribution a folder is in, and its path there; `None` for a
    /// folder of this computer.
    pub fn of(path: &str) -> Option<(Self, String)> {
        // Stands in for a distribution, whose scripts then run right here.
        #[cfg(all(test, unix))]
        if let Some(path) = path.strip_prefix("test-wsl:") {
            return Some((Distro { name: String::new() }, path.to_owned()));
        }
        let found = parse_wsl_unc_path(path).filter(|_| cfg!(windows))?;
        Some((Distro { name: found.distro }, found.linux_path))
    }

    /// `path` as programs in the distribution open it.
    fn path_there(&self, path: &str) -> Result<String, String> {
        if let Some((distro, path)) = Distro::of(path) {
            if distro.name.eq_ignore_ascii_case(&self.name) {
                return Ok(path);
            }
        }
        let context = ExecutionContext::Wsl {
            linux_working_directory: "/".to_owned(),
            distro: Some(self.name.clone()),
            original_working_directory: "/".to_owned(),
        };
        translate_for_execution(path, &context).map_err(|error| error.0)
    }

    fn command(&self, argv: &[&str]) -> Result<(String, Vec<String>), String> {
        if self.name.is_empty() {
            let rest = argv[1..].iter().copied().map(str::to_owned).collect();
            return Ok((argv[0].to_owned(), rest));
        }
        let root = std::env::var("SystemRoot").ok();
        let program = wsl_executable_path(root.as_deref()).map_err(|error| error.0)?;
        Ok((program, build_wsl_command_args("/", Some(&self.name), argv)))
    }

    /// Runs a program there with `input` and answers what it printed. An error
    /// reads as Node's do: a code, a text and, after a comma, the details.
    pub fn run(
        &self,
        argv: &[&str],
        input: &[u8],
        limit: Option<Duration>,
    ) -> Result<Vec<u8>, String> {
        let (program, args) = self.command(argv)?;
        let failed = |code: &str, detail: &str| {
            let name = &self.name;
            Err(format!("{code}: a command in WSL failed, {} in \"{name}\": {detail}", argv[0]))
        };
        let mut command = command(&program, &args, Stdio::piped());
        // wsl.exe's own messages are UTF-16 otherwise.
        let mut child = match command.env("WSL_UTF8", "1").spawn() {
            Ok(child) => child,
            Err(error) => return failed("WSL_START", &error.to_string()),
        };
        let (ended, timed_out) = std::thread::scope(|scope| {
            let mut stdin = child.stdin.take();
            // A program that ends early closes its input; its exit tells why.
            scope.spawn(move || stdin.as_mut().map(|stdin| stdin.write_all(input)));
            let (mut out, mut err) = (child.stdout.take(), child.stderr.take());
            let err = scope.spawn(move || read_all(&mut err));
            let (done, ends) = mpsc::channel();
            scope.spawn(move || done.send(read_all(&mut out)));
            let out = match limit {
                Some(limit) => ends.recv_timeout(limit).ok(),
                None => ends.recv().ok(),
            };
            let timed_out = out.is_none();
            if timed_out {
                kill_tree(&mut child, SIGKILL);
            }
            let status = child.wait();
            ((status, out.unwrap_or_default(), err.join().unwrap_or_default()), timed_out)
        });
        let (status, out, err) = ended;
        if timed_out {
            return failed("WSL_TIMEOUT", "no answer in time");
        }
        match status {
            Ok(status) if status.success() => Ok(out),
            Ok(status) => {
                let code = status.code().map_or("UNKNOWN".to_owned(), |code| code.to_string());
                let said = if err.is_empty() { &out } else { &err };
                failed(&format!("WSL_EXIT_{code}"), String::from_utf8_lossy(said).trim())
            }
            Err(error) => failed("WSL_EXIT_UNKNOWN", &error.to_string()),
        }
    }

    /// Runs a shell script there; `args` are its `$1`, `$2` and so on.
    pub fn script(&self, script: &str, args: &[&str], input: &[u8]) -> Result<Vec<u8>, String> {
        let argv = [&["/bin/sh", "-c", script, "coc-sandbox"], args].concat();
        self.run(&argv, input, Some(FILE_TIMEOUT))
    }
}

fn read_all(from: &mut Option<impl std::io::Read>) -> Vec<u8> {
    let mut bytes = Vec::new();
    if let Some(from) = from {
        let _ = from.read_to_end(&mut bytes);
    }
    bytes
}

/// [`rules::remove_tree`], by the distribution's own `rm` for a folder in one:
/// Windows can't delete a folder that has Linux links.
pub fn remove_tree(path: &str) -> Result<(), String> {
    match Distro::of(path) {
        Some((distro, path)) => distro.run(&["rm", "-rf", "--", &path], &[], None).map(drop),
        None => rules::remove_tree(path),
    }
}

/// Copies a file, folder or link to a path that is not there yet; into a
/// distribution with its own `cp`, which keeps links and executable files.
pub fn copy_entry(from: &str, to: &str) -> Result<(), String> {
    let Some((distro, to)) = Distro::of(to) else {
        return crate::skills::mirror::copy_entry(from, to);
    };
    let from = distro.path_there(from)?;
    distro.run(&["cp", "-R", "--", &from, &to], &[], None).map(drop)
}

/// Arguments for git in `cwd`, with paths as git there opens them.
pub fn git_args(args: &[&str], cwd: &str) -> Result<Vec<String>, String> {
    let Some((distro, _)) = Distro::of(cwd) else {
        return Ok(args.iter().copied().map(str::to_owned).collect());
    };
    let translated = |arg: &&str| match Distro::of(arg) {
        Some(_) => distro.path_there(arg),
        None => Ok((*arg).to_owned()),
    };
    args.iter().map(translated).collect()
}

/// `git.exe` on this computer's `PATH`.
pub fn host_git() -> Option<String> {
    let path = std::env::var("PATH").unwrap_or_default();
    find_host_git(&path, |file| Path::new(file).exists())
}

fn find_host_git(path: &str, exists: impl Fn(&str) -> bool) -> Option<String> {
    path.split(';')
        .map(|dir| dir.trim().trim_matches('"').trim_end_matches(['\\', '/']))
        .filter(|dir| coc_base::paths::is_windows_drive_path(dir))
        .map(|dir| format!("{dir}\\git.exe"))
        .find(|file| exists(file))
}

/// A credential helper for Git in WSL that asks this computer's Git. It leaves
/// the repository first, or Windows' Git would read this very setting there.
pub fn credential_helper(git_exe: &str) -> String {
    let git_exe = git_exe.replace('\\', "/");
    let folder = git_exe.rsplit_once('/').map_or("", |(folder, _)| folder);
    let (drive, folder) = folder.split_once(':').unwrap_or_default();
    let folder = format!("/mnt/{}{folder}", drive.to_lowercase()).replace('\'', r"'\''");
    format!(
        "!f() {{ case \"$1\" in get) c=fill;; store) c=approve;; erase) c=reject;; *) return 0;; esac; \
         cd '{folder}' && GIT_TERMINAL_PROMPT=0 WSLENV=GIT_TERMINAL_PROMPT ./git.exe credential $c; }}; f"
    )
}

/// The options of a git command that reaches a remote, with the credential
/// helper as Git's own config variables. The helper comes first, so a host
/// with its own account in `options` still drops it.
pub fn with_credential_helper(options: &Js, git_exe: &str) -> Js {
    let mut env = Vec::new();
    let mut count = 0.0;
    for (name, value) in options.prop("env").spread_entries() {
        let numbered = ["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"].into_iter().find_map(|kind| {
            let index: u32 = name.strip_prefix(kind)?.parse().ok()?;
            Some(format!("{kind}{}", index + 1))
        });
        if name == "GIT_CONFIG_COUNT" {
            count = value.to_number();
        } else {
            env.push((numbered.unwrap_or(name), value));
        }
    }
    env.push(("GIT_CONFIG_COUNT".to_owned(), Js::Str(format!("{}", count + 1.0))));
    env.push(("GIT_CONFIG_KEY_0".to_owned(), Js::str("credential.helper")));
    env.push(("GIT_CONFIG_VALUE_0".to_owned(), Js::Str(credential_helper(git_exe))));
    options.spread(vec![("env", Js::Obj(env))])
}

/// This computer's global Git setting `key`.
pub fn host_git_config(git_exe: &str, key: &str) -> Option<String> {
    let args = ["config", "--global", "--get", key].map(str::to_owned);
    let value = crate::child_process::output_text(git_exe, &args, Duration::from_secs(10)).ok()?;
    Some(value.trim().to_owned()).filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIT_EXE: &str = r"C:\Program Files\Git\cmd\git.exe";

    #[test]
    fn finds_git_on_a_windows_path() {
        let exists = |file: &str| file == GIT_EXE;
        let path = r#"C:\Windows;"C:\Program Files\Git\cmd\";."#;
        assert_eq!(find_host_git(path, exists).as_deref(), Some(GIT_EXE));
        assert_eq!(find_host_git(r"C:\Windows;relative", exists), None);
    }

    #[test]
    fn the_helper_comes_before_the_variables_git_already_gets() {
        let env = Js::obj(vec![
            ("GIT_CONFIG_COUNT", Js::str("1")),
            ("GIT_CONFIG_KEY_0", Js::str("http.extraheader")),
            ("GIT_CONFIG_VALUE_0", Js::str("h")),
        ]);
        let options = Js::obj(vec![("network", Js::Bool(true)), ("env", env)]);
        let options = with_credential_helper(&options, GIT_EXE);
        let get = |name: &str| options.prop("env").prop(name).js_string();
        assert!(options.prop("network").truthy());
        assert_eq!(get("GIT_CONFIG_COUNT"), "2");
        assert_eq!(get("GIT_CONFIG_KEY_0"), "credential.helper");
        assert!(get("GIT_CONFIG_VALUE_0").contains("cd '/mnt/c/Program Files/Git/cmd'"));
        assert_eq!(get("GIT_CONFIG_KEY_1"), "http.extraheader");
        assert_eq!(get("GIT_CONFIG_VALUE_1"), "h");
        let alone = with_credential_helper(&Js::obj(vec![]), GIT_EXE);
        assert_eq!(alone.prop("env").prop("GIT_CONFIG_COUNT").js_string(), "1");
    }

    #[cfg(unix)]
    #[test]
    fn git_runs_the_helper_which_asks_git_exe_from_outside_the_repository() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().canonicalize().unwrap().join("it's git");
        std::fs::create_dir(&bin).unwrap();
        let exe = bin.join("git.exe");
        let script = "#!/bin/sh\necho \"$PWD|$*|$GIT_TERMINAL_PROMPT|$WSLENV\" >> log\ncat >/dev/null\necho username=u\necho password=p\n";
        std::fs::write(&exe, script).unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        // The stand-in for the Windows folder is a plain Linux one.
        let root = dir.path().canonicalize().unwrap();
        let helper = credential_helper(r"C:\x\it's git\git.exe")
            .replace("/mnt/c/x/", &format!("{}/", root.display()));
        let here = Distro { name: String::new() };
        let helper = format!("credential.helper={helper}");
        let filled = here.run(
            &["git", "-c", "credential.helper=", "-c", &helper, "credential", "fill"],
            b"protocol=https\nhost=git.example.test\n\n",
            Some(FILE_TIMEOUT),
        );
        assert!(String::from_utf8(filled.unwrap()).unwrap().contains("password=p"));
        let log = std::fs::read_to_string(bin.join("log")).unwrap();
        let expected = format!("{}|credential fill|0|GIT_TERMINAL_PROMPT\n", bin.display());
        assert_eq!(log, expected);
    }

    #[cfg(unix)]
    #[test]
    fn copies_and_deletes_with_the_distributions_own_programs() {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| format!("{}/{name}", dir.path().display());
        std::fs::create_dir_all(at("a/b")).unwrap();
        std::fs::write(at("a/b/f"), "1").unwrap();
        std::os::unix::fs::symlink("b/f", at("a/link")).unwrap();
        copy_entry(&format!("test-wsl:{}", at("a")), &format!("test-wsl:{}", at("c"))).unwrap();
        assert_eq!(std::fs::read_to_string(at("c/b/f")).unwrap(), "1");
        assert_eq!(std::fs::read_link(at("c/link")).unwrap(), Path::new("b/f"));
        for _ in 0..2 {
            remove_tree(&format!("test-wsl:{}", at("c"))).unwrap();
        }
        assert!(!Path::new(&at("c")).exists());
        let refused = copy_entry(&at("missing"), &format!("test-wsl:{}", at("d"))).unwrap_err();
        assert!(refused.starts_with("WSL_EXIT_1: a command in WSL failed, cp in"), "{refused}");
    }

    #[cfg(unix)]
    #[test]
    fn git_in_a_distribution_gets_paths_it_can_open() {
        let args = ["worktree", "add", "test-wsl:/srv/sb1/app", "main"];
        let there = git_args(&args, "test-wsl:/srv/repos/app.git").unwrap();
        assert_eq!(there, ["worktree", "add", "/srv/sb1/app", "main"]);
        assert_eq!(git_args(&args, "/srv/repos/app.git").unwrap(), args);
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_hangs_is_stopped() {
        let here = Distro { name: String::new() };
        let refused = here.run(&["sleep", "30"], &[], Some(Duration::from_millis(200)));
        assert!(refused.unwrap_err().starts_with("WSL_TIMEOUT: "));
    }
}
