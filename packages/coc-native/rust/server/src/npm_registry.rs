//! Packages from the npm registry without `npm`: a package's metadata, its
//! tarball checked against the published sha512 hash, and an install into a
//! `node_modules` folder laid out as `npm install` lays it out. Used for the
//! agents' CLIs, which are native programs shipped as npm packages: Settings
//! installs them here ([`install`]), and WSL distributions get their Linux
//! builds ([`download`]).
//!
//! Only what those packages need is done: dependencies named by an exact
//! version (or an `npm:` alias of one), and optional dependencies kept for
//! this computer's `os`, `cpu` and `libc` as npm keeps them. Anything else,
//! such as a version range, fails the install and says so. No scripts run.

use std::collections::HashSet;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use base64::prelude::{Engine, BASE64_STANDARD};
use serde_json::Value;
use sha2::{Digest, Sha512};

/// The public registry, unless `npm_config_registry` names another.
pub const NPM_REGISTRY: &str = "https://registry.npmjs.org";
/// How long one install, or one download, may take.
pub const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// The registry `npm_config_registry` names, or the public one.
pub fn registry(named: Option<&str>) -> String {
    let named = named.map(str::trim).filter(|url| !url.is_empty());
    named.unwrap_or(NPM_REGISTRY).trim_end_matches('/').to_owned()
}

/// Reads from one registry.
pub struct Registry {
    url: String,
    client: reqwest::Client,
}

impl Registry {
    pub fn new(url: String) -> Result<Self, String> {
        let client = reqwest::Client::builder().timeout(INSTALL_TIMEOUT).build();
        Ok(Self { url, client: client.map_err(|error| error.to_string())? })
    }

    async fn fetch(&self, url: &str) -> Result<Vec<u8>, String> {
        let answer =
            self.client.get(url).send().await.map_err(|error| format!("{url}: {error}"))?;
        let status = answer.status();
        if !status.is_success() {
            return Err(format!("{url} answered {}", status.as_u16()));
        }
        Ok(answer.bytes().await.map_err(|error| format!("{url}: {error}"))?.into())
    }

    /// The metadata of `package` at `version`, which may be a dist-tag such as `latest`.
    pub async fn about(&self, package: &str, version: &str) -> Result<Value, String> {
        let url = format!("{}/{}/{version}", self.url, package.replace('/', "%2f"));
        let about = self.fetch(&url).await?;
        serde_json::from_slice(&about).map_err(|error| format!("{url}: {error}"))
    }

    /// The tarball `about` names, checked against its sha512 hash.
    pub async fn tarball(&self, about: &Value) -> Result<Vec<u8>, String> {
        let hashes = about["dist"]["integrity"].as_str().unwrap_or_default();
        let hash = hashes.split_whitespace().find_map(|hash| hash.strip_prefix("sha512-"));
        let (Some(url), Some(hash)) = (about["dist"]["tarball"].as_str(), hash) else {
            return Err("the registry gave no tarball or sha512 hash for it".into());
        };
        let tarball = self.fetch(url).await?;
        if BASE64_STANDARD.encode(Sha512::digest(&tarball)) != hash {
            return Err(format!("{url} does not match its published sha512 hash"));
        }
        Ok(tarball)
    }
}

/// `package`'s tarball at `version`, checked against the registry's hash.
pub async fn download(registry: &str, package: &str, version: &str) -> Result<Vec<u8>, String> {
    let registry = Registry::new(registry.to_owned())?;
    let about = registry.about(package, version).await?;
    registry.tarball(&about).await
}

/// This computer as npm's `os`, `cpu` and `libc` fields name it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Platform {
    pub os: String,
    pub cpu: String,
    /// `glibc` or `musl` on Linux.
    pub libc: Option<String>,
}

