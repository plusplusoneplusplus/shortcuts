//! forge's bundled skills (`resources/bundled-skills`) and My Work skills
//! (`resources/my-work-skills`): the registries, listing, installs with a
//! conflict strategy, the startup auto-install and auto-update, and the
//! version read from a `SKILL.md`. The resource folders stay in forge; callers
//! pass their paths.

use serde::Serialize;
use serde_json::{json, Value};

use super::installer::{InstallDetail, InstallResult, DECLINED};
use super::scanner::DiscoveredSkill;
use super::{node_fs, node_path, parse_version_from_frontmatter};
use crate::forge_utils::version::compare_versions;

/// One registry entry: a folder under the resource folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundledSkill {
    pub name: &'static str,
    pub description: &'static str,
    pub relative_path: &'static str,
}

/// The bundled skills, in install and update order. Each needs a folder in
/// forge's `resources/bundled-skills/`; versions come from its `SKILL.md`.
pub const BUNDLED_SKILLS_REGISTRY: &[BundledSkill] = &[
    BundledSkill {
        name: "skill-for-skills",
        description: "Create and update Agent Skills following the agentskills.io specification",
        relative_path: "skill-for-skills",
    },
    BundledSkill {
        name: "go-deep",
        description: "Advanced research and verification methodologies using multi-phase approaches and parallel sub-agents",
        relative_path: "go-deep",
    },
    BundledSkill {
        name: "delegate",
        description: "Delegate a job to a relevant existing chat or a new conversation. Use when the user asks to delegate or hand off work.",
        relative_path: "delegate",
    },
    BundledSkill {
        name: "rethink",
        description: "Review a bug fix proposal and evaluate whether it is the cleanest solution, considering root cause alignment, simplicity, consistency, technical debt, side effects, and idiomatic alternatives",
        relative_path: "rethink",
    },
    BundledSkill {
        name: "code-refactoring",
        description: "Automated code refactoring suggestion that drafts a refactoring plan for critical, high-value technical debt issues",
        relative_path: "code-refactoring",
    },
    BundledSkill {
        name: "kb-refresh",
        description: "Distill recent CoC chat histories into knowledge-base skill improvements, proposing additions, updates, and removals",
        relative_path: "kb-refresh",
    },
    BundledSkill {
        name: "fresh-written",
        description: "Rewrite documents, plans, and notes as if authored fresh each iteration — produce only the final intended state, never patch deltas on top of the previous version",
        relative_path: "fresh-written",
    },
    BundledSkill {
        name: "terse-replies",
        description: "Ultra-compressed reply mode that cuts token usage ~50% while keeping full technical accuracy. Triggers on \"be brief\", \"be terse\", \"less tokens\", \"/terse\", or explicit token-efficiency requests",
        relative_path: "terse-replies",
    },
    BundledSkill {
        name: "cron",
        description: "Schedule recurring follow-up messages into the current conversation. Supports fixed-interval monitoring and one-shot wakeups for dynamic self-pacing",
        relative_path: "cron",
    },
    BundledSkill {
        name: "artifact",
        description: "Create or update an artifact (document, code, diagram, SVG, HTML page or image) beside the chat. Use when the user selects /artifact or asks for a plan, report, notes, code file, diagram, web page or image they can review.",
        relative_path: "artifact",
    },
    BundledSkill {
        name: "canvas",
        description: "Build an interactive canvas (dashboard, widget, live chart or tool) that runs code beside the chat. Use when the user selects /canvas or asks for something interactive.",
        relative_path: "canvas",
    },
    BundledSkill {
        name: "grill-me",
        description: "Interview the user about a plan or design and produce an autonomy-ready spec artifact with decision tags and definition-of-done for Ralph loops. Triggers on \"grill me\", design stress-tests, or Ralph promotion synthesis.",
        relative_path: "grill-me",
    },
    BundledSkill {
        name: "excalidraw-diagram",
        description: "Generate, read, and iteratively modify Excalidraw diagrams with write_artifact and read_artifact, interactive canvas:// previews, templates, schema references, and optional Python helpers",
        relative_path: "excalidraw-diagram",
    },
    BundledSkill {
        name: "ultra-ralph",
        description: "Core instruction sets for Ralph autonomous coding loop phases — grill (clarification), synthesis (goal extraction), execution (iteration), iteration (user prompt), and final-check (read-only validation)",
        relative_path: "ultra-ralph",
    },
    BundledSkill {
        name: "dream",
        description: "System prompts for the CoC Dream analyzer and critic internal steps — proposes and validates high-confidence dream card candidates from completed workspace conversations",
        relative_path: "dream",
    },
    BundledSkill {
        name: "handoff",
        description: "Compact the current conversation into a handoff document for another agent to pick up",
        relative_path: "handoff",
    },
    BundledSkill {
        name: "trace-callstack",
        description: "Trace the call stack of a function or feature and render it as a nested tree where every node links to its definition and call site",
        relative_path: "trace-callstack",
    },
    BundledSkill {
        name: "propose-diff",
        description: "Propose a minimal unified diff for review without changing files. Use when the user asks to propose a diff, preview a patch, or review changes before applying them.",
        relative_path: "propose-diff",
    },
    BundledSkill {
        name: "why",
        description: "Explain the rationale behind a design, decision, or change.",
        relative_path: "why",
    },
    BundledSkill {
        name: "what",
        description: "Explain what a system, component, or change does.",
        relative_path: "what",
    },
    BundledSkill {
        name: "how",
        description: "Explain how something works or can be implemented.",
        relative_path: "how",
    },
];

