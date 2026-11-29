#[cfg(target_os = "linux")]
mod linux;
#[cfg(any(test, target_os = "macos"))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod macos;
#[cfg(any(test, all(target_os = "windows", target_arch = "x86_64")))]
#[cfg_attr(not(all(target_os = "windows", target_arch = "x86_64")), allow(dead_code))]
mod windows;

// windows::core COM implementation macros resolve this alias at the crate root.
#[cfg(all(test, target_os = "windows", target_arch = "x86_64"))]
extern crate self as windows_core;
#[cfg(all(test, target_os = "windows", target_arch = "x86_64"))]
pub use ::windows::core::*;

fn main() {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    windows::run();
    #[cfg(target_os = "macos")]
    macos::run();
    #[cfg(target_os = "linux")]
    linux::run();
    #[cfg(not(any(
        target_os = "macos",
        target_os = "linux",
        all(target_os = "windows", target_arch = "x86_64")
    )))]
    coc_browser_common::transport::emit(serde_json::json!({
        "available": false, "reason": "unsupported-platform",
        "message": "The native browser requires macOS or Windows x64."
    }));
}
