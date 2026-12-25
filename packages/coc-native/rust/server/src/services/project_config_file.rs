//! The text of a project settings file (`coc.v1.ProjectConfig`): reading and
//! checking one, writing one, and comparing two. Nothing here looks at this
//! server.

use std::collections::{BTreeMap, HashSet};

use coc_api::v1::project_config_run_place::Place;
use coc_api::v1::{
    ModelChoice, ProjectConfig, ProjectConfigChange, ProjectConfigEnvironment, ProjectConfigRepo,
    RepoSandboxSetup, RepoSetup,
};
use coc_native_core::canvas::js::utf16_len;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::context::{check_pin_path, parse_url};
use coc_native_core::repo_groups::values::{
    is_appearance_key, is_safe_branch_name, normalize_name, DESCRIPTION_MAX, INSTRUCTIONS_MAX,
};
use coc_native_core::repo_groups::GroupError;
use coc_native_core::saved_environments::{self, repo_key};
use coc_native_core::schedules::js_trim;

use super::environment_changes::{repo_setups, values};
use super::project_config::invalid;
use super::Answer;
use crate::json;

pub const VERSION: i32 = 1;
/// Longest setup command and most copy patterns a repo's sandbox setup keeps.
const COMMAND_MAX: usize = 2000;
const COPY_MAX: usize = 50;

pub fn write(config: &ProjectConfig) -> String {
    js(config).to_pretty_json().unwrap_or_default() + "\n"
}

fn js(message: &impl coc_api::Name) -> Js {
    Js::parse(&json::encode(message)).expect("encoded JSON")
}

/// The settings in the file `text`, checked. The error names the setting that
/// is wrong.
pub fn read(text: &str) -> Result<ProjectConfig, Answer> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let raw = Js::parse(text).ok_or_else(|| invalid("the file is not JSON"))?;
    // First: a newer file can hold settings that this version doesn't know.
    match raw.prop("version") {
        Js::Num(version) if version == f64::from(VERSION) => {}
        Js::Num(version) if version > f64::from(VERSION) => {
            let version = Js::Num(version).js_string();
            return Err(invalid(format!(
                "the file has version {version}, and this server reads version {VERSION}: \
                 update CoC here first"
            )));
        }
        _ => return Err(invalid("this is not a project settings file: it has no version")),
    }
    if let Some(field) = json::unknown_field::<ProjectConfig>(text) {
        return Err(invalid(format!("unknown setting {field}")));
    }
    let mut config: ProjectConfig = json::decode(text.as_bytes()).map_err(invalid)?;
    tidy(&mut config);
    check(&mut config).map_err(|(setting, why)| invalid(format!("{setting}: {why}")))?;
    Ok(config)
}

type Wrong = (String, String);

fn check(config: &mut ProjectConfig) -> Result<(), Wrong> {
    let wrong = |setting: &str, why: &str| Err((setting.to_owned(), why.to_owned()));
    config.name = normalize_name(&config.name).map_err(|e| ("name".to_owned(), reason(e)))?;
    for (setting, value) in [("icon", &config.icon), ("color", &config.color)] {
        if !value.is_empty() && !is_appearance_key(value) {
            return wrong(setting, "must be a short lowercase key");
        }
    }
    if utf16_len(&config.instructions) > INSTRUCTIONS_MAX {
        return wrong("instructions", &format!("longer than {INSTRUCTIONS_MAX} characters"));
    }
    let mut seen = HashSet::new();
    for (at, repo) in config.repos.iter_mut().enumerate() {
        let name = check_repo(repo)
            .map_err(|(setting, why)| (format!("repos[{at}].{setting}"), why))?;
        if !seen.insert(name) {
            return wrong(&format!("repos[{at}]"), "is in the file twice");
        }
    }
    if let Some(environment) = &config.environment {
        let input = Js::obj(vec![
            ("name", Js::str(&environment.name)),
            ("repos", repo_setups(environment.repos.clone())),
            ("variables", values(environment.variables.clone())),
            // Only the names are checked: there are no values.
            (
                "secrets",
                values(environment.secret_names.iter().map(|n| (n.clone(), String::new())).collect()),
            ),
        ]);
        saved_environments::check(&input).map_err(|e| ("environment".to_owned(), e.message))?;
    }
    match config.run_place.as_ref().map(|place| &place.place) {
        Some(None | Some(Place::LocalSandbox(false))) => {
            return wrong("runPlace", "names no place");
        }
        Some(Some(Place::Server(server))) if server.identity.is_empty() => {
            return wrong("runPlace.server", "has no identity");
        }
        _ => {}
    }
    let mut hosts = HashSet::new();
    for (at, account) in config.accounts.iter().enumerate() {
        if account.host.is_empty() || account.login.is_empty() {
            return wrong(&format!("accounts[{at}]"), "needs a host and a login");
        }
        if !hosts.insert(&account.host) {
            return wrong(&format!("accounts[{at}]"), "its host is in the file twice");
        }
    }
    Ok(())
}

