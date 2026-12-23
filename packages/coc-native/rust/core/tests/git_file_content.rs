//! Replays `fixtures/git_file_content/golden.json` — what coc's TypeScript
//! working-tree, commit, branch-range and pull-request file content answered —
//! against `git_file_content`. The scripted repositories of `scenarios.cjs`
//! are rebuilt the same way (fixed author, committer and dates, so every hash
//! matches) and read through `execGitAsync`'s host route. Git's own error
//! words are compared only up to ` failed: `, since they differ between git
//! versions. Pull requests answered by the provider replay the provider result
//! builder with the recorded bytes.

use std::path::Path;
use std::process::Command;

use base64::Engine;
use coc_base::workspace::Host;
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::forge_git::transport::{ProcessSpawner, Route};
use coc_native_core::git_file_content::{
    build_provider_content, build_working_tree_content, load_changed_file_content,
    resolve_branch_range_refs, resolve_commit_file_refs, resolve_working_tree_sources,
    snapshot_matches_working_copy, ChangeSource, ContentError, FileContent, Stage,
};
use coc_native_core::language_servers::runtimes::npath::NodePath;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/git_file_content/golden.json")).unwrap()
}

fn bytes_of(spec: &Value) -> Vec<u8> {
    if let Some(text) = spec.as_str() {
        return text.as_bytes().to_vec();
    }
    if let Some(b64) = spec["b64"].as_str() {
        return base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
    }
    let byte = spec["repeat"].as_str().unwrap().as_bytes()[0];
    vec![byte; spec["count"].as_u64().unwrap() as usize]
}

/// `scenarios.cjs`'s `scrub`: the temp root as `<ROOT>` (forward slashes
/// after it), long strings as `sha256:<hex>:<UTF-16 length>`.
fn scrub(value: Value, root: &str) -> Value {
    match value {
        Value::String(text) if text.encode_utf16().count() > 4096 => {
            let digest = Sha256::digest(text.as_bytes());
            let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
            Value::String(format!("sha256:{hex}:{}", text.encode_utf16().count()))
        }
        Value::String(text) if text.contains(root) => {
            let replaced = text.replace(root, "<ROOT>");
            let mut out = String::new();
            let mut rest = replaced.as_str();
            while let Some(at) = rest.find("<ROOT>") {
                out.push_str(&rest[..at]);
                let tail = &rest[at..];
                let end = tail
                    .find(|c: char| c.is_whitespace() || c == '\'' || c == '"')
                    .unwrap_or(tail.len());
                out.push_str(&tail[..end].replace('\\', "/"));
                rest = &tail[end..];
            }
            out.push_str(rest);
            Value::String(out)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(|v| scrub(v, root)).collect()),
        Value::Object(map) => {
            Value::Object(map.into_iter().map(|(k, v)| (k, scrub(v, root))).collect::<Map<_, _>>())
        }
        other => other,
    }
}

/// Git's own words differ between versions: compare up to ` failed: `.
fn loose(message: &str) -> String {
    message.find(" failed: ").map_or(message.to_owned(), |i| message[..i].to_owned())
}

fn content_json(content: &FileContent) -> Value {
    serde_json::from_str(&content.to_json().stringify()).unwrap()
}

fn outcome(result: Result<Value, ContentError>, root: &str) -> Value {
    match result {
        Ok(value) => json!({ "result": scrub(value, root) }),
        Err(ContentError::BadRequest(message)) => json!({ "badRequest": message }),
        Err(ContentError::NotFound(resource)) => json!({ "notFound": resource }),
        Err(ContentError::Failed(message)) => {
            json!({ "error": loose(scrub(json!(message), root).as_str().unwrap()) })
        }
    }
}

fn expected(case: &Value) -> Value {
    for key in ["badRequest", "notFound", "prError"] {
        if case.get(key).is_some() {
            return json!({ key: case[key] });
        }
    }
    if let Some(message) = case["error"].as_str() {
        return json!({ "error": loose(message) });
    }
    json!({ "result": case["result"] })
}

