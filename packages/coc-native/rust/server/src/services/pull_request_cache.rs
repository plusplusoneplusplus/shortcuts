//! The in-memory read cache of `PullRequestService`: an entry with a lifetime
//! per key, and one provider read at a time per key that every concurrent
//! caller shares (coc's `repos/pr-read-cache.ts`). When an entry may be served
//! is decided by `coc_native_core::repos::rules`, as in Node.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use coc_native_core::ralph::json::Js;
use coc_native_core::repos::rules;
use tokio::sync::watch;

/// How long an entry stays.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Lifetime {
    pub ttl_ms: f64,
    /// Whether an expired entry still answers while it is read again.
    pub serve_stale: bool,
}

impl Lifetime {
    pub const fn ms(ttl_ms: f64) -> Self {
        Self { ttl_ms, serve_stale: true }
    }

    /// The lifetime a rule of `repos::rules` answers.
    pub fn from_rule(op: Vec<(&str, Js)>) -> Self {
        let life = rules::run(&Js::obj(op)).unwrap_or(Js::Null);
        Self {
            ttl_ms: life.prop("ttlMs").to_number(),
            serve_stale: !matches!(life.prop("serveStale"), Js::Bool(false)),
        }
    }
}

struct Entry<T> {
    data: Arc<T>,
    expires_at: f64,
    life: Lifetime,
    tag: Option<String>,
    /// When it was last stored or read, for [`Cache::bounded`].
    used: u64,
}

impl<T> Clone for Entry<T> {
    fn clone(&self) -> Self {
        Self { data: Arc::clone(&self.data), tag: self.tag.clone(), ..*self }
    }
}

type Shared<T, E> = watch::Receiver<Option<Result<Arc<T>, E>>>;

struct State<T, E> {
    entries: HashMap<String, Entry<T>>,
    reads: HashMap<String, Shared<T, E>>,
    uses: u64,
}

pub struct Cache<T, E> {
    state: Mutex<State<T, E>>,
    max: usize,
}

impl<T, E> Default for Cache<T, E> {
    fn default() -> Self {
        Self::bounded(usize::MAX)
    }
}

pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as f64
}

impl<T, E> Cache<T, E> {
    /// Keeps the `max` most recently used entries.
    pub fn bounded(max: usize) -> Self {
        let state = State { entries: HashMap::new(), reads: HashMap::new(), uses: 0 };
        Self { state: Mutex::new(state), max }
    }

    fn state(&self) -> MutexGuard<'_, State<T, E>> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn entry(&self, key: &str) -> Option<Entry<T>> {
        let mut state = self.state();
        state.uses += 1;
        let uses = state.uses;
        let entry = state.entries.get_mut(key)?;
        entry.used = uses;
        Some(entry.clone())
    }

    /// The entry of `key` that has not expired.
    pub fn fresh(&self, key: &str) -> Option<Arc<T>> {
        self.entry(key).filter(|entry| entry.expires_at > now_ms()).map(|entry| entry.data)
    }

    pub fn put(&self, key: &str, data: Arc<T>, life: Lifetime) {
        self.store(key, data, life, None);
    }

    fn store(&self, key: &str, data: Arc<T>, life: Lifetime, tag: Option<String>) {
        self.store_in(&mut self.state(), key, data, life, tag);
    }

    fn store_in(
        &self,
        state: &mut State<T, E>,
        key: &str,
        data: Arc<T>,
        life: Lifetime,
        tag: Option<String>,
    ) {
        state.uses += 1;
        let used = state.uses;
        let entry = Entry { data, expires_at: now_ms() + life.ttl_ms, life, tag, used };
        state.entries.insert(key.to_owned(), entry);
        if state.entries.len() > self.max {
            let oldest = state.entries.iter().min_by_key(|(_, entry)| entry.used);
            if let Some(oldest) = oldest.map(|(key, _)| key.clone()) {
                state.entries.remove(&oldest);
            }
        }
    }

    /// Drops the entry; a running read still fills it.
    pub fn forget(&self, key: &str) {
        self.state().entries.remove(key);
    }

    /// Start a fresh read without dropping the last successful entry.
    pub fn bypass(&self, key: &str) {
        self.state().reads.remove(key);
    }

    /// The source has changed: drops the entry, and a read that began before
    /// neither fills it nor answers later callers.
    pub fn invalidate(&self, key: &str) {
        let mut state = self.state();
        state.entries.remove(key);
        state.reads.remove(key);
    }

    /// [`Self::invalidate`] for every key.
    pub fn clear(&self) {
        let mut state = self.state();
        state.entries.clear();
        state.reads.clear();
    }
}