/// The My Work skills (forge's `resources/my-work-skills/`).
pub const MY_WORK_SKILLS_REGISTRY: &[BundledSkill] = &[BundledSkill {
    name: "swe-1on1-notes",
    description: "Synthesizes SWE manager 1:1 notes into themes, follow-ups, commitments, risks, coaching signals, and next-meeting prep.",
    relative_path: "swe-1on1-notes",
}];

/// `parseSkillVersionFromFile`: `None` when the file is missing, unreadable or
/// carries no version.
pub fn version_from_file(skill_md: &str) -> Option<String> {
    if !node_fs::exists(skill_md) {
        return None;
    }
    let content = node_fs::read_text(skill_md).ok()?;
    parse_version_from_frontmatter(&content)
}

fn skill_file(dir: &str) -> String {
    node_path::join(&[dir, "SKILL.md"])
}

/// `getBundledSkills(installPath)`: registry skills whose `SKILL.md` exists.
pub fn bundled_skills(bundled_root: &str, install_path: &str) -> Vec<DiscoveredSkill> {
    BUNDLED_SKILLS_REGISTRY
        .iter()
        .filter_map(|entry| {
            let path = node_path::join(&[bundled_root, entry.relative_path]);
            node_fs::exists(&skill_file(&path)).then(|| DiscoveredSkill {
                name: entry.name.into(),
                description: Some(entry.description.into()),
                path,
                already_exists: Some(node_fs::exists(&node_path::join(&[
                    install_path,
                    entry.name,
                ]))),
            })
        })
        .collect()
}

/// What to do when the target folder exists: a caller's yes/no answer, or a strategy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Conflict {
    /// `handleConflict` answered this for every skill.
    Ask(bool),
    Overwrite,
    Skip,
    /// Replace only when the source's version is newer.
    VersionCheck,
}

fn newer_version(source: &str, target: &str) -> Result<(), &'static str> {
    let source_version =
        version_from_file(&skill_file(source)).ok_or("Bundled skill has no parseable version")?;
    let installed_version =
        version_from_file(&skill_file(target)).ok_or("Installed skill has no parseable version")?;
    match compare_versions(&source_version, &installed_version) {
        None => Err("Skill version could not be compared"),
        Some(c) if c <= 0 => Err("Installed skill is up to date"),
        Some(_) => Ok(()),
    }
}

/// `performSkillInstallation`: copy each skill, resolving existing folders by `conflict`.
pub fn perform_installation(
    skills: &[DiscoveredSkill],
    install_path: &str,
    conflict: Conflict,
) -> InstallResult {
    let mut result = InstallResult::default();
    let _ = node_fs::ensure_directory(install_path);
    for skill in skills {
        let target = node_path::join(&[install_path, &skill.name]);
        let attempt = (|| -> Result<InstallDetail, String> {
            let exists = node_fs::exists(&target);
            if exists {
                let verdict = match conflict {
                    Conflict::Ask(true) | Conflict::Overwrite => Ok(()),
                    Conflict::Ask(false) => Err(DECLINED),
                    Conflict::Skip => Err("Skill already exists"),
                    Conflict::VersionCheck => newer_version(&skill.path, &target),
                };
                if let Err(reason) = verdict {
                    return Ok(InstallDetail::skipped(&skill.name, reason));
                }
                node_fs::remove_all(&target)?;
            }
            node_fs::copy_skill_directory(&skill.path, &target)?;
            Ok(InstallDetail::done(&skill.name, if exists { "replaced" } else { "installed" }))
        })();
        result.push(attempt.unwrap_or_else(|error| InstallDetail::failed(&skill.name, error)));
    }
    result
}

/// `AutoInstallResult`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct AutoInstallResult {
    pub installed: Vec<String>,
    pub skipped: Vec<String>,
    pub errors: Vec<NamedError>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NamedError {
    pub name: String,
    pub error: String,
}

