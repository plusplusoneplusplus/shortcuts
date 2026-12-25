//! Conservative submodule synchronization for pulls.

use std::collections::HashMap;

pub(super) type Git<'a> = dyn Fn(&[&str], bool) -> Result<String, String> + 'a;

struct Link {
    path: String,
    target: String,
}

pub(super) struct Before {
    recorded: String,
    head: Option<String>,
}

fn links(git: &Git<'_>, parent: &str) -> Result<Vec<Link>, String> {
    let output = git(&["-C", parent, "ls-files", "--stage", "-z"], false)
        .map_err(|_| "Cannot read submodule index".to_owned())?;
    let mut links = Vec::new();
    for entry in output.split('\0').filter(|entry| !entry.is_empty()) {
        let Some((metadata, path)) = entry.split_once('\t') else {
            return Err("Cannot read submodule index".into());
        };
        let parts: Vec<&str> = metadata.split(' ').collect();
        if parts.len() != 3 {
            return Err("Cannot read submodule index".into());
        }
        if parts[0] == "160000" {
            if path.contains('\u{fffd}') {
                return Err("Cannot safely read a submodule path".into());
            }
            if parts[2] != "0" {
                return Err(format!("Submodule {path} has an unresolved conflict"));
            }
            links.push(Link { path: path.to_owned(), target: parts[1].to_owned() });
        }
    }
    Ok(links)
}

fn child(parent: &str, path: &str) -> String {
    if parent == "." {
        path.to_owned()
    } else {
        format!("{parent}/{path}")
    }
}

/// `None` means the submodule is not initialized.
fn head(git: &Git<'_>, parent: &str, link: &Link) -> Result<Option<String>, String> {
    let status =
        git(&["--literal-pathspecs", "-C", parent, "submodule", "status", "--", &link.path], false)
            .map_err(|_| "could not inspect its checkout".to_owned())?;
    if status.starts_with('-') {
        return Ok(None);
    }
    let path = child(parent, &link.path);
    git(&["-C", &path, "rev-parse", "HEAD"], false)
        .map(|head| Some(head.trim().to_owned()))
        .map_err(|_| "could not read its current commit".to_owned())
}

fn fetch_target(git: &Git<'_>, path: &str, target: &str) -> Result<(), String> {
    let branch = git(&["-C", path, "rev-parse", "--abbrev-ref", "HEAD"], false)
        .map_err(|_| "could not read its current branch".to_owned())?;
    let branch = branch.trim();
    let remote = if branch == "HEAD" {
        "origin".to_owned()
    } else {
        let key = format!("branch.{branch}.remote");
        git(&["-C", path, "config", "--get", "--default", "origin", &key], false)
            .map_err(|_| "could not read its upstream remote".to_owned())?
            .trim()
            .to_owned()
    };
    git(&["-C", path, "fetch", "--no-tags", "--no-recurse-submodules", "--", &remote], true)
        .map_err(|_| "could not fetch its remote".to_owned())?;
    let commit = format!("{target}^{{commit}}");
    if git(&["-C", path, "cat-file", "-e", &commit], false).is_err() {
        git(
            &["-C", path, "fetch", "--no-tags", "--no-recurse-submodules", "--", &remote, target],
            true,
        )
        .map_err(|_| "could not fetch its recorded commit".to_owned())?;
    }
    Ok(())
}

fn safe_to_move(git: &Git<'_>, path: &str, target: &str, allow_fetch: bool) -> Result<(), String> {
    let status = git(
        &[
            "-C",
            path,
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=normal",
            "--ignore-submodules=none",
        ],
        false,
    )
    .map_err(|_| "could not inspect its working tree".to_owned())?;
    if !status.is_empty() {
        return Err("has uncommitted changes".into());
    }
    let branches = git(
        &["-C", path, "for-each-ref", "--format=%(refname)", "--contains", "HEAD", "refs/remotes/"],
        false,
    )
    .map_err(|_| "could not inspect its remote branches".to_owned())?;
    if branches.trim().is_empty() {
        return Err("has commits not on a remote branch".into());
    }
    let ignored = git(
        &[
            "-C",
            path,
            "ls-files",
            "--others",
            "--ignored",
            "--directory",
            "--exclude-standard",
            "-z",
        ],
        false,
    )
    .map_err(|_| "could not inspect its ignored files".to_owned())?;
    if !ignored.is_empty() {
        let commit = format!("{target}^{{commit}}");
        if git(&["-C", path, "cat-file", "-e", &commit], false).is_err() && allow_fetch {
            fetch_target(git, path, target)?;
        }
        let added = git(
            &[
                "-C",
                path,
                "diff",
                "--no-renames",
                "--name-only",
                "--diff-filter=A",
                "-z",
                "HEAD",
                target,
                "--",
            ],
            false,
        )
        .map_err(|_| {
            "has ignored files and the target commit is not available to check them".to_owned()
        })?;
        for ignored_path in ignored.split('\0').filter(|item| !item.is_empty()) {
            if ignored_path.contains('\u{fffd}') {
                return Err("could not safely compare ignored paths".into());
            }
            let ignored_path = ignored_path.trim_end_matches('/').to_lowercase();
            for added_path in added.split('\0').filter(|item| !item.is_empty()) {
                if added_path.contains('\u{fffd}') {
                    return Err("could not safely compare incoming paths".into());
                }
                let added_path = added_path.to_lowercase();
                if ignored_path == added_path
                    || ignored_path.starts_with(&format!("{added_path}/"))
                    || added_path.starts_with(&format!("{ignored_path}/"))
                {
                    return Err("has ignored files that could be overwritten".into());
                }
            }
        }
    }
    Ok(())
}

