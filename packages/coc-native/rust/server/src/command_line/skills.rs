//! `coc skills`: list, install, delete and check the skills of a repo
//! (`.github/skills`) or the global ones (`~/.coc/skills`), as
//! `packages/coc/src/commands/skills.ts` does.

use std::path::Path;

use coc_base::workspace::Host;
use coc_native_core::forge_skills::bundled::{
    auto_update_bundled_skills, bundled_skills, perform_installation, version_from_file, Conflict,
};
use coc_native_core::forge_skills::installer::{install_skills, InstallResult};
use coc_native_core::forge_skills::node_fs::{exists, node_error, remove_all};
use coc_native_core::forge_skills::node_path::{join, relative, resolve};
use coc_native_core::forge_skills::remote::NodeRemote;
use coc_native_core::forge_skills::scanner::scan_for_skills;
use coc_native_core::forge_skills::source::{detect_source, resolve_clawhub_to_github};
use coc_native_core::forge_utils::version::compare_versions;
use coc_native_core::schedules::js_trim;
use coc_native_core::skills::folder::read_skill_folder;

use super::console::Console;
use super::parser::Parsed;
use super::{err, out, pad_end, units};

/// Below a workspace (`DEFAULT_SKILLS_SETTINGS`).
const INSTALL_PATH: &str = ".github/skills";

pub fn run(command: &str, parsed: &Parsed, bundled_dir: &str) -> u8 {
    let place = match Folders::here(parsed, bundled_dir) {
        Ok(place) => place,
        Err(error) => return Console::of(parsed).thrown(&error),
    };
    let done = match command {
        "list" => place.list(parsed),
        "install-bundled" => place.install_bundled(parsed),
        "install" => place.install(parsed),
        "delete" => place.delete(parsed),
        _ => place.check_updates(),
    };
    done.unwrap_or_else(|error| Console::of(parsed).thrown(&error))
}

struct Folders<'a> {
    cwd: String,
    home: String,
    global: String,
    workspace: String,
    bundled: &'a str,
}

/// An installed skill, as the lists show it.
struct Listed {
    name: String,
    description: String,
}

impl<'a> Folders<'a> {
    fn here(parsed: &Parsed, bundled: &'a str) -> Result<Self, String> {
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let data_dir = coc_base::paths::coc_data_dir(None).map_err(|error| error.to_string())?;
        let cwd = text(&std::env::current_dir().map_err(|error| error.to_string())?);
        let home = coc_base::paths::home_dir().map(|home| text(&home)).unwrap_or_default();
        let named = parsed.text("workspace").filter(|path| !path.is_empty());
        let workspace = resolve(&cwd, &[named.unwrap_or(&cwd)]);
        Ok(Self { global: join(&[&text(&data_dir), "skills"]), cwd, home, workspace, bundled })
    }

    fn repo(&self) -> String {
        join(&[&self.workspace, INSTALL_PATH])
    }

    /// Where a command installs to or deletes from.
    fn target(&self, parsed: &Parsed) -> String {
        if parsed.flag("global") {
            self.global.clone()
        } else {
            self.repo()
        }
    }

    /// The target, made first when it is the global folder.
    fn install_target(&self, parsed: &Parsed) -> Result<String, String> {
        let target = self.target(parsed);
        if parsed.flag("global") {
            std::fs::create_dir_all(&target)
                .map_err(|error| node_error(&error, "mkdir", Some(&target), None))?;
        }
        Ok(target)
    }

    fn list(&self, parsed: &Parsed) -> Result<u8, String> {
        if parsed.flag("all") {
            self.list_all();
        } else if parsed.flag("global") {
            self.list_global();
        } else {
            self.list_repo();
        }
        Ok(0)
    }

