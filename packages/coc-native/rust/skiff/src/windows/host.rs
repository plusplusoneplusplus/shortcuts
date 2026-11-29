use crate::windows::{
    cleanup::complete_cleanup,
    history::HistoryNavigation,
    protocol::{self, allowed_url, allowed_view_id, Bounds, Command},
};
use serde_json::json;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    fs::{File, OpenOptions},
    io,
    os::windows::fs::OpenOptionsExt,
    path::Path,
    rc::{Rc, Weak},
    sync::mpsc,
};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::{
    core::*,
    Win32::{
        Foundation::*,
        Graphics::Gdi::{
            GetMonitorInfoW, GetSysColorBrush, MonitorFromWindow, ScreenToClient, COLOR_WINDOW,
            MONITORINFO, MONITOR_DEFAULTTONEAREST,
        },
        System::{
            Com::{StructuredStorage::CreateStreamOnHGlobal, *},
            Threading::*,
        },
        UI::{
            HiDpi::*,
            Input::KeyboardAndMouse::{
                GetFocus, GetKeyState, SetFocus, VK_CONTROL, VK_MENU, VK_SHIFT, VK_TAB,
            },
            WindowsAndMessaging::*,
        },
    },
};

type HostResult<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Result<T> = windows::core::Result<T>;
type State = Rc<RefCell<Host>>;
#[path = "native_downloads.rs"]
mod native_downloads;
thread_local! { static WINDOWS: RefCell<HashMap<usize, Weak<View>>> = RefCell::new(HashMap::new()); }

fn wire_title(title: &str) -> String {
    title.chars().take(4096).collect()
}

struct Host {
    environment: Option<ICoreWebView2Environment>,
    views: HashMap<String, Rc<View>>,
    profile_view: Option<Rc<View>>,
    pending: Vec<Command>,
    initializing: bool,
    profile: HSTRING,
    _lock: File,
    next_popup: u64,
    downloads: native_downloads::Downloads,
}

impl Drop for Host {
    fn drop(&mut self) {
        native_downloads::cancel_all(&self.downloads);
    }
}

struct View {
    id: String,
    root_id: String,
    parent: HWND,
    window: HWND,
    controller: ICoreWebView2Controller,
    webview: ICoreWebView2,
    history: RefCell<HistoryNavigation>,
    closed: Cell<bool>,
    controller_disposed: Cell<bool>,
    closing: Cell<bool>,
    download_starting_token: Cell<Option<i64>>,
    requested: RefCell<String>,
    error: RefCell<Option<(String, String)>>,
    bounds: Cell<Option<Bounds>>,
    popup: bool,
    announced: Cell<bool>,
    host: Weak<RefCell<Host>>,
    fullscreen_window: Cell<Option<(RECT, isize)>>,
    page_zoom_percent: Cell<f64>,
    click_once_enabled: bool,
    activation_url: RefCell<Option<String>>,
    control_turn: RefCell<Option<String>>,
    control_chrome: Cell<Option<(HWND, HWND)>>,
    cdp_subscriptions: RefCell<HashMap<String, (ICoreWebView2DevToolsProtocolEventReceiver, i64)>>,
    cdp_sessions: RefCell<protocol::CdpSessions>,
    cdp_error: RefCell<Option<String>>,
    navigation_gate: Cell<bool>,
    /// The owning window enabled Ctrl+1–9 tab switching.
    tab_shortcuts: Cell<bool>,
    /// A forwarded Ctrl hold that has not been reported released yet.
    tab_modifier_held: Cell<bool>,
    gate_approvals: RefCell<protocol::NavigationApprovals>,
    /// Current document's PNG icon data URL; cleared when a new document starts.
    favicon: RefCell<Option<String>>,
    /// Superseded documents and icon requests cannot publish a late icon.
    favicon_generation: Cell<u64>,
}