impl Platform {
    pub fn this() -> Self {
        let os = match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            other => other,
        };
        let cpu = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            "x86" => "ia32",
            other => other,
        };
        let libc = (os == "linux").then(|| if is_musl() { "musl" } else { "glibc" }.to_owned());
        Self { os: os.to_owned(), cpu: cpu.to_owned(), libc }
    }

    /// Whether a package with `about`'s `os`, `cpu` and `libc` runs here.
    pub fn runs(&self, about: &Value) -> bool {
        allows(&about["os"], &self.os)
            && allows(&about["cpu"], &self.cpu)
            && (self.libc.as_deref()).is_none_or(|libc| allows(&about["libc"], libc))
    }
}

fn is_musl() -> bool {
    let Ok(entries) = std::fs::read_dir("/lib") else { return false };
    entries.flatten().any(|entry| entry.file_name().to_string_lossy().starts_with("ld-musl-"))
}

/// npm's rule for `os`, `cpu` and `libc`: no list allows all; `!x` refuses x;
/// any plain entry means only those.
fn allows(list: &Value, value: &str) -> bool {
    let Some(list) = list.as_array() else { return true };
    let list: Vec<&str> = list.iter().filter_map(Value::as_str).collect();
    if list.iter().any(|entry| entry.strip_prefix('!') == Some(value)) {
        return false;
    }
    let only: Vec<&&str> = list.iter().filter(|entry| !entry.starts_with('!')).collect();
    only.is_empty() || only.iter().any(|entry| **entry == value)
}

/// `name@version` as `npm install` takes it: no version is `latest`.
pub fn parse_spec(spec: &str) -> (String, String) {
    let at = spec.char_indices().skip(1).find(|(_, c)| *c == '@').map(|(at, _)| at);
    match at {
        Some(at) => (spec[..at].to_owned(), spec[at + 1..].to_owned()),
        None => (spec.to_owned(), "latest".to_owned()),
    }
}

/// A dependency's wanted package: `version` or `npm:name@version`.
fn wanted(key: &str, value: &str) -> Result<(String, String), String> {
    let (package, version) = match value.strip_prefix("npm:") {
        Some(aliased) => parse_spec(aliased),
        None => (key.to_owned(), value.to_owned()),
    };
    let exact = !version.is_empty()
        && version.chars().all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
        && version.starts_with(|c: char| c.is_ascii_digit());
    if !exact {
        return Err(format!("{key} wants {value}, which is not one exact version"));
    }
    Ok((package, version))
}

/// One package to put in `node_modules/<folder>`.
struct Planned {
    folder: String,
    about: Value,
}

/// Install `spec` and what it needs into `node_modules`, as `npm install
/// <spec>` would: each package in `node_modules/<name>`, an aliased one under
/// its alias. A package already there at the wanted version stays.
pub async fn install(
    registry: &Registry,
    node_modules: &Path,
    spec: &str,
    platform: &Platform,
) -> Result<(), String> {
    let (package, version) = parse_spec(spec);
    let mut wanted_list = vec![(package.clone(), package, version, false)];
    let mut planned: Vec<Planned> = Vec::new();
    let mut seen = HashSet::new();
    while let Some((folder, package, version, optional)) = wanted_list.pop() {
        if !seen.insert(folder.clone()) {
            continue;
        }
        let about = registry.about(&package, &version).await?;
        if !platform.runs(&about) {
            if optional {
                continue;
            }
            let (os, cpu) = (&platform.os, &platform.cpu);
            return Err(format!("{package}@{version} does not run on {os}-{cpu}"));
        }
        for (field, optional) in [("dependencies", false), ("optionalDependencies", true)] {
            for (key, value) in about[field].as_object().into_iter().flatten() {
                let value = value.as_str().unwrap_or_default();
                let (package, version) = wanted(key, value)?;
                wanted_list.push((key.clone(), package, version, optional));
            }
        }
        planned.push(Planned { folder, about });
    }
    std::fs::create_dir_all(node_modules)
        .map_err(|error| format!("{}: {error}", node_modules.display()))?;
    for Planned { folder, about } in planned {
        let target = folder_in(node_modules, &folder)?;
        let version = about["version"].as_str().unwrap_or_default();
        if installed_version(&target).as_deref() == Some(version) {
            continue;
        }
        let tarball = registry.tarball(&about).await?;
        let modules = node_modules.to_owned();
        let place = tokio::task::spawn_blocking(move || put(&modules, &target, &tarball));
        place.await.map_err(|error| error.to_string())??;
    }
    Ok(())
}

