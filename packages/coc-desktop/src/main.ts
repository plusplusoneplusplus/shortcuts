/**
 * CoC Desktop — Electron main process entry point.
 *
 * Boots the already-built CoC server in a forked child process and points a
 * native BrowserWindow at the localhost URL it serves. Behaviour layers in by
 * acceptance criterion:
 *
 *   - AC-02: probe `GET /api/health`, attach-or-start a forked coc server.
 *   - AC-03: splash window + `loadURL('http://127.0.0.1:<port>')`.  ← this file
 *   - AC-04: native-module packaging.
 *   - AC-05: single-instance lock, tray, graceful drain on quit.
 *   - AC-06: agent-CLI preflight detection.
 */

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { app, BrowserWindow, Menu, Notification, Tray, dialog, nativeImage, shell, clipboard, ipcMain, globalShortcut, powerMonitor } from 'electron';
import { attachOrStart, buildServerEnv, defaultDataDir, restartOnRequest, type AttachOrStartOptions, type ServerHandle } from './server-controller';
import { ChatDatabaseError, oldServerEnv, rustFrontBinary } from './server-front';
import {
    createRotatingFileLogger,
    installConsoleTee,
    resolveDesktopLogDir,
    DESKTOP_LOG_FILENAME,
    RotatingFileLogger,
} from './desktop-logging';
import { OLD_SERVER_URL, splashDataUrl } from './splash';
import { messagesChatHash, startMessagesNotifier } from './messages-notifier';
import { startProjectNotifier } from './project-notifier';
import { detectAgentClis, missingAgentClis, runFirstRunPreflight } from './agent-preflight';
import { EXECUTABLE_PATHS_GET_CHANNEL, EXECUTABLE_PATHS_SET_CHANNEL, getExecutablePathsState, pathEnvKey, readExecutableSearchPaths, saveExecutablePaths, type DesktopServerPathsStatus } from './executable-search-paths';
import { isBrowserEmbedder } from './browser-webview-guard';
import { isNewAppWindowOpen, shutdownServer, shouldOpenExternally, shouldSurfaceLoadFailure } from './lifecycle';
import { resolveIconPath, TRAY_ICON_FALLBACK_DATA_URL } from './app-icon';
import { APP_NAME, buildAboutPanelOptions, readDesktopVersion } from './app-identity';
import { detectElevation, type ElevationState } from './elevation';
import {
    checkForUpdate,
    getSkippedVersion,
    setSkippedVersion,
    getUpdateChannel,
    setUpdateChannel,
    getAutoUpdateMode,
    setAutoUpdateMode,
    UpdateChannel,
    UpdatePrompt,
    ReleaseInfo,
    pickDownloadUrl,
} from './update-check';
import { UpdateCoordinator } from './update-coordinator';
import { AutoUpdater, isAppIdle } from './update-auto';
import { createUpdateDialogs } from './update-ui';
import { clearPendingUpdate, recordPendingUpdate, recoverPendingUpdate } from './update-recovery';
import { confirmUpdateRestart } from './update-restart';
import { prepareMacUpdate, launchMacUpdate } from './update-install-mac';
import { launchWindowsUpdate } from './update-install-win';
import { buildAppMenuTemplate, buildTrayMenuTemplate, DebugMenuHandlers } from './app-menu';
import { attachFindBar, registerFindBarIpc } from './find-bar-host';
import { registerNativeThemeIpc } from './native-theme';
import { setupDesktopLanguage } from './desktop-language';
import {
    MENU_COPY_HANDLED_CHANNEL,
    type MenuCopyDelegate,
} from './terminal-copy';
import { createDesktopMenuCopyDelegate } from './menu-copy-host';
import { registerScreenshotShortcut, unregisterScreenshotShortcut } from './screenshot-capture';
import { startScreenshotCapture, setScreenshotMainWindowProvider } from './screenshot-capture-host';
import { buildWindowOptions, buildMacInsetCss } from './window-config';
import { selectDevTunnelProfile } from '@plusplusoneplusplus/coc-native/devtunnel';
import { createDevTunnelGlue, type DevTunnelGlue } from './devtunnel-glue';
import {
    buildIssueUrl,
    reportIssueDataUrl,
    ReportIssueEnvironment,
    REPORT_ISSUE_CANCEL_CHANNEL,
    REPORT_ISSUE_SUBMIT_CHANNEL,
} from './report-issue';
import { isPopOutChildUrl } from './popout-chrome';
import { createPopOutWindow, registerPopOutIpc } from './popout-window-host';
import { confirmBrowserDemoQuit, disposeBrowserViews, registerBrowserViewIpc, registerBrowserEmbedder } from './browser-view-host';
import { disposeExtensionCanvasIpc, registerExtensionCanvasIpc } from './extension-canvas-ipc';
import { readMcpServerEnabled, writeMcpServerEnabled } from './mcp-server-menu';
import { tr } from './i18n';

// Brand the app identity before anything builds the menu / dock / About panel.
// In dev (electron launched against this package) this fixes the menu-bar name,
// the Hide/Quit/About labels, and the dock tooltip that would otherwise read
// "Electron". Packaged builds get the name from electron-builder's productName.
app.setName(APP_NAME);

let mainWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
/** The embedded (or attached) CoC server for this app instance. */
let serverHandle: ServerHandle | null = null;
/** Executable search paths the owned server started with; see `executable-search-paths.ts`. */
let serverPathsStatus: DesktopServerPathsStatus = { ownership: 'starting', appliedPaths: null };

/**
 * Desktop identity and installation-wide executable search paths. Only the
 * exact registered SPA main document may access them. A save applies the next time this
 * app starts its own server; it never changes an attached or remote server.
 */