impl View {
    fn capture_annotation(self: &Rc<Self>, id: u64) -> Result<()> {
        if self.popup {
            return Err(windows::core::Error::from(E_INVALIDARG));
        }
        let mut bounds = RECT::default();
        unsafe { self.controller.Bounds(&mut bounds)? };
        let width = i64::from(bounds.right) - i64::from(bounds.left);
        let height = i64::from(bounds.bottom) - i64::from(bounds.top);
        if !protocol::annotation_preview_size_allowed(width, height) {
            return Err(windows::core::Error::from(E_INVALIDARG));
        }
        let stream = unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true)? };
        let captured = stream.clone();
        let weak = Rc::downgrade(self);
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
            if weak.upgrade().is_none_or(|view| view.closed.get()) {
                protocol::failure(id, "not-found", "Browser tab closed during annotation capture.");
            } else if let Err(error) = result {
                protocol::failure(id, "invalid", error);
            } else {
                let png = unsafe { captured.Seek(0, STREAM_SEEK_SET, None) }
                    .and_then(|_| read_png_stream(&captured, protocol::MAX_ANNOTATION_PNG_BYTES));
                match png {
                    Ok(png) => match protocol::annotation_data_url(&png) {
                        Some(data_url) => {
                            protocol::emit(json!({ "id": id, "ok": true, "result": data_url }))
                        }
                        None => protocol::failure(
                            id,
                            "invalid",
                            "Annotation preview is not a bounded PNG.",
                        ),
                    },
                    Err(error) => protocol::failure(id, "invalid", error),
                }
            }
            Ok(())
        }));
        unsafe {
            self.webview.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                &stream,
                &handler,
            )
        }
    }

    fn clear_cdp_subscriptions(&self) -> Result<()> {
        let subscriptions = std::mem::take(&mut *self.cdp_subscriptions.borrow_mut());
        self.cdp_sessions.borrow_mut().clear();
        *self.cdp_error.borrow_mut() = None;
        complete_cleanup(subscriptions.values().map(|(receiver, token)| unsafe {
            receiver.remove_DevToolsProtocolEventReceived(*token)
        }))
    }

    fn cdp_failure(&self, reason: &str, message: &str) {
        if self.closed.get() || self.cdp_error.borrow().is_some() {
            return;
        }
        *self.cdp_error.borrow_mut() = Some(message.to_string());
        self.cdp_sessions.borrow_mut().clear();
        protocol::emit(
            json!({ "event": "cdp-error", "viewId": self.id, "reason": reason, "message": message }),
        );
    }

    fn cdp_subscribe(self: &Rc<Self>, method: &str, enabled: bool) -> Result<()> {
        if !protocol::CDP_EVENTS.contains(&method) || self.closed.get() {
            return Err(windows::core::Error::from(E_INVALIDARG));
        }
        if !enabled {
            let removed = self.cdp_subscriptions.borrow_mut().remove(method);
            if self.cdp_subscriptions.borrow().is_empty() {
                self.cdp_sessions.borrow_mut().clear();
                *self.cdp_error.borrow_mut() = None;
            }
            return removed.map_or(Ok(()), |(receiver, token)| unsafe {
                receiver.remove_DevToolsProtocolEventReceived(token)
            });
        }
        if self.cdp_subscriptions.borrow().contains_key(method) {
            return Ok(());
        }
        // Session dispatch and event SessionId arrived together in supported runtimes.
        self.webview.cast::<ICoreWebView2_11>()?;
        let receiver =
            unsafe { self.webview.GetDevToolsProtocolEventReceiver(&HSTRING::from(method))? };
        let weak = Rc::downgrade(self);
        let method_name = method.to_string();
        let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(
            move |_, args| {
                let (Some(view), Some(args)) = (weak.upgrade(), args) else {
                    return Ok(());
                };
                if view.closed.get()
                    || view.cdp_error.borrow().is_some()
                    || !view.cdp_subscriptions.borrow().contains_key(&method_name)
                {
                    return Ok(());
                }
                let Ok(session_args) =
                    args.cast::<ICoreWebView2DevToolsProtocolEventReceivedEventArgs2>()
                else {
                    view.cdp_failure("native-unavailable", "unsupported-runtime: frame control requires WebView2 session-qualified CDP events; selected engine unchanged.");
                    return Ok(());
                };
                let read = || unsafe {
                    let mut session = PWSTR::null();
                    session_args.SessionId(&mut session)?;
                    let session = CoTaskMemPWSTR::from(session).to_string();
                    let mut params = PWSTR::null();
                    args.ParameterObjectAsJson(&mut params)?;
                    let params = CoTaskMemPWSTR::from(params).to_string();
                    Ok::<_, windows::core::Error>((session, params))
                };
                match read() {
                    Ok((session, params)) => {
                        let event = view.cdp_sessions.borrow_mut().event(
                            &view.id,
                            &method_name,
                            &params,
                            (!session.is_empty()).then_some(session.as_str()),
                        );
                        match event {
                            Ok(Some(event)) => protocol::emit(event),
                            Ok(None) => {}
                            Err(message) => view.cdp_failure("invalid", message),
                        }
                    }
                    Err(_) => view.cdp_failure("invalid", "WebView2 could not read a CDP event."),
                }
                Ok(())
            },
        ));
        let mut token = 0;
        unsafe {
            receiver.add_DevToolsProtocolEventReceived(&handler, &mut token)?;
        }
        self.cdp_subscriptions.borrow_mut().insert(method.to_string(), (receiver, token));
        Ok(())
    }

    fn control_activity(&self, turn: Option<String>) -> Result<()> {
        if !self.popup || self.closed.get() || !protocol::allowed_control_turn(turn.as_deref()) {
            return Err(windows::core::Error::from(E_INVALIDARG));
        }
        unsafe {
            if turn.is_some() && self.control_chrome.get().is_none() {
                let label = CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    w!("STATIC"),
                    w!("AI controlling"),
                    WS_CHILD,
                    12,
                    8,
                    180,
                    24,
                    Some(self.window),
                    None,
                    None,
                    None,
                )?;
                let button = match CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    w!("BUTTON"),
                    w!("Stop"),
                    WS_CHILD | WS_TABSTOP,
                    200,
                    4,
                    72,
                    30,
                    Some(self.window),
                    Some(HMENU(std::ptr::without_provenance_mut(1))),
                    None,
                    None,
                ) {
                    Ok(button) => button,
                    Err(error) => {
                        let _ = DestroyWindow(label);
                        return Err(error);
                    }
                };
                self.control_chrome.set(Some((label, button)));
            }
            if let Some((label, button)) = self.control_chrome.get() {
                let show = if turn.is_some() { SW_SHOW } else { SW_HIDE };
                let _ = ShowWindow(label, show);
                let _ = ShowWindow(button, show);
                if turn.is_none() && GetFocus() == button {
                    self.controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)?;
                }
            }
            *self.control_turn.borrow_mut() = turn;
            self.popup_layout()
        }
    }

    unsafe fn popup_layout(&self) -> Result<()> {
        let mut rect = RECT::default();
        GetClientRect(self.window, &mut rect)?;
        let dpi = GetDpiForWindow(self.window) as i32;
        let top =
            protocol::control_content_top(rect.bottom, dpi, self.control_turn.borrow().is_some());
        if let Some((label, button)) = self.control_chrome.get() {
            let button_width = 72 * dpi / 96;
            let button_x = (rect.right - button_width - 12 * dpi / 96).max(0);
            SetWindowPos(
                label,
                None,
                12 * dpi / 96,
                8 * dpi / 96,
                (button_x - 24 * dpi / 96).max(0),
                24 * dpi / 96,
                SWP_NOZORDER | SWP_NOACTIVATE,
            )?;
            SetWindowPos(
                button,
                None,
                button_x,
                4 * dpi / 96,
                button_width,
                30 * dpi / 96,
                SWP_NOZORDER | SWP_NOACTIVATE,
            )?;
        }
        rect.top = top.min(rect.bottom);
        self.controller.SetBounds(rect)
    }

    fn popup_fullscreen(&self, fullscreen: bool) -> Result<()> {
        unsafe {
            if fullscreen && self.fullscreen_window.get().is_none() {
                let mut bounds = RECT::default();
                GetWindowRect(self.window, &mut bounds)?;
                let style = GetWindowLongPtrW(self.window, GWL_STYLE);
                let mut monitor = MONITORINFO {
                    cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                if !GetMonitorInfoW(
                    MonitorFromWindow(self.window, MONITOR_DEFAULTTONEAREST),
                    &mut monitor,
                )
                .as_bool()
                {
                    return Err(windows::core::Error::from_thread());
                }
                self.fullscreen_window.set(Some((bounds, style)));
                SetLastError(WIN32_ERROR(0));
                SetWindowLongPtrW(
                    self.window,
                    GWL_STYLE,
                    (style & !(WS_OVERLAPPEDWINDOW.0 as isize)) | WS_POPUP.0 as isize,
                );
                if GetLastError().0 != 0 {
                    return Err(windows::core::Error::from_thread());
                }
                SetWindowPos(
                    self.window,
                    None,
                    monitor.rcMonitor.left,
                    monitor.rcMonitor.top,
                    monitor.rcMonitor.right - monitor.rcMonitor.left,
                    monitor.rcMonitor.bottom - monitor.rcMonitor.top,
                    SWP_FRAMECHANGED | SWP_NOZORDER,
                )?;
            } else if !fullscreen {
                if let Some((bounds, style)) = self.fullscreen_window.take() {
                    SetLastError(WIN32_ERROR(0));
                    SetWindowLongPtrW(self.window, GWL_STYLE, style);
                    if GetLastError().0 != 0 {
                        return Err(windows::core::Error::from_thread());
                    }
                    SetWindowPos(
                        self.window,
                        None,
                        bounds.left,
                        bounds.top,
                        bounds.right - bounds.left,
                        bounds.bottom - bounds.top,
                        SWP_FRAMECHANGED | SWP_NOZORDER,
                    )?;
                }
            }
        }
        Ok(())
    }

    fn navigate(&self, action: impl FnOnce() -> Result<()>) -> Result<()> {
        self.history.borrow_mut().requested();
        let result = action();
        if result.is_err() {
            self.history.borrow_mut().invalidate();
        }
        // Publish pending navigation before acknowledging the command, even if
        // NavigationStarting has not arrived yet.
        self.push();
        result
    }

    fn snapshot(&self) -> Result<serde_json::Value> {
        let mut url = PWSTR::null();
        let mut title = PWSTR::null();
        let mut back = BOOL(0);
        let mut forward = BOOL(0);
        unsafe {
            self.webview.Source(&mut url)?;
            self.webview.DocumentTitle(&mut title)?;
            self.webview.CanGoBack(&mut back)?;
            self.webview.CanGoForward(&mut forward)?;
        }
        let url = CoTaskMemPWSTR::from(url).to_string();
        let title = wire_title(&CoTaskMemPWSTR::from(title).to_string());
        let error = self.error.borrow();
        let mut state = json!({
            "viewId": self.id, "engine": "webview2",
            "url": if error.is_some() || url.is_empty() { self.requested.borrow().clone() } else { url },
            "title": if error.is_some() { String::new() } else { title },
            "canGoBack": back.as_bool(), "canGoForward": forward.as_bool(), "loading": self.history.borrow().loading()
        });
        if let Some((code, message)) = error.as_ref() {
            state["errorCode"] = json!(code);
            state["error"] = json!(message);
        } else if let Some(favicon) = self.favicon.borrow().as_ref() {
            state["favicon"] = json!(favicon);
        }
        Ok(state)
    }

    fn push(&self) {
        if self.closed.get() {
            return;
        }
        match self.snapshot() {
            Ok(state) => {
                protocol::emit(json!({ "event": "state", "viewId": self.id, "state": state }))
            }
            Err(error) => self.fail("runtime-crashed", error.to_string()),
        }
    }

    fn clear_favicon(&self) {
        self.favicon_generation.set(self.favicon_generation.get() + 1);
        *self.favicon.borrow_mut() = None;
    }

    /// Tabs only: popups have no tab header. Runtimes without ICoreWebView2_15 keep the default icon.
    fn request_favicon(self: &Rc<Self>) -> Result<()> {
        if self.closed.get() || self.popup {
            return Ok(());
        }
        let Ok(webview) = self.webview.cast::<ICoreWebView2_15>() else {
            return Ok(());
        };
        let generation = self.favicon_generation.get() + 1;
        self.favicon_generation.set(generation);
        let mut uri = PWSTR::null();
        unsafe { webview.FaviconUri(&mut uri)? };
        if CoTaskMemPWSTR::from(uri).to_string().is_empty() {
            self.set_favicon(None);
            return Ok(());
        }
        let weak = Rc::downgrade(self);
        unsafe {
            webview.GetFavicon(
                COREWEBVIEW2_FAVICON_IMAGE_FORMAT_PNG,
                &GetFaviconCompletedHandler::create(Box::new(move |result, stream| {
                    let Some(view) = weak.upgrade() else {
                        return Ok(());
                    };
                    if view.closed.get() || view.favicon_generation.get() != generation {
                        return Ok(());
                    }
                    let icon = result
                        .ok()
                        .and(stream)
                        .and_then(|stream| read_favicon(&stream))
                        .and_then(|png| protocol::favicon_data_url(&png));
                    view.set_favicon(icon);
                    Ok(())
                })),
            )
        }
    }

    fn set_favicon(&self, icon: Option<String>) {
        if *self.favicon.borrow() != icon {
            *self.favicon.borrow_mut() = icon;
            self.push();
        }
    }

    fn push_history(&self, visit: bool) -> Result<()> {
        if self.closed.get() {
            return Ok(());
        }
        let mut url = PWSTR::null();
        let mut title = PWSTR::null();
        unsafe {
            self.webview.Source(&mut url)?;
        }
        let url = CoTaskMemPWSTR::from(url).to_string();
        unsafe {
            self.webview.DocumentTitle(&mut title)?;
        }
        let title = CoTaskMemPWSTR::from(title).to_string();
        // Popups report their own document through the owning tab, never its snapshot.
        if let Some(message) =
            protocol::history_message(&self.root_id, &self.id, &url, &title, visit)
        {
            protocol::emit(message);
        }
        Ok(())
    }

    fn fail(&self, code: &str, message: String) {
        if self.closed.get() {
            return;
        }
        self.history.borrow_mut().invalidate();
        if code == "runtime-crashed" {
            if let Some(host) = self.host.upgrade() {
                let downloads = host.borrow().downloads.clone();
                native_downloads::cancel_view(&downloads, self, true);
            }
            if let Err(error) = self.clear_cdp_subscriptions() {
                eprintln!("WebView2 CDP cleanup failed: {error}");
            }
        }
        *self.error.borrow_mut() = Some((code.to_string(), message.clone()));
        protocol::emit(json!({ "event": "state", "viewId": self.id, "state": {
            "viewId": self.id, "engine": "webview2", "url": self.requested.borrow().clone(), "title": "",
            "canGoBack": false, "canGoForward": false, "loading": false, "error": message, "errorCode": code
        }}));
        if self.popup && code == "runtime-crashed" {
            if let Err(error) = self.close() {
                eprintln!("WebView2 crashed popup cleanup failed: {error}");
            }
        } else if !self.popup {
            if let Err(error) = self.close_popups() {
                eprintln!("WebView2 crashed popup cleanup failed: {error}");
            }
        }
    }

    fn layout(&self, bounds: Option<Bounds>) -> Result<()> {
        self.bounds.set(bounds);
        unsafe {
            let visible = bounds.is_some();
            if let Some(bounds) = bounds {
                let scale = GetDpiForWindow(self.parent) as f64 / 96.0;
                let scaled = |value: i32| (value as f64 * scale.max(1.0)).round() as i32;
                let width = scaled(bounds.width).max(1);
                let height = scaled(bounds.height).max(1);
                // The screen origin is already physical; only viewport bounds need DPI scaling.
                let origin = browser_content_origin(self.parent, bounds.content_origin)?;
                position_browser_window(
                    self.window,
                    origin.x + scaled(bounds.x),
                    origin.y + scaled(bounds.y),
                    width,
                    height,
                )?;
                self.controller.SetBounds(RECT {
                    left: 0,
                    top: 0,
                    right: width,
                    bottom: height,
                })?;
                self.controller.NotifyParentWindowPositionChanged()?;
            }
            self.controller.SetIsVisible(visible)?;
            let _ = ShowWindow(self.window, if visible { SW_SHOW } else { SW_HIDE });
        }
        Ok(())
    }

    fn close_popups(&self) -> Result<()> {
        if let Some(host) = self.host.upgrade() {
            let popups: Vec<_> = host
                .borrow()
                .views
                .values()
                .filter(|view| view.popup && view.root_id == self.id)
                .cloned()
                .collect();
            return complete_cleanup(popups.iter().map(|popup| popup.close()));
        }
        Ok(())
    }

    fn close(&self) -> Result<()> {
        if self.closed.replace(true) {
            return Ok(());
        }
        self.closing.set(true);
        if let Some(host) = self.host.upgrade() {
            let mut host = host.borrow_mut();
            if host.views.get(&self.id).is_some_and(|current| std::ptr::eq(current.as_ref(), self))
            {
                host.views.remove(&self.id);
            }
        }
        let popups = if self.popup { Ok(()) } else { self.close_popups() };
        if self.popup && self.announced.replace(false) {
            protocol::emit(
                json!({ "event": "popup-closed", "viewId": self.id, "rootId": self.root_id }),
            );
        }
        WINDOWS.with(|windows| windows.borrow_mut().remove(&(self.window.0 as usize)));
        let subscriptions = self.clear_cdp_subscriptions();
        let downloads = self.host.upgrade().map(|host| host.borrow().downloads.clone());
        if let Some(downloads) = &downloads {
            native_downloads::cancel_view(downloads, self, true);
        }
        let download_subscription = unsafe {
            self.download_starting_token.take().map_or(Ok(()), |token| {
                self.webview.cast::<ICoreWebView2_4>()?.remove_DownloadStarting(token)
            })
        };
        self.closing.set(false);
        if downloads.as_ref().is_some_and(|downloads| native_downloads::retains(downloads, self)) {
            // Approved transfers outlive their UI tab. Detach the hidden host HWND so an
            // Electron parent-window shutdown cannot destroy the retained controller.
            let hidden = unsafe {
                (|| {
                    self.controller.SetIsVisible(false)?;
                    let _ = ShowWindow(self.window, SW_HIDE);
                    SetLastError(WIN32_ERROR(0));
                    let previous_style =
                        SetWindowLongPtrW(self.window, GWL_STYLE, WS_POPUP.0 as isize);
                    if previous_style == 0 && GetLastError().0 != 0 {
                        return Err(windows::core::Error::from_thread());
                    }
                    SetLastError(WIN32_ERROR(0));
                    let reparented = SetParent(self.window, None);
                    // A top-level/owned HWND can have a null previous parent on success.
                    if reparented.is_err() && GetLastError().0 != 0 {
                        return reparented.map(|_| ());
                    }
                    if GetWindowLongPtrW(self.window, GWL_HWNDPARENT) != 0 {
                        SetLastError(WIN32_ERROR(0));
                        let previous_owner = SetWindowLongPtrW(self.window, GWL_HWNDPARENT, 0);
                        if previous_owner == 0 && GetLastError().0 != 0 {
                            return Err(windows::core::Error::from_thread());
                        }
                    }
                    Ok(())
                })()
            };
            if hidden.is_ok() {
                return complete_cleanup([popups, subscriptions, download_subscription, hidden]);
            }
            native_downloads::cancel_view(downloads.as_ref().unwrap(), self, false);
            return complete_cleanup([
                popups,
                subscriptions,
                download_subscription,
                hidden,
                self.dispose_controller(),
            ]);
        }
        complete_cleanup([popups, subscriptions, download_subscription, self.dispose_controller()])
    }

    fn dispose_controller(&self) -> Result<()> {
        if self.controller_disposed.replace(true) {
            return Ok(());
        }
        unsafe {
            let controller = self.controller.Close();
            let window = if IsWindow(Some(self.window)).as_bool() {
                DestroyWindow(self.window)
            } else {
                Ok(())
            };
            complete_cleanup([controller, window])
        }
    }
}