impl<T, E> Cache<T, E>
where
    T: Send + Sync + 'static,
    E: Clone + Send + Sync + From<String> + 'static,
{
    /// Reads `key` with `load` and keeps the result, or joins the read of it
    /// that is running. The read goes on when its callers have left.
    pub async fn load(
        self: &Arc<Self>,
        key: &str,
        tag: Option<String>,
        life: impl FnOnce(&T) -> Lifetime + Send + 'static,
        load: impl Future<Output = Result<T, E>> + Send + 'static,
    ) -> Result<Arc<T>, E> {
        let mut read = {
            let mut state = self.state();
            match state.reads.get(key) {
                // A read whose task died has closed its channel: start again.
                Some(read) if read.has_changed().is_ok() => read.clone(),
                _ => {
                    let (done, read) = watch::channel(None);
                    state.reads.insert(key.to_owned(), read.clone());
                    let (cache, key, own) = (Arc::clone(self), key.to_owned(), read.clone());
                    tokio::spawn(async move {
                        let result = load.await.map(Arc::new);
                        let entry = result.as_ref().ok().map(|data| (Arc::clone(data), life(data)));
                        {
                            let mut state = cache.state();
                            let current = state.reads.get(&key);
                            if current.is_some_and(|read| read.same_channel(&own)) {
                                state.reads.remove(&key);
                                if let Some((data, life)) = entry {
                                    cache.store_in(&mut state, &key, data, life, tag);
                                }
                            }
                        }
                        let _ = done.send(Some(result));
                    });
                    read
                }
            }
        };
        let result = match read.wait_for(Option::is_some).await {
            Ok(result) => result.clone(),
            Err(_) => None,
        };
        result.unwrap_or_else(|| Err(E::from("the read stopped".to_owned())))
    }

    /// Answers from the entry while it is fresh, and while it is a little too
    /// old, reading it again behind the caller; else waits for [`Self::load`].
    /// When that fails, a last known entry answers for another lifetime.
    /// `force` skips the entry; only an entry with this `tag` is used.
    pub async fn read_through(
        self: &Arc<Self>,
        key: &str,
        tag: Option<String>,
        force: bool,
        life: impl FnOnce(&T) -> Lifetime + Send + 'static,
        load: impl Future<Output = Result<T, E>> + Send + 'static,
    ) -> Result<Arc<T>, E> {
        let entry = if force { None } else { self.entry(key) };
        let (entry, stale) = match (use_of(entry.as_ref(), tag.as_deref(), force), entry) {
            (Use::Hit, Some(entry)) => return Ok(entry.data),
            (Use::Stale, Some(entry)) => (Some(entry), true),
            (Use::Expired, Some(entry)) => (Some(entry), false),
            _ => (None, false),
        };
        if stale {
            let known = entry.expect("a stale read has an entry");
            let data = Arc::clone(&known.data);
            let (cache, key) = (Arc::clone(self), key.to_owned());
            tokio::spawn(async move {
                if cache.load(&key, tag, life, load).await.is_err() {
                    cache.keep(&key, known);
                }
            });
            return Ok(data);
        }
        match (self.load(key, tag, life, load).await, entry) {
            (Err(_), Some(known)) => {
                let data = Arc::clone(&known.data);
                self.keep(key, known);
                Ok(data)
            }
            (result, _) => result,
        }
    }

    fn keep(&self, key: &str, entry: Entry<T>) {
        self.store(key, entry.data, entry.life, entry.tag);
    }
}

enum Use {
    Hit,
    Stale,
    Expired,
    Miss,
}

