//! Java: Eclipse JDT Language Server, found on the host (`jdtls` on PATH or
//! from Homebrew) or installed by CoC from Eclipse's release archive.
//!
//! CoC starts its own install as a JVM directly, without the archive's Python
//! launcher, so Java is all it needs. Either way the server gets a data
//! folder of its own per project: the launcher's default is named after the
//! project folder alone, so two checkouts of one repository would share, and
//! lock, one index.

use super::installer::{is_cmd_shim, managed_server_root};
use super::npath::NodePath;
use super::{toolchain, truthy, DefinitionView, Probe, Runtime, RuntimeContext, RuntimeHost};
use crate::transcripts::json::Json;
use sha1::{Digest, Sha1};

/// Oldest Java the pinned server runs on.
const MIN_JAVA_VERSION: u32 = 21;

/// The newest milestone that runs on Java 21; later ones need Java 25.
pub(super) const ARCHIVE_URL: &str = "https://download.eclipse.org/jdtls/milestones/1.61.0/jdt-language-server-1.61.0-202609031315.tar.gz";
pub(super) const ARCHIVE_SHA256: &str =
    "338e7e73d61836651ba2453919a0d34fa763eb4e7c03342092309bffb8934c64";

pub(super) const MISSING_JAVA: &str =
    "The Java language server needs Java 21 or newer, which was not found on this machine.";

/// Keeps Eclipse's `.project`, `.classpath` and `.settings` in the data folder
/// instead of writing them into the repository.
const NO_PROJECT_FILES: &str = "-Djava.import.generatesMetadataFilesAtProjectRoot=false";

/// Definitions in the JDK and libraries come back as `jdt:` URIs, which the
/// host can read, instead of not at all.
pub(super) fn initialization_options() -> Json {
    let support = Json::Obj(vec![("classFileContentsSupport".to_owned(), Json::Bool(true))]);
    Json::Obj(vec![("extendedClientCapabilities".to_owned(), support)])
}

/// A Java installation new enough to run the server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Java {
    pub executable: String,
    pub version: u32,
}

/// The major version in a JDK's `release` file (`JAVA_VERSION="21.0.1"`,
/// `"1.8.0_402"`). Reading it avoids starting a JVM, and rejects macOS's
/// `/usr/bin/java` stub, which has none.
fn release_version(release: &str) -> Option<u32> {
    let value = release.lines().find_map(|line| line.trim().strip_prefix("JAVA_VERSION="))?;
    let mut parts = value.trim_matches('"').split(['.', '_', '-', '+']);
    match parts.next()?.parse().ok()? {
        1 => parts.next()?.parse().ok(),
        major => Some(major),
    }
}

fn java_at(
    home: &str,
    ctx: &RuntimeContext,
    path_api: &NodePath,
    host: &dyn RuntimeHost,
) -> Probe<Option<Java>> {
    let Some(release) = host.read_file(&path_api.join(&[home, "release"]))? else {
        return Ok(None);
    };
    let Some(version) = release_version(&release).filter(|v| *v >= MIN_JAVA_VERSION) else {
        return Ok(None);
    };
    let name = if ctx.win32() { "java.exe" } else { "java" };
    let executable = path_api.join(&[home, "bin", name]);
    Ok(host.is_executable(&executable)?.then_some(Java { executable, version }))
}

/// Folders whose children are Java homes, and the path from a child to its home.
fn install_folders(ctx: &RuntimeContext, p: &NodePath) -> Vec<(String, &'static [&'static str])> {
    const BUNDLE: &[&str] = &["Contents", "Home"];
    let home = ctx.home_dir.as_str();
    let mut folders = vec![(p.join(&[home, ".sdkman", "candidates", "java"]), &[][..])];
    match ctx.platform.as_str() {
        "win32" => {
            folders.push((p.join(&[home, ".jdks"]), &[]));
            if let Some(programs) = ctx.env.program_files.as_deref().filter(|dir| !dir.is_empty()) {
                for vendor in ["Eclipse Adoptium", "Java", "Microsoft", "Amazon Corretto", "Zulu"] {
                    folders.push((p.join(&[programs, vendor]), &[]));
                }
            }
        }
        "darwin" => {
            folders.push(("/Library/Java/JavaVirtualMachines".to_owned(), BUNDLE));
            folders.push((p.join(&[home, "Library", "Java", "JavaVirtualMachines"]), BUNDLE));
            for prefix in ["/opt/homebrew/opt", "/usr/local/opt"] {
                for formula in ["openjdk", "openjdk@21", "openjdk@25"] {
                    folders.push((p.join(&[prefix, formula, "libexec"]), BUNDLE));
                }
            }
        }
        _ => {
            folders.push(("/usr/lib/jvm".to_owned(), &[]));
            folders.push((p.join(&[home, ".jdks"]), &[]));
        }
    }
    folders
}

/// `JAVA_HOME`, then `java` on PATH, then the newest one where JDKs install.
pub(super) fn find_java(ctx: &RuntimeContext, host: &dyn RuntimeHost) -> Probe<Option<Java>> {
    let path_api = ctx.platform_path();
    if let Some(home) = ctx.env.java_home.as_deref().filter(|home| !home.is_empty()) {
        if let Some(java) = java_at(home, ctx, &path_api, host)? {
            return Ok(Some(java));
        }
    }
    if let Some(found) = toolchain::on_path("java", ctx, host)? {
        let real = truthy(host.realpath(&found)?).unwrap_or(found);
        let home = path_api.dirname(&path_api.dirname(&real));
        if let Some(java) = java_at(&home, ctx, &path_api, host)? {
            return Ok(Some(java));
        }
    }
    let mut newest: Option<Java> = None;
    for (folder, inner) in install_folders(ctx, &path_api) {
        let mut names = host.read_dir(&folder).unwrap_or_default();
        names.sort();
        for name in names {
            let mut parts = vec![folder.as_str(), name.as_str()];
            parts.extend(inner);
            if let Some(java) = java_at(&path_api.join(&parts), ctx, &path_api, host)? {
                if newest.as_ref().is_none_or(|best| java.version > best.version) {
                    newest = Some(java);
                }
            }
        }
    }
    Ok(newest)
}

