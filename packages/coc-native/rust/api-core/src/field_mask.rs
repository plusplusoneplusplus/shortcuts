//! Update masks: which `update_mask` paths an Update RPC accepts.
//!
//! The N-API layer compares each path with the RPC's updatable fields and
//! passes `known[i]` (path `i` names an updatable field).
//!
//! Proved for every input:
//! - A mask is accepted exactly when it names at least one path and every path
//!   is updatable.
//! - `unknown_paths` lists every path that is not updatable, once each, in
//!   mask order, and nothing else.

use vstd::prelude::*;

verus! {

pub open spec fn accepts(known: Seq<bool>) -> bool {
    known.len() > 0 && forall|i: int| 0 <= i < known.len() ==> #[trigger] known[i]
}

// Verus reads `len`, so the zero check stays a comparison.
#[allow(clippy::len_zero)]
pub fn mask_accepts(known: &Vec<bool>) -> (r: bool)
    ensures
        r == accepts(known@),
{
    if known.len() == 0 {
        return false;
    }
    let mut i: usize = 0;
    while i < known.len()
        invariant
            i <= known.len(),
            forall|j: int| 0 <= j < i ==> #[trigger] known@[j],
        decreases known.len() - i,
    {
        if !known[i] {
            return false;
        }
        i += 1;
    }
    true
}

/// The indices of the paths that are not updatable, in mask order.
pub fn unknown_paths(known: &Vec<bool>) -> (r: Vec<usize>)
    ensures
        forall|k: int| 0 <= k < r.len() ==> #[trigger] r@[k] < known.len() && !known@[r@[k] as int],
        forall|k: int, l: int| 0 <= k < l < r.len() ==> #[trigger] r@[k] < #[trigger] r@[l],
        forall|i: int| 0 <= i < known.len() && !#[trigger] known@[i] ==> r@.contains(i as usize),
{
    let mut r: Vec<usize> = Vec::new();
    let mut i: usize = 0;
    while i < known.len()
        invariant
            i <= known.len(),
            forall|k: int| 0 <= k < r.len() ==> #[trigger] r@[k] < i && !known@[r@[k] as int],
            forall|k: int, l: int| 0 <= k < l < r.len() ==> #[trigger] r@[k] < #[trigger] r@[l],
            forall|j: int| 0 <= j < i && !#[trigger] known@[j] ==> r@.contains(j as usize),
        decreases known.len() - i,
    {
        if !known[i] {
            let ghost old_r = r@;
            r.push(i);
            assert(r@ == old_r.push(i));
            assert forall|k: int, l: int| 0 <= k < l < r.len() implies #[trigger] r@[k] < #[trigger] r@[l] by {
                if l < old_r.len() {
                    assert(r@[k] == old_r[k] && r@[l] == old_r[l]);
                } else {
                    assert(r@[k] == old_r[k]);
                    assert(old_r[k] < i);
                }
            }
            assert forall|j: int| 0 <= j < i + 1 && !#[trigger] known@[j] implies r@.contains(j as usize) by {
                if j < i {
                    let k = choose|k: int| 0 <= k < old_r.len() && old_r[k] == j as usize;
                    assert(r@[k] == old_r[k]);
                } else {
                    assert(r@[old_r.len() as int] == i);
                }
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
    fn masks() {
        assert!(!mask_accepts(&vec![]));
        assert!(mask_accepts(&vec![true, true]));
        assert!(!mask_accepts(&vec![true, false]));
        assert_eq!(unknown_paths(&vec![false, true, false]), vec![0, 2]);
        assert!(unknown_paths(&vec![true]).is_empty());
    }
}
