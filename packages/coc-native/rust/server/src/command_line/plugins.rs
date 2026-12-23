//! `coc plugin`: marketplaces and plugins of CoC's own store
//! (`~/.coc/plugins`), as `packages/coc/src/commands/plugins.ts` does. The
//! store is the one ExtensionService changes, under the same file lock, and
//! GitHub is read with the connected account of each repo.

use serde_json::{json, Value};

use super::parser::Parsed;
use super::{err, out};
use crate::credentials::{AccountScope, TokenStoreScope};
use crate::services::plugin_store::Plugins;

pub fn run(command: &[&str], parsed: &Parsed) -> u8 {
    let done = Store::open().and_then(|store| store.run(command, parsed));
    match done {
        Ok(()) => 0,
        Err(error) => {
            err(&format!("Error: {error}"));
            1
        }
    }
}

struct Store {
    plugins: Plugins,
    runtime: tokio::runtime::Runtime,
}

/// `text ?? ''` of a record's field.
fn text<'a>(record: &'a Value, key: &str) -> &'a str {
    record[key].as_str().unwrap_or_default()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

/// ` <text>` when there is one.
fn after_space(text: &str) -> String {
    if text.is_empty() {
        String::new()
    } else {
        format!(" {text}")
    }
}

/// The seven characters of a commit that are shown.
fn short(sha: &str) -> String {
    sha.chars().take(7).collect()
}

fn joined(names: &Value) -> String {
    list(names).iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")
}

impl Store {
    fn open() -> Result<Self, String> {
        let data_dir = coc_base::paths::coc_data_dir(None).map_err(|error| error.to_string())?;
        let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
        let home = coc_base::paths::home_dir().unwrap_or_default();
        let token_store = TokenStoreScope::of(&data_dir).map_err(|error| error.to_string())?;
        let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
        let plugins = Plugins {
            root: text(&data_dir.join("plugins")),
            scope: AccountScope { data_dir, token_store, context: None },
            cwd: text(&cwd),
            home: text(&home),
        };
        let runtime = tokio::runtime::Runtime::new().map_err(|error| error.to_string())?;
        Ok(Self { plugins, runtime })
    }

    fn call(&self, op: &'static str, args: Value) -> Result<Value, String> {
        let answer = self.plugins.run_here(self.runtime.handle(), op, &args);
        let answer = answer.map_err(|error| error.message)?;
        serde_json::from_str(&answer.stringify()).map_err(|error| error.to_string())
    }

    fn state(&self) -> Result<Value, String> {
        let state = self.plugins.state().stringify();
        serde_json::from_str(&state).map_err(|error| error.to_string())
    }

    fn run(&self, command: &[&str], parsed: &Parsed) -> Result<(), String> {
        let named = parsed.arg(0);
        let name = named.unwrap_or_default();
        match command {
            ["marketplace", "add"] => {
                let added = self.call("addMarketplace", json!({ "spec": name }))?;
                let with = match text(&added, "fetchedWith") {
                    "" => String::new(),
                    login => format!(" using {login}"),
                };
                let plugins = list(&added["catalog"]).len();
                let name = text(&added, "name");
                out(&format!("Added marketplace {name} ({plugins} plugins){with}"));
            }
            ["marketplace", "list"] => self.list_marketplaces()?,
            ["marketplace", "refresh"] => self.refresh(named)?,
            ["marketplace", _] => {
                let force = parsed.flag("force");
                self.call("removeMarketplace", json!({ "name": name, "force": force }))?;
                out(&format!("Removed marketplace {name}"));
            }
            ["browse"] => self.browse(named)?,
            ["install"] => self.install(name)?,
            ["list"] => self.list_plugins()?,
            ["update"] => self.update(named, parsed.flag("all"))?,
            ["remove"] => {
                let delete_data = parsed.flag("delete-data");
                self.call("remove", json!({ "id": name, "deleteData": delete_data }))?;
                out(&format!("Removed {name}"));
            }
            _ => self.enable(name, command == ["enable"], parsed)?,
        }
        Ok(())
    }

    fn list_marketplaces(&self) -> Result<(), String> {
        let state = self.state()?;
        let markets = list(&state["marketplaces"]);
        if markets.is_empty() {
            out("No marketplaces added.");
        }
        for market in markets {
            let source = &market["source"];
            let from = match (text(source, "kind"), text(source, "ref")) {
                ("github", reference) => {
                    let at = if reference.is_empty() { "" } else { "#" };
                    format!("{}/{}{at}{reference}", text(source, "owner"), text(source, "repo"))
                }
                _ => text(source, "path").to_owned(),
            };
            let commit = match text(market, "sha") {
                "" => String::new(),
                sha => format!("  @{}", short(sha)),
            };
            let plugins = list(&market["catalog"]).len();
            out(&format!("{}  {from}  {plugins} plugins{commit}", text(market, "name")));
        }
        Ok(())
    }

