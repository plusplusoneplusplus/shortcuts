use std::collections::{HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// How long Microsoft gets to answer, so that a pass always ends.
const EXCHANGE_TIMEOUT: Duration = Duration::from_secs(30);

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
    let prefix = "https://login.microsoftonline.com/";
    if !lower.starts_with(prefix) {
        return None;
    }
    let prefix_len = prefix.len();
    let authority_tail = &url[prefix_len..];
    let tenant = authority_tail.split('/').next()?.trim_end_matches('/');
    if tenant.is_empty() {
        return None;
    }
    Some(format!("{}{tenant}/oauth2/v2.0/token", &url[..prefix_len]))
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
            if delete_pair(drop) {
                result.dedup.duplicates_removed += 1;
            }
        }
        survivors.push(keep);
    }
    survivors
}

pub async fn run_maintenance_pass(options: MaintenancePassOptions) -> MaintenancePassResult {
    let client = reqwest::Client::new();
    run_maintenance_pass_with_exchange(options, |endpoint, body| {
        let client = client.clone();
        async move {
            let response = client
                .post(endpoint)
                .header("content-type", "application/x-www-form-urlencoded")
                .body(body)
                .timeout(EXCHANGE_TIMEOUT)
                .send()
                .await
                .map_err(|_| ())?;
            let status = response.status().as_u16();
            let text = response.text().await.map_err(|_| ())?;
            Ok((status, text))
        }
    })
    .await
}

