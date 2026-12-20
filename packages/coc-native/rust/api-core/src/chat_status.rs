//! Chat status rules: what a chat cut off by a server restart becomes, and
//! which status writes the process store refuses.
//!
//! A chat's status is one of queued, running, cancelling, completed, failed,
//! cancelled (`Other` stands for anything else stored). Running, queued and
//! cancelling show as working.
//!
//! Proved for every input:
//! - Restart recovery leaves no chat running or cancelling, so nothing stays
//!   "working" after a restart with no turn behind it.
//! - Only a chat cut off mid-turn (running, not compacting, and with no
//!   re-queued follow-up that will continue it) is resumed after the restart.
//!   A chat being stopped is never resumed (it becomes cancelled), and a chat
//!   a re-queued follow-up continues goes back to queued and is not resumed
//!   too, so it never runs twice.
//! - An interrupted compaction puts the chat back to the finished status it
//!   had before (completed when that was not a finished status) and resumes
//!   nothing.
//! - The store never writes "cancelling" over a finished chat (completed,
//!   failed or cancelled): a Stop that races a turn finishing cannot leave a
//!   finished chat stuck as working. Every other write is applied as asked.

use vstd::prelude::*;

verus! {

pub enum Status {
    Queued,
    Running,
    Cancelling,
    Completed,
    Failed,
    Cancelled,
    Other,
}

pub open spec fn finished(s: Status) -> bool {
    s == Status::Completed || s == Status::Failed || s == Status::Cancelled
}

pub open spec fn working(s: Status) -> bool {
    s == Status::Queued || s == Status::Running || s == Status::Cancelling
}

#[allow(clippy::match_like_matches_macro)]
pub fn is_finished(s: &Status) -> (r: bool)
    ensures
        r == finished(*s),
{
    match s {
        Status::Completed | Status::Failed | Status::Cancelled => true,
        _ => false,
    }
}

#[allow(clippy::match_like_matches_macro)]
pub fn is_cancelling(s: &Status) -> (r: bool)
    ensures
        r == (*s == Status::Cancelling),
{
    match s {
        Status::Cancelling => true,
        _ => false,
    }
}

pub fn copy_status(s: &Status) -> (r: Status)
    ensures
        r == *s,
{
    match s {
        Status::Queued => Status::Queued,
        Status::Running => Status::Running,
        Status::Cancelling => Status::Cancelling,
        Status::Completed => Status::Completed,
        Status::Failed => Status::Failed,
        Status::Cancelled => Status::Cancelled,
        Status::Other => Status::Other,
    }
}

/// What a chat left running or cancelling by a restart becomes.
pub struct Recovery {
    pub status: Status,
    /// Schedule the restart "continue" resume for it.
    pub resume: bool,
}

/// `compacting`: a compaction was running, `prior` the status it saved;
/// `follow_up_queued`: a restored queue task will continue this chat.
pub fn restart_recovery(status: &Status, compacting: bool, prior: &Status, follow_up_queued: bool) -> (r: Recovery)
    requires
        *status == Status::Running || *status == Status::Cancelling,
    ensures
        r.status != Status::Running && r.status != Status::Cancelling,
        r.resume ==> *status == Status::Running && !compacting && !follow_up_queued,
        r.resume <==> (*status == Status::Running && !compacting && !follow_up_queued),
        r.resume ==> r.status == Status::Failed,
        *status == Status::Cancelling && !compacting ==> r.status == Status::Cancelled,
        *status == Status::Running && !compacting && follow_up_queued ==> r.status == Status::Queued,
        compacting ==> finished(r.status) && (finished(*prior) ==> r.status == *prior),
        compacting && !finished(*prior) ==> r.status == Status::Completed,
{
    if compacting {
        let status = if is_finished(prior) { copy_status(prior) } else { Status::Completed };
        return Recovery { status, resume: false };
    }
    match status {
        Status::Cancelling => Recovery { status: Status::Cancelled, resume: false },
        _ => {
            if follow_up_queued {
                Recovery { status: Status::Queued, resume: false }
            } else {
                Recovery { status: Status::Failed, resume: true }
            }
        },
    }
}

/// The status the store writes when `requested` is asked for a chat that is
/// `current`.
pub fn status_write(current: &Status, requested: &Status) -> (r: Status)
    ensures
        (*requested == Status::Cancelling && finished(*current)) ==> r == *current,
        !(*requested == Status::Cancelling && finished(*current)) ==> r == *requested,
        finished(*current) ==> r != Status::Cancelling,
{
    if is_cancelling(requested) && is_finished(current) {
        copy_status(current)
    } else {
        copy_status(requested)
    }
}

} // verus!

impl Status {
    /// The stored status string as a [`Status`].
    pub fn parse(s: &str) -> Status {
        match s {
            "queued" => Status::Queued,
            "running" => Status::Running,
            "cancelling" => Status::Cancelling,
            "completed" => Status::Completed,
            "failed" => Status::Failed,
            "cancelled" => Status::Cancelled,
            _ => Status::Other,
        }
    }

    /// The stored string; `None` for [`Status::Other`].
    pub fn name(&self) -> Option<&'static str> {
        Some(match self {
            Status::Queued => "queued",
            Status::Running => "running",
            Status::Cancelling => "cancelling",
            Status::Completed => "completed",
            Status::Failed => "failed",
            Status::Cancelled => "cancelled",
            Status::Other => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(
        status: &str,
        compacting: bool,
        prior: &str,
        queued: bool,
    ) -> (Option<&'static str>, bool) {
        let r = restart_recovery(&Status::parse(status), compacting, &Status::parse(prior), queued);
        (r.status.name(), r.resume)
    }

    #[test]
    fn restart() {
        assert_eq!(rec("running", false, "", false), (Some("failed"), true));
        assert_eq!(rec("running", false, "", true), (Some("queued"), false));
        assert_eq!(rec("cancelling", false, "", true), (Some("cancelled"), false));
        assert_eq!(rec("running", true, "failed", false), (Some("failed"), false));
        assert_eq!(rec("running", true, "running", false), (Some("completed"), false));
    }

    #[test]
    fn writes() {
        let w = |c: &str, r: &str| status_write(&Status::parse(c), &Status::parse(r)).name();
        assert_eq!(w("completed", "cancelling"), Some("completed"));
        assert_eq!(w("running", "cancelling"), Some("cancelling"));
        assert_eq!(w("completed", "cancelled"), Some("cancelled"));
        assert_eq!(w("completed", "running"), Some("running"));
        assert_eq!(w("weird", "cancelling"), Some("cancelling"));
    }
}