function registerDesktopSettingsIpc(): void {
    const trustedSender = (event: Electron.IpcMainInvokeEvent) =>
        event.senderFrame === event.sender.mainFrame && isBrowserEmbedder(event.sender);
    ipcMain.handle('coc-desktop:app-version', event => {
        if (!trustedSender(event)) { throw new Error('App version requires the CoC desktop window.'); }
        return app.isPackaged ? app.getVersion() : `${app.getVersion()}-dev`;
    });
    ipcMain.handle(EXECUTABLE_PATHS_GET_CHANNEL, (event) => {
        if (!trustedSender(event)) { throw new Error('Executable search paths require the CoC desktop window.'); }
        return getExecutablePathsState(defaultDataDir(), serverPathsStatus);
    });
    ipcMain.handle(EXECUTABLE_PATHS_SET_CHANNEL, (event, paths: unknown) => {
        if (!trustedSender(event)) { return { ok: false, reason: 'no-window', message: 'Executable search paths require the CoC desktop window.' }; }
        return saveExecutablePaths(defaultDataDir(), paths, serverPathsStatus);
    });
}
/** Set once we begin draining on quit, so `before-quit` only intercepts once. */
let isQuitting = false;
/**
 * Fix 2: rotating on-disk log for the main process's `[coc-desktop]` output and
 * the forked server's stdout/stderr, so a Finder/Dock-launched (terminal-less)
 * app is diagnosable. Null until installed at the start of `bootstrap()`.
 */
let desktopLogger: RotatingFileLogger | null = null;
/**
 * AC-01/03/04: shared DevTunnel Electron glue. Selected once during startup;
 * Windows owns the host manager, modal lifecycle, config persistence and menu
 * snapshot.
 */
let devTunnel: DevTunnelGlue | null = null;
/** Absolute startup selection for an owned server; never applied to an external server. */
let devTunnelProfileFile: string | undefined;
let messagesNotifier: { stop(): void } | null = null;
let projectNotifier: { stop(): void } | null = null;
/** The Report an Issue… modal window, while open (all platforms). */
let reportIssueModalWindow: BrowserWindow | null = null;
/** Guard so the Report an Issue… IPC handlers are registered only once. */
let reportIssueIpcRegistered = false;
/** AC-01: guard so the global capture accelerator is registered only once. */
let screenshotShortcutRegistered = false;

/**
 * Loads the CoC icon as a NativeImage, falling back to the tiny inline glyph
 * if the PNG cannot be found (e.g. a production asar without a bundled media/).
 */
function loadCocIcon(): ReturnType<typeof nativeImage.createFromPath> {
    const iconPath = resolveIconPath(__dirname, process.resourcesPath);
    if (iconPath) {
        return nativeImage.createFromPath(iconPath);
    }
    return nativeImage.createFromDataURL(TRAY_ICON_FALLBACK_DATA_URL);
}

/** The main app window. Created hidden; shown once the SPA is ready to paint. */
function createWindow(): BrowserWindow {
    const win = new BrowserWindow({
        width: 1280,
        height: 800,
        show: false,
        backgroundColor: '#0d1117',
        title: APP_NAME,
        // Windows/Linux: the BrowserWindow icon controls the taskbar/window icon.
        // macOS: ignored here; dock icon is set via app.dock.setIcon() in bootstrap().
        icon: loadCocIcon(),
        ...buildWindowOptions(process.platform),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webviewTag: true,
        },
    });
    // Keep the OS window title as "CoC" rather than letting the served page
    // overwrite it (the SPA renders its own in-app title separately).
    win.on('page-title-updated', (event) => event.preventDefault());
    return win;
}

/** A small, frameless loading window shown while the server boots. */
function createSplashWindow(): BrowserWindow {
    const win = new BrowserWindow({
        width: 420,
        height: 260,
        frame: false,
        resizable: false,
        center: true,
        show: true,
        backgroundColor: '#0d1117',
        title: 'CoC',
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    win.webContents.on('will-navigate', (event, url) => {
        event.preventDefault();
        if (url.startsWith(OLD_SERVER_URL)) {
            void win.loadURL(splashDataUrl({ phase: 'loading' }));
            void startServer(oldServerEnv(process.env));
        }
    });
    void win.loadURL(splashDataUrl({ phase: 'loading' }));
    return win;
}

/** Tear down the splash window if it is still open. */
function closeSplash(): void {
    if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.destroy();
    }
    splashWindow = null;
}

/**
 * AC-05: route genuine external http(s) links to the system browser, keeping
 * same-origin navigation (the SPA and its sub-routes) inside the window. Covers
 * both `target=_blank`/`window.open` (window-open handler) and in-page
 * navigations (`will-navigate`).
 *
 * The window-open handler also intercepts pop-out-shaped opens (`#popout/*` and
 * same-origin PDFs) and rebuilds them as chrome-bar windows — a plain Electron
 * child window cannot be given an address bar, because a BrowserWindow's own
 * webContents cannot be inset. Everything else still gets `{ action: 'allow' }`,
 * so the SPA call sites that need a live handle (print preview writing into an
 * `about:blank` child, the Teams auth popup awaiting a `postMessage`) are
 * untouched.
 */
function wireExternalLinkRouting(win: BrowserWindow, servedUrl: string): void {
    win.webContents.setWindowOpenHandler(({ url, frameName, features }) => {
        if (shouldOpenExternally(url, servedUrl)) {
            void shell.openExternal(url);
            return { action: 'deny' };
        }
        if (isNewAppWindowOpen(url, frameName, servedUrl)) {
            openAppWindow(url, servedUrl, win);
            return { action: 'deny' };
        }
        if (isPopOutChildUrl(url, servedUrl)) {
            createPopOutWindow({
                url,
                name: frameName,
                features,
                appUrl: servedUrl,
                icon: loadCocIcon(),
                confirmPdfDiscard: (pdfWindow) => confirmDiscardPdfAnnotations(pdfWindow),
            });
            return { action: 'deny' };
        }
        return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: { webviewTag: false } } };
    });
    win.webContents.on('will-navigate', (event, url) => {
        if (shouldOpenExternally(url, servedUrl)) {
            event.preventDefault();
            void shell.openExternal(url);
        }
    });
}

/**
 * "Open in new window" (the Projects look's project ⋯ menu): another full app
 * window on the same served SPA, opened at `url` (a hash route such as
 * `#repos/<id>`), cascaded from the window that asked. Unlike the main window
 * it is not tracked in `mainWindow`: tray, menu and update actions keep
 * targeting the first window, and closing this one just closes it.
 */
function openAppWindow(url: string, servedUrl: string, opener: BrowserWindow): void {
    const win = createWindow();
    if (!opener.isDestroyed() && !opener.isMaximized() && !opener.isFullScreen()) {
        const [x, y] = opener.getPosition();
        const [width, height] = opener.getSize();
        win.setBounds({ x: x + 28, y: y + 28, width, height });
    }
    registerBrowserEmbedder(win, servedUrl);
    wireExternalLinkRouting(win, servedUrl);
    attachFindBar(win);
    wireMacTitleBarInset(win);
    win.once('ready-to-show', () => {
        if (!win.isDestroyed()) { win.show(); win.focus(); }
    });
    void win.loadURL(url);
}

