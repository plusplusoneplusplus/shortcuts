//! The server's own headless Chromium. It starts with the first tab, keeps
//! each window (a chat, or a signed-in window of its viewers) in its own
//! browser context, and stops with all tabs after it has been idle.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use coc_native_core::ralph::json::Js;
use coc_native_core::server_browser;
use futures_util::future::join_all;
use tokio::sync::{mpsc, watch, Mutex as Queue, OnceCell};
use tokio::time::{sleep_until, timeout, Instant};

use super::chromium::Chromium;
use super::tab::{Policy, Tab};
use super::{js, platform, text};

const MOST_TABS: usize = 10;
const IDLE: Duration = Duration::from_secs(15 * 60);
/// The longest that stopping waits for the cleanup, which can take over half a
/// minute on a busy Windows machine.
const CLEANUP_WAIT: Duration = Duration::from_secs(5);
/// The variables that say where a browser is.
const BROWSER_VARIABLES: [&str; 6] = [
    "COC_BROWSER_PATH",
    "PATH",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "LOCALAPPDATA",
    "PLAYWRIGHT_BROWSERS_PATH",
];

struct Window {
    key: String,
    /// Chromium's isolated cookie and storage context for the window.
    context: String,
    policy: Arc<Policy>,
    /// Oldest first.
    tabs: Mutex<Vec<Arc<Tab>>>,
}

impl Window {
    fn tabs(&self) -> MutexGuard<'_, Vec<Arc<Tab>>> {
        self.tabs.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A tab that may still be set up.
struct Opening {
    tab: Arc<Tab>,
    ready: watch::Receiver<Option<Result<(), String>>>,
}

#[derive(Default)]
struct State {
    chromium: Option<Arc<Chromium>>,
    /// Each window by its key, once somebody asked for it.
    asked: HashMap<String, Arc<OnceCell<Arc<Window>>>>,
    windows: Vec<Arc<Window>>,
    opening: HashMap<String, Opening>,
    /// Work in progress, during which the browser is never idle.
    uses: usize,
    used: Option<Instant>,
}

pub struct Browser {
    this: Weak<Browser>,
    state: Mutex<State>,
    /// Starting and stopping, one at a time.
    launch: Queue<()>,
    /// Hears the key of a window whose tabs opened, closed or changed.
    changed: mpsc::UnboundedSender<String>,
    offline: bool,
}

/// Holds the idle countdown.
struct InUse(Arc<Browser>);

impl Drop for InUse {
    fn drop(&mut self) {
        let mut state = self.0.state();
        state.uses -= 1;
        state.used = Some(Instant::now());
    }
}

/// The Chrome or Chromium installed on this machine.
fn find() -> Result<String, String> {
    let env = BROWSER_VARIABLES.map(|name| {
        let value = std::env::var_os(name).map(|value| value.to_string_lossy().into_owned());
        (name, Js::opt_str(value.as_deref()))
    });
    let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = std::env::var_os(home).unwrap_or_default().to_string_lossy().into_owned();
    let op = js!({
        "op": "findChromium", "platform": platform(), "env": Js::obj(env.into()), "home": home,
    });
    server_browser::run(&op).map(|path| path.js_string())
}

impl Browser {
    pub fn new(changed: mpsc::UnboundedSender<String>) -> Arc<Self> {
        Self::make(changed, false)
    }

    /// One whose pages reach nothing, not even this machine.
    pub fn offline(changed: mpsc::UnboundedSender<String>) -> Arc<Self> {
        Self::make(changed, true)
    }

    fn make(changed: mpsc::UnboundedSender<String>, offline: bool) -> Arc<Self> {
        Arc::new_cyclic(|this| Self {
            this: this.clone(),
            state: Mutex::default(),
            launch: Queue::default(),
            changed,
            offline,
        })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn notify(&self, key: &str) {
        let _ = self.changed.send(key.to_owned());
    }

    /// Restarts the idle countdown.
    pub fn touch(&self) {
        self.state().used = Some(Instant::now());
    }

    /// Holds the idle countdown until the answer is dropped.
    pub fn in_use(self: &Arc<Self>) -> impl Send + 'static {
        self.state().uses += 1;
        InUse(Arc::clone(self))
    }

