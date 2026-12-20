//! The queue's history of finished tasks: newest first, trimmed to a cap.
//!
//! coc-native's queue state (`core/src/queue_state/history.rs`) keeps each
//! entry's key, id and status; it turns ids into `u64` keys and the
//! `maxHistorySize` setting into a [`Cap`], and asks these functions where a
//! finished task goes, what the cap trims and which entry a lookup by id
//! finds.
//!
//! Proved for every input:
//! - Adding puts the new task first and keeps the rest in order; the cap only
//!   ever trims the oldest end, and every entry is either kept or reported as
//!   trimmed, none lost or duplicated.
//! - With a cap of `n`, the history never holds more than `n` entries.
//! - A lookup by id finds the newest entry with that id, or none when no
//!   entry has it.
//! - The per-id listing names each id's newest entry exactly once, newest
//!   first, and nothing else.

use vstd::prelude::*;

verus! {

/// What `maxHistorySize` keeps, as JavaScript's `slice(0, maxSize)` reads
/// it after the `length > maxSize` check.
pub enum Cap {
    /// `NaN` or `Infinity`: never trims.
    Unbounded,
    /// A cap of `n` (a fraction counts as its whole part): at most `n`.
    AtMost(usize),
    /// A negative cap of `-d`: always trims, dropping the `d` oldest.
    DropLast(usize),
}

pub open spec fn kept_spec(len: nat, cap: Cap) -> nat {
    match cap {
        Cap::Unbounded => len,
        Cap::AtMost(n) => if len <= n { len } else { n as nat },
        Cap::DropLast(d) => if len <= d { 0 } else { (len - d) as nat },
    }
}

/// How many of `len` entries the cap keeps, the newest first.
#[allow(clippy::implicit_saturating_sub)]
pub fn kept_after_add(len: usize, cap: &Cap) -> (k: usize)
    ensures
        k == kept_spec(len as nat, *cap),
        k <= len,
{
    match cap {
        Cap::Unbounded => len,
        Cap::AtMost(n) => if len <= *n { len } else { *n },
        Cap::DropLast(d) => if len <= *d { 0 } else { len - *d },
    }
}

/// The history after adding `key` as the newest entry to `keys` (newest
/// first): the entries kept, newest first, and the ones the cap trimmed,
/// oldest last.
pub fn add_newest(keys: &Vec<u64>, key: u64, cap: &Cap) -> (r: (Vec<u64>, Vec<u64>))
    requires
        keys.len() < usize::MAX,
    ensures
        r.0@ + r.1@ == seq![key] + keys@,
        r.0.len() == kept_spec((keys.len() + 1) as nat, *cap),
        r.0.len() > 0 ==> r.0@[0] == key,
        forall|j: int| 0 < j < r.0.len() ==> #[trigger] r.0@[j] == keys@[j - 1],
        match *cap {
            Cap::AtMost(n) => r.0.len() <= n,
            _ => true,
        },
        *cap == Cap::Unbounded ==> r.1.len() == 0,
{
    let total = keys.len() + 1;
    let k = kept_after_add(total, cap);
    let ghost all = seq![key] + keys@;
    assert(all.len() == total);
    let mut kept: Vec<u64> = Vec::new();
    let mut trimmed: Vec<u64> = Vec::new();
    let mut i: usize = 0;
    while i < total
        invariant
            i <= total,
            total == keys.len() + 1,
            k <= total,
            all == seq![key] + keys@,
            i <= k ==> kept@ == all.subrange(0, i as int) && trimmed.len() == 0,
            i > k ==> kept@ == all.subrange(0, k as int) && trimmed@ == all.subrange(k as int, i as int),
        decreases total - i,
    {
        let v = if i == 0 { key } else { keys[i - 1] };
        assert(v == all[i as int]);
        if i < k {
            kept.push(v);
            assert(kept@ == all.subrange(0, i as int + 1));
        } else {
            trimmed.push(v);
            assert(trimmed@ == all.subrange(k as int, i as int + 1));
        }
        i += 1;
    }
    assert(kept@ == all.subrange(0, k as int));
    assert(trimmed@ == all.subrange(k as int, total as int));
    assert(kept@ + trimmed@ =~= all);
    assert forall|j: int| 0 < j < kept.len() implies #[trigger] kept@[j] == keys@[j - 1] by {
        assert(kept@[j] == all[j]);
    }
    (kept, trimmed)
}