/// Reads at most one byte past the limit so oversized icons are rejected, not truncated.
fn read_favicon(stream: &IStream) -> Option<Vec<u8>> {
    read_png_stream(stream, protocol::MAX_FAVICON_BYTES).ok()
}

fn read_png_stream(stream: &IStream, limit: usize) -> Result<Vec<u8>> {
    let mut png = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        let mut read = 0u32;
        let length = buffer.len().min(limit - png.len() + 1);
        let status =
            unsafe { stream.Read(buffer.as_mut_ptr().cast(), length as u32, Some(&mut read)) };
        status.ok()?;
        if read == 0 {
            return Ok(png);
        }
        png.extend_from_slice(&buffer[..read as usize]);
        if png.len() > limit {
            return Err(windows::core::Error::from(E_INVALIDARG));
        }
    }
}

unsafe fn browser_content_origin(parent: HWND, origin: protocol::Point) -> Result<POINT> {
    let mut point = POINT { x: origin.x, y: origin.y };
    ScreenToClient(parent, &mut point).ok()?;
    Ok(point)
}

unsafe fn position_browser_window(
    window: HWND,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<()> {
    // Electron's renderer is a sibling HWND and otherwise covers the native view.
    SetWindowPos(window, Some(HWND_TOP), x, y, width, height, SWP_NOACTIVATE)
}

impl Drop for View {
    fn drop(&mut self) {
        if let Err(error) = self.close() {
            eprintln!("WebView2 controller cleanup failed: {error}");
        }
    }
}

#[cfg(test)]
mod layout_tests {
    use super::*;
    use windows::Win32::Graphics::Gdi::ClientToScreen;

    #[test]
    fn navigation_state_titles_are_bounded_without_splitting_unicode() {
        assert_eq!(wire_title("Fixture"), "Fixture");
        assert_eq!(wire_title(""), "");
        let title = "\u{1f980}".repeat(5000);
        let bounded = wire_title(&title);
        assert_eq!(bounded.chars().count(), 4096);
        assert_eq!(bounded.len(), 16384);
        assert_eq!(bounded, "\u{1f980}".repeat(4096));
    }

    struct TestWindow(HWND);

    impl TestWindow {
        unsafe fn new(parent: Option<HWND>, width: i32, height: i32) -> Self {
            Self(
                CreateWindowExW(
                    Default::default(),
                    w!("STATIC"),
                    w!(""),
                    if parent.is_some() { WS_CHILD } else { WS_POPUP },
                    0,
                    0,
                    width,
                    height,
                    parent,
                    None,
                    None,
                    None,
                )
                .unwrap(),
            )
        }
    }

    impl Drop for TestWindow {
        fn drop(&mut self) {
            unsafe { DestroyWindow(self.0).unwrap() };
        }
    }

    #[test]
    fn browser_origin_tracks_renderer_offsets_without_scaling_screen_coordinates() {
        unsafe {
            let parent = TestWindow::new(None, 640, 480);
            let browser = TestWindow::new(Some(parent.0), 1, 1);
            for (left, top) in [(0, 26), (15, 52), (0, 0)] {
                let mut screen_origin = POINT { x: left, y: top };
                ClientToScreen(parent.0, &mut screen_origin).ok().unwrap();
                let origin = browser_content_origin(
                    parent.0,
                    protocol::Point { x: screen_origin.x, y: screen_origin.y },
                )
                .unwrap();
                assert_eq!((origin.x, origin.y), (left, top));
                position_browser_window(browser.0, origin.x + 10, origin.y + 111, 300, 200)
                    .unwrap();
                let mut rect = RECT::default();
                GetWindowRect(browser.0, &mut rect).unwrap();
                assert_eq!((rect.left, rect.top), (screen_origin.x + 10, screen_origin.y + 111));
            }
        }
    }

    #[test]
    fn browser_layout_raises_above_renderer_without_activating_or_unhiding() {
        unsafe {
            let parent = TestWindow::new(None, 640, 480);
            let browser = TestWindow::new(Some(parent.0), 1, 1);
            let renderer = TestWindow::new(Some(parent.0), 640, 480);
            SetWindowPos(
                renderer.0,
                Some(HWND_TOP),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            )
            .unwrap();
            assert_eq!(GetWindow(parent.0, GW_CHILD).unwrap(), renderer.0);
            let active = GetForegroundWindow();

            position_browser_window(browser.0, 50, 60, 300, 200).unwrap();
            assert_eq!(GetWindow(parent.0, GW_CHILD).unwrap(), browser.0);
            assert_eq!(GetForegroundWindow(), active);
            assert_eq!(GetWindowLongPtrW(browser.0, GWL_STYLE) & WS_VISIBLE.0 as isize, 0);
            let mut rect = RECT::default();
            GetClientRect(browser.0, &mut rect).unwrap();
            assert_eq!((rect.right, rect.bottom), (300, 200));

            // Restoring a tab repairs stacking after Electron raises its surface.
            SetWindowPos(
                renderer.0,
                Some(HWND_TOP),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            )
            .unwrap();
            position_browser_window(browser.0, 50, 60, 400, 250).unwrap();
            assert_eq!(GetWindow(parent.0, GW_CHILD).unwrap(), browser.0);
            assert_eq!(GetForegroundWindow(), active);
        }
    }
}

fn runtime_available() -> bool {
    let mut version = PWSTR::null();
    let result = unsafe { GetAvailableCoreWebView2BrowserVersionString(None, &mut version) };
    let version = CoTaskMemPWSTR::from(version);
    result.is_ok() && !version.to_string().is_empty()
}

pub fn run() -> HostResult<()> {
    if std::env::args().any(|arg| arg == "--check") {
        protocol::emit(if runtime_available() {
            json!({ "available": true })
        } else {
            json!({ "available": false, "reason": "missing-runtime", "message": "Install the Microsoft Edge WebView2 Runtime, then retry. No runtime is installed automatically." })
        });
        return Ok(());
    }
    if !runtime_available() {
        protocol::failure(
            0,
            "missing-runtime",
            "Install the Microsoft Edge WebView2 Runtime, then retry.",
        );
        return Ok(());
    }
    let profile = std::env::args().nth(1).ok_or("Missing profile directory")?;
    std::fs::create_dir_all(&profile)?;
    // A Windows share-mode lock is released by the OS even after a host crash.
    let lock = match OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .share_mode(0)
        .open(Path::new(&profile).join(".skiff-profile-lock"))
    {
        Ok(lock) => lock,
        Err(error) => {
            protocol::failure(0, "profile-locked", format!("Close the other desktop process using this browser profile, then retry: {error}"));
            return Ok(());
        }
    };
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)?;
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let class = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            lpszClassName: w!("SkiffBrowserHost"),
            hbrBackground: GetSysColorBrush(COLOR_WINDOW),
            ..Default::default()
        };
        if RegisterClassW(&class) == 0 {
            return Err(windows::core::Error::from_thread().into());
        }
    }
    let state = Rc::new(RefCell::new(Host {
        environment: None,
        views: HashMap::new(),
        profile_view: None,
        pending: Vec::new(),
        initializing: false,
        profile: HSTRING::from(profile),
        _lock: lock,
        next_popup: 0,
        downloads: Rc::new(RefCell::new(HashMap::new())),
    }));
    let thread_id = unsafe { GetCurrentThreadId() };
    let mut msg = MSG::default();
    unsafe {
        let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
    }
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            match protocol::read_command(&mut input) {
                Ok(Some(Ok(command))) => {
                    if tx.send(command).is_err() {
                        break;
                    }
                    unsafe {
                        if PostThreadMessageW(thread_id, WM_APP, WPARAM(0), LPARAM(0)).is_err() {
                            break;
                        }
                    }
                }
                Ok(Some(Err(message))) => protocol::failure(0, "invalid", message),
                Ok(None) => break,
                Err(error) => {
                    eprintln!("Browser command input failed: {error}");
                    break;
                }
            }
        }
        unsafe {
            let _ = PostThreadMessageW(thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
        }
    });
    let timer = unsafe { SetTimer(None, 0, 1000, None) };
    if timer == 0 {
        return Err(windows::core::Error::from_thread().into());
    }
    protocol::emit(json!({ "event": "ready" }));
    let mut pump_error = None;
    loop {
        if protocol::output_failed() {
            pump_error = Some(windows::core::Error::from(E_FAIL));
            break;
        }
        let result = unsafe { GetMessageW(&mut msg, None, 0, 0) }.0;
        if result == -1 {
            pump_error = Some(windows::core::Error::from_thread());
            break;
        }
        if result == 0 {
            break;
        }
        if msg.message == WM_TIMER && msg.wParam.0 == timer {
            let downloads = state.borrow().downloads.clone();
            native_downloads::tick(&downloads);
        } else if msg.message == WM_APP {
            while let Ok(command) = rx.try_recv() {
                dispatch(&state, command);
            }
        } else {
            if msg.message == WM_KEYDOWN && msg.wParam.0 == VK_TAB.0 as usize {
                let view = state
                    .borrow()
                    .views
                    .values()
                    .find(|view| {
                        view.control_turn.borrow().is_some()
                            && view
                                .control_chrome
                                .get()
                                .is_some_and(|(_, button)| button == msg.hwnd)
                    })
                    .cloned();
                if let Some(view) = view {
                    let reason = if unsafe { GetKeyState(VK_SHIFT.0 as i32) } < 0 {
                        COREWEBVIEW2_MOVE_FOCUS_REASON_PREVIOUS
                    } else {
                        COREWEBVIEW2_MOVE_FOCUS_REASON_NEXT
                    };
                    if let Err(error) = unsafe { view.controller.MoveFocus(reason) } {
                        view.fail("runtime-crashed", error.to_string());
                    }
                    continue;
                }
            }
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }
    unsafe {
        let _ = KillTimer(None, timer);
    }
    let downloads = state.borrow().downloads.clone();
    native_downloads::cancel_all(&downloads);
    let views = std::mem::take(&mut state.borrow_mut().views);
    let views_cleanup = complete_cleanup(views.values().map(|view| view.close()));
    drop(views);
    let profile_view = state.borrow_mut().profile_view.take();
    let profile_cleanup = profile_view.map_or(Ok(()), |view| view.close());
    state.borrow_mut().environment = None;
    unsafe {
        CoUninitialize();
    }
    complete_cleanup([views_cleanup, profile_cleanup])?;
    if let Some(error) = pump_error {
        return Err(error.into());
    }
    Ok(())
}

