//! Marketplace and plugin specs, source links and where plugin files live:
//!
//! ```text
//!   plugins/state.json                         marketplaces, installs, enablement, settings
//!   plugins/marketplaces/<name>/               extracted marketplace repo
//!   plugins/cache/<marketplace>/<plugin>/<v>/  installed plugin, <v> = sha12 (or "local")
//!   plugins/data/<id>/                         plugin's persistent data (PLUGIN_DATA)
//! ```

use super::manifest::{normalize_repo_path, parse_github_repo};
use super::{defined, js_string, js_trim, obj, truthy, Json, PluginError};
use crate::forge_skills::node_path;
use crate::github::request::encode_uri_component;

/// Plugins installed straight from a repo or folder, not from a marketplace.
pub const DIRECT_MARKETPLACE: &str = "direct";
/// Built-in Global skill plugin; it has no install record or plugin directory.
pub const GLOBAL_SKILLS_PLUGIN_ID: &str = "global@coc";

fn owner_ok(owner: &str) -> bool {
    !owner.is_empty() && owner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn repo_ok(repo: &str) -> bool {
    !repo.is_empty()
        && repo.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn spec_json(
    host: &str,
    owner: String,
    repo: String,
    reference: Option<String>,
    path: Option<String>,
) -> Json {
    let mut out = vec![
        ("host", Json::Str(host.to_owned())),
        ("owner", Json::Str(owner)),
        ("repo", Json::Str(repo)),
    ];
    if let Some(r) = reference {
        out.push(("ref", Json::Str(r)));
    }
    if let Some(p) = path {
        out.push(("path", Json::Str(p)));
    }
    obj(out)
}

/// Parse a GitHub marketplace or plugin spec: `owner/repo`, `owner/repo#ref`,
/// `owner/repo:path`, `https://<host>/owner/repo(.git)(#ref)`,
/// `https://<host>/owner/repo/tree/<ref>(/path)`. `{ host, owner, repo, ref?, path? }`.
pub fn parse_github_spec(spec: &str) -> Option<Json> {
    let mut s = js_trim(spec);
    let mut reference: Option<String> = None;
    if let Some(hash) = s.find('#') {
        reference = Some(s[hash + 1..].to_owned()).filter(|r| !r.is_empty());
        s = &s[..hash];
    }
    // /^([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?::(.+))?$/
    let short = s.split_once('/').and_then(|(owner, rest)| {
        if !owner_ok(owner) {
            return None;
        }
        let repo_len =
            rest.find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')));
        let (repo, tail) = rest.split_at(repo_len.unwrap_or(rest.len()));
        if repo.is_empty() {
            return None;
        }
        let path = match tail.strip_prefix(':') {
            None if tail.is_empty() => None,
            Some(p) if !p.is_empty() && !p.contains(is_line_terminator) => Some(p),
            _ => return None,
        };
        Some((format!("{owner}/{repo}"), path))
    });
    if let Some((owner_repo, path)) = short.filter(|_| !s.contains("://")) {
        let (owner, repo) = parse_github_repo(&owner_repo)?;
        let p = normalize_repo_path(path.unwrap_or(""));
        return Some(spec_json(
            "github.com",
            owner,
            repo,
            reference,
            Some(p).filter(|p| !p.is_empty()),
        ));
    }
    let url = url::Url::parse(s).ok()?;
    if url.scheme() != "https" {
        return None;
    }
    let parts: Vec<&str> = url.path().split('/').filter(|p| !p.is_empty()).collect();
    if parts.len() < 2 {
        return None;
    }
    let owner = parts[0];
    let repo = parts[1].strip_suffix(".git").unwrap_or(parts[1]);
    if !owner_ok(owner) || !repo_ok(repo) {
        return None;
    }
    let mut path = None;
    if parts.get(2) == Some(&"tree") && parts.get(3).is_some_and(|p| !p.is_empty()) {
        reference = reference.or_else(|| Some(parts[3].to_owned()));
        path = Some(normalize_repo_path(&parts[4..].join("/"))).filter(|p| !p.is_empty());
    }
    let host = url.host_str().unwrap_or("").to_lowercase();
    Some(spec_json(&host, owner.to_owned(), repo.to_owned(), reference, path))
}

/// The GitHub page of a plugin's source folder (an installed source or a
/// catalog source), or `None` for a local one.
pub fn plugin_source_url(source: &Json, marketplace: Option<&Json>) -> Option<String> {
    let kind = source.get("kind").and_then(Json::as_str);
    let market_source = marketplace.and_then(|m| m.get("source"));
    let market = market_source.filter(|s| s.get("kind").and_then(Json::as_str) == Some("github"));
    let field = |v: &Json, k: &str| v.get(k).cloned();
    let (host, owner, repo, reference): (Option<Json>, Option<Json>, Option<Json>, Option<Json>);
    if kind == Some("github") {
        host = if source.get("host").is_some() {
            field(source, "host")
        } else {
            Some(
                defined(market.and_then(|m| m.get("host")))
                    .cloned()
                    .unwrap_or(Json::Str("github.com".into())),
            )
        };
        owner = field(source, "owner");
        repo = field(source, "repo");
        reference = defined(source.get("sha")).or_else(|| defined(source.get("ref"))).cloned();
    } else if matches!(kind, Some("path" | "marketplace")) && market.is_some() {
        let m = market.expect("checked");
        host = field(m, "host");
        owner = field(m, "owner");
        repo = field(m, "repo");
        reference = if kind == Some("marketplace") {
            defined(source.get("sha")).cloned()
        } else {
            defined(marketplace.and_then(|m| m.get("sha"))).cloned()
        };
    } else {
        return None;
    }
    let rel = source.get("path");
    let base = format!(
        "https://{}/{}/{}",
        js_string(host.as_ref()),
        js_string(owner.as_ref()),
        js_string(repo.as_ref())
    );
    if !truthy(reference.as_ref()) && !truthy(rel) {
        return Some(base);
    }
    let reference = reference.map_or_else(|| "HEAD".to_owned(), |r| js_string(Some(&r)));
    let tail = if truthy(rel) {
        let rel = js_string(rel);
        format!("/{}", rel.split('/').map(encode_uri_component).collect::<Vec<_>>().join("/"))
    } else {
        String::new()
    };
    Some(format!("{base}/tree/{}{tail}", encode_uri_component(&reference)))
}

/// Folder-name-safe form of a plugin id, for data dirs.
pub fn plugin_data_key(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    for c in id.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        } else {
            // One dash per UTF-16 code unit, as the `/[^…]/g` replace did.
            out.extend(std::iter::repeat_n('-', c.len_utf16()));
        }
    }
    out
}

