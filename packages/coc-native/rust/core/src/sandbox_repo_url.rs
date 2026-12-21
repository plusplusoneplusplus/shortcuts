//! Network-only Git URL parsing for sandbox repository identities.

use crate::transcripts::js_trim;
use url::Url;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedRepoUrl {
    pub url: String,
    pub host: String,
    pub segments: Vec<String>,
    pub name: String,
}

pub fn parse(input: &str) -> Result<ParsedRepoUrl, String> {
    let mut url = js_trim(input).to_owned();
    if url.is_empty() {
        return Err("repo url is required".into());
    }
    if url.encode_utf16().count() > 2048 {
        return Err("repo url is too long".into());
    }
    if has_control_or_space(&url) {
        return Err("repo url must not contain spaces or control characters".into());
    }
    if url.starts_with('-') {
        return Err("repo url must not start with \"-\"".into());
    }
    if url.contains("::") {
        return Err("repo url transports such as ext:: are not allowed".into());
    }

    let host;
    let raw_path;
    if let Some(scheme) = network_scheme(&url) {
        if !matches!(scheme.as_str(), "https" | "http" | "ssh") {
            return Err(format!(
                "repo url scheme \"{scheme}\" is not allowed; use https, ssh or git@host:path"
            ));
        }
        let parsed = Url::parse(&url).map_err(|_| "repo url is not a valid URL".to_owned())?;
        host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
        if is_ado_http_host(&host) {
            url = canonical_ado_clone_url(&url);
            let parsed = Url::parse(&url).map_err(|_| "repo url is not a valid URL".to_owned())?;
            raw_path = parsed.path().to_owned();
        } else {
            raw_path = parsed.path().to_owned();
        }
    } else {
        let (scp_host, path) = parse_scp_like(&url).ok_or_else(|| {
            "repo url must be https://, ssh:// or git@host:path; local paths are not allowed"
                .to_owned()
        })?;
        if scp_host.encode_utf16().count() < 2 {
            return Err(
                "repo url must be https://, ssh:// or git@host:path; local paths are not allowed"
                    .into(),
            );
        }
        host = scp_host.to_ascii_lowercase();
        raw_path = path.to_owned();
    }

    if !valid_host(&host) {
        return Err("repo url has no valid host".into());
    }
    let segments =
        split_path(&raw_path).ok_or_else(|| "repo url has no valid repository path".to_owned())?;
    let name = segments.last().expect("non-empty path was checked").clone();
    Ok(ParsedRepoUrl { url, host, segments, name })
}

fn network_scheme(url: &str) -> Option<String> {
    let marker = url.find("://")?;
    let candidate = &url[..marker];
    let mut chars = candidate.chars();
    if !chars.next()?.is_ascii_alphabetic()
        || !chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '.' | '-'))
    {
        return None;
    }
    Some(candidate.to_ascii_lowercase())
}

fn has_control_or_space(value: &str) -> bool {
    value.chars().any(|ch| ch <= '\u{20}' || ch == '\u{7f}')
}

fn is_ado_http_host(host: &str) -> bool {
    host == "dev.azure.com" || host.ends_with(".visualstudio.com")
}

fn parse_scp_like(value: &str) -> Option<(&str, &str)> {
    let (prefix, path) = value.split_once(':')?;
    if path.is_empty() || path.starts_with("//") {
        return None;
    }
    let host = prefix.rsplit_once('@').map_or(prefix, |(user, host)| {
        if user.is_empty() || !user.chars().all(is_scp_user_char) {
            ""
        } else {
            host
        }
    });
    if host.is_empty() || !host.chars().all(is_scp_host_char) {
        return None;
    }
    Some((host, path))
}

fn is_scp_host_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-')
}

fn is_scp_user_char(ch: char) -> bool {
    is_scp_host_char(ch) || ch == '_'
}

fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && !host.starts_with(['.', '-'])
        && host.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-'))
}

fn canonical_ado_clone_url(url: &str) -> String {
    for (start, ch) in url.char_indices() {
        if ch != '/'
            || !url[start..].get(..5).is_some_and(|part| part.eq_ignore_ascii_case("/_git"))
        {
            continue;
        }
        let after_git = start + 5;
        let Some(rest) = url.get(after_git..) else { continue };
        let Some(view) = rest.strip_prefix("/_") else { continue };
        let view_len = if view.get(..9).is_some_and(|part| part.eq_ignore_ascii_case("optimized")) {
            9
        } else if view.get(..4).is_some_and(|part| part.eq_ignore_ascii_case("full")) {
            4
        } else {
            continue;
        };
        let after_view = after_git + 2 + view_len;
        let Some(tail) = url.get(after_view..) else { continue };
        let Some(after_slash) = tail.strip_prefix('/') else { continue };
        if after_slash.is_empty() || after_slash.starts_with(['?', '#']) {
            continue;
        }
        return format!("{}{}", &url[..after_git], tail);
    }
    url.to_owned()
}