fn dispatch(state: &State, command: Command) {
    if command.op == "download-decide" || command.op == "download-action" {
        let downloads = state.borrow().downloads.clone();
        match native_downloads::command(&downloads, &command) {
            Ok(()) => protocol::success(command.id),
            Err(_) => protocol::failure(
                command.id,
                "invalid",
                "The native download command was rejected.",
            ),
        }
        return;
    }
    if command.op == "quit" {
        protocol::success(command.id);
        unsafe {
            PostQuitMessage(0);
        }
        return;
    }
    if command.op == "open" || command.op == "clear" || command.op == "import-profile-cookies" {
        if command.op == "clear" {
            let downloads = state.borrow().downloads.clone();
            native_downloads::cancel_all(&downloads);
        }
        if command.op == "open"
            && (!command.url.as_deref().is_some_and(|url| allowed_url(url, false))
                || command.view_id.as_ref().is_none_or(|id| !allowed_view_id(id)))
        {
            protocol::failure(
                command.id,
                "invalid",
                "A browser view id and HTTP(S) URL are required.",
            );
            return;
        }
        if state.borrow().environment.is_some() {
            start_controller(state, command, None);
        } else {
            state.borrow_mut().pending.push(command);
            if !state.borrow().initializing {
                start_environment(state);
            }
        }
        return;
    }
    let view = command.view_id.as_ref().and_then(|id| state.borrow().views.get(id).cloned());
    if command.op == "close" {
        let id = command.view_id.as_deref().unwrap_or_default();
        // Cancel queued startup without creating a late native controller.
        let mut host = state.borrow_mut();
        let pending = std::mem::take(&mut host.pending);
        for pending in pending {
            if pending.view_id.as_deref() == Some(id) {
                protocol::failure(pending.id, "not-found", "Browser tab closed during startup.");
            } else {
                host.pending.push(pending);
            }
        }
        let removed: Vec<_> = host
            .views
            .values()
            .filter(|view| view.id == id || view.root_id == id)
            .cloned()
            .collect();
        for view in &removed {
            host.views.remove(&view.id);
        }
        drop(host);
        if let Err(error) = complete_cleanup(removed.iter().map(|view| view.close())) {
            protocol::failure(command.id, "runtime-crashed", error);
            return;
        }
        protocol::success(command.id);
        return;
    }
    let Some(view) = view else {
        protocol::failure(command.id, "not-found", "Browser view not found.");
        return;
    };
    if view.closed.get() {
        protocol::failure(command.id, "not-found", "Browser view is closed.");
        return;
    }
    if (command.op == "cdp"
        || command.op == "capture-annotation"
        || command.op == "cdp-subscribe" && command.enabled == Some(true))
        && view.error.borrow().as_ref().is_some_and(|(code, _)| code == "runtime-crashed")
    {
        protocol::failure(command.id, "runtime-crashed", "Browser page crashed.");
        return;
    }
    if command.op == "capture-annotation" {
        if command.session_id.is_some() {
            protocol::failure(command.id, "invalid", "Annotation capture requires a root tab.");
        } else if let Err(error) = view.capture_annotation(command.id) {
            protocol::failure(command.id, "invalid", error);
        }
        return;
    }
    if command.op == "cdp-subscribe" {
        let (Some(method), Some(enabled)) = (command.method.as_deref(), command.enabled) else {
            protocol::failure(
                command.id,
                "invalid",
                "CDP subscription requires an allowlisted event and enabled flag.",
            );
            return;
        };
        if !protocol::CDP_EVENTS.contains(&method) || command.session_id.is_some() {
            protocol::failure(
                command.id,
                "invalid",
                "CDP subscription requires an allowlisted root event.",
            );
            return;
        }
        if enabled && view.webview.cast::<ICoreWebView2_11>().is_err() {
            protocol::failure(command.id, "native-unavailable", "unsupported-runtime: frame control requires WebView2 session-qualified CDP; selected engine unchanged.");
            return;
        }
        match view.cdp_subscribe(method, enabled) {
            Ok(()) => protocol::success(command.id),
            Err(error) => protocol::failure(command.id, "native-unavailable", format!("unsupported-runtime: frame control requires WebView2 CDP events; selected engine unchanged ({error}).")),
        }
        return;
    }
    if command.op == "cdp" {
        let Some((method, params)) = protocol::cdp_arguments(&command) else {
            protocol::failure(
                command.id,
                "invalid",
                "CDP requires Domain.command and object params.",
            );
            return;
        };
        if let Some(message) = view.cdp_error.borrow().as_ref() {
            protocol::failure(command.id, "invalid", message);
            return;
        }
        if command.session_id.as_deref().is_some_and(|id| !view.cdp_sessions.borrow().contains(id))
        {
            protocol::failure(
                command.id,
                "invalid",
                "Browser frame session does not belong to this view.",
            );
            return;
        }
        let id = command.id;
        let weak = Rc::downgrade(&view);
        let session_id = command.session_id.clone();
        let handler =
            CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |result, json| {
                if weak.upgrade().is_none_or(|view| {
                    view.closed.get()
                        || session_id
                            .as_deref()
                            .is_some_and(|id| !view.cdp_sessions.borrow().contains(id))
                }) {
                    protocol::failure(
                        id,
                        "not-found",
                        "Browser tab or frame session closed during CDP command.",
                    );
                } else if let Err(error) = result {
                    protocol::failure(id, "invalid", error);
                } else {
                    match protocol::cdp_response(id, &json) {
                        Ok(response) => protocol::emit(response),
                        Err(error) => protocol::failure(id, "invalid", error),
                    }
                }
                Ok(())
            }));
        let result = unsafe {
            if let Some(session) = command.session_id.as_deref() {
                match view.webview.cast::<ICoreWebView2_11>() {
                    Ok(webview) => webview.CallDevToolsProtocolMethodForSession(
                        &HSTRING::from(session),
                        &HSTRING::from(method),
                        &HSTRING::from(params),
                        &handler,
                    ),
                    Err(_) => {
                        protocol::failure(id, "native-unavailable", "unsupported-runtime: frame control requires WebView2 session-qualified CDP; selected engine unchanged.");
                        return;
                    }
                }
            } else {
                view.webview.CallDevToolsProtocolMethod(
                    &HSTRING::from(method),
                    &HSTRING::from(params),
                    &handler,
                )
            }
        };
        if let Err(error) = result {
            protocol::failure(id, "invalid", error);
        }
        return;
    }
    if command.op == "import-cookies" {
        let result = import_cookies(&view, command.cookies.as_deref().unwrap_or_default());
        match result {
            Ok(()) => protocol::success(command.id),
            Err(_) => protocol::failure(
                command.id,
                "invalid",
                "Cookie import failed. Some cookies may have been added.",
            ),
        }
        return;
    }
    let result = unsafe {
        match command.op.as_str() {
            "control-activity" => view.control_activity(command.turn_id),
            "navigation-gate" => match command.navigation_gate {
                Some(enabled) if !view.closed.get() => {
                    view.navigation_gate.set(enabled);
                    if !enabled {
                        view.gate_approvals.borrow_mut().clear();
                    }
                    Ok(())
                }
                _ => Err(windows::core::Error::from(E_INVALIDARG)),
            },
            "tab-shortcuts" => match command.tab_shortcuts {
                Some(enabled) if !view.closed.get() => {
                    view.tab_shortcuts.set(enabled);
                    if !enabled && view.tab_modifier_held.replace(false) {
                        protocol::emit(
                            json!({ "event": "tab-modifier", "viewId": view.id, "held": false }),
                        );
                    }
                    Ok(())
                }
                _ => Err(windows::core::Error::from(E_INVALIDARG)),
            },
            "page-zoom" => {
                if let Some(percent) = command
                    .page_zoom_percent
                    .filter(|percent| protocol::allowed_page_zoom(*percent))
                {
                    view.controller
                        .SetZoomFactor(percent / 100.0)
                        .map(|_| view.page_zoom_percent.set(percent))
                } else {
                    Err(windows::core::Error::from(E_INVALIDARG))
                }
            }
            "navigate" => {
                if let Some(url) = command.url.filter(|url| allowed_url(url, false)) {
                    if command.approved == Some(true) && view.navigation_gate.get() {
                        if let Err(error) = view.gate_approvals.borrow_mut().allow(&url) {
                            protocol::failure(command.id, "invalid", error);
                            return;
                        }
                    }
                    *view.requested.borrow_mut() = url.clone();
                    *view.error.borrow_mut() = None;
                    view.navigate(|| view.webview.Navigate(&HSTRING::from(url)))
                } else {
                    Err(windows::core::Error::from(E_INVALIDARG))
                }
            }
            "nav" => match command.action.as_deref() {
                Some("back") => {
                    let mut available = BOOL(0);
                    view.webview.CanGoBack(&mut available).and_then(|_| {
                        if available.as_bool() {
                            view.navigate(|| view.webview.GoBack())
                        } else {
                            Ok(())
                        }
                    })
                }
                Some("forward") => {
                    let mut available = BOOL(0);
                    view.webview.CanGoForward(&mut available).and_then(|_| {
                        if available.as_bool() {
                            view.navigate(|| view.webview.GoForward())
                        } else {
                            Ok(())
                        }
                    })
                }
                Some("stop") => {
                    view.history.borrow_mut().stop();
                    let result = view.webview.Stop();
                    view.push();
                    result
                }
                Some("reload") => {
                    if view.error.borrow().is_some() {
                        view.navigate(|| {
                            view.webview.Navigate(&HSTRING::from(view.requested.borrow().as_str()))
                        })
                    } else {
                        view.navigate(|| view.webview.Reload())
                    }
                }
                _ => Err(windows::core::Error::from(E_INVALIDARG)),
            },
            "bounds" => {
                view.layout(command.bounds.filter(|bounds| bounds.width > 0 && bounds.height > 0))
            }
            "focus" => {
                if view.popup {
                    let _ = ShowWindow(view.window, SW_RESTORE);
                    let _ = SetForegroundWindow(view.window);
                }
                view.controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
            }
            "focus-host" => SetFocus(Some(view.parent)).map(|_| ()),
            _ => Err(windows::core::Error::from(E_INVALIDARG)),
        }
    };
    match result {
        Ok(()) => protocol::success(command.id),
        Err(error) => {
            view.fail("runtime-crashed", error.to_string());
            protocol::failure(command.id, "runtime-crashed", error);
        }
    }
}

