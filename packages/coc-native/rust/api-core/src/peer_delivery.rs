//! Delivery rules of the event channel between CoC servers
//! (`core/src/peer_channel`): when a received event runs, when a sender gives
//! up, how long a receiver remembers what it handled, and which path carries
//! a server's events to a peer.
//!
//! Every event a server queues for a peer gets a number (`seq`) that grows in
//! queue order, and the open sending database has an id (`epoch`), new every
//! time it opens (so a database restored from a copy, whose numbers may repeat
//! ones the receiver already counted, never has an event skipped). The receiver keeps
//! one cursor per sender: the epoch it last saw and the highest `seq` it
//! handled from it. Both paths into a receiver (the sender's `Deliver` call
//! and the receiver's own `Stream` from the sender) go through [`admit`], one
//! event at a time per sender. Requests (`request()`) are not queued and carry
//! `seq` 0; they are told apart by id alone.
//!
//! Proved for every input:
//! - A queued event runs only when its number is above the cursor, so over any
//!   series of deliveries, by any paths, in any interleaving, repeats included,
//!   the numbers that run are strictly increasing: no queued event runs twice,
//!   and they run in queue order ([`lemma_runs_increase`]).
//! - Nothing is skipped: when every offer lists the waiting events above the
//!   receiver's cursor oldest first (as both paths do) and stops at the first
//!   one that fails, an event the cursor passes has run
//!   ([`lemma_no_event_skipped`]).
//! - A new sending database (another epoch) starts the cursor over, so its
//!   events are never mistaken for old ones.
//! - A sender gives up on an event only once it is 24 hours old, never because
//!   of a number of failed tries.
//! - A receiver remembers a handled event long enough that no repeat can come
//!   after it forgot ([`lemma_repeat_finds_record`]).
//! - The retry wait stays between its bounds and never overflows.
//! - The two directions between two servers that can both dial each other use
//!   one path each.
//! - A call names the server it is for; one named for another identity is
//!   refused whole, and one that names no one (an older sender) is accepted
//!   ([`addressed`]).
//! - Large data moves in pieces that are written only where the receiver's
//!   copy ends: whatever pieces arrive, by Fetch or Put, repeated, late or out
//!   of order, the copy is always a gap-free prefix of the data that only
//!   grows and never passes its size ([`accept_chunk`], [`lemma_copy_is_prefix`]);
//!   events over [`MAX_EVENT_BYTES`] are refused.
//!
//! Assumed (not provable here, covered by tests):
//! - The database keeps a write once it says so, and the record of a run and
//!   the cursor move are one transaction (store tests reopen the file at each
//!   crash point).
//! - A crash after a handler finished and before its record was saved runs the
//!   handler again on the repeat; handlers make that harmless by checking the
//!   event id (`thread.message` posts with it as the request id and forwards
//!   with an id derived from it; `thread.start` passes the caller's request
//!   id, which the sandbox manager dedupes; `sandboxes.changed` only asks for
//!   a fresh pull).
//! - The sender sends from its oldest unacknowledged event and stops at the
//!   first one refused (the outbox and both transports do; two-server tests).
//! - Clocks move forward, and a call takes under `MAX_TRANSIT_MS`.

use vstd::prelude::*;

