//! Saved environments: named setups that projects (`group.json`
//! `environmentId`) and sandboxes pick.
//!
//! `<dataDir>/environments.json` holds names, per-repo setup and plain
//! variables. Secret values live in `<dataDir>/environments-secrets.json`
//! (mode 0600) and only `processEnv` answers them; every other answer has
//! their names. No error quotes a value.
//!
//! A change reads, changes and writes whole files, so its caller holds the
//! project files' lock (`repo_groups::lock`).

use std::fs;
use std::io::{ErrorKind, Write};

use crate::canvas::js::utf16_len;
use crate::dreams::{iso_from_millis, now_millis};
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;
use crate::repo_files::locale_compare;
use crate::workspaces::{join, make_dir, OpError, Outcome};
use crate::{sandbox_cache, sandbox_repo_url};

const ENVIRONMENTS_FILE: &str = "environments.json";
const SECRETS_FILE: &str = "environments-secrets.json";

const MAX_NAME: usize = 80;
const MAX_SETUP_COMMAND: usize = 2000;
const MAX_COPY: usize = 50;
const MAX_VARIABLES: usize = 100;
const MAX_VARIABLE_VALUE: usize = 8192;
/// The time of a record without one.
const EPOCH: &str = "1970-01-01T00:00:00.000Z";

/// A refused change, with the HTTP status it answers.
fn refused(status: u16, message: impl Into<String>) -> OpError {
    OpError { status: Some(status), ..OpError::new("environment", message) }
}

fn bad(message: impl Into<String>) -> OpError {
    refused(400, message)
}

/// `host/owner/repo` of a repo URL; the trimmed input when it doesn't parse.
pub fn repo_key(url: &str) -> String {
    match sandbox_repo_url::parse(url) {
        Ok(parsed) => sandbox_cache::repo_key(&parsed.host, &parsed.segments),
        Err(_) => js_trim(url).to_owned(),
    }
}

// ---------------------------------------------------------------- files

/// The file's JSON, `undefined` when there is no file. A file that can't be
/// read or parsed is an error, so a change never replaces it with an empty one.
fn read_json(path: &str) -> Outcome {
    match fs::read(path) {
        Ok(bytes) => Js::parse(&String::from_utf8_lossy(&bytes))
            .ok_or_else(|| OpError::new("error", format!("{path} is not valid JSON"))),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Js::Undef),
        Err(e) => Err(OpError::fs(&e, "open", path, None)),
    }
}

/// Writes the file in one step; `private` gives it mode 0600.
fn write_json(path: &str, value: &Js, private: bool) -> Result<(), OpError> {
    let temporary = format!("{path}.{}.tmp", uuid::Uuid::new_v4().simple());
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if private {
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    }
    #[cfg(not(unix))]
    let _ = private;
    let text = value.to_pretty_json().unwrap_or_default();
    let written = options
        .open(&temporary)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .map_err(|e| OpError::fs(&e, "open", &temporary, None))
        .and_then(|()| {
            fs::rename(&temporary, path)
                .map_err(|e| OpError::fs(&e, "rename", &temporary, Some(path)))
        });
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written
}

fn object(value: Js) -> Js {
    if matches!(value, Js::Obj(_)) {
        value
    } else {
        Js::obj(vec![])
    }
}

fn read_secrets(data_dir: &str) -> Outcome {
    read_json(&join(data_dir, &[SECRETS_FILE])).map(object)
}

// ---------------------------------------------------------------- values

/// `/^[A-Za-z_][A-Za-z0-9_]{0,127}$/`.
fn is_variable_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && !name.as_bytes()[0].is_ascii_digit()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn clean_name(value: &Js) -> Result<String, OpError> {
    let Js::Str(name) = value else { return Err(bad("name is required")) };
    match js_trim(name) {
        "" => Err(bad("name is required")),
        name if utf16_len(name) > MAX_NAME => {
            Err(bad(format!("name is longer than {MAX_NAME} characters")))
        }
        name => Ok(name.to_owned()),
    }
}

