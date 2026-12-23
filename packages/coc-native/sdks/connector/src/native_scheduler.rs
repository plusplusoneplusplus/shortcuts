//! The notification scheduler for Node: owns the timer and awaits the host's scan.

use crate::notification_scheduler::{Begin, Hints, Machine, Scan};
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

const MAX_TIMER_MS: i64 = 2_147_483_647;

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
