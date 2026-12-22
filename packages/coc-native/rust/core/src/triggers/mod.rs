//! The decisions behind coc's PR auto-repair triggers: the `ci-failure`
//! monitor's evaluator, the CI infrastructure-failure classifier, the
//! failure-log excerpt and the texts around the repair prompts. Provider
//! calls (checks, job logs, reruns) and the trigger manager stay in
//! TypeScript; the trigger rows live in [`crate::store::trigger`].

pub mod evaluator;
pub mod infra;
mod js_text;
pub mod logs;
pub mod prompt;