    /// Tabs of a window, oldest first. Never starts the browser.
    pub fn tabs(&self, key: &str) -> Vec<Arc<Tab>> {
        let window = self.state().windows.iter().find(|window| window.key == key).cloned();
        window.map(|window| window.tabs().clone()).unwrap_or_default()
    }

    /// The running browser, else a new one.
    async fn running(self: &Arc<Self>) -> Result<Arc<Chromium>, String> {
        let _one = self.launch.lock().await;
        if let Some(chromium) = self.state().chromium.clone() {
            return Ok(chromium);
        }
        let (hears, ends) = (self.this.clone(), self.this.clone());
        let started = Chromium::start(
            find()?,
            Box::new(move |chromium, method, params, session| {
                if let Some(browser) = hears.upgrade() {
                    browser.receive(chromium, method, params, session);
                }
            }),
            Box::new(move |chromium, why| {
                if let Some(browser) = ends.upgrade() {
                    browser.reset(chromium, why);
                }
            }),
        );
        let chromium = started.await?;
        {
            let mut state = self.state();
            state.chromium = Some(Arc::clone(&chromium));
            state.used = Some(Instant::now());
        }
        if let Some(why) = chromium.gone() {
            self.reset(&chromium, &why);
            return Err(why);
        }
        let pages = vec![js!({ "type": "page" })];
        // Reports closed and crashed tabs.
        let discover = js!({ "discover": true, "filter": pages });
        // Pages, popups included, wait for their tab to be set up before they load anything.
        let attach = js!({
            "autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true, "filter": pages,
        });
        for (method, params) in
            [("Target.setDiscoverTargets", discover), ("Target.setAutoAttach", attach)]
        {
            if let Err(error) = chromium.send(method, &params, None).await {
                chromium.stop();
                return Err(error);
            }
        }
        tokio::spawn(stop_when_idle(self.this.clone(), Arc::downgrade(&chromium)));
        Ok(chromium)
    }

    async fn window(self: &Arc<Self>, key: &str) -> Result<(Arc<Chromium>, Arc<Window>), String> {
        let chromium = self.running().await?;
        let cell = Arc::clone(self.state().asked.entry(key.to_owned()).or_default());
        let window = cell.get_or_try_init(|| async {
            // Chromium's own offline mode leaves out pop-ups and frames, so
            // everything goes to a proxy that can't exist.
            let private = js!({
                "disposeOnDetach": true,
                "proxyServer": self.offline.then_some("http://offline.invalid:1"),
                "proxyBypassList": self.offline.then_some("<-loopback>"),
            });
            let made = chromium.send("Target.createBrowserContext", &private, None).await?;
            let context = made.prop("browserContextId").js_string();
            let deny = js!({ "behavior": "deny", "browserContextId": context });
            chromium.send("Browser.setDownloadBehavior", &deny, None).await?;
            let window = Arc::new(Window {
                key: key.to_owned(),
                context,
                policy: Arc::default(),
                tabs: Mutex::default(),
            });
            let mut state = self.state();
            if let Some(why) = chromium.gone() {
                return Err(why);
            }
            state.windows.push(Arc::clone(&window));
            Ok(window)
        });
        let window = Arc::clone(window.await?);
        Ok((chromium, window))
    }

