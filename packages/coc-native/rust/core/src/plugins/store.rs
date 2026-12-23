//! The plugin store's operations: add, refresh and remove marketplaces,
//! preview a catalog plugin, and install, update and remove plugins under
//! `<dataDir>/plugins` ([`super::spec`] has the layout). Repos are pinned to a
//! commit, downloaded into `tmp/`, and moved into place only when complete.
//!
//! Operations that change the state read it, change it and write it back, and
//! an operation that fails writes nothing. They run one at a time under a lock
//! on `state.lock`, whichever process runs them: the Node server, `coc-server`
//! or the `coc plugin` command.

use std::fs;
use std::sync::{Mutex, PoisonError};

use super::github::{PluginHost, Repo};
use super::manifest::{read_marketplace, read_plugin_manifest};
use super::spec::{
    cache_dir, classify_plugin_spec, data_dir, entry_dir, parse_marketplace_spec,
    DIRECT_MARKETPLACE,
};
use super::state::{
    browse, drop_plugin, plugin_record, read_state, set_enabled, stage_outline, update_plan,
    write_state,
};
use super::tar::extract_github_tarball;
use super::{delete_key, get_mut, js_string, obj, set_key, truthy, Json, PluginError};
use crate::forge_skills::node_fs::{node_error, remove_all};
use crate::forge_skills::node_path;
use crate::skills::mirror::copy_tree;

const MAX_PREVIEWS: usize = 200;

/// Whether an operation changes `state.json`, so it runs alone.
pub fn changes_state(op: &str) -> bool {
    !matches!(op, "browse" | "preview" | "download")
}

pub struct PluginStore {
    root: String,
    /// Previews by repo, folder and commit, which never change; oldest first.
    previews: Mutex<Vec<(String, Json)>>,
}

/// What one call runs with.
pub struct Context<'a> {
    pub host: &'a dyn PluginHost,
    pub cwd: &'a str,
    pub home: &'a str,
    /// ISO time stamped on what the call fetches.
    pub now: &'a str,
}

type Result<T> = std::result::Result<T, PluginError>;

fn str_at<'a>(value: &'a Json, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Json::as_str)
}

fn text(value: &Json, key: &str) -> String {
    js_string(value.get(key))
}

fn kind(source: &Json) -> &str {
    str_at(source, "kind").unwrap_or_default()
}

fn source(value: &Json) -> &Json {
    value.get("source").unwrap_or(&Json::Null)
}

fn list<'a>(state: &'a Json, key: &str) -> &'a [Json] {
    state.get(key).and_then(Json::as_array).unwrap_or_default()
}

fn list_mut<'a>(state: &'a mut Json, key: &str) -> &'a mut Vec<Json> {
    match get_mut(state, key) {
        Some(Json::Arr(items)) => items,
        _ => unreachable!("a state read from disk has its {key}"),
    }
}

fn position(items: &[Json], key: &str, value: &str) -> Option<usize> {
    items.iter().position(|item| str_at(item, key) == Some(value))
}

fn no_marketplace(name: &str) -> PluginError {
    PluginError::not_found(&format!("Marketplace \"{name}\""))
}

fn unsupported(id: &str, source: &Json) -> PluginError {
    PluginError::input(format!(
        "{id} uses a \"{}\" source, which CoC does not support yet (GitHub only)",
        text(source, "type")
    ))
}

fn remove(path: &str) -> Result<()> {
    remove_all(path).map_err(PluginError::other)
}

/// Move a finished folder to `dest`, replacing what is there.
fn move_into_place(from: &str, dest: &str) -> Result<()> {
    remove(dest)?;
    let parent = node_path::dirname(dest);
    fs::create_dir_all(&parent)
        .map_err(|e| PluginError::other(node_error(&e, "mkdir", Some(&parent), None)))?;
    fs::rename(from, dest)
        .map_err(|e| PluginError::other(node_error(&e, "rename", Some(from), Some(dest))))
}

