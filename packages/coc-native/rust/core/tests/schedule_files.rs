//! Changing schedule files by name (`schedules::store_service`) and reading
//! them back (`schedules::files`).

use std::fs;
use std::path::Path;

use coc_native_core::js_yaml_load;
use coc_native_core::schedules::files::load_user;
use coc_native_core::schedules::store_service::{call, RepoSchedules, OPS};
use coc_native_core::transcripts::json::Json;

const NOW: f64 = 1_760_000_000_000.0;

struct Place {
    _dir: tempfile::TempDir,
    data: String,
    root: String,
}

impl Place {
    fn new() -> Place {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data").to_string_lossy().into_owned();
        let root = dir.path().join("repo").to_string_lossy().into_owned();
        fs::create_dir_all(&root).unwrap();
        Place { _dir: dir, data, root }
    }

    /// `args` as JSON with single quotes; the place and the time are added.
    fn run(&self, op: &str, args: &str) -> Result<Json, String> {
        let Json::Obj(mut fields) = Json::parse(&args.replace('\'', "\"")).unwrap() else {
            panic!("args")
        };
        let mut add = |key: &str, value: Json| fields.push((key.to_owned(), value));
        add("repoId", Json::Str("ws".into()));
        add("rootPath", Json::Str(self.root.clone()));
        add("nowMs", Json::Num(NOW));
        call(&self.data, op, &Json::Obj(fields))
    }

    fn schedules(&self) -> RepoSchedules {
        RepoSchedules::new(Path::new(&self.data), "ws", Some(&self.root))
    }

    fn repo_file(&self, name: &str) -> std::path::PathBuf {
        Path::new(&self.root).join(".github/schedules").join(name)
    }