    /// Opens a tab, or returns the one that already shows in the panel view
    /// `view`.
    pub async fn open_tab(
        self: &Arc<Self>,
        key: &str,
        view: Option<&str>,
    ) -> Result<Arc<Tab>, String> {
        let _used = self.in_use();
        let view = view.filter(|view| !view.is_empty());
        if let Some(view) = view {
            // A browser that is just stopping is out of use first.
            drop(self.launch.lock().await);
            if let Some(shown) = self.tabs(key).into_iter().find(|tab| tab.view() == view) {
                return Ok(shown);
            }
        }
        let (chromium, window) = self.window(key).await?;
        if window.tabs().len() >= MOST_TABS {
            return Err(format!(
                "This chat already has {MOST_TABS} browser tabs; open the page in an existing tab"
            ));
        }
        let page = js!({ "url": "about:blank", "browserContextId": window.context });
        let made = chromium.send("Target.createTarget", &page, None).await?;
        // It was attached before the answer came.
        let opening = {
            let state = self.state();
            let opening = state.opening.get(&made.prop("targetId").js_string());
            opening.map(|opening| (Arc::clone(&opening.tab), opening.ready.clone()))
        };
        let gone = || "Browser tab closed while opening".to_owned();
        let (tab, mut ready) = opening.ok_or_else(gone)?;
        let ready = ready.wait_for(Option::is_some).await.map(|ready| ready.clone());
        ready.ok().flatten().unwrap_or_else(|| Err(gone()))?;
        if let Some(view) = view {
            tab.set_view(view);
        }
        Ok(tab)
    }

    /// Opens `url` in the window `key` with these cookies of its site, and lets
    /// that window's tabs visit the site.
    pub async fn open_signed_in(
        self: &Arc<Self>,
        key: &str,
        url: &str,
        cookies: &Js,
    ) -> Result<(), String> {
        let sign_in = server_browser::run(&js!({ "op": "signIn", "url": url, "cookies": cookies }));
        let sign_in = sign_in?;
        let site = sign_in.prop("site").js_string();
        let Js::Arr(own) = sign_in.prop("cookies") else { return Ok(()) };
        let _used = self.in_use();
        let (chromium, window) = self.window(key).await?;
        // One at a time, since one cookie that Chromium refuses fails its whole batch.
        let stored = join_all(own.into_iter().map(|cookie| {
            let store = js!({ "cookies": vec![cookie], "browserContextId": window.context });
            chromium.send("Storage.setCookies", &store, None)
        }));
        // Chromium's own errors could quote a cookie.
        if !stored.await.iter().any(Result::is_ok) {
            return Err(format!("The browser did not accept the sign-in for {site}"));
        }
        window.policy.add(site);
        self.open_tab(key, None).await?.navigate(url).await
    }

    pub async fn close_tab(&self, id: &str) -> Result<(), String> {
        let chromium = self.state().chromium.clone();
        let Some(chromium) = chromium else { return Ok(()) };
        chromium.send("Target.closeTarget", &js!({ "targetId": id }), None).await.map(drop)
    }

    /// Closes a window's tabs and forgets everything its pages stored.
    pub async fn close_chat(self: &Arc<Self>, key: &str) -> Result<(), String> {
        let Some(cell) = self.state().asked.get(key).cloned() else { return Ok(()) };
        // One that is just being made is waited for.
        let made = cell.get_or_try_init(|| async { Err(()) }).await.cloned();
        let chromium = {
            let mut state = self.state();
            if state.asked.get(key).is_some_and(|now| Arc::ptr_eq(now, &cell)) {
                state.asked.remove(key);
            }
            state.chromium.clone()
        };
        let (Ok(window), Some(chromium)) = (made, chromium) else { return Ok(()) };
        let gone = js!({ "browserContextId": window.context });
        chromium.send("Target.disposeBrowserContext", &gone, None).await?;
        self.state().windows.retain(|kept| !Arc::ptr_eq(kept, &window));
        self.notify(key);
        Ok(())
    }

    /// Ends Chromium, and gives it a moment to clean up. Whoever needs a
    /// browser meanwhile gets a new one.
    pub async fn stop(&self) {
        let stopped = {
            // One that is just starting is waited for.
            let _one = self.launch.lock().await;
            let chromium = self.state().chromium.clone();
            chromium.inspect(Chromium::stop)
        };
        if let Some(chromium) = stopped {
            let _ = timeout(CLEANUP_WAIT, chromium.cleaned()).await;
        }
    }