/// This project's index folder: `<dataDir>/repos/<workspace>/java/<root hash>`,
/// so it goes away with the workspace.
fn project_data_dir(root_path: &str, ctx: &RuntimeContext) -> Option<String> {
    let data_dir = ctx.data_dir.as_deref().filter(|dir| !dir.is_empty())?;
    let workspace_id = ctx.workspace_id.as_deref().filter(|id| !id.is_empty())?;
    let digest = Sha1::digest(root_path.as_bytes());
    let name: String = digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
    Some(ctx.host_path().join(&[data_dir, "repos", workspace_id, "java", &name]))
}

/// The Equinox launcher of CoC's own install, if it is there.
fn managed_launcher(install: &str, path_api: &NodePath, host: &dyn RuntimeHost) -> Option<String> {
    let plugins = path_api.join(&[install, "plugins"]);
    // An unreadable folder is an install that is not there.
    let names = host.read_dir(&plugins).unwrap_or_default();
    names
        .iter()
        .filter(|name| name.starts_with("org.eclipse.equinox.launcher_") && name.ends_with(".jar"))
        .max()
        .map(|name| path_api.join(&[&plugins, name]))
}

/// The JVM arguments of the archive's own launcher script.
fn launch_args(java: &Java, install: &str, launcher: String, ctx: &RuntimeContext) -> Vec<String> {
    let config = match ctx.platform.as_str() {
        "win32" => "config_win",
        "darwin" => "config_mac",
        _ => "config_linux",
    };
    let config = ctx.platform_path().join(&[install, config]);
    let mut args: Vec<String> = Vec::new();
    if java.version >= 24 {
        args.push("-Djdk.xml.maxGeneralEntitySizeLimit=0".to_owned());
        args.push("-Djdk.xml.totalEntitySizeLimit=0".to_owned());
    }
    args.push(format!("-Dosgi.sharedConfiguration.area={config}"));
    args.extend(
        [
            "-Dosgi.sharedConfiguration.area.readOnly=true",
            "-Dosgi.configuration.cascaded=true",
            "-Dosgi.checkConfiguration=true",
            "-Dosgi.bundles.defaultStartLevel=4",
            "-Declipse.application=org.eclipse.jdt.ls.core.id1",
            "-Declipse.product=org.eclipse.jdt.ls.core.product",
            NO_PROJECT_FILES,
            "-Xms256m",
            "-Xmx2G",
            "--add-modules=ALL-SYSTEM",
            "--add-opens",
            "java.base/java.util=ALL-UNNAMED",
            "--add-opens",
            "java.base/java.lang=ALL-UNNAMED",
            "-jar",
        ]
        .map(str::to_owned),
    );
    args.push(launcher);
    args
}

pub fn resolve(
    definition: &DefinitionView,
    root_path: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Runtime> {
    let path_api = ctx.platform_path();
    let data = project_data_dir(root_path, ctx);
    let mut runtime = toolchain::resolve(definition, ctx, host)?;
    if is_cmd_shim(&runtime.command) {
        // The archive's `jdtls.bat` needs a shell, which sessions never use.
        runtime = toolchain::unavailable(definition, ctx);
    }
    if runtime.origin != "unavailable" {
        runtime.args.push(format!("--jvm-arg={NO_PROJECT_FILES}"));
        if let Some(data) = data {
            runtime.args.extend(["-data".to_owned(), data]);
        }
        return Ok(runtime);
    }
    let Some(data_dir) = ctx.data_dir.as_deref().filter(|dir| !dir.is_empty()) else {
        return Ok(runtime);
    };
    let install = managed_server_root(ctx, data_dir, "java");
    let Some(launcher) = managed_launcher(&install, &path_api, host) else {
        return Ok(runtime);
    };
    let Some(java) = find_java(ctx, host)? else {
        runtime.notes = Some(vec![MISSING_JAVA.to_owned()]);
        runtime.recovery_command =
            (ctx.platform == "darwin").then(|| "brew install openjdk@21".to_owned());
        return Ok(runtime);
    };
    let mut args = launch_args(&java, &install, launcher, ctx);
    if let Some(data) = data {
        // Equinox writes its caches here instead of into the shared install.
        args.extend(["-configuration".to_owned(), path_api.join(&[&data, "configuration"])]);
        args.extend(["-data".to_owned(), path_api.join(&[&data, "workspace"])]);
    }
    args.extend(definition.args.iter().cloned());
    Ok(Runtime {
        command: java.executable,
        args,
        origin: "managed",
        label: "Server: installed by CoC".to_owned(),
        notes: Some(Vec::new()),
        recovery_command: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_files_name_the_major_version() {
        assert_eq!(release_version("IMPLEMENTOR=\"x\"\nJAVA_VERSION=\"21.0.13.1\"\n"), Some(21));
        assert_eq!(release_version("JAVA_VERSION=\"25\"\r\n"), Some(25));
        assert_eq!(release_version("JAVA_VERSION=\"26-ea\""), Some(26));
        assert_eq!(release_version("JAVA_VERSION=\"1.8.0_402\""), Some(8));
        assert_eq!(release_version("OS_ARCH=\"x86_64\""), None);
        assert_eq!(release_version("JAVA_VERSION=\"\""), None);
    }
}
