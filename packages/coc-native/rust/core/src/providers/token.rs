//! Azure DevOps access tokens through one reused authentication lifetime per
//! data dir and account (`ado-token-resolver.ts`).
//!
//! The actual token acquisition (the Azure CLI through the SDK's
//! `MicrosoftTokenProvider`) stays with the caller as a [`TokenFetcher`]. This
//! layer reuses the last token until near expiry, re-confirms it in the
//! background at most once a minute (stale-while-revalidate), shares one
//! in-flight acquisition per scope, and drops everything on dispose.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use super::error::{ProviderError, ProviderResult};

/// Azure DevOps resource ID for OAuth token requests.
pub const ADO_RESOURCE_ID: &str = "499b84ac-1321-427f-aa17-267ca6975798";

/// A token is reused until this close to its expiry, then renewed. Matches the
/// native provider's own `expiryMarginSeconds`.
pub const EXPIRY_MARGIN_MS: i64 = 300_000;

/// How often a reused token re-asks the fetcher, which re-checks the active
/// Azure CLI account (a CLI process start behind one lock, too slow per request).
pub const ACCOUNT_RECHECK_MS: i64 = 60_000;

/// An explicit Azure CLI account (from the connected-accounts registry).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdoCliAccount {
    pub upn: String,
    pub tenant: String,
    pub subscription: String,
}

#[derive(Clone, Debug, Default)]
pub struct ResolveAdoAccessTokenOptions {
    /// Host data directory identifying the shared authentication lifetime.
    pub data_dir: Option<PathBuf>,
    /// Ask the Azure CLI for this account's token. `None`: the account
    /// `az account set` points at.
    pub account: Option<AdoCliAccount>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdoAccountInfo {
    pub upn: String,
    pub display_name: String,
    /// ADO identity GUID, distinct from the Microsoft account selector.
    pub ado_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedAdoAccessToken {
    pub token: String,
    /// Epoch milliseconds.
    pub expires_at: i64,
    pub account: AdoAccountInfo,
}

/// What the fetcher is asked for. `namespace` is stable for the life of one
/// scope (`coc-ado-<unique>`): the caller keeps one long-lived provider per
/// namespace and drops it on the [`TokenDisposer`] call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenRequest {
    pub namespace: String,
    /// `None`: the active Azure CLI account.
    pub account: Option<AdoCliAccount>,
    pub resource: String,
    pub expiry_margin_seconds: u64,
}

/// A token as the native provider returns it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccessToken {
    pub access_token: String,
    /// Epoch milliseconds.
    pub expires_at: i64,
    /// The account the token belongs to (its id / UPN).
    pub account_id: String,
}

pub type TokenFetcher = Arc<
    dyn Fn(TokenRequest) -> Pin<Box<dyn Future<Output = Result<AccessToken, ProviderError>> + Send>>
        + Send
        + Sync,
>;

/// Called with the namespace when a scope's lifetime ends.
pub type TokenDisposer = Arc<dyn Fn(&str) + Send + Sync>;

pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

pub struct TokenResolverOptions {
    /// Epoch milliseconds; default the system clock.
    pub clock: Clock,
    /// The data dir when a call gives none: `COC_DATA_DIR`, else `~/.coc`.
    pub default_data_dir: Arc<dyn Fn() -> PathBuf + Send + Sync>,
    pub on_dispose: Option<TokenDisposer>,
}

impl Default for TokenResolverOptions {
    fn default() -> Self {
        TokenResolverOptions {
            clock: Arc::new(|| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| d.as_millis() as i64)
            }),
            default_data_dir: Arc::new(|| {
                if let Some(dir) = std::env::var_os("COC_DATA_DIR").filter(|d| !d.is_empty()) {
                    return PathBuf::from(dir);
                }
                let home = std::env::var_os("HOME")
                    .or_else(|| std::env::var_os("USERPROFILE"))
                    .map(PathBuf::from)
                    .unwrap_or_default();
                home.join(".coc")
            }),
            on_dispose: None,
        }
    }
}

type Outcome = Option<ProviderResult<ResolvedAdoAccessToken>>;

