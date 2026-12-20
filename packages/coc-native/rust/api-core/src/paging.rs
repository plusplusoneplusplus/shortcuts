//! Page tokens and page windows for the list RPCs that page by offset.
//!
//! A list RPC's `page_token` is the decimal offset of the next item, and the
//! empty token means the first page. `parse_offset_token` reads one;
//! `page_size` clamps the requested size; `offset_page` cuts the window out of
//! a list whose length is known; `continue_after` gives the next offset when a
//! store pages for us and only says whether more rows follow.
//!
//! Proved for every input:
//! - A token is accepted exactly when it is empty or 1 to 15 ASCII digits, and
//!   its value is the decimal number those digits spell (so it stays below
//!   10^15, inside a JavaScript safe integer). Signs, spaces, trailing junk and
//!   anything longer are refused instead of read as 0 or a prefix.
//! - A page size is never 0 and never above the cap; 0 asks for the default.
//! - A window stays inside the list, starts at the offset (or the end), is a
//!   full page unless it reaches the end, and offers a next token exactly when
//!   items remain after it. Each next token is past the window's start, so
//!   following tokens always ends, and consecutive windows meet: the next
//!   window starts where this one ended.
//! - `continue_after` gives a next offset only when more rows follow and this
//!   page returned some, and that offset is past the current one.

use vstd::prelude::*;

verus! {

/// The longest token accepted: 15 digits stay below 2^53.
pub const MAX_TOKEN_DIGITS: usize = 15;

pub open spec fn is_digit(b: u8) -> bool {
    48 <= b && b <= 57
}

pub open spec fn all_digits(s: Seq<u8>) -> bool {
    forall|j: int| 0 <= j < s.len() ==> #[trigger] is_digit(s[j])
}

/// The number the decimal digits `s` spell.
pub open spec fn digits_value(s: Seq<u8>) -> nat
    decreases s.len(),
{
    if s.len() == 0 {
        0
    } else {
        digits_value(s.drop_last()) * 10 + (s.last() as int - 48) as nat
    }
}

pub open spec fn pow10(n: nat) -> nat
    decreases n,
{
    if n == 0 {
        1
    } else {
        10 * pow10((n - 1) as nat)
    }
}

proof fn lemma_pow10_monotone(a: nat, b: nat)
    requires
        a <= b,
    ensures
        pow10(a) <= pow10(b),
    decreases b,
{
    if a < b {
        lemma_pow10_monotone(a, (b - 1) as nat);
    }
}

proof fn lemma_pow10_14()
    ensures
        pow10(14) == 100_000_000_000_000nat,
{
    assert(pow10(14) == 100_000_000_000_000nat) by (compute);
}

proof fn lemma_pow10_15()
    ensures
        pow10(15) == 1_000_000_000_000_000nat,
{
    assert(pow10(15) == 1_000_000_000_000_000nat) by (compute);
}

/// Reads a page token: `Some(0)` for the empty token, the offset it spells
/// for 1 to 15 digits, `None` for anything else.
#[allow(clippy::manual_range_contains)]
pub fn parse_offset_token(token: &Vec<u8>) -> (r: Option<u64>)
    ensures
        token.len() == 0 ==> r == Some(0u64),
        r.is_some() <==> (token.len() == 0 || (token.len() <= MAX_TOKEN_DIGITS && all_digits(token@))),
        r.is_some() ==> r.unwrap() as nat == digits_value(token@),
        r.is_some() ==> r.unwrap() < 1_000_000_000_000_000u64,
{
    if token.len() > MAX_TOKEN_DIGITS {
        return None;
    }
    let mut v: u64 = 0;
    let mut i: usize = 0;
    while i < token.len()
        invariant
            i <= token.len(),
            token.len() <= MAX_TOKEN_DIGITS,
            all_digits(token@.subrange(0, i as int)),
            v as nat == digits_value(token@.subrange(0, i as int)),
            (v as nat) < pow10(i as nat),
        decreases token.len() - i,
    {
        let b = token[i];
        if b < 48 || b > 57 {
            assert(!is_digit(token@[i as int]));
            return None;
        }
        proof {
            lemma_pow10_monotone(i as nat, 14);
            lemma_pow10_14();
        }
        let d = (b - 48) as u64;
        assert((v as nat) * 10 + (d as nat) < pow10(i as nat) * 10) by (nonlinear_arith)
            requires
                (v as nat) < pow10(i as nat),
                d < 10,
        ;
        assert((v as nat) * 10 + (d as nat) < 1_000_000_000_000_000nat) by (nonlinear_arith)
            requires
                (v as nat) < 100_000_000_000_000nat,
                d < 10,
        ;
        let ghost before = token@.subrange(0, i as int);
        let ghost after = token@.subrange(0, i as int + 1);
        assert(after.drop_last() =~= before);
        assert(after.last() == b);
        v = v * 10 + d;
        i += 1;
        assert(all_digits(after)) by {
            assert forall|j: int| 0 <= j < after.len() implies #[trigger] is_digit(after[j]) by {
                if j < before.len() {
                    assert(after[j] == before[j]);
                }
            }
        }
    }
    assert(token@.subrange(0, token.len() as int) =~= token@);
    proof {
        lemma_pow10_monotone(token.len() as nat, 15);
        lemma_pow10_15();
    }
    Some(v)
}