    fn receive(
        self: &Arc<Self>,
        chromium: &Arc<Chromium>,
        method: &str,
        params: &Js,
        session: Option<&str>,
    ) {
        if let Some(session) = session {
            let windows = self.state().windows.clone();
            let tabs = windows.iter().flat_map(|window| window.tabs().clone());
            // Only the tab it belongs to takes it.
            let _ = tabs.into_iter().any(|tab| tab.receive(method, params, session));
            return;
        }
        let target = params.prop("targetId").js_string();
        match method {
            "Target.attachedToTarget" => {
                let info = params.prop("targetInfo");
                if text(&info, "type") == Some("page") {
                    self.attach(chromium, &info, &params.prop("sessionId").js_string());
                }
            }
            "Target.targetDestroyed" => self.remove(&target, "Browser tab was closed"),
            "Target.targetCrashed" => {
                self.remove(&target, "Browser page crashed");
                drop(chromium.send("Target.closeTarget", &js!({ "targetId": target }), None));
            }
            _ => {}
        }
    }

    fn attach(self: &Arc<Self>, chromium: &Arc<Chromium>, info: &Js, session: &str) {
        let id = info.prop("targetId").js_string();
        let close = js!({ "targetId": id });
        let context = text(info, "browserContextId");
        let window = self.state().windows.iter().find(|w| Some(&*w.context) == context).cloned();
        let Some(window) = window.filter(|window| window.tabs().len() < MOST_TABS) else {
            return drop(chromium.send("Target.closeTarget", &close, None));
        };
        let policy = Arc::clone(&window.policy);
        let changed = self.changed.clone();
        let tab = Tab::new(Arc::clone(chromium), &id, session, &window.key, policy, changed);
        window.tabs().push(Arc::clone(&tab));
        let (done, ready) = watch::channel(None);
        self.state().opening.insert(id, Opening { tab: Arc::clone(&tab), ready });
        let (chromium, started) = (Arc::clone(chromium), tab.start());
        tokio::spawn(async move {
            let started = started.await;
            // `open_tab` reports the failure for its own tab; a popup that failed just goes away.
            if started.is_err() {
                drop(chromium.send("Target.closeTarget", &close, None));
            }
            done.send_replace(Some(started));
        });
    }

    fn remove(&self, id: &str, why: &str) {
        let windows = {
            let mut state = self.state();
            state.opening.remove(id);
            state.windows.clone()
        };
        for window in windows {
            let removed = {
                let mut tabs = window.tabs();
                let at = tabs.iter().position(|tab| tab.id == id);
                at.map(|at| tabs.remove(at))
            };
            if let Some(tab) = removed {
                tab.close(why);
                self.notify(&window.key);
            }
        }
    }

    /// Forgets everything of a browser that is gone.
    fn reset(&self, chromium: &Arc<Chromium>, why: &str) {
        let windows = {
            let mut state = self.state();
            if !state.chromium.as_ref().is_some_and(|running| Arc::ptr_eq(running, chromium)) {
                return;
            }
            state.chromium = None;
            state.asked.clear();
            state.opening.clear();
            std::mem::take(&mut state.windows)
        };
        for window in windows {
            for tab in window.tabs().clone() {
                tab.close(why);
            }
            self.notify(&window.key);
        }
    }
}

async fn stop_when_idle(browser: Weak<Browser>, chromium: Weak<Chromium>) {
    loop {
        let until = {
            let (Some(browser), Some(chromium)) = (browser.upgrade(), chromium.upgrade()) else {
                return;
            };
            if chromium.gone().is_some() {
                return;
            }
            let now = Instant::now();
            let used = {
                let state = browser.state();
                if state.uses > 0 {
                    now
                } else {
                    state.used.unwrap_or(now)
                }
            };
            if used + IDLE <= now {
                return browser.stop().await;
            }
            used + IDLE
        };
        sleep_until(until).await;
    }
}