    fn list_all(&self) {
        let (global, repo) = (installed(&self.global), installed(&self.repo()));
        if global.is_empty() && repo.is_empty() {
            return out("No skills installed.");
        }
        let width = name_width(global.iter().chain(&repo));
        out("All installed skills:\n");
        for skill in &global {
            let status = self.version_status(&skill.name);
            let name = pad_end(&skill.name, width);
            out(&format!("  {name}global  {status}  {}", skill.description));
        }
        for skill in &repo {
            out(&format!("  {}repo    {}", pad_end(&skill.name, width), skill.description));
        }
        let (globals, repos) = (global.len(), repo.len());
        let total = globals + repos;
        out(&format!("\n{total} skill(s) total ({globals} global, {repos} repo)."));
    }

    fn list_global(&self) {
        let skills = installed(&self.global);
        if skills.is_empty() {
            return out(&format!("No global skills installed in {}", self.global));
        }
        out(&format!("Global skills in {}/\n", self.global));
        let width = name_width(skills.iter());
        for skill in &skills {
            let status = self.version_status(&skill.name);
            out(&format!("  {}{status}  {}", pad_end(&skill.name, width), skill.description));
        }
        out(&format!("\n{} global skill(s) installed.", skills.len()));
    }

    fn list_repo(&self) {
        let folder = self.repo();
        let skills = installed(&folder);
        if skills.is_empty() {
            return out(&format!("No skills installed in {folder}"));
        }
        out(&format!("Installed skills in {}/\n", relative(&self.cwd, &self.workspace, &folder)));
        let width = name_width(skills.iter());
        for skill in &skills {
            out(&format!("  {}{}", pad_end(&skill.name, width), skill.description));
        }
        out(&format!("\n{} skill(s) installed.", skills.len()));
    }

    /// `✓` up to date, `↑` an update is available, `?` not known.
    fn version_status(&self, name: &str) -> String {
        let version = |folder: &str| version_from_file(&join(&[folder, name, "SKILL.md"]));
        let versions = version(self.bundled).zip(version(&self.global));
        let Some((bundled, installed)) = versions else { return "?".to_owned() };
        match compare_versions(&bundled, &installed) {
            None => "?".to_owned(),
            Some(order) if order > 0 => format!("↑ {bundled} available"),
            Some(_) => "✓".to_owned(),
        }
    }

    fn install_bundled(&self, parsed: &Parsed) -> Result<u8, String> {
        let target = self.install_target(parsed)?;
        let bundled = bundled_skills(self.bundled, &target);
        if bundled.is_empty() {
            err("No bundled skills found.");
            return Ok(1);
        }
        let named = |name: &String| parsed.args.is_empty() || parsed.args.contains(name);
        let chosen: Vec<_> = bundled.iter().filter(|skill| named(&skill.name)).cloned().collect();
        if chosen.is_empty() {
            let names: Vec<&str> = bundled.iter().map(|skill| skill.name.as_str()).collect();
            err(&format!("No matching bundled skills found. Available: {}", names.join(", ")));
            return Ok(1);
        }
        let result = perform_installation(&chosen, &target, Conflict::Ask(parsed.flag("replace")));
        Ok(report(&result, ["  Skipped:   ", "✗ Failed:    "]))
    }

