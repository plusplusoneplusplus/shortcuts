//! Telling the server that owns a project thread about each run the thread
//! finishes, on the server that ran it.
//!
//! A listing of the thread names only its last run, so a run that ends must be
//! sent before the next one starts. `core/src/sandboxes/project_threads/runs.rs`
//! calls [`observe`] for every stored change of a thread's chat, in the order
//! they were stored.
//!
//! Proved for every order of changes ([`lemma_no_run_lost`]):
//! - A run that ended is sent by the time the next one starts, unless its host
//!   runs it again on its own (after a restart, or when a usage limit ends).
//! - A run whose outcome is final when it ends is sent at that moment.
//!
//! [`observe`] never sends a run again while no other started. A host that
//! restarts may; the receiver knows the runs it has ([`super::thread_reports::place`]).
//!
//! Assumed, not proved: every start and end of a run is a stored change, and
//! the event channel delivers what is sent (proved in `peer_delivery`, for 24
//! hours).

use vstd::prelude::*;

verus! {

/// What a stored change says about the chat's last run.
pub enum Seen {
    /// A run is queued or going.
    Running,
    Ended {
        run: u64,
        /// Its outcome is final: it completed and asks nothing.
        settled: bool,
        /// Its host will run it again on its own.
        retries: bool,
    },
}

/// The ended run the host remembers.
pub struct Kept {
    pub run: u64,
    pub sent: bool,
    pub retries: bool,
}

pub struct Observed {
    pub kept: Option<Kept>,
    /// Send this run now.
    pub send: Option<u64>,
}

pub open spec fn observe_spec(kept: Option<Kept>, seen: Seen) -> Observed {
    match (seen, kept) {
        (Seen::Running, None) => Observed { kept: None, send: None },
        (Seen::Running, Some(last)) => Observed {
            kept: None,
            send: if last.sent || last.retries { None } else { Some(last.run) },
        },
        (Seen::Ended { run, settled, retries }, _) => {
            let sent = kept.is_some() && kept.unwrap().run == run && kept.unwrap().sent;
            Observed {
                kept: Some(Kept { run, sent: sent || settled, retries }),
                send: if settled && !sent { Some(run) } else { None },
            }
        },
    }
}

pub fn observe(kept: &Option<Kept>, seen: &Seen) -> (r: Observed)
    ensures
        r == observe_spec(*kept, *seen),
{
    match seen {
        Seen::Running => match kept {
            None => Observed { kept: None, send: None },
            Some(last) => Observed {
                kept: None,
                send: if last.sent || last.retries { None } else { Some(last.run) },
            },
        },
        Seen::Ended { run, settled, retries } => {
            let sent = match kept {
                Some(last) => last.run == *run && last.sent,
                None => false,
            };
            Observed {
                kept: Some(Kept { run: *run, sent: sent || *settled, retries: *retries }),
                send: if *settled && !sent { Some(*run) } else { None },
            }
        },
    }
}

/// What the host remembers after `changes`.
pub open spec fn kept_after(changes: Seq<Seen>) -> Option<Kept>
    decreases changes.len(),
{
    if changes.len() == 0 {
        None
    } else {
        observe_spec(kept_after(changes.drop_last()), changes.last()).kept
    }
}

/// The runs sent during `changes`.
pub open spec fn sent_after(changes: Seq<Seen>) -> Seq<u64>
    decreases changes.len(),
{
    if changes.len() == 0 {
        seq![]
    } else {
        let before = sent_after(changes.drop_last());
        match observe_spec(kept_after(changes.drop_last()), changes.last()).send {
            Some(run) => before.push(run),
            None => before,
        }
    }
}

/// Whether the `i`th change ends a run that has to be sent by the end of `changes`.
pub open spec fn owed(changes: Seq<Seen>, i: int) -> bool {
    match changes[i] {
        Seen::Ended { settled, retries, .. } => settled || (!retries && i + 1 < changes.len()
            && changes[i + 1] == Seen::Running),
        Seen::Running => false,
    }
}

pub proof fn lemma_no_run_lost(changes: Seq<Seen>)
    ensures
        forall|i: int|
            0 <= i < changes.len() && #[trigger] owed(changes, i) ==> sent_after(changes).contains(
                changes[i]->run,
            ),
        kept_after(changes).is_some() && kept_after(changes).unwrap().sent ==> sent_after(
            changes,
        ).contains(kept_after(changes).unwrap().run),
        changes.len() > 0 ==> match changes.last() {
            Seen::Ended { run, settled, retries } => kept_after(changes).is_some() && {
                let last = kept_after(changes).unwrap();
                last.run == run && last.retries == retries && (settled ==> last.sent)
            },
            Seen::Running => kept_after(changes).is_none(),
        },
    decreases changes.len(),
{
    if changes.len() > 0 {
        let rest = changes.drop_last();
        lemma_no_run_lost(rest);
        let (before, now) = (sent_after(rest), sent_after(changes));
        let send = observe_spec(kept_after(rest), changes.last()).send;
        assert forall|run: u64| before.contains(run) implies now.contains(run) by {
            let i = choose|i: int| 0 <= i < before.len() && before[i] == run;
            assert(now[i] == run);
        }
        if send.is_some() {
            assert(now[before.len() as int] == send.unwrap());
        }
        assert forall|i: int|
            0 <= i < changes.len() && #[trigger] owed(changes, i) implies now.contains(
            changes[i]->run,
        ) by {
            if i < rest.len() {
                assert(rest[i] == changes[i]);
                if owed(rest, i) {
                } else {
                    // The next run starts with the last change.
                    assert(i + 1 == rest.len());
                    assert(rest.last() == changes[i]);
                }
            }
        }
    }
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    fn ended(run: u64, settled: bool, retries: bool) -> Seen {
        Seen::Ended { run, settled, retries }
    }

    fn sent(changes: &[Seen]) -> Vec<u64> {
        let mut kept = None;
        let mut runs = vec![];
        for seen in changes {
            let next = observe(&kept, seen);
            kept = next.kept;
            runs.extend(next.send);
        }
        runs
    }

    #[test]
    fn each_run_is_sent_before_the_next_starts() {
        let changes = [
            ended(1, true, false),
            ended(1, true, false),
            Seen::Running,
            ended(2, false, false),
            Seen::Running,
            ended(3, true, false),
        ];
        assert_eq!(sent(&changes), [1, 2, 3]);
    }

    #[test]
    fn a_failure_waits_until_it_is_known_to_be_final() {
        assert_eq!(sent(&[ended(1, false, false)]), [0; 0]);
        assert_eq!(sent(&[ended(1, false, false), ended(1, false, true), Seen::Running]), [0; 0]);
        // A stop is stored twice, the second time with the final end.
        assert_eq!(sent(&[ended(1, false, false), ended(2, false, false), Seen::Running]), [2]);
    }
}