    /// One marketplace, or every one.
    fn refresh(&self, name: Option<&str>) -> Result<(), String> {
        let names = match name.filter(|name| !name.is_empty()) {
            Some(name) => vec![name.to_owned()],
            None => {
                let state = self.state()?;
                let markets = list(&state["marketplaces"]).iter();
                markets.map(|market| text(market, "name").to_owned()).collect()
            }
        };
        for name in names {
            let market = self.call("refreshMarketplace", json!({ "name": name }))?;
            let plugins = list(&market["catalog"]).len();
            out(&format!("Refreshed {} ({plugins} plugins)", text(&market, "name")));
        }
        Ok(())
    }

    fn browse(&self, marketplace: Option<&str>) -> Result<(), String> {
        let entries = match marketplace {
            Some(name) => self.call("browse", json!({ "marketplace": name }))?,
            None => self.call("browse", json!({}))?,
        };
        if list(&entries).is_empty() {
            out("No plugins found.");
        }
        for entry in list(&entries) {
            let mut flags = Vec::new();
            if entry["installed"] == true {
                flags.push("installed");
            }
            if entry["supported"] != true {
                flags.push("not supported yet");
            }
            let mut line = format!("{}{}", text(entry, "id"), after_space(text(entry, "version")));
            if !flags.is_empty() {
                line.push_str(&format!("  [{}]", flags.join(", ")));
            }
            let description = text(entry, "description");
            if !description.is_empty() {
                line.push_str(&format!("\n    {description}"));
            }
            out(&line);
        }
        Ok(())
    }

    fn install(&self, spec: &str) -> Result<(), String> {
        let plugin = self.call("install", json!({ "spec": spec }))?;
        let (id, version) = (text(&plugin, "id"), after_space(text(&plugin, "version")));
        out(&format!("Installed {id}{version}, on for every chat"));
        let parts = &plugin["manifest"]["components"];
        let mut runs = Vec::new();
        if parts["hooks"] == true {
            runs.push("hooks".to_owned());
        }
        if !list(&parts["mcpServers"]).is_empty() {
            runs.push(format!("MCP servers ({})", joined(&parts["mcpServers"])));
        }
        if parts["lspServers"] == true {
            runs.push("language servers".to_owned());
        }
        if parts["bin"] == true {
            runs.push("bin/ executables".to_owned());
        }
        if !runs.is_empty() {
            out(&format!("  Runs on this machine: {}", runs.join(", ")));
        }
        Ok(())
    }

    fn list_plugins(&self) -> Result<(), String> {
        let state = self.state()?;
        let plugins = list(&state["plugins"]);
        if plugins.is_empty() {
            out("No plugins installed.");
        }
        for plugin in plugins {
            let id = text(plugin, "id");
            let on = state["enablement"]["global"][id].as_bool().unwrap_or(true);
            let on = if on { "enabled" } else { "disabled" };
            let providers = match joined(&plugin["manifest"]["providers"]) {
                none if none.is_empty() => "no supported provider".to_owned(),
                providers => providers,
            };
            let update = &plugin["update"];
            let mut news = String::new();
            if update.is_object() {
                news.push_str("  update available");
                let version = text(update, "version");
                if !version.is_empty() {
                    news.push_str(&format!(" ({version})"));
                }
                if update["needsConfirm"] == true {
                    news.push_str(", adds hooks or servers");
                }
            }
            let version = after_space(text(plugin, "version"));
            out(&format!("{id}{version}  {on}  {providers}{news}"));
        }
        Ok(())
    }

    /// Update one plugin, or look at every one and update them with `all`.
    fn update(&self, id: Option<&str>, all: bool) -> Result<(), String> {
        let results = match id.filter(|id| !id.is_empty()) {
            Some(id) => match self.call("update", json!({ "id": id }))? {
                Value::Null => json!([]),
                result => json!([result]),
            },
            None => self.call("checkUpdates", json!({ "apply": all }))?,
        };
        if list(&results).is_empty() {
            out("Everything is up to date.");
        }
        for result in list(&results) {
            let (id, to) = (text(result, "id"), &result["to"]);
            let commit = to["sha"].as_str().map_or_else(|| "latest".to_owned(), short);
            let version = to["version"].as_str().map_or(commit, str::to_owned);
            out(&if result["applied"] == true {
                format!("Updated {id} to {version}")
            } else {
                let confirm = match to["needsConfirm"] == true {
                    true => " (adds hooks or servers; run coc plugin update <id>)",
                    false => "",
                };
                format!("Update available for {id}: {version}{confirm}")
            });
        }
        Ok(())
    }

    fn enable(&self, id: &str, enabled: bool, parsed: &Parsed) -> Result<(), String> {
        let named = |option: &str| parsed.text(option).filter(|key| !key.is_empty());
        let (scope, key) = match (named("chat"), named("project")) {
            (Some(chat), _) => ("chat", Some(chat)),
            (None, Some(project)) => ("project", Some(project)),
            (None, None) => ("global", None),
        };
        let mut args =
            json!({ "id": id, "scope": scope, "enabled": enabled, "allowUninstalled": false });
        let mut place = String::new();
        if let Some(key) = key {
            args["key"] = json!(key);
            place = format!(" for {scope} {key}");
        }
        self.call("setEnabled", args)?;
        out(&format!("{} {id}{place}", if enabled { "Enabled" } else { "Disabled" }));
        Ok(())
    }
}
