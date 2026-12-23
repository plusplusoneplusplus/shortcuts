//! Change feed cursors: what a live subscription sends after the server's
//! change feed moved, and when a feed-driven Watch stream reads again.
//!
//! `EventService.Watch` with the `changes` target keeps, per topic, the feed
//! version it last sent and the workspaces and items changed since. Each
//! signal merges into that pending scope (`merge_scope`); each round sends one
//! `changed` per topic whose version moved (`changed_topics`) and clears it.
//! `watch_step` is the pacing of the per-service Watch streams (`WatchReads`
//! in the server): wait out the least interval, then read once the topic
//! moved or the safety resync is due.
//!
//! Proved for every input:
//! - No signal is lost: a pending scope holds every workspace and item named
//!   since the last send, each once, and nothing else; it widens to "all" as
//!   soon as one signal named none, and stays there.
//! - A round sends exactly the topics whose version moved, in topic order.
//! - A Watch stream never reads sooner than its least interval after the last
//!   read, always reads once the resync is due or the topic moved (after that
//!   interval), and never waits past the resync or the heartbeat time.

use std::collections::HashMap;

use vstd::prelude::*;

verus! {

/// The workspaces (or items) changed since the last send: `All` once any
/// signal named none.
pub enum Scope {
    All,
    Keys(Vec<u64>),
}

pub open spec fn no_dups(s: Seq<u64>) -> bool {
    forall|i: int, j: int| 0 <= i < s.len() && 0 <= j < s.len() && i != j ==> s[i] != s[j]
}

/// `r` is the union of `a` and `b`, without duplicates.
pub open spec fn is_union(r: Seq<u64>, a: Seq<u64>, b: Seq<u64>) -> bool {
    &&& no_dups(r)
    &&& forall|x: u64| r.contains(x) <==> (a.contains(x) || b.contains(x))
}

pub fn vec_contains(v: &Vec<u64>, x: u64) -> (b: bool)
    ensures
        b == v@.contains(x),
{
    let mut i: usize = 0;
    while i < v.len()
        invariant
            i <= v.len(),
            forall|j: int| 0 <= j < i ==> v@[j] != x,
        decreases v.len() - i,
    {
        if v[i] == x {
            assert(v@[i as int] == x);
            return true;
        }
        i += 1;
    }
    false
}

/// Pushing `x` adds exactly `x` to what a sequence contains.
pub proof fn lemma_push_contains(s: Seq<u64>, x: u64)
    ensures
        forall|y: u64| #[trigger] s.push(x).contains(y) <==> (s.contains(y) || y == x),
{
    assert forall|y: u64| #[trigger] s.push(x).contains(y) <==> (s.contains(y) || y == x) by {
        if s.push(x).contains(y) {
            let k = choose|k: int| 0 <= k < s.push(x).len() && s.push(x)[k] == y;
            if k < s.len() {
                assert(s[k] == y);
            }
        }
        if s.contains(y) {
            let k = choose|k: int| 0 <= k < s.len() && s[k] == y;
            assert(s.push(x)[k] == y);
        }
        if y == x {
            assert(s.push(x)[s.len() as int] == y);
        }
    }
}

/// `scope` widened by one signal: `add` is the keys it named, `None` when it
/// named none.
pub fn merge_scope(scope: Scope, add: Option<&Vec<u64>>) -> (r: Scope)
    requires
        scope matches Scope::Keys(s) ==> no_dups(s@),
    ensures
        r is All <==> (scope is All || add.is_none()),
        r matches Scope::Keys(rs) ==> (scope matches Scope::Keys(s) && add matches Some(a)
            && is_union(rs@, s@, a@)),
{
    match scope {
        Scope::All => Scope::All,
        Scope::Keys(s) => match add {
            None => Scope::All,
            Some(a) => {
                let ghost s0 = s@;
                let mut out = s;
                let mut i: usize = 0;
                while i < a.len()
                    invariant
                        i <= a.len(),
                        no_dups(out@),
                        forall|x: u64|
                            #![trigger out@.contains(x)]
                            #![trigger a@.subrange(0, i as int).contains(x)]
                            out@.contains(x) <==> (s0.contains(x) || a@.subrange(0, i as int).contains(x)),
                    decreases a.len() - i,
                {
                    let x = a[i];
                    let ghost sub = a@.subrange(0, i as int);
                    assert(a@.subrange(0, i as int + 1) =~= sub.push(x));
                    proof { lemma_push_contains(sub, x); }
                    let ghost before = out@;
                    if !vec_contains(&out, x) {
                        out.push(x);
                        assert(out@ =~= before.push(x));
                        proof { lemma_push_contains(before, x); }
                        assert forall|p: int, q: int| 0 <= p < out@.len() && 0 <= q < out@.len() && p != q
                            implies out@[p] != out@[q] by {
                            if p == before.len() as int {
                                assert(out@[q] == before[q]);
                                assert(before.contains(before[q]));
                            } else if q == before.len() as int {
                                assert(out@[p] == before[p]);
                                assert(before.contains(before[p]));
                            }
                        }
                    }
                    assert forall|y: u64| out@.contains(y) <==> (s0.contains(y) || a@.subrange(0, i as int + 1).contains(y)) by {
                        assert(sub.push(x).contains(y) <==> (sub.contains(y) || y == x));
                        assert(before.contains(y) <==> (s0.contains(y) || a@.subrange(0, i as int).contains(y)));
                        assert(before.contains(y) <==> (s0.contains(y) || sub.contains(y)));
                        if y == x {
                            assert(out@.contains(x));
                        }
                    }
                    i += 1;
                }
                assert(a@.subrange(0, a.len() as int) =~= a@);
                assert forall|y: u64| out@.contains(y) <==> (s0.contains(y) || a@.contains(y)) by {
                    assert(out@.contains(y) <==> (s0.contains(y) || a@.subrange(0, a.len() as int).contains(y)));
                }
                Scope::Keys(out)
            },
        },
    }
}

