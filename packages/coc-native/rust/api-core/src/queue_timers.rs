//! The task queue's clocks: the cooldown between tasks, and the timed queue
//! pause, autopilot pause and task freezes that end on their own.
//!
//! Times are whole epoch milliseconds. coc-native's queue scheduler
//! (`core/src/queue_scheduler`) turns its JavaScript-number times into them
//! ([`whole_ms`] in that module: a time that is not a finite, non-negative
//! number holds nothing back and never expires) and asks these functions.
//!
//! Proved for every input:
//! - A cooldown holds work back only while something in its scope is queued,
//!   a cooldown is set and a task has ended, and only until exactly the last
//!   end plus the cooldown: the deadline it reports is that instant, it is in
//!   the future, and from that instant on nothing is held. Nothing overflows.
//! - A timed pause or freeze ends exactly when its deadline has come; a manual
//!   one (no deadline) never ends on its own; once ended it stays ended at
//!   every later time.
//! - The sweep resumes the queue (and autopilot) only when it is paused and
//!   its deadline came, and lists every frozen task whose freeze ended, once
//!   each, in queue order, and no other entry. Pause markers are never
//!   unfrozen.

use vstd::prelude::*;

verus! {

pub open spec fn cooldown_spec(in_scope: bool, cooldown: Option<u64>, last_end: Option<u64>, now: u64) -> Option<u64> {
    match (cooldown, last_end) {
        (Some(c), Some(e)) => if in_scope && e as int + c as int <= u64::MAX as int && e + c > now {
            Some((e + c) as u64)
        } else {
            None
        },
        _ => None,
    }
}

/// When the cooldown that started at `last_end` and lasts `cooldown` ms ends,
/// or `None` when it holds nothing back at `now`.
pub fn cooldown_until(in_scope: bool, cooldown: Option<u64>, last_end: Option<u64>, now: u64) -> (r: Option<u64>)
    ensures
        r == cooldown_spec(in_scope, cooldown, last_end, now),
        r.is_some() ==> in_scope && cooldown.is_some() && last_end.is_some(),
        r.is_some() ==> r.unwrap() > now && r.unwrap() == last_end.unwrap() + cooldown.unwrap(),
{
    match (cooldown, last_end) {
        (Some(c), Some(e)) => {
            if in_scope && c <= u64::MAX - e && e + c > now {
                Some(e + c)
            } else {
                None
            }
        },
        _ => None,
    }
}

/// From its deadline on, a cooldown holds nothing back.
pub proof fn lemma_cooldown_released(in_scope: bool, c: u64, e: u64, now: u64)
    requires
        e as int + c as int <= now as int,
    ensures
        cooldown_spec(in_scope, Some(c), Some(e), now).is_none(),
{
}

pub open spec fn expired_spec(until: Option<u64>, now: u64) -> bool {
    match until {
        Some(t) => t <= now,
        None => false,
    }
}

/// A timed pause or freeze ending at `until` has ended by `now`; a manual one
/// (`None`) never does.
pub fn expired(until: Option<u64>, now: u64) -> (r: bool)
    ensures
        r == expired_spec(until, now),
{
    match until {
        Some(t) => t <= now,
        None => false,
    }
}

/// Once ended, it stays ended.
pub proof fn lemma_expired_stays(until: Option<u64>, now: u64, later: u64)
    requires
        expired_spec(until, now),
        later >= now,
    ensures
        expired_spec(until, later),
{
}

/// One queue entry, as far as the sweep cares.
pub struct FreezeFacts {
    pub marker: bool,
    pub frozen: bool,
    /// When a timed freeze ends; `None` for a manual freeze.
    pub until: Option<u64>,
}

pub open spec fn thaws(f: FreezeFacts, now: u64) -> bool {
    !f.marker && f.frozen && expired_spec(f.until, now)
}

pub struct Sweep {
    pub resume: bool,
    pub resume_autopilot: bool,
    /// Entries (indexes) whose timed freeze ended.
    pub unfreeze: Vec<usize>,
}

/// What expired by `now`: the queue pause, the autopilot pause, and frozen
/// tasks whose freeze ended.
pub fn sweep(
    paused: bool,
    paused_until: Option<u64>,
    autopilot_paused: bool,
    autopilot_paused_until: Option<u64>,
    entries: &Vec<FreezeFacts>,
    now: u64,
) -> (r: Sweep)
    ensures
        r.resume == (paused && expired_spec(paused_until, now)),
        r.resume_autopilot == (autopilot_paused && expired_spec(autopilot_paused_until, now)),
        forall|k: int| 0 <= k < r.unfreeze.len() ==> #[trigger] r.unfreeze@[k] < entries.len() && thaws(entries@[r.unfreeze@[k] as int], now),
        forall|k: int, l: int| 0 <= k < l < r.unfreeze.len() ==> #[trigger] r.unfreeze@[k] < #[trigger] r.unfreeze@[l],
        forall|i: int| 0 <= i < entries.len() && #[trigger] thaws(entries@[i], now) ==> r.unfreeze@.contains(i as usize),
{
    let mut out: Vec<usize> = Vec::new();
    let mut i: usize = 0;
    while i < entries.len()
        invariant
            i <= entries.len(),
            forall|k: int| 0 <= k < out.len() ==> #[trigger] out@[k] < i && thaws(entries@[out@[k] as int], now),
            forall|k: int, l: int| 0 <= k < l < out.len() ==> #[trigger] out@[k] < #[trigger] out@[l],
            forall|j: int| 0 <= j < i && #[trigger] thaws(entries@[j], now) ==> out@.contains(j as usize),
        decreases entries.len() - i,
    {
        let e = &entries[i];
        if !e.marker && e.frozen && expired(e.until, now) {
            let ghost old_out = out@;
            out.push(i);
            assert(out@ == old_out.push(i));
            assert forall|k: int, l: int| 0 <= k < l < out.len() implies #[trigger] out@[k] < #[trigger] out@[l] by {
                if l < old_out.len() {
                    assert(out@[k] == old_out[k] && out@[l] == old_out[l]);
                } else {
                    assert(out@[k] == old_out[k]);
                    assert(old_out[k] < i);
                }
            }
            assert forall|j: int| 0 <= j < i + 1 && #[trigger] thaws(entries@[j], now) implies out@.contains(j as usize) by {
                if j < i {
                    let k = choose|k: int| 0 <= k < old_out.len() && old_out[k] == j as usize;
                    assert(out@[k] == old_out[k]);
                } else {
                    assert(out@[old_out.len() as int] == i);
                }
            }
        }
        i += 1;
    }
    Sweep {
        resume: paused && expired(paused_until, now),
        resume_autopilot: autopilot_paused && expired(autopilot_paused_until, now),
        unfreeze: out,
    }
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cooldowns() {
        assert_eq!(cooldown_until(true, Some(60_000), Some(1_000), 1_000), Some(61_000));
        assert_eq!(cooldown_until(true, Some(60_000), Some(1_000), 61_000), None);
        assert_eq!(cooldown_until(false, Some(60_000), Some(1_000), 1_000), None);
        assert_eq!(cooldown_until(true, None, Some(1_000), 1_000), None);
        assert_eq!(cooldown_until(true, Some(u64::MAX), Some(1), 0), None);
    }

    #[test]
    fn sweeps() {
        let f = |marker, frozen, until| FreezeFacts { marker, frozen, until };
        let entries = vec![
            f(false, true, Some(5)),
            f(true, true, Some(1)),
            f(false, true, None),
            f(false, true, Some(10)),
        ];
        let s = sweep(true, Some(5), true, None, &entries, 5);
        assert!(s.resume && !s.resume_autopilot);
        assert_eq!(s.unfreeze, vec![0]);
        assert_eq!(sweep(true, None, false, None, &entries, 99).unfreeze, vec![0, 3]);
        assert!(!sweep(true, None, false, None, &entries, 99).resume);
    }
}