/// A repo's setup; `None` when it says nothing.
fn clean_setup(value: &Js, repo: &str) -> Result<Option<Js>, OpError> {
    if !matches!(value, Js::Obj(_)) {
        return Err(bad(format!("repos['{repo}'] must be an object")));
    }
    let mut setup = Vec::new();
    match value.prop("command") {
        Js::Undef => {}
        Js::Str(command) => {
            let command = js_trim(&command);
            if utf16_len(command) > MAX_SETUP_COMMAND {
                let limit = format!("is longer than {MAX_SETUP_COMMAND} characters");
                return Err(bad(format!("repos['{repo}'].command {limit}")));
            }
            if !command.is_empty() {
                setup.push(("command", Js::str(command)));
            }
        }
        _ => return Err(bad(format!("repos['{repo}'].command must be a string"))),
    }
    let patterns = match value.prop("copy") {
        Js::Undef => Some(Vec::new()),
        Js::Arr(items) => items
            .iter()
            .map(|item| match item {
                Js::Str(pattern) => Some(js_trim(pattern).to_owned()),
                _ => None,
            })
            .collect(),
        _ => None,
    };
    let patterns: Vec<String> =
        patterns.ok_or_else(|| bad(format!("repos['{repo}'].copy must be a list of patterns")))?;
    let copy = patterns.into_iter().filter(|pattern| !pattern.is_empty()).take(MAX_COPY);
    let copy: Vec<Js> = copy.map(Js::Str).collect();
    if !copy.is_empty() {
        setup.push(("copy", Js::Arr(copy)));
    }
    Ok(if setup.is_empty() { None } else { Some(Js::obj(setup)) })
}

/// A saved record without its bad entries; `None` for what is no record.
fn normalize(raw: &Js) -> Option<Js> {
    let (id, name) = (raw.prop("id"), raw.prop("name"));
    if !matches!((raw, &id, &name), (Js::Obj(_), Js::Str(_), Js::Str(_))) {
        return None;
    }
    let mut repos = Js::obj(vec![]);
    for (key, entry) in object(raw.prop("repos")).spread_entries() {
        if let Ok(Some(setup)) = clean_setup(&entry, &key) {
            repos.set(&key, setup);
        }
    }
    let mut variables = Js::obj(vec![]);
    for (key, value) in object(raw.prop("variables")).spread_entries() {
        if is_variable_name(&key) && matches!(value, Js::Str(_)) {
            variables.set(&key, value);
        }
    }
    let mut secret_names: Vec<Js> = Vec::new();
    if let Js::Arr(names) = raw.prop("secretNames") {
        for name in names {
            let valid = matches!(&name, Js::Str(text) if is_variable_name(text));
            if valid && !secret_names.contains(&name) {
                secret_names.push(name);
            }
        }
    }
    let time = |key: &str| match raw.prop(key) {
        Js::Str(at) => Js::Str(at),
        _ => Js::str(EPOCH),
    };
    Some(Js::obj(vec![
        ("id", id),
        ("name", name),
        ("repos", repos),
        ("variables", variables),
        ("secretNames", Js::Arr(secret_names)),
        ("createdAt", time("createdAt")),
        ("updatedAt", time("updatedAt")),
    ]))
}

