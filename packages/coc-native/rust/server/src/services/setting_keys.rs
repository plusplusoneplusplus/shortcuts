//! `SettingService` keys kept outside the config and preference files:
//! integration credentials (`providers.json`), the browser tool's "Always
//! allow" sites, account rules and bindings, and a repo's custom instruction
//! files. Each is read only when named and written like any other key; a
//! removed key clears it. Was coc's `server/rpc/setting-keys.ts`.
//!
//! The account keys need the `accounts` store; without it they are Node's, and
//! an update that names one is declined before anything is written.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use coc_api::v1::{AccountBindingScope, SettingScope, SettingScopeKind};
use coc_native_core::forge_skills::discovery::INSTRUCTION_DIR;
use coc_native_core::llm_tools::browser_sites;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use coc_native_core::settings_files::write_atomic;
use coc_native_core::shared_helpers;
use serde_json::json;

use super::settings::{invalid, value_of, Context, Values};
use super::{failed, Answer, Code, ConnectError};
use crate::accounts::Service as Accounts;
use crate::prompt_completion::PromptCompletion;

const PROVIDERS_FILE: &str = "providers.json";
const BINDINGS: &str = "accounts.bindings.";

/// Where one key is kept.
#[derive(Clone, Copy, PartialEq)]
enum Key<'a> {
    PromptAutocompleteStatus,
    AdoOrgUrl,
    /// Write-only.
    Tavily,
    /// Read-only.
    HasTavily,
    ApprovedSites,
    AccountRules,
    /// The account a repo or project uses on a host.
    AccountBinding(&'a str),
    /// A file in the repo's instruction folder.
    Instructions(&'static str),
}

fn named(key: &str) -> Option<Key<'_>> {
    Some(match key {
        "promptAutocomplete.status" => Key::PromptAutocompleteStatus,
        "integrations.adoOrgUrl" => Key::AdoOrgUrl,
        "integrations.tavilyApiKey" => Key::Tavily,
        "integrations.hasTavilyApiKey" => Key::HasTavily,
        "browser.approvedSites" => Key::ApprovedSites,
        "accounts.rules" => Key::AccountRules,
        "instructions.base" => Key::Instructions("instructions.md"),
        "instructions.ask" => Key::Instructions("instructions-ask.md"),
        "instructions.autopilot" => Key::Instructions("instructions-autopilot.md"),
        _ => Key::AccountBinding(key.strip_prefix(BINDINGS)?),
    })
}

/// `key`, if it is one of these at this scope.
fn find<'a>(scope: &SettingScope, key: &'a str) -> Option<Key<'a>> {
    named(key).filter(|key| match key {
        Key::Instructions(_) => scope.kind() == SettingScopeKind::Workspace,
        Key::AccountBinding(_) => {
            matches!(scope.kind(), SettingScopeKind::Workspace | SettingScopeKind::Project)
        }
        _ => scope.kind() == SettingScopeKind::Server,
    })
}

#[derive(Clone)]
pub struct SettingKeys {
    /// The account settings, while this process owns them.
    accounts: Option<Accounts>,
    completion: Option<PromptCompletion>,
}

impl SettingKeys {
    pub fn new(accounts: Option<Accounts>) -> Self {
        SettingKeys { accounts, completion: None }
    }

    pub fn with_completion(mut self, completion: Option<PromptCompletion>) -> Self {
        self.completion = completion;
        self
    }

    /// Whether `key` is one of these at this scope.
    pub fn has(scope: Option<&SettingScope>, key: &str) -> bool {
        scope.is_some_and(|scope| find(scope, key).is_some())
    }

    /// Whether `key` is a file in the repo's folder.
    pub fn is_instructions(key: &str) -> bool {
        matches!(named(key), Some(Key::Instructions(_)))
    }