/// A local folder spec: absolute, `.`-relative, `~`, or `C:\`.
pub fn is_local_spec(spec: &str) -> bool {
    let b = spec.as_bytes();
    node_path::is_absolute(spec)
        || spec.starts_with('.')
        || spec.starts_with('~')
        || (b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && matches!(b[2], b'\\' | b'/'))
}

/// `path.resolve(expandHome(spec))`.
pub fn resolve_local_spec(spec: &str, cwd: &str, home: &str) -> String {
    let expanded = if spec == "~" {
        home.to_owned()
    } else if spec.starts_with("~/") || spec.starts_with("~\\") {
        node_path::join(&[home, &spec[2..]])
    } else {
        spec.to_owned()
    };
    node_path::resolve(cwd, &[&expanded])
}

/// The source a marketplace spec names: `{ kind: 'local', path }` or
/// `{ kind: 'github', host, owner, repo, ref? }`.
pub fn parse_marketplace_spec(spec: &str, cwd: &str, home: &str) -> Result<Json, PluginError> {
    if is_local_spec(spec) {
        return Ok(obj(vec![
            ("kind", Json::Str("local".into())),
            ("path", Json::Str(resolve_local_spec(spec, cwd, home))),
        ]));
    }
    let gh = parse_github_spec(spec).filter(|gh| gh.get("path").is_none());
    let Some(Json::Obj(entries)) = gh else {
        return Err(PluginError::input(format!(
            "Not a marketplace source: {spec}. Use owner/repo, owner/repo#ref, a GitHub URL or a local folder."
        )));
    };
    let mut out = vec![("kind".to_owned(), Json::Str("github".into()))];
    out.extend(entries);
    Ok(Json::Obj(out))
}

