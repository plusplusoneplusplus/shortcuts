#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod certificate;
#[cfg(target_os = "macos")]
use coc_browser_common::downloads as download;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod frames;
#[cfg(target_os = "macos")]
use coc_browser_common::history;
#[cfg(target_os = "macos")]
mod host;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod overlay;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod profile;
#[allow(dead_code)]
mod protocol;

pub fn run() {
    #[cfg(target_os = "macos")]
    if let Err(error) = host::run() {
        eprintln!("WKWebView host failed: {error}");
        std::process::exit(1);
    }
    #[cfg(not(target_os = "macos"))]
    protocol::emit(protocol::availability(None));
}