    /// The named keys' values, leaving out unset and write-only ones.
    pub async fn read(
        &self,
        context: &Context,
        scope: Option<&SettingScope>,
        keys: &[String],
    ) -> Result<Values, Answer> {
        let mut values = Values::new();
        let Some(scope) = scope.filter(|_| !keys.is_empty()) else { return Ok(values) };
        check_scope(scope)?;
        for name in keys {
            let Some(key) = find(scope, name) else { continue };
            let value = match key {
                Key::PromptAutocompleteStatus => {
                    let completion = self.completion.as_ref().ok_or(Answer::Decline)?;
                    Some(completion.served_status().await?.ok_or(Answer::Decline)?)
                }
                Key::AdoOrgUrl => {
                    let url = providers(&context.data_dir).prop("ado").prop("orgUrl");
                    Some(if url.is_nullish() { Js::str("") } else { url })
                }
                Key::Tavily => None,
                Key::HasTavily => {
                    let key = providers(&context.data_dir).prop("tavily").prop("apiKey");
                    Some(key.truthy().into())
                }
                Key::ApprovedSites => Some(browser_sites::list(&sites_args(context, Js::Undef))),
                Key::AccountRules => {
                    let rules = self.accounts()?.listing().await?.rules;
                    let rule = |rule: coc_api::v1::AccountRule| {
                        let (pattern, login) = (Js::Str(rule.pattern), Js::Str(rule.login));
                        Js::obj(vec![("pattern", pattern), ("login", login)])
                    };
                    Some(Js::Arr(rules.into_iter().map(rule).collect()))
                }
                Key::AccountBinding(host) => {
                    let bindings = self.accounts()?.listing().await?.bindings;
                    let bound = bindings.into_iter().find(|binding| {
                        binding.scope() == binding_scope(scope)
                            && binding.key == scope.id
                            && binding.host == host
                    });
                    bound.map(|binding| Js::Str(binding.login))
                }
                Key::Instructions(file) => {
                    let bytes = std::fs::read(instruction_dir(context, scope)?.join(file)).ok();
                    bytes.map(|bytes| Js::Str(String::from_utf8_lossy(&bytes).into_owned()))
                }
            };
            values.extend(value.map(|value| (name.clone(), value_of(&value))));
        }
        Ok(values)
    }

    /// Writes (or, for `None`, clears) these keys in order.
    pub async fn write(
        &self,
        context: &Context,
        scope: Option<&SettingScope>,
        changes: &[(String, Option<Js>)],
    ) -> Result<(), Answer> {
        let Some(scope) = scope else { return Ok(()) };
        check_scope(scope)?;
        let found: Vec<_> = changes
            .iter()
            .filter_map(|(name, value)| Some((name.as_str(), find(scope, name)?, value.as_ref())))
            .collect();
        let read_only: Vec<&str> = found
            .iter()
            .filter(|(_, key, _)| matches!(key, Key::HasTavily | Key::PromptAutocompleteStatus))
            .map(|(name, ..)| *name)
            .collect();
        if !read_only.is_empty() {
            return Err(invalid(format!("read-only settings: {}", read_only.join(", "))));
        }
        if found.iter().any(|(_, key, _)| is_account_key(*key)) {
            // Declines here, before the first write, when Node has to answer.
            self.accounts()?.listing().await?;
        }
        for (name, key, value) in found {
            self.write_one(context, scope, name, key, value).await?;
        }
        Ok(())
    }

    async fn write_one(
        &self,
        context: &Context,
        scope: &SettingScope,
        name: &str,
        key: Key<'_>,
        value: Option<&Js>,
    ) -> Result<(), Answer> {
        match key {
            Key::AdoOrgUrl => save_provider(context, "ado", "orgUrl", name, value),
            Key::Tavily => save_provider(context, "tavily", "apiKey", name, value),
            Key::HasTavily | Key::PromptAutocompleteStatus => Ok(()),
            Key::ApprovedSites => {
                let sites = match value {
                    None => Js::Undef,
                    Some(Js::Arr(entries)) => {
                        Js::Arr(entries.iter().map(approved_site).collect::<Result<_, _>>()?)
                    }
                    Some(_) => return Err(not_sites()),
                };
                browser_sites::replace(&sites_args(context, sites))
                    .map(|_| ())
                    .map_err(|error| failed("saving the approved sites", error.message))
            }
            Key::AccountRules => {
                let rules = match value {
                    None | Some(Js::Null) => Some(Vec::new()),
                    Some(Js::Arr(rules)) => rules.iter().map(account_rule).collect(),
                    Some(_) => None,
                };
                let rules = rules
                    .ok_or_else(|| invalid("accounts.rules must be a list of {pattern, login}"))?;
                let refused = self.accounts()?.set_rules(Js::Arr(rules)).await?;
                if refused.is_empty() {
                    return Ok(());
                }
                Err(invalid(format!("Invalid rule patterns: {}", refused.join(", "))))
            }
            Key::AccountBinding(host) => {
                let host = js_trim(host).to_lowercase();
                if host.is_empty() {
                    return Err(invalid(format!("{name}: host is required")));
                }
                let login = match value {
                    None => "",
                    Some(Js::Str(login)) => js_trim(login),
                    Some(_) => return Err(invalid(format!("{name} must be a string"))),
                };
                let login = Some(login).filter(|login| !login.is_empty());
                let (accounts, kind) = (self.accounts()?, binding_scope(scope));
                accounts.set_binding(kind, &scope.id, &host, login).await
            }
            Key::Instructions(file) => {
                let dir = instruction_dir(context, scope)?;
                let saved = match value {
                    None => match std::fs::remove_file(dir.join(file)) {
                        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
                        _ => Ok(()),
                    },
                    Some(Js::Str(text)) => std::fs::create_dir_all(&dir)
                        .and_then(|()| std::fs::write(dir.join(file), text)),
                    Some(_) => return Err(invalid(format!("{name} must be a string"))),
                };
                saved.map_err(|error| failed("saving the repo's instructions", error))
            }
        }
    }