/// The topics (by index) whose feed version moved since the subscription last
/// sent them, in topic order.
pub fn changed_topics(seen: &Vec<u64>, versions: &Vec<u64>) -> (r: Vec<usize>)
    requires
        seen.len() == versions.len(),
    ensures
        forall|k: int| 0 <= k < r.len() ==> r@[k] < seen.len() && seen@[r@[k] as int] != versions@[r@[k] as int],
        forall|t: int| 0 <= t < seen.len() && seen@[t] != versions@[t] ==> r@.contains(t as usize),
        forall|p: int, q: int| 0 <= p < q < r.len() ==> r@[p] < r@[q],
{
    let mut out: Vec<usize> = Vec::new();
    let mut t: usize = 0;
    while t < seen.len()
        invariant
            t <= seen.len(),
            seen.len() == versions.len(),
            forall|k: int| 0 <= k < out.len() ==> out@[k] < t && seen@[out@[k] as int] != versions@[out@[k] as int],
            forall|u: int| 0 <= u < t && seen@[u] != versions@[u] ==> out@.contains(u as usize),
            forall|p: int, q: int| 0 <= p < q < out.len() ==> out@[p] < out@[q],
        decreases seen.len() - t,
    {
        if seen[t] != versions[t] {
            let ghost before = out@;
            out.push(t);
            assert forall|u: int| 0 <= u < t + 1 && seen@[u] != versions@[u] implies out@.contains(u as usize) by {
                if u < t {
                    let k = choose|k: int| 0 <= k < before.len() && before[k] == u as usize;
                    assert(out@[k] == u as usize);
                } else {
                    assert(out@[before.len() as int] == t);
                }
            }
        }
        t += 1;
    }
    out
}

/// What a feed-driven Watch stream does next.
pub enum WatchStep {
    /// Sleep this long (the least interval is not over), then ask again.
    Delay(u64),
    /// Read now.
    Read,
    /// Wait for the topic to move, at most this long, then ask again.
    Wait(u64),
}

/// The next step of a Watch stream that last read at `read_at` (ms), at time
/// `now`. `has_feed` false = the old fixed-interval polling. `moved` = the
/// topic's version passed the one seen at the last read.
// `saturating_sub` has no Verus spec; the explicit branch is what the proof reads.
#[allow(clippy::implicit_saturating_sub)]
pub fn watch_step(
    now: u64,
    read_at: u64,
    min_interval: u64,
    resync: u64,
    idle: u64,
    has_feed: bool,
    moved: bool,
) -> (r: WatchStep)
    ensures
        ({
            let elapsed = if now >= read_at { now - read_at } else { 0 };
            &&& (elapsed < min_interval) <==> (r is Delay)
            &&& r matches WatchStep::Delay(ms) ==> ms == min_interval - elapsed
            &&& (elapsed >= min_interval && (!has_feed || moved || elapsed >= resync)) ==> r is Read
            &&& r is Read ==> elapsed >= min_interval
            &&& r matches WatchStep::Wait(ms) ==> elapsed < resync && ms <= resync - elapsed && ms <= idle
                && has_feed && !moved
        }),
{
    let elapsed = if now >= read_at { now - read_at } else { 0 };
    if elapsed < min_interval {
        WatchStep::Delay(min_interval - elapsed)
    } else if !has_feed || moved || elapsed >= resync {
        WatchStep::Read
    } else {
        let due = resync - elapsed;
        WatchStep::Wait(if due < idle { due } else { idle })
    }
}

} // verus!

