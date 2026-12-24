//! A web page as a PDF, printed by a Chromium of its own that ends right
//! after. It has nothing to do with the browser that agents use, so it doesn't
//! matter whether that one is on.

use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use coc_native_core::ralph::json::Js;
use tokio::sync::{mpsc, Mutex};

use super::browser::Browser;
use super::page::evaluate;
use super::tab::Tab;
use super::{js, json_text, text};

/// What the dashboard allows an HTML artifact (`HTML_ARTIFACT_CSP`), and no
/// WebRTC, which goes past a proxy.
const POLICY: &str = "default-src 'none'; script-src 'unsafe-inline'; \
    style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; \
    webrtc 'block'";
const WINDOW: &str = "pdf";
/// For a page whose scripts take long, or never end.
const LIMIT: Duration = Duration::from_secs(45);
/// Resolves once the page has loaded, and what its scripts draw after that had
/// a moment to appear.
const LOADED: &str = "new Promise(done => {\
    const loaded = () => document.fonts.ready.then(() => setTimeout(done, 700));\
    document.readyState === 'complete' ? loaded() : addEventListener('load', loaded);\
})";
/// One at a time: a page can take a lot of memory.
static PRINTING: Mutex<()> = Mutex::const_new(());

/// Prints `html`, whose scripts run without any network. The error is for the
/// person who asked.
pub async fn print(html: &str) -> Result<Vec<u8>, String> {
    let _one = PRINTING.lock().await;
    let (changed, _changes) = mpsc::unbounded_channel();
    let browser = Browser::offline(changed);
    let printed = tokio::time::timeout(LIMIT, async {
        print_in(&*browser.open_tab(WINDOW, None).await?, html).await
    });
    let printed = printed.await;
    browser.stop().await;
    printed.unwrap_or_else(|_| Err("The page took too long to print".to_owned()))
}

async fn print_in(tab: &Tab, html: &str) -> Result<Vec<u8>, String> {
    // The page's own <html>, <head> and <body> still count after this.
    let policy = format!(
        "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"{POLICY}\">"
    );
    let page = json_text(&Js::str(&(policy + html)));
    let write = format!("document.open(); document.write({page}); document.close();");
    evaluate(tab, &write, None, None, false).await?;
    evaluate(tab, LOADED, None, None, true).await?;
    let paper = js!({ "printBackground": true, "preferCSSPageSize": true });
    let printed = tab.cdp("Page.printToPDF", paper).await?;
    let data = text(&printed, "data").and_then(|data| STANDARD.decode(data).ok());
    data.filter(|data| data.starts_with(b"%PDF")).ok_or("The browser printed no PDF".to_owned())
}
