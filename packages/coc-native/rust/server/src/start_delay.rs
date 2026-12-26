//! A late start on purpose, for the desktop app's startup test
//! (`test/e2e/desktop-startup.e2e.test.ts` there): it checks that the app waits
//! for a slow server. Real starts never set [`START_DELAY`].

use std::time::Duration;

const START_DELAY: &str = "COC_DESKTOP_TEST_SERVER_START_DELAY_MS";

/// So that a typo can't park the server for good.
const MAX_MS: u64 = 600_000;

fn parse(text: &str) -> Option<u64> {
    text.trim().parse().ok().filter(|ms| (1..=MAX_MS).contains(ms))
}

/// Wait as long as the test asks, after saying so.
pub async fn wait() {
    let Some(ms) = std::env::var(START_DELAY).ok().as_deref().and_then(parse) else { return };
    eprintln!("[coc-server] pid={} delaying startup {ms}ms ({START_DELAY})", std::process::id());
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn only_up_to_ten_minutes_is_a_delay() {
        assert_eq!(parse("45000"), Some(45_000));
        assert_eq!(parse(" 600000 "), Some(600_000));
        for ignored in ["", "0", "-5", "1.5", "1e4", "abc", "600001"] {
            assert_eq!(parse(ignored), None, "{ignored}");
        }
    }
}