/// `node_modules/<name>`, for a name npm would take.
fn folder_in(node_modules: &Path, name: &str) -> Result<PathBuf, String> {
    let parts: Vec<&str> = name.split('/').collect();
    let fine = match parts.as_slice() {
        [name] => !name.starts_with(['.', '@']),
        [scope, name] => scope.starts_with('@') && scope.len() > 1 && !name.starts_with('.'),
        _ => false,
    } && parts.iter().all(|part| !part.is_empty() && !part.contains('\\'));
    if !fine {
        return Err(format!("{name} is not a package name"));
    }
    Ok(parts.iter().fold(node_modules.to_owned(), |dir, part| dir.join(part)))
}

fn installed_version(folder: &Path) -> Option<String> {
    let about = std::fs::read(folder.join("package.json")).ok()?;
    let about: Value = serde_json::from_slice(&about).ok()?;
    about["version"].as_str().map(str::to_owned)
}

/// Unpack `tarball` beside `target`, then put it in `target`'s place.
fn put(node_modules: &Path, target: &Path, tarball: &[u8]) -> Result<(), String> {
    let shown = |path: &Path, error: std::io::Error| format!("{}: {error}", path.display());
    let staging = tempfile::Builder::new()
        .prefix(".coc-install-")
        .tempdir_in(node_modules)
        .map_err(|error| shown(node_modules, error))?;
    let unpacked = staging.path().join("package");
    unpack(tarball, &unpacked)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| shown(parent, error))?;
    }
    let old = staging.path().join("old");
    let had = target.exists();
    if had {
        std::fs::rename(target, &old).map_err(|error| shown(target, error))?;
    }
    if let Err(error) = std::fs::rename(&unpacked, target) {
        if had {
            let _ = std::fs::rename(&old, target);
        }
        return Err(shown(target, error));
    }
    Ok(())
}

/// A package tarball's files, without its first folder (`package/`), in `dest`.
pub fn unpack(tarball: &[u8], dest: &Path) -> Result<(), String> {
    let mut gunzipped = Vec::new();
    flate2::read::GzDecoder::new(tarball)
        .read_to_end(&mut gunzipped)
        .map_err(|error| format!("the tarball is not gzip: {error}"))?;
    let mut archive = tar::Archive::new(gunzipped.as_slice());
    std::fs::create_dir_all(dest).map_err(|error| format!("{}: {error}", dest.display()))?;
    let entries = archive.entries().map_err(|error| format!("the tarball: {error}"))?;
    for entry in entries {
        let mut entry = entry.map_err(|error| format!("the tarball: {error}"))?;
        let kind = entry.header().entry_type();
        if !(kind.is_file() || kind.is_dir()) {
            // npm packs only files and folders.
            continue;
        }
        let path = entry.path().map_err(|error| format!("the tarball: {error}"))?.into_owned();
        let mut parts = path.components();
        parts.next();
        let inner: PathBuf = parts.collect();
        let safe = inner.components().all(|part| matches!(part, Component::Normal(_)));
        if !safe {
            return Err(format!("the tarball has a path outside its package: {}", path.display()));
        }
        if inner.as_os_str().is_empty() {
            continue;
        }
        let file = dest.join(&inner);
        if kind.is_dir() {
            std::fs::create_dir_all(&file)
                .map_err(|error| format!("{}: {error}", file.display()))?;
            continue;
        }
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("{}: {error}", parent.display()))?;
        }
        let mut out =
            std::fs::File::create(&file).map_err(|error| format!("{}: {error}", file.display()))?;
        std::io::copy(&mut entry, &mut out)
            .map_err(|error| format!("{}: {error}", file.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // As npm does: what the package marks executable stays so.
            let mode = entry.header().mode().unwrap_or(0o644);
            let mode = if mode & 0o111 != 0 { 0o755 } else { 0o644 };
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode))
                .map_err(|error| format!("{}: {error}", file.display()))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