/**
 * Chromium's PDF viewer vetoes a close while annotations are unsaved, and
 * Electron would otherwise leave the window open with no explanation. Ask first;
 * only an explicit "discard" overrides the guard (see `pdf-child-window.ts`).
 */
function confirmDiscardPdfAnnotations(pdfWindow: BrowserWindow): boolean {
    return dialog.showMessageBoxSync(pdfWindow, {
        type: 'warning',
        title: tr('app.unsavedPdf'),
        message: tr('app.unsavedPdfMessage'),
        detail: tr('app.unsavedPdfDetail'),
        buttons: [tr('app.discardAndClose'), tr('app.keepOpen')],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
    }) === 0;
}

/**
 * macOS only: pad the SPA's top bar clear of the hiddenInset traffic lights and
 * make it the window drag handle. Injected on every load (reload-safe) from the
 * main process so it works regardless of the served SPA's version.
 */
function wireMacTitleBarInset(win: BrowserWindow): void {
    if (process.platform !== 'darwin') {
        return;
    }
    win.webContents.on('did-finish-load', () => {
        win.webContents.insertCSS(buildMacInsetCss()).catch(() => {
            /* styling is a nicety — never break the app if it fails */
        });
    });
}

/**
 * Point the main window at the live CoC SPA and reveal it once painted.
 * Always `loadURL` against `http://127.0.0.1:<port>` — never a bundled
 * `file://` asset — so the window renders the real, server-served client.
 */
async function showServedSpa(url: string): Promise<void> {
    mainWindow = createWindow();
    registerBrowserEmbedder(mainWindow, url);
    wireExternalLinkRouting(mainWindow, url);
    attachFindBar(mainWindow);
    wireMacTitleBarInset(mainWindow);

    // Reveal the window only once the renderer can paint, then drop the splash,
    // so the user never sees an empty white frame.
    mainWindow.once('ready-to-show', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.show();
            mainWindow.focus();
            // Fix 3 (optional): auto-open DevTools when explicitly debugging, so a
            // packaged launch with COC_DESKTOP_DEBUG=1 surfaces the renderer console.
            if (process.env.COC_DESKTOP_DEBUG === '1') {
                mainWindow.webContents.openDevTools({ mode: 'detach' });
            }
        }
        closeSplash();
    });

    mainWindow.webContents.on(
        'did-fail-load',
        (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
            if (!shouldSurfaceLoadFailure(errorCode, isMainFrame)) {
                return;
            }
            showSplashError(tr('app.couldNotLoadUi', { error: errorDescription }));
        },
    );

    await mainWindow.loadURL(url);
}

/**
 * AC-06: agent-CLI preflight. On first run, detect whether the Copilot / Codex /
 * Claude CLIs are reachable and surface non-blocking install guidance for any
 * that are missing.
 *
 * Detection runs against the SAME augmented PATH the forked server gets — the
 * bundled CLI directories prepended to the host PATH — so a provider whose
 * binary the app ships is reported as present (no spurious nag), and the check
 * matches what the server can actually spawn. This also sidesteps the
 * launchd-minimal PATH a Finder/Dock-launched macOS app would otherwise see.
 *
 * This must never block startup: it runs after the window is already shown, the
 * dialog is unparented and fire-and-forget, and any failure is swallowed.
 */
function runAgentPreflight(): void {
    try {
        // Same PATH composition as the forked server, including saved search paths.
        const env = buildServerEnv(process.env, readExecutableSearchPaths(defaultDataDir()).paths);
        const pathEnv = env[pathEnvKey(env)] ?? '';
        const guidance = runFirstRunPreflight(defaultDataDir(), { pathEnv });
        if (!guidance) {
            return;
        }
        process.stdout.write(`[coc-desktop] agent-CLI preflight: ${guidance.summary}\n`);
        void dialog
            .showMessageBox({
                type: 'info',
                title: guidance.title,
                message: guidance.summary,
                detail: guidance.detail,
                buttons: [tr('app.ok'), tr('preflight.openDocs')],
                defaultId: 0,
                cancelId: 0,
                noLink: true,
            })
            .then((result) => {
                if (result.response === 1) {
                    // Open the docs for each still-missing CLI in the system browser.
                    for (const { cli } of missingAgentClis(detectAgentClis({ pathEnv }))) {
                        void shell.openExternal(cli.docsUrl);
                    }
                }
            })
            .catch(() => { /* dialog failures are non-fatal */ });
    } catch {
        // Preflight is a startup nicety — it must never break boot.
    }
}

let updateCoordinator: UpdateCoordinator | undefined;
let autoUpdater: AutoUpdater | undefined;
let updateDownload: { fraction?: number } | undefined;
let checkingForUpdate = false;

function tryBeginUpdateCheck(): boolean {
    if (checkingForUpdate || isQuitting) return false;
    checkingForUpdate = true;
    return true;
}

function endUpdateCheck(): void {
    checkingForUpdate = false;
    setupApplicationMenu();
}

function startAutoUpdates(): void {
    if (isQuitting) return;
    autoUpdater ??= new AutoUpdater({
        check: () => checkForUpdate({
            currentVersion: app.getVersion(),
            channel: getUpdateChannel(defaultDataDir(), app.getVersion()),
        }),
        getSkippedVersion: () => getSkippedVersion(defaultDataDir()),
        coordinator: getUpdateCoordinator(),
        isIdle: () => isAppIdle({
            server: serverHandle,
            getSystemIdleSeconds: () => powerMonitor.getSystemIdleTime(),
        }),
        tryBeginCheck: tryBeginUpdateCheck,
        endCheck: endUpdateCheck,
    });
    autoUpdater.start();
    void autoUpdater.checkNow().finally(() => setupApplicationMenu());
}

