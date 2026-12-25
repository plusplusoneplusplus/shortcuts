//! Tests AI reviewers on a repo's own history: pull requests that caused a bug
//! are reviewed again, as they were before anyone knew.
//!
//! [`history`] reads merged pull requests from the default branch, and which of
//! them a later fix points at. [`cases`] keeps the ones the user picked.
//! [`folder`] is what a reviewer sees of one, [`review`] what it is asked and
//! what its answer says, and [`test`](mod@test) a whole test with its scores.

pub mod cases;
pub mod folder;
pub mod history;
pub mod review;
pub mod rules;
pub mod test;