#[derive(Default)]
struct HostState {
    /// Last token returned, while it is still usable.
    cached: Option<ResolvedAdoAccessToken>,
    /// When the fetcher last confirmed `cached` (and the active account).
    confirmed_at: i64,
    /// The one acquisition in flight; concurrent callers share it.
    inflight: Option<watch::Receiver<Outcome>>,
}

struct HostAuth {
    namespace: String,
    account: Option<AdoCliAccount>,
    state: Mutex<HostState>,
}

struct Inner {
    fetcher: TokenFetcher,
    options: TokenResolverOptions,
    hosts: Mutex<HashMap<String, Arc<HostAuth>>>,
}

/// The shared resolver; cheap to clone.
#[derive(Clone)]
pub struct AdoTokenResolver {
    inner: Arc<Inner>,
}

static NAMESPACE_COUNTER: AtomicU64 = AtomicU64::new(0);

fn new_namespace() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let n = NAMESPACE_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("coc-ado-{:x}-{:x}-{:x}", std::process::id(), nanos, n)
}

/// `path.resolve`: absolute and lexically normalized.
pub fn resolve_path(path: &Path) -> String {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    let mut out = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy().into_owned()
}

impl AdoTokenResolver {
    pub fn new(fetcher: TokenFetcher) -> Self {
        Self::with_options(fetcher, TokenResolverOptions::default())
    }

    pub fn with_options(fetcher: TokenFetcher, options: TokenResolverOptions) -> Self {
        AdoTokenResolver {
            inner: Arc::new(Inner { fetcher, options, hosts: Mutex::new(HashMap::new()) }),
        }
    }

    fn resolve_scope(&self, data_dir: Option<&Path>) -> String {
        match data_dir {
            Some(dir) => resolve_path(dir),
            None => resolve_path(&(self.inner.options.default_data_dir)()),
        }
    }

    /// One authentication lifetime per data dir and account (`<dir>` alone =
    /// active account).
    fn scope_key(&self, data_dir: Option<&Path>, account: Option<&AdoCliAccount>) -> String {
        let dir = self.resolve_scope(data_dir);
        match account {
            Some(a) => format!(
                "{dir}\0{}\0{}\0{}",
                a.upn.to_lowercase(),
                a.tenant.to_lowercase(),
                a.subscription.to_lowercase()
            ),
            None => dir,
        }
    }

    fn host_for(&self, scope: &str, account: Option<&AdoCliAccount>) -> Arc<HostAuth> {
        self.inner
            .hosts
            .lock()
            .entry(scope.to_string())
            .or_insert_with(|| {
                Arc::new(HostAuth {
                    namespace: new_namespace(),
                    account: account.cloned(),
                    state: Mutex::new(HostState::default()),
                })
            })
            .clone()
    }

    fn now(&self) -> i64 {
        (self.inner.options.clock)()
    }

    /// One fetcher call per host at a time; its result (or error) replaces the cache.
    fn ask(&self, scope: &str, host: &Arc<HostAuth>) -> watch::Receiver<Outcome> {
        let mut state = host.state.lock();
        if let Some(rx) = &state.inflight {
            return rx.clone();
        }
        let (tx, rx) = watch::channel(None);
        state.inflight = Some(rx.clone());
        drop(state);
        let this = self.clone();
        let scope = scope.to_string();
        let host = host.clone();
        let request = TokenRequest {
            namespace: host.namespace.clone(),
            account: host.account.clone(),
            resource: ADO_RESOURCE_ID.to_string(),
            expiry_margin_seconds: (EXPIRY_MARGIN_MS / 1000) as u64,
        };
        tokio::spawn(async move {
            let fetch = (this.inner.fetcher)(request);
            let result = match tokio::spawn(fetch).await {
                Ok(result) => result,
                Err(_) => Err(ProviderError::other("Token acquisition failed")),
            };
            let outcome = {
                let mut state = host.state.lock();
                // Disposal revokes even a token acquisition that completes late.
                let live = this
                    .inner
                    .hosts
                    .lock()
                    .get(&scope)
                    .is_some_and(|current| Arc::ptr_eq(current, &host));
                let outcome = match result {
                    Ok(token) if live => {
                        let resolved = ResolvedAdoAccessToken {
                            token: token.access_token,
                            expires_at: token.expires_at,
                            account: AdoAccountInfo {
                                upn: token.account_id.clone(),
                                display_name: token.account_id,
                                ado_id: None,
                            },
                        };
                        state.cached = Some(resolved.clone());
                        state.confirmed_at = this.now();
                        Ok(resolved)
                    }
                    Ok(_) => {
                        state.cached = None;
                        Err(ProviderError::Auth {
                            message: "Disposed".into(),
                            code: "Disposed".into(),
                        })
                    }
                    // A failed check (signed out, account switched, ...) must reach
                    // the next caller instead of a token for the wrong account.
                    Err(error) => {
                        state.cached = None;
                        Err(error)
                    }
                };
                state.inflight = None;
                outcome
            };
            tx.send_replace(Some(outcome));
        });
        rx
    }