fn update(git: &Git<'_>, parent: &str, link: &Link, no_fetch: bool) -> Result<(), String> {
    let mut args = vec![
        "-c",
        "submodule.recurse=false",
        "-c",
        "fetch.recurseSubmodules=false",
        "--literal-pathspecs",
        "-C",
        parent,
        "submodule",
        "update",
        "--checkout",
    ];
    if no_fetch {
        args.push("--no-fetch");
    }
    args.extend(["--", &link.path]);
    git(&args, !no_fetch)
        .map(|_| ())
        .map_err(|_| "could not update; check its connection and permissions".to_owned())
}

fn snapshot_at(
    git: &Git<'_>,
    parent: &str,
    recorded: &mut HashMap<String, Before>,
) -> Result<(), String> {
    for link in links(git, parent)? {
        let path = child(parent, &link.path);
        let head =
            head(git, parent, &link).map_err(|error| format!("Submodule {path}: {error}"))?;
        let initialized = head.is_some();
        recorded.insert(path.clone(), Before { recorded: link.target, head });
        if initialized {
            snapshot_at(git, &path, recorded)?;
        }
    }
    Ok(())
}

/// Record each initialized checkout's indexed submodules before pulling.
pub(super) fn snapshot(git: &Git<'_>) -> Result<HashMap<String, Before>, String> {
    let mut recorded = HashMap::new();
    snapshot_at(git, ".", &mut recorded)?;
    Ok(recorded)
}

fn sync_at(
    git: &Git<'_>,
    parent: &str,
    before: &HashMap<String, Before>,
    warnings: &mut Vec<String>,
) {
    let entries = match links(git, parent) {
        Ok(entries) => entries,
        Err(error) => {
            warnings.push(format!("Could not inspect submodules in {parent}: {error}"));
            return;
        }
    };
    for link in entries {
        let path = child(parent, &link.path);
        let current = match head(git, parent, &link) {
            Ok(Some(head)) => head,
            Ok(None) => continue,
            Err(error) => {
                warnings.push(format!("Submodule {path}: {error}"));
                continue;
            }
        };
        if current != link.target {
            let previous = before.get(&path);
            let matched_before = previous.is_some_and(|previous| {
                previous.recorded == current && previous.head.as_deref() == Some(current.as_str())
            });
            if !matched_before {
                let commit = format!("{}^{{commit}}", link.target);
                let available = git(&["-C", &path, "cat-file", "-e", &commit], false)
                    .map(|_| ())
                    .or_else(|_| fetch_target(git, &path, &link.target));
                if let Err(error) = available {
                    warnings.push(format!("Submodule {path}: {error}"));
                    continue;
                }
                if git(&["-C", &path, "merge-base", "--is-ancestor", &current, &link.target], false)
                    .is_err()
                {
                    if previous.map(|previous| &previous.recorded) != Some(&link.target) {
                        warnings.push(format!(
                            "Submodule {path} stays at {}, which is not the recorded commit",
                            &current[..current.len().min(7)]
                        ));
                    }
                    continue;
                }
            }
            if let Err(error) = safe_to_move(git, &path, &link.target, true)
                .and_then(|()| update(git, parent, &link, false))
            {
                warnings.push(format!("Submodule {path}: {error}"));
                continue;
            }
        }
        sync_at(git, &path, before, warnings);
    }
}