/** One updater for every native window; installers launch before the normal quit drain. */
function getUpdateCoordinator(): UpdateCoordinator {
    if (updateCoordinator) return updateCoordinator;
    const dialogs = createUpdateDialogs(options => dialog.showMessageBox(options), url => shell.openExternal(url));
    updateCoordinator = new UpdateCoordinator({
        downloadOptions: { tempDir: app.getPath('temp') },
        setProgress: fraction => {
            updateDownload = fraction === null ? undefined : { fraction };
            for (const win of BrowserWindow.getAllWindows()) {
                win.setProgressBar(fraction === null ? -1 : fraction ?? 2);
            }
            setupApplicationMenu();
        },
        promptRestart: dialogs.promptRestart,
        confirmRestart: () => confirmUpdateRestart({
            server: serverHandle, confirmRunningTasks: dialogs.confirmRunningTasks,
        }),
        install: async (download, release) => {
            // Recorded before handoff so the relaunched app can report helper failures.
            const record = (stageDir?: string) => recordPendingUpdate(pendingUpdateFile(), {
                release, tempDir: download.tempDir, stageDir, startedAt: Date.now(),
            });
            if (process.platform === 'darwin') {
                const prepared = await prepareMacUpdate({
                    download,
                    appBundle: path.resolve(process.execPath, '../../..'),
                    oldPid: process.pid,
                });
                try {
                    await record(prepared.stageDir);
                    await launchMacUpdate(prepared);
                } catch (error) {
                    await clearPendingUpdate(pendingUpdateFile());
                    await prepared.cleanup();
                    throw error;
                }
            } else if (process.platform === 'win32') {
                await record();
                try {
                    await launchWindowsUpdate({ download, execPath: process.execPath, oldPid: process.pid });
                } catch (error) {
                    await clearPendingUpdate(pendingUpdateFile());
                    throw error;
                }
            } else {
                throw new Error('In-app updates are supported only on macOS arm64 and Windows x64.');
            }
        },
        quit: () => app.quit(),
        promptError: dialogs.promptError,
        openBrowser: dialogs.openDownload,
    });
    return updateCoordinator;
}

function pendingUpdateFile(): string {
    return path.join(app.getPath('userData'), 'pending-update.json');
}

/** Reports a failed helper install from the previous run, then runs the launch check. */
async function recoverUpdateThenCheck(): Promise<void> {
    try {
        const status = await recoverPendingUpdate(pendingUpdateFile(), { currentVersion: app.getVersion() });
        if (status.state === 'installing') return;
        if (status.state === 'failed') {
            const dialogs = createUpdateDialogs(options => dialog.showMessageBox(options), url => shell.openExternal(url));
            if (await dialogs.promptError(status.reason)) {
                await dialogs.openDownload(pickDownloadUrl(status.release, process.platform));
            }
            return;
        }
    } catch (error) {
        process.stderr.write(`[coc-desktop] update recovery failed: ${String(error)}\n`);
    }
    if (getAutoUpdateMode(defaultDataDir()) === 'idle') {
        startAutoUpdates();
    } else {
        await runUpdateCheck(true);
    }
}

/** Automatic checks honor Skip; manual checks can resume a retained update offline. */
async function runUpdateCheck(auto: boolean): Promise<void> {
    if (!tryBeginUpdateCheck()) return;
    try {
        if (updateCoordinator?.readyRelease) {
            if (!auto) await updateCoordinator.start(updateCoordinator.readyRelease);
            return;
        }
        const channel = getUpdateChannel(defaultDataDir(), app.getVersion());
        const result = await checkForUpdate({ currentVersion: app.getVersion(), channel });
        if (result.reason !== 'newer' || !result.prompt || !result.release) {
            if (!auto) {
                // Manual check: give explicit feedback even when nothing is new.
                const upToDate = result.reason === 'up-to-date';
                void dialog.showMessageBox({
                    type: upToDate ? 'info' : 'warning',
                    title: upToDate ? tr('update.upToDate') : tr('update.checkFailed'),
                    message: upToDate
                        ? tr('update.latest', { version: app.getVersion() })
                        : tr('update.checkFailedMessage'),
                    buttons: [tr('app.ok')],
                    noLink: true,
                });
            }
            return;
        }
        // Auto checks respect a previously skipped version; manual checks don't.
        if (auto && getSkippedVersion(defaultDataDir()) === result.release.version) {
            return;
        }
        process.stdout.write(`[coc-desktop] update available: ${result.release.version}\n`);
        await promptForUpdate(result.prompt, result.release);
    } catch {
        // Update checking is a nicety — it must never break the app.
    } finally {
        endUpdateCheck();
    }
}

/**
 * Keep browser downloads independent of coordinator creation and automatic installs.
 */
async function promptForUpdate(prompt: UpdatePrompt, release: ReleaseInfo): Promise<void> {
    const dialogs = createUpdateDialogs(options => dialog.showMessageBox(options), url => shell.openExternal(url));
    await dialogs.promptUpdate(prompt, {
        startUpdate: () => getUpdateCoordinator().start(release),
        skipVersion: version => setSkippedVersion(defaultDataDir(), version),
    });
}

/** Surface a fatal startup error in the (re-shown) splash window. */
function showSplashError(message: string, oldServer = false): void {
    if (!splashWindow || splashWindow.isDestroyed()) {
        splashWindow = createSplashWindow();
    }
    void splashWindow.loadURL(splashDataUrl({ phase: 'error', message, oldServer }));
    splashWindow.show();
}

/**
 * AC-05: bring the existing app window back to the foreground. Used both by the
 * single-instance `second-instance` handler and the tray "Show" item.
 */
function focusMainWindow(): void {
    if (!mainWindow || mainWindow.isDestroyed()) {
        // No window yet (e.g. still on the splash) — re-show the SPA if we can.
        if (serverHandle) {
            void showServedSpa(serverHandle.url);
        }
        return;
    }
    if (mainWindow.isMinimized()) {
        mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
}

/**
 * AC-05: a minimal tray icon offering show/hide of the window and quit.
 * Created once, after the first window is up.
 */
function createTray(): void {
    if (tray) {
        return;
    }
    const icon = loadCocIcon();
    if (process.platform === 'darwin') {
        icon.setTemplateImage(true);
    }
    tray = new Tray(icon);
    tray.setToolTip('CoC');
    updateTrayMenu();
    // A left-click on the tray toggles the window into view.
    tray.on('click', () => focusMainWindow());
}

/**
 * "Check for Updates…" lives in the application menu (see setupApplicationMenu); the tray keeps only show/hide/quit.
 */
function updateTrayMenu(): void {
    tray?.setContextMenu(Menu.buildFromTemplate(
        buildTrayMenuTemplate({
            onShow: () => focusMainWindow(),
            onHide: () => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.hide();
                }
            },
            onQuit: () => app.quit(),
        }),
    ));
}

