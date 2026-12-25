//! `coc update`: put another server archive (`scripts/build-server-archive.mjs`)
//! in the place of this one.
//!
//! The versions lie beside each other in one folder, and the link `current`
//! there names the one in use:
//!
//! ```text
//! /opt/coc/coc-server-3.5.0-linux-x64-gnu/coc
//! /opt/coc/coc-server-3.6.0-linux-x64-gnu/coc
//! /opt/coc/current -> coc-server-3.6.0-linux-x64-gnu
//! ```
//!
//! Whatever starts CoC does it through the link (`scripts/coc-server.service`,
//! which is in the archive too), so a server that restarts is the new one. The
//! archive is checked against the SHA-256 the person gives, unpacked beside the
//! others and started once before the link changes; until then nothing that is
//! in use is touched. The old version stays, to go back to. Only an archive has
//! this command: other installs are updated by what installed them.

use std::fs::{self, File};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::console::Console;
use super::parser::Parsed;
use crate::npm_registry::{unpack, Platform};

/// The link to the version in use.
const CURRENT: &str = "current";
/// How long a download may stand still.
const STALLED: Duration = Duration::from_secs(60);

pub fn run(parsed: &Parsed) -> u8 {
    let console = Console::of(parsed);
    let (from, hash) = (parsed.arg(0).unwrap_or_default(), parsed.text("sha256"));
    match update(from, hash.unwrap_or_default(), console) {
        Ok(()) => 0,
        Err(error) => console.thrown(&error),
    }
}

fn update(from: &str, hash: &str, console: Console) -> Result<(), String> {
    let hash = hash.trim().to_ascii_lowercase();
    if hash.len() != 64 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("--sha256 needs the archive's SHA-256: 64 hexadecimal digits".into());
    }
    if cfg!(windows) {
        return Err("coc update is for Linux and macOS. On Windows, stop CoC and unpack the \
                    archive over this folder"
            .into());
    }
    let install = Install::of_this_program()?;
    let staging = tempfile::Builder::new().prefix(".coc-update-").tempdir_in(&install.root);
    let staging = staging.map_err(|error| shown(&install.root, &error))?;

    let mut archive = if from.starts_with("https://") || from.starts_with("http://") {
        console.info(&format!("Downloading {from}"));
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build();
        let file = tempfile::tempfile_in(staging.path());
        let file = file.map_err(|error| shown(staging.path(), &error))?;
        runtime.map_err(|error| error.to_string())?.block_on(download(from, file))?
    } else {
        File::open(from).map_err(|error| shown(Path::new(from), &error))?
    };
    let found = sha256(&mut archive).map_err(|error| format!("{from}: {error}"))?;
    if found != hash {
        return Err(format!("{from} is not the expected archive: its SHA-256 is {found}"));
    }

    console.info("Unpacking");
    let unpacked = staging.path().join("coc-server");
    archive.rewind().map_err(|error| format!("{from}: {error}"))?;
    unpack(&archive, &unpacked)?;
    let version = version_of(&unpacked)?;
    let folder = install.put(&unpacked, &version)?;
    let before = install.switch_to(&folder, staging.path())?;
    if before == folder {
        console.success(&format!("CoC {version} is already in use"));
        return Ok(());
    }
    console.success(&format!("CoC {version} is in use from the next start of CoC"));
    let back = format!("ln -sfn {before} {}", install.root.join(CURRENT).display());
    console.info(&format!("The old version stays in {before}. To go back: {back}"));
    Ok(())
}

fn shown(path: &Path, error: &std::io::Error) -> String {
    format!("{}: {error}", path.display())
}

/// Where the versions are.
struct Install {
    root: PathBuf,
}

impl Install {
    fn of_this_program() -> Result<Self, String> {
        let program = std::env::current_exe().and_then(fs::canonicalize);
        let program = program.map_err(|error| error.to_string())?;
        let folder = program.parent().ok_or("coc is in no folder")?;
        Self::of(folder)
    }