/// The page size to serve: `requested`, `default` when it is 0, never above
/// `max`.
pub fn page_size(requested: u64, default: u64, max: u64) -> (r: u64)
    requires
        1 <= default <= max,
    ensures
        1 <= r <= max,
        requested == 0 ==> r == default,
        0 < requested <= max ==> r == requested,
        requested > max ==> r == max,
{
    if requested == 0 {
        default
    } else if requested > max {
        max
    } else {
        requested
    }
}

pub struct PageWindow {
    pub start: u64,
    pub end: u64,
    /// Items remain after `end`: the next token is `end`.
    pub more: bool,
}

/// The window of a `total`-item list that starts at `offset` and holds at
/// most `size` items.
pub fn offset_page(total: u64, offset: u64, size: u64) -> (w: PageWindow)
    requires
        size >= 1,
    ensures
        w.start == if offset < total { offset } else { total },
        w.start <= w.end <= total,
        w.end - w.start <= size,
        w.end == total || w.end - w.start == size,
        w.more <==> w.end < total,
        w.more ==> w.end > w.start,
        w.more ==> offset_page_spec(total, w.end as nat, size as nat).0 == w.end,
{
    let start = if offset < total { offset } else { total };
    let left = total - start;
    let take = if size < left { size } else { left };
    let end = start + take;
    PageWindow { start, end, more: end < total }
}

/// The start and end `offset_page` gives, as a spec.
pub open spec fn offset_page_spec(total: u64, offset: nat, size: nat) -> (nat, nat) {
    let start = if offset < total { offset } else { total as nat };
    let left = (total - start) as nat;
    let take = if size < left { size } else { left };
    (start, start + take)
}

/// The next offset after a store page that started at `offset`, returned
/// `returned` rows and says whether more follow.
pub fn continue_after(offset: u64, returned: u64, has_more: bool) -> (r: Option<u64>)
    ensures
        r.is_some() <==> (has_more && returned > 0 && offset as nat + returned as nat <= u64::MAX as nat),
        r.is_some() ==> r.unwrap() == offset + returned,
        r.is_some() ==> r.unwrap() > offset,
{
    if !has_more || returned == 0 || returned > u64::MAX - offset {
        None
    } else {
        Some(offset + returned)
    }
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(s: &str) -> Option<u64> {
        parse_offset_token(&s.as_bytes().to_vec())
    }

    #[test]
    fn tokens() {
        assert_eq!(parse(""), Some(0));
        assert_eq!(parse("0"), Some(0));
        assert_eq!(parse("120"), Some(120));
        assert_eq!(parse("999999999999999"), Some(999_999_999_999_999));
        for bad in ["-3", "12abc", " 1", "1.5", "1e3", "1000000000000000", "+1"] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn windows_cover_the_list_once() {
        for total in 0..20u64 {
            for size in 1..7u64 {
                let mut seen = Vec::new();
                let mut offset = 0;
                loop {
                    let w = offset_page(total, offset, size);
                    seen.extend(w.start..w.end);
                    if !w.more {
                        break;
                    }
                    offset = w.end;
                }
                assert_eq!(seen, (0..total).collect::<Vec<_>>());
            }
        }
        let w = offset_page(5, 9, 3);
        assert_eq!((w.start, w.end, w.more), (5, 5, false));
    }

    #[test]
    fn sizes_and_continuation() {
        assert_eq!(page_size(0, 50, 200), 50);
        assert_eq!(page_size(500, 50, 200), 200);
        assert_eq!(page_size(7, 50, 200), 7);
        assert_eq!(continue_after(10, 5, true), Some(15));
        assert_eq!(continue_after(10, 0, true), None);
        assert_eq!(continue_after(10, 5, false), None);
        assert_eq!(continue_after(u64::MAX, 1, true), None);
    }
}