/**
 * Fix 3: navigate the main window to the in-app Logs viewer (`#logs`). Prefers an
 * in-page hash change (no reload) on an already-loaded window; falls back to a
 * full navigation, and re-shows the SPA on the logs route if the window is gone.
 */
function openLogsViewer(): void {
    if (!serverHandle) {
        return;
    }
    const logsUrl = `${serverHandle.url}#logs`;
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents
            .executeJavaScript("window.location.hash = '#logs'")
            .catch(() => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    void mainWindow.loadURL(logsUrl);
                }
            });
        return;
    }
    void showServedSpa(logsUrl);
}

/**
 * Fix 3: reveal the on-disk log directory in the OS file browser. When the
 * desktop log file already exists, highlight it inside its folder; otherwise open
 * the log directory directly (it holds the server's `*.ndjson` too). This is the
 * same `<dataDir>/logs` dir Fixes 1–2 write to. Best-effort; never throws.
 */
function revealLogFiles(): void {
    try {
        const logDir = resolveDesktopLogDir(defaultDataDir());
        const logFile = path.join(logDir, DESKTOP_LOG_FILENAME);
        if (fs.existsSync(logFile)) {
            shell.showItemInFolder(logFile);
        } else {
            void shell.openPath(logDir);
        }
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[coc-desktop] reveal log files failed: ${message}\n`);
    }
}

/**
 * Fix 3: toggle the focused window's DevTools. Promoted out of the View submenu
 * for discoverability; the `viewMenu` role keeps its own toggle too.
 */
function toggleDevTools(): void {
    const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
    if (win && !win.isDestroyed()) {
        win.webContents.toggleDevTools();
    }
}

/** Fix 3: the Debug submenu handlers wired to this process's real actions. */
function buildDebugMenuHandlers(): DebugMenuHandlers {
    return {
        onOpenLogsViewer: () => openLogsViewer(),
        onRevealLogFiles: () => revealLogFiles(),
        onToggleDevTools: () => toggleDevTools(),
    };
}

/**
 * AC-01/AC-02: install the native application menu (the macOS app-menu bar and
 * the Windows menu bar) with a "Check for Updates…" item directly after
 * "About CoC". Clicking it runs `runUpdateCheck(false)` — the same always-report,
 * ignore-skip-marker behaviour the tray item used to have.
 *
 * Linux is intentionally left on Electron's default menu (the action stays
 * tray-only there), so we only override the menu on macOS and Windows.
 */
/**
 * Whether this launch is elevated (administrator on Windows, root elsewhere).
 * The Windows probe spawns a short-lived process, so the answer is resolved once
 * and cached — elevation cannot change over a process's lifetime anyway. Used by
 * the About panel and the disabled menu status row.
 */
let cachedElevation: ElevationState | undefined;
function getElevation(): ElevationState {
    if (cachedElevation === undefined) {
        cachedElevation = detectElevation(process.platform);
    }
    return cachedElevation;
}

/**
 * Edit ▸ Copy delegate: asks the focused renderer to take the copy (a focused
 * xterm terminal will), falling back to `webContents.copy()` for ordinary text
 * fields. Created lazily so it survives menu rebuilds. See `terminal-copy.ts`.
 */
let menuCopyDelegate: MenuCopyDelegate | null = null;
function getMenuCopyDelegate(): MenuCopyDelegate {
    if (!menuCopyDelegate) {
        menuCopyDelegate = createDesktopMenuCopyDelegate();
        ipcMain.on(MENU_COPY_HANDLED_CHANNEL, (event) => {
            menuCopyDelegate?.markHandled(event.sender.id);
        });
    }
    return menuCopyDelegate;
}

/** Last known `features.mcpServer` on the served server; undefined while unknown. */
let mcpServerEnabled: boolean | undefined;

async function refreshMcpServerMenuState(): Promise<void> {
    const url = serverHandle?.url;
    if (!url) return;
    try {
        mcpServerEnabled = await readMcpServerEnabled(url);
    } catch (err) {
        mcpServerEnabled = undefined;
        process.stderr.write(`[coc-desktop] reading MCP Server setting failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    setupApplicationMenu();
}

async function setMcpServerEnabledFromMenu(enabled: boolean): Promise<void> {
    const url = serverHandle?.url;
    if (!url) return;
    try {
        mcpServerEnabled = await writeMcpServerEnabled(url, enabled);
    } catch (err) {
        dialog.showErrorBox('MCP Server', err instanceof Error ? err.message : String(err));
    }
    setupApplicationMenu();
}

function setupApplicationMenu(currentChannel?: UpdateChannel): void {
    const channel = currentChannel ?? getUpdateChannel(defaultDataDir(), app.getVersion());
    const template = buildAppMenuTemplate(process.platform, app.name, {
        onCheckForUpdates: () => void runUpdateCheck(false),
        updateDownload,
        updateReady: !!updateCoordinator?.readyRelease,
        currentChannel: channel,
        onSetUpdateChannel: (ch) => {
            setUpdateChannel(defaultDataDir(), ch);
            setupApplicationMenu(ch);
        },
        autoUpdateMode: getAutoUpdateMode(defaultDataDir()),
        onSetAutoUpdateMode: (mode) => {
            setAutoUpdateMode(defaultDataDir(), mode);
            if (mode === 'idle') {
                startAutoUpdates();
            } else {
                autoUpdater?.stop();
            }
            setupApplicationMenu();
        },
        // AC-01: the top-level "Dev Tunnel" menu. Undefined off win32 / before the
        // manager exists; `buildAppMenuTemplate` only inserts it on win32 anyway.
        devTunnel: devTunnel?.buildMenuInput(),
        // Fix 3: the top-level "Debug" menu — Open Logs Viewer / Reveal Log Files /
        // Toggle Developer Tools. Added on both macOS and Windows.
        debug: buildDebugMenuHandlers(),
        // Top-level "MCP Server" menu: switches the server's local /mcp endpoint.
        mcpServer: {
            serverUrl: serverHandle?.url,
            enabled: mcpServerEnabled,
            handlers: {
                onSetEnabled: (enabled) => void setMcpServerEnabledFromMenu(enabled),
                onCopy: (text) => clipboard.writeText(text),
            },
        },
        // Disabled "Elevation: …" row under About, so an admin launch is visible.
        elevation: getElevation(),
        // AC-01: "Report an Issue…" at the top of the Help submenu, every platform.
        onReportIssue: () => openReportIssueModal(),
        // Edit ▸ Copy delegates to a focused terminal before falling back to
        // the native DOM copy, so Cmd+C copies xterm's painted selection.
        onCopy: () => getMenuCopyDelegate().requestCopy(),
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ─── Report an Issue… (AC-01..AC-04) ────────────────────────────────────────
//
// All behaviour (body composition, URL building, the length cap, the modal
// markup and its wiring) lives in the electron-free `report-issue.ts`. This
// block is only the Electron glue: open the modal window, handle submit/cancel,
// and hand the finished URL to the default browser. CoC never authenticates to
// GitHub and never uploads anything — the user presses GitHub's own submit
// button on the prefilled form.

/** Snapshot the environment facts that get published with the report. */
function currentReportIssueEnvironment(): ReportIssueEnvironment {
    return {
        appVersion: app.getVersion(),
        electronVersion: process.versions.electron ?? 'unknown',
        nodeVersion: process.versions.node ?? 'unknown',
        platform: process.platform,
        release: os.release(),
        arch: process.arch,
    };
}

/** Register the Report an Issue… submit/cancel IPC handlers exactly once. */
function registerReportIssueIpc(): void {
    if (reportIssueIpcRegistered) {
        return;
    }
    reportIssueIpcRegistered = true;
    ipcMain.on(REPORT_ISSUE_SUBMIT_CHANNEL, (_event, rawTitle: unknown, rawBody: unknown) => {
        const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
        const description = typeof rawBody === 'string' ? rawBody : '';
        closeReportIssueModal();
        if (!title) {
            return;
        }
        submitIssueReport(title, description);
    });
    ipcMain.on(REPORT_ISSUE_CANCEL_CHANNEL, () => {
        closeReportIssueModal();
    });
}

/**
 * AC-03/AC-04: open GitHub's new-issue form prefilled with the report. When the
 * encoded URL would run past the safe length, copy the full body to the
 * clipboard, open the bare form, and tell the user to paste — never truncate.
 */
function submitIssueReport(title: string, description: string): void {
    const result = buildIssueUrl({
        title,
        description,
        environment: currentReportIssueEnvironment(),
    });
    if (result.overflow) {
        clipboard.writeText(result.body);
    }
    void shell.openExternal(result.url).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[coc-desktop] failed to open issue URL: ${message}\n`);
    });
    if (result.overflow) {
        void dialog.showMessageBox({
            type: 'info',
            title: tr('report.title'),
            message: tr('report.tooLong'),
            detail: tr('report.tooLongDetail'),
            buttons: [tr('app.ok')],
        });
    }
}

/**
 * Open the fixed-size, dark-shell Report an Issue… modal owned by the main
 * window. Focus an already-open modal rather than stacking two.
 */
function openReportIssueModal(): void {
    registerReportIssueIpc();
    if (reportIssueModalWindow && !reportIssueModalWindow.isDestroyed()) {
        reportIssueModalWindow.focus();
        return;
    }
    const modal = new BrowserWindow({
        width: 520,
        height: 560,
        parent: mainWindow ?? undefined,
        modal: true,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        show: false,
        backgroundColor: '#0d1117',
        title: tr('report.title'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    modal.setMenuBarVisibility(false);
    modal.once('ready-to-show', () => {
        if (!modal.isDestroyed()) {
            modal.show();
        }
    });
    modal.on('closed', () => {
        reportIssueModalWindow = null;
    });
    void modal.loadURL(reportIssueDataUrl({ environment: currentReportIssueEnvironment() }));
    reportIssueModalWindow = modal;
}

/** Close the Report an Issue… modal if it is still open. */
function closeReportIssueModal(): void {
    if (reportIssueModalWindow && !reportIssueModalWindow.isDestroyed()) {
        reportIssueModalWindow.close();
    }
    reportIssueModalWindow = null;
}

// ─── AC-01/03/04: Windows-only Dev Tunnel wiring ────────────────────────────
//
// All logic lives in the shared `devtunnel-glue.ts` module — config reads,
// cluster caching, menu snapshots, error dialogs, notifications, modal
// lifecycle, start/stop, and config persistence. This block only creates the
// glue instance with the CoC Desktop–specific deps (data dir, log prefix,
// Electron APIs) and wires it into `setupApplicationMenu` and `bootstrap`.

/**
 * Teams message notifications and the unread badge, from the local server's
 * EventService messages stream. Off by itself when Teams chats are not set up.
 */
function startTeamsNotifications(serverUrl: string): void {
    messagesNotifier?.stop();
    messagesNotifier = startMessagesNotifier({
        baseUrl: serverUrl,
        show: ({ title, body, onClick }) => {
            const notification = new Notification({ title, body, silent: false });
            notification.on('click', onClick);
            if (Notification.isSupported()) notification.show();
            return { close: () => notification.close() };
        },
        setBadge: count => { app.setBadgeCount(count); },
        isFocused: () => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused(),
        openChat: conversationId => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            mainWindow.show();
            mainWindow.focus();
            const hash = messagesChatHash(conversationId);
            mainWindow.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify(hash)}`).catch(() => undefined);
        },
        log: line => process.stdout.write(`${line}\n`),
    });
}