fn use_of<T>(entry: Option<&Entry<T>>, tag: Option<&str>, force: bool) -> Use {
    let facts = entry.map_or(Js::Null, |entry| {
        Js::obj(vec![
            ("expiresAt", Js::Num(entry.expires_at)),
            ("serveStale", Js::Bool(entry.life.serve_stale)),
            ("tag", Js::opt_str(entry.tag.as_deref())),
        ])
    });
    let op = Js::obj(vec![
        ("op", Js::str("cacheRead")),
        ("entry", facts),
        ("now", Js::Num(now_ms())),
        ("tag", Js::opt_str(tag)),
        ("force", Js::Bool(force)),
    ]);
    match rules::run(&op) {
        Ok(Js::Str(answer)) if answer == "hit" => Use::Hit,
        Ok(Js::Str(answer)) if answer == "stale" => Use::Stale,
        Ok(Js::Str(answer)) if answer == "expired" => Use::Expired,
        _ => Use::Miss,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::Duration;

    use super::*;

    type Numbers = Arc<Cache<u32, String>>;

    const LONG: Lifetime = Lifetime::ms(60_000.0);
    const OVER: Lifetime = Lifetime::ms(-1.0);

    #[tokio::test]
    async fn concurrent_reads_share_one_load() {
        let (cache, loads) = (Numbers::default(), Arc::new(AtomicU32::new(0)));
        let read = || {
            let loads = Arc::clone(&loads);
            cache.read_through("k", None, false, |_| LONG, async move {
                tokio::time::sleep(Duration::from_millis(20)).await;
                Ok(loads.fetch_add(1, Ordering::SeqCst))
            })
        };
        let (a, b) = tokio::join!(read(), read());
        assert_eq!((a, b), (Ok(Arc::new(0)), Ok(Arc::new(0))));
        assert_eq!(read().await, Ok(Arc::new(0)));
        assert_eq!(loads.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_stale_entry_answers_and_is_read_again() {
        let cache = Numbers::default();
        cache.put("k", Arc::new(1), OVER);
        let read = cache.read_through("k", None, false, |_| LONG, async { Ok(2) }).await;
        assert_eq!(read, Ok(Arc::new(1)));
        for _ in 0..200 {
            if cache.fresh("k") == Some(Arc::new(2)) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the entry was not read again");
    }

    #[tokio::test]
    async fn a_failed_read_keeps_the_last_entry_unless_forced() {
        let cache = Numbers::default();
        let waits = Lifetime { serve_stale: false, ..OVER };
        cache.put("k", Arc::new(1), waits);
        let fail = || async { Err("no".to_owned()) };
        assert_eq!(
            cache.read_through("k", None, false, |_| LONG, fail()).await,
            Ok(Arc::new(1))
        );
        cache.bypass("k");
        assert_eq!(cache.read_through("k", None, true, |_| LONG, fail()).await, Err("no".into()));
        assert_eq!(cache.entry("k").map(|entry| entry.data), Some(Arc::new(1)));
        assert_eq!(cache.read_through("x", None, false, |_| LONG, fail()).await, Err("no".into()));
    }

    #[tokio::test]
    async fn a_read_from_before_a_change_is_not_kept() {
        let cache = Numbers::default();
        let slow = async {
            tokio::time::sleep(Duration::from_millis(30)).await;
            Ok(1)
        };
        let changed = async {
            tokio::time::sleep(Duration::from_millis(5)).await;
            cache.invalidate("k");
            cache.load("k", None, |_| LONG, async { Ok(2) }).await
        };
        let (old, new) = tokio::join!(cache.load("k", None, |_| LONG, slow), changed);
        assert_eq!((old, new), (Ok(Arc::new(1)), Ok(Arc::new(2))));
        assert_eq!(cache.fresh("k"), Some(Arc::new(2)));
    }

    #[tokio::test]
    async fn an_entry_with_another_tag_is_not_used() {
        let cache = Numbers::default();
        let read = |tag: &str, value| {
            cache.read_through("k", Some(tag.to_owned()), false, |_| LONG, async move { Ok(value) })
        };
        assert_eq!(read("a", 1).await, Ok(Arc::new(1)));
        assert_eq!(read("a", 2).await, Ok(Arc::new(1)));
        assert_eq!(read("b", 3).await, Ok(Arc::new(3)));
    }

    #[test]
    fn a_bounded_cache_drops_the_least_recently_used() {
        let cache = Cache::<u32, String>::bounded(2);
        cache.put("a", Arc::new(1), LONG);
        cache.put("b", Arc::new(2), LONG);
        assert!(cache.fresh("a").is_some());
        cache.put("c", Arc::new(3), LONG);
        assert!(cache.fresh("a").is_some() && cache.fresh("b").is_none());
    }
}
