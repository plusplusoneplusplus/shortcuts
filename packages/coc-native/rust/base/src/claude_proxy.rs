//! The `claude.baseUrl` and `codex.baseUrl` address rules, shared by the config registry
//! (`coc-native-core`'s setting validation) and `coc-server`'s
//! `SettingService.CheckClaudeProxy`.
//!
//! Requests to the proxy carry a credential, so an address is empty, `https`
//! anywhere, or `http` on this machine only. Written out by hand rather than
//! as a regex so `coc-server` needs no regex engine; it matches exactly
//! `^(?:https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~/-]*)?|http://(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~/-]*)?)?$`.

/// The message for an address [`is_valid_base_url`] refuses.
pub const INVALID_BASE_URL: &str =
    "Enter an https:// address, or http:// for this computer (localhost or 127.0.0.1).";

/// True when `url` is an allowed `claude.baseUrl` (the empty string is).
pub fn is_valid_base_url(url: &str) -> bool {
    if url.is_empty() {
        return true;
    }
    if let Some(rest) = url.strip_prefix("https://") {
        let host_len = rest
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'.' || *b == b'-')
            .count();
        return host_len > 0 && port_and_path(&rest[host_len..]);
    }
    if let Some(rest) = url.strip_prefix("http://") {
        return ["localhost", "127.0.0.1", "[::1]"]
            .iter()
            .any(|host| rest.strip_prefix(host).is_some_and(port_and_path));
    }
    false
}

/// The message for an address [`is_valid_codex_base_url`] refuses.
pub const INVALID_CODEX_BASE_URL: &str =
    "Enter an http:// address on this computer (localhost or 127.0.0.1).";

/// True when `url` is an allowed `codex.baseUrl` (the empty string is). Codex
/// sends its OpenAI sign-in with every request, so the proxy must be on this
/// machine.
pub fn is_valid_codex_base_url(url: &str) -> bool {
    url.is_empty() || (url.starts_with("http://") && is_valid_base_url(url))
}

/// The arguments that make `codex` send its requests to CoC Proxy at
/// `base_url`, before any subcommand; none for the empty string.
pub fn codex_args(base_url: &str) -> Vec<String> {
    if base_url.is_empty() {
        return Vec::new();
    }
    let url = base_url.trim_end_matches('/');
    vec!["-c".into(), format!("openai_base_url=\"{url}/codex\"")]
}

/// `(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~/-]*)?$`
fn port_and_path(rest: &str) -> bool {
    let rest = match rest.strip_prefix(':') {
        Some(port) => {
            let digits = port.bytes().take_while(u8::is_ascii_digit).count();
            if !(1..=5).contains(&digits) {
                return false;
            }
            &port[digits..]
        }
        None => rest,
    };
    match rest.strip_prefix('/') {
        Some(path) => path.bytes().all(|b| b.is_ascii_alphanumeric() || b"._~/-".contains(&b)),
        None => rest.is_empty(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_https_anywhere_and_http_on_this_machine() {
        for url in [
            "",
            "https://proxy.example.com",
            "https://proxy.example.com:8443",
            "https://proxy.example.com/v1/claude_~.x-y/",
            "https://a",
            "https://-.",
            "http://localhost",
            "http://localhost:3000/",
            "http://127.0.0.1:65535/api",
            "http://[::1]:8080",
            "https://h:1/",
        ] {
            assert!(is_valid_base_url(url), "{url}");
        }
    }

    #[test]
    fn codex_goes_only_to_this_machine() {
        for url in ["", "http://localhost:8080/", "http://127.0.0.1:8080", "http://[::1]:1/x"] {
            assert!(is_valid_codex_base_url(url), "{url}");
        }
        for url in ["https://proxy.example.com", "https://localhost", "http://h", "localhost:1"] {
            assert!(!is_valid_codex_base_url(url), "{url}");
        }
        assert!(codex_args("").is_empty());
        let args = ["-c", "openai_base_url=\"http://localhost:8080/codex\""];
        assert_eq!(codex_args("http://localhost:8080/"), args);
    }

    #[test]
    fn refuses_everything_else() {
        for url in [
            "http://proxy.example.com",
            "http://localhost.evil.com",
            "http://127.0.0.1.nip.io",
            "http://LOCALHOST",
            "HTTPS://proxy.example.com",
            "ftp://x",
            "https://",
            "https://:443",
            "https://h:",
            "https://h:123456",
            "https://h:12a",
            "https://h?x=1",
            "https://h/a?b",
            "https://h/a b",
            "https://user@h",
            "https://h#x",
            "localhost:3000",
            " https://h",
            "https://h\n",
            "https://hé",
        ] {
            assert!(!is_valid_base_url(url), "{url}");
        }
    }
}