/// The commit a catalog pins. It names a folder and is put in a URL, so
/// anything but hex is refused.
fn pinned_sha(source: &Json) -> Result<Option<String>> {
    match str_at(source, "sha") {
        None => Ok(None),
        Some(sha)
            if (7..=64).contains(&sha.len()) && sha.bytes().all(|b| b.is_ascii_hexdigit()) =>
        {
            Ok(Some(sha.to_owned()))
        }
        Some(sha) => Err(PluginError::input(format!("Not a commit sha: \"{sha}\""))),
    }
}

/// The repo and commit of a `github` catalog source; GitHub Enterprise
/// marketplaces name repos on their own host.
fn entry_repo(market: &Json, entry_source: &Json) -> Repo {
    let host = match kind(source(market)) {
        "github" => text(source(market), "host"),
        _ => "github.com".to_owned(),
    };
    Repo { host, owner: text(entry_source, "owner"), repo: text(entry_source, "repo") }
}

fn entry_sha(ctx: &Context, repo: &Repo, entry_source: &Json) -> Result<String> {
    match pinned_sha(entry_source)? {
        Some(sha) => Ok(sha),
        None => Ok(repo.resolve_sha(ctx.host, str_at(entry_source, "ref"))?.0),
    }
}

/// `{ kind: 'github', host, owner, repo, sha, path?, ref? }`.
fn github_source(repo: &Repo, sha: &str, path: Option<&str>, reference: Option<&str>) -> Json {
    let mut out = vec![("kind", "github"), ("host", &repo.host), ("owner", &repo.owner)];
    out.extend([("repo", repo.repo.as_str()), ("sha", sha)]);
    out.extend(path.map(|p| ("path", p)));
    out.extend(reference.map(|r| ("ref", r)));
    obj(out.into_iter().map(|(k, v)| (k, Json::Str(v.to_owned()))).collect())
}

/// A folder under `tmp/`, gone when dropped unless it was moved into place.
struct Staged(String);

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = remove_all(&self.0);
    }
}

/// A plugin's files, ready to be installed or already in their place.
struct Fetched<'a> {
    name: &'a str,
    marketplace: &'a str,
    source: Json,
    dir: String,
    manifest: Json,
    entry_version: Option<&'a str>,
}

impl PluginStore {
    /// `root` is `<dataDir>/plugins`.
    pub fn new(root: &str) -> Self {
        Self { root: root.to_owned(), previews: Mutex::default() }
    }

    /// Run one operation with its arguments as a JSON object.
    pub fn run(&self, op: &str, args: &Json, ctx: &Context) -> Result<Json> {
        if !changes_state(op) {
            return match op {
                "browse" => browse(&read_state(&self.root), str_at(args, "marketplace")),
                "preview" => self.preview(ctx, &text(args, "id")),
                _ => self.download(ctx, args),
            };
        }
        let _changing = self.lock()?;
        let mut state = read_state(&self.root);
        let answer = self.change(ctx, &mut state, op, args)?;
        write_state(&self.root, &state).map_err(PluginError::other)?;
        Ok(answer)
    }

    /// Wait for the changes other processes and threads make; held until dropped.
    fn lock(&self) -> Result<fs::File> {
        fs::create_dir_all(&self.root)
            .map_err(|e| PluginError::other(node_error(&e, "mkdir", Some(&self.root), None)))?;
        let path = node_path::join(&[&self.root, "state.lock"]);
        // Not `append`: Windows refuses to lock a file opened only for that.
        let file = fs::File::options().create(true).truncate(false).write(true).open(&path);
        let file = file.and_then(|file| file.lock().map(|()| file));
        file.map_err(|e| PluginError::other(node_error(&e, "lock", Some(&path), None)))
    }

