//! The order in which due chat timers hand their messages over: earliest due
//! first. Timers that are already due when they are set (those that came due
//! while the server was down, read at its start) each run on a task of their
//! own, so without this whichever task ran first would send first.
//!
//! A timer takes a [`Place`] when its clock is set if it is already due, or
//! else when its clock goes off. It waits until no place due before it is left
//! ([`Place::first`]), then keeps the lane until its message is with Node or
//! the chat ([`Handover`]), and no longer than [`HANDOVER_LIMIT`]: a timer
//! whose call is slow or never answers holds the others back for that long at
//! most, never for a whole turn.
//!
//! So the order is kept only while each hand-over ends within the limit. One
//! that takes longer (a slow Node, or a busy machine) lets the timers after it
//! go first. That holds for two timers of one chat too: both messages still
//! arrive, once each, but the later due one may come first. Nothing relies on
//! more than that.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::sync::Notify;

/// The longest a timer keeps the lane while its message is handed over.
pub const HANDOVER_LIMIT: Duration = Duration::from_secs(2);

pub struct Lane {
    state: Mutex<State>,
    left: Notify,
    /// How long a hand-over may keep the lane: [`HANDOVER_LIMIT`].
    limit: Duration,
}

impl Default for Lane {
    fn default() -> Self {
        Self::new(HANDOVER_LIMIT)
    }
}

#[derive(Default)]
struct State {
    numbers: u64,
    /// By due time in milliseconds, then by when the place was taken.
    places: BTreeSet<(i64, u64)>,
}

impl Lane {
    /// A lane whose hand-overs keep it for `limit` at most.
    pub fn new(limit: Duration) -> Self {
        Self { state: Mutex::default(), left: Notify::new(), limit }
    }

    /// A place for a timer due at `due_ms`.
    pub fn join(self: &Arc<Self>, due_ms: f64) -> Place {
        let mut state = self.lock();
        state.numbers += 1;
        // Rounded down; NaN counts as due at once.
        let key = (due_ms as i64, state.numbers);
        state.places.insert(key);
        Place { lane: Arc::clone(self), key }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A timer's place in the lane; leaving it (dropping it) lets the next one go.
pub struct Place {
    lane: Arc<Lane>,
    key: (i64, u64),
}

impl Place {
    /// Wait until every timer due before this one has left, then hold the lane
    /// for at most the lane's limit.
    pub async fn first(self) -> Handover {
        loop {
            let left = self.lane.left.notified();
            tokio::pin!(left);
            // Listening before looking: a place that leaves in between still wakes this one.
            left.as_mut().enable();
            if self.lane.lock().places.first() == Some(&self.key) {
                break;
            }
            left.await;
        }
        let limit = self.lane.limit;
        let place = Arc::new(Mutex::new(Some(self)));
        let held = Arc::downgrade(&place);
        tokio::spawn(async move {
            tokio::time::sleep(limit).await;
            if let Some(place) = held.upgrade() {
                take(&place);
            }
        });
        Handover(place)
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        self.lane.lock().places.remove(&self.key);
        self.lane.left.notify_waiters();
    }
}

/// The lane, held while a timer's message is handed over. Dropping it, or
/// [`Handover::done`], lets the next timer go.
pub struct Handover(Arc<Mutex<Option<Place>>>);

impl Handover {
    pub fn done(&self) {
        take(&self.0);
    }
}

impl Drop for Handover {
    fn drop(&mut self) {
        take(&self.0);
    }
}

fn take(place: &Mutex<Option<Place>>) {
    let place = place.lock().unwrap_or_else(PoisonError::into_inner).take();
    drop(place);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The order in which `places` get the lane, each handed over at once.
    async fn order(places: Vec<(&'static str, Place)>) -> Vec<&'static str> {
        let went = Arc::new(Mutex::new(Vec::new()));
        // Started last due first, so that the start order can't explain the result.
        let tasks: Vec<_> = places
            .into_iter()
            .rev()
            .map(|(name, place)| {
                let went = Arc::clone(&went);
                tokio::spawn(async move {
                    let handover = place.first().await;
                    went.lock().unwrap().push(name);
                    handover.done();
                })
            })
            .collect();
        for task in tasks {
            task.await.unwrap();
        }
        Arc::try_unwrap(went).unwrap().into_inner().unwrap()
    }

    #[tokio::test]
    async fn due_timers_go_earliest_first() {
        let lane = Arc::new(Lane::default());
        let places = vec![
            ("c", lane.join(3000.0)),
            ("a", lane.join(1000.0)),
            ("b1", lane.join(2000.0)),
            ("b2", lane.join(2000.0)),
        ];
        assert_eq!(order(places).await, ["a", "b1", "b2", "c"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_place_ahead_of_all_holds_the_lane_until_every_timer_joined() {
        // As at a start: each timer's task may run before the next one joins.
        let lane = Arc::new(Lane::default());
        let setting = lane.join(f64::NEG_INFINITY);
        let went = Arc::new(Mutex::new(Vec::new()));
        let mut tasks = Vec::new();
        for (name, due) in [("c3", 3000.0), ("c1", 1000.0), ("w2", 2000.0)] {
            let (place, went) = (lane.join(due), Arc::clone(&went));
            tasks.push(tokio::spawn(async move {
                let handover = place.first().await;
                went.lock().unwrap().push(name);
                handover.done();
            }));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        drop(setting);
        for task in tasks {
            task.await.unwrap();
        }
        assert_eq!(*went.lock().unwrap(), ["c1", "w2", "c3"]);
    }

    #[tokio::test]
    async fn a_place_given_up_unblocks_the_rest() {
        let lane = Arc::new(Lane::default());
        let gone = lane.join(1000.0);
        let next = lane.join(2000.0);
        drop(gone);
        next.first().await.done();
    }

    #[tokio::test(start_paused = true)]
    async fn a_handover_that_never_ends_holds_the_lane_for_the_limit_only() {
        let lane = Arc::new(Lane::default());
        let stuck = lane.join(1000.0);
        let next = lane.join(2000.0);
        let start = tokio::time::Instant::now();
        let held = stuck.first().await;
        let went = tokio::spawn(async move { next.first().await.done() });
        went.await.unwrap();
        assert_eq!(start.elapsed(), HANDOVER_LIMIT);
        drop(held);
    }
}