fn reason(error: GroupError) -> String {
    error.to_js().prop("message").js_string()
}

/// Checks one repo and answers what tells it apart from the others.
fn check_repo(repo: &mut ProjectConfigRepo) -> Result<String, Wrong> {
    let wrong = |setting: &str, why: String| Err((setting.to_owned(), why));
    let key = match (&*repo.url, &*repo.name) {
        ("", "") => return wrong("url", "is missing (a folder has a name instead)".to_owned()),
        ("", name) => format!("folder {name}"),
        (url, "") => parse_url(url).map_err(|error| ("url".to_owned(), reason(error)))?.key,
        _ => return wrong("name", "is only for a folder, which has no url".to_owned()),
    };
    if !repo.branch.is_empty() && repo.url.is_empty() {
        return wrong("branch", "a folder has no branch".to_owned());
    }
    if !repo.branch.is_empty() && !is_safe_branch_name(&repo.branch) {
        return wrong("branch", format!("\"{}\" is not a valid branch name", repo.branch));
    }
    if utf16_len(&repo.note) > DESCRIPTION_MAX {
        return wrong("note", format!("longer than {DESCRIPTION_MAX} characters"));
    }
    let mut pins: Vec<String> = Vec::new();
    for (at, pin) in repo.pinned_files.iter().enumerate() {
        let pin =
            check_pin_path(pin).map_err(|error| (format!("pinnedFiles[{at}]"), reason(error)))?;
        if !pins.contains(&pin) {
            pins.push(pin);
        }
    }
    repo.pinned_files = pins;
    if let Some(setup) = &repo.sandbox_setup {
        if utf16_len(&setup.command) > COMMAND_MAX {
            let why = format!("longer than {COMMAND_MAX} characters");
            return wrong("sandboxSetup.command", why);
        }
        if setup.copy.len() > COPY_MAX {
            return wrong("sandboxSetup.copy", format!("holds more than {COPY_MAX} patterns"));
        }
    }
    Ok(key)
}

// ---------------------------------------------------------------- one form

/// Writes the settings the one way CoC keeps them, so that equal settings are
/// equal messages.
pub fn tidy(config: &mut ProjectConfig) {
    if js_trim(&config.instructions).is_empty() {
        config.instructions.clear();
    }
    tidy_model(&mut config.project_chat_model);
    tidy_model(&mut config.thread_model);
    config.notifications = config.notifications.filter(|set| *set != Default::default());
    for repo in &mut config.repos {
        for text in [&mut repo.url, &mut repo.name, &mut repo.branch, &mut repo.note] {
            *text = js_trim(text).to_owned();
        }
        repo.sandbox_setup = repo.sandbox_setup.take().and_then(tidy_setup);
    }
    if let Some(environment) = &mut config.environment {
        tidy_environment(environment);
    }
    for account in &mut config.accounts {
        account.host = js_trim(&account.host).to_lowercase();
        account.login = js_trim(&account.login).to_owned();
    }
    config.accounts.sort_by(|a, b| a.host.cmp(&b.host));
}

/// A choice of nothing is no choice, and automatic has no more to it.
fn tidy_model(choice: &mut Option<ModelChoice>) {
    *choice = choice.take().filter(|choice| choice.auto || !choice.provider.is_empty());
    if let Some(choice) = choice.as_mut().filter(|choice| choice.auto) {
        *choice = ModelChoice { auto: true, ..Default::default() };
    }
}

