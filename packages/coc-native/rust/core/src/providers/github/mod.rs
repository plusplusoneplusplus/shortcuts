//! GitHub adapters for the provider services: pull requests
//! ([`GitHubPullRequests`]) and issues as work items ([`GitHubIssues`]) on the
//! REST client in [`crate::github`].

mod issues;
mod pull_requests;
mod rest;
#[cfg(test)]
pub(crate) mod tests;

pub use issues::GitHubIssues;
pub use pull_requests::{
    classify_auto_merge_refusal, map_github_auto_merge, tail_log_lines, GitHubConfig,
    GitHubPullRequests,
};
pub use rest::github_api_base;