/**
 * Project notifications (a thread needs input, a turn finished), from the
 * local server's EventService stream, filtered there by each project's
 * Notifications switches. Shown only while the window is not focused.
 */
function startProjectNotifications(serverUrl: string): void {
    projectNotifier?.stop();
    projectNotifier = startProjectNotifier({
        baseUrl: serverUrl,
        show: ({ title, body, onClick }) => {
            const notification = new Notification({ title, body, silent: false });
            notification.on('click', onClick);
            if (Notification.isSupported()) notification.show();
            return { close: () => notification.close() };
        },
        isFocused: () => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused(),
        openHash: hash => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            mainWindow.show();
            mainWindow.focus();
            mainWindow.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify(hash)}`).catch(() => undefined);
        },
        log: line => process.stdout.write(`${line}\n`),
    });
}

/** Select once at startup for pre-attach port lookup, hosting and the owned server. */
function getDevTunnelGlue(): DevTunnelGlue {
    if (!devTunnel) {
        const profilePath = process.env.SHORTCUTS_PROFILE;
        const profile = selectDevTunnelProfile({ profileFile: profilePath || undefined });
        devTunnelProfileFile = profilePath ? path.resolve(profilePath) : undefined;
        devTunnel = createDevTunnelGlue({
            profile,
            dataDir: () => defaultDataDir(),
            logPrefix: '[coc-desktop]',
            rebuildMenu: () => setupApplicationMenu(),
            getServerPort: () => serverHandle?.port,
            getParentWindow: () => mainWindow,
            preloadPath: path.join(__dirname, 'preload.js'),
            electron: {
                showMessageBox: (options) => dialog.showMessageBox(options),
                showNotification: (title, body) => new Notification({ title, body }).show(),
                isNotificationSupported: () => Notification.isSupported(),
                ipcMainOn: (channel, listener) => ipcMain.on(channel, listener),
                clipboard: { writeText: (text) => clipboard.writeText(text) },
                createBrowserWindow: (options) => new BrowserWindow(options),
                onSystemWake: (listener) => {
                    powerMonitor.on('resume', () => listener('resume'));
                    powerMonitor.on('unlock-screen', () => listener('unlock-screen'));
                },
            },
        });
    }
    return devTunnel;
}

/**
 * Construct the host manager once the CoC server + port are known, then rebuild
 * the menu and auto-start when enabled. Called only on win32, AFTER the SPA is
 * shown. The Configure… modal's open handler is wired to the main window.
 */
function setupDevTunnel(port: number): void {
    getDevTunnelGlue().setup(port);
}

/**
 * Fix 2: install the rotating on-disk log for this process as early as possible
 * so even the earliest `[coc-desktop]` startup lines are captured. The console
 * tee preserves the original terminal output (so the `npm start` dev flow is
 * unchanged), and the file lives alongside the server's `*.ndjson` logs under
 * `<dataDir>/logs`. Best-effort: a logging failure must never block boot.
 */
function installDesktopFileLogging(): void {
    if (desktopLogger) {
        return;
    }
    try {
        const logDir = resolveDesktopLogDir(defaultDataDir());
        desktopLogger = createRotatingFileLogger({
            filePath: path.join(logDir, DESKTOP_LOG_FILENAME),
        });
        installConsoleTee({ logger: desktopLogger });
    } catch {
        /* logging is a diagnostic nicety — never fatal */
    }
}

/**
 * AC-01: register the system-wide screenshot-capture accelerator exactly once,
 * on app ready. Pressing it (even when CoC is unfocused/backgrounded) runs
 * {@link startScreenshotCapture}. Registration is best-effort — if the combo is
 * already taken the helper logs a warning and we carry on, never crashing. The
 * accelerator is released on `will-quit` (see below).
 */
function setupScreenshotShortcut(): void {
    if (screenshotShortcutRegistered) {
        return;
    }
    screenshotShortcutRegistered = true;
    registerScreenshotShortcut(globalShortcut, {
        // The capture flow is async (permission check → capture → overlay); it
        // swallows its own errors, so fire-and-forget can never reject here.
        onTrigger: () => void startScreenshotCapture(),
        onWarn: (message) => process.stderr.write(`${message}\n`),
    });
}

/** CoC name, version, copyright and icon instead of Electron's own atom and version. */
function setupAboutPanel(): void {
    app.setAboutPanelOptions(
        buildAboutPanelOptions({
            version: readDesktopVersion(__dirname),
            iconPath: resolveIconPath(__dirname, process.resourcesPath),
            electronVersion: process.versions.electron,
            platform: process.platform,
            elevation: getElevation(),
        }),
    );
}

async function bootstrap(): Promise<void> {
    // Fix 2: capture main-process + forked-server output to disk before anything
    // else runs, so a terminal-less packaged launch is still diagnosable.
    installDesktopFileLogging();

    setupDesktopLanguage(defaultDataDir(), () => {
        setupAboutPanel();
        setupApplicationMenu();
        updateTrayMenu();
    });
    setupAboutPanel();

    // Record the privilege level in the log too — elevation changes what the
    // forked server and agent CLIs can touch on disk, so it matters for triage.
    process.stdout.write(`[coc-desktop] elevation: ${getElevation()}\n`);

    // AC-01: install the native application menu (with "Check for Updates…")
    // before any window paints, so the menu bar is correct from first show.
    setupApplicationMenu();

    // Register the find-in-page IPC handlers before any window loads, so the
    // injected find bar can talk to the main process as soon as it appears.
    registerFindBarIpc();

    // The SPA reports its theme so guest pages' prefers-color-scheme follows it.
    registerNativeThemeIpc();

    // Same for the pop-out address bar: its chrome strip talks to the main
    // process the moment a pop-out window is built.
    registerPopOutIpc();

    // Browser and HTML tabs share owner-validated hosting and guest authorization.
    registerBrowserViewIpc();
    registerDesktopSettingsIpc();
    registerExtensionCanvasIpc(() => serverHandle?.url);

    // AC-01: bind the global screenshot-capture accelerator on app ready, so the
    // hotkey works even before/without the main window being focused.
    setupScreenshotShortcut();

    // AC-04: let the screenshot host reach the main SPA window (a module-level
    // `let`, read lazily) so a finished screenshot can be pushed onto the active
    // chat draft — the chat-attach sink of the three-sink finish.
    setScreenshotMainWindowProvider(() => mainWindow);

    // macOS: set the dock icon early (BrowserWindow `icon` is ignored by macOS).
    // Only override when the real icon file resolves — otherwise leave the dock
    // showing the app bundle's `.icns` (set by electron-builder) rather than
    // stamping the tiny placeholder glyph over it.
    if (process.platform === 'darwin' && app.dock) {
        const iconPath = resolveIconPath(__dirname, process.resourcesPath);
        if (iconPath) {
            const dockIcon = nativeImage.createFromPath(iconPath);
            if (!dockIcon.isEmpty()) {
                app.dock.setIcon(dockIcon);
            }
        }
    }

    // Show the loading splash immediately, before the (slower) server boot.
    splashWindow = createSplashWindow();
    await startServer();
}

/** Attach to or start the server and show it, or the error. `env` is added to a server we start. */
async function startServer(env?: NodeJS.ProcessEnv): Promise<void> {
    try {
        // Validate supplied profiles on every platform before attach or server startup.
        const tunnel = getDevTunnelGlue();
        const devTunnelConfig = process.platform === 'win32'
            ? tunnel.readConfigSafe()
            : undefined;
        const devTunnelPort = devTunnelConfig?.enabled
            ? await tunnel.readHttpPort()
            : undefined;
        // AC-02: attach to an already-running CoC server, or fork our own
        // against the shared ~/.coc data dir. Fix 2: when we start our own server,
        // tee its stdout/stderr into the desktop log (packaged/no-TTY only).
        // Read once per start: a saved change applies on the next app start.
        const executableSearchPaths = readExecutableSearchPaths(defaultDataDir()).paths;
        // Through coc-server, the Rust front (server-front.ts). It throws when coc-server
        // is not bundled, and the error is shown below: the server is never forked instead.
        const frontBinary = rustFrontBinary(process.env, () =>
            (require('@plusplusoneplusplus/coc-native') as typeof import('@plusplusoneplusplus/coc-native')).findCocServerBinary());
        const startOptions: AttachOrStartOptions = {
            attachPort: devTunnelPort,
            tunnelProfileFile: devTunnelProfileFile,
            executableSearchPaths,
            frontBinary,
            env,
            onServerOutput: desktopLogger
                ? (chunk) => desktopLogger?.write(chunk)
                : undefined,
            onDatabaseMove: () => {
                if (splashWindow && !splashWindow.isDestroyed()) {
                    void splashWindow.loadURL(splashDataUrl({ phase: 'loading', message: tr('app.movingChats') }));
                }
            },
        };
        serverHandle = await attachOrStart(startOptions);
        const { url } = serverHandle;
        restartOnRequest(serverHandle, startOptions, {
            isQuitting: () => isQuitting,
            onRestarted: () => process.stdout.write(`[coc-desktop] server restarted at ${url}\n`),
            onFailed: (err) => {
                const message = err instanceof Error ? err.message : String(err);
                process.stderr.write(`[coc-desktop] failed to restart CoC server: ${message}\n`);
                showSplashError(tr('app.failedToRestartServer', { error: message }));
            },
        });
        serverPathsStatus = serverHandle.started
            ? { ownership: 'owned', appliedPaths: executableSearchPaths }
            : { ownership: 'external', appliedPaths: null };
        process.stdout.write(
            `[coc-desktop] server ${!serverHandle.started ? 'attached (external)' : serverHandle.requestShutdown ? 'started (through coc-server)' : 'started (forked)'} at ${serverHandle.url}\n`,
        );
        if (!serverHandle.started && devTunnelProfileFile) {
            process.stderr.write('[coc-desktop] External server profile is unchanged. Start it with the matching SHORTCUTS_PROFILE for consistent tunnel pairing.\n');
        }
        // AC-03: render the live SPA served from 127.0.0.1.
        await showServedSpa(serverHandle.url);
        void refreshMcpServerMenuState();
        startTeamsNotifications(serverHandle.url);
        startProjectNotifications(serverHandle.url);
        // AC-05: a tray to show/hide + quit, now that a window exists.
        createTray();
        // AC-01/03/04 (Windows only): construct the DevTunnel host manager and,
        // when enabled, auto-start it — fire-and-forget, AFTER the SPA is shown so
        // remote exposure never blocks or delays the local window.
        if (process.platform === 'win32') {
            setupDevTunnel(serverHandle.port);
        }
        // AC-06: warn (non-blocking) about any missing agent CLI now that the
        // window is up. The app is already usable regardless of the outcome.
        runAgentPreflight();
        // In-app update check: only for packaged builds (a dev run has no
        // meaningful release to compare against). Fire-and-forget; never blocks.
        if (app.isPackaged) {
            void recoverUpdateThenCheck();
        }
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[coc-desktop] failed to start CoC server: ${message}\n`);
        showSplashError(tr('app.failedToStartServer', { error: message }), err instanceof ChatDatabaseError);
    }
}