fn import_cookies(view: &View, cookies: &[protocol::ImportCookie]) -> Result<()> {
    if cookies.is_empty() || cookies.len() > 200 {
        return Err(windows::core::Error::from(E_INVALIDARG));
    }
    unsafe {
        let manager = view.webview.cast::<ICoreWebView2_2>()?.CookieManager()?;
        // Prepare the whole batch before modifying the shared profile.
        let mut prepared = Vec::with_capacity(cookies.len());
        for item in cookies {
            let url =
                url::Url::parse(&item.url).map_err(|_| windows::core::Error::from(E_INVALIDARG))?;
            let domain = item
                .domain
                .as_deref()
                .or_else(|| url.host_str())
                .ok_or_else(|| windows::core::Error::from(E_INVALIDARG))?;
            let cookie = manager.CreateCookie(
                &HSTRING::from(&item.name),
                &HSTRING::from(&item.value),
                &HSTRING::from(domain),
                &HSTRING::from(&item.path),
            )?;
            cookie.SetIsSecure(item.secure)?;
            cookie.SetIsHttpOnly(item.http_only)?;
            cookie.SetSameSite(match item.same_site {
                protocol::SameSite::Lax => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_LAX,
                protocol::SameSite::Strict => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT,
                protocol::SameSite::None => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE,
            })?;
            if let Some(expiry) = item.expiration_date {
                cookie.SetExpires(expiry)?;
            }
            prepared.push(cookie);
        }
        for cookie in prepared {
            manager.AddOrUpdateCookie(&cookie)?;
        }
    }
    Ok(())
}

fn browser_environment_options() -> ICoreWebView2EnvironmentOptions {
    let options = CoreWebView2EnvironmentOptions::default();
    unsafe {
        options.set_allow_single_sign_on_using_os_primary_account(true);
    }
    options.into()
}

#[cfg(test)]
mod sso_tests {
    use super::*;

    #[test]
    fn windows_account_sso_is_enabled_by_default() {
        let options = browser_environment_options();
        let mut enabled = BOOL(0);
        unsafe { options.AllowSingleSignOnUsingOSPrimaryAccount(&mut enabled).unwrap() };
        assert!(enabled.as_bool());
    }
}

fn start_environment(state: &State) {
    state.borrow_mut().initializing = true;
    let profile = state.borrow().profile.clone();
    let options = browser_environment_options();
    let callback_state = state.clone();
    let result = unsafe {
        CreateCoreWebView2EnvironmentWithOptions(
            None,
            &profile,
            &options,
            &CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
                move |result, environment| {
                    callback_state.borrow_mut().initializing = false;
                    let pending = std::mem::take(&mut callback_state.borrow_mut().pending);
                    match result.and_then(|_| {
                        environment.ok_or_else(|| windows::core::Error::from(E_POINTER))
                    }) {
                        Ok(environment) => {
                            callback_state.borrow_mut().environment = Some(environment);
                            for command in pending {
                                start_controller(&callback_state, command, None);
                            }
                        }
                        Err(error) => {
                            for command in pending {
                                protocol::failure(command.id, "startup-failed", &error);
                            }
                        }
                    }
                    Ok(())
                },
            )),
        )
    };
    if let Err(error) = result {
        state.borrow_mut().initializing = false;
        for command in std::mem::take(&mut state.borrow_mut().pending) {
            protocol::failure(command.id, "startup-failed", &error);
        }
    }
}