    fn accounts(&self) -> Result<&Accounts, Answer> {
        self.accounts.as_ref().ok_or(Answer::Decline)
    }
}

fn check_scope(scope: &SettingScope) -> Result<(), Answer> {
    if scope.kind() != SettingScopeKind::Server && scope.id.is_empty() {
        return Err(invalid("scope.id is required"));
    }
    Ok(())
}

// ── Integrations ────────────────────────────────────────────────────────────

/// `providers.json`; empty when it is missing or damaged.
fn providers_file(data_dir: &str) -> Js {
    let text = std::fs::read_to_string(Path::new(data_dir).join(PROVIDERS_FILE));
    let file = text.ok().and_then(|text| Js::parse(&text));
    file.filter(|file| matches!(file, Js::Obj(_))).unwrap_or(Js::Obj(Vec::new()))
}

fn providers(data_dir: &str) -> Js {
    match providers_file(data_dir).prop("providers") {
        providers @ Js::Obj(_) => providers,
        _ => Js::Obj(Vec::new()),
    }
}

fn save_provider(
    context: &Context,
    provider: &str,
    field: &str,
    name: &str,
    value: Option<&Js>,
) -> Result<(), Answer> {
    /// Two saves at once would each drop the other's change.
    static SAVING: Mutex<()> = Mutex::new(());
    let entry = match value {
        None => None,
        Some(Js::Str(text)) if !js_trim(text).is_empty() => {
            Some(Js::obj(vec![(field, Js::str(js_trim(text)))]))
        }
        Some(_) => return Err(invalid(format!("{name} must be a non-empty string"))),
    };
    let _saving = SAVING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (mut file, mut providers) =
        (providers_file(&context.data_dir), providers(&context.data_dir));
    match entry {
        Some(entry) => providers.set(provider, entry),
        None => providers.remove(provider),
    }
    file.set("providers", providers);
    let path = Path::new(&context.data_dir).join(PROVIDERS_FILE);
    write_atomic(&path.to_string_lossy(), &file.to_pretty_json().unwrap_or_default())
        .map_err(|error| failed("saving the integrations", error))
}

// ── Browser ─────────────────────────────────────────────────────────────────

fn sites_args(context: &Context, sites: Js) -> Js {
    Js::obj(vec![("dataDir", Js::str(&context.data_dir)), ("sites", sites)])
}

fn not_sites() -> Answer {
    invalid("browser.approvedSites must be a list of strings")
}

/// A stored entry is a bare host name; a new one may be a URL.
fn approved_site(entry: &Js) -> Result<Js, Answer> {
    let Js::Str(entry) = entry else { return Err(not_sites()) };
    let scheme = entry.split_once("://").map_or("", |(scheme, _)| scheme);
    let has_scheme = scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c));
    let url = if has_scheme { entry.clone() } else { format!("https://{entry}") };
    let checked = shared_helpers::call("validateBrowserApprovalUrl", &json!([url]))
        .map_err(|error| failed("checking a site", error))?;
    match checked["site"].as_str() {
        Some(site) => Ok(Js::str(site)),
        None => {
            Err(invalid(format!("{entry}: {}", checked["error"].as_str().unwrap_or_default())))
        }
    }
}

// ── Accounts ────────────────────────────────────────────────────────────────

fn is_account_key(key: Key<'_>) -> bool {
    matches!(key, Key::AccountRules | Key::AccountBinding(_))
}

fn account_rule(rule: &Js) -> Option<Js> {
    match (rule.prop("pattern"), rule.prop("login")) {
        (pattern @ Js::Str(_), login @ Js::Str(_)) => {
            Some(Js::obj(vec![("pattern", pattern), ("login", login)]))
        }
        _ => None,
    }
}

fn binding_scope(scope: &SettingScope) -> AccountBindingScope {
    match scope.kind() {
        SettingScopeKind::Project => AccountBindingScope::Project,
        _ => AccountBindingScope::Repo,
    }
}

// ── Instructions ────────────────────────────────────────────────────────────

fn instruction_dir(context: &Context, scope: &SettingScope) -> Result<PathBuf, Answer> {
    let unknown = || ConnectError::new(Code::NotFound, format!("Unknown repo: {}", scope.id));
    let root = context.repo_root.as_ref().ok_or_else(unknown)?;
    Ok(Path::new(root).join(INSTRUCTION_DIR))
}
