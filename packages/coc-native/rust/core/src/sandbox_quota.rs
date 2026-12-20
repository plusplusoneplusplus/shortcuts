//! Parsing for the sandbox per-repository quota setting.

pub fn parse_repo_limits(text: &str) -> Vec<(String, f64)> {
    let mut limits: Vec<(String, f64)> = Vec::new();

    for raw in text.split('\n') {
        let line = raw.split('#').next().unwrap_or("").trim();
        let Some((target, limit)) = line.rsplit_once('=') else {
            continue;
        };
        let target = target.trim();
        let limit = limit.trim();
        if target.is_empty() || limit.is_empty() || !limit.bytes().all(|byte| byte.is_ascii_digit())
        {
            continue;
        }
        let Ok(limit) = limit.parse::<f64>() else {
            continue;
        };

        if let Some((_, current)) = limits.iter_mut().find(|(repo, _)| repo == target) {
            *current = limit;
        } else {
            limits.push((target.to_owned(), limit));
        }
    }

    limits
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_comments_whitespace_and_last_duplicate_value() {
        assert_eq!(
            parse_repo_limits(
                "# defaults\n github.com/acme/app = 2\nhttps://git.example.test/acme/lib.git=4 # override\n github.com/acme/app = 7\n"
            ),
            vec![
                ("github.com/acme/app".to_owned(), 7.0),
                ("https://git.example.test/acme/lib.git".to_owned(), 4.0),
            ]
        );
    }

    #[test]
    fn ignores_malformed_lines_and_accepts_large_decimal_limits() {
        assert_eq!(
            parse_repo_limits("bad\n=3\nrepo=three\nrepo=3x\nrepo=999999999999999999999999999999999999999999999999"),
            vec![("repo".to_owned(), 1e48)]
        );
    }
}