/// Changes what `update` names; null removes a repo, variable or secret.
fn apply(record: &mut Js, secrets: &mut Js, update: &Js) -> Result<(), OpError> {
    if let Some(name) = update.get("name") {
        record.set("name", Js::Str(clean_name(name)?));
    }
    let mut repos = record.prop("repos");
    for (url, entry) in update.prop("repos").spread_entries() {
        let setup = if entry == Js::Null { None } else { clean_setup(&entry, &url)? };
        match setup {
            Some(setup) => repos.set(&repo_key(&url), setup),
            None => repos.remove(&repo_key(&url)),
        }
    }
    record.set("repos", repos);

    let mut variables = record.prop("variables");
    set_values(&mut variables, &update.prop("variables"), "Variable")?;
    let id = record.prop("id").js_string();
    let changes = update.prop("secrets");
    if !changes.spread_entries().is_empty() {
        let mut values = object(secrets.prop(&id));
        set_values(&mut values, &changes, "Secret")?;
        let mut names: Vec<String> =
            values.spread_entries().into_iter().map(|(name, _)| name).collect();
        names.sort();
        if names.is_empty() {
            secrets.remove(&id);
        } else {
            secrets.set(&id, values);
        }
        record.set("secretNames", Js::Arr(names.into_iter().map(Js::Str).collect()));
    }
    let secret_count = record.prop("secretNames").spread_entries().len();
    if variables.spread_entries().len() + secret_count > MAX_VARIABLES {
        let message = format!("An environment holds at most {MAX_VARIABLES} variables and secrets");
        return Err(bad(message));
    }
    record.set("variables", variables);
    Ok(())
}