type PopupRequest = (ICoreWebView2NewWindowRequestedEventArgs, ICoreWebView2Deferral, Rc<View>);

fn startup_failure(
    state: &State,
    popup: &Option<PopupRequest>,
    id: u64,
    reason: &str,
    message: impl std::fmt::Display,
) {
    if let Some((_, deferral, opener)) = popup {
        if state.borrow().views.get(&opener.id).is_some_and(|view| Rc::ptr_eq(view, opener)) {
            opener.fail("startup-failed", format!("Could not open the sign-in popup: {message}"));
        }
        if let Err(error) = unsafe { deferral.Complete() } {
            eprintln!("WebView2 popup deferral cleanup failed: {error}");
        }
    } else {
        protocol::failure(id, reason, message);
    }
}

fn start_controller(state: &State, command: Command, popup: Option<PopupRequest>) {
    let id = command.view_id.clone().unwrap_or_else(|| format!("clear-{}", command.id));
    let parent = command
        .parent
        .as_ref()
        .and_then(|value| value.parse::<usize>().ok())
        .map(|value| HWND(value as *mut _));
    if command.op != "clear"
        && command.op != "import-profile-cookies"
        && parent.is_none_or(|parent| !unsafe { IsWindow(Some(parent)) }.as_bool())
    {
        startup_failure(state, &popup, command.id, "no-window", "Desktop window is closed.");
        return;
    }
    let parent = parent.unwrap_or_default();
    let is_popup = popup.is_some();
    let style = if is_popup {
        WS_OVERLAPPEDWINDOW
    } else if parent.0.is_null() {
        WS_POPUP
    } else {
        WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN
    };
    let mut frame = RECT { left: 0, top: 0, right: 480, bottom: 560 };
    if let Some((args, _, _)) = popup.as_ref() {
        let geometry = unsafe { popup_geometry(parent, args) };
        match geometry {
            Ok(bounds) => frame = bounds,
            Err(error) => {
                startup_failure(state, &popup, command.id, "startup-failed", error);
                return;
            }
        }
    }
    let window = match unsafe {
        CreateWindowExW(
            Default::default(),
            w!("SkiffBrowserHost"),
            w!("Browser"),
            style,
            frame.left,
            frame.top,
            frame.right - frame.left,
            frame.bottom - frame.top,
            if parent.0.is_null() { None } else { Some(parent) },
            None,
            None,
            None,
        )
    } {
        Ok(window) => window,
        Err(error) => {
            startup_failure(state, &popup, command.id, "startup-failed", error);
            return;
        }
    };
    let environment = state.borrow().environment.clone().unwrap();
    let callback_state = state.clone();
    let immediate_popup = popup.clone();
    let response_id = command.id;
    let result = unsafe {
        environment.CreateCoreWebView2Controller(
            window,
            &CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
                move |result, controller| {
                    let result = result.and_then(|_| {
                        controller.ok_or_else(|| windows::core::Error::from(E_POINTER))
                    });
                    let result = result.and_then(|controller| {
                        let webview = controller.CoreWebView2()?;
                        let root_id = popup
                            .as_ref()
                            .map(|(_, _, opener)| opener.root_id.clone())
                            .unwrap_or_else(|| id.clone());
                        let view = Rc::new(View {
                            id: id.clone(),
                            root_id,
                            parent,
                            window,
                            controller,
                            webview,
                            history: RefCell::new(HistoryNavigation::default()),
                            closed: Cell::new(false),
                            controller_disposed: Cell::new(false),
                            closing: Cell::new(false),
                            download_starting_token: Cell::new(None),
                            requested: RefCell::new(command.url.clone().unwrap_or_default()),
                            error: RefCell::new(None),
                            bounds: Cell::new(None),
                            popup: is_popup,
                            announced: Cell::new(false),
                            host: Rc::downgrade(&callback_state),
                            fullscreen_window: Cell::new(None),
                            page_zoom_percent: Cell::new(
                                command.page_zoom_percent.unwrap_or(100.0),
                            ),
                            click_once_enabled: command.click_once_enabled == Some(true),
                            activation_url: RefCell::new(None),
                            control_turn: RefCell::new(None),
                            control_chrome: Cell::new(None),
                            cdp_subscriptions: RefCell::new(HashMap::new()),
                            cdp_sessions: RefCell::new(protocol::CdpSessions::default()),
                            cdp_error: RefCell::new(None),
                            navigation_gate: Cell::new(command.navigation_gate == Some(true)),
                            tab_shortcuts: Cell::new(command.tab_shortcuts == Some(true)),
                            tab_modifier_held: Cell::new(false),
                            gate_approvals: RefCell::new(protocol::NavigationApprovals::default()),
                            favicon: RefCell::new(None),
                            favicon_generation: Cell::new(0),
                        });
                        view.controller.SetIsVisible(false)?;
                        view.webview.Settings()?.SetIsWebMessageEnabled(false)?;
                        view.webview.Settings()?.SetAreDevToolsEnabled(false)?;
                        let percent = view.page_zoom_percent.get();
                        if !protocol::allowed_page_zoom(percent) {
                            return Err(windows::core::Error::from(E_INVALIDARG));
                        }
                        view.controller.SetZoomFactor(percent / 100.0)?;
                        if !is_popup {
                            view.webview.Settings()?.SetIsZoomControlEnabled(false)?;
                            view.webview
                                .Settings()?
                                .cast::<ICoreWebView2Settings5>()?
                                .SetIsPinchZoomEnabled(false)?;
                        }
                        if command.op == "import-profile-cookies" {
                            let imported = import_cookies(
                                &view,
                                command.cookies.as_deref().unwrap_or_default(),
                            );
                            // Keep a controller alive until a replacement can retain session cookies.
                            let cleanup = if imported.is_ok() {
                                let previous =
                                    callback_state.borrow_mut().profile_view.replace(view);
                                previous.map_or(Ok(()), |view| view.close())
                            } else {
                                view.close()
                            };
                            if imported.is_ok() && cleanup.is_ok() {
                                protocol::success(response_id);
                            } else {
                                protocol::failure(
                                    response_id,
                                    "invalid",
                                    "Cookie import failed. Some cookies may have been added.",
                                );
                            }
                            return Ok(());
                        }
                        let profile_view = callback_state.borrow_mut().profile_view.take();
                        if let Some(profile_view) = profile_view {
                            profile_view.close()?;
                        }
                        if command.op == "clear" {
                            clear_profile(view, response_id)?;
                            return Ok(());
                        }
                        if popup.as_ref().is_some_and(|(_, _, opener)| {
                            opener
                                .error
                                .borrow()
                                .as_ref()
                                .is_some_and(|(code, _)| code == "runtime-crashed")
                                || !callback_state
                                    .borrow()
                                    .views
                                    .get(&opener.id)
                                    .is_some_and(|current| Rc::ptr_eq(current, opener))
                        }) {
                            view.close()?;
                            return Err(windows::core::Error::from(E_ABORT));
                        }
                        // Both root and popup views have an initial document pending.
                        view.history.borrow_mut().requested();
                        wire_view(&view, &callback_state)?;
                        WINDOWS.with(|windows| {
                            windows.borrow_mut().insert(window.0 as usize, Rc::downgrade(&view))
                        });
                        let previous = callback_state.borrow_mut().views.remove(&id);
                        if let Some(previous) = previous {
                            previous.close()?;
                        }
                        callback_state.borrow_mut().views.insert(id.clone(), view.clone());
                        if let Some((args, deferral, _)) = popup.as_ref() {
                            let _ = ShowWindow(window, SW_SHOW);
                            let mut client = RECT::default();
                            GetClientRect(window, &mut client)?;
                            view.controller.SetBounds(client)?;
                            view.controller.SetIsVisible(true)?;
                            view.controller
                                .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)?;
                            args.SetNewWindow(&view.webview)?;
                            args.SetHandled(true)?;
                            view.announced.set(true);
                            protocol::emit(json!({ "event": "popup-opened", "viewId": view.id,
                                "rootId": view.root_id, "url": view.requested.borrow().clone() }));
                            protocol::emit(
                                json!({ "event": "control-focused", "viewId": view.id }),
                            );
                            deferral.Complete()?;
                            view.push();
                        } else {
                            view.navigate(|| {
                                view.webview.Navigate(&HSTRING::from(
                                    command.url.as_deref().unwrap_or_default(),
                                ))
                            })?;
                            protocol::success(response_id);
                        }
                        Ok(())
                    });
                    if let Err(error) = result {
                        let partial = callback_state.borrow_mut().views.remove(&id);
                        if let Some(partial) = partial {
                            if let Err(cleanup) = partial.close() {
                                eprintln!("WebView2 partial startup cleanup failed: {cleanup}");
                            }
                        }
                        if IsWindow(Some(window)).as_bool() {
                            let _ = DestroyWindow(window);
                        }
                        startup_failure(
                            &callback_state,
                            &popup,
                            response_id,
                            "startup-failed",
                            error,
                        );
                    }
                    Ok(())
                },
            )),
        )
    };
    if let Err(error) = result {
        unsafe {
            let _ = DestroyWindow(window);
        }
        startup_failure(state, &immediate_popup, response_id, "startup-failed", error);
    }
}

