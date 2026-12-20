//! Where a task joins the queue.
//!
//! coc-native's queue scheduler (`core/src/queue_scheduler`) works out, per
//! queue entry, whether it is a pause marker and whether the new task runs
//! strictly before it (priority, then age, with JavaScript's `NaN` rules),
//! and asks [`priority_insert`]; [`admission_insert`] adds the session and
//! exclusive-work rules on top.
//!
//! Proved for every input:
//! - A priority insert lands right before the first task the new one runs
//!   strictly before (pause markers are passed over), or at the end; every
//!   task it goes behind is one it does not run before.
//! - A task that respects queue barriers never goes ahead of the last pause
//!   marker.
//! - An admission insert goes before the first entry its rule names (another
//!   session's exclusive work for a session continuation; the first exclusive
//!   task for non-exclusive work) and otherwise falls back to the priority
//!   insert; the index is always within the queue.

use vstd::prelude::*;

verus! {

/// The first index at or after `start` whose flag is set.
pub fn first_from(flags: &Vec<bool>, start: usize) -> (r: Option<usize>)
    ensures
        r.is_some() ==> start <= r.unwrap() < flags.len() && flags@[r.unwrap() as int],
        r.is_some() ==> forall|j: int| start <= j < r.unwrap() ==> !#[trigger] flags@[j],
        r.is_none() ==> forall|j: int| start <= j < flags.len() ==> !#[trigger] flags@[j],
{
    let mut i = start;
    while i < flags.len()
        invariant
            start <= i || flags.len() <= i,
            forall|j: int| start <= j < i && j < flags.len() ==> !#[trigger] flags@[j],
        decreases flags.len() - i,
    {
        if flags[i] {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// The last index whose flag is set.
pub fn last_set(flags: &Vec<bool>) -> (r: Option<usize>)
    ensures
        r.is_some() ==> r.unwrap() < flags.len() && flags@[r.unwrap() as int],
        r.is_some() ==> forall|j: int| r.unwrap() < j < flags.len() ==> !#[trigger] flags@[j],
        r.is_none() ==> forall|j: int| 0 <= j < flags.len() ==> !#[trigger] flags@[j],
{
    let mut i = flags.len();
    while i > 0
        invariant
            i <= flags.len(),
            forall|j: int| i <= j < flags.len() ==> !#[trigger] flags@[j],
        decreases i,
    {
        i -= 1;
        if flags[i] {
            return Some(i);
        }
    }
    None
}

/// Insertion index by priority. `markers[i]`: entry `i` is a pause marker;
/// `before[i]`: the new task runs strictly before entry `i`.
pub fn priority_insert(markers: &Vec<bool>, before: &Vec<bool>, respect_barriers: bool) -> (r: usize)
    requires
        markers.len() == before.len(),
    ensures
        r <= markers.len(),
        r < markers.len() ==> !markers@[r as int] && before@[r as int],
        respect_barriers ==> forall|j: int| r <= j < markers.len() ==> !#[trigger] markers@[j],
        forall|j: int| 0 <= j < r && !#[trigger] markers@[j] && before@[j] ==> respect_barriers && exists|k: int| j < k < r && markers@[k],
{
    let n = markers.len();
    let last = if respect_barriers { last_set(markers) } else { None };
    let start = match last {
        Some(m) => m + 1,
        None => 0,
    };
    let mut stops: Vec<bool> = Vec::new();
    let mut i: usize = 0;
    while i < n
        invariant
            i <= n,
            n == markers.len(),
            n == before.len(),
            stops.len() == i,
            forall|j: int| 0 <= j < i ==> #[trigger] stops@[j] == (!markers@[j] && before@[j]),
        decreases n - i,
    {
        stops.push(!markers[i] && before[i]);
        i += 1;
    }
    let found = first_from(&stops, start);
    let r = match found {
        Some(k) => k,
        None => n,
    };
    assert(r >= start);
    if r < n {
        assert(stops@[r as int]);
    }
    assert forall|j: int| 0 <= j < r && !#[trigger] markers@[j] && before@[j] implies respect_barriers && exists|k: int| j < k < r && markers@[k] by {
        assert(stops@[j]);
        assert(j < start);
        match last {
            Some(m) => {
                assert(markers@[m as int]);
                assert(j != m);
                assert(j < m && m < r);
            },
            None => {
                assert(start == 0);
            },
        }
    }
    if respect_barriers {
        assert forall|j: int| r <= j < markers.len() implies !#[trigger] markers@[j] by {
            match last {
                Some(m) => {
                    assert(j > m);
                },
                None => {},
            }
        }
    }
    r
}

/// Insertion index for a newly admitted task: before the first entry `rule`
/// names when the task has such a rule (`rule_applies`), else the priority
/// insert.
pub fn admission_insert(
    markers: &Vec<bool>,
    before: &Vec<bool>,
    respect_barriers: bool,
    rule_applies: bool,
    rule: &Vec<bool>,
) -> (r: usize)
    requires
        markers.len() == before.len(),
        rule.len() == markers.len(),
    ensures
        r <= markers.len(),
        (!respect_barriers && rule_applies && exists|j: int| 0 <= j < rule.len() && rule@[j]) ==> r < rule.len() && rule@[r as int]
            && forall|j: int| 0 <= j < r ==> !#[trigger] rule@[j],
        respect_barriers ==> forall|j: int| r <= j < markers.len() ==> !#[trigger] markers@[j],
{
    if !respect_barriers && rule_applies {
        if let Some(k) = first_from(rule, 0) {
            return k;
        }
    }
    priority_insert(markers, before, respect_barriers)
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inserts() {
        // marker, task, task; the new task runs before entry 2 only.
        let markers = vec![false, true, false, false];
        let before = vec![true, false, false, true];
        assert_eq!(priority_insert(&markers, &before, false), 0);
        assert_eq!(priority_insert(&markers, &before, true), 3);
        assert_eq!(priority_insert(&markers, &vec![false; 4], true), 4);
        assert_eq!(
            admission_insert(&markers, &before, false, true, &vec![false, false, true, false]),
            2
        );
        assert_eq!(admission_insert(&markers, &before, false, true, &vec![false; 4]), 0);
        assert_eq!(
            admission_insert(&markers, &before, true, true, &vec![false, false, true, false]),
            3
        );
        assert_eq!(first_from(&vec![true, false], 5), None);
    }
}