/// `autoInstallDefaultSkills(installPath, skillNames)`: install the named
/// registry skills, replacing an install only for a newer version.
pub fn auto_install_default_skills(
    bundled_root: &str,
    install_path: &str,
    names: &[String],
) -> AutoInstallResult {
    let mut result = AutoInstallResult::default();
    if names.is_empty() {
        return result;
    }
    let mut to_install = Vec::new();
    for name in names {
        let Some(entry) = BUNDLED_SKILLS_REGISTRY.iter().find(|s| s.name == name) else {
            result.skipped.push(name.clone());
            continue;
        };
        let source = node_path::join(&[bundled_root, entry.relative_path]);
        if !node_fs::exists(&skill_file(&source)) {
            result.skipped.push(name.clone());
            continue;
        }
        to_install.push(DiscoveredSkill {
            name: entry.name.into(),
            description: Some(entry.description.into()),
            path: source,
            already_exists: Some(node_fs::exists(&node_path::join(&[install_path, name]))),
        });
    }
    for detail in perform_installation(&to_install, install_path, Conflict::VersionCheck).details {
        match (detail.success, detail.action) {
            (true, "skipped") => result.skipped.push(detail.name),
            (true, _) => result.installed.push(detail.name),
            (false, _) => result.errors.push(NamedError {
                name: detail.name,
                error: detail.reason.unwrap_or_else(|| "Unknown installation error".into()),
            }),
        }
    }
    result
}

/// `autoInstallMyWorkSkills(installPath)`: copy each My Work skill that is not installed yet.
pub fn auto_install_my_work_skills(my_work_root: &str, install_path: &str) -> AutoInstallResult {
    let mut result = AutoInstallResult::default();
    let _ = node_fs::ensure_directory(install_path);
    for entry in MY_WORK_SKILLS_REGISTRY {
        let source = node_path::join(&[my_work_root, entry.relative_path]);
        let target = node_path::join(&[install_path, entry.name]);
        if !node_fs::exists(&skill_file(&source)) || node_fs::exists(&target) {
            result.skipped.push(entry.name.into());
            continue;
        }
        match node_fs::copy_skill_directory(&source, &target) {
            Ok(()) => result.installed.push(entry.name.into()),
            Err(error) => result.errors.push(NamedError { name: entry.name.into(), error }),
        }
    }
    result
}

/// `autoUpdateBundledSkills(globalSkillsDir, { dryRun })`: replace installed
/// registry skills whose bundled version is newer (an unversioned install
/// counts as `0.0.0`). Answers `{ updated, skipped, errors }` as JSON.
pub fn auto_update_bundled_skills(bundled_root: &str, global_dir: &str, dry_run: bool) -> Value {
    let mut updated = Vec::new();
    let mut skipped = Vec::new();
    let mut errors = Vec::new();
    for entry in BUNDLED_SKILLS_REGISTRY {
        let installed_dir = node_path::join(&[global_dir, entry.name]);
        let installed_md = skill_file(&installed_dir);
        if !node_fs::exists(&installed_dir) || !node_fs::exists(&installed_md) {
            skipped.push(json!({ "name": entry.name, "reason": "not-installed" }));
            continue;
        }
        let source = node_path::join(&[bundled_root, entry.relative_path]);
        let Some(bundled_version) = version_from_file(&skill_file(&source)) else {
            skipped.push(json!({ "name": entry.name, "reason": "no-bundled-version" }));
            continue;
        };
        let installed_version = version_from_file(&installed_md);
        let effective = installed_version.clone().unwrap_or_else(|| "0.0.0".into());
        let skip = |reason: &str| {
            let mut info =
                json!({ "name": entry.name, "reason": reason, "bundledVersion": bundled_version });
            if let Some(v) = &installed_version {
                info["installedVersion"] = json!(v);
            }
            info
        };
        match compare_versions(&bundled_version, &effective) {
            None => {
                skipped.push(skip("no-bundled-version"));
                continue;
            }
            Some(c) if c <= 0 => {
                skipped.push(skip(if c == 0 { "up-to-date" } else { "installed-newer" }));
                continue;
            }
            Some(_) => {}
        }
        let info = json!({ "name": entry.name, "previousVersion": effective, "newVersion": bundled_version });
        if dry_run {
            updated.push(info);
            continue;
        }
        let copied = node_fs::remove_all(&installed_dir)
            .and_then(|()| node_fs::copy_directory_sync(&source, &installed_dir));
        match copied {
            Ok(()) => updated.push(info),
            Err(error) => errors.push(json!({ "name": entry.name, "error": error })),
        }
    }
    json!({ "updated": updated, "skipped": skipped, "errors": errors })
}