    async fn wait(mut rx: watch::Receiver<Outcome>) -> ProviderResult<ResolvedAdoAccessToken> {
        match rx.wait_for(|v| v.is_some()).await {
            Ok(value) => value.clone().unwrap_or_else(|| Err(ProviderError::other("No result"))),
            Err(_) => Err(ProviderError::other("Token acquisition failed")),
        }
    }

    /// All workspaces on a host share one provider. Reuses the last token until
    /// near expiry and re-confirms it in the background at most once a minute.
    pub async fn resolve(
        &self,
        options: &ResolveAdoAccessTokenOptions,
    ) -> ProviderResult<ResolvedAdoAccessToken> {
        let scope = self.scope_key(options.data_dir.as_deref(), options.account.as_ref());
        let host = self.host_for(&scope, options.account.as_ref());
        let now = self.now();
        let reuse = {
            let state = host.state.lock();
            match &state.cached {
                Some(cached) if now < cached.expires_at - EXPIRY_MARGIN_MS => Some((
                    cached.clone(),
                    now - state.confirmed_at >= ACCOUNT_RECHECK_MS && state.inflight.is_none(),
                )),
                _ => None,
            }
        };
        if let Some((cached, recheck)) = reuse {
            if recheck {
                // A failure reaches the next caller via the cleared cache.
                self.ask(&scope, &host);
            }
            return Ok(cached);
        }
        Self::wait(self.ask(&scope, &host)).await
    }

    pub async fn resolve_value(
        &self,
        options: &ResolveAdoAccessTokenOptions,
    ) -> ProviderResult<String> {
        Ok(self.resolve(options).await?.token)
    }

    /// Start acquiring a token in the background when none is held yet; a
    /// failure is left for the next real caller to report.
    pub fn warm(&self, options: &ResolveAdoAccessTokenOptions) {
        let scope = self.scope_key(options.data_dir.as_deref(), options.account.as_ref());
        let host = self.host_for(&scope, options.account.as_ref());
        {
            let state = host.state.lock();
            if state.cached.is_some() || state.inflight.is_some() {
                return;
            }
        }
        self.ask(&scope, &host);
    }

    /// Forget the reused token (e.g. after Azure DevOps answered 401).
    pub fn invalidate(&self, data_dir: Option<&Path>, account: Option<&AdoCliAccount>) {
        let scope = self.scope_key(data_dir, account);
        let host = self.inner.hosts.lock().get(&scope).cloned();
        if let Some(host) = host {
            let mut state = host.state.lock();
            state.cached = None;
            state.confirmed_at = 0;
        }
    }

    /// End the authentication lifetime of a data dir (all its accounts); a
    /// subsequent call selects an account afresh.
    pub fn dispose(&self, data_dir: Option<&Path>) {
        let dir = self.resolve_scope(data_dir);
        let prefix = format!("{dir}\0");
        let removed: Vec<Arc<HostAuth>> = {
            let mut hosts = self.inner.hosts.lock();
            let keys: Vec<String> =
                hosts.keys().filter(|k| **k == dir || k.starts_with(&prefix)).cloned().collect();
            keys.into_iter().filter_map(|k| hosts.remove(&k)).collect()
        };
        self.dispose_hosts(removed);
    }