/// One `changes` subscription's pending scopes, a pair per topic (by index),
/// over [`merge_scope`]: no workspace or item is lost or repeated, and a
/// signal that names none widens the topic to "any" until it is taken.
pub struct ChangeScopes {
    keys: HashMap<String, u64>,
    names: Vec<String>,
    pending: Vec<(Scope, Scope)>,
}

fn empty() -> (Scope, Scope) {
    (Scope::Keys(Vec::new()), Scope::Keys(Vec::new()))
}

fn is_empty(p: &(Scope, Scope)) -> bool {
    matches!(p, (Scope::Keys(w), Scope::Keys(i)) if w.is_empty() && i.is_empty())
}

impl ChangeScopes {
    pub fn new(topics: usize) -> Self {
        Self {
            keys: HashMap::new(),
            names: Vec::new(),
            pending: (0..topics).map(|_| empty()).collect(),
        }
    }

    fn key(&mut self, s: &str) -> u64 {
        if let Some(k) = self.keys.get(s) {
            return *k;
        }
        let k = self.names.len() as u64;
        self.names.push(s.to_owned());
        self.keys.insert(s.to_owned(), k);
        k
    }

    /// One signal of `topic`: its workspace (none = any) and the items it
    /// names (none = none named). An unknown topic index is ignored.
    pub fn record(&mut self, topic: usize, workspace_id: Option<&str>, ids: Option<&[String]>) {
        if topic >= self.pending.len() {
            return;
        }
        let workspace = workspace_id.map(|w| vec![self.key(w)]);
        let ids: Option<Vec<u64>> =
            ids.filter(|ids| !ids.is_empty()).map(|ids| ids.iter().map(|i| self.key(i)).collect());
        let (w, i) = std::mem::replace(&mut self.pending[topic], empty());
        self.pending[topic] = (merge_scope(w, workspace.as_ref()), merge_scope(i, ids.as_ref()));
    }

    /// The topic's pending workspaces and items, cleared; each is empty when
    /// a signal named none, and for an unknown topic index.
    pub fn take(&mut self, topic: usize) -> (Vec<String>, Vec<String>) {
        let Some(pending) = self.pending.get_mut(topic) else {
            return (Vec::new(), Vec::new());
        };
        let (w, i) = std::mem::replace(pending, empty());
        let names = |s: Scope| match s {
            Scope::All => Vec::new(),
            Scope::Keys(k) => k.into_iter().map(|k| self.names[k as usize].clone()).collect(),
        };
        let out = (names(w), names(i));
        // Nothing pending anywhere: forget the strings seen so far.
        if self.pending.iter().all(is_empty) {
            self.keys.clear();
            self.names.clear();
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(s: Scope) -> Option<Vec<u64>> {
        match s {
            Scope::All => None,
            Scope::Keys(k) => Some(k),
        }
    }

    #[test]
    fn merges_without_duplicates_and_widens_to_all() {
        let s = merge_scope(Scope::Keys(vec![1, 2]), Some(&vec![2, 3, 3]));
        assert_eq!(keys(s), Some(vec![1, 2, 3]));
        assert_eq!(keys(merge_scope(Scope::Keys(vec![1]), None)), None);
        assert_eq!(keys(merge_scope(Scope::All, Some(&vec![4]))), None);
    }

    #[test]
    fn changed_topics_in_order() {
        assert_eq!(changed_topics(&vec![1, 2, 3, 4], &vec![1, 5, 3, 9]), vec![1, 3]);
        assert!(changed_topics(&vec![], &vec![]).is_empty());
    }

    #[test]
    fn watch_pacing() {
        assert!(matches!(watch_step(100, 50, 100, 1000, 30, true, true), WatchStep::Delay(50)));
        assert!(matches!(watch_step(200, 50, 100, 1000, 30, true, true), WatchStep::Read));
        assert!(matches!(watch_step(200, 50, 100, 1000, 30, false, false), WatchStep::Read));
        assert!(matches!(watch_step(200, 50, 100, 1000, 30, true, false), WatchStep::Wait(30)));
        assert!(matches!(watch_step(1040, 50, 100, 1000, 30, true, false), WatchStep::Wait(10)));
        assert!(matches!(watch_step(1050, 50, 100, 1000, 30, true, false), WatchStep::Read));
        // A clock that went back counts as no time passed.
        assert!(matches!(watch_step(10, 50, 100, 1000, 30, true, true), WatchStep::Delay(100)));
    }
}
