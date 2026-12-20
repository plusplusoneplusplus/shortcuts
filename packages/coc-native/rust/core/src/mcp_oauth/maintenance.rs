use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaintenancePassResult {
    pub dedup: DedupResult,
    pub refresh: RefreshResult,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DedupResult {
    pub groups: usize,
    pub duplicates_removed: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshResult {
    pub attempted: usize,
    pub succeeded: usize,
    pub invalidated: usize,
    pub transient_failures: usize,
}

#[derive(Clone, Debug, Default)]
pub struct MaintenancePassOptions {
    pub cache_dir: PathBuf,
    pub skip_server_urls: Vec<String>,
    pub expiry_window_seconds: f64,
    pub now_ms: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedMetadata {
    server_url: Option<String>,
    authorization_server_url: Option<String>,
    client_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CachedTokens {
    access_token: Option<String>,
    expires_at: Option<f64>,
    refresh_token: Option<String>,
    scope: Option<String>,
}

#[derive(Clone, Debug)]
struct CacheEntry {
    meta_path: PathBuf,
    tokens_path: PathBuf,
    metadata: CachedMetadata,
    tokens: CachedTokens,
    tokens_mtime_ms: f64,
}

pub fn aad_token_endpoint(authorization_server_url: Option<&str>) -> Option<String> {
    let url = authorization_server_url?;
    let lower = url.to_ascii_lowercase();
    let marker = "login.microsoftonline.com/";
    let index = lower.find(marker)?;
    let prefix_len = index + marker.len();
    let authority_tail = &url[prefix_len..];
    let tenant = authority_tail.split('/').next()?.trim_end_matches('/');
    if tenant.is_empty() {
        return None;
    }
    let scheme_end = lower.find("://")?;
    let scheme = &url[..scheme_end + 3];
    Some(format!("{scheme}login.microsoftonline.com/{tenant}/oauth2/v2.0/token"))
}

pub fn sanitize_request_scope(scope: &str) -> String {
    let tokens: Vec<&str> = scope.split_whitespace().collect();
    if tokens.is_empty() {
        return String::new();
    }
    let mut non_default_by_resource: HashMap<String, usize> = HashMap::new();
    for token in &tokens {
        if let Some(slash) = token.rfind('/') {
            if slash > 0 {
                let resource = &token[..slash + 1];
                if *token != format!("{resource}.default") {
                    *non_default_by_resource.entry(resource.to_owned()).or_default() += 1;
                }
            }
        }
    }
    let mut kept = Vec::new();
    let mut seen = HashSet::new();
    for token in tokens {
        if !seen.insert(token) {
            continue;
        }
        if let Some(slash) = token.rfind('/') {
            if slash > 0 {
                let resource = &token[..slash + 1];
                if *token == format!("{resource}.default")
                    && non_default_by_resource.get(resource).copied().unwrap_or(0) > 0
                {
                    continue;
                }
            }
        }
        kept.push(token);
    }
    kept.join(" ")
}

pub fn compose_refresh_scope(original_scope: Option<&str>) -> String {
    let base = original_scope.unwrap_or("").trim();
    if base.is_empty() {
        return "offline_access".to_owned();
    }
    let sanitized = sanitize_request_scope(base);
    if sanitized.split_whitespace().any(|scope| scope == "offline_access") {
        return sanitized;
    }
    if sanitized.is_empty() {
        "offline_access".to_owned()
    } else {
        format!("{sanitized} offline_access")
    }
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn load_cache_entries(cache_dir: &Path) -> Vec<CacheEntry> {
    let mut entries = Vec::new();
    let Ok(files) = fs::read_dir(cache_dir) else {
        return entries;
    };
    for file in files.flatten() {
        let path = file.path();
        let name = file.file_name();
        let name = name.to_string_lossy();
        if !name.ends_with(".json") || name.contains(".tokens.") {
            continue;
        }
        let hash = name.trim_end_matches(".json");
        let meta_path = path;
        let tokens_path = cache_dir.join(format!("{hash}.tokens.json"));
        let Some(metadata) = read_json::<CachedMetadata>(&meta_path) else { continue };
        if metadata.server_url.as_deref().is_none_or(str::is_empty) {
            continue;
        }
        let Some(tokens) = read_json::<CachedTokens>(&tokens_path) else { continue };
        let tokens_mtime_ms = fs::metadata(&tokens_path)
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as f64)
            .unwrap_or(0.0);
        entries.push(CacheEntry { meta_path, tokens_path, metadata, tokens, tokens_mtime_ms });
    }
    entries
}

fn delete_pair(entry: &CacheEntry) -> bool {
    let mut removed = false;
    if fs::remove_file(&entry.tokens_path).is_ok() {
        removed = true;
    }
    if fs::remove_file(&entry.meta_path).is_ok() {
        removed = true;
    }
    removed
}

fn dedup(entries: Vec<CacheEntry>, result: &mut MaintenancePassResult) -> Vec<CacheEntry> {
    let mut by_url: HashMap<String, Vec<CacheEntry>> = HashMap::new();
    for entry in entries {
        if let Some(url) = entry.metadata.server_url.clone() {
            by_url.entry(url).or_default().push(entry);
        }
    }
    result.dedup.groups = by_url.len();
    let mut survivors = Vec::new();
    for group in by_url.values_mut() {
        if group.len() == 1 {
            survivors.push(group.remove(0));
            continue;
        }
        group.sort_by(|a, b| {
            b.tokens
                .expires_at
                .unwrap_or(-1.0)
                .partial_cmp(&a.tokens.expires_at.unwrap_or(-1.0))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    b.tokens_mtime_ms
                        .partial_cmp(&a.tokens_mtime_ms)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
        });
        let keep = group.remove(0);
        for drop in group {
            if delete_pair(&drop) {
                result.dedup.duplicates_removed += 1;
            }
        }
        survivors.push(keep);
    }
    survivors
}

pub async fn run_maintenance_pass(options: MaintenancePassOptions) -> MaintenancePassResult {
    let mut result = MaintenancePassResult::default();
    if !options.cache_dir.exists() {
        return result;
    }
    let skipped: HashSet<String> = options.skip_server_urls.into_iter().collect();
    let entries = load_cache_entries(&options.cache_dir)
        .into_iter()
        .filter(|entry| {
            entry.metadata.server_url.as_deref().is_none_or(|url| !skipped.contains(url))
        })
        .collect();
    let survivors = dedup(entries, &mut result);
    let now_sec = (options.now_ms / 1000.0).floor();
    let window = options.expiry_window_seconds;
    let client = reqwest::Client::new();

    for entry in survivors {
        let (Some(refresh_token), Some(expires_at), Some(client_id)) = (
            entry.tokens.refresh_token.as_deref(),
            entry.tokens.expires_at,
            entry.metadata.client_id.as_deref(),
        ) else {
            continue;
        };
        if expires_at - now_sec > window {
            continue;
        }
        let Some(authority) =
            aad_token_endpoint(entry.metadata.authorization_server_url.as_deref())
        else {
            continue;
        };
        let authority =
            authority.strip_suffix("/oauth2/v2.0/token").unwrap_or(&authority).to_owned();
        result.refresh.attempted += 1;
        let scope = compose_refresh_scope(entry.tokens.scope.as_deref());
        let body = format!(
            "client_id={}&grant_type=refresh_token&refresh_token={}&scope={}",
            url::form_urlencoded::byte_serialize(client_id.as_bytes()).collect::<String>(),
            url::form_urlencoded::byte_serialize(refresh_token.as_bytes()).collect::<String>(),
            url::form_urlencoded::byte_serialize(scope.as_bytes()).collect::<String>(),
        );
        let response = client
            .post(&authority)
            .header("content-type", "application/x-www-form-urlencoded")
            .body(body)
            .send()
            .await;
        match response {
            Ok(response) => {
                let status = response.status();
                let text = response.text().await.unwrap_or_default();
                if status.is_success() {
                    if let Ok(json) = serde_json::from_str::<Value>(&text) {
                        let access_token =
                            json["accessToken"].as_str().or_else(|| json["access_token"].as_str());
                        let expires_in =
                            json["expiresIn"].as_f64().or_else(|| json["expires_in"].as_f64());
                        if let (Some(access_token), Some(expires_in)) = (access_token, expires_in) {
                            let refresh_token = json["refreshToken"]
                                .as_str()
                                .or_else(|| json["refresh_token"].as_str())
                                .unwrap_or(refresh_token);
                            let scope = json["scope"]
                                .as_str()
                                .unwrap_or(entry.tokens.scope.as_deref().unwrap_or(""));
                            let updated = CachedTokens {
                                access_token: Some(access_token.to_owned()),
                                expires_at: Some(now_sec + expires_in),
                                refresh_token: Some(refresh_token.to_owned()),
                                scope: Some(scope.to_owned()),
                            };
                            let text =
                                serde_json::to_string(&updated).unwrap_or_else(|_| "{}".to_owned());
                            if fs::write(&entry.tokens_path, text).is_ok() {
                                result.refresh.succeeded += 1;
                            } else {
                                result.refresh.transient_failures += 1;
                            }
                            continue;
                        }
                    }
                    result.refresh.transient_failures += 1;
                } else if status.as_u16() < 500 {
                    let rejection = serde_json::from_str::<Value>(&text)
                        .ok()
                        .and_then(|json| json["error"].as_str().map(str::to_owned))
                        .or_else(|| (!text.is_empty()).then(|| text.clone()));
                    if rejection.is_some() {
                        delete_pair(&entry);
                        result.refresh.invalidated += 1;
                    } else {
                        result.refresh.transient_failures += 1;
                    }
                } else {
                    result.refresh.transient_failures += 1;
                }
            }
            Err(_) => result.refresh.transient_failures += 1,
        }
    }
    result
}
