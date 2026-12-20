//! The user's project order: moving one project to a place, or to the front.
//!
//! The server keeps one saved list of project ids (`ProjectService.UpdateProject`
//! with `sort_order` or `pinned`). Ids are handled here as `u64` keys; the
//! N-API layer maps each distinct id string to one key and back.
//!
//! Proved for every input:
//! - Moving an id that is not in the list returns the list unchanged.
//! - Otherwise the id ends up exactly once, at `min(place, n - 1)`, and every
//!   other id keeps its relative order (duplicates of the moved id are dropped).
//! - Moving to the front puts the id first and keeps the others in order.

use vstd::prelude::*;

verus! {

/// `s` with every `id` removed, others in order.
pub open spec fn without(s: Seq<u64>, id: u64) -> Seq<u64>
    decreases s.len(),
{
    if s.len() == 0 {
        Seq::empty()
    } else {
        let rest = without(s.drop_last(), id);
        if s.last() == id { rest } else { rest.push(s.last()) }
    }
}

/// Where `move_to_place` puts the id: `place`, clamped to the end.
pub open spec fn clamped_place(place: usize, len: nat) -> int {
    if (place as int) < (len as int) { place as int } else { len as int }
}

proof fn lemma_without_push(s: Seq<u64>, x: u64, id: u64)
    ensures
        without(s.push(x), id) == (if x == id { without(s, id) } else { without(s, id).push(x) }),
{
    assert(s.push(x).drop_last() =~= s);
}

proof fn lemma_contains_push(s: Seq<u64>, x: u64, a: u64)
    ensures
        s.push(x).contains(a) == (s.contains(a) || x == a),
{
    if s.contains(a) {
        let k = choose|k: int| 0 <= k < s.len() && s[k] == a;
        assert(s.push(x)[k] == a);
    }
    if x == a {
        assert(s.push(x)[s.len() as int] == a);
    }
    if s.push(x).contains(a) {
        let k = choose|k: int| 0 <= k < s.push(x).len() && s.push(x)[k] == a;
        if k < s.len() {
            assert(s[k] == a);
        }
    }
}

/// Removing an id that is absent changes nothing.
proof fn lemma_without_absent(s: Seq<u64>, id: u64)
    requires
        !s.contains(id),
    ensures
        without(s, id) == s,
    decreases s.len(),
{
    if s.len() == 0 {
        assert(without(s, id) =~= s);
    } else {
        let p = s.drop_last();
        if p.contains(id) {
            let k = choose|k: int| 0 <= k < p.len() && p[k] == id;
            assert(s[k] == id);
        }
        lemma_without_absent(p, id);
        if s.last() == id {
            assert(s[s.len() - 1] == id);
        }
        assert(p.push(s.last()) =~= s);
    }
}

/// The result of `without` never holds the removed id.
proof fn lemma_without_lacks(s: Seq<u64>, id: u64)
    ensures
        !without(s, id).contains(id),
    decreases s.len(),
{
    if s.len() > 0 {
        lemma_without_lacks(s.drop_last(), id);
        if s.last() != id {
            lemma_contains_push(without(s.drop_last(), id), s.last(), id);
        }
    }
}

/// `without` distributes over concatenation.
proof fn lemma_without_concat(a: Seq<u64>, b: Seq<u64>, id: u64)
    ensures
        without(a + b, id) == without(a, id) + without(b, id),
    decreases b.len(),
{
    if b.len() == 0 {
        assert(a + b =~= a);
        assert(without(a, id) + without(b, id) =~= without(a, id));
    } else {
        let bp = b.drop_last();
        lemma_without_concat(a, bp, id);
        assert((a + b).drop_last() =~= a + bp);
        assert((a + b).last() == b.last());
        if b.last() != id {
            assert(without(a, id) + without(bp, id).push(b.last())
                =~= (without(a, id) + without(bp, id)).push(b.last()));
        }
    }
}

/// `without(current, id)`, computed.
fn remove_all(current: &Vec<u64>, id: u64) -> (out: (Vec<u64>, bool))
    ensures
        out.0@ == without(current@, id),
        out.1 == current@.contains(id),
{
    let mut rest: Vec<u64> = Vec::new();
    let mut found = false;
    let mut i: usize = 0;
    while i < current.len()
        invariant
            i <= current.len(),
            rest@ == without(current@.take(i as int), id),
            found == current@.take(i as int).contains(id),
        decreases current.len() - i,
    {
        let x = current[i];
        proof {
            assert(current@.take(i as int + 1) =~= current@.take(i as int).push(x));
            lemma_without_push(current@.take(i as int), x, id);
            lemma_contains_push(current@.take(i as int), x, id);
        }
        if x == id {
            found = true;
        } else {
            rest.push(x);
        }
        i += 1;
    }
    proof {
        assert(current@.take(current.len() as int) =~= current@);
    }
    (rest, found)
}

/// Move `id` to `place` (from 0) in the full order; the ids between shift by
/// one. A place past the end moves it last; an id not in the order leaves the
/// order as it is.
pub fn move_to_place(current: &Vec<u64>, id: u64, place: usize) -> (out: Vec<u64>)
    ensures
        !current@.contains(id) ==> out@ == current@,
        current@.contains(id) ==> {
            let rest = without(current@, id);
            let at = clamped_place(place, rest.len());
            &&& out@ == rest.take(at).push(id) + rest.skip(at)
            &&& out@.len() == rest.len() + 1
            &&& out@[at] == id
            // every other id keeps its relative order, and id appears once
            &&& without(out@, id) == rest
        },
{
    let (rest, found) = remove_all(current, id);
    if !found {
        proof {
            lemma_without_absent(current@, id);
        }
        return rest;
    }
    let at: usize = if place < rest.len() { place } else { rest.len() };
    let mut out: Vec<u64> = Vec::new();
    let mut j: usize = 0;
    while j < at
        invariant
            j <= at,
            at <= rest.len(),
            out@ == rest@.take(j as int),
        decreases at - j,
    {
        out.push(rest[j]);
        proof {
            assert(rest@.take(j as int + 1) =~= rest@.take(j as int).push(rest@[j as int]));
        }
        j += 1;
    }
    out.push(id);
    let ghost prefix = out@;
    proof {
        assert(out@ =~= prefix + rest@.subrange(at as int, j as int));
    }
    while j < rest.len()
        invariant
            at <= j <= rest.len(),
            prefix == rest@.take(at as int).push(id),
            out@ == prefix + rest@.subrange(at as int, j as int),
        decreases rest.len() - j,
    {
        out.push(rest[j]);
        proof {
            assert(rest@.subrange(at as int, j as int + 1)
                =~= rest@.subrange(at as int, j as int).push(rest@[j as int]));
            assert(out@ =~= prefix + rest@.subrange(at as int, j as int + 1));
        }
        j += 1;
    }
    proof {
        let r = rest@;
        let a = at as int;
        assert(r.subrange(a, r.len() as int) =~= r.skip(a));
        assert(out@[a] == id);
        // without(take(a).push(id) + skip(a)) == take(a) + skip(a) == r
        lemma_without_lacks(current@, id);
        assert(r =~= r.take(a) + r.skip(a));
        lemma_without_concat(r.take(a).push(id), r.skip(a), id);
        lemma_without_push(r.take(a), id, id);
        if r.take(a).contains(id) {
            let k = choose|k: int| 0 <= k < r.take(a).len() && r.take(a)[k] == id;
            assert(r[k] == id);
        }
        if r.skip(a).contains(id) {
            let k = choose|k: int| 0 <= k < r.skip(a).len() && r.skip(a)[k] == id;
            assert(r[a + k] == id);
        }
        lemma_without_absent(r.take(a), id);
        lemma_without_absent(r.skip(a), id);
    }
    out
}

/// Move `id` to the front of the full order (a newly pinned project lands on
/// top of Pinned). The id is added when it is not in the order yet.
pub fn move_to_front(current: &Vec<u64>, id: u64) -> (out: Vec<u64>)
    ensures
        out@ == seq![id] + without(current@, id),
        out@[0] == id,
        without(out@, id) == without(current@, id),
{
    let (rest, _found) = remove_all(current, id);
    let mut out: Vec<u64> = Vec::new();
    out.push(id);
    let mut j: usize = 0;
    while j < rest.len()
        invariant
            j <= rest.len(),
            out@ == seq![id] + rest@.take(j as int),
        decreases rest.len() - j,
    {
        out.push(rest[j]);
        proof {
            assert(rest@.take(j as int + 1) =~= rest@.take(j as int).push(rest@[j as int]));
            assert(out@ =~= seq![id] + rest@.take(j as int + 1));
        }
        j += 1;
    }
    proof {
        let r = rest@;
        assert(r.take(r.len() as int) =~= r);
        lemma_without_lacks(current@, id);
        lemma_without_concat(seq![id], r, id);
        assert(seq![id] =~= Seq::<u64>::empty().push(id));
        lemma_without_push(Seq::<u64>::empty(), id, id);
        assert(without(Seq::<u64>::empty(), id) =~= Seq::<u64>::empty());
        lemma_without_absent(r, id);
        assert(Seq::<u64>::empty() + r =~= r);
    }
    out
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moves_to_a_place_and_clamps() {
        assert_eq!(move_to_place(&vec![1, 2, 3, 4], 4, 1), vec![1, 4, 2, 3]);
        assert_eq!(move_to_place(&vec![1, 2, 3, 4], 1, 99), vec![2, 3, 4, 1]);
        assert_eq!(move_to_place(&vec![1, 2, 3], 9, 0), vec![1, 2, 3]);
        assert_eq!(move_to_place(&vec![1, 2, 1, 3], 1, 0), vec![1, 2, 3]);
    }

    #[test]
    fn moves_to_the_front() {
        assert_eq!(move_to_front(&vec![1, 2, 3], 3), vec![3, 1, 2]);
        assert_eq!(move_to_front(&vec![1, 2], 9), vec![9, 1, 2]);
        assert_eq!(move_to_front(&vec![], 9), vec![9]);
    }
}