fn tidy_setup(setup: RepoSandboxSetup) -> Option<RepoSandboxSetup> {
    let command = js_trim(&setup.command).to_owned();
    let copy = trimmed(&setup.copy);
    (!command.is_empty() || !copy.is_empty()).then_some(RepoSandboxSetup { command, copy })
}

fn trimmed(patterns: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for pattern in patterns.iter().map(|pattern| js_trim(pattern)) {
        if !pattern.is_empty() && !out.iter().any(|own| own == pattern) {
            out.push(pattern.to_owned());
        }
    }
    out
}

/// Its repos by the key it is stored under; the last of two for one repo wins.
pub fn tidy_environment(environment: &mut ProjectConfigEnvironment) {
    environment.name = js_trim(&environment.name).to_owned();
    let mut repos = BTreeMap::new();
    for repo in std::mem::take(&mut environment.repos) {
        let setup = tidy_setup(RepoSandboxSetup { command: repo.command, copy: repo.copy });
        if let Some(RepoSandboxSetup { command, copy }) = setup {
            let repo_url = repo_key(&repo.repo_url);
            repos.insert(repo_url.clone(), RepoSetup { repo_url, command, copy });
        }
    }
    environment.repos = repos.into_values().collect();
    environment.secret_names.sort();
    environment.secret_names.dedup();
}

// ---------------------------------------------------------------- comparing

/// What tells a repo of the file apart: its URL, or a folder's name.
fn label(repo: &ProjectConfigRepo) -> &str {
    if repo.url.is_empty() { &repo.name } else { &repo.url }
}

/// The settings that `after` changes. Repos are only added or changed.
pub fn changes(before: &ProjectConfig, after: &ProjectConfig) -> Vec<ProjectConfigChange> {
    let text = |value: Js| value.stringify().unwrap_or_default();
    let change = |setting: &str, item: &str, before: String, after: String| {
        (before != after).then(|| ProjectConfigChange {
            setting: setting.to_owned(),
            item: item.to_owned(),
            before,
            after,
        })
    };
    let (old, new) = (js(before), js(after));
    let mut out = Vec::new();
    const PLAIN: [&str; 11] = [
        "name",
        "icon",
        "color",
        "instructions",
        "projectChatModel",
        "threadModel",
        "usageLimitAutoRetry",
        "memberChatsInRepos",
        "notifications",
        "environment",
        "runPlace",
    ];
    for setting in PLAIN {
        out.extend(change(setting, "", text(old.prop(setting)), text(new.prop(setting))));
    }
    for repo in &after.repos {
        let own = before.repos.iter().find(|own| label(own) == label(repo));
        let own = own.map_or(String::new(), |own| text(js(own)));
        out.extend(change("repos", label(repo), own, text(js(repo))));
    }
    let logins = |config: &ProjectConfig| -> BTreeMap<String, String> {
        let own = config.accounts.iter();
        own.map(|own| (own.host.clone(), text(Js::str(&own.login)))).collect()
    };
    let switches = |config: &ProjectConfig| -> BTreeMap<String, String> {
        config.plugins.iter().map(|(id, on)| (id.clone(), on.to_string())).collect()
    };
    for (setting, old, new) in [
        ("accounts", logins(before), logins(after)),
        ("plugins", switches(before), switches(after)),
    ] {
        let items: std::collections::BTreeSet<&String> = old.keys().chain(new.keys()).collect();
        let value = |of: &BTreeMap<String, String>, item| of.get(item).cloned().unwrap_or_default();
        out.extend(items.into_iter().filter_map(|item| {
            change(setting, item, value(&old, item), value(&new, item))
        }));
    }
    out
}

