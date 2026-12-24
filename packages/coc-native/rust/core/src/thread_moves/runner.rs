//! Carries a stored move forward, one phase at a time.
//!
//! What was done is stored after each step, and each step may be done again,
//! so a stop at any point only means that the next pass goes on from there.

use std::future::Future;

use coc_api_core::thread_move::{after_failure, AfterFailure, Event};

use super::records::{Move, Phase};

/// Why a step was not done.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failed {
    /// It may work later, such as when the other computer is back.
    ForNow(String),
    /// Trying again can't help.
    ForGood(String),
}

type Done<T> = Result<T, Failed>;

/// What the runner needs of the server. Every step can be repeated, and one
/// that was done already only says so again.
pub trait Host: Sync {
    /// The target makes its sandbox; `false` while it is still at it.
    fn prepare(&self, what: &Move) -> impl Future<Output = Done<bool>> + Send;
    /// The source stops its chats, and keeps new messages waiting.
    fn pause(&self, what: &Move) -> impl Future<Output = Done<()>> + Send;
    /// The target gets everything, and has checked it.
    fn copy(&self, what: &Move) -> impl Future<Output = Done<()>> + Send;
    /// The target's chats go on.
    fn go_on(&self, what: &Move) -> impl Future<Output = Done<()>> + Send;
    /// The source closes its sandbox.
    fn close(&self, what: &Move) -> impl Future<Output = Done<()>> + Send;
    /// The source's chats go on.
    fn release(&self, what: &Move) -> impl Future<Output = Done<()>> + Send;
    /// The target drops what it has.
    fn discard(&self, what: &Move) -> impl Future<Output = Done<()>> + Send;

    fn now_ms(&self) -> i64;
    /// [`Moves::store`](super::records::Moves::store). With [`Event::Copied`]
    /// it points the thread at the target in the same transaction.
    fn store(
        &self,
        what: &Move,
        event: Event,
        gave_up: Option<String>,
    ) -> impl Future<Output = Result<Option<Move>, String>> + Send;
    /// [`Moves::failed`](super::records::Moves::failed).
    fn failed(&self, what: &Move, error: &str) -> impl Future<Output = Result<(), String>> + Send;
}

/// Carries `what`, as it was just read, as far as it goes now, and answers
/// whether it is finished. Only one pass per move may run at a time; the user
/// can cancel during one.
pub async fn advance(mut what: Move, host: &impl Host) -> Result<bool, String> {
    while !what.phase.finished() {
        let (event, gave_up) = match step(&what, host).await {
            Ok(Some(event)) => (event, None),
            Ok(None) => return Ok(false),
            Err(failed) => {
                let (error, refused) = match failed {
                    Failed::ForNow(error) => (error, false),
                    Failed::ForGood(error) => (error, true),
                };
                let since = what.failing.as_ref().map(|failing| failing.since_ms);
                let failing_ms = since.map_or(0, |since| host.now_ms().saturating_sub(since));
                let failing_ms = u64::try_from(failing_ms).unwrap_or(0);
                match after_failure(&what.phase.rule(), refused, failing_ms) {
                    AfterFailure::GiveUp => (Event::GivenUp, Some(error)),
                    AfterFailure::TryAgain => {
                        host.failed(&what, &error).await?;
                        return Ok(false);
                    }
                }
            }
        };
        // None when the user cancelled meanwhile: the next pass sees it.
        let Some(stored) = host.store(&what, event, gave_up).await? else { return Ok(false) };
        what = stored;
    }
    Ok(true)
}

