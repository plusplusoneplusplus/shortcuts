//! N-API binding for what follows a finished Ralph task (`core::ralph::{run,
//! tasks}`). `src/ralph-run.ts` wraps it.
//!
//! A run works on a blocking worker and hands its caller steps, in order.
//! Values cross as JSON text with a key set to `undefined` as
//! `{"$undefined":true}`.

use std::sync::mpsc::{channel, Receiver, Sender};

use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::run::{self, RunError, RunHost};
use coc_native_core::ralph::session_store::{self, StoreError};
use coc_native_core::ralph::tasks;
use napi::tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use napi::tokio::sync::Mutex;
use napi::{Error, Result};
use napi_derive::napi;

use crate::ralph_session_store::tagged;

/// Something a run tells or asks its caller.
#[napi(object)]
pub struct RalphRunStep {
    /// Told: `debug`, `info` or `warn` (a log line), `changed` (the saved
    /// session record) and `done`. Asked, to be answered before the next
    /// step: `enqueue`, `complete`, `awaitingInput`, `markAwaitingInput`,
    /// `repair`, `headSha` and `jsonError`.
    pub kind: String,
    /// The step's value, as JSON.
    pub value: Option<String>,
    /// `done`: why the run failed, tagged as the session store tags it.
    /// Absent with `failed` set when publishing threw.
    pub error: Option<String>,
    pub failed: bool,
}

/// The answer to a step that asks.
#[napi(object)]
pub struct RalphRunAnswer {
    /// The answer, as JSON.
    pub value: Option<String>,
    /// The call threw, with this message.
    pub error: Option<String>,
}

type Answer = std::result::Result<Js, String>;

/// The run's side of the channel, on its blocking worker.
struct ChannelHost {
    steps: UnboundedSender<RalphRunStep>,
    answers: Receiver<Answer>,
    data_dir: String,
    now: String,
}

impl ChannelHost {
    fn tell(&self, kind: &str, value: &Js) {
        let _ = self.steps.send(RalphRunStep {
            kind: kind.to_owned(),
            value: Some(value.to_json()),
            error: None,
            failed: false,
        });
    }

    fn ask(&self, kind: &str, value: &Js) -> Answer {
        self.tell(kind, value);
        self.answers.recv().unwrap_or_else(|_| Err("the Ralph run's caller went away".into()))
    }
}

impl RunHost for ChannelHost {
    fn store(&mut self, op: &Js) -> std::result::Result<Js, StoreError> {
        let answer = session_store::run(&self.data_dir, op, &self.now)?;
        if run::writes_record(op) {
            self.tell("changed", &answer);
        }
        Ok(answer)
    }
    fn log(&mut self, level: &'static str, message: String) {
        self.tell(level, &Js::Str(message));
    }
    fn enqueue(&mut self, task: Js) -> Answer {
        self.ask("enqueue", &task)
    }
    fn publish_complete(&mut self, event: Js) -> std::result::Result<(), RunError> {
        self.ask("complete", &event).map(drop).map_err(|_| RunError::Host)
    }
    fn publish_awaiting_input(&mut self, event: Js) -> std::result::Result<(), String> {
        self.ask("awaitingInput", &event).map(drop)
    }
    fn mark_awaiting_input(&mut self, process_id: &Js) -> std::result::Result<(), String> {
        self.ask("markAwaitingInput", process_id).map(drop)
    }
    fn request_repair(&mut self, prompt: &Js) -> std::result::Result<bool, String> {
        self.ask("repair", prompt).map(|answer| answer.truthy())
    }
    fn head_sha(&mut self, cwd: &str) -> Option<String> {
        match self.ask("headSha", &Js::str(cwd)) {
            Ok(Js::Str(sha)) if !sha.is_empty() => Some(sha),
            _ => None,
        }
    }
    fn json_error(&mut self, raw: &str) -> String {
        self.ask("jsonError", &Js::str(raw)).map_or_else(|message| message, |text| text.js_string())
    }
}

fn parse(json: &str) -> Result<Js> {
    Js::parse_with_undefined(json).ok_or_else(|| Error::from_reason("invalid Ralph JSON"))
}

/// What follows one finished Ralph task. Call `next` until it returns `done`.
#[napi]
pub struct RalphRun {
    steps: Mutex<UnboundedReceiver<RalphRunStep>>,
    answers: Sender<Answer>,
}

/// Start a run (see `ralph::run::run`) on a blocking worker.
#[napi]
pub async fn ralph_run_start(job_json: String, now_iso: String) -> Result<RalphRun> {
    let job = parse(&job_json)?;
    let (steps, step_receiver) = unbounded_channel();
    let (answers, answer_receiver) = channel();
    let mut host = ChannelHost {
        steps: steps.clone(),
        answers: answer_receiver,
        data_dir: job.prop("dataDir").js_string(),
        now: now_iso.clone(),
    };
    napi::tokio::task::spawn_blocking(move || {
        let outcome = run::run(&mut host, &job, &now_iso);
        let failed = outcome.is_err();
        let error = match outcome {
            Err(RunError::Store(error)) => Some(tagged(error).reason.to_string()),
            _ => None,
        };
        let _ = steps.send(RalphRunStep { kind: "done".into(), value: None, error, failed });
    });
    Ok(RalphRun { steps: Mutex::new(step_receiver), answers })
}

#[napi]
impl RalphRun {
    /// The next step, in order. Rejects if the run ended without finishing.
    #[napi]
    pub async fn next(&self) -> Result<RalphRunStep> {
        let step = self.steps.lock().await.recv().await;
        step.ok_or_else(|| Error::from_reason("the Ralph run stopped unexpectedly"))
    }

    /// Answer the step returned last.
    #[napi]
    pub fn answer(&self, answer: RalphRunAnswer) -> Result<()> {
        let reply = match (answer.error, answer.value) {
            (Some(error), _) => Err(error),
            (None, Some(value)) => Ok(parse(&value)?),
            (None, None) => Ok(Js::Undef),
        };
        let _ = self.answers.send(reply);
        Ok(())
    }
}

/// `buildRalphIterationTask`, as JSON.
#[napi]
pub fn ralph_build_iteration_task(input_json: String) -> Result<String> {
    let task = tasks::build_iteration_task(&parse(&input_json)?).map_err(Error::from_reason)?;
    Ok(task.to_json())
}

/// `buildRalphSubmitTask`, as JSON.
#[napi]
pub fn ralph_build_submit_task(input_json: String) -> Result<String> {
    let task = tasks::build_submit_task(&parse(&input_json)?).map_err(Error::from_reason)?;
    Ok(task.to_json())
}

/// `planRalphSubmit` for a session record, as JSON.
#[napi]
pub fn ralph_plan_submit(record_json: String) -> Result<String> {
    Ok(tasks::plan_submit(&parse(&record_json)?).to_json())
}