fn split_path(raw_path: &str) -> Option<Vec<String>> {
    let path = match raw_path.find(['?', '#']) {
        Some(index)
            if raw_path[index..].contains('\u{2028}') || raw_path[index..].contains('\u{2029}') =>
        {
            raw_path
        }
        Some(index) => &raw_path[..index],
        None => raw_path,
    };
    let mut segments: Vec<String> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(|segment| decode_component(segment).unwrap_or_else(|| segment.to_owned()))
        .collect();
    if segments.is_empty() {
        return None;
    }
    if let Some(last) = segments.last_mut() {
        if last.len() >= 4 && last[last.len() - 4..].eq_ignore_ascii_case(".git") {
            last.truncate(last.len() - 4);
        }
    }
    if segments.iter().any(|segment| {
        segment.is_empty()
            || segment == "."
            || segment == ".."
            || !segment
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    }) {
        return None;
    }
    Some(segments)
}

fn decode_component(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let pair = bytes.get(index + 1..index + 3)?;
            let high = (pair[0] as char).to_digit(16)?;
            let low = (pair[1] as char).to_digit(16)?;
            decoded.push((high * 16 + low) as u8);
            index += 3;
        } else {
            let ch = value[index..].chars().next()?;
            decoded.extend_from_slice(ch.encode_utf8(&mut [0; 4]).as_bytes());
            index += ch.len_utf8();
        }
    }
    String::from_utf8(decoded).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_network_and_scp_urls() {
        for (input, host, segments) in [
            ("https://github.com/acme/app.git", "github.com", vec!["acme", "app"]),
            ("http://git.example.test/team/app/", "git.example.test", vec!["team", "app"]),
            ("ssh://git@github.com:22/acme/app.git", "github.com", vec!["acme", "app"]),
            ("git@github.com:acme/app.git", "github.com", vec!["acme", "app"]),
            ("github.com:acme/app", "github.com", vec!["acme", "app"]),
        ] {
            let parsed = parse(input).unwrap();
            assert_eq!(parsed.host, host);
            assert_eq!(parsed.segments, segments);
            assert_eq!(parsed.name, *segments.last().unwrap());
            assert_eq!(parsed.url, input);
        }
    }

    #[test]
    fn rejects_local_paths_unsupported_schemes_and_unsafe_paths() {
        for (input, message) in [
            ("", "required"),
            ("/home/me/repo", "local paths"),
            ("C:/repos/app", "local paths"),
            ("file:///tmp/repo", "scheme \"file\""),
            ("git://github.com/acme/app", "scheme \"git\""),
            ("ext::sh -c touch% /tmp/x", "spaces"),
            ("ext::sh", "ext::"),
            ("-uhttps://github.com/acme/app", "start with \"-\""),
            ("git@github.com:acme/../app", "repository path"),
            ("https://github.com/", "repository path"),
            ("https://github.com/acme/a%20b", "repository path"),
        ] {
            let error = parse(input).unwrap_err();
            assert!(error.contains(message), "{input}: {error}");
        }
    }

    #[test]
    fn canonicalizes_azure_devops_ref_views_only() {
        for (input, expected, segments) in [
            (
                "https://msazure.visualstudio.com/DefaultCollection/One/_git/_optimized/Storage-XStore",
                "https://msazure.visualstudio.com/DefaultCollection/One/_git/Storage-XStore",
                vec!["DefaultCollection", "One", "_git", "Storage-XStore"],
            ),
            (
                "https://dev.azure.com/org/proj/_git/_full/repo.git",
                "https://dev.azure.com/org/proj/_git/repo.git",
                vec!["org", "proj", "_git", "repo"],
            ),
            (
                "https://user@dev.azure.com/org/proj/_git/_Optimized/repo",
                "https://user@dev.azure.com/org/proj/_git/repo",
                vec!["org", "proj", "_git", "repo"],
            ),
        ] {
            let parsed = parse(input).unwrap();
            assert_eq!(parsed.url, expected);
            assert_eq!(parsed.segments, segments);
        }
        assert_eq!(
            parse("https://git.example.test/team/_git/_optimized/app").unwrap().url,
            "https://git.example.test/team/_git/_optimized/app"
        );
        assert_eq!(
            parse("https://dev.azure.com/org/proj/_git/_optimized").unwrap().url,
            "https://dev.azure.com/org/proj/_git/_optimized"
        );
    }

    #[test]
    fn normalizes_decoded_segments_and_rejects_bad_encodings() {
        assert_eq!(parse("https://github.com/%61cme/app%2egit").unwrap().segments, ["acme", "app"]);
        assert!(parse("https://github.com/acme/a%20b").is_err());
        assert!(parse("https://github.com/acme/a%ZZ").is_err());
        assert!(parse("https://github.com/acme/%2e%2e").is_err());
        assert!(parse("https://github.com/acme/repo%2Fother").is_err());
        assert!(parse("git@github.com:acme/repo?\u{2028}ignored").is_err());
    }

    #[test]
    fn applies_input_limits_and_trimming() {
        assert_eq!(
            parse("\u{feff}https://github.com/acme/app\u{feff}").unwrap().url,
            "https://github.com/acme/app"
        );
        assert_eq!(
            parse(&format!("https://x/{}", "a".repeat(2048))).unwrap_err(),
            "repo url is too long"
        );
        assert_eq!(
            parse(&format!("https://x/{}", "😀".repeat(1020))).unwrap_err(),
            "repo url is too long"
        );
    }
}
