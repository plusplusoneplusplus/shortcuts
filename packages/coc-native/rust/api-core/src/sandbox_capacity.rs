//! Sandbox capacity: whether a server may take one more sandbox, how many
//! sandboxes prepare at once, and whether a checkout fits on disk.
//!
//! `admit` is the check `SandboxManager.acquire` (and restore) makes before a
//! sandbox takes a slot: the server-wide cap and each repository's cap, where
//! an active sandbox counts once for every repository it holds. The N-API
//! layer turns repository keys into numbers.
//!
//! `PrepareSlots` is the preparation semaphore (`maxPreparing`, 2 by
//! default): a preparation runs at once while a slot is free, otherwise it
//! waits, and a finished one hands its slot straight to the next waiter.
//!
//! Proved for every input:
//! - A sandbox is admitted only when the server holds fewer than its cap and
//!   every requested repository is below its own cap; a refusal names the
//!   server cap first, then the first full repository.
//! - Never more preparations run than the cap (at least one), a preparation
//!   waits only while every slot is taken, and a freed slot goes to a waiter
//!   whenever there is one.
//! - A checkout is admitted only when it leaves at least the reserve free,
//!   counting the bytes other preparations hold; nothing overflows.

use vstd::prelude::*;

use crate::change_feed::vec_contains;

