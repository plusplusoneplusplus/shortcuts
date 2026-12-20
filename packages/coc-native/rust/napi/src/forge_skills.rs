use coc_native_core::forge_skills;
use napi_derive::napi;

#[napi]
pub fn forge_skills_parse_version(content: String) -> Option<String> {
    forge_skills::parse_version_from_frontmatter(&content)
}

#[napi]
pub fn forge_skills_extract_section(content: String, section_name: String) -> Option<String> {
    forge_skills::extract_skill_section(&content, &section_name)
}

/// `[content, hadFrontmatter]` as JSON text.
#[napi]
pub fn forge_skills_strip_frontmatter(content: String) -> String {
    let (body, had) = forge_skills::strip_frontmatter(&content);
    serde_json::json!([body, had]).to_string()
}

/// JSON object with the frontmatter fields found.
#[napi]
pub fn forge_skills_parse_metadata(content: String) -> String {
    forge_skills::parse_skill_metadata(&content).to_string()
}

#[napi]
pub fn forge_skills_describe_markdown(content: String) -> Option<String> {
    forge_skills::extract_description_from_markdown(&content)
}

/// `[owner, repo, branch, path]`.
#[napi]
pub fn forge_skills_parse_github_url(url: String) -> Option<Vec<String>> {
    forge_skills::parse_github_url(&url).map(|parts| parts.to_vec())
}

/// `[owner, slug]`.
#[napi]
pub fn forge_skills_parse_clawhub_url(url: String) -> Option<Vec<String>> {
    forge_skills::parse_clawhub_url(&url).map(|parts| parts.to_vec())
}

#[napi]
pub fn forge_skills_is_local_path(input: String) -> bool {
    forge_skills::is_local_path(&input)
}

/// JSON array of `[owner, repo]` pairs.
#[napi]
pub fn forge_skills_find_github_repos(html: String) -> String {
    serde_json::json!(forge_skills::find_github_repos(&html)).to_string()
}
