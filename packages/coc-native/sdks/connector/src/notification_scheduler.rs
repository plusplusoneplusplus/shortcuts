//! Teams notification read scheduler: a bounded wake mailbox. Reads are
//! single-flight and the fallback poll is measured from completion.
//!
//! `Machine` holds every rule and takes the clock as an argument; the N-API
//! class below only owns the timer and awaits the host's scan.

use napi::{
    bindgen_prelude::{Function, Promise},
    threadsafe_function::ThreadsafeFunction,
    Result,
};
use napi_derive::napi;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const MAX_ROOTS: usize = 64;
const MAX_TIMER_MS: i64 = 2_147_483_647;
const RETRY_MS: i64 = 2_000;
const POLL_MS: i64 = 60_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hints {
    pub roots: Vec<String>,
    pub reconcile: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct Scan {
    pub success: bool,
    pub retry_at: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Begin {
    Skip,
    Rearm(i64),
    Run(Hints),
}

#[derive(Default)]
pub struct Machine {
    roots: Vec<String>,
    pending: bool,
    reconcile: bool,
    running: bool,
    retry_at: i64,
    stopped: bool,
}

impl Machine {
    fn add_root(&mut self, root: String) {
        if !self.roots.contains(&root) {
            self.roots.push(root);
        }
    }

    fn cap_roots(&mut self) {
        if self.roots.len() > MAX_ROOTS {
            self.reconcile = true;
            self.roots.clear();
        }
    }

    pub fn stop(&mut self) {
        self.stopped = true;
        self.roots.clear();
        self.pending = false;
    }

    /// Returns the delay to arm the timer with, if it needs arming.
    pub fn wake(&mut self, message: bool, root: Option<String>, now: i64) -> Option<i64> {
        if self.stopped {
            return None;
        }
        self.pending = true;
        if !message || root.is_none() {
            self.reconcile = true;
        }
        if let Some(root) = root {
            self.add_root(root);
            self.cap_roots();
        }
        (!self.running).then(|| (self.retry_at - now).max(0))
    }

    pub fn begin(&mut self, now: i64) -> Begin {
        if self.running || self.stopped {
            return Begin::Skip;
        }
        if self.retry_at > now {
            return Begin::Rearm(self.retry_at - now);
        }
        self.running = true;
        let hints = Hints {
            roots: std::mem::take(&mut self.roots),
            reconcile: self.reconcile || !self.pending,
        };
        self.pending = false;
        self.reconcile = false;
        Begin::Run(hints)
    }

    /// A failed or throwing scan is `None`. Returns the next timer delay.
    pub fn finish(&mut self, hints: &Hints, result: Option<Scan>, now: i64) -> Option<i64> {
        self.running = false;
        if self.stopped {
            return None;
        }
        let result = result.unwrap_or(Scan {
            success: false,
            retry_at: 0,
        });
        self.retry_at = result.retry_at;
        if !result.success {
            self.pending = true;
            self.reconcile |= hints.reconcile;
            for root in &hints.roots {
                self.add_root(root.clone());
            }
            self.cap_roots();
            let backoff = if result.retry_at > now { 0 } else { RETRY_MS };
            self.retry_at = self.retry_at.max(now + backoff);
        }
        let floor = if self.pending { 0 } else { POLL_MS };
        Some(floor.max(self.retry_at - now))
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

#[napi(object)]
pub struct NativeReadHints {
    pub root_message_ids: Vec<String>,
    pub reconcile: bool,
}

#[napi(object)]
pub struct NativeScanResult {
    pub success: bool,
    pub retry_at: f64,
}

type ScanFn = ThreadsafeFunction<
    NativeReadHints,
    Promise<NativeScanResult>,
    NativeReadHints,
    napi::Status,
    false,
    true,
>;

struct Shared {
    machine: Mutex<Machine>,
    scan: ScanFn,
    /// Bumped by every arm and stop; a sleeping timer fires only if current.
    timer: Mutex<u64>,
}

impl Shared {
    fn arm(self: &Arc<Self>, delay: i64) {
        let ticket = {
            let mut timer = self.timer.lock().unwrap();
            *timer += 1;
            *timer
        };
        let delay = delay.clamp(0, MAX_TIMER_MS) as u64;
        let shared = self.clone();
        napi::bindgen_prelude::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            if *shared.timer.lock().unwrap() == ticket {
                shared.run().await;
            }
        });
    }

    async fn run(self: &Arc<Self>) {
        let begin = self.machine.lock().unwrap().begin(now_ms());
        let hints = match begin {
            Begin::Skip => return,
            Begin::Rearm(delay) => return self.arm(delay),
            Begin::Run(hints) => hints,
        };
        let outcome = async {
            let promise = self
                .scan
                .call_async_catch(NativeReadHints {
                    root_message_ids: hints.roots.clone(),
                    reconcile: hints.reconcile,
                })
                .await
                .ok()?;
            let result = promise.await.ok()?;
            Some(Scan {
                success: result.success,
                retry_at: result.retry_at as i64,
            })
        }
        .await;
        let next = self
            .machine
            .lock()
            .unwrap()
            .finish(&hints, outcome, now_ms());
        if let Some(delay) = next {
            self.arm(delay);
        }
    }
}

#[napi]
pub struct NativeNotificationScheduler {
    shared: Arc<Shared>,
}

#[napi]
impl NativeNotificationScheduler {
    /// `scan` resolves `{ success, retryAt }`; a rejection counts as a failed read.
    #[napi(constructor)]
    pub fn new(scan: Function<'_, NativeReadHints, Promise<NativeScanResult>>) -> Result<Self> {
        let scan = scan
            .build_threadsafe_function()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        Ok(Self {
            shared: Arc::new(Shared {
                machine: Mutex::default(),
                scan,
                timer: Mutex::new(0),
            }),
        })
    }

    #[napi]
    pub fn start(&self) {
        self.wake("disconnect".into(), None);
    }

    #[napi]
    pub fn stop(&self) {
        self.shared.machine.lock().unwrap().stop();
        *self.shared.timer.lock().unwrap() += 1;
    }

    #[napi]
    pub fn wake(&self, cause: String, root_message_id: Option<String>) {
        let root = root_message_id.filter(|root| !root.is_empty());
        let delay = self
            .shared
            .machine
            .lock()
            .unwrap()
            .wake(cause == "message", root, now_ms());
        if let Some(delay) = delay {
            self.shared.arm(delay);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(machine: &mut Machine, now: i64) -> Hints {
        match machine.begin(now) {
            Begin::Run(hints) => hints,
            other => panic!("expected a run, got {other:?}"),
        }
    }

    #[test]
    fn startup_reconciles_then_polls_sixty_seconds_after_completion() {
        let mut m = Machine::default();
        assert_eq!(m.wake(false, None, 0), Some(0));
        let hints = run(&mut m, 0);
        assert!(hints.reconcile && hints.roots.is_empty());
        let ok = Scan {
            success: true,
            retry_at: 0,
        };
        assert_eq!(m.finish(&hints, Some(ok), 500), Some(POLL_MS));
    }

    #[test]
    fn failed_read_retries_in_two_seconds_and_keeps_targeted_hints() {
        let mut m = Machine::default();
        m.wake(true, Some("first".into()), 0);
        let hints = run(&mut m, 0);
        assert!(!hints.reconcile);
        m.wake(true, Some("second".into()), 0);
        assert_eq!(m.wake(true, Some("second".into()), 1), None);
        let fail = Scan {
            success: false,
            retry_at: 0,
        };
        assert_eq!(m.finish(&hints, Some(fail), 10), Some(RETRY_MS));
        let retry = run(&mut m, 10 + RETRY_MS);
        assert!(!retry.reconcile);
        assert_eq!(retry.roots, vec!["second", "first"]);
    }

    #[test]
    fn wake_during_a_scan_does_not_arm_and_follows_up() {
        let mut m = Machine::default();
        m.wake(false, None, 0);
        let hints = run(&mut m, 0);
        assert_eq!(m.wake(true, Some("root".into()), 5), None);
        let ok = Scan {
            success: true,
            retry_at: 0,
        };
        assert_eq!(m.finish(&hints, Some(ok), 10), Some(0));
        assert_eq!(run(&mut m, 10).roots, vec!["root"]);
    }

    #[test]
    fn overflow_collapses_roots_into_a_reconcile() {
        let mut m = Machine::default();
        for i in 0..=MAX_ROOTS {
            m.wake(true, Some(format!("r{i}")), 0);
        }
        let hints = run(&mut m, 0);
        assert!(hints.reconcile && hints.roots.is_empty());
    }

    #[test]
    fn server_retry_at_defers_the_next_read() {
        let mut m = Machine::default();
        m.wake(false, None, 0);
        let hints = run(&mut m, 0);
        let limited = Scan {
            success: false,
            retry_at: 30_000,
        };
        assert_eq!(m.finish(&hints, Some(limited), 100), Some(29_900));
        assert_eq!(m.begin(1_000), Begin::Rearm(29_000));
    }

    #[test]
    fn a_throwing_scan_is_a_failed_read_and_stop_silences_everything() {
        let mut m = Machine::default();
        m.wake(false, None, 0);
        let hints = run(&mut m, 0);
        assert_eq!(m.finish(&hints, None, 0), Some(RETRY_MS));
        m.stop();
        assert_eq!(m.wake(false, None, 0), None);
        assert_eq!(m.begin(RETRY_MS), Begin::Skip);
    }
}