verus! {

/// How many of `records` (each the repository keys of one active sandbox)
/// hold `key`.
pub open spec fn count_with(records: Seq<Vec<u64>>, key: u64) -> nat
    decreases records.len(),
{
    if records.len() == 0 {
        0
    } else {
        count_with(records.drop_last(), key) + if records.last()@.contains(key) { 1nat } else { 0nat }
    }
}

pub fn count_holding(records: &Vec<Vec<u64>>, key: u64) -> (c: u64)
    requires
        records.len() < u64::MAX,
    ensures
        c as nat == count_with(records@, key),
{
    let mut c: u64 = 0;
    let mut i: usize = 0;
    while i < records.len()
        invariant
            i <= records.len(),
            records.len() < u64::MAX,
            c as nat == count_with(records@.subrange(0, i as int), key),
            c <= i,
        decreases records.len() - i,
    {
        assert(records@.subrange(0, i as int + 1).drop_last() =~= records@.subrange(0, i as int));
        assert(records@.subrange(0, i as int + 1).last() == records@[i as int]);
        if vec_contains(&records[i], key) {
            c += 1;
        }
        i += 1;
    }
    assert(records@.subrange(0, records.len() as int) =~= records@);
    c
}

pub enum Admission {
    Admit,
    /// The server already holds its cap of active sandboxes.
    ServerFull,
    /// The requested repository at this index already has its cap.
    RepoFull(usize),
}

/// May one more sandbox holding `requested` (with `limits[i]` the cap of
/// `requested[i]`) start, given the `active` sandboxes' repository keys?
pub fn admit(active: &Vec<Vec<u64>>, max_total: u64, requested: &Vec<u64>, limits: &Vec<u64>) -> (r: Admission)
    requires
        requested.len() == limits.len(),
        active.len() < u64::MAX,
    ensures
        r is ServerFull <==> active.len() >= max_total,
        r is Admit ==> active.len() < max_total
            && forall|j: int| 0 <= j < requested.len() ==> count_with(active@, requested@[j]) < limits@[j],
        r matches Admission::RepoFull(i) ==> i < requested.len()
            && active.len() < max_total
            && count_with(active@, requested@[i as int]) >= limits@[i as int]
            && forall|j: int| 0 <= j < i ==> count_with(active@, requested@[j]) < limits@[j],
{
    if active.len() as u64 >= max_total {
        return Admission::ServerFull;
    }
    let mut i: usize = 0;
    while i < requested.len()
        invariant
            i <= requested.len(),
            requested.len() == limits.len(),
            active.len() < u64::MAX,
            active.len() < max_total,
            forall|j: int| 0 <= j < i ==> count_with(active@, requested@[j]) < limits@[j],
        decreases requested.len() - i,
    {
        if count_holding(active, requested[i]) >= limits[i] {
            return Admission::RepoFull(i);
        }
        i += 1;
    }
    Admission::Admit
}

/// The preparation semaphore: running preparations and waiting ones.
pub struct PrepareSlots {
    pub running: u64,
    pub waiting: u64,
}

pub open spec fn slot_cap(max: u64) -> u64 {
    if max < 1 { 1 } else { max }
}

pub open spec fn slots_ok(s: PrepareSlots, max: u64) -> bool {
    &&& s.running <= slot_cap(max)
    &&& s.waiting > 0 ==> s.running == slot_cap(max)
}

/// A preparation asks for a slot: `true` = run now, `false` = wait (it is
/// counted as waiting until a `release` hands it the slot).
pub fn take_slot(s: PrepareSlots, max: u64) -> (r: (PrepareSlots, bool))
    requires
        slots_ok(s, max),
        s.waiting < u64::MAX,
    ensures
        slots_ok(r.0, max),
        r.1 <==> s.running < slot_cap(max),
        r.1 ==> r.0.running == s.running + 1 && r.0.waiting == s.waiting,
        !r.1 ==> r.0.running == s.running && r.0.waiting == s.waiting + 1,
{
    let cap = if max < 1 { 1 } else { max };
    if s.running < cap {
        (PrepareSlots { running: s.running + 1, waiting: s.waiting }, true)
    } else {
        (PrepareSlots { running: s.running, waiting: s.waiting + 1 }, false)
    }
}

/// Prewarming takes a slot only when one is free and never waits.
pub fn try_take_slot(s: PrepareSlots, max: u64) -> (r: (PrepareSlots, bool))
    requires
        slots_ok(s, max),
    ensures
        slots_ok(r.0, max),
        r.1 <==> s.running < slot_cap(max),
        r.1 ==> r.0.running == s.running + 1 && r.0.waiting == s.waiting,
        !r.1 ==> r.0 == s,
{
    let cap = if max < 1 { 1 } else { max };
    if s.running < cap {
        (PrepareSlots { running: s.running + 1, waiting: s.waiting }, true)
    } else {
        (s, false)
    }
}

/// A preparation finished: `true` = its slot goes to the oldest waiter
/// (which now runs), `false` = the slot is freed.
// `max` is read only by the specs, which a plain build erases.
#[allow(unused_variables)]
pub fn release_slot(s: PrepareSlots, max: u64) -> (r: (PrepareSlots, bool))
    requires
        slots_ok(s, max),
        s.running > 0,
    ensures
        slots_ok(r.0, max),
        r.1 <==> s.waiting > 0,
        r.1 ==> r.0.running == s.running && r.0.waiting == s.waiting - 1,
        !r.1 ==> r.0.running == s.running - 1 && r.0.waiting == 0,
{
    if s.waiting > 0 {
        (PrepareSlots { running: s.running, waiting: s.waiting - 1 }, true)
    } else {
        (PrepareSlots { running: s.running - 1, waiting: 0 }, false)
    }
}

/// Whether writing `bytes` leaves at least `reserve` free on a disk with
/// `free` bytes, `held` of which other preparations already hold.
pub fn fits_disk(free: u64, held: u64, bytes: u64, reserve: u64) -> (r: bool)
    ensures
        r <==> free as int - held as int - bytes as int >= reserve as int,
{
    if held > free {
        return false;
    }
    let left = free - held;
    if bytes > left {
        return false;
    }
    left - bytes >= reserve
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admits_below_caps() {
        let active = vec![vec![1, 2], vec![1], vec![3]];
        assert!(matches!(admit(&active, 4, &vec![2, 3], &vec![2, 2]), Admission::Admit));
        assert!(matches!(admit(&active, 3, &vec![2], &vec![5]), Admission::ServerFull));
        assert!(matches!(admit(&active, 9, &vec![3, 1], &vec![5, 2]), Admission::RepoFull(1)));
        assert!(matches!(admit(&vec![], 0, &vec![], &vec![]), Admission::ServerFull));
    }

    #[test]
    fn slots_hand_over() {
        let (s, run) = take_slot(PrepareSlots { running: 0, waiting: 0 }, 0);
        assert!(run && s.running == 1);
        let (s, run) = take_slot(s, 0);
        assert!(!run && s.waiting == 1);
        let (s, woke) = release_slot(s, 0);
        assert!(woke && s.running == 1 && s.waiting == 0);
        let (s, woke) = release_slot(s, 0);
        assert!(!woke && s.running == 0);
    }

    #[test]
    fn disk_reserve() {
        assert!(fits_disk(100, 10, 40, 50));
        assert!(!fits_disk(100, 10, 41, 50));
        assert!(!fits_disk(10, 20, 0, 0));
        assert!(fits_disk(u64::MAX, 0, u64::MAX, 0));
    }
}
