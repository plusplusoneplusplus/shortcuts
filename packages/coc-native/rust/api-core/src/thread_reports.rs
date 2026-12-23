//! Handing a project thread's finished runs, questions and pull request
//! changes back to the chat that started it, when the thread runs on another
//! server (or in a sandbox here).
//!
//! `core/src/sandboxes/project_threads/report.rs` keeps one ledger per thread:
//! the runs the parent chat still has to hear, oldest first, and the ones it
//! was told. It turns report keys into `u64` and asks these functions what to
//! do with a run, what an answer from the parent chat does to the ledger, and
//! what is news about a pull request.
//!
//! Proved for every input:
//! - A run that was handled or already waits is never added again, and only
//!   the oldest waiting run is offered, so the parent chat hears runs in the
//!   order they finished ([`place`], [`lemma_told_in_order`]).
//! - A run leaves the ledger only when the parent chat took it, refused it, or
//!   failed to take it `max` times; every other answer, including "busy",
//!   keeps it. No other run is touched ([`settle`]).
//! - Only notices about something that can pass (an open question, a wait for a
//!   usage limit) are ever withdrawn, and never the current one ([`withdraw`]).
//! - A run that finished before its thread was resolved is still told
//!   ([`owed_after_resolve`]).
//! - A finished run is told even while an older question set stays open, and
//!   the run that asked is not told a second time ([`after_question`]).
//! - A pull request that was merged never goes back to another state, and once
//!   a state was told it is not news again ([`merge_state`], [`pr_news`],
//!   [`lemma_told_once`]).
//! - A listing read before a thread last changed here, or before a listing that
//!   was already used, is never used for it ([`listing_is_current`],
//!   [`lemma_newest_listing_wins`]).
//!
//! Assumed, not proved: equal keys mean the same run; the host's listing says
//! what its chats did; the parent chat drops a second delivery with the same
//! receipt.

use vstd::prelude::*;