    fn install(&self, parsed: &Parsed) -> Result<u8, String> {
        let source = parsed.arg(0).unwrap_or_default();
        let target = self.install_target(parsed)?;
        let failed = |message: &str| {
            err(message);
            Ok(1)
        };
        let mut from = match detect_source(source, Some(&self.workspace), &self.cwd, &self.home) {
            Ok(from) => from,
            Err(error) => return failed(&format!("Error: {error}")),
        };
        if from.kind == "clawhub" {
            out("Resolving ClawHub → GitHub…");
            from = match resolve_clawhub_to_github(&from, &NodeRemote) {
                Ok(from) => from,
                Err(error) => return failed(&format!("Error: {error}")),
            };
        }
        let local = if from.kind == "local" { "local path: " } else { "" };
        out(&format!("Scanning {local}{source}…"));
        let found = match scan_for_skills(&from, &target, &NodeRemote) {
            Ok(found) if !found.is_empty() => found,
            Err(error) if !error.is_empty() => return failed(&error),
            _ => return failed("No skills found at this path."),
        };
        let names: Vec<&str> = found.iter().map(|skill| skill.name.as_str()).collect();
        out(&format!("Found {} skill(s): {}\n", names.len(), names.join(", ")));

        let mut chosen = found.clone();
        if let Some(select) = parsed.text("select").filter(|select| !select.is_empty()) {
            let selected: Vec<&str> = select.split(',').map(js_trim).collect();
            chosen.retain(|skill| selected.contains(&skill.name.as_str()));
            if chosen.is_empty() {
                return failed(&format!("No matching skills for --select: {select}"));
            }
        }
        let result = install_skills(&chosen, &from, &target, parsed.flag("replace"), &NodeRemote);
        Ok(report(&result, ["  Skipped: ", "✗ Failed: "]))
    }

    fn delete(&self, parsed: &Parsed) -> Result<u8, String> {
        let name = parsed.arg(0).unwrap_or_default();
        let folder = self.target(parsed);
        let skill = join(&[&folder, name]);
        if !Host::current().is_within_directory(&skill, &folder) {
            err(&format!("Invalid skill name: {name}"));
        } else if !exists(&join(&[&skill, "SKILL.md"])) {
            err(&format!("Skill not found: {name}"));
        } else if let Err(error) = remove_all(&skill) {
            err(&format!("Failed to delete skill: {error}"));
        } else {
            out(&format!("✔ Deleted skill: {name}"));
            return Ok(0);
        }
        Ok(1)
    }

    /// Exit code 1 when there are updates, so that a script can tell.
    fn check_updates(&self) -> Result<u8, String> {
        let result = auto_update_bundled_skills(self.bundled, &self.global, true);
        let updated = result["updated"].as_array().map(Vec::as_slice).unwrap_or_default();
        if updated.is_empty() {
            out("All globally-installed bundled skills are up to date.");
            return Ok(0);
        }
        let text = |update: &serde_json::Value, key: &str| {
            update[key].as_str().unwrap_or_default().to_owned()
        };
        let names = updated.iter().map(|update| units(&text(update, "name")));
        let width = names.max().unwrap_or(0).max(4) + 2;
        out("Updates available:\n");
        for update in updated {
            let name = pad_end(&text(update, "name"), width);
            let (from, to) = (text(update, "previousVersion"), text(update, "newVersion"));
            out(&format!("  ↑ {name}{from} → {to}"));
        }
        out(&format!("\n{} skill(s) can be updated.", updated.len()));
        out("Run \"coc skills install-bundled --global --replace\" to update.");
        Ok(1)
    }
}

fn installed(folder: &str) -> Vec<Listed> {
    let listed = read_skill_folder(Path::new(folder)).into_iter().map(|skill| {
        let description = skill.parsed.and_then(|parsed| parsed.description).unwrap_or_default();
        Listed { name: skill.name, description: String::from_utf16_lossy(&description) }
    });
    listed.collect()
}

fn name_width<'a>(skills: impl Iterator<Item = &'a Listed>) -> usize {
    skills.map(|skill| units(&skill.name)).max().unwrap_or(0).max(4) + 2
}

/// A line for each skill; exit code 1 when one failed.
fn report(result: &InstallResult, [skipped, failed]: [&str; 2]) -> u8 {
    let mut code = 0;
    for detail in &result.details {
        let name = &detail.name;
        match detail.action {
            "skipped" => {
                out(&format!("{skipped}{name} (already exists, use --replace to overwrite)"));
            }
            "installed" | "replaced" => out(&format!("✔ Installed: {name}")),
            _ => {
                let reason = detail.reason.as_deref().unwrap_or("unknown error");
                err(&format!("{failed}{name}: {reason}"));
                code = 1;
            }
        }
    }
    code
}
