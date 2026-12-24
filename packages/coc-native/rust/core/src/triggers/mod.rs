//! The decisions behind coc's PR auto-repair triggers: the `ci-failure`
//! monitor's evaluator, the CI infrastructure-failure classifier, the
//! failure-log excerpt, the texts around the repair prompts, the trigger
//! manager's lifecycle decisions and PR watch creation, the failed-job log
//! and rerun requests (`fetch`), the PR status fetcher's decisions
//! (`pr_status`) and the settled-PR wake-up pick (`settled_wake`). Token
//! and credential resolution, the PR checks read, timers, the queue and the
//! store writes stay in TypeScript; the trigger rows live in
//! [`crate::store::trigger`].

pub mod create;
pub mod evaluator;
pub mod fetch;
pub mod infra;
pub mod js_text;
pub mod lifecycle;
pub mod logs;
pub mod pr_status;
pub mod prompt;
pub mod settled_wake;
