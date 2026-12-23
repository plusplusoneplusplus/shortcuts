//! The sites a chat may always open in the shared browser: one list for the
//! whole server, `browser-approved-sites.json` in its data directory
//! (`args.dataDir`), which the user edits in the settings.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use super::{items, ToolError, ToolResult};
use crate::ralph::json::Js;
use crate::schedules::js_trim;

/// Root domains of major sign-in providers and sites, allowed until the user
/// edits the list. Shared-hosting roots (googleusercontent.com,
/// sharepoint.com, okta.com tenants, ...) are left out because anyone can
/// publish under them.
const DEFAULTS: [&str; 21] = [
    "amazon.com",
    "apple.com",
    "atlassian.com",
    "azure.com",
    "bing.com",
    "dropbox.com",
    "github.com",
    "gmail.com",
    "google.com",
    "icloud.com",
    "linkedin.com",
    "live.com",
    "microsoft.com",
    "microsoft365.com",
    "microsoftonline.com",
    "office.com",
    "outlook.com",
    "salesforce.com",
    "slack.com",
    "youtube.com",
    "zoom.us",
];

/// Sorted, each once.
type Sites = BTreeSet<String>;

fn file(args: &Js) -> PathBuf {
    Path::new(&args.prop("dataDir").js_string()).join("browser-approved-sites.json")
}

fn defaults() -> Sites {
    DEFAULTS.map(str::to_owned).into()
}

fn names(sites: &Js) -> Sites {
    let name = |site: &Js| match site {
        Js::Str(site) if !site.is_empty() => Some(site.clone()),
        _ => None,
    };
    items(sites).iter().filter_map(name).collect()
}

/// A list that was never saved is the default one; a corrupt one is empty.
fn read(file: &Path) -> Sites {
    if !file.exists() {
        return defaults();
    }
    let saved = std::fs::read_to_string(file).ok().and_then(|text| Js::parse(&text));
    saved.map(|saved| names(&saved.prop("sites"))).unwrap_or_default()
}

fn write(file: &Path, sites: Sites) -> ToolResult {
    let list = Js::obj(vec![("sites", listed(sites))]);
    let text = list.to_pretty_json().unwrap_or_default() + "\n";
    let temp = file.with_extension(format!("json.{}.tmp", uuid::Uuid::new_v4()));
    let saved = std::fs::create_dir_all(file.parent().unwrap_or(file))
        .and_then(|()| std::fs::write(&temp, text))
        .and_then(|()| std::fs::rename(&temp, file));
    saved.map(|()| Js::Undef).map_err(|error| {
        let _ = std::fs::remove_file(&temp);
        ToolError::new(format!("Failed to save the approved sites: {error}"))
    })
}

fn listed(sites: Sites) -> Js {
    Js::Arr(sites.into_iter().map(Js::Str).collect())
}

/// `browserSites.list`.
pub(super) fn list(args: &Js) -> Js {
    listed(read(&file(args)))
}

/// `browserSites.replace`: with `args.sites`, or the default list.
pub(super) fn replace(args: &Js) -> ToolResult {
    let sites = args.prop("sites");
    write(&file(args), if sites.is_nullish() { defaults() } else { names(&sites) })
}

/// `browserSites.add`: `args.site`.
pub(super) fn add(args: &Js) -> ToolResult {
    let (file, site) = (file(args), args.prop("site").js_string());
    let site = js_trim(&site).to_lowercase();
    let mut sites = read(&file);
    if site.is_empty() || !sites.insert(site) {
        return Ok(Js::Undef);
    }
    write(&file, sites)
}
