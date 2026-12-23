//! Starting a thread on another server: the ask, asking again, and the
//! thread's first message.
//!
//! The thread is stored before its server is asked for a sandbox, and every
//! ask carries the thread's own id. The server makes one sandbox per id for
//! [`DEDUPE_WINDOW_MS`]; asks later than that could make a second one. The
//! first message is queued under an id fixed by its sandbox, so a server that
//! stopped halfway can tell whether it queued it.
//!
//! Proved for every input:
//! - A thread is only given up on as refused when its server said so. No
//!   answer never drops it: it is asked again, or ends as uncertain.
//! - No ask happens outside the time in which the server knows the id, so
//!   asking again never makes a second sandbox.
//! - Whatever the crashes between queuing the first message and recording it,
//!   it is queued at most once, and exactly once when a pass completes
//!   ([`lemma_queued_once`], [`lemma_pass_completes`]).
//!
//! Assumed: the server remembers an id for the whole window, both clocks run
//! at about the same speed ([`MARGIN_MS`] covers an hour), and a queued
//! message is found by its id from the moment the queue accepts it.

use vstd::prelude::*;

verus! {

/// How long a server returns the same sandbox for a repeated id.
pub const DEDUPE_WINDOW_MS: u64 = 86_400_000;

/// No ask starts this close to the end of the window.
pub const MARGIN_MS: u64 = 3_600_000;

/// How long a server that does not answer is asked again.
pub const ASK_FOR_MS: u64 = 600_000;

pub enum Answer {
    /// It made the sandbox, now or on an earlier ask.
    Created,
    /// It said no.
    Refused,
    /// It may or may not have made it.
    Silent,
}

pub enum AfterAsk {
    Bind,
    Refuse,
    AskAgain,
    /// Nobody knows: say so.
    Uncertain,
}

/// Whether a thread stored `age` ms ago may be asked for (again).
pub fn may_ask(age: u64) -> (r: bool)
    ensures
        r ==> age + MARGIN_MS <= DEDUPE_WINDOW_MS,
        age <= ASK_FOR_MS ==> r,
{
    age <= DEDUPE_WINDOW_MS - MARGIN_MS
}

/// What an ask made for a thread stored `age` ms ago leads to.
pub fn after_ask(answer: &Answer, age: u64) -> (r: AfterAsk)
    ensures
        r == AfterAsk::Bind <==> *answer == Answer::Created,
        r == AfterAsk::Refuse <==> *answer == Answer::Refused,
        r == AfterAsk::AskAgain ==> age + MARGIN_MS <= DEDUPE_WINDOW_MS,
        r == AfterAsk::Uncertain ==> age > ASK_FOR_MS,
{
    match answer {
        Answer::Created => AfterAsk::Bind,
        Answer::Refused => AfterAsk::Refuse,
        Answer::Silent => if age <= ASK_FOR_MS { AfterAsk::AskAgain } else { AfterAsk::Uncertain },
    }
}

pub enum ChatStep {
    /// Recorded as queued: done.
    Done,
    /// Queued by a pass that stopped before recording it.
    Record,
    Queue,
}

/// What a pass does about a first message, from whether it is `recorded` as
/// queued and whether the queue or a chat has its id (`found`).
pub fn chat_step(recorded: bool, found: bool) -> (r: ChatStep)
    ensures
        r == chat_step_spec(recorded, found),
{
    if recorded {
        ChatStep::Done
    } else if found {
        ChatStep::Record
    } else {
        ChatStep::Queue
    }
}

pub open spec fn chat_step_spec(recorded: bool, found: bool) -> ChatStep {
    if recorded {
        ChatStep::Done
    } else if found {
        ChatStep::Record
    } else {
        ChatStep::Queue
    }
}

/// What survives a crash: how often the message was queued, and whether that
/// was recorded.
pub struct FirstChat {
    pub queued: nat,
    pub recorded: bool,
}

/// How far one pass gets before the server stops.
pub enum Pass {
    StopsBefore,
    StopsAfterQueuing,
    Completes,
}

pub open spec fn run_pass(chat: FirstChat, pass: Pass) -> FirstChat {
    let step = chat_step_spec(chat.recorded, chat.queued > 0);
    let queued = if step == ChatStep::Queue && pass != Pass::StopsBefore {
        chat.queued + 1
    } else {
        chat.queued
    };
    let recorded = chat.recorded || pass == Pass::Completes;
    FirstChat { queued, recorded }
}

pub open spec fn run_passes(passes: Seq<Pass>) -> FirstChat
    decreases passes.len(),
{
    if passes.len() == 0 {
        FirstChat { queued: 0, recorded: false }
    } else {
        run_pass(run_passes(passes.drop_last()), passes.last())
    }
}

/// Any number of passes, each stopped anywhere, queue the message at most
/// once; and it is never recorded without having been queued.
pub proof fn lemma_queued_once(passes: Seq<Pass>)
    ensures
        run_passes(passes).queued <= 1,
        run_passes(passes).recorded ==> run_passes(passes).queued == 1,
    decreases passes.len(),
{
    if passes.len() > 0 {
        lemma_queued_once(passes.drop_last());
    }
}

/// One pass that is not stopped leaves it queued exactly once, and recorded.
pub proof fn lemma_pass_completes(passes: Seq<Pass>)
    ensures
        run_pass(run_passes(passes), Pass::Completes).queued == 1,
        run_pass(run_passes(passes), Pass::Completes).recorded,
{
    lemma_queued_once(passes);
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_silent_server_is_asked_again_then_called_uncertain() {
        assert!(matches!(after_ask(&Answer::Silent, 0), AfterAsk::AskAgain));
        assert!(matches!(after_ask(&Answer::Silent, ASK_FOR_MS + 1), AfterAsk::Uncertain));
        assert!(matches!(after_ask(&Answer::Created, u64::MAX), AfterAsk::Bind));
        assert!(may_ask(ASK_FOR_MS) && !may_ask(DEDUPE_WINDOW_MS));
    }

    #[test]
    fn a_first_message_is_queued_only_when_nothing_has_it() {
        assert!(matches!(chat_step(false, false), ChatStep::Queue));
        assert!(matches!(chat_step(false, true), ChatStep::Record));
        assert!(matches!(chat_step(true, false), ChatStep::Done));
    }
}