    /// The install that the version in `folder` belongs to.
    fn of(folder: &Path) -> Result<Self, String> {
        let root = folder.parent().ok_or("coc is in no folder of its own")?.to_owned();
        let link = root.join(CURRENT);
        let is_link = fs::symlink_metadata(&link).is_ok_and(|about| about.is_symlink());
        if !is_link {
            return Err(format!(
                "there is no link {link} to the version in use. Make it once, and start CoC \
                 through it: ln -s {} {link}",
                folder.file_name().unwrap_or_default().to_string_lossy(),
                link = link.display()
            ));
        }
        Ok(Self { root })
    }

    /// Move `unpacked` to its place among the versions and answer that folder's
    /// name. The same one there stays: a server may be running from it.
    fn put(&self, unpacked: &Path, version: &str) -> Result<String, String> {
        let Platform { os, cpu, .. } = Platform::this();
        let abi = if os == "linux" { "-gnu" } else { "" };
        let name = format!("coc-server-{version}-{os}-{cpu}{abi}");
        let folder = self.root.join(&name);
        if !folder.exists() {
            fs::rename(unpacked, &folder).map_err(|error| shown(&folder, &error))?;
        } else if program_hash(unpacked)? != program_hash(&folder)? {
            return Err(format!(
                "{} has another build of CoC {version}. Remove it first if nothing uses it",
                folder.display()
            ));
        }
        Ok(name)
    }

    /// Point the link to the version in `folder`, in one step, and answer the
    /// one it named before.
    fn switch_to(&self, folder: &str, staging: &Path) -> Result<String, String> {
        let link = self.root.join(CURRENT);
        let before = fs::read_link(&link).map_err(|error| shown(&link, &error))?;
        let before = before.file_name().unwrap_or_default().to_string_lossy().into_owned();
        if before != folder {
            let new = staging.join(CURRENT);
            symlink(folder, &new).map_err(|error| shown(&new, &error))?;
            fs::rename(&new, &link).map_err(|error| shown(&link, &error))?;
        }
        Ok(before)
    }
}

#[cfg(unix)]
fn symlink(to: &str, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(to, link)
}
#[cfg(windows)]
fn symlink(to: &str, link: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_dir(to, link)
}

async fn download(url: &str, mut to: File) -> Result<File, String> {
    let failed = |error: reqwest::Error| format!("the download failed: {error}");
    let client = reqwest::Client::builder().connect_timeout(STALLED).read_timeout(STALLED);
    let answer = client.build().map_err(failed)?.get(url).send().await.map_err(failed)?;
    let mut answer = answer.error_for_status().map_err(failed)?;
    while let Some(bytes) = answer.chunk().await.map_err(failed)? {
        to.write_all(&bytes).map_err(|error| format!("the download was not saved: {error}"))?;
    }
    to.rewind().map_err(|error| error.to_string())?;
    Ok(to)
}

fn sha256(file: &mut File) -> std::io::Result<String> {
    let mut hash = Sha256::new();
    let mut bytes = vec![0; 1 << 20];
    loop {
        match file.read(&mut bytes)? {
            0 => break,
            read => hash.update(&bytes[..read]),
        }
    }
    Ok(hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
}

fn program_hash(folder: &Path) -> Result<String, String> {
    let program = folder.join("coc");
    let hash = File::open(&program).and_then(|mut file| sha256(&mut file));
    hash.map_err(|error| shown(&program, &error))
}

/// What the `coc` in `folder` says its version is, which shows that it runs here.
fn version_of(folder: &Path) -> Result<String, String> {
    let program = folder.join("coc");
    let mut coc = Command::new(&program);
    let said = coc.arg("--version").env_remove("COC_SERVER_ENTRY").stdin(Stdio::null()).output();
    let said = said.map_err(|error| format!("the archive's coc does not start here: {error}"))?;
    let version = String::from_utf8_lossy(&said.stdout).trim().to_owned();
    // It becomes the name of a folder.
    let plain = |c: char| c.is_ascii_alphanumeric() || ".-+".contains(c);
    if !said.status.success() || version.is_empty() || !version.chars().all(plain) {
        let why = String::from_utf8_lossy(&said.stderr).trim().to_owned();
        return Err(format!("the archive's coc does not start here: {} {why}", said.status));
    }
    Ok(version)
}

#[cfg(all(test, unix))]
mod tests;