    fn change(&self, ctx: &Context, state: &mut Json, op: &str, args: &Json) -> Result<Json> {
        let flag = |key: &str| truthy(args.get(key));
        let on = |key: &str| match args.get(key) {
            Some(Json::Bool(on)) => Some(*on),
            _ => None,
        };
        let id = text(args, "id");
        let name = text(args, "name");
        match op {
            "addMarketplace" => self.add_marketplace(ctx, state, &text(args, "spec")),
            "refreshMarketplace" => self.refresh(ctx, state, &name),
            "removeMarketplace" => self.remove_marketplace(state, &name, flag("force")),
            "setMarketplaceAutoUpdate" => {
                let markets = list_mut(state, "marketplaces");
                let at = position(markets, "name", &name).ok_or_else(|| no_marketplace(&name))?;
                match on("autoUpdate") {
                    Some(on) => set_key(&mut markets[at], "autoUpdate", Json::Bool(on)),
                    None => delete_key(&mut markets[at], "autoUpdate"),
                }
                Ok(Json::Null)
            }
            "install" => self.install(ctx, state, &text(args, "spec")),
            "checkUpdates" => {
                let ids = args.get("ids").map(|ids| super::string_list(Some(ids)));
                self.check_updates(ctx, state, flag("apply"), ids.as_deref())
            }
            "update" => {
                if position(list(state, "plugins"), "id", &id).is_none() {
                    return Err(PluginError::not_found(&format!("Plugin {id}")));
                }
                let found = self.check_updates(ctx, state, true, Some(&[id]))?;
                Ok(found.as_array().and_then(|f| f.first()).cloned().unwrap_or(Json::Null))
            }
            "remove" => self.remove_plugin(state, &id, flag("deleteData")),
            "setAutoUpdate" => {
                let settings = get_mut(state, "settings").expect("a state has settings");
                set_key(settings, "autoUpdate", Json::Bool(flag("autoUpdate")));
                Ok(Json::Null)
            }
            "setEnabled" => {
                let installed = position(list(state, "plugins"), "id", &id).is_some();
                set_enabled(
                    get_mut(state, "enablement").expect("a state has enablement"),
                    &id,
                    &text(args, "scope"),
                    on("enabled"),
                    str_at(args, "key"),
                    installed,
                    flag("allowUninstalled"),
                )?;
                Ok(Json::Null)
            }
            _ => Err(PluginError::other(format!("Unknown plugin operation {op}"))),
        }
    }

    // -- Downloads ------------------------------------------------------------

    fn stage(&self) -> Result<Staged> {
        let dir = node_path::join(&[&self.root, "tmp", &uuid::Uuid::new_v4().to_string()]);
        fs::create_dir_all(&dir)
            .map_err(|e| PluginError::other(node_error(&e, "mkdir", Some(&dir), None)))?;
        Ok(Staged(dir))
    }

    fn extract(
        &self,
        ctx: &Context,
        repo: &Repo,
        sha: &str,
        dest: &str,
        subdir: Option<&str>,
    ) -> Result<()> {
        let gz = repo.tarball(ctx.host, sha)?;
        extract_github_tarball(&gz, dest, subdir, ctx.cwd).map_err(PluginError::other)?;
        Ok(())
    }

    /// Extract `{ source: { host, owner, repo, sha, path? } }` into `dir`,
    /// outside the store.
    fn download(&self, ctx: &Context, args: &Json) -> Result<Json> {
        let from = source(args);
        let sha =
            pinned_sha(from)?.ok_or_else(|| PluginError::input("A commit sha is required"))?;
        let dir = text(args, "dir");
        self.extract(ctx, &Repo::from_json(from), &sha, &dir, str_at(from, "path"))?;
        Ok(Json::Null)
    }

    // -- Marketplaces ---------------------------------------------------------