fn canonical(path: &Path) -> String {
    let path = path.canonicalize().unwrap().to_string_lossy().into_owned();
    path.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(path)
}

struct Repo {
    root: String,
    none: std::path::PathBuf,
}

impl Repo {
    fn run(&self, args: &[String], date: Option<String>) -> String {
        let mut cmd = Command::new("git");
        cmd.args(args)
            .current_dir(&self.root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", &self.none);
        if let Some(date) = date {
            cmd.env("GIT_AUTHOR_DATE", &date).env("GIT_COMMITTER_DATE", &date);
        }
        let out = cmd.output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout)
            .unwrap()
            .trim_end_matches('\n')
            .trim_end_matches('\r')
            .to_owned()
    }

    fn git(&self, args: &[&str]) -> String {
        self.run(&args.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>(), None)
    }

    /// Replace `@rev:<rev>@` and `@blob:<file>@` tokens.
    fn substitute(&self, arg: &str) -> String {
        let mut out = arg.to_owned();
        for (token, command) in [("@rev:", "rev-parse"), ("@blob:", "hash-object")] {
            while let Some(start) = out.find(token) {
                let rest = &out[start + token.len()..];
                let end = rest.find('@').unwrap();
                let name = rest[..end].to_owned();
                let value = if command == "rev-parse" {
                    self.git(&["rev-parse", &name])
                } else {
                    self.git(&["hash-object", "-w", &name])
                };
                out = format!("{}{}{}", &out[..start], value, &rest[end + 1..]);
            }
        }
        out
    }
}

fn build(root: &str, scenario: &Value, base_time: i64) -> Repo {
    let repo = Repo {
        root: root.to_owned(),
        none: Path::new(root).parent().unwrap().join("gitconfig-none"),
    };
    if scenario["noRepo"].as_bool() != Some(true) {
        repo.git(&["init", "-q", "-b", "main"]);
        for (k, v) in [
            ("core.autocrlf", "false"),
            ("user.name", "Dev Tester"),
            ("user.email", "dev@example.com"),
            ("commit.gpgsign", "false"),
        ] {
            repo.git(&["config", k, v]);
        }
    }
    let mut n = 0;
    let mut dated = || {
        let date = format!("{} +0200", base_time + n * 3600);
        n += 1;
        Some(date)
    };
    for step in scenario["steps"].as_array().unwrap() {
        if let Some(file) = step["write"].as_str() {
            let path = Path::new(root).join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, bytes_of(&step["content"])).unwrap();
        } else if let Some(file) = step["rm"].as_str() {
            std::fs::remove_file(Path::new(root).join(file)).unwrap();
        } else if let Some(args) = step["git"].as_array() {
            let args: Vec<String> =
                args.iter().map(|a| repo.substitute(a.as_str().unwrap())).collect();
            repo.run(&args, dated());
        } else if let Some(message) = step["commit"].as_str() {
            repo.git(&["add", "-A"]);
            repo.run(&["commit".into(), "-q".into(), "-m".into(), message.into()], dated());
        } else if let Some(message) = step["commitIndex"].as_str() {
            repo.run(&["commit".into(), "-q".into(), "-m".into(), message.into()], dated());
        }
    }
    repo
}

/// `modifiedMatchesWorkingCopy` on top of a commit or range snapshot.
fn with_match(
    np: NodePath,
    root: &str,
    file_path: &str,
    content: FileContent,
) -> Result<Value, ContentError> {
    let head = (!content.binary && !content.too_large && content.head.exists)
        .then_some(content.head.content.as_str());
    let matches = snapshot_matches_working_copy(np, root, file_path, head)?;
    let mut value = content_json(&content);
    value["modifiedMatchesWorkingCopy"] = json!(matches);
    Ok(value)
}

