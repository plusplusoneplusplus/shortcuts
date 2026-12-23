//! Replays `fixtures/skill_lists/golden.json`: what coc's TypeScript skills
//! folder answered before `skills::lists` and `skills::mirror` replaced it.
//! `generate-golden.cjs` describes the sections.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use coc_base::workspace::Host;
use coc_native_core::skills::lists::{
    global_skills, workspace_skills, MemberRepo, SkillListRequest,
};
use coc_native_core::skills::mirror::{mirror_skills, Layout, Mirrored};
use coc_native_core::skills::skills_to_json;
use serde_json::{json, Map, Value};

static GOLDEN: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("fixtures/skill_lists/golden.json")).unwrap()
});

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}"))
}

fn list(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

/// One temp folder laid out as a case's.
struct World {
    _temp: tempfile::TempDir,
    base: String,
}

impl World {
    fn new(case: &Value) -> World {
        let temp = tempfile::tempdir().unwrap();
        let real = temp.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let world = World { _temp: temp, base: real.trim_start_matches(r"\\?\").to_owned() };
        for (file, text) in case["files"].as_object().unwrap() {
            let path = world.at(file);
            if text.is_null() {
                fs::create_dir_all(&path).unwrap();
                continue;
            }
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, s(text)).unwrap();
        }
        #[cfg(unix)]
        for (file, to) in case["links"].as_object().into_iter().flatten() {
            let path = world.at(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(s(to).replace("<base>", &world.base), path).unwrap();
        }
        world
    }

    fn at(&self, path: &str) -> PathBuf {
        path.split('/').fold(PathBuf::from(&self.base), |dir, part| dir.join(part))
    }

    fn path(&self, path: &str) -> String {
        self.at(path).to_string_lossy().into_owned()
    }

    fn real(&self, v: &Value) -> String {
        s(v).replace("<base>", &self.base)
    }

    fn strings(&self, v: &Value) -> Vec<String> {
        list(v).map(|v| self.real(v)).collect()
    }

    /// Paths under the temp folder as `<base>/…`, with `/` between parts.
    fn scrub(&self, v: Value) -> Value {
        match v {
            Value::String(text) => match text.split_once(&self.base) {
                Some((before, path)) => {
                    json!(format!("{before}<base>{}", path.replace('\\', "/")))
                }
                None => Value::String(text),
            },
            Value::Array(items) => items.into_iter().map(|v| self.scrub(v)).collect(),
            Value::Object(map) => {
                Value::Object(map.into_iter().map(|(k, v)| (k, self.scrub(v))).collect())
            }
            other => other,
        }
    }

    fn tree(&self, dir: &Path, rel: &str, found: &mut Map<String, Value>) {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let name = format!("{rel}{}", entry.file_name().to_string_lossy());
            let kind = entry.file_type().unwrap();
            if kind.is_symlink() {
                let link = fs::read_link(entry.path()).unwrap();
                found.insert(name, json!({ "link": link.to_string_lossy() }));
            } else if kind.is_dir() {
                self.tree(&entry.path(), &format!("{name}/"), found);
                found.insert(format!("{name}/"), Value::Null);
            } else {
                found.insert(name, json!(fs::read_to_string(entry.path()).unwrap()));
            }
        }
    }
}

/// Windows lists folders in its own order, Unix as Node does.
fn in_folder_order(mut skills: Vec<Value>) -> Vec<Value> {
    if cfg!(windows) {
        skills.sort_by_key(|skill| skill["name"].to_string());
    }
    skills
}

fn expected(case: &Value, sorted: bool) -> Vec<Value> {
    let skills = list(&case["skills"]).cloned().collect();
    if sorted {
        skills
    } else {
        in_folder_order(skills)
    }
}

#[test]
fn mirrors_match_the_typescript() {
    for case in list(&GOLDEN["mirror"]) {
        if case["unix"] == json!(true) && !cfg!(unix) {
            continue;
        }
        let world = World::new(case);
        let layout = if case["layout"] == "commands" { Layout::Commands } else { Layout::Folders };
        let results = mirror_skills(layout, &world.path("skills"), &world.path("to")).unwrap();
        let results = results
            .into_iter()
            .map(|(name, outcome)| match outcome {
                Mirrored::Copied => json!({ "skillName": name, "status": "copied" }),
                Mirrored::Updated => json!({ "skillName": name, "status": "updated" }),
                Mirrored::Failed(error) => {
                    json!({ "skillName": name, "status": "failed", "error": error })
                }
            })
            .map(|result| world.scrub(result));
        let label = format!("{} {}", case["layout"], case["name"]);
        let sort = |mut results: Vec<Value>| {
            results.sort_by_key(|result| result["skillName"].to_string());
            results
        };
        let recorded = sort(list(&case["results"]).cloned().collect());
        assert_eq!(sort(results.collect()), recorded, "{label}");
        if !case["tree"].is_null() {
            let mut tree = Map::new();
            world.tree(&world.at("to"), "", &mut tree);
            assert_eq!(world.scrub(Value::Object(tree)), case["tree"], "{label}");
        }
    }
}

#[test]
fn workspace_lists_match_the_typescript() {
    for case in list(&GOLDEN["lists"]) {
        let world = World::new(case);
        let r = &case["request"];
        let request = SkillListRequest {
            workspace_id: s(&r["workspace"]["id"]).to_owned(),
            root_path: world.real(&r["workspace"]["rootPath"]),
            data_dir: r.get("dataDir").map(|dir| world.real(dir)),
            home_dir: world.real(&r["homeDir"]),
            members: list(&r["members"])
                .map(|m| MemberRepo {
                    workspace_id: s(&m["workspaceId"]).to_owned(),
                    name: m["name"].as_str().map(str::to_owned),
                    root_path: world.real(&m["rootPath"]),
                })
                .collect(),
            extra_folders: world.strings(&r["extraFolders"]),
            global_extra_folders: world.strings(&r["globalExtraFolders"]),
            one_drive_dirs: world.strings(&r["oneDriveDirs"]),
            workspaces: list(&r["workspaces"])
                .map(|w| (s(&w["id"]).to_owned(), world.real(&w["rootPath"])))
                .collect(),
        };
        let sorted =
            s(&case["name"]).contains("usage order") || s(&case["name"]).contains("sorts by name");
        let skills: Vec<Value> = workspace_skills(&Host::current(), &request)
            .unwrap()
            .iter()
            .map(|skill| world.scrub(serde_json::from_str(&skill.to_json()).unwrap()))
            .collect();
        let skills = if sorted { skills } else { in_folder_order(skills) };
        assert_eq!(skills, expected(case, sorted), "{}", case["name"]);
    }
}

#[test]
fn global_lists_match_the_typescript() {
    for case in list(&GOLDEN["global"]) {
        let world = World::new(case);
        let skills = skills_to_json(&global_skills(&world.path("data")));
        let skills: Vec<Value> = serde_json::from_str(&skills).unwrap();
        let sorted = matches!(s(&case["name"]), "usage" | "usage is a list");
        let skills = if sorted { skills } else { in_folder_order(skills) };
        assert_eq!(skills, expected(case, sorted), "{}", case["name"]);
    }
}