// AC-05: single-instance lock. A second launch must focus the existing window
// instead of opening a new app (and a second embedded server).
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        focusMainWindow();
    });

    app.whenReady().then(bootstrap);
}

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length > 0) {
        return;
    }
    // Re-open the window without re-booting the server if one already exists.
    if (serverHandle) {
        void showServedSpa(serverHandle.url);
    } else {
        void bootstrap();
    }
});

// AC-05: on quit, drain a server WE started; detach (leave running) one we only
// attached to. Intercept once, run the async drain, then let the quit proceed.
app.on('before-quit', (event) => {
    if (isQuitting) {
        return;
    }
    if (!confirmBrowserDemoQuit()) {
        event.preventDefault();
        return;
    }
    // AC-03: always stop the Desktop-owned tunnel process on quit, whether the
    // CoC server was started or only attached. `dispose()` reaps the host tree
    // but does NOT persist `enabled: false`, so the next launch can auto-start.
    // The tunnel manager holds no server reference.
    devTunnel?.dispose();
    event.preventDefault();
    isQuitting = true;
    autoUpdater?.dispose();
    disposeExtensionCanvasIpc();
    void Promise.all([
        disposeBrowserViews()
            .catch(error => console.error('[coc-desktop] Browser shutdown failed:', error)),
        // Abort an in-app update download and remove deferred update files.
        updateCoordinator?.dispose()
            .catch(error => console.error('[coc-desktop] Update cleanup failed:', error)),
    ])
        .then(() => serverHandle?.started ? shutdownServer(serverHandle) : 'detached')
        .then((outcome) => {
            process.stdout.write(`[coc-desktop] server shutdown on quit: ${outcome}\n`);
        })
        .catch(error => console.error('[coc-desktop] Shutdown failed:', error))
        .finally(() => {
            serverHandle = null;
            app.quit();
        });
});

// AC-01: release the global capture accelerator as the app tears down. Electron
// recommends unregistering global shortcuts on `will-quit`; since the capture
// hotkey is our only one, `unregisterAll` is safe and cannot affect anything else.
app.on('will-quit', () => {
    messagesNotifier?.stop();
    messagesNotifier = null;
    projectNotifier?.stop();
    projectNotifier = null;
    unregisterScreenshotShortcut(globalShortcut);
});

app.on('window-all-closed', () => {
    // Quit on all platforms except macOS, where apps typically stay resident.
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
