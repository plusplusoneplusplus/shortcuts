//! The agent's `browser` tool commands on a chat's own tabs.

use std::sync::Arc;
use std::time::Duration;

use coc_native_core::ralph::json::Js;
use futures_util::future::join_all;
use serde_json::Value;
use tokio::sync::mpsc;

use super::browser::Browser;
use super::page::Page;
use super::tab::{Policy, Tab};
use super::{chat_key, js, number, text};

const SETTLE_TRIES: u32 = 3;

/// Runs `{ workspaceId, processId, command, selectedTab? }`; stopped when
/// `caller` is closed. Node has checked that the command is allowed.
pub async fn execute(
    browser: &Arc<Browser>,
    request: &Js,
    caller: &mpsc::Sender<Value>,
) -> Result<Js, String> {
    let _used = browser.in_use();
    let field = |key: &str| text(request, key).unwrap_or_default();
    let chat = chat_key(field("workspaceId"), field("processId"));
    let command = request.prop("command");
    let tabs = browser.tabs(&chat);
    let action = text(&command, "action").unwrap_or_default();
    if action == "tabs" {
        let tabs = join_all(tabs.into_iter().map(|tab| async move {
            tab.refresh().await?;
            Ok(js!({
                "id": tab.id, "title": tab.title(), "url": tab.url(), "engine": "chromium",
            }))
        }));
        let tabs = tabs.await.into_iter().collect::<Result<Vec<_>, String>>()?;
        return Ok(js!({ "tabs": tabs }));
    }
    let target =
        if action == "select" { text(&command, "tab") } else { text(request, "selectedTab") };
    let mut tab = tabs.into_iter().find(|tab| Some(&*tab.id) == target);
    if action == "open" {
        // Checked first so a refused address never starts Chromium.
        Policy::default().check(&command.prop("url").js_string())?;
        if command.prop("newTab").truthy() || tab.is_none() {
            tab = Some(browser.open_tab(&chat, None).await?);
        }
    }
    let tab = tab.ok_or(match target.filter(|target| !target.is_empty()) {
        Some(_) => "Browser tab not found; use tabs, select or open",
        None => "No browser tab selected; use tabs, select or open",
    })?;
    if tab.is_commenting() {
        return Err(
            "The user is commenting on this page. Go on without it, or try again later".into()
        );
    }
    let on = Arc::clone(&tab);
    let work = move |mut page: Page| async move {
        page.find_frames().await?;
        on.refresh().await?;
        // Something blocked since the last command, such as a page's own
        // delayed redirect, is not this command's failure.
        let late = on.take_blocked();
        if text(&command, "action") == Some("open") {
            on.navigate(&command.prop("url").js_string()).await?;
        }
        let mut result = run(&mut page, &on, &command).await?;
        if let Some(late) = late {
            result.set("lateBlock", Js::Str(late));
        }
        Ok(result)
    };
    tab.command(caller.closed(), work).await
}

/// `{ ...a, ...b }`.
fn joined(parts: impl IntoIterator<Item = Js>) -> Js {
    let mut whole = js!({});
    for part in parts {
        for (key, value) in part.spread_entries() {
            whole.set(&key, value);
        }
    }
    whole
}

/// Runs one command on a tab. Actions end with a snapshot of the settled page.
async fn run(page: &mut Page, tab: &Arc<Tab>, command: &Js) -> Result<Js, String> {
    let field = |key: &str| text(command, key).filter(|text| !text.is_empty());
    let needed = |key: &str| text(command, key).unwrap_or_default();
    let (element, frame) = (field("ref"), field("frame"));
    let offset = command.get("offset").map_or(0, |offset| offset.to_number() as usize);
    let id = js!({ "tab": tab.id });
    match needed("action") {
        "frames" => return Ok(joined([id, page.frame_fields(offset, None, None)?])),
        "snapshot" => {
            let all = match command.get("all") {
                Some(Js::Bool(all)) => Some(*all),
                _ => None,
            };
            let shown = page.snapshot(element, all).await?;
            let elements = shown.prop("elements");
            let interactive = if element.is_some() || all == Some(true) {
                page.snapshot(None, None).await?.prop("elements")
            } else {
                elements.clone()
            };
            let found = js!({
                "title": shown.prop("title"), "url": shown.prop("url"), "elements": elements,
                "interactiveElements": interactive,
            });
            return Ok(joined([id, found, page.frame_fields(0, None, element)?]));
        }
        "read" => {
            let read = page.read(element, offset, frame).await?;
            return Ok(joined([id, read, page.frame_fields(0, frame, element)?]));
        }
        "eval" => {
            let result = page.run_script(needed("js"), frame).await?;
            return Ok(joined([id, result, page.frame_fields(0, frame, None)?]));
        }
        "screenshot" => {
            let image = page.screenshot(element, needed("format") == "png").await?;
            let shown = js!({ "title": tab.title(), "url": tab.url(), "image": image });
            return Ok(joined([id, shown, page.frame_fields(0, None, element)?]));
        }
        "click" => page.click(needed("ref")).await?,
        "type" => {
            let submit = command.prop("submit").truthy();
            page.fill(needed("ref"), needed("text"), submit).await?;
        }
        "select_option" => page.select_option(needed("ref"), needed("value")).await?,
        "press" => page.press(needed("key"), frame).await?,
        "scroll" => page.scroll(needed("direction"), element, frame).await?,
        "navigate" => tab.go(needed("direction")).await?,
        "wait" => match text(command, "text") {
            Some(wanted) => page.wait_text(wanted, frame).await?,
            None => page.wait_time(number(command, "ms")).await?,
        },
        _ => {}
    }
    let mut tries = 0;
    loop {
        tries += 1;
        tab.settle(&page.cancel).await?;
        while tab.is_loading() {
            page.cancel.sleep(Duration::from_millis(25)).await?;
        }
        match page.snapshot(None, None).await {
            Ok(shown) => return Ok(joined([id, shown, page.frame_fields(0, None, None)?])),
            // Another navigation took the document; the page is still settling.
            Err(error) if tries < SETTLE_TRIES && document_is_gone(&error) => {}
            Err(error) => return Err(error),
        }
    }
}

fn document_is_gone(error: &str) -> bool {
    let error = error.to_lowercase();
    [
        "cannot find context with specified id",
        "execution context was destroyed",
        "stale browser frame context",
    ]
    .iter()
    .any(|gone| error.contains(gone))
}