async fn run_maintenance_pass_with_exchange<F, Fut>(
    options: MaintenancePassOptions,
    mut exchange: F,
) -> MaintenancePassResult
where
    F: FnMut(String, String) -> Fut,
    Fut: Future<Output = Result<(u16, String), ()>>,
{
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
    for entry in survivors {
        let (Some(refresh_token), Some(expires_at), Some(client_id)) = (
            entry.tokens.refresh_token.as_deref(),
            entry.tokens.expires_at,
            entry.metadata.client_id.as_deref(),
        ) else {
            continue;
        };
        if refresh_token.is_empty() || client_id.is_empty() {
            continue;
        }
        if expires_at - now_sec > window {
            continue;
        }
        let Some(authority) =
            aad_token_endpoint(entry.metadata.authorization_server_url.as_deref())
        else {
            continue;
        };
        result.refresh.attempted += 1;
        let scope = compose_refresh_scope(entry.tokens.scope.as_deref());
        let body = format!(
            "client_id={}&grant_type=refresh_token&refresh_token={}&scope={}",
            url::form_urlencoded::byte_serialize(client_id.as_bytes()).collect::<String>(),
            url::form_urlencoded::byte_serialize(refresh_token.as_bytes()).collect::<String>(),
            url::form_urlencoded::byte_serialize(scope.as_bytes()).collect::<String>(),
        );
        let response = exchange(authority, body).await;
        match response {
            Ok((status, text)) => {
                if (200..300).contains(&status) {
                    if let Ok(json) = serde_json::from_str::<Value>(&text) {
                        let access_token =
                            json["accessToken"].as_str().or_else(|| json["access_token"].as_str());
                        let expires_in =
                            json["expiresIn"].as_f64().or_else(|| json["expires_in"].as_f64());
                        if let (Some(access_token), Some(expires_in)) = (access_token, expires_in) {
                            let refresh_token = json["refreshToken"]
                                .as_str()
                                .or_else(|| json["refresh_token"].as_str())
                                .filter(|token| !token.is_empty())
                                .unwrap_or(refresh_token);
                            let scope = json["scope"]
                                .as_str()
                                .map(str::to_owned)
                                .or_else(|| entry.tokens.scope.clone());
                            let updated = CachedTokens {
                                access_token: Some(access_token.to_owned()),
                                expires_at: Some(now_sec + expires_in),
                                refresh_token: Some(refresh_token.to_owned()),
                                scope,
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
                } else if status < 500 {
                    let rejection = serde_json::from_str::<Value>(&text)
                        .ok()
                        .and_then(|json| json["error"].as_str().map(str::to_owned));
                    if rejection.as_deref().is_some_and(|code| {
                        matches!(
                            code,
                            "invalid_grant" | "interaction_required" | "consent_required"
                        )
                    }) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;
    use std::time::UNIX_EPOCH;

    const NOW: f64 = 1_700_000_000.0;
    const SERVER: &str = "https://mcp.example.com/v1";
    const ENDPOINT: &str = "https://login.microsoftonline.com/tenant/oauth2/v2.0/token";

    fn seed(dir: &Path, name: &str, server: &str, expires: f64, refresh: &str) {
        fs::write(
            dir.join(format!("{name}.json")),
            json!({"serverUrl": server, "authorizationServerUrl": "https://login.microsoftonline.com/tenant/v2.0", "clientId": "client"}).to_string(),
        ).unwrap();
        fs::write(
            dir.join(format!("{name}.tokens.json")),
            json!({"accessToken":"old-access", "expiresAt":expires, "refreshToken":refresh, "scope":"api://fixture/.default"}).to_string(),
        ).unwrap();
    }

    fn options(dir: &Path) -> MaintenancePassOptions {
        MaintenancePassOptions {
            cache_dir: dir.to_owned(),
            now_ms: NOW * 1000.0,
            expiry_window_seconds: 600.0,
            ..Default::default()
        }
    }

    async fn pass(dir: &Path, calls: &RefCell<Vec<(String, String)>>) -> MaintenancePassResult {
        run_maintenance_pass_with_exchange(options(dir), |url, body| {
            calls.borrow_mut().push((url, body));
            async {
                Ok((
                    200,
                    json!({"access_token":"new-access", "expires_in":3600,
                    "refresh_token":"rotated", "scope":"api://fixture/read"})
                    .to_string(),
                ))
            }
        })
        .await
    }

    #[tokio::test]
    async fn leaves_far_from_expiry_untouched() {
        let dir = tempfile::tempdir().unwrap();
        seed(dir.path(), "a", SERVER, NOW + 3600.0, "old-refresh");
        let file = dir.path().join("a.tokens.json");
        let before = fs::read(&file).unwrap();
        let calls = RefCell::new(Vec::new());
        let result = pass(dir.path(), &calls).await;
        assert_eq!(result.dedup.groups, 1);
        assert_eq!(result.refresh.attempted, 0);
        assert_eq!(fs::read(file).unwrap(), before);
        assert!(calls.borrow().is_empty());
    }

    #[tokio::test]
    async fn deduplicates_before_refreshing_latest_expiry() {
        let dir = tempfile::tempdir().unwrap();
        seed(dir.path(), "old", SERVER, NOW - 1.0, "old-refresh");
        seed(dir.path(), "middle", SERVER, NOW, "middle-refresh");
        seed(dir.path(), "keep", SERVER, NOW + 60.0, "survivor-refresh");
        let calls = RefCell::new(Vec::new());
        let result = pass(dir.path(), &calls).await;
        assert_eq!((result.dedup.groups, result.dedup.duplicates_removed), (1, 2));
        assert_eq!((result.refresh.attempted, result.refresh.succeeded), (1, 1));
        for name in ["old", "middle"] {
            assert!(!dir.path().join(format!("{name}.json")).exists());
            assert!(!dir.path().join(format!("{name}.tokens.json")).exists());
        }
        let calls = calls.borrow();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, ENDPOINT);
        let body: HashMap<_, _> =
            url::form_urlencoded::parse(calls[0].1.as_bytes()).into_owned().collect();
        assert_eq!(body["refresh_token"], "survivor-refresh");
        assert_eq!(body["client_id"], "client");
        assert_eq!(body["scope"], "api://fixture/.default offline_access");
    }

    #[tokio::test]
    async fn ties_use_token_file_mtime_and_different_urls_stay_separate() {
        let dir = tempfile::tempdir().unwrap();
        seed(dir.path(), "old", SERVER, NOW + 3600.0, "");
        seed(dir.path(), "new", SERVER, NOW + 3600.0, "");
        seed(dir.path(), "other", "https://other.example", NOW + 3600.0, "");
        for (name, seconds) in [("old", 100), ("new", 200)] {
            let file = fs::OpenOptions::new()
                .write(true)
                .open(dir.path().join(format!("{name}.tokens.json")))
                .unwrap();
            file.set_times(
                fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(seconds)),
            )
            .unwrap();
        }
        let result = pass(dir.path(), &RefCell::new(Vec::new())).await;
        assert_eq!((result.dedup.groups, result.dedup.duplicates_removed), (2, 1));
        assert!(!dir.path().join("old.tokens.json").exists());
        assert!(dir.path().join("new.tokens.json").exists());
        assert!(dir.path().join("other.tokens.json").exists());
    }

    #[tokio::test]
    async fn ignores_orphans_and_malformed_files_and_skips_servers() {
        let dir = tempfile::tempdir().unwrap();
        seed(dir.path(), "valid", SERVER, NOW + 3600.0, "");
        seed(dir.path(), "skip1", "https://skipped", NOW, "refresh");
        seed(dir.path(), "skip2", "https://skipped", NOW, "refresh");
        fs::write(dir.path().join("orphan.json"), r#"{"serverUrl":"https://orphan"}"#).unwrap();
        fs::write(dir.path().join("tokens-only.tokens.json"), "{}").unwrap();
        fs::write(dir.path().join("bad.json"), "{bad").unwrap();
        fs::write(dir.path().join("bad.tokens.json"), "{bad").unwrap();
        fs::write(dir.path().join("bad-token.json"), r#"{"serverUrl":"https://bad"}"#).unwrap();
        fs::write(dir.path().join("bad-token.tokens.json"), "{bad").unwrap();
        let calls = RefCell::new(Vec::new());
        let mut opts = options(dir.path());
        opts.skip_server_urls.push("https://skipped".into());
        let result = run_maintenance_pass_with_exchange(opts, |url, body| {
            calls.borrow_mut().push((url, body));
            async { Err(()) }
        })
        .await;
        assert_eq!((result.dedup.groups, result.dedup.duplicates_removed), (1, 0));
        assert!(calls.borrow().is_empty());
        for name in ["skip1", "skip2"] {
            assert!(dir.path().join(format!("{name}.tokens.json")).exists());
        }
    }

    #[tokio::test]
    async fn refreshes_at_boundary_and_persists_rotation_and_scope() {
        let dir = tempfile::tempdir().unwrap();
        seed(dir.path(), "a", SERVER, NOW + 600.0, "old-refresh");
        let calls = RefCell::new(Vec::new());
        let result = pass(dir.path(), &calls).await;
        assert_eq!((result.refresh.attempted, result.refresh.succeeded), (1, 1));
        let tokens: Value =
            serde_json::from_slice(&fs::read(dir.path().join("a.tokens.json")).unwrap()).unwrap();
        assert_eq!(
            tokens,
            json!({"accessToken":"new-access","expiresAt":NOW+3600.0,
            "refreshToken":"rotated","scope":"api://fixture/read"})
        );
        assert!(dir.path().join("a.json").exists());
    }

    #[tokio::test]
    async fn invalidates_only_terminal_rejections() {
        for (status, body, invalidated) in [
            (400, r#"{"error":"invalid_grant"}"#, true),
            (400, r#"{"error":"interaction_required"}"#, true),
            (400, r#"{"error":"consent_required"}"#, true),
            (400, r#"{"error":"invalid_scope"}"#, false),
            (400, "sensitive-provider-body", false),
            (503, r#"{"error":"invalid_grant"}"#, false),
        ] {
            let dir = tempfile::tempdir().unwrap();
            seed(dir.path(), "a", SERVER, NOW, "old-refresh");
            let file = dir.path().join("a.tokens.json");
            let before = fs::read(&file).unwrap();
            let result =
                run_maintenance_pass_with_exchange(options(dir.path()), |_, _| async move {
                    Ok((status, body.to_owned()))
                })
                .await;
            assert_eq!(result.refresh.invalidated, usize::from(invalidated), "{status} {body}");
            assert_eq!(result.refresh.transient_failures, usize::from(!invalidated));
            if invalidated {
                assert!(!file.exists());
                assert!(!dir.path().join("a.json").exists());
            } else {
                assert_eq!(fs::read(file).unwrap(), before);
            }
        }
    }

    #[test]
    fn accepts_only_microsoft_https_authorities() {
        assert_eq!(
            aad_token_endpoint(Some("https://login.microsoftonline.com/tenant/v2.0")).as_deref(),
            Some(ENDPOINT)
        );
        for url in [
            "http://login.microsoftonline.com/tenant",
            "https://evil.example/login.microsoftonline.com/tenant",
            "https://login.microsoftonline.com.evil.example/tenant",
            "https://login.microsoftonline.com/",
        ] {
            assert_eq!(aad_token_endpoint(Some(url)), None, "{url}");
        }
    }
}