    /// A marketplace's record, and its files when they were downloaded.
    fn fetch_marketplace(&self, ctx: &Context, from: Json) -> Result<(Json, Option<Staged>)> {
        let mut fetched = None;
        let mut staged = None;
        let catalog = if kind(&from) == "local" {
            read_marketplace(&text(&from, "path"))?
        } else {
            let repo = Repo::from_json(&from);
            let (sha, login) = repo.resolve_sha(ctx.host, str_at(&from, "ref"))?;
            let dir = staged.insert(self.stage()?);
            self.extract(ctx, &repo, &sha, &dir.0, None)?;
            fetched = Some((sha, login));
            read_marketplace(&dir.0)?
        };
        let field = |key: &str| catalog.get(key).cloned().unwrap_or(Json::Null);
        let mut record = vec![("name", field("name")), ("source", from)];
        if truthy(catalog.get("description")) {
            record.push(("description", field("description")));
        }
        if let Some((sha, login)) = fetched {
            record.push(("sha", Json::Str(sha)));
            record.extend(login.map(|l| ("fetchedWith", Json::Str(l))));
        }
        record.push(("fetchedAt", Json::Str(ctx.now.to_owned())));
        record.push(("catalog", field("plugins")));
        Ok((obj(record), staged))
    }

    fn marketplace_dir(&self, name: &str) -> String {
        node_path::join(&[&self.root, "marketplaces", name])
    }

    fn keep_marketplace(&self, record: &Json, staged: Option<Staged>) -> Result<()> {
        match staged {
            Some(dir) => move_into_place(&dir.0, &self.marketplace_dir(&text(record, "name"))),
            None => Ok(()),
        }
    }

    fn add_marketplace(&self, ctx: &Context, state: &mut Json, spec: &str) -> Result<Json> {
        let from = parse_marketplace_spec(spec, ctx.cwd, ctx.home)?;
        let (record, staged) = self.fetch_marketplace(ctx, from)?;
        let name = text(&record, "name");
        if name == DIRECT_MARKETPLACE {
            return Err(PluginError::input(format!("\"{DIRECT_MARKETPLACE}\" is reserved")));
        }
        if position(list(state, "marketplaces"), "name", &name).is_some() {
            return Err(PluginError::input(format!(
                "A marketplace named \"{name}\" is already added"
            )));
        }
        self.keep_marketplace(&record, staged)?;
        list_mut(state, "marketplaces").push(record.clone());
        Ok(record)
    }

    fn refresh(&self, ctx: &Context, state: &mut Json, name: &str) -> Result<Json> {
        let markets = list_mut(state, "marketplaces");
        let at = position(markets, "name", name).ok_or_else(|| no_marketplace(name))?;
        let (mut fresh, staged) = self.fetch_marketplace(ctx, source(&markets[at]).clone())?;
        let fresh_name = text(&fresh, "name");
        if fresh_name != name {
            return Err(PluginError::input(format!(
                "The marketplace now calls itself \"{fresh_name}\", not \"{name}\". Remove and add it again."
            )));
        }
        self.keep_marketplace(&fresh, staged)?;
        if let Some(auto) = markets[at].get("autoUpdate") {
            set_key(&mut fresh, "autoUpdate", auto.clone());
        }
        markets[at] = fresh.clone();
        Ok(fresh)
    }

    fn remove_marketplace(&self, state: &mut Json, name: &str, force: bool) -> Result<Json> {
        let at = position(list(state, "marketplaces"), "name", name)
            .ok_or_else(|| no_marketplace(name))?;
        let installed: Vec<(String, String)> = list(state, "plugins")
            .iter()
            .filter(|p| str_at(p, "marketplace") == Some(name))
            .map(|p| (text(p, "id"), text(p, "name")))
            .collect();
        if !installed.is_empty() && !force {
            let names: Vec<&str> = installed.iter().map(|(_, name)| name.as_str()).collect();
            return Err(PluginError::input(format!(
                "Plugins from \"{name}\" are still installed ({}). Remove them first or use force.",
                names.join(", ")
            )));
        }
        for (id, _) in &installed {
            self.remove_plugin(state, id, false)?;
        }
        list_mut(state, "marketplaces").remove(at);
        remove(&self.marketplace_dir(name))?;
        Ok(Json::Null)
    }

    // -- Preview --------------------------------------------------------------

