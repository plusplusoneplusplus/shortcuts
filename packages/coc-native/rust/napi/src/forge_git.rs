use coc_native_core::forge_git;
use napi_derive::napi;

#[napi]
pub fn forge_git_parse_version(text: String) -> Option<Vec<f64>> {
    forge_git::parse_git_version(&text).map(|version| version.to_vec())
}

#[napi]
pub fn forge_git_is_merge_tree_conflict(message: String) -> bool {
    forge_git::is_merge_tree_conflict(&message)
}

#[napi]
pub fn forge_git_push_failure_detail(text: String) -> String {
    forge_git::push_failure_detail(&text)
}

#[napi]
pub fn forge_git_is_push_up_to_date(text: String) -> bool {
    forge_git::is_push_up_to_date(&text)
}

#[napi]
pub fn forge_git_parse_symref_default_branch(output: String) -> Option<String> {
    forge_git::parse_symref_default_branch(&output)
}

#[napi]
pub fn forge_git_split_tokens(text: String) -> Vec<String> {
    forge_git::split_whitespace_tokens(&text)
}

#[napi]
pub fn forge_git_parse_config_values(output: String) -> Vec<String> {
    forge_git::parse_config_values(&output)
}

#[napi]
pub fn forge_git_parse_behind_ahead(output: String) -> Vec<f64> {
    forge_git::parse_behind_ahead(&output).to_vec()
}

#[napi]
pub fn forge_git_is_valid_commit_hash(text: String) -> bool {
    forge_git::is_valid_commit_hash(&text)
}

#[napi]
pub fn forge_git_is_cherry_pick_conflict(message: String) -> bool {
    forge_git::is_cherry_pick_conflict(&message)
}

#[napi]
pub fn forge_git_is_am_conflict(message: String) -> bool {
    forge_git::is_am_conflict(&message)
}

#[napi]
pub fn forge_git_parse_name_list(output: String) -> Vec<String> {
    forge_git::parse_name_list(&output)
}