unsafe fn popup_geometry(
    parent: HWND,
    args: &ICoreWebView2NewWindowRequestedEventArgs,
) -> Result<RECT> {
    let features = args.WindowFeatures()?;
    let mut has_size = BOOL(0);
    let mut has_position = BOOL(0);
    features.HasSize(&mut has_size)?;
    features.HasPosition(&mut has_position)?;
    let scale = (GetDpiForWindow(parent) as f64 / 96.0).max(1.0);
    let scaled = |value: u32| (value.min(8192) as f64 * scale).round() as i32;
    let (mut width, mut height) = (480, 560);
    if has_size.as_bool() {
        let (mut requested_width, mut requested_height) = (0, 0);
        features.Width(&mut requested_width)?;
        features.Height(&mut requested_height)?;
        if requested_width > 0 {
            width = scaled(requested_width).max(100);
        }
        if requested_height > 0 {
            height = scaled(requested_height).max(100);
        }
    }
    let mut owner = RECT::default();
    GetWindowRect(parent, &mut owner)?;
    let (mut left, mut top) = (
        owner.left + (owner.right - owner.left - width) / 2,
        owner.top + (owner.bottom - owner.top - height) / 2,
    );
    if has_position.as_bool() {
        let (mut requested_left, mut requested_top) = (0, 0);
        features.Left(&mut requested_left)?;
        features.Top(&mut requested_top)?;
        left = scaled(requested_left);
        top = scaled(requested_top);
    }
    Ok(RECT { left, top, right: left + width, bottom: top + height })
}

fn clear_profile(view: Rc<View>, id: u64) -> Result<()> {
    unsafe {
        let profile =
            view.webview.cast::<ICoreWebView2_13>()?.Profile()?.cast::<ICoreWebView2Profile2>()?;
        profile.ClearBrowsingDataAll(&ClearBrowsingDataCompletedHandler::create(Box::new(
            move |result| {
                let result = result.and_then(|_| view.close());
                match result {
                    Ok(()) => protocol::success(id),
                    Err(error) => protocol::failure(id, "cleanup-failed", error),
                }
                Ok(())
            },
        )))?;
    }
    Ok(())
}

