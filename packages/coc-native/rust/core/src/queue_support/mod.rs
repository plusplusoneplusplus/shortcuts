//! Queue task helpers that were real logic in coc's `server/queue`: the
//! implement-plan PR-submit prompt, its `PR_SUBMIT_RESULT` parser and plan
//! reference (`pr_submit`, was `implement-plan-pr-submit.ts`), the
//! resolved-prompt view of a queued task (`task_prompt`, was `queue-ops`'
//! `resolveTaskPrompt`) and the legacy externalized-image reader
//! (`image_blobs`, was `image-blob-store.ts`' `loadImages`).
//!
//! coc keeps the queue/executor wiring, the PR gate orchestration over the
//! queue manager, and the SQLite persistence glue over queue events.
//!
//! `rust/core/tests/fixtures/queue_support/golden.json` pins the TypeScript
//! this replaced.

pub mod image_blobs;
pub mod pr_submit;
pub mod task_prompt;

/// `String.prototype.trim`: JavaScript white space and line terminators.
pub(crate) fn js_trim(text: &str) -> &str {
    crate::schedules::js_trim(text)
}
