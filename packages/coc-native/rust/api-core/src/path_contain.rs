//! Lexical path containment: whether a path stays inside a root folder.
//!
//! coc-native turns each path into its components (`std::path::Component`)
//! and names each distinct component by a `u64` key, so equal keys mean the
//! components compare equal under the caller's rule (exact for repo files,
//! case-insensitive on Windows for Notes). [`normalize`] folds `.` and `..`
//! the way Node's `path.resolve` does; [`contain`] answers the normalized
//! target only when it lies inside the normalized root. The repo-files
//! resolver (`resolveInRoot`) and every Notes path check (lexical and after
//! symlinks are resolved) go through these.
//!
//! Proved for every input:
//! - A normalized path is its anchors (drive prefix, root) followed only by
//!   plain names: no `.` or `..` survives.
//! - [`contain`] accepts exactly when the root's normalized components are a
//!   prefix of the target's, and the path it hands back is the normalized
//!   target, so an accepted path is the root followed only by plain names.
//!   No `..`, however placed, leads out of an accepted root.
//! - Plain names appended to a root always stay inside it
//!   ([`lemma_plain_names_stay_inside`]).

use vstd::prelude::*;

verus! {

/// One path component: an anchor (a Windows prefix or the root separator), `.`,
/// `..`, or a plain name. Keys are the caller's names for the components.
pub enum Comp {
    Anchor(u64),
    Cur,
    Parent,
    Name(u64),
}

/// A normalized path: its anchors in order, then its plain names.
pub struct Norm {
    pub anchors: Vec<u64>,
    pub names: Vec<u64>,
}

/// `path.resolve`'s lexical fold: anchors kept in order, `.` dropped, `..`
/// drops the last name (never past the anchors), names pushed.
pub open spec fn norm_spec(c: Seq<Comp>) -> (Seq<u64>, Seq<u64>)
    decreases c.len(),
{
    if c.len() == 0 {
        (Seq::empty(), Seq::empty())
    } else {
        let prev = norm_spec(c.drop_last());
        match c.last() {
            Comp::Anchor(x) => (prev.0.push(x), prev.1),
            Comp::Cur => prev,
            Comp::Parent => (prev.0, if prev.1.len() > 0 { prev.1.drop_last() } else { prev.1 }),
            Comp::Name(x) => (prev.0, prev.1.push(x)),
        }
    }
}

pub open spec fn anchors_of(a: Seq<u64>) -> Seq<Comp> {
    a.map_values(|x: u64| Comp::Anchor(x))
}

pub open spec fn names_of(n: Seq<u64>) -> Seq<Comp> {
    n.map_values(|x: u64| Comp::Name(x))
}

/// The components of a normalized path, in order.
pub open spec fn flat(a: Seq<u64>, n: Seq<u64>) -> Seq<Comp> {
    anchors_of(a) + names_of(n)
}

pub open spec fn is_prefix(p: Seq<Comp>, s: Seq<Comp>) -> bool {
    p.len() <= s.len() && s.subrange(0, p.len() as int) == p
}

/// The target is the root itself or lies beneath it, both normalized.
pub open spec fn inside(root: Seq<Comp>, target: Seq<Comp>) -> bool {
    is_prefix(
        flat(norm_spec(root).0, norm_spec(root).1),
        flat(norm_spec(target).0, norm_spec(target).1),
    )
}

/// Fold `.` and `..` out of `comps`.
#[allow(clippy::len_zero)]
pub fn normalize(comps: &Vec<Comp>) -> (r: Norm)
    ensures
        r.anchors@ == norm_spec(comps@).0,
        r.names@ == norm_spec(comps@).1,
{
    let mut anchors: Vec<u64> = Vec::new();
    let mut names: Vec<u64> = Vec::new();
    let mut i: usize = 0;
    while i < comps.len()
        invariant
            i <= comps.len(),
            anchors@ == norm_spec(comps@.subrange(0, i as int)).0,
            names@ == norm_spec(comps@.subrange(0, i as int)).1,
        decreases comps.len() - i,
    {
        let ghost before = comps@.subrange(0, i as int);
        let ghost after = comps@.subrange(0, i as int + 1);
        assert(after.drop_last() =~= before);
        assert(after.last() == comps@[i as int]);
        match &comps[i] {
            Comp::Anchor(x) => {
                anchors.push(*x);
            },
            Comp::Cur => {},
            Comp::Parent => {
                if names.len() > 0 {
                    names.pop();
                }
            },
            Comp::Name(x) => {
                names.push(*x);
            },
        }
        i += 1;
    }
    assert(comps@.subrange(0, comps.len() as int) =~= comps@);
    Norm { anchors, names }
}

/// Item `i` of `flat(a, n)`: whether it is an anchor, and its key.
fn item(a: &Vec<u64>, n: &Vec<u64>, i: usize) -> (r: (bool, u64))
    requires
        i < a.len() + n.len(),
    ensures
        flat(a@, n@)[i as int] == (if r.0 { Comp::Anchor(r.1) } else { Comp::Name(r.1) }),
{
    if i < a.len() {
        assert(flat(a@, n@)[i as int] == anchors_of(a@)[i as int]);
        (true, a[i])
    } else {
        assert(flat(a@, n@)[i as int] == names_of(n@)[i - a.len()]);
        (false, n[i - a.len()])
    }
}

/// Whether `cand` is `root` itself or lies beneath it.
pub fn is_within(root: &Norm, cand: &Norm) -> (r: bool)
    requires
        root.anchors.len() + root.names.len() <= usize::MAX,
        cand.anchors.len() + cand.names.len() <= usize::MAX,
    ensures
        r == is_prefix(flat(root.anchors@, root.names@), flat(cand.anchors@, cand.names@)),
{
    let ghost fr = flat(root.anchors@, root.names@);
    let ghost fc = flat(cand.anchors@, cand.names@);
    let rl = root.anchors.len() + root.names.len();
    let cl = cand.anchors.len() + cand.names.len();
    assert(fr.len() == rl);
    assert(fc.len() == cl);
    if rl > cl {
        return false;
    }
    let mut i: usize = 0;
    while i < rl
        invariant
            i <= rl,
            rl <= cl,
            fr == flat(root.anchors@, root.names@),
            fc == flat(cand.anchors@, cand.names@),
            fr.len() == rl,
            fc.len() == cl,
            rl == root.anchors.len() + root.names.len(),
            cl == cand.anchors.len() + cand.names.len(),
            forall|j: int| 0 <= j < i ==> #[trigger] fc[j] == fr[j],
        decreases rl - i,
    {
        let x = item(&root.anchors, &root.names, i);
        let y = item(&cand.anchors, &cand.names, i);
        if x.0 != y.0 || x.1 != y.1 {
            assert(fc.subrange(0, rl as int)[i as int] == fc[i as int]);
            assert(fc[i as int] != fr[i as int]);
            return false;
        }
        i += 1;
    }
    assert(fc.subrange(0, rl as int) =~= fr);
    true
}

/// The normalized `target` when it lies inside the normalized `root`.
pub fn contain(root: &Vec<Comp>, target: &Vec<Comp>) -> (r: Option<Norm>)
    ensures
        r.is_some() <==> inside(root@, target@),
        r.is_some() ==> r.unwrap().anchors@ == norm_spec(target@).0 && r.unwrap().names@ == norm_spec(target@).1,
{
    let root_norm = normalize(root);
    let target_norm = normalize(target);
    let _root_len = root.len();
    let _target_len = target.len();
    proof {
        // A normalized path is no longer than the path, so its length fits.
        lemma_norm_len(root@);
        lemma_norm_len(target@);
        assert(root_norm.anchors.len() + root_norm.names.len() <= _root_len);
        assert(target_norm.anchors.len() + target_norm.names.len() <= _target_len);
    }
    if is_within(&root_norm, &target_norm) {
        Some(target_norm)
    } else {
        None
    }
}

/// A normalized path has no more components than the path it came from.
proof fn lemma_norm_len(c: Seq<Comp>)
    ensures
        norm_spec(c).0.len() + norm_spec(c).1.len() <= c.len(),
    decreases c.len(),
{
    if c.len() > 0 {
        lemma_norm_len(c.drop_last());
    }
}

/// Folding `c` followed by plain names keeps `c`'s fold and appends the names.
pub proof fn lemma_names_append(c: Seq<Comp>, extra: Seq<u64>)
    ensures
        norm_spec(c + names_of(extra)).0 == norm_spec(c).0,
        norm_spec(c + names_of(extra)).1 == norm_spec(c).1 + extra,
    decreases extra.len(),
{
    if extra.len() == 0 {
        assert(c + names_of(extra) =~= c);
        assert(norm_spec(c).1 + extra =~= norm_spec(c).1);
    } else {
        let e2 = extra.drop_last();
        lemma_names_append(c, e2);
        let s = c + names_of(extra);
        assert(s.drop_last() =~= c + names_of(e2));
        assert(s.last() == Comp::Name(extra.last()));
        assert(norm_spec(c).1 + e2.push(extra.last()) =~= norm_spec(c).1 + extra) by {
            assert(e2.push(extra.last()) =~= extra);
        }
        assert((norm_spec(c).1 + e2).push(extra.last()) =~= norm_spec(c).1 + extra);
    }
}

/// Plain names appended to a root always stay inside it.
pub proof fn lemma_plain_names_stay_inside(root: Seq<Comp>, extra: Seq<u64>)
    ensures
        inside(root, root + names_of(extra)),
{
    lemma_names_append(root, extra);
    let a = norm_spec(root).0;
    let n = norm_spec(root).1;
    let t = root + names_of(extra);
    assert(norm_spec(t).0 == a);
    assert(norm_spec(t).1 == n + extra);
    let fr = flat(a, n);
    let ft = flat(a, n + extra);
    assert(names_of(n + extra) =~= names_of(n) + names_of(extra));
    assert(ft =~= fr + names_of(extra));
    assert(ft.subrange(0, fr.len() as int) =~= fr);
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    fn norm(c: Vec<Comp>) -> (Vec<u64>, Vec<u64>) {
        let n = normalize(&c);
        (n.anchors, n.names)
    }

    #[test]
    fn folds_dots_without_climbing_past_the_anchor() {
        use Comp::*;
        assert_eq!(
            norm(vec![Anchor(0), Name(1), Cur, Name(2), Parent, Name(3)]),
            (vec![0], vec![1, 3])
        );
        assert_eq!(norm(vec![Anchor(0), Parent, Parent, Name(1)]), (vec![0], vec![1]));
        assert_eq!(norm(vec![]), (vec![], vec![]));
    }

    #[test]
    fn contains_only_paths_under_the_root() {
        use Comp::*;
        let root = vec![Anchor(0), Name(1), Name(2)];
        let inside = vec![Anchor(0), Name(1), Name(2), Name(3), Parent, Name(4)];
        assert_eq!(contain(&root, &inside).map(|n| n.names), Some(vec![1, 2, 4]));
        assert!(contain(&root, &vec![Anchor(0), Name(1), Name(2)]).is_some());
        assert!(contain(&root, &vec![Anchor(0), Name(1), Name(2), Parent, Name(5)]).is_none());
        assert!(contain(
            &root,
            &vec![Anchor(0), Name(1), Name(2), Parent, Parent, Parent, Name(1), Name(2)]
        )
        .is_some());
        assert!(contain(&root, &vec![Anchor(9), Name(1), Name(2)]).is_none());
        assert!(contain(&root, &vec![Anchor(0), Name(1)]).is_none());
        // `Name(2)` on its own is not inside a root that has an anchor.
        assert!(contain(&root, &vec![Name(1), Name(2), Name(3)]).is_none());
    }
}