/// The setups of `after` that `before` does not have: they run commands, or
/// copy ignored files, in every new sandbox.
pub fn setup_commands(before: &ProjectConfig, after: &ProjectConfig) -> Vec<RepoSetup> {
    let all = |config: &ProjectConfig| -> Vec<RepoSetup> {
        let own = config.repos.iter().filter_map(|repo| {
            let RepoSandboxSetup { command, copy } = repo.sandbox_setup.clone()?;
            Some(RepoSetup { repo_url: label(repo).to_owned(), command, copy })
        });
        let environment = config.environment.iter().flat_map(|own| own.repos.clone());
        own.chain(environment).collect()
    };
    let known = all(before);
    all(after).into_iter().filter(|setup| !known.contains(setup)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refusal(text: &str) -> String {
        match read(text) {
            Err(Answer::Error(error)) => error.message,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_wrong_file_is_refused_by_the_name_of_its_setting() {
        let file = |rest: &str| format!(r#"{{ "version": 1, "name": "A"{rest} }}"#);
        for (text, why) in [
            ("nope".to_owned(), "the file is not JSON"),
            ("[]".to_owned(), "it has no version"),
            (r#"{ "name": "A" }"#.to_owned(), "it has no version"),
            (r#"{ "version": 2, "later": 1 }"#.to_owned(), "the file has version 2"),
            (r#"{ "version": 1 }"#.to_owned(), "name: Project name must not be empty"),
            (file(r#", "colour": "red""#), "unknown setting colour"),
            (file(r#", "repos": [{ "name": "x" }, { "uri": 1 }]"#), "unknown setting repos[1].uri"),
            (file(r#", "threadModel": { "tier": 1 }"#), "unknown setting threadModel.tier"),
            (file(r#", "memberChatsInRepos": "yes""#), "member_chats_in_repos"),
            (file(r#", "icon": "NOT A KEY""#), "icon: must be"),
            (file(r#", "repos": [{}]"#), "repos[0].url: is missing"),
            (file(r#", "repos": [{ "url": "https://a:b@example.com/o/r" }]"#), "repos[0].url: "),
            (file(r#", "repos": [{ "name": "x", "branch": "b" }]"#), "repos[0].branch: "),
            (
                file(r#", "repos": [{ "name": "x", "pinnedFiles": ["ok", "../up"] }]"#),
                "repos[0].pinnedFiles[1]: ",
            ),
            (
                file(
                    r#", "repos": [{ "url": "https://github.com/o/r" }, { "url": "git@github.com:O/r.git" }]"#,
                ),
                "repos[1]: is in the file twice",
            ),
            (
                file(r#", "environment": { "name": "E", "variables": { "1X": "v" } }"#),
                "environment: Variable name '1X'",
            ),
            (
                file(r#", "environment": { "name": "E", "secretNames": ["a-b"] }"#),
                "environment: Secret name 'a-b'",
            ),
            (file(r#", "runPlace": {}"#), "runPlace: names no place"),
            (file(r#", "runPlace": { "server": { "name": "x" } }"#), "runPlace.server: "),
            (file(r#", "accounts": [{ "host": "github.com" }]"#), "accounts[0]: needs"),
        ] {
            let message = refusal(&text);
            assert!(message.contains(why), "{text}: {message}");
        }
    }

    #[test]
    fn equal_settings_are_equal_files() {
        let one = read(
            r#"{ "version": 1, "name": " A ", "instructions": "  ", "notifications": {},
                 "threadModel": { "auto": true, "model": "x" },
                 "environment": { "name": "E", "repos": [
                   { "repoUrl": "https://github.com/o/r.git", "command": " make " },
                   { "repoUrl": "https://github.com/o/none" }
                 ], "secretNames": ["B", "A", "B"] } }"#,
        )
        .unwrap();
        let text = write(&one);
        assert_eq!(write(&read(&text).unwrap()), text);
        let two = Js::parse(&text).unwrap();
        assert_eq!(two.prop("instructions"), Js::Undef);
        assert_eq!(two.prop("notifications"), Js::Undef);
        assert_eq!(two.prop("threadModel").to_json(), r#"{"auto":true}"#);
        let environment = two.prop("environment").to_json();
        assert_eq!(
            environment,
            r#"{"name":"E","repos":[{"repoUrl":"github.com/o/r","command":"make"}],"secretNames":["A","B"]}"#
        );
        assert!(changes(&one, &one).is_empty() && setup_commands(&one, &one).is_empty());
    }
}