#[test]
fn scenarios_match() {
    let g = golden();
    let base_time = g["baseTime"].as_i64().unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let np = NodePath::new(cfg!(windows), "");
    for scenario in g["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let dir = tmp.path().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        let root = canonical(&dir);
        let repo = build(&root, scenario, base_time);
        let git = RepoGit::new(root.clone(), Route::Host, &ProcessSpawner, None, Host::current());
        let join = |rel: &str| Path::new(&root).join(rel).to_string_lossy().into_owned();
        let request = |q: &Value| match q["abs"].as_str() {
            Some(rel) => join(rel),
            None => q["path"].as_str().unwrap().to_owned(),
        };

        for q in scenario["wt"].as_array().unwrap() {
            let rel = q["abs"].as_str().or(q["path"].as_str()).unwrap();
            let abs = join(rel);
            let base = join(q["base"].as_str().unwrap_or(rel));
            let stage = Stage::parse(q["stage"].as_str().unwrap()).unwrap();
            let got = resolve_working_tree_sources(np, &git, &root, &abs, &base, stage)
                .and_then(|sources| {
                    build_working_tree_content(np, &git, &request(q), &abs, &sources)
                })
                .map(|c| content_json(&c));
            assert_eq!(outcome(got, &root), expected(q), "{name} wt {q}");
        }

        for q in scenario["commit"].as_array().unwrap() {
            let hash = match q["hash"].as_str() {
                Some(hash) => hash.to_owned(),
                None => repo.git(&["rev-parse", q["rev"].as_str().unwrap()]),
            };
            let req = request(q);
            let got = resolve_commit_file_refs(np, &git, &root, &hash, &req).and_then(|refs| {
                let content = load_changed_file_content(
                    np,
                    &git,
                    &req,
                    &refs.file_path,
                    &refs.base_ref,
                    &refs.head_ref,
                    ChangeSource::Commit,
                )?
                .unwrap();
                with_match(np, &root, &refs.file_path, content)
            });
            assert_eq!(outcome(got, &root), expected(q), "{name} commit {q}");
        }

        for q in scenario["range"].as_array().unwrap() {
            let req = request(q);
            let got =
                resolve_branch_range_refs(np, &git, &root, q["baseRev"].as_str().unwrap(), &req)
                    .and_then(|refs| {
                        let content = load_changed_file_content(
                            np,
                            &git,
                            &req,
                            &refs.file_path,
                            &refs.base_ref,
                            &refs.head_ref,
                            ChangeSource::BranchRange,
                        )?
                        .unwrap();
                        with_match(np, &root, &refs.file_path, content)
                    });
            assert_eq!(outcome(got, &root), expected(q), "{name} range {q}");
        }

        for q in scenario["pr"].as_array().unwrap() {
            if q.get("prError").is_some() {
                continue; // the provider orchestration stays in coc
            }
            let base_sha = q["baseSha"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| repo.git(&["rev-parse", q["baseRev"].as_str().unwrap()]));
            let head_sha = q["headSha"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| repo.git(&["rev-parse", q["headRev"].as_str().unwrap()]));
            let req = request(q);
            let got = coc_native_core::git_file_content::resolve_content_path(np, &root, &req)
                .and_then(|file_path| {
                    load_changed_file_content(
                        np,
                        &git,
                        &req,
                        &file_path,
                        &base_sha,
                        &head_sha,
                        ChangeSource::PullRequest,
                    )
                });
            let provider_called = q["providerCalled"].as_bool().unwrap();
            let got = match got {
                Ok(None) => {
                    assert!(provider_called, "{name} pr {q}: local objects missing");
                    let p = &q["provider"];
                    let status = p["status"].as_str().unwrap();
                    let base = (status != "added").then(|| bytes_of(&p["base"]));
                    let head = (status != "deleted").then(|| bytes_of(&p["head"]));
                    Ok(content_json(&build_provider_content(
                        np,
                        &req,
                        &base_sha,
                        &head_sha,
                        base.as_deref(),
                        head.as_deref(),
                    )))
                }
                Ok(Some(content)) => {
                    assert!(!provider_called, "{name} pr {q}: answered locally");
                    Ok(content_json(&content))
                }
                Err(error) => Err(error),
            };
            assert_eq!(outcome(got, &root), expected(q), "{name} pr {q}");
        }
    }
}