/// What an install spec names: `{ kind: 'catalog', name, marketplace }`
/// (`plugin@marketplace`), `{ kind: 'local', dir }`, or `{ kind: 'github',
/// spec: { host, owner, repo, ref?, path? } }`.
pub fn classify_plugin_spec(spec: &str, cwd: &str, home: &str) -> Result<Json, PluginError> {
    let local = is_local_spec(spec);
    if let Some(at) = spec.rfind('@').filter(|at| *at > 0) {
        if !spec.contains('/') && !local {
            return Ok(obj(vec![
                ("kind", Json::Str("catalog".into())),
                ("name", Json::Str(spec[..at].to_owned())),
                ("marketplace", Json::Str(spec[at + 1..].to_owned())),
            ]));
        }
    }
    if local {
        return Ok(obj(vec![
            ("kind", Json::Str("local".into())),
            ("dir", Json::Str(resolve_local_spec(spec, cwd, home))),
        ]));
    }
    match parse_github_spec(spec) {
        Some(gh) => Ok(obj(vec![("kind", Json::Str("github".into())), ("spec", gh)])),
        None => Err(PluginError::input(format!(
            "Not a plugin source: {spec}. Use plugin@marketplace, owner/repo, owner/repo:path or a local folder."
        ))),
    }
}

/// Folder of a plugin that lives inside its marketplace: under the extracted
/// copy for a GitHub marketplace, inside the folder for a local one.
pub fn entry_dir(
    root: &str,
    marketplace: &Json,
    name: &str,
    rel: &str,
    cwd: &str,
) -> Result<String, PluginError> {
    let source = marketplace.get("source");
    let kind = source.and_then(|s| s.get("kind")).and_then(Json::as_str);
    if kind != Some("local") {
        let market_name = js_string(marketplace.get("name"));
        let mut parts = vec![root, "marketplaces", market_name.as_str()];
        parts.extend(rel.split('/').filter(|s| !s.is_empty()));
        return Ok(node_path::join(&parts));
    }
    let base = js_string(source.and_then(|s| s.get("path")));
    let dir = node_path::resolve(cwd, &[&base, rel]);
    if node_path::relative(cwd, &base, &dir).starts_with("..") {
        return Err(PluginError::input(format!("{name} points outside its marketplace")));
    }
    Ok(dir)
}

/// `plugins/cache/<marketplace>/<plugin>[/<version>]`.
pub fn cache_dir(root: &str, marketplace: &str, name: &str, version: Option<&str>) -> String {
    let mut parts = vec![root, "cache", marketplace, name];
    parts.extend(version);
    node_path::join(&parts)
}

/// `plugins/data/<key>`: a plugin's persistent data folder, kept across updates.
pub fn data_dir(root: &str, id: &str) -> String {
    node_path::join(&[root, "data", &plugin_data_key(id)])
}

/// Whether an update adds hooks, LSP servers, `bin/` or an MCP server the
/// installed version did not have. Takes the two manifest summaries.
pub fn adds_risk(before: &Json, after: &Json) -> bool {
    let a = before.get("components");
    let b = after.get("components");
    let flag = |c: Option<&Json>, k: &str| truthy(c.and_then(|c| c.get(k)));
    let names = |c: Option<&Json>| super::string_list(c.and_then(|c| c.get("mcpServers")));
    (!flag(a, "hooks") && flag(b, "hooks"))
        || (!flag(a, "lspServers") && flag(b, "lspServers"))
        || (!flag(a, "bin") && flag(b, "bin"))
        || names(b).iter().any(|n| !names(a).contains(n))
}