verus! {

/// An event is given up after this long undelivered.
pub const EVENT_TTL_MS: u64 = 86_400_000;
/// The longest an event can be on its way: a request or delivery that started
/// before the sender gave up can still arrive this much later.
pub const MAX_TRANSIT_MS: u64 = 3_600_000;
/// How long a receiver remembers a handled event.
pub const SEEN_TTL_MS: u64 = 172_800_000;

/// What to do with one received event.
#[derive(PartialEq, Eq, Debug)]
pub enum Admit {
    /// Run its handler; then record it (and advance the cursor) in one write.
    Run,
    /// Handled before: answer from the record, run nothing.
    Duplicate,
}

pub open spec fn admit_spec(same_epoch: bool, cursor: u64, seq: u64, seen: bool) -> bool {
    if seen {
        false
    } else if seq == 0 || !same_epoch {
        true
    } else {
        seq > cursor
    }
}

/// Whether a received event runs. `same_epoch`: it comes from the sending
/// database the cursor was kept for; `cursor`: the highest number handled from
/// it; `seen`: its id was handled before (and is still remembered).
pub fn admit(same_epoch: bool, cursor: u64, seq: u64, seen: bool) -> (r: Admit)
    ensures
        (r == Admit::Run) == admit_spec(same_epoch, cursor, seq, seen),
        seen ==> r == Admit::Duplicate,
        same_epoch && seq > 0 && seq <= cursor ==> r == Admit::Duplicate,
{
    if seen {
        Admit::Duplicate
    } else if seq == 0 || !same_epoch || seq > cursor {
        Admit::Run
    } else {
        Admit::Duplicate
    }
}

pub open spec fn advance_spec(same_epoch: bool, cursor: u64, seq: u64) -> u64 {
    if seq == 0 {
        if same_epoch { cursor } else { 0 }
    } else if !same_epoch {
        seq
    } else if seq > cursor {
        seq
    } else {
        cursor
    }
}

/// The cursor after an event ran. A new epoch starts it over at the event.
pub fn advance(same_epoch: bool, cursor: u64, seq: u64) -> (r: u64)
    ensures
        r == advance_spec(same_epoch, cursor, seq),
        same_epoch ==> r >= cursor,
        seq > 0 ==> r >= seq,
{
    if seq == 0 {
        if same_epoch { cursor } else { 0 }
    } else if !same_epoch || seq > cursor {
        seq
    } else {
        cursor
    }
}

/// The numbers that run when `offers` arrive in this order at a receiver whose
/// cursor is `cursor` (one epoch, queued events only, ids not yet seen).
pub open spec fn runs(offers: Seq<u64>, cursor: u64) -> Seq<u64>
    decreases offers.len(),
{
    if offers.len() == 0 {
        Seq::empty()
    } else {
        let s = offers[0];
        if s > cursor {
            seq![s] + runs(offers.drop_first(), s)
        } else {
            runs(offers.drop_first(), cursor)
        }
    }
}

/// The cursor after `offers`.
pub open spec fn cursor_after(offers: Seq<u64>, cursor: u64) -> u64
    decreases offers.len(),
{
    if offers.len() == 0 {
        cursor
    } else {
        let s = offers[0];
        cursor_after(offers.drop_first(), if s > cursor { s } else { cursor })
    }
}

/// Whatever arrives, by whichever paths and however often, the numbers that
/// run are above the starting cursor and strictly increasing: each queued
/// event runs at most once, in queue order.
pub proof fn lemma_runs_increase(offers: Seq<u64>, cursor: u64)
    ensures
        forall|i: int| 0 <= i < runs(offers, cursor).len() ==> runs(offers, cursor)[i] > cursor,
        forall|i: int, j: int|
            0 <= i < j < runs(offers, cursor).len() ==> runs(offers, cursor)[i] < runs(offers, cursor)[j],
    decreases offers.len(),
{
    if offers.len() > 0 {
        let s = offers[0];
        let rest = offers.drop_first();
        if s > cursor {
            lemma_runs_increase(rest, s);
            let tail = runs(rest, s);
            assert(runs(offers, cursor) == seq![s] + tail);
            assert forall|i: int| 0 <= i < runs(offers, cursor).len() implies runs(offers, cursor)[i] > cursor by {
                if i > 0 {
                    assert(runs(offers, cursor)[i] == tail[i - 1]);
                }
            }
            assert forall|i: int, j: int|
                0 <= i < j < runs(offers, cursor).len() implies runs(offers, cursor)[i] < runs(offers, cursor)[j] by {
                assert(runs(offers, cursor)[j] == tail[j - 1]);
                if i > 0 {
                    assert(runs(offers, cursor)[i] == tail[i - 1]);
                }
            }
        } else {
            lemma_runs_increase(rest, cursor);
            assert(runs(offers, cursor) == runs(rest, cursor));
        }
    } else {
        assert(runs(offers, cursor) =~= Seq::<u64>::empty());
    }
}

/// No queued event runs twice: a number appears at most once among the runs.
pub proof fn lemma_runs_once(offers: Seq<u64>, cursor: u64, i: int, j: int)
    requires
        0 <= i < runs(offers, cursor).len(),
        0 <= j < runs(offers, cursor).len(),
        runs(offers, cursor)[i] == runs(offers, cursor)[j],
    ensures
        i == j,
{
    lemma_runs_increase(offers, cursor);
}

/// `offer` lists, oldest first, every waiting number above `cursor` up to its
/// last one: what both paths send (the sender's outbox from its oldest
/// unacknowledged event, the receiver's stream after its cursor).
pub open spec fn complete_offer(offer: Seq<u64>, waiting: Set<u64>, cursor: u64) -> bool {
    &&& increasing(offer)
    &&& forall|i: int| 0 <= i < offer.len() ==> waiting.contains(offer[i])
    &&& offer.len() > 0 ==> forall|s: u64|
        waiting.contains(s) && s > cursor && s <= offer[offer.len() - 1] ==> offer.contains(s)
}

/// Nothing is skipped: after a complete offer is handled in order, every
/// waiting number the cursor passed is among the numbers that ran.
pub proof fn lemma_no_event_skipped(offer: Seq<u64>, waiting: Set<u64>, cursor: u64, s: u64)
    requires
        complete_offer(offer, waiting, cursor),
        waiting.contains(s),
        s > cursor,
        s <= cursor_after(offer, cursor),
    ensures
        runs(offer, cursor).contains(s),
    decreases offer.len(),
{
    if offer.len() == 0 {
        assert(cursor_after(offer, cursor) == cursor);
    } else {
        let first = offer[0];
        let rest = offer.drop_first();
        lemma_cursor_after_increasing(offer, cursor);
        assert(s <= offer[offer.len() - 1]);
        assert(offer.contains(s));
        let k = choose|k: int| 0 <= k < offer.len() && offer[k] == s;
        if k == 0 {
            assert(first > cursor);
            assert(runs(offer, cursor)[0] == s);
        } else {
            // The first number is below s and above the cursor, so it runs and
            // becomes the cursor for the rest.
            assert(first < s);
            if first > cursor {
                assert(complete_offer(rest, waiting, first)) by {
                    assert forall|i: int, j: int| 0 <= i < j < rest.len() implies rest[i] < rest[j] by {
                        assert(rest[i] == offer[i + 1] && rest[j] == offer[j + 1]);
                    }
                    assert forall|i: int| 0 <= i < rest.len() implies waiting.contains(rest[i]) by {
                        assert(rest[i] == offer[i + 1]);
                    }
                    if rest.len() > 0 {
                        assert forall|t: u64| waiting.contains(t) && t > first && t <= rest[rest.len() - 1] implies rest.contains(t) by {
                            assert(rest[rest.len() - 1] == offer[offer.len() - 1]);
                            assert(offer.contains(t));
                            let m = choose|m: int| 0 <= m < offer.len() && offer[m] == t;
                            assert(m != 0);
                            assert(rest[m - 1] == t);
                        }
                    }
                }
                assert(rest[k - 1] == s);
                assert(cursor_after(offer, cursor) == cursor_after(rest, first));
                lemma_no_event_skipped(rest, waiting, first, s);
                assert(runs(offer, cursor) == seq![first] + runs(rest, first));
                let t = choose|t: int| 0 <= t < runs(rest, first).len() && runs(rest, first)[t] == s;
                assert(runs(offer, cursor)[t + 1] == s);
            } else {
                // A number at or below the cursor: the offer is complete above
                // the cursor, so it is the same offer without it.
                assert(complete_offer(rest, waiting, cursor)) by {
                    assert forall|i: int, j: int| 0 <= i < j < rest.len() implies rest[i] < rest[j] by {
                        assert(rest[i] == offer[i + 1] && rest[j] == offer[j + 1]);
                    }
                    assert forall|i: int| 0 <= i < rest.len() implies waiting.contains(rest[i]) by {
                        assert(rest[i] == offer[i + 1]);
                    }
                    if rest.len() > 0 {
                        assert forall|t: u64| waiting.contains(t) && t > cursor && t <= rest[rest.len() - 1] implies rest.contains(t) by {
                            assert(rest[rest.len() - 1] == offer[offer.len() - 1]);
                            assert(offer.contains(t));
                            let m = choose|m: int| 0 <= m < offer.len() && offer[m] == t;
                            assert(m != 0);
                            assert(rest[m - 1] == t);
                        }
                    }
                }
                assert(rest[k - 1] == s);
                assert(cursor_after(offer, cursor) == cursor_after(rest, cursor));
                lemma_no_event_skipped(rest, waiting, cursor, s);
                assert(runs(offer, cursor) == runs(rest, cursor));
            }
        }
    }
}

pub open spec fn increasing(offer: Seq<u64>) -> bool {
    forall|i: int, j: int| 0 <= i < j < offer.len() ==> offer[i] < offer[j]
}

/// After an offer in increasing order, the cursor is the larger of the old
/// cursor and the offer's last number.
pub proof fn lemma_cursor_after_increasing(offer: Seq<u64>, cursor: u64)
    requires
        increasing(offer),
    ensures
        offer.len() == 0 ==> cursor_after(offer, cursor) == cursor,
        offer.len() > 0 ==> cursor_after(offer, cursor) == (if offer[offer.len() - 1] > cursor {
            offer[offer.len() - 1]
        } else {
            cursor
        }),
    decreases offer.len(),
{
    if offer.len() > 0 {
        let s = offer[0];
        let rest = offer.drop_first();
        let next = if s > cursor { s } else { cursor };
        assert(increasing(rest)) by {
            assert forall|i: int, j: int| 0 <= i < j < rest.len() implies rest[i] < rest[j] by {
                assert(rest[i] == offer[i + 1] && rest[j] == offer[j + 1]);
            }
        }
        lemma_cursor_after_increasing(rest, next);
        if rest.len() > 0 {
            assert(rest[rest.len() - 1] == offer[offer.len() - 1]);
            assert(offer[0] < offer[offer.len() - 1]);
        }
    }
}

pub open spec fn give_up_spec(created_ms: u64, now_ms: u64) -> bool {
    now_ms as int >= created_ms as int + EVENT_TTL_MS as int
}

/// Whether a sender gives up on an event queued at `created_ms`. Only age
/// counts: a peer that is offline or failing keeps the full 24 hours.
pub fn give_up(created_ms: u64, now_ms: u64) -> (r: bool)
    ensures
        r == give_up_spec(created_ms, now_ms),
        r ==> now_ms - created_ms >= EVENT_TTL_MS,
{
    now_ms >= created_ms && now_ms - created_ms >= EVENT_TTL_MS
}

pub open spec fn keep_seen_spec(seen_ms: u64, now_ms: u64) -> bool {
    (now_ms as int) < seen_ms as int + SEEN_TTL_MS as int
}

/// Whether a receiver still keeps the record of an event it handled at
/// `seen_ms`.
pub fn keep_seen(seen_ms: u64, now_ms: u64) -> (r: bool)
    ensures
        r == keep_seen_spec(seen_ms, now_ms),
{
    now_ms < seen_ms || now_ms - seen_ms < SEEN_TTL_MS
}

/// A repeat of an event can come only while its sender still holds it (until
/// it is 24 hours old) plus the time a call takes; the receiver handled it no
/// earlier than it was queued, and keeps its record twice as long. So a repeat
/// always finds the record.
pub proof fn lemma_repeat_finds_record(created_ms: u64, handled_ms: u64, repeat_ms: u64)
    requires
        handled_ms >= created_ms,
        repeat_ms >= handled_ms,
        repeat_ms as int <= created_ms as int + EVENT_TTL_MS as int + MAX_TRANSIT_MS as int,
    ensures
        keep_seen_spec(handled_ms, repeat_ms),
{
}

/// The wait before the next try: doubled, within `[min, max]`.
pub fn next_backoff(current: u64, min: u64, max: u64) -> (r: u64)
    requires
        min <= max,
    ensures
        min <= r <= max,
        current >= min && current <= max / 2 ==> r == current * 2,
{
    if current < min {
        min
    } else if current > max / 2 {
        max
    } else {
        current * 2
    }
}

/// Whether a server sends its queued events for `peer` on the stream that peer
/// holds open to it. Not when it delivers them itself: a server that can dial
/// the peer (and is reaching it) uses `Deliver`, so each direction has one
/// path. When its own dialing fails, the stream takes over; a switch can offer
/// an event on both paths once, which [`admit`] answers as a repeat.
pub fn stream_carries_events(dials_peer: bool, delivering: bool) -> (r: bool)
    ensures
        r == !(dials_peer && delivering),
{
    !(dials_peer && delivering)
}

/// Whether a call to this server is acted on. `to_given`: the caller named
/// the identity it means to reach; `to_is_me`: that is this server's own.
/// A call named for another identity (a different server took the address)
/// is refused before anything in it is applied, so an event is never run
/// by a server it was not queued for; a call that names no one (a sender
/// from before `to`) is accepted, so either server can be updated first.
pub fn addressed(to_given: bool, to_is_me: bool) -> (r: bool)
    ensures
        r == (!to_given || to_is_me),
        !to_given ==> r,
        to_given && !to_is_me ==> !r,
{
    !to_given || to_is_me
}

/// The most an event may carry; larger data goes as shared data.
pub const MAX_EVENT_BYTES: u64 = 262_144;
/// The size of one piece of shared data.
pub const CHUNK_BYTES: u64 = 1_048_576;

/// Whether an event of `len` bytes may be queued.
pub fn event_fits(len: u64) -> (r: bool)
    ensures
        r == (len <= MAX_EVENT_BYTES),
{
    len <= MAX_EVENT_BYTES
}

pub open spec fn accept_chunk_spec(received: u64, offset: u64, len: u64, size: u64) -> u64 {
    if offset == received && len > 0 && len <= size - received {
        (received + len) as u64
    } else {
        received
    }
}

/// Where the receiver's copy of shared data of `size` bytes stands after a
/// piece of `len` bytes at `offset` arrives, when it stood at `received`.
/// The piece is written only when it starts exactly where the copy ends and
/// fits in the data.
pub fn accept_chunk(received: u64, offset: u64, len: u64, size: u64) -> (r: u64)
    requires
        received <= size,
    ensures
        r == accept_chunk_spec(received, offset, len, size),
        received <= r <= size,
        r != received ==> offset == received && r == received + len,
{
    if offset == received && len > 0 && len <= size - received {
        received + len
    } else {
        received
    }
}

/// The copy after a series of pieces `(offset, len)` arrives.
pub open spec fn copy_after(pieces: Seq<(u64, u64)>, received: u64, size: u64) -> u64
    decreases pieces.len(),
{
    if pieces.len() == 0 {
        received
    } else {
        copy_after(
            pieces.drop_first(),
            accept_chunk_spec(received, pieces[0].0, pieces[0].1, size),
            size,
        )
    }
}

/// Whatever pieces arrive, in any order and however often, the copy only
/// grows and never passes the data's size.
pub proof fn lemma_copy_is_prefix(pieces: Seq<(u64, u64)>, received: u64, size: u64)
    requires
        received <= size,
    ensures
        received <= copy_after(pieces, received, size) <= size,
    decreases pieces.len(),
{
    if pieces.len() > 0 {
        let next = accept_chunk_spec(received, pieces[0].0, pieces[0].1, size);
        lemma_copy_is_prefix(pieces.drop_first(), next, size);
    }
}

/// How much of shared data of `size` bytes to send from `offset`.
pub fn chunk_len(offset: u64, size: u64) -> (r: u64)
    ensures
        offset >= size ==> r == 0,
        offset < size ==> 0 < r <= CHUNK_BYTES && r <= size - offset,
{
    if offset >= size {
        0
    } else if size - offset < CHUNK_BYTES {
        size - offset
    } else {
        CHUNK_BYTES
    }
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pieces_land_only_where_the_copy_ends() {
        assert_eq!(accept_chunk(0, 0, 10, 25), 10);
        assert_eq!(accept_chunk(10, 0, 10, 25), 10);
        assert_eq!(accept_chunk(10, 20, 5, 25), 10);
        assert_eq!(accept_chunk(10, 10, 20, 25), 10);
        assert_eq!(accept_chunk(20, 20, 5, 25), 25);
        assert_eq!(chunk_len(0, 3 * CHUNK_BYTES), CHUNK_BYTES);
        assert_eq!(chunk_len(CHUNK_BYTES, CHUNK_BYTES + 7), 7);
        assert_eq!(chunk_len(9, 9), 0);
        assert!(event_fits(MAX_EVENT_BYTES) && !event_fits(MAX_EVENT_BYTES + 1));
    }

    #[test]
    fn admits_only_new_numbers() {
        assert_eq!(admit(true, 5, 6, false), Admit::Run);
        assert_eq!(admit(true, 5, 5, false), Admit::Duplicate);
        assert_eq!(admit(true, 5, 9, true), Admit::Duplicate);
        assert_eq!(admit(false, 50, 1, false), Admit::Run);
        assert_eq!(admit(true, 50, 0, false), Admit::Run);
        assert_eq!(advance(true, 5, 3), 5);
        assert_eq!(advance(false, 50, 1), 1);
    }

    #[test]
    fn gives_up_by_age_only() {
        assert!(!give_up(1_000, 1_000 + EVENT_TTL_MS - 1));
        assert!(give_up(1_000, 1_000 + EVENT_TTL_MS));
        assert!(!give_up(5_000, 1_000));
        assert!(keep_seen(0, SEEN_TTL_MS - 1));
        assert!(!keep_seen(0, SEEN_TTL_MS));
    }

    #[test]
    fn backoff_stays_in_bounds() {
        assert_eq!(next_backoff(0, 1_000, 10_000), 1_000);
        assert_eq!(next_backoff(4_000, 1_000, 10_000), 8_000);
        assert_eq!(next_backoff(8_000, 1_000, 10_000), 10_000);
        assert_eq!(next_backoff(u64::MAX, 1_000, 10_000), 10_000);
    }

    #[test]
    fn one_path_per_direction() {
        assert!(!stream_carries_events(true, true));
        assert!(stream_carries_events(true, false));
        assert!(stream_carries_events(false, false));
    }
}