    /// What a catalog plugin would add, read from its source without installing it.
    fn preview(&self, ctx: &Context, id: &str) -> Result<Json> {
        let state = read_state(&self.root);
        let found = id.rsplit_once('@').and_then(|(name, market)| {
            let markets = list(&state, "marketplaces");
            let market = &markets[position(markets, "name", market)?];
            let catalog = list(market, "catalog");
            Some((market, &catalog[position(catalog, "name", name)?]))
        });
        let Some((market, entry)) = found else {
            return Err(PluginError::not_found(&format!("Plugin {id}")));
        };
        let name = text(entry, "name");
        let from = source(entry);
        let path = str_at(from, "path");
        match kind(from) {
            "unsupported" => return Err(unsupported(id, from)),
            "path" => {
                let rel = path.unwrap_or_default();
                let dir = entry_dir(&self.root, market, &name, rel, ctx.cwd)?;
                return read_plugin_manifest(&dir, Some(&name));
            }
            _ => {}
        }
        let repo = entry_repo(market, from);
        let sha = entry_sha(ctx, &repo, from)?;
        let key =
            format!("{}/{}/{}@{sha}#{name}", repo.host, repo.name(), path.unwrap_or_default());
        let previews = || self.previews.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, known)) = previews().iter().find(|(k, _)| *k == key) {
            return Ok(known.clone());
        }
        let staged = self.stage()?;
        let mut dir = node_path::join(&[&staged.0, "outline"]);
        if !self.outline(ctx, &repo, &sha, &dir, path).unwrap_or(false) {
            dir = node_path::join(&[&staged.0, "full"]);
            self.extract(ctx, &repo, &sha, &dir, path)?;
        }
        let summary = read_plugin_manifest(&dir, Some(&name))?;
        let mut previews = previews();
        previews.retain(|(k, _)| *k != key);
        if previews.len() >= MAX_PREVIEWS {
            previews.remove(0);
        }
        previews.push((key, summary.clone()));
        Ok(summary)
    }

    /// Lay out just what the manifest reader looks at: file names from the
    /// repo's tree, empty except for the JSON files it reads. A plugin's repo
    /// can be tens of MB, so this is much faster than its tarball. `false` when
    /// it can't tell (list cut short, or symlinks to follow).
    fn outline(
        &self,
        ctx: &Context,
        repo: &Repo,
        sha: &str,
        dest: &str,
        subdir: Option<&str>,
    ) -> Result<bool> {
        let Some(tree) = repo.tree(ctx.host, sha)? else { return Ok(false) };
        let files = stage_outline(&tree, subdir, dest).map_err(PluginError::other)?;
        let Some(files) = files else { return Ok(false) };
        std::thread::scope(|scope| {
            let reads: Vec<_> = files
                .iter()
                .map(|(path, target)| {
                    scope.spawn(move || {
                        let bytes = repo.file(ctx.host, sha, path)?;
                        fs::write(target, bytes).map_err(|e| {
                            PluginError::other(node_error(&e, "open", Some(target), None))
                        })
                    })
                })
                .collect();
            reads.into_iter().try_for_each(|read| {
                read.join().unwrap_or_else(|_| Err(PluginError::other("A download stopped")))
            })
        })?;
        Ok(true)
    }

    // -- Install and remove ---------------------------------------------------

    fn install(&self, ctx: &Context, state: &mut Json, spec: &str) -> Result<Json> {
        let plugin = self.resolve_and_fetch(ctx, state, spec)?;
        let plugins = list_mut(state, "plugins");
        let id = text(&plugin, "id");
        if let Some(at) = position(plugins, "id", &id) {
            // The same commit was fetched into the folder already in use.
            if kind(source(&plugin)) != "local" && plugins[at].get("dir") != plugin.get("dir") {
                let _ = remove_all(&text(&plugin, "dir"));
            }
            return Err(PluginError::input(format!(
                "{id} is already installed. Use update instead."
            )));
        }
        plugins.push(plugin.clone());
        Ok(plugin)
    }

    fn resolve_and_fetch(&self, ctx: &Context, state: &Json, spec: &str) -> Result<Json> {
        let target = classify_plugin_spec(spec, ctx.cwd, ctx.home)?;
        match kind(&target) {
            "catalog" => {
                let (name, market) = (text(&target, "name"), text(&target, "marketplace"));
                let markets = list(state, "marketplaces");
                let at =
                    position(markets, "name", &market).ok_or_else(|| no_marketplace(&market))?;
                let catalog = list(&markets[at], "catalog");
                let entry = position(catalog, "name", &name).ok_or_else(|| {
                    PluginError::not_found(&format!(
                        "Plugin \"{name}\" in marketplace \"{market}\""
                    ))
                })?;
                self.fetch_entry(ctx, &markets[at], &catalog[entry])
            }
            "local" => {
                let dir = text(&target, "dir");
                let manifest = read_plugin_manifest(&dir, None)?;
                record(
                    ctx,
                    Fetched {
                        name: &text(&manifest, "name"),
                        marketplace: DIRECT_MARKETPLACE,
                        source: local_source(&dir),
                        dir,
                        manifest,
                        entry_version: None,
                    },
                )
            }
            _ => {
                let gh = target.get("spec").unwrap_or(&Json::Null);
                let repo = Repo::from_json(gh);
                let (path, reference) = (str_at(gh, "path"), str_at(gh, "ref"));
                let (sha, _) = repo.resolve_sha(ctx.host, reference)?;
                let staged = self.stage()?;
                self.extract(ctx, &repo, &sha, &staged.0, path)?;
                let fallback = path.and_then(|p| p.rsplit('/').next()).unwrap_or(&repo.repo);
                let manifest = read_plugin_manifest(&staged.0, Some(fallback))?;
                let name = text(&manifest, "name");
                record(
                    ctx,
                    Fetched {
                        name: &name,
                        marketplace: DIRECT_MARKETPLACE,
                        source: github_source(&repo, &sha, path, reference),
                        dir: self.place_in_cache(DIRECT_MARKETPLACE, &name, &sha, staged)?,
                        manifest,
                        entry_version: None,
                    },
                )
            }
        }
    }

    fn fetch_entry(&self, ctx: &Context, market: &Json, entry: &Json) -> Result<Json> {
        let (name, marketplace) = (&text(entry, "name"), &text(market, "name"));
        let entry_version = str_at(entry, "version");
        let from = source(entry);
        let path = str_at(from, "path");
        if kind(from) == "unsupported" {
            return Err(unsupported(&format!("{name}@{marketplace}"), from));
        }
        let (source, dir, manifest);
        if kind(from) == "path" {
            let rel = path.unwrap_or_default();
            let folder = entry_dir(&self.root, market, name, rel, ctx.cwd)?;
            manifest = read_plugin_manifest(&folder, Some(name))?;
            if kind(self::source(market)) == "local" {
                source = local_source(&folder);
                dir = folder;
            } else {
                let sha = text(market, "sha");
                let staged = self.stage()?;
                copy_tree(&folder, &staged.0, true).map_err(PluginError::other)?;
                source = obj(vec![
                    ("kind", Json::Str("marketplace".into())),
                    ("path", Json::Str(rel.to_owned())),
                    ("sha", Json::Str(sha.clone())),
                ]);
                dir = self.place_in_cache(marketplace, name, &sha, staged)?;
            }
        } else {
            let repo = entry_repo(market, from);
            let sha = entry_sha(ctx, &repo, from)?;
            let staged = self.stage()?;
            self.extract(ctx, &repo, &sha, &staged.0, path)?;
            manifest = read_plugin_manifest(&staged.0, Some(name))?;
            source = github_source(&repo, &sha, path, str_at(from, "ref"));
            dir = self.place_in_cache(marketplace, name, &sha, staged)?;
        }
        record(ctx, Fetched { name, marketplace, source, dir, manifest, entry_version })
    }

    /// Move a plugin's files to `cache/<marketplace>/<name>/<first 12 of sha>`.
    fn place_in_cache(
        &self,
        marketplace: &str,
        name: &str,
        sha: &str,
        staged: Staged,
    ) -> Result<String> {
        let version: String = sha.chars().take(12).collect();
        let dest = cache_dir(&self.root, marketplace, name, Some(&version));
        move_into_place(&staged.0, &dest)?;
        Ok(dest)
    }

    fn remove_plugin(&self, state: &mut Json, id: &str, delete_data: bool) -> Result<Json> {
        let plugins = list_mut(state, "plugins");
        let at = position(plugins, "id", id)
            .ok_or_else(|| PluginError::not_found(&format!("Plugin {id}")))?;
        let plugin = plugins.remove(at);
        if kind(source(&plugin)) != "local" {
            let (market, name) = (text(&plugin, "marketplace"), text(&plugin, "name"));
            remove(&cache_dir(&self.root, &market, &name, None))?;
        }
        drop_plugin(get_mut(state, "enablement").expect("a state has enablement"), id);
        if delete_data {
            remove(&data_dir(&self.root, id))?;
        }
        Ok(Json::Null)
    }

    // -- Updates --------------------------------------------------------------

    /// Look for newer versions (refreshing the marketplaces first). With
    /// `apply`, or where auto-update is on, install them, except ones that add
    /// hooks, MCP, LSP or `bin/` (left for a manual update).
    fn check_updates(
        &self,
        ctx: &Context,
        state: &mut Json,
        apply: bool,
        ids: Option<&[String]>,
    ) -> Result<Json> {
        let mut targets = Vec::new();
        let mut markets: Vec<String> = Vec::new();
        for (at, plugin) in list(state, "plugins").iter().enumerate() {
            let wanted = ids.is_none_or(|ids| ids.contains(&text(plugin, "id")));
            if kind(source(plugin)) != "local" && wanted {
                targets.push(at);
                let market = text(plugin, "marketplace");
                if market != DIRECT_MARKETPLACE && !markets.contains(&market) {
                    markets.push(market);
                }
            }
        }
        for name in markets {
            if position(list(state, "marketplaces"), "name", &name).is_some() {
                self.refresh(ctx, state, &name)?;
            }
        }
        let mut found = Vec::new();
        for at in targets {
            let mut plugin = list(state, "plugins")[at].clone();
            let result = self.update_one(ctx, state, &mut plugin, apply);
            list_mut(state, "plugins")[at] = plugin;
            found.extend(result?);
        }
        Ok(Json::Arr(found))
    }

    /// The newest version of an installed plugin, or `None` when it already
    /// has it or its catalog no longer lists it (`gone`).
    fn newest(&self, ctx: &Context, state: &Json, plugin: &Json) -> Result<Newest> {
        let from = source(plugin);
        let marketplace = text(plugin, "marketplace");
        let installed_sha = str_at(from, "sha");
        if marketplace == DIRECT_MARKETPLACE {
            let repo = Repo::from_json(from);
            let (sha, _) = repo.resolve_sha(ctx.host, str_at(from, "ref"))?;
            if Some(sha.as_str()) == installed_sha {
                return Ok(Newest::Same);
            }
            let tail = match str_at(from, "path") {
                Some(path) => format!("/tree/{sha}/{path}"),
                None => format!("#{sha}"),
            };
            let spec = format!("https://{}/{}{tail}", repo.host, repo.name());
            let mut fresh = self.resolve_and_fetch(ctx, state, &spec)?;
            // Keep following the branch or tag it was installed from.
            let mut kept = from.clone();
            set_key(&mut kept, "sha", Json::Str(sha));
            set_key(&mut fresh, "source", kept);
            return Ok(Newest::Fetched(fresh));
        }
        let markets = list(state, "marketplaces");
        let Some(market) = position(markets, "name", &marketplace).map(|at| &markets[at]) else {
            return Ok(Newest::Gone);
        };
        let catalog = list(market, "catalog");
        let Some(entry) = position(catalog, "name", &text(plugin, "name")).map(|at| &catalog[at])
        else {
            return Ok(Newest::Gone);
        };
        let entry_source = source(entry);
        let same = match (kind(entry_source), kind(from)) {
            ("path", "marketplace") => installed_sha == str_at(market, "sha"),
            ("github", "github") => {
                let mut repo = Repo::from_json(entry_source);
                repo.host = text(from, "host");
                installed_sha == Some(entry_sha(ctx, &repo, entry_source)?.as_str())
            }
            _ => false,
        };
        if same {
            return Ok(Newest::Same);
        }
        Ok(Newest::Fetched(self.fetch_entry(ctx, market, entry)?))
    }

    fn update_one(
        &self,
        ctx: &Context,
        state: &Json,
        plugin: &mut Json,
        manual: bool,
    ) -> Result<Option<Json>> {
        let fresh = match self.newest(ctx, state, plugin)? {
            Newest::Gone => return Ok(None),
            Newest::Same => {
                delete_key(plugin, "update");
                return Ok(None);
            }
            Newest::Fetched(fresh) => fresh,
        };
        let markets = list(state, "marketplaces");
        let auto_update = position(markets, "name", &text(plugin, "marketplace"))
            .and_then(|at| markets[at].get("autoUpdate"))
            .or_else(|| state.get("settings").and_then(|s| s.get("autoUpdate")));
        let plan = update_plan(plugin, &fresh, truthy(auto_update), manual);
        let part = |key: &str| plan.get(key).cloned().unwrap_or(Json::Null);
        let (dir, fresh_dir) = (text(plugin, "dir"), text(&fresh, "dir"));
        let changed = truthy(plan.get("changed"));
        let apply = changed && truthy(plan.get("apply"));
        if !apply && fresh_dir != dir {
            remove(&fresh_dir)?;
        }
        if !changed {
            if let (Some(sha), Some(from)) = (source(&fresh).get("sha"), get_mut(plugin, "source"))
            {
                set_key(from, "sha", sha.clone());
            }
            delete_key(plugin, "update");
            return Ok(None);
        }
        let to = part(if apply { "to" } else { "pending" });
        if apply {
            for key in ["source", "dir", "manifest"] {
                set_key(plugin, key, fresh.get(key).cloned().unwrap_or(Json::Null));
            }
            set_key(plugin, "updatedAt", Json::Str(ctx.now.to_owned()));
            match fresh.get("version") {
                Some(version) => set_key(plugin, "version", version.clone()),
                None => delete_key(plugin, "version"),
            }
            delete_key(plugin, "update");
            prune_versions(&fresh_dir, &dir)?;
        } else {
            set_key(plugin, "update", to.clone());
        }
        Ok(Some(obj(vec![
            ("id", Json::Str(text(plugin, "id"))),
            ("from", part("from")),
            ("to", to),
            ("applied", Json::Bool(apply)),
        ])))
    }
}

enum Newest {
    Same,
    /// Its marketplace or catalog entry is no longer there.
    Gone,
    Fetched(Json),
}

fn local_source(dir: &str) -> Json {
    obj(vec![("kind", Json::Str("local".into())), ("path", Json::Str(dir.to_owned()))])
}

fn record(ctx: &Context, fetched: Fetched) -> Result<Json> {
    let Fetched { name, marketplace, source, dir, manifest, entry_version } = fetched;
    plugin_record(name, marketplace, source, &dir, manifest, entry_version, ctx.now)
}

/// Keep the current and the previous version (a running chat may still use it).
fn prune_versions(current: &str, previous: &str) -> Result<()> {
    let parent = node_path::dirname(current);
    let Ok(entries) = fs::read_dir(&parent) else { return Ok(()) };
    for entry in entries.filter_map(std::result::Result::ok) {
        let full = node_path::join(&[&parent, &entry.file_name().to_string_lossy()]);
        if full != current && full != previous {
            remove(&full)?;
        }
    }
    Ok(())
}