verus! {

/// One run the parent chat still has to hear.
pub struct Waiting {
    pub key: u64,
    /// Failed deliveries so far.
    pub attempts: u64,
    /// A notice that can stop being true (an open question, a usage limit).
    pub passing: bool,
}

pub open spec fn keys(w: Seq<Waiting>) -> Seq<u64> {
    w.map_values(|x: Waiting| x.key)
}

/// Where a run found in the listing goes.
pub enum Place {
    /// The parent chat already has it (or gave up on it).
    Handled,
    /// It already waits in the ledger.
    Waits,
    /// Nothing older waits: offer it now.
    Offer,
    /// Something older waits: add it to the end.
    Queue,
}

#[allow(clippy::len_zero)]
pub fn place(waiting: &Vec<u64>, handled: &Vec<u64>, key: u64) -> (r: Place)
    ensures
        r == Place::Handled <==> handled@.contains(key),
        r == Place::Waits <==> !handled@.contains(key) && waiting@.contains(key),
        r == Place::Offer ==> waiting.len() == 0,
        r == Place::Offer || r == Place::Queue ==> !handled@.contains(key) && !waiting@.contains(key),
        r == Place::Queue ==> waiting.len() > 0,
{
    if holds(handled, key) {
        Place::Handled
    } else if holds(waiting, key) {
        Place::Waits
    } else if waiting.len() == 0 {
        Place::Offer
    } else {
        Place::Queue
    }
}

fn holds(keys: &Vec<u64>, key: u64) -> (r: bool)
    ensures
        r == keys@.contains(key),
{
    let mut i: usize = 0;
    while i < keys.len()
        invariant
            i <= keys.len(),
            forall|j: int| 0 <= j < i ==> #[trigger] keys@[j] != key,
        decreases keys.len() - i,
    {
        if keys[i] == key {
            assert(keys@[i as int] == key);
            return true;
        }
        i += 1;
    }
    false
}

/// How the parent chat answered an offer.
pub enum Answer {
    /// It has the run.
    Told,
    /// It is busy: offer again, at no cost.
    Busy,
    /// The delivery failed: offer again, a bounded number of times.
    Failed,
    /// It will never take it.
    Refused,
}

/// What an answer means for the offered run.
pub enum Settled {
    /// It keeps waiting, with this many failed deliveries.
    Waits(u64),
    Told,
    GivenUp,
}

/// What `answer` makes of a run that failed `attempts` times before.
pub fn settle(attempts: u64, answer: &Answer, max: u64) -> (r: Settled)
    requires
        max > 0,
    ensures
        r == Settled::Told <==> *answer == Answer::Told,
        r == Settled::GivenUp <==> *answer == Answer::Refused || (*answer == Answer::Failed && attempts + 1 >= max),
        *answer == Answer::Busy ==> r == Settled::Waits(attempts),
        *answer == Answer::Failed && attempts + 1 < max ==> r == Settled::Waits((attempts + 1) as u64),
{
    match answer {
        Answer::Told => Settled::Told,
        Answer::Refused => Settled::GivenUp,
        Answer::Busy => Settled::Waits(attempts),
        Answer::Failed => if attempts >= max - 1 {
            Settled::GivenUp
        } else {
            Settled::Waits(attempts + 1)
        },
    }
}

/// Whether waiting run `w` stays, now that the thread's current notice is
/// `current` (a question that is still open, a limit it still waits for).
pub fn stays(w: &Waiting, current: Option<u64>) -> (r: bool)
    ensures
        !w.passing ==> r,
        current == Some(w.key) ==> r,
        r == (!w.passing || current == Some(w.key)),
{
    if !w.passing {
        return true;
    }
    match current {
        Some(key) => key == w.key,
        None => false,
    }
}

/// The waiting runs that stay, by index, in order. A passing notice that is no
/// longer true is withdrawn; a run result never is.
pub fn withdraw(waiting: &Vec<Waiting>, current: Option<u64>) -> (r: Vec<usize>)
    ensures
        forall|k: int| 0 <= k < r.len() ==> (#[trigger] r@[k]) < waiting.len(),
        forall|a: int, b: int| 0 <= a < b < r.len() ==> #[trigger] r@[a] < #[trigger] r@[b],
        forall|j: int| 0 <= j < waiting.len() && !(#[trigger] waiting@[j]).passing ==> r@.contains(j as usize),
        forall|j: int| 0 <= j < waiting.len() && current == Some((#[trigger] waiting@[j]).key) ==> r@.contains(j as usize),
{
    let mut r: Vec<usize> = Vec::new();
    let mut i: usize = 0;
    while i < waiting.len()
        invariant
            i <= waiting.len(),
            forall|k: int| 0 <= k < r.len() ==> (#[trigger] r@[k]) < i,
            forall|a: int, b: int| 0 <= a < b < r.len() ==> #[trigger] r@[a] < #[trigger] r@[b],
            forall|j: int| 0 <= j < i && (!(#[trigger] waiting@[j]).passing || current == Some(waiting@[j].key)) ==> r@.contains(j as usize),
        decreases waiting.len() - i,
    {
        let ghost before = r@;
        if stays(&waiting[i], current) {
            r.push(i);
            assert(r@[before.len() as int] == i);
            assert forall|j: int| 0 <= j < i && (!(#[trigger] waiting@[j]).passing || current == Some(waiting@[j].key)) implies r@.contains(j as usize) by {
                let k = choose|k: int| 0 <= k < before.len() && before[k] == j as usize;
                assert(r@[k] == j as usize);
            }
        }
        i += 1;
    }
    r
}

/// Whether the finished run of a resolved thread is still owed to the parent
/// chat: it ended no later than the thread was resolved. A run cancelled by
/// whoever resolved the thread is not news.
pub fn owed_after_resolve(ended_ms: u64, resolved_ms: u64, cancelled: bool) -> (r: bool)
    ensures
        r == (!cancelled && ended_ms <= resolved_ms),
{
    !cancelled && ended_ms <= resolved_ms
}

/// What to do with a thread whose question set was already told and is still
/// open. Times are the run's end; `None` while it runs.
pub enum AfterQuestion {
    /// Nothing new.
    Nothing,
    /// The run that asked just ended: remember its end, its question was told.
    AskingRunEnded,
    /// A later run ended: tell it.
    LaterRun,
}

/// `asking_end`: when the run that asked ended, as far as is known here;
/// `ended`: when the chat's latest run ended.
pub fn after_question(asking_end: Option<u64>, ended: Option<u64>) -> (r: AfterQuestion)
    ensures
        r == AfterQuestion::LaterRun <==> asking_end.is_some() && ended.is_some() && asking_end != ended,
        r == AfterQuestion::AskingRunEnded <==> asking_end.is_none() && ended.is_some(),
{
    match (asking_end, ended) {
        (_, None) => AfterQuestion::Nothing,
        (None, Some(_)) => AfterQuestion::AskingRunEnded,
        (Some(a), Some(b)) => if a == b { AfterQuestion::Nothing } else { AfterQuestion::LaterRun },
    }
}

/// A pull request's state, a draft being open.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Structural)]
pub enum PrState {
    Open,
    Closed,
    Merged,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Structural)]
pub enum PrNews {
    Opened,
    Closed,
    Merged,
}

/// The state to go by when `known` was seen before and `listed` is listed now:
/// a merge is final, whatever an older listing still says.
pub fn merge_state(known: Option<PrState>, listed: PrState) -> (r: PrState)
    ensures
        known == Some(PrState::Merged) ==> r == PrState::Merged,
        known != Some(PrState::Merged) ==> r == listed,
{
    match known {
        Some(PrState::Merged) => PrState::Merged,
        _ => listed,
    }
}

pub open spec fn pr_news_spec(told: Option<PrState>, listed: PrState) -> Option<PrNews> {
    if told == Some(PrState::Merged) || told == Some(listed) {
        None
    } else {
        match listed {
            PrState::Merged => Some(PrNews::Merged),
            PrState::Closed => Some(PrNews::Closed),
            PrState::Open => if told.is_none() { Some(PrNews::Opened) } else { None },
        }
    }
}

/// What the parent chat has not heard yet about a pull request it was told is
/// `told` and that is listed as `listed`.
pub fn pr_news(told: Option<PrState>, listed: PrState) -> (r: Option<PrNews>)
    ensures
        r == pr_news_spec(told, listed),
{
    match (told, listed) {
        (Some(PrState::Merged), _) => None,
        (Some(PrState::Closed), PrState::Closed) => None,
        (_, PrState::Merged) => Some(PrNews::Merged),
        (_, PrState::Closed) => Some(PrNews::Closed),
        (None, PrState::Open) => Some(PrNews::Opened),
        (Some(_), PrState::Open) => None,
    }
}

/// Whether a listing may be used for a thread. `read` numbers the listing by
/// when its read began; `floor` is the count when the thread last changed here
/// or the newest listing already used for it, whichever is later.
pub fn listing_is_current(read: u64, floor: u64) -> (r: bool)
    ensures
        r == (read >= floor),
{
    read >= floor
}

// ---------------------------------------------------------------------------
// What the steps add up to
// ---------------------------------------------------------------------------

/// One thread's ledger over time: `seen` are its runs in the order they were
/// found, `done` the ones the parent chat was told or that were given up on.
pub struct Ledger {
    pub seen: Seq<u64>,
    pub done: Seq<u64>,
    pub waiting: Seq<u64>,
}

pub open spec fn ledger_ok(l: Ledger) -> bool {
    &&& l.seen == l.done + l.waiting
    &&& l.seen.no_duplicates()
}

/// A run found in a listing, placed by [`place`].
pub open spec fn found(l: Ledger, key: u64) -> Ledger {
    if l.done.contains(key) || l.waiting.contains(key) {
        l
    } else {
        Ledger { seen: l.seen.push(key), done: l.done, waiting: l.waiting.push(key) }
    }
}

/// The oldest waiting run was offered; `settled` unless it keeps waiting.
pub open spec fn offered(l: Ledger, settled: bool) -> Ledger {
    if settled && l.waiting.len() > 0 {
        Ledger { seen: l.seen, done: l.done.push(l.waiting[0]), waiting: l.waiting.drop_first() }
    } else {
        l
    }
}

pub enum LedgerStep {
    Found(u64),
    Offered(bool),
}

pub open spec fn after(l: Ledger, steps: Seq<LedgerStep>) -> Ledger
    decreases steps.len(),
{
    if steps.len() == 0 {
        l
    } else {
        let before = after(l, steps.drop_last());
        match steps.last() {
            LedgerStep::Found(key) => found(before, key),
            LedgerStep::Offered(settled) => offered(before, settled),
        }
    }
}

/// Whatever the order of listings, repeats, busy answers and restarts: every
/// run found is either done or still waiting, none twice, and runs are done in
/// the order they were found.
pub proof fn lemma_told_in_order(steps: Seq<LedgerStep>)
    ensures
        ({
            let end = after(Ledger { seen: seq![], done: seq![], waiting: seq![] }, steps);
            &&& ledger_ok(end)
            &&& end.done == end.seen.take(end.done.len() as int)
            &&& end.done.no_duplicates()
        }),
    decreases steps.len(),
{
    let start = Ledger { seen: seq![], done: seq![], waiting: seq![] };
    let end = after(start, steps);
    if steps.len() == 0 {
        assert(end.seen =~= end.done + end.waiting);
    } else {
        lemma_told_in_order(steps.drop_last());
        let before = after(start, steps.drop_last());
        match steps.last() {
            LedgerStep::Found(key) => {
                if !(before.done.contains(key) || before.waiting.contains(key)) {
                    assert(end.seen =~= end.done + end.waiting);
                    assert forall|i: int| 0 <= i < before.seen.len() implies before.seen[i] != key by {
                        if i < before.done.len() {
                            assert(before.seen[i] == before.done[i]);
                        } else {
                            assert(before.seen[i] == before.waiting[i - before.done.len()]);
                        }
                    }
                }
            },
            LedgerStep::Offered(settled) => {
                assert(end.seen =~= end.done + end.waiting);
            },
        }
    }
    assert(end.done =~= end.seen.take(end.done.len() as int));
}

/// Once told, a state is not news again, and nothing follows a merge.
pub proof fn lemma_told_once(told: Option<PrState>, listed: PrState, later: PrState)
    ensures
        ({
            let state = if told == Some(PrState::Merged) { PrState::Merged } else { listed };
            &&& pr_news_spec(Some(state), listed).is_none()
            &&& state == PrState::Merged ==> pr_news_spec(Some(state), later).is_none()
        }),
{
}

/// The number of the listing in use after `reads` arrived in any order.
pub open spec fn used(floor: u64, reads: Seq<u64>) -> u64
    decreases reads.len(),
{
    if reads.len() == 0 {
        floor
    } else {
        let before = used(floor, reads.drop_last());
        if reads.last() >= before { reads.last() } else { before }
    }
}

/// Listings may arrive in any order; the one in use is the newest of them, and
/// never one from before the thread last changed here.
pub proof fn lemma_newest_listing_wins(floor: u64, reads: Seq<u64>)
    ensures
        used(floor, reads) >= floor,
        forall|i: int| 0 <= i < reads.len() ==> used(floor, reads) >= #[trigger] reads[i],
        used(floor, reads) == floor || reads.contains(used(floor, reads)),
    decreases reads.len(),
{
    if reads.len() > 0 {
        let rest = reads.drop_last();
        lemma_newest_listing_wins(floor, rest);
        assert forall|i: int| 0 <= i < reads.len() implies used(floor, reads) >= #[trigger] reads[i] by {
            if i < rest.len() {
                assert(rest[i] == reads[i]);
            }
        }
        if used(floor, reads) != floor {
            if reads.last() >= used(floor, rest) {
                assert(reads[reads.len() - 1] == used(floor, reads));
            } else {
                let i = choose|i: int| 0 <= i < rest.len() && rest[i] == used(floor, rest);
                assert(reads[i] == used(floor, reads));
            }
        }
    }
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_wait_their_turn() {
        assert!(matches!(place(&vec![], &vec![], 1), Place::Offer));
        assert!(matches!(place(&vec![1], &vec![], 2), Place::Queue));
        assert!(matches!(place(&vec![1], &vec![], 1), Place::Waits));
        assert!(matches!(place(&vec![2], &vec![1], 1), Place::Handled));
    }

    #[test]
    fn only_an_answer_ends_the_wait() {
        assert!(matches!(settle(4, &Answer::Busy, 5), Settled::Waits(4)));
        assert!(matches!(settle(3, &Answer::Failed, 5), Settled::Waits(4)));
        assert!(matches!(settle(4, &Answer::Failed, 5), Settled::GivenUp));
        assert!(matches!(settle(0, &Answer::Refused, 5), Settled::GivenUp));
        assert!(matches!(settle(0, &Answer::Told, 5), Settled::Told));
    }

    #[test]
    fn only_notices_that_passed_are_withdrawn() {
        let waiting = vec![
            Waiting { key: 1, attempts: 0, passing: false },
            Waiting { key: 2, attempts: 0, passing: true },
            Waiting { key: 3, attempts: 0, passing: true },
        ];
        assert_eq!(withdraw(&waiting, Some(3)), [0, 2]);
        assert_eq!(withdraw(&waiting, None), [0]);
    }

    #[test]
    fn a_merge_is_final() {
        assert_eq!(merge_state(Some(PrState::Merged), PrState::Open), PrState::Merged);
        assert_eq!(pr_news(Some(PrState::Merged), PrState::Closed), None);
        assert_eq!(pr_news(Some(PrState::Closed), PrState::Merged), Some(PrNews::Merged));
        assert_eq!(pr_news(Some(PrState::Closed), PrState::Open), None);
        assert_eq!(pr_news(None, PrState::Open), Some(PrNews::Opened));
    }
}
