//! coc's `server/repos` logic that is not request orchestration.
//!
//! - [`pr_review_state`]: the pull request panel's per-PR review progress and
//!   the "Recently opened" list (input validation, storage-scope keys and the
//!   rows in the shared `documents` table).
//! - [`git_info`]: a registered repo's head sha and origin URL from git,
//!   shared and briefly reused per root, and the `RepoInfo` built from them.
//! - [`rules`]: what the pull request reads and the repo file actions decide.

pub mod git_info;
pub mod pr_review_state;
pub mod rules;