/// The index of the newest entry (the first) with `id`.
pub fn newest_index(ids: &Vec<u64>, id: u64) -> (r: Option<usize>)
    ensures
        r.is_some() ==> r.unwrap() < ids.len() && ids@[r.unwrap() as int] == id,
        r.is_some() ==> forall|j: int| 0 <= j < r.unwrap() ==> #[trigger] ids@[j] != id,
        r.is_none() ==> forall|j: int| 0 <= j < ids.len() ==> #[trigger] ids@[j] != id,
{
    let mut i: usize = 0;
    while i < ids.len()
        invariant
            i <= ids.len(),
            forall|j: int| 0 <= j < i ==> #[trigger] ids@[j] != id,
        decreases ids.len() - i,
    {
        if ids[i] == id {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Entry `j` is the newest with its id: no earlier entry has it.
pub open spec fn is_newest(ids: Seq<u64>, j: int) -> bool {
    0 <= j < ids.len() && forall|m: int| 0 <= m < j ==> #[trigger] ids[m] != ids[j]
}

/// The index of each id's newest entry, newest first.
pub fn newest_per_id(ids: &Vec<u64>) -> (r: Vec<usize>)
    ensures
        forall|k: int| 0 <= k < r.len() ==> is_newest(ids@, #[trigger] r@[k] as int),
        forall|a: int, b: int| 0 <= a < b < r.len() ==> #[trigger] r@[a] < #[trigger] r@[b],
        forall|j: int| is_newest(ids@, j) ==> exists|k: int| 0 <= k < r.len() && #[trigger] r@[k] == j,
{
    let mut r: Vec<usize> = Vec::new();
    let mut i: usize = 0;
    while i < ids.len()
        invariant
            i <= ids.len(),
            forall|k: int| 0 <= k < r.len() ==> #[trigger] r@[k] < i,
            forall|k: int| 0 <= k < r.len() ==> is_newest(ids@, #[trigger] r@[k] as int),
            forall|a: int, b: int| 0 <= a < b < r.len() ==> #[trigger] r@[a] < #[trigger] r@[b],
            forall|j: int| 0 <= j < i && is_newest(ids@, j) ==> exists|k: int| 0 <= k < r.len() && #[trigger] r@[k] == j,
        decreases ids.len() - i,
    {
        let mut seen = false;
        let mut m: usize = 0;
        while m < i
            invariant
                m <= i,
                i < ids.len(),
                !seen ==> forall|q: int| 0 <= q < m ==> #[trigger] ids@[q] != ids@[i as int],
                seen ==> exists|q: int| 0 <= q < i && #[trigger] ids@[q] == ids@[i as int],
            decreases i - m,
        {
            if ids[m] == ids[i] {
                seen = true;
            }
            m += 1;
        }
        let ghost old_r = r@;
        if !seen {
            assert(is_newest(ids@, i as int));
            r.push(i);
            assert(r@[r.len() - 1] == i);
            assert forall|k: int| 0 <= k < r.len() implies #[trigger] r@[k] < i + 1 by {
                if k < old_r.len() {
                    assert(r@[k] == old_r[k]);
                }
            }
            assert forall|k: int| 0 <= k < r.len() implies is_newest(ids@, #[trigger] r@[k] as int) by {
                if k < old_r.len() {
                    assert(r@[k] == old_r[k]);
                }
            }
            assert forall|a: int, b: int| 0 <= a < b < r.len() implies #[trigger] r@[a] < #[trigger] r@[b] by {
                assert(r@[a] == old_r[a]);
                if b < old_r.len() {
                    assert(r@[b] == old_r[b]);
                } else {
                    assert(old_r[a] < i);
                }
            }
            assert forall|j: int| 0 <= j < i + 1 && is_newest(ids@, j) implies exists|k: int| 0 <= k < r.len() && #[trigger] r@[k] == j by {
                if j < i {
                    let k = choose|k: int| 0 <= k < old_r.len() && #[trigger] old_r[k] == j;
                    assert(r@[k] == old_r[k]);
                } else {
                    assert(r@[old_r.len() as int] == j);
                }
            }
        } else {
            assert(!is_newest(ids@, i as int)) by {
                let q = choose|q: int| 0 <= q < i && #[trigger] ids@[q] == ids@[i as int];
                assert(ids@[q] == ids@[i as int]);
            }
        }
        i += 1;
    }
    r
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_newest_first_and_trims_the_oldest() {
        let (kept, trimmed) = add_newest(&vec![3, 2, 1], 4, &Cap::AtMost(2));
        assert_eq!((kept, trimmed), (vec![4, 3], vec![2, 1]));
        let (kept, trimmed) = add_newest(&vec![3, 2, 1], 4, &Cap::Unbounded);
        assert_eq!((kept, trimmed), (vec![4, 3, 2, 1], vec![]));
        let (kept, trimmed) = add_newest(&vec![1], 2, &Cap::AtMost(0));
        assert_eq!((kept, trimmed), (vec![], vec![2, 1]));
        let (kept, trimmed) = add_newest(&vec![2, 1], 3, &Cap::DropLast(1));
        assert_eq!((kept, trimmed), (vec![3, 2], vec![1]));
        let (kept, trimmed) = add_newest(&vec![], 1, &Cap::DropLast(5));
        assert_eq!((kept, trimmed), (vec![], vec![1]));
    }

    #[test]
    fn finds_the_newest_entry_per_id() {
        assert_eq!(newest_index(&vec![5, 7, 5], 5), Some(0));
        assert_eq!(newest_index(&vec![5, 7, 5], 7), Some(1));
        assert_eq!(newest_index(&vec![5, 7], 9), None);
        assert_eq!(newest_per_id(&vec![5, 7, 5, 8, 7]), vec![0, 1, 3]);
        assert_eq!(newest_per_id(&vec![]), Vec::<usize>::new());
    }
}