fn wire_view(view: &Rc<View>, state: &State) -> Result<()> {
    let weak = Rc::downgrade(view);
    let mut token = 0;
    unsafe {
        view.webview.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let (Some(view), Some(args)) = (weak.upgrade(), args) else {
                    return Ok(());
                };
                if view.closed.get() {
                    args.SetCancel(true)?;
                    return Ok(());
                }
                if let Some(host) = view.host.upgrade() {
                    let downloads = host.borrow().downloads.clone();
                    native_downloads::cancel_view(&downloads, &view, true);
                }
                let mut url = PWSTR::null();
                let mut navigation_id = 0;
                args.NavigationId(&mut navigation_id)?;
                args.Uri(&mut url)?;
                let url = CoTaskMemPWSTR::from(url).to_string();
                if view.click_once_enabled {
                    let mut redirected = BOOL(0);
                    args.IsRedirected(&mut redirected)?;
                    if !redirected.as_bool() {
                        *view.activation_url.borrow_mut() = Some(url.clone());
                    }
                    if crate::windows::clickonce::deployment_url(&url) {
                        args.SetCancel(true)?;
                        view.history.borrow_mut().invalidate();
                        let original = view.activation_url.borrow().clone()
                            .filter(|value| crate::windows::clickonce::valid_url(value))
                            .unwrap_or_else(|| url.clone());
                        protocol::emit(json!({ "event": "application", "viewId": view.id, "kind": "navigation", "url": original, "deploymentUrl": url }));
                        view.push();
                        return Ok(());
                    }
                }
                if view.navigation_gate.get() {
                    let mut redirected = BOOL(0);
                    args.IsRedirected(&mut redirected)?;
                    let mut kind = COREWEBVIEW2_NAVIGATION_KIND_NEW_DOCUMENT;
                    if let Ok(args) = args.cast::<ICoreWebView2NavigationStartingEventArgs3>() {
                        args.NavigationKind(&mut kind)?;
                    }
                    let approved = view.gate_approvals.borrow().contains(&url);
                    let mut current = PWSTR::null();
                    view.webview.Source(&mut current)?;
                    let current = CoTaskMemPWSTR::from(current).to_string();
                    let new_document = redirected.as_bool()
                        || (kind != COREWEBVIEW2_NAVIGATION_KIND_BACK_OR_FORWARD
                            && kind != COREWEBVIEW2_NAVIGATION_KIND_RELOAD);
                    if !approved && protocol::gate_navigation(&current, &url, new_document) {
                        // WebView2 has no navigation deferral: block before any request and let
                        // the TypeScript host re-issue the URL once the user approves it.
                        args.SetCancel(true)?;
                        view.history.borrow_mut().started(navigation_id);
                        protocol::emit(json!({ "event": "navigation-gate", "viewId": view.id, "url": url }));
                        return Ok(());
                    }
                }
                view.history.borrow_mut().started(navigation_id);
                if view.click_once_enabled {
                    protocol::emit(json!({ "event": "document-starting", "viewId": view.id }));
                }
                if !allowed_url(&url, true) {
                    args.SetCancel(true)?;
                    return Ok(());
                }
                *view.requested.borrow_mut() = url;
                *view.error.borrow_mut() = None;
                // A new document never inherits the previous site's icon.
                view.clear_favicon();
                view.push();
                Ok(())
            })),
            &mut token,
        )?;
        let weak = Rc::downgrade(view);
        view.webview.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                let (Some(view), Some(args)) = (weak.upgrade(), args) else {
                    return Ok(());
                };
                if view.closed.get() {
                    return Ok(());
                }
                let mut navigation_id = 0;
                args.NavigationId(&mut navigation_id)?;
                if !view.popup {
                    view.controller.SetZoomFactor(view.page_zoom_percent.get() / 100.0)?;
                }
                let mut success = BOOL(0);
                args.IsSuccess(&mut success)?;
                let visit = view.history.borrow_mut().completed(navigation_id, success.as_bool());
                let Some(visit) = visit else {
                    return Ok(());
                };
                if !success.as_bool() {
                    let mut status = COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
                    args.WebErrorStatus(&mut status)?;
                    if status != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED {
                        *view.error.borrow_mut() = Some((
                            "navigation-failed".into(),
                            format!("Navigation failed ({})", status.0),
                        ));
                    }
                }
                if visit {
                    view.push_history(true)?;
                }
                view.push();
                // FaviconChanged is not raised when the next document keeps the same icon URI.
                if success.as_bool() {
                    view.request_favicon()?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        let weak = Rc::downgrade(view);
        view.webview.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |_, args| {
                let (Some(view), Some(args)) = (weak.upgrade(), args) else {
                    return Ok(());
                };
                if view.closed.get() {
                    return Ok(());
                }
                let mut new_document = BOOL(0);
                args.IsNewDocument(&mut new_document)?;
                if view.history.borrow_mut().source_changed(new_document.as_bool()) {
                    view.push_history(true)?;
                }
                view.push();
                Ok(())
            })),
            &mut token,
        )?;
        let weak = Rc::downgrade(view);
        view.webview.add_HistoryChanged(
            &HistoryChangedEventHandler::create(Box::new(move |_, _| {
                if let Some(view) = weak.upgrade() {
                    view.push();
                }
                Ok(())
            })),
            &mut token,
        )?;
        let weak = Rc::downgrade(view);
        view.webview.add_DocumentTitleChanged(
            &DocumentTitleChangedEventHandler::create(Box::new(move |_, _| {
                if let Some(view) = weak.upgrade() {
                    if view.closed.get() {
                        return Ok(());
                    }
                    if view.history.borrow().title_changed() {
                        view.push_history(false)?;
                    }
                    if view.popup {
                        let mut title = PWSTR::null();
                        view.webview.DocumentTitle(&mut title)?;
                        let title = CoTaskMemPWSTR::from(title);
                        SetWindowTextW(view.window, *title.as_ref().as_pcwstr())?;
                    }
                    view.push();
                }
                Ok(())
            })),
            &mut token,
        )?;
        if let (false, Ok(webview)) = (view.popup, view.webview.cast::<ICoreWebView2_15>()) {
            let weak = Rc::downgrade(view);
            webview.add_FaviconChanged(
                &FaviconChangedEventHandler::create(Box::new(move |_, _| match weak.upgrade() {
                    Some(view) => view.request_favicon(),
                    None => Ok(()),
                })),
                &mut token,
            )?;
        }
        view.webview.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                }
                // Clipboard write and fullscreen use the normal secure-context/gesture rules.
                Ok(())
            })),
            &mut token,
        )?;
        let weak = Rc::downgrade(view);
        view.webview.add_ProcessFailed(
            &ProcessFailedEventHandler::create(Box::new(move |_, args| {
                if let Some(view) = weak.upgrade() {
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED;
                    if let Some(args) = args {
                        let _ = args.ProcessFailedKind(&mut kind);
                    }
                    if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
                        if let Some(host) = view.host.upgrade() {
                            let downloads = host.borrow().downloads.clone();
                            native_downloads::fail_all(&downloads);
                        }
                    }
                    view.fail(
                        "runtime-crashed",
                        format!("WebView2 process failed ({}). Retry.", kind.0),
                    );
                }
                Ok(())
            })),
            &mut token,
        )?;
        let weak = Rc::downgrade(view);
        view.controller.add_GotFocus(
            &FocusChangedEventHandler::create(Box::new(move |_, _| {
                if let Some(view) = weak.upgrade() {
                    if !view.closed.get() {
                        protocol::emit(json!({ "event": "control-focused", "viewId": view.id }));
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        let weak = Rc::downgrade(view);
        view.webview.cast::<ICoreWebView2_4>()?.add_DownloadStarting(
            &DownloadStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()); };
                args.SetCancel(true)?;
                args.SetHandled(true)?;
                let Some(view) = weak.upgrade() else { return Ok(()); };
                if !native_downloads::live(&view) {
                    return Ok(());
                }
                let handle = || -> Result<()> {
                    let mut url = PWSTR::null();
                    let operation = args.DownloadOperation()?;
                    operation.Uri(&mut url)?;
                    let url = CoTaskMemPWSTR::from(url).to_string();
                    if view.click_once_enabled {
                        let mut mime = PWSTR::null();
                        operation.MimeType(&mut mime)?;
                        let mime = CoTaskMemPWSTR::from(mime).to_string();
                        if crate::windows::clickonce::deployment_download(&url, &mime) {
                            let original = view.activation_url.borrow().clone()
                                .filter(|value| view.history.borrow().loading()
                                    && *view.requested.borrow() == url
                                    && crate::windows::clickonce::valid_url(value))
                                .unwrap_or_else(|| url.clone());
                            view.history.borrow_mut().invalidate();
                            protocol::emit(json!({ "event": "application", "viewId": view.id, "kind": "download", "url": original, "deploymentUrl": url, "mimeType": mime }));
                            view.push();
                            return Ok(());
                        }
                    }
                    if let Some(host) = view.host.upgrade() {
                        let downloads = host.borrow().downloads.clone();
                        native_downloads::starting(&downloads, view.clone(), &args, operation, &url)?;
                    }
                    Ok(())
                };
                if handle().is_err() {
                    protocol::emit(json!({ "event": "download-error", "viewId": view.id }));
                }
                Ok(())
            })),
            &mut token,
        )?;
        view.download_starting_token.set(Some(token));
        let weak = Rc::downgrade(view);
        view.controller.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let (Some(view), Some(args)) = (weak.upgrade(), args) else {
                    return Ok(());
                };
                if view.closed.get() || view.popup || view.bounds.get().is_none() {
                    return Ok(());
                }
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
                let mut key = 0;
                args.KeyEventKind(&mut kind)?;
                args.VirtualKey(&mut key)?;
                if view.tab_shortcuts.get() {
                    let key_down = kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
                    if let Some(digit) = protocol::tab_shortcut_digit(
                        key,
                        GetKeyState(VK_CONTROL.0 as i32) < 0,
                        GetKeyState(VK_MENU.0 as i32) < 0,
                        GetKeyState(VK_SHIFT.0 as i32) < 0,
                    ) {
                        args.SetHandled(true)?;
                        let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                        args.PhysicalKeyStatus(&mut status)?;
                        if key_down && !status.WasKeyDown.as_bool() {
                            protocol::emit(json!({ "event": "tab-shortcut-requested", "viewId": view.id, "digit": digit }));
                        }
                        return Ok(());
                    }
                    if let Some(held) = protocol::tab_modifier_report(key, key_down, view.tab_modifier_held.get()) {
                        view.tab_modifier_held.set(held);
                        protocol::emit(json!({ "event": "tab-modifier", "viewId": view.id, "held": held }));
                    }
                }
                let open_menu = protocol::open_menu_shortcut(
                    key,
                    kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
                    GetKeyState(VK_CONTROL.0 as i32) < 0,
                    GetKeyState(VK_MENU.0 as i32) < 0,
                    GetKeyState(VK_SHIFT.0 as i32) < 0,
                );
                let focus_address = protocol::focus_address_shortcut(
                    key,
                    kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
                    GetKeyState(VK_CONTROL.0 as i32) < 0,
                    GetKeyState(VK_MENU.0 as i32) < 0,
                    GetKeyState(VK_SHIFT.0 as i32) < 0,
                );
                let reopen_closed = protocol::reopen_closed_shortcut(
                    key,
                    kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
                    GetKeyState(VK_CONTROL.0 as i32) < 0,
                    GetKeyState(VK_MENU.0 as i32) < 0,
                    GetKeyState(VK_SHIFT.0 as i32) < 0,
                );
                if !open_menu && !focus_address && !reopen_closed && !protocol::close_shortcut(
                    key,
                    kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
                    GetKeyState(VK_CONTROL.0 as i32) < 0,
                    GetKeyState(VK_MENU.0 as i32) < 0,
                ) {
                    return Ok(());
                }
                args.SetHandled(true)?;
                let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                args.PhysicalKeyStatus(&mut status)?;
                if !status.WasKeyDown.as_bool() {
                    protocol::emit(json!({ "event": if focus_address { "focus-address-requested" } else if open_menu { "open-menu-requested" } else if reopen_closed { "reopen-closed-requested" } else { "close-requested" }, "viewId": view.id }));
                }
                Ok(())
            })),
            &mut token,
        )?;
        let weak = Rc::downgrade(view);
        view.controller.add_MoveFocusRequested(
            &MoveFocusRequestedEventHandler::create(Box::new(move |_, args| {
                if let Some(view) = weak.upgrade() {
                    if view.closed.get() {
                        return Ok(());
                    }
                    if view.popup {
                        if view.control_turn.borrow().is_some() {
                            if let Some((_, button)) = view.control_chrome.get() {
                                if let Some(args) = args {
                                    args.SetHandled(true)?;
                                }
                                let _ = SetFocus(Some(button));
                            }
                        }
                        return Ok(());
                    }
                    if let Some(args) = args {
                        args.SetHandled(true)?;
                    }
                    protocol::emit(json!({ "event": "focus-host", "viewId": view.root_id }));
                }
                Ok(())
            })),
            &mut token,
        )?;
        let weak = Rc::downgrade(view);
        view.webview.add_ContainsFullScreenElementChanged(&ContainsFullScreenElementChangedEventHandler::create(Box::new(move |_, _| {
            if let Some(view) = weak.upgrade() {
                if view.closed.get() { return Ok(()); }
                let mut fullscreen = BOOL(0);
                view.webview.ContainsFullScreenElement(&mut fullscreen)?;
                if view.popup { return view.popup_fullscreen(fullscreen.as_bool()); }
                protocol::emit(json!({ "event": "fullscreen", "viewId": view.root_id, "fullscreen": fullscreen.as_bool() }));
            }
            Ok(())
        })), &mut token)?;
        let weak = Rc::downgrade(view);
        let callback_state = Rc::downgrade(state);
        view.webview.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                let (Some(view), Some(args)) = (weak.upgrade(), args) else {
                    return Ok(());
                };
                let Some(callback_state) = callback_state.upgrade() else {
                    return Ok(());
                };
                args.SetHandled(true)?;
                if view.closed.get() {
                    return Ok(());
                }
                let mut url = PWSTR::null();
                args.Uri(&mut url)?;
                let url = CoTaskMemPWSTR::from(url).to_string();
                if view.click_once_enabled && crate::windows::clickonce::deployment_url(&url) {
                    protocol::emit(json!({ "event": "application", "viewId": view.id, "kind": "new-window", "url": url }));
                    return Ok(());
                }
                let features = args.WindowFeatures()?;
                let mut size = BOOL(0);
                let mut position = BOOL(0);
                let mut toolbar = BOOL(0);
                features.HasSize(&mut size)?;
                features.HasPosition(&mut position)?;
                features.ShouldDisplayToolbar(&mut toolbar)?;
                let popup = size.as_bool() || position.as_bool() || !toolbar.as_bool();
                if !allowed_url(&url, popup) {
                    return Ok(());
                }
                if !popup {
                    protocol::emit(
                        json!({ "event": "new-tab", "viewId": view.root_id, "url": url }),
                    );
                    return Ok(());
                }
                let deferral = args.GetDeferral()?;
                let mut host = callback_state.borrow_mut();
                host.next_popup += 1;
                let id = format!("{}:popup:{}", view.root_id, host.next_popup);
                drop(host);
                let command = Command {
                    id: 0,
                    op: "open".into(),
                    view_id: Some(id),
                    parent: Some((view.parent.0 as usize).to_string()),
                    url: Some(url),
                    bounds: None,
                    action: None,
                    download_id: None,
                    destination: None,
                    cookies: None,
                    page_zoom_percent: Some(view.page_zoom_percent.get()),
                    method: None,
                    params: None,
                    turn_id: None,
                    session_id: None,
                    enabled: None,
                    click_once_enabled: Some(view.click_once_enabled),
                    navigation_gate: Some(view.navigation_gate.get()),
                    approved: None,
                    tab_shortcuts: None,
                };
                start_controller(&callback_state, command, Some((args, deferral, view.clone())));
                Ok(())
            })),
            &mut token,
        )?;
        let weak = Rc::downgrade(view);
        view.webview.add_WindowCloseRequested(
            &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                if let Some(view) = weak.upgrade() {
                    if view.popup {
                        view.close()?;
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}

extern "system" fn window_proc(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let view =
        WINDOWS.with(|windows| windows.borrow().get(&(window.0 as usize)).and_then(Weak::upgrade));
    if let Some(view) = view {
        let result = unsafe {
            match message {
                WM_CLOSE => view.close(),
                WM_SETFOCUS => {
                    view.controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
                }
                WM_SIZE if view.popup => view.popup_layout(),
                WM_COMMAND if view.popup => {
                    if let Some((_, button)) = view.control_chrome.get() {
                        if lparam.0 == button.0 as isize && wparam.0 == 1 {
                            if let Some(turn_id) = view.control_turn.borrow().as_ref() {
                                protocol::emit(
                                    json!({ "event": "control-stop", "viewId": view.id, "turnId": turn_id }),
                                );
                            }
                        }
                    }
                    Ok(())
                }
                WM_DPICHANGED if view.popup => {
                    let rect = &*(lparam.0 as *const RECT);
                    SetWindowPos(
                        window,
                        None,
                        rect.left,
                        rect.top,
                        rect.right - rect.left,
                        rect.bottom - rect.top,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    )
                }
                WM_DPICHANGED => view.layout(view.bounds.get()),
                _ => return DefWindowProcW(window, message, wparam, lparam),
            }
        };
        if let Err(error) = result {
            view.fail("runtime-crashed", error.to_string());
        }
        LRESULT(0)
    } else {
        unsafe { DefWindowProcW(window, message, wparam, lparam) }
    }
}