    fn write_repo_file(&self, name: &str, text: &str) {
        let file = self.repo_file(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    fn user_file(&self, id: &str) -> std::path::PathBuf {
        Path::new(&self.data).join("repos/ws/schedules").join(format!("{id}.yaml"))
    }
}

fn text(json: &Json, key: &str) -> String {
    json.get(key).and_then(Json::as_str).unwrap_or("(none)").to_owned()
}

const NEW: &str = "{'entry':{'name':'Daily Digest','target':'go','cron':'0 9 * * *','params':{'b':'1','a':'2'},'onFailure':'notify','status':'active','mode':'plan'}}";

#[test]
fn a_user_schedule_is_created_changed_and_removed() {
    let place = Place::new();
    let made = place.run("create", NEW).unwrap();
    let id = text(&made, "id");
    assert!(id.starts_with("sch_") && id.len() == 16, "{id}");
    assert_eq!(text(&made, "createdAt"), "2025-10-09T08:53:20.000Z");
    assert_eq!(text(&made, "mode"), "ask");
    assert_eq!(place.schedules().get(&id, NOW).unwrap().unwrap(), made);

    // Another process's change to another field is kept.
    let file = place.user_file(&id);
    let edited = fs::read_to_string(&file).unwrap().replace("target: go", "target: elsewhere");
    fs::write(&file, edited).unwrap();
    let updates =
        "'updates':[['status','paused'],['cron',null],['model','m'],['mode','autopilot']]";
    let changed = place.run("update", &format!("{{'id':'{id}',{updates}}}")).unwrap();
    assert_eq!(text(&changed, "target"), "elsewhere");
    assert_eq!(text(&changed, "status"), "paused");
    assert_eq!(text(&changed, "mode"), "autopilot");
    assert_eq!(changed.get("cron"), None);
    let cleared = place.run("update", &format!("{{'id':'{id}','updates':[['model'],['cron']]}}"));
    assert_eq!(cleared.unwrap().get("model"), None);

    let bad = place.run("update", &format!("{{'id':'{id}','updates':[['cron','nope']]}}"));
    assert_eq!(
        bad.unwrap_err(),
        "Invalid cron expression: Expected five fields (minute hour day month weekday), got 1"
    );
    let hour = place.run("update", &format!("{{'id':'{id}','updates':[['cron','0 25 * * *']]}}"));
    assert_eq!(hour.unwrap_err(), "Invalid cron expression: Hour must be 0 to 23");
    assert_eq!(place.run("update", "{'id':'sch_none','updates':[]}"), Ok(Json::Null));

    let with_api =
        place.run("setApi", &format!("{{'id':'{id}','api':{{'tokenHash':'h'}}}}")).unwrap();
    assert_eq!(text(with_api.get("api").unwrap(), "tokenHash"), "h");
    assert_eq!(place.run("setApi", &format!("{{'id':'{id}'}}")).unwrap().get("api"), None);

    assert_eq!(place.run("remove", &format!("{{'id':'{id}'}}")), Ok(Json::Bool(true)));
    assert!(!file.parent().unwrap().exists(), "the folder goes with the last schedule");
    assert_eq!(place.run("remove", &format!("{{'id':'{id}'}}")), Ok(Json::Bool(false)));
}

#[test]
fn an_id_never_names_a_file_elsewhere() {
    let place = Place::new();
    let id = text(&place.run("create", NEW).unwrap(), "id");
    let outside = Path::new(&place.data).join("repos/ws/x.yaml");
    fs::write(&outside, "id: ../x\nname: n\n").unwrap();
    for bad in ["../x", "..\\\\x", ""] {
        assert!(!matches!(place.run("remove", &format!("{{'id':'{bad}'}}")), Ok(Json::Bool(true))));
    }
    assert!(outside.exists() && place.user_file(&id).exists());
}

#[test]
fn a_repo_schedule_keeps_its_status_and_token_on_this_machine() {
    let place = Place::new();
    place.write_repo_file(
        "nightly.yaml",
        "name: Nightly\non:\n  schedule: '0 2 * * *'\ntarget: x\n",
    );
    let before = fs::read_to_string(place.repo_file("nightly.yaml")).unwrap();
    let on = place.run("update", "{'id':'repo:nightly','updates':[['status','active']]}").unwrap();
    assert_eq!((text(&on, "status"), text(&on, "source")), ("active".into(), "repo".into()));
    let api = place.run("setApi", "{'id':'repo:nightly','api':{'tokenHash':'h'}}").unwrap();
    assert!(api.get("api").is_some());
    assert_eq!(fs::read_to_string(place.repo_file("nightly.yaml")).unwrap(), before);

    let renamed =
        place.run("update", "{'id':'repo:nightly','updates':[['name','N2'],['cron',null]]}");
    let renamed = renamed.unwrap();
    assert_eq!((text(&renamed, "name"), text(&renamed, "status")), ("N2".into(), "active".into()));
    assert!(!fs::read_to_string(place.repo_file("nightly.yaml")).unwrap().contains("tokenHash"));

    assert_eq!(place.run("remove", "{'id':'repo:nightly'}"), Ok(Json::Bool(true)));
    assert_eq!(
        place.run("remove", "{'id':'repo:nightly'}").unwrap_err(),
        "Repo schedule not found"
    );
    let overrides = Path::new(&place.data).join("repos/ws/repo-schedule-overrides.json");
    assert_eq!(fs::read_to_string(overrides).unwrap(), "{}");
}

#[test]
fn a_yml_file_is_changed_in_place() {
    let place = Place::new();
    place.write_repo_file("a.yml", "name: A\ntarget: x\n");
    place.run("update", "{'id':'repo:a','updates':[['name','B']]}").unwrap();
    assert!(!place.repo_file("a.yaml").exists());
    assert_eq!(text(&place.schedules().get("repo:a", NOW).unwrap().unwrap(), "name"), "B");
}

#[test]
fn a_schedule_moves_to_the_repo_and_back() {
    let place = Place::new();
    place.write_repo_file("daily-digest.yml", "name: Taken\ntarget: x\n");
    let id = text(&place.run("create", NEW).unwrap(), "id");
    place.run("setApi", &format!("{{'id':'{id}','api':{{'tokenHash':'h'}}}}")).unwrap();
    let moved = place.run("move", &format!("{{'id':'{id}','destination':'repo'}}")).unwrap();
    assert_eq!(text(&moved, "id"), "repo:daily-digest-1");
    assert_eq!(text(&moved, "status"), "paused");
    assert_eq!(text(moved.get("api").unwrap(), "tokenHash"), "h");
    assert!(place.schedules().user_entries().unwrap().is_empty());
    let again = place.run("move", "{'id':'repo:daily-digest-1','destination':'repo'}");
    assert_eq!(again.unwrap_err(), "Schedule is already a repo schedule");

    let back = place.run("move", "{'id':'repo:daily-digest-1','destination':'user'}").unwrap();
    assert!(text(&back, "id").starts_with("sch_"));
    assert_eq!(back.get("source"), None);
    assert_eq!(text(back.get("api").unwrap(), "tokenHash"), "h");
    assert!(!place.repo_file("daily-digest-1.yaml").exists());
}

#[test]
fn changes_at_the_same_time_all_count() {
    let place = Place::new();
    let id = text(&place.run("create", NEW).unwrap(), "id");
    std::thread::scope(|scope| {
        for i in 0..16 {
            let (place, id) = (&place, &id);
            scope.spawn(move || {
                let updates = format!("{{'id':'{id}','updates':[['k{i}','v']]}}");
                place.run("update", &updates).unwrap();
            });
        }
    });
    let entry = place.schedules().get(&id, NOW).unwrap().unwrap();
    assert!((0..16).all(|i| entry.get(&format!("k{i}")).is_some()));
}

#[test]
fn files_that_are_not_schedules_are_named() {
    let place = Place::new();
    let dir = place.user_file("x").parent().unwrap().to_owned();
    fs::create_dir_all(&dir).unwrap();
    for (name, content) in [
        ("a.yaml", "id: a\nname: A\ncreatedAt: 2025-01-01T00:00:00.000Z\n"),
        ("b.yaml", "id: other\nname: B\n"),
        ("c.yaml", "id: c\nname: C\ncron: 5\n"),
        ("d.yaml", "id: d\nname: D\nevents: [{event: nope}]\n"),
        ("e.yaml", "id: [\n"),
        ("f.yaml", ""),
        ("g.txt", "id: g\nname: G\n"),
    ] {
        fs::write(dir.join(name), content).unwrap();
    }
    let loaded = load_user(&dir).unwrap();
    assert_eq!(loaded.entries.len(), 1);
    assert_eq!(text(&loaded.entries[0], "createdAt"), "2025-01-01T00:00:00.000Z");
    let names: Vec<_> =
        loaded.skipped.iter().map(|s| s.file.file_name().unwrap().to_string_lossy()).collect();
    assert_eq!(names, ["b.yaml", "c.yaml", "d.yaml", "e.yaml", "f.yaml"]);
}

#[test]
fn yaml_without_a_json_form_has_none() {
    let json = |text: &str| js_yaml_load::load(text).unwrap().unwrap().to_json();
    assert_eq!(
        json("a: &x [1, -0, .inf]\nb: *x\n").unwrap().stringify(),
        r#"{"a":[1,0,null],"b":[1,0,null]}"#
    );
    assert_eq!(json("&x [*x]\n"), None);
    assert_eq!(json("a: !!binary aGk=\n"), None);
    let mut bomb = String::from("a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n");
    for i in 1..12 {
        let uses = vec![format!("*a{}", i - 1); 10].join(", ");
        bomb.push_str(&format!("a{i}: &a{i} [{uses}]\n"));
    }
    assert_eq!(json(&bomb), None);
}

#[test]
fn an_unknown_operation_is_refused() {
    let place = Place::new();
    assert!(!OPS.contains(&"nope"));
    assert_eq!(place.run("nope", "{}").unwrap_err(), "schedules: unknown operation nope");
}

#[test]
fn a_schedule_saved_with_a_wrong_cron_can_still_be_changed_and_corrected() {
    let place = Place::new();
    let made = place.run("create", NEW).unwrap();
    let id = text(&made, "id");
    // Saved before the check existed: the file is read as it is.
    let file = place.user_file(&id);
    let wrong = fs::read_to_string(&file).unwrap().replace("0 9 * * *", "0 25 * * *");
    fs::write(&file, wrong).unwrap();
    assert_eq!(text(&place.schedules().get(&id, NOW).unwrap().unwrap(), "cron"), "0 25 * * *");

    // Renaming or pausing does not touch the cron, so it is not re-checked.
    let renamed = place
        .run(
            "update",
            &format!("{{'id':'{id}','updates':[['name','Renamed'],['status','paused']]}}"),
        )
        .unwrap();
    assert_eq!(
        (text(&renamed, "name"), text(&renamed, "cron")),
        ("Renamed".into(), "0 25 * * *".into())
    );
    // A new wrong value is refused with the reason; a right one replaces it.
    let again = place.run("update", &format!("{{'id':'{id}','updates':[['cron','0 9 31 2 *']]}}"));
    assert!(again.unwrap_err().contains("never exists"));
    let fixed = place
        .run("update", &format!("{{'id':'{id}','updates':[['cron','0 9 * * MON']]}}"))
        .unwrap();
    assert_eq!(text(&fixed, "cron"), "0 9 * * MON");

    // A repo file with a wrong cron stays loaded, and can be renamed too.
    place.write_repo_file("late.yaml", "name: Late\non:\n  schedule: '0 99 * * *'\ntarget: x\n");
    let renamed = place.run("update", "{'id':'repo:late','updates':[['name','Later']]}").unwrap();
    assert_eq!(
        (text(&renamed, "name"), text(&renamed, "cron")),
        ("Later".into(), "0 99 * * *".into())
    );
    let bad = place.run("update", "{'id':'repo:late','updates':[['cron','61 * * * *']]}");
    assert_eq!(bad.unwrap_err(), "Invalid cron expression: Minute must be 0 to 59");
}

#[test]
fn a_saved_form_the_check_refuses_is_kept_and_renamed_but_not_created_or_changed_to() {
    let place = Place::new();
    for cron in ["0/15 * * * *", "1,60 * * * *", "0 9 * * 1,8"] {
        let made = place.run("create", NEW).unwrap();
        let id = text(&made, "id");
        let file = place.user_file(&id);
        fs::write(&file, fs::read_to_string(&file).unwrap().replace("0 9 * * *", cron)).unwrap();
        assert_eq!(text(&place.schedules().get(&id, NOW).unwrap().unwrap(), "cron"), cron);
        // Unchanged, so not re-checked.
        let renamed = place
            .run(
                "update",
                &format!("{{'id':'{id}','updates':[['name','Renamed'],['cron','{cron}']]}}"),
            )
            .unwrap();
        assert_eq!(
            (text(&renamed, "name"), text(&renamed, "cron")),
            ("Renamed".into(), cron.into())
        );
        // Refused as a new schedule, and when changed to it.
        assert!(
            place
                .run("create", &NEW.replace("0 9 * * *", cron))
                .unwrap_err()
                .starts_with("Invalid cron expression: "),
            "{cron}"
        );
        let other = place.run("create", NEW).unwrap();
        let change = format!("{{'id':'{}','updates':[['cron','{cron}']]}}", text(&other, "id"));
        assert!(
            place.run("update", &change).unwrap_err().starts_with("Invalid cron expression: "),
            "{cron}"
        );
    }
}

#[test]
fn creating_with_a_wrong_cron_is_refused_with_the_reason() {
    let place = Place::new();
    for (cron, reason) in [
        ("0 25 * * *", "Hour must be 0 to 23"),
        ("0 9 * * 5-1", "goes backwards"),
        ("@daily", "@daily"),
    ] {
        let entry = NEW.replace("0 9 * * *", cron);
        let err = place.run("create", &entry).unwrap_err();
        assert!(
            err.starts_with("Invalid cron expression: ") && err.contains(reason),
            "{cron}: {err}"
        );
    }
    assert!(place.run("create", &NEW.replace("0 9 * * *", "0 9 * * mon")).is_ok());
}
