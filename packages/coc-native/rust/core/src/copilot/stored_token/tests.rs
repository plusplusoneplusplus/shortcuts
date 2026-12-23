use super::*;

const NAMED: &str = r#""lastLoggedInUser":{"host":"https://github.com","login":"fixture"}"#;

fn token_of(config: impl AsRef<[u8]>) -> Result<Option<String>, InvalidConfig> {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    std::fs::write(&path, config).unwrap();
    stored_token(&path)
}

fn with(fields: &str) -> Result<Option<String>, InvalidConfig> {
    token_of(format!("// managed\n{{{NAMED},{fields}}}"))
}

fn found(token: &str) -> Result<Option<String>, InvalidConfig> {
    Ok(Some(token.to_owned()))
}

#[test]
fn takes_the_first_token_set_for_the_selected_account() {
    let github = r#""https://github.com:fixture:github":{"token":"gho_1"}"#;
    let plain = r#""https://github.com:fixture":{"token":"ghu_2"}"#;
    let old = r#""copilotTokens":{"https://github.com:fixture":"github_pat_3"}"#;
    assert_eq!(with(&format!(r#""authTokens":{{{plain},{github}}},{old}"#)), found("gho_1"));
    assert_eq!(with(&format!(r#""authTokens":{{{plain}}},{old}"#)), found("ghu_2"));
    assert_eq!(with(old), found("github_pat_3"));
    let unset =
        r#""https://github.com:fixture:github":{"token":""},"https://github.com:fixture":null"#;
    assert_eq!(with(&format!(r#""authTokens":{{{unset}}},{old}"#)), found("github_pat_3"));
}

#[test]
fn never_takes_another_account() {
    let other = r#""authTokens":{"https://github.com:other":{"token":"gho_other"},"github.com:fixture":{"token":"gho_host"}}"#;
    assert_eq!(with(other), Ok(None));
    assert_eq!(token_of(format!("{{{other}}}")), Ok(None));
    assert_eq!(token_of(format!(r#"{{"lastLoggedInUser":null,{other}}}"#)), Ok(None));
}

/// A malformed entry fails even where a later one would do.
#[test]
fn malformed_credentials_are_errors() {
    let old = r#""copilotTokens":{"https://github.com:fixture":"gho_old"}"#;
    for tokens in [
        "null",
        "[]",
        r#""x""#,
        r#"{"https://github.com:fixture:github":false}"#,
        r#"{"https://github.com:fixture:github":{"token":"gho_1"},"https://github.com:fixture":5}"#,
        r#"{"https://github.com:fixture":{"token":5}}"#,
        r#"{"https://github.com:fixture":{"token":"ghp_unsupported"}}"#,
        r#"{"https://github.com:fixture":{"token":"gho_"}}"#,
        r#"{"https://github.com:fixture":{"token":"gho_a\n"}}"#,
        r#"{"https://github.com:fixture":{"token":"gho_é"}}"#,
    ] {
        assert_eq!(
            with(&format!(r#""authTokens":{tokens},{old}"#)),
            Err(InvalidConfig),
            "{tokens}"
        );
    }
    assert_eq!(with(r#""copilotTokens":null"#), Err(InvalidConfig));
    for config in [
        "",
        "{ not json",
        "[]",
        "null",
        r#"{"lastLoggedInUser":"fixture"}"#,
        r#"{"lastLoggedInUser":{"host":"","login":"fixture"}}"#,
        r#"{"lastLoggedInUser":{"host":"github.com"}}"#,
    ] {
        assert_eq!(token_of(config), Err(InvalidConfig), "{config}");
    }
}

#[test]
fn a_missing_config_is_no_token_and_an_unreadable_one_an_error() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(stored_token(&dir.path().join("config.json")), Ok(None));
    assert_eq!(stored_token(dir.path()), Err(InvalidConfig));
}

#[test]
fn reads_at_most_one_megabyte() {
    let fits = |extra: usize| {
        let config =
            format!(r#"{{{NAMED},"copilotTokens":{{"https://github.com:fixture":"gho_1"}}}}"#);
        let padding = MAX_CONFIG_BYTES as usize - config.len() + extra;
        token_of(format!("{config}{}", " ".repeat(padding)))
    };
    assert_eq!(fits(0), found("gho_1"));
    assert_eq!(fits(1), Err(InvalidConfig));
}