fn set_values(values: &mut Js, changes: &Js, what: &str) -> Result<(), OpError> {
    for (name, value) in changes.spread_entries() {
        if !is_variable_name(&name) {
            let rule = "must be letters, digits and _ and not start with a digit";
            return Err(bad(format!("{what} name '{name}' {rule}")));
        }
        match &value {
            Js::Null => values.remove(&name),
            Js::Str(text) if utf16_len(text) > MAX_VARIABLE_VALUE => {
                let message = format!("{name} is longer than {MAX_VARIABLE_VALUE} characters");
                return Err(bad(message));
            }
            Js::Str(_) => values.set(&name, value),
            _ => return Err(bad(format!("{name} must be a string"))),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- operations

/// Every environment, by name.
pub fn list(data_dir: &str) -> Result<Vec<Js>, OpError> {
    let file = read_json(&join(data_dir, &[ENVIRONMENTS_FILE]))?;
    let Js::Arr(records) = file.prop("environments") else { return Ok(Vec::new()) };
    let mut records: Vec<Js> = records.iter().filter_map(normalize).collect();
    let name = |record: &Js| record.prop("name").js_string();
    records.sort_by(|a, b| locale_compare(&name(a), &name(b)));
    Ok(records)
}

fn has_id(record: &Js, id: &str) -> bool {
    matches!(record.get("id"), Some(Js::Str(own)) if own == id)
}

pub fn get(data_dir: &str, id: &str) -> Result<Option<Js>, OpError> {
    Ok(list(data_dir)?.into_iter().find(|record| has_id(record, id)))
}

/// Runs `change` on the records and the secrets, then saves both.
fn change<T>(
    data_dir: &str,
    change: impl FnOnce(&mut Vec<Js>, &mut Js) -> Result<T, OpError>,
) -> Result<T, OpError> {
    let mut records = list(data_dir)?;
    let before = read_secrets(data_dir)?;
    let mut secrets = before.clone();
    let done = change(&mut records, &mut secrets)?;
    make_dir(data_dir)?;
    let file = Js::obj(vec![("version", Js::Num(1.0)), ("environments", Js::Arr(records))]);
    write_json(&join(data_dir, &[ENVIRONMENTS_FILE]), &file, false)?;
    if secrets != before {
        write_json(&join(data_dir, &[SECRETS_FILE]), &secrets, true)?;
    }
    Ok(done)
}

/// Refuses what [`create`] would refuse, and saves nothing.
pub fn check(input: &Js) -> Result<(), OpError> {
    let mut record = new_record(input)?;
    apply(&mut record, &mut Js::obj(vec![]), input)
}

fn new_record(input: &Js) -> Outcome {
    let name = clean_name(&input.prop("name"))?;
    let at = Js::Str(iso_from_millis(now_millis()));
    let id = uuid::Uuid::new_v4().simple().to_string();
    Ok(Js::obj(vec![
        ("id", Js::Str(format!("env_{}", &id[..12]))),
        ("name", Js::Str(name)),
        ("repos", Js::obj(vec![])),
        ("variables", Js::obj(vec![])),
        ("secretNames", Js::Arr(vec![])),
        ("createdAt", at.clone()),
        ("updatedAt", at),
    ]))
}

/// Saves a new environment and answers it. `input` is an update with a `name`.
pub fn create(data_dir: &str, input: &Js) -> Outcome {
    let mut record = new_record(input)?;
    change(data_dir, |records, secrets| {
        apply(&mut record, secrets, input)?;
        records.push(record.clone());
        Ok(record)
    })
}

/// Changes the fields `update` has (`name`, `repos`, `variables`, `secrets`)
/// and answers the environment.
pub fn update(data_dir: &str, id: &str, update: &Js) -> Outcome {
    change(data_dir, |records, secrets| {
        let record = records.iter_mut().find(|record| has_id(record, id));
        let record = record.ok_or_else(|| refused(404, "Environment not found"))?;
        apply(record, secrets, update)?;
        record.set("updatedAt", Js::Str(iso_from_millis(now_millis())));
        Ok(record.clone())
    })
}

/// Forgets the environment and its secrets; false when there is none.
pub fn remove(data_dir: &str, id: &str) -> Result<bool, OpError> {
    if get(data_dir, id)?.is_none() {
        return Ok(false);
    }
    change(data_dir, |records, secrets| {
        records.retain(|record| !has_id(record, id));
        secrets.remove(id);
        Ok(true)
    })
}

/// The variables and secret values of the environment's processes; a secret
/// wins over a variable of its name. `None` when there is no environment.
pub fn process_env(data_dir: &str, id: &str) -> Result<Option<Js>, OpError> {
    let Some(record) = get(data_dir, id)? else { return Ok(None) };
    let secrets = read_secrets(data_dir)?.prop(id);
    let mut env = record.prop("variables");
    for (_, name) in record.prop("secretNames").spread_entries() {
        let name = name.js_string();
        if let Some(Js::Str(value)) = secrets.get(&name) {
            env.set(&name, Js::str(value));
        }
    }
    Ok(Some(env))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn data_dir() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data").to_string_lossy().into_owned();
        (dir, path)
    }

    fn js(text: &str) -> Js {
        Js::parse(text).unwrap()
    }

    fn id_of(record: &Js) -> String {
        record.prop("id").js_string()
    }

    #[test]
    fn keeps_secrets_in_their_own_private_file() {
        let (_dir, data) = data_dir();
        let made = r#"{"name":" Web ","variables":{"A":"1","T":"plain"},"secrets":{"T":"s3cret"},
            "repos":{"git@github.com:Acme/App.git":{"command":" npm ci ","copy":[" .env ",""]}}}"#;
        let made = create(&data, &js(made)).unwrap();
        assert_eq!(made.prop("name"), Js::str("Web"));
        let setup = made.prop("repos").prop("github.com/acme/app");
        assert_eq!(setup.to_json(), r#"{"command":"npm ci","copy":[".env"]}"#);
        assert!(!made.to_json().contains("s3cret"));
        let read = |name: &str| fs::read_to_string(join(&data, &[name])).unwrap();
        assert!(!read(ENVIRONMENTS_FILE).contains("s3cret"));
        assert!(read(SECRETS_FILE).contains("s3cret"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(join(&data, &[SECRETS_FILE])).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let id = id_of(&made);
        let env = process_env(&data, &id).unwrap().unwrap();
        assert_eq!(env.to_json(), r#"{"A":"1","T":"s3cret"}"#);
        assert_eq!(fs::read_dir(&data).unwrap().count(), 2, "no temporary file stays");

        assert!(remove(&data, &id).unwrap());
        assert!(!remove(&data, &id).unwrap());
        assert_eq!(process_env(&data, &id).unwrap(), None);
        assert_eq!(read(SECRETS_FILE), "{}");
    }

    #[test]
    fn a_refused_change_saves_nothing_and_quotes_no_value() {
        let (_dir, data) = data_dir();
        let id = id_of(&create(&data, &js(r#"{"name":"E","variables":{"A":"1"}}"#)).unwrap());
        let before = fs::read_to_string(join(&data, &[ENVIRONMENTS_FILE])).unwrap();
        let long = "v".repeat(MAX_VARIABLE_VALUE + 1);
        let many: Vec<_> = (0..MAX_VARIABLES).map(|n| format!(r#""V{n}":"x""#)).collect();
        for (change, message) in [
            (r#"{"name":" "}"#.to_owned(), "name is required"),
            (format!(r#"{{"name":"{}"}}"#, "é".repeat(81)), "name is longer than 80 characters"),
            (r#"{"variables":{"1A":"x"}}"#.to_owned(), "Variable name '1A' must be letters"),
            (format!(r#"{{"secrets":{{"S":"{long}"}}}}"#), "S is longer than 8192 characters"),
            (format!(r#"{{"secrets":{{{}}}}}"#, many.join(",")), "An environment holds at most"),
            (r#"{"repos":{"r":{"command":1}}}"#.to_owned(), "repos['r'].command must be a string"),
        ] {
            let error = update(&data, &id, &js(&change)).unwrap_err();
            assert!(error.message.starts_with(message), "{}", error.message);
            assert_eq!(error.status, Some(400));
            assert!(!error.message.contains("vvvv"));
        }
        assert_eq!(update(&data, "env_none", &js("{}")).unwrap_err().status, Some(404));
        assert_eq!(fs::read_to_string(join(&data, &[ENVIRONMENTS_FILE])).unwrap(), before);
        assert!(!std::path::Path::new(&join(&data, &[SECRETS_FILE])).exists());
    }

    #[test]
    fn a_damaged_file_is_an_error_and_stays() {
        let (_dir, data) = data_dir();
        assert_eq!(list(&data).unwrap(), []);
        let id = id_of(&create(&data, &js(r#"{"name":"E","secrets":{"S":"x"}}"#)).unwrap());
        let secrets = join(&data, &[SECRETS_FILE]);
        fs::write(&secrets, "{ s3cret").unwrap();
        let error = update(&data, &id, &js(r#"{"secrets":{"T":"y"}}"#)).unwrap_err();
        assert!(error.message.ends_with("is not valid JSON"), "{}", error.message);
        assert!(process_env(&data, &id).is_err());
        assert_eq!(fs::read_to_string(&secrets).unwrap(), "{ s3cret");
        fs::write(join(&data, &[ENVIRONMENTS_FILE]), "").unwrap();
        assert!(list(&data).is_err());
        assert!(create(&data, &js(r#"{"name":"F"}"#)).is_err());
    }

    #[test]
    fn bad_saved_entries_are_left_out_and_records_come_by_name() {
        let (_dir, data) = data_dir();
        make_dir(&data).unwrap();
        let file = r#"{"environments":[1,{"id":"x"},{"id":"b","name":"b","repos":{"r":{"copy":[1]},
            "s":{"command":"c"}},"variables":{"A":1,"B":"2","1":"x"},"secretNames":["S","S",2]},
            {"id":"a","name":"A"}]}"#;
        fs::write(join(&data, &[ENVIRONMENTS_FILE]), file).unwrap();
        let records = list(&data).unwrap();
        assert_eq!(records.iter().map(id_of).collect::<Vec<_>>(), ["a", "b"]);
        let kept = r#"{"id":"b","name":"b","repos":{"s":{"command":"c"}},"variables":{"B":"2"},"secretNames":["S"],"createdAt":"1970-01-01T00:00:00.000Z","updatedAt":"1970-01-01T00:00:00.000Z"}"#;
        assert_eq!(records[1].to_json(), kept);
    }
}