async fn step(what: &Move, host: &impl Host) -> Done<Option<Event>> {
    Ok(Some(match what.phase {
        Phase::Preparing if !host.prepare(what).await? => return Ok(None),
        Phase::Preparing => Event::Prepared,
        Phase::Pausing => {
            host.pause(what).await?;
            Event::Paused
        }
        Phase::Copying => {
            host.copy(what).await?;
            Event::Copied
        }
        Phase::Continuing => {
            host.go_on(what).await?;
            Event::Continued
        }
        Phase::Closing => {
            host.close(what).await?;
            Event::Closed
        }
        Phase::GoingBack => {
            // The source goes on even when the target can't be reached.
            host.release(what).await?;
            host.discard(what).await?;
            Event::WentBack
        }
        Phase::Moved | Phase::Cancelled => return Ok(None),
    }))
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use coc_api_core::thread_move::RETRY_FOR_MS;

    use super::super::records::{Moves, Place};
    use super::*;
    use crate::sqlite::Database;

    /// Two servers that answer as a test says, with a real store.
    struct Fake {
        moves: Moves,
        log: Mutex<Vec<&'static str>>,
        answers: Mutex<HashMap<&'static str, Failed>>,
        now: Mutex<i64>,
        cancel_during: Option<&'static str>,
    }

    impl Fake {
        fn new() -> Self {
            let moves = Moves::new(Database::open(":memory:", false).unwrap()).unwrap();
            let from = Place { server: None, identity: String::new(), sandbox: "sb1".into() };
            let to =
                Place { server: Some("mac".into()), identity: "m".into(), sandbox: "sb2".into() };
            moves.start("p", "m", from, to, vec![], 0).unwrap();
            let (log, answers, now) = Default::default();
            Fake { moves, log, answers, now, cancel_during: None }
        }

        fn stored(&self) -> Move {
            self.moves.get("p", "m").unwrap().unwrap()
        }

        fn fail(&self, step: &'static str, failed: Failed) {
            self.answers.lock().unwrap().insert(step, failed);
        }

        fn mend(&self) {
            self.answers.lock().unwrap().clear();
        }

        async fn pass(&self) -> (bool, Vec<&'static str>) {
            let finished = advance(self.stored(), self).await.unwrap();
            (finished, std::mem::take(&mut self.log.lock().unwrap()))
        }

        async fn run(&self, step: &'static str) -> Done<()> {
            self.log.lock().unwrap().push(step);
            if self.cancel_during == Some(step) {
                self.moves.cancel("p", "m", 0).unwrap();
            }
            self.answers.lock().unwrap().get(step).cloned().map_or(Ok(()), Err)
        }
    }

    impl Host for Fake {
        async fn prepare(&self, _: &Move) -> Done<bool> {
            self.run("prepare").await.map(|()| true)
        }
        async fn pause(&self, _: &Move) -> Done<()> {
            self.run("pause").await
        }
        async fn copy(&self, _: &Move) -> Done<()> {
            self.run("copy").await
        }
        async fn go_on(&self, _: &Move) -> Done<()> {
            self.run("go on").await
        }
        async fn close(&self, _: &Move) -> Done<()> {
            self.run("close").await
        }
        async fn release(&self, _: &Move) -> Done<()> {
            self.run("release").await
        }
        async fn discard(&self, _: &Move) -> Done<()> {
            self.run("discard").await
        }
        fn now_ms(&self) -> i64 {
            *self.now.lock().unwrap()
        }
        async fn store(
            &self,
            what: &Move,
            event: Event,
            gave_up: Option<String>,
        ) -> Result<Option<Move>, String> {
            self.moves.store("p", &what.id, event, self.now_ms(), |stored| {
                stored.gave_up = gave_up.or(stored.gave_up.take());
                Ok(())
            })
        }
        async fn failed(&self, what: &Move, error: &str) -> Result<(), String> {
            self.moves.failed("p", &what.id, what.phase, error, self.now_ms())
        }
    }

    fn offline() -> Failed {
        Failed::ForNow("offline".into())
    }

    #[tokio::test]
    async fn a_move_runs_to_its_end_in_one_pass() {
        let fake = Fake::new();
        let (finished, log) = fake.pass().await;
        assert!(finished);
        assert_eq!(log, ["prepare", "pause", "copy", "go on", "close"]);
        assert_eq!(fake.stored().phase, Phase::Moved);
    }

    #[tokio::test]
    async fn a_step_that_fails_for_now_is_tried_again_then_given_up() {
        let fake = Fake::new();
        fake.fail("copy", offline());
        assert_eq!(fake.pass().await, (false, vec!["prepare", "pause", "copy"]));
        assert_eq!(fake.stored().failing.unwrap().error, "offline");
        *fake.now.lock().unwrap() = RETRY_FOR_MS as i64;
        assert_eq!(fake.pass().await, (false, vec!["copy"]));
        *fake.now.lock().unwrap() += 1;
        assert_eq!(fake.pass().await, (true, vec!["copy", "release", "discard"]));
        let stored = fake.stored();
        assert_eq!((stored.phase, stored.gave_up), (Phase::Cancelled, Some("offline".into())));
    }

    #[tokio::test]
    async fn what_can_not_be_done_goes_back_at_once() {
        let fake = Fake::new();
        fake.fail("copy", Failed::ForGood("app is in the middle of a merge".into()));
        fake.fail("discard", offline());
        // The source goes on although the target can't be reached.
        let (finished, log) = fake.pass().await;
        assert!(!finished);
        assert_eq!(log, ["prepare", "pause", "copy", "release", "discard"]);
        assert_eq!(fake.stored().gave_up.unwrap(), "app is in the middle of a merge");
        fake.mend();
        assert_eq!(fake.pass().await, (true, vec!["release", "discard"]));
    }

    #[tokio::test]
    async fn after_the_switch_it_only_goes_forward() {
        let fake = Fake::new();
        fake.fail("go on", Failed::ForGood("broken".into()));
        assert!(!fake.pass().await.0);
        *fake.now.lock().unwrap() = i64::MAX;
        assert_eq!(fake.pass().await, (false, vec!["go on"]));
        assert_eq!(fake.stored().phase, Phase::Continuing);
        fake.mend();
        assert_eq!(fake.pass().await, (true, vec!["go on", "close"]));
    }

    #[tokio::test]
    async fn a_cancel_during_the_copy_wins_over_it() {
        let fake = Fake { cancel_during: Some("copy"), ..Fake::new() };
        assert_eq!(fake.pass().await, (false, vec!["prepare", "pause", "copy"]));
        assert_eq!(fake.stored().phase, Phase::GoingBack);
        assert_eq!(fake.pass().await, (true, vec!["release", "discard"]));
        assert_eq!(fake.stored().gave_up, None);
    }
}
