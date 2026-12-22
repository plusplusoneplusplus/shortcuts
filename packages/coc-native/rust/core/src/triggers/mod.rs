//! The decisions behind coc's PR auto-repair triggers: the `ci-failure`
//! monitor's evaluator, the CI infrastructure-failure classifier, the
//! failure-log excerpt, the texts around the repair prompts, the trigger
//! manager's lifecycle decisions and PR watch creation. Provider calls
//! (checks, job logs, reruns), timers, the queue and the store writes stay
//! in TypeScript; the trigger rows live in [`crate::store::trigger`].

pub mod create;
pub mod evaluator;
pub mod infra;
mod js_text;
pub mod lifecycle;
pub mod logs;
pub mod prompt;
