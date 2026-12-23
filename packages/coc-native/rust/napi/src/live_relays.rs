//! N-API bindings for the relays to open dashboard windows
//! (`core::live_relays`). `src/live-relays.ts` wraps them. Operations and
//! answers cross as JSON text; an answer lists the effects to carry out.

use coc_native_core::live_relays::{browser, dashboard};
use coc_native_core::ralph::json::Js;
use napi::{Error, Result, Status};
use napi_derive::napi;

fn answer(
    op_json: &str,
    run: impl FnOnce(&Js) -> std::result::Result<Js, String>,
) -> Result<String> {
    let op = Js::parse(op_json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "invalid operation JSON"))?;
    let value = run(&op).map_err(Error::from_reason)?;
    Ok(value.stringify().unwrap_or_else(|| "null".into()))
}

/// Browser commands sent to desktop windows: windows, turns, prompts, takeovers.
#[napi]
#[derive(Default)]
pub struct NativeBrowserRelay {
    inner: browser::BrowserRelay,
}

#[napi]
impl NativeBrowserRelay {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Runs one operation (`op` names it; see `browser::BrowserRelay::run`).
    #[napi]
    pub fn run(&mut self, op_json: String) -> Result<String> {
        answer(&op_json, |op| self.inner.run(op))
    }
}

/// Read-only questions to an open dashboard.
#[napi]
#[derive(Default)]
pub struct NativeDashboardRelay {
    inner: dashboard::DashboardRelay,
}

#[napi]
impl NativeDashboardRelay {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Runs one operation (`op` names it; see `dashboard::DashboardRelay::run`).
    #[napi]
    pub fn run(&mut self, op_json: String) -> Result<String> {
        answer(&op_json, |op| self.inner.run(op))
    }
}

/// Whether a browser action only looks at the page.
#[napi]
pub fn is_browser_read_action(action: String) -> bool {
    browser::is_read_action(&action)
}
