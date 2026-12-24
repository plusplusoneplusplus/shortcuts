//! Tests AI reviewers on a repo's own history: pull requests that caused a bug
//! are reviewed again, as they were before anyone knew.
//!
//! [`history`] reads merged pull requests from the default branch, and which of
//! them a later fix points at. [`cases`] keeps the ones the user picked.

pub mod cases;
pub mod history;