    /// Dispose every scope (tests, shutdown).
    pub fn reset(&self) {
        let removed: Vec<Arc<HostAuth>> =
            self.inner.hosts.lock().drain().map(|(_, host)| host).collect();
        self.dispose_hosts(removed);
    }

    fn dispose_hosts(&self, hosts: Vec<Arc<HostAuth>>) {
        if let Some(hook) = &self.inner.options.on_dispose {
            for host in hosts {
                hook(&host.namespace);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::atomic::AtomicI64;
    use tokio::sync::oneshot;

    const EXPIRES: i64 = 1_700_003_600_000;

    fn token() -> AccessToken {
        AccessToken {
            access_token: "test-access-token".into(),
            expires_at: EXPIRES,
            account_id: "account@example.test".into(),
        }
    }

    enum Step {
        Now(ProviderResult<AccessToken>),
        Gated(oneshot::Receiver<ProviderResult<AccessToken>>),
    }

    struct Harness {
        resolver: AdoTokenResolver,
        clock: Arc<AtomicI64>,
        requests: Arc<Mutex<Vec<TokenRequest>>>,
        script: Arc<Mutex<VecDeque<Step>>>,
        disposed: Arc<Mutex<Vec<String>>>,
    }

    fn harness() -> Harness {
        let clock = Arc::new(AtomicI64::new(1_700_000_000_000));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let script: Arc<Mutex<VecDeque<Step>>> = Default::default();
        let disposed = Arc::new(Mutex::new(Vec::new()));
        let (r, s) = (requests.clone(), script.clone());
        let fetcher: TokenFetcher = Arc::new(move |request| {
            r.lock().push(request);
            let step = s.lock().pop_front();
            Box::pin(async move {
                match step {
                    None => Ok(token()),
                    Some(Step::Now(result)) => result,
                    Some(Step::Gated(rx)) => rx.await.unwrap(),
                }
            })
        });
        let (c, d) = (clock.clone(), disposed.clone());
        let resolver = AdoTokenResolver::with_options(
            fetcher,
            TokenResolverOptions {
                clock: Arc::new(move || c.load(Ordering::SeqCst)),
                default_data_dir: Arc::new(|| PathBuf::from("/default-data")),
                on_dispose: Some(Arc::new(move |ns| d.lock().push(ns.to_string()))),
            },
        );
        Harness { resolver, clock, requests, script, disposed }
    }

    impl Harness {
        fn calls(&self) -> usize {
            self.requests.lock().len()
        }
        async fn value(&self) -> ProviderResult<String> {
            self.resolver.resolve_value(&Default::default()).await
        }
        async fn calls_reach(&self, n: usize) {
            for _ in 0..200 {
                if self.calls() >= n {
                    break;
                }
                tokio::task::yield_now().await;
            }
            assert!(self.calls() >= n);
        }
        async fn settle(&self) {
            for _ in 0..50 {
                tokio::task::yield_now().await;
            }
        }
    }

    fn login_required() -> ProviderError {
        ProviderError::other("LoginRequired")
    }

    #[tokio::test]
    async fn requests_active_account_ado_resource_and_margin() {
        let h = harness();
        let got = h.resolver.resolve(&Default::default()).await.unwrap();
        assert_eq!(
            got,
            ResolvedAdoAccessToken {
                token: "test-access-token".into(),
                expires_at: EXPIRES,
                account: AdoAccountInfo {
                    upn: "account@example.test".into(),
                    display_name: "account@example.test".into(),
                    ado_id: None
                },
            }
        );
        let requests = h.requests.lock();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].namespace.starts_with("coc-ado-"));
        assert_eq!(requests[0].account, None);
        assert_eq!(requests[0].resource, ADO_RESOURCE_ID);
        assert_eq!(requests[0].expiry_margin_seconds, 300);
    }

    #[tokio::test]
    async fn explicit_account_is_kept_apart_from_the_active_account() {
        let h = harness();
        let account = AdoCliAccount {
            upn: "alice@contoso.test".into(),
            tenant: "tenant-a".into(),
            subscription: "sub-a".into(),
        };
        let with = |a: &AdoCliAccount| ResolveAdoAccessTokenOptions {
            data_dir: None,
            account: Some(a.clone()),
        };
        h.resolver.resolve_value(&with(&account)).await.unwrap();
        h.resolver
            .resolve_value(&with(&AdoCliAccount {
                upn: "ALICE@contoso.test".into(),
                ..account.clone()
            }))
            .await
            .unwrap();
        h.value().await.unwrap();
        assert_eq!(h.calls(), 2);
        assert_eq!(h.requests.lock()[0].account, Some(account));
        h.resolver.dispose(None);
        assert_eq!(h.disposed.lock().len(), 2);
    }

    #[tokio::test]
    async fn concurrent_callers_share_one_call() {
        let h = harness();
        let (a, b, c) = tokio::join!(h.value(), h.value(), h.value());
        assert_eq!(
            (a.unwrap(), b.unwrap(), c.unwrap()),
            (token().access_token, token().access_token, token().access_token)
        );
        assert_eq!(h.calls(), 1);
    }

    #[tokio::test]
    async fn reuses_a_confirmed_token() {
        let h = harness();
        h.value().await.unwrap();
        h.clock.fetch_add(30_000, Ordering::SeqCst);
        h.value().await.unwrap();
        h.value().await.unwrap();
        assert_eq!(h.calls(), 1);
    }

    #[tokio::test]
    async fn rechecks_in_the_background_at_most_once_a_minute() {
        let h = harness();
        h.value().await.unwrap();
        h.clock.fetch_add(61_000, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        h.script.lock().push_back(Step::Gated(rx));
        assert_eq!(h.value().await.unwrap(), "test-access-token");
        assert_eq!(h.value().await.unwrap(), "test-access-token");
        h.settle().await;
        assert_eq!(h.calls(), 2);
        tx.send(Ok(AccessToken { access_token: "reconfirmed-token".into(), ..token() })).unwrap();
        h.settle().await;
        assert_eq!(h.value().await.unwrap(), "reconfirmed-token");
        assert_eq!(h.calls(), 2);
    }

    #[tokio::test]
    async fn renews_inside_the_expiry_margin() {
        let h = harness();
        h.value().await.unwrap();
        h.script.lock().push_back(Step::Now(Ok(AccessToken {
            access_token: "renewed-token".into(),
            expires_at: EXPIRES + 3_600_000,
            ..token()
        })));
        h.clock.store(EXPIRES - 299_000, Ordering::SeqCst);
        let got = h.resolver.resolve(&Default::default()).await.unwrap();
        assert_eq!((got.token.as_str(), got.expires_at), ("renewed-token", EXPIRES + 3_600_000));
        assert_eq!(h.calls(), 2);
    }

    #[tokio::test]
    async fn failed_background_recheck_reaches_the_next_caller() {
        let h = harness();
        h.value().await.unwrap();
        h.clock.fetch_add(61_000, Ordering::SeqCst);
        h.script.lock().push_back(Step::Now(Err(login_required())));
        assert_eq!(h.value().await.unwrap(), "test-access-token");
        h.calls_reach(2).await;
        h.settle().await;
        h.script.lock().push_back(Step::Now(Err(login_required())));
        assert_eq!(h.value().await.unwrap_err(), login_required());
        assert_eq!(h.calls(), 3);
    }

    #[tokio::test]
    async fn invalidate_drops_the_reused_token() {
        let h = harness();
        h.value().await.unwrap();
        h.resolver.invalidate(None, None);
        h.value().await.unwrap();
        assert_eq!(h.calls(), 2);
    }

    #[tokio::test]
    async fn warm_starts_one_acquisition_the_first_caller_shares() {
        let h = harness();
        let (tx, rx) = oneshot::channel();
        h.script.lock().push_back(Step::Gated(rx));
        h.resolver.warm(&Default::default());
        h.resolver.warm(&Default::default());
        h.calls_reach(1).await;
        let first = tokio::spawn({
            let r = h.resolver.clone();
            async move { r.resolve_value(&Default::default()).await }
        });
        h.settle().await;
        assert_eq!(h.calls(), 1);
        tx.send(Ok(token())).unwrap();
        assert_eq!(first.await.unwrap().unwrap(), "test-access-token");
        h.resolver.warm(&Default::default());
        h.settle().await;
        assert_eq!(h.calls(), 1);
    }

    #[tokio::test]
    async fn failed_warm_up_is_reported_by_the_next_caller() {
        let h = harness();
        h.script.lock().push_back(Step::Now(Err(login_required())));
        h.resolver.warm(&Default::default());
        h.calls_reach(1).await;
        h.settle().await;
        h.script.lock().push_back(Step::Now(Err(login_required())));
        assert_eq!(h.value().await.unwrap_err(), login_required());
    }

    #[tokio::test]
    async fn data_dirs_are_normalized_and_isolated() {
        let h = harness();
        let opts = |p: &str| ResolveAdoAccessTokenOptions {
            data_dir: Some(PathBuf::from(p)),
            account: None,
        };
        h.value().await.unwrap();
        h.resolver.resolve_value(&opts("/default-data/nested/..")).await.unwrap();
        assert_eq!(h.calls(), 1);
        h.resolver.resolve_value(&opts("/host-one")).await.unwrap();
        h.resolver.resolve_value(&opts("/host-two")).await.unwrap();
        let requests = h.requests.lock();
        assert_eq!(requests.len(), 3);
        assert_ne!(requests[1].namespace, requests[2].namespace);
    }

    #[tokio::test]
    async fn errors_are_preserved_without_retry() {
        let h = harness();
        for code in ["LoginRequired", "AccountMismatch", "TokenExpired", "TimedOut", "Cancelled"] {
            let before = h.calls();
            h.script.lock().push_back(Step::Now(Err(ProviderError::other(code))));
            assert_eq!(h.value().await.unwrap_err(), ProviderError::other(code));
            assert_eq!(h.calls(), before + 1);
        }
    }

    #[tokio::test]
    async fn dispose_is_scoped_and_selects_afresh() {
        let h = harness();
        let opts = |p: &str| ResolveAdoAccessTokenOptions {
            data_dir: Some(PathBuf::from(p)),
            account: None,
        };
        h.resolver.resolve_value(&opts("/host-one")).await.unwrap();
        h.resolver.resolve_value(&opts("/host-two")).await.unwrap();
        let first_ns = h.requests.lock()[0].namespace.clone();
        h.resolver.dispose(Some(Path::new("/host-one")));
        h.resolver.dispose(Some(Path::new("/host-one")));
        assert_eq!(*h.disposed.lock(), vec![first_ns.clone()]);
        h.resolver.resolve_value(&opts("/host-two")).await.unwrap();
        assert_eq!(h.calls(), 2);
        h.resolver.resolve_value(&opts("/host-one")).await.unwrap();
        assert_eq!(h.calls(), 3);
        assert_ne!(h.requests.lock()[2].namespace, first_ns);
    }

    #[tokio::test]
    async fn late_acquisition_after_dispose_is_rejected() {
        let h = harness();
        let (tx, rx) = oneshot::channel();
        h.script.lock().push_back(Step::Gated(rx));
        let pending = tokio::spawn({
            let r = h.resolver.clone();
            async move { r.resolve_value(&Default::default()).await }
        });
        h.calls_reach(1).await;
        h.resolver.dispose(None);
        tx.send(Ok(token())).unwrap();
        assert_eq!(
            pending.await.unwrap().unwrap_err(),
            ProviderError::Auth { message: "Disposed".into(), code: "Disposed".into() }
        );
        assert_eq!(h.disposed.lock().len(), 1);
    }

    #[tokio::test]
    async fn account_mismatch_does_not_switch_identities() {
        let h = harness();
        h.value().await.unwrap();
        h.clock.fetch_add(61_000, Ordering::SeqCst);
        let mismatch = ProviderError::other("AccountMismatch");
        for _ in 0..3 {
            h.script.lock().push_back(Step::Now(Err(mismatch.clone())));
        }
        h.value().await.unwrap();
        h.calls_reach(2).await;
        h.settle().await;
        assert_eq!(h.value().await.unwrap_err(), mismatch);
        assert_eq!(h.value().await.unwrap_err(), mismatch);
        let requests = h.requests.lock();
        assert!(requests.iter().all(|r| r.namespace == requests[0].namespace));
    }
}