/// Synchronize initialized submodules, keeping unsafe ones untouched.
pub(super) fn sync(
    git: &Git<'_>,
    before: Result<HashMap<String, Before>, String>,
) -> Option<String> {
    let mut warnings = Vec::new();
    match before {
        Ok(before) => sync_at(git, ".", &before, &mut warnings),
        Err(error) => {
            warnings.push(format!("Could not inspect submodules before pulling: {error}"))
        }
    }
    if warnings.is_empty() {
        None
    } else {
        Some(format!("Pull succeeded. {}", warnings.join("; ")))
    }
}

fn plan_repair(
    git: &Git<'_>,
    parent: &str,
    planned: &mut Vec<(String, Link)>,
    allow_fetch: bool,
) -> Result<(), String> {
    let status = git(
        &[
            "-C",
            parent,
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=normal",
            "--ignore-submodules=none",
        ],
        false,
    )
    .map_err(|_| format!("Skipped: could not check changes in {parent}."))?;
    let mut changed = Vec::new();
    let mut names = Vec::new();
    let mut other = false;
    let mut parent_dirty = false;
    for entry in status.split('\0').filter(|entry| !entry.is_empty()) {
        if entry.starts_with("2 ") || entry.starts_with("u ") {
            let count = if entry.starts_with("2 ") { 10 } else { 11 };
            let fields: Vec<&str> = entry.splitn(count, ' ').collect();
            if fields.len() == count && fields[2].starts_with('S') {
                names.push(child(parent, fields[count - 1]));
            } else {
                parent_dirty = true;
            }
            other = true;
            continue;
        }
        let fields: Vec<&str> = entry.splitn(9, ' ').collect();
        if fields.len() != 9 || fields[0] != "1" {
            other = true;
            parent_dirty = true;
            continue;
        }
        if fields[2].starts_with('S') {
            names.push(child(parent, fields[8]));
        } else {
            parent_dirty = true;
        }
        if fields[1] != ".M" || (fields[2] != "SC.." && fields[2] != "S.M.") {
            other = true;
        } else {
            changed.push((fields[8].to_owned(), fields[7].to_owned(), fields[2] == "S.M."));
        }
    }
    if parent_dirty && parent != "." {
        names.push(parent.to_owned());
    }
    let reason = || {
        if names.is_empty() {
            "Skipped: uncommitted changes in the working tree.".to_owned()
        } else {
            format!("Skipped: uncommitted changes in submodule(s): {}.", names.join(", "))
        }
    };
    if other || changed.is_empty() {
        return Err(reason());
    }
    let entries = links(git, parent).map_err(|error| format!("{} {error}", reason()))?;
    for (path, target, nested) in changed {
        let Some(link) = entries.iter().find(|link| link.path == path && link.target == target)
        else {
            return Err(reason());
        };
        let full_path = child(parent, &path);
        let current = head(git, parent, link).map_err(|error| format!("{} {error}", reason()))?;
        if nested {
            if current.as_deref() != Some(target.as_str()) {
                return Err(reason());
            }
            plan_repair(git, &full_path, planned, allow_fetch)?;
        } else {
            if current.is_none() {
                return Err(reason());
            }
            safe_to_move(git, &full_path, &target, allow_fetch)
                .map_err(|error| format!("{} {full_path}: {error}", reason()))?;
            let commit = format!("{target}^{{commit}}");
            if git(&["-C", &full_path, "cat-file", "-e", &commit], false).is_err() && allow_fetch {
                fetch_target(git, &full_path, &target)
                    .map_err(|error| format!("{} {full_path}: {error}", reason()))?;
            }
            git(&["-C", &full_path, "merge-base", "--is-ancestor", "HEAD", &target], false)
                .map_err(|_| {
                    format!(
                        "{} {full_path}: current commit is not an ancestor of the recorded commit",
                        reason()
                    )
                })?;
            planned.push((parent.to_owned(), Link { path, target }));
        }
    }
    Ok(())
}

/// Repair only when every difference is a clean, behind submodule.
/// An error is a reason to retain the dirty skip.
pub(super) fn repair(git: &Git<'_>, allow_fetch: bool) -> Result<(), String> {
    let mut planned = Vec::new();
    plan_repair(git, ".", &mut planned, allow_fetch)?;
    for (parent, link) in planned {
        let path = child(&parent, &link.path);
        safe_to_move(git, &path, &link.target, false)
            .map_err(|error| format!("Skipped: submodule {path}: {error}"))?;
        update(git, &parent, &link, true)
            .map_err(|error| format!("Skipped: submodule {path}: {error}"))?;
    }
    Ok(())
}
