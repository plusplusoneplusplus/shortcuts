use coc_native_core::sandbox_names as core;
use napi_derive::napi;

#[napi]
pub fn sandbox_slugify_branch_component(input: String) -> String {
    core::slugify_branch_component(&input)
}

#[napi]
pub fn sandbox_build_worktree_branch(slug: String, id: String) -> String {
    core::build_worktree_branch(&slug, &id)
}

#[napi]
pub fn sandbox_matches_copy_pattern(rel_path: String, pattern: String) -> bool {
    core::matches_copy_pattern(&rel_path, &pattern)
}
