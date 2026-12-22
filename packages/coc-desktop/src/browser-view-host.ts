import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, shell, type WebContents } from 'electron';
import * as path from 'node:path';
import { defaultDataDir } from './server-controller';
import { browserProfilePath, readBrowserEngine, writeBrowserEngine, readBrowserPageZoom, writeBrowserPageZoom, readBrowserClickOnce, writeBrowserClickOnce } from './browser-preferences';
import { activateClickOnce, ClickOnceError } from './browser-clickonce';
import { BrowserHostManager } from './browser-host-manager';
import { BrowserAnnotationBridge, BROWSER_ANNOTATION_COMMAND_CHANNEL, BROWSER_ANNOTATION_EVENT_CHANNEL } from './browser-annotation-bridge';
import { BROWSER_DEMO_COMMAND_CHANNEL, runBrowserDemoCommand } from './browser-demo-recorder';
import { ControlDeadline } from '@plusplusoneplusplus/coc/browser-control';
import { BrowserDownloadStore, DOWNLOADS_QUERY_CHANNEL, DOWNLOADS_ACTION_CHANNEL, DOWNLOADS_CHANGED_CHANNEL } from './browser-downloads';
import { BrowserHistoryStore, sanitizeHistoryUrl } from './browser-history';
import { BrowserFavoritesStore } from './browser-favorites';
import { ElectronBrowserHost } from './electron-browser-host';
import { ElectronFilePreviewHost } from './file-preview-host';
import { installBrowserWebviewGuard, isBrowserAppUrl, isBrowserEmbedder, registerBrowserEmbedder as registerEmbedder } from './browser-webview-guard';
import { WebView2BrowserHost } from './webview2-browser-host';
import { WkWebViewBrowserHost } from './wkwebview-browser-host';
import { toHtmlPageViewBounds } from './html-page-policy';
import { BROWSER_CONTROL_TAKEOVER_CHANNEL, BROWSER_CONTROL_COMMAND_CHANNEL, BROWSER_CONTROL_CANCEL_CHANNEL, BROWSER_CONTROL_RELEASE_FRAMES_CHANNEL, BROWSER_CONTROL_REMOVE_CURSORS_CHANNEL, BROWSER_CONTROL_SCOPE_CHANNEL, BROWSER_CONTROL_RETAIN_CHANNEL, BROWSER_CONTROL_REVEAL_CHANNEL, BROWSER_CONTROL_FINISH_CHANNEL, BROWSER_CONTROL_VISIBLE_CHANNEL, BROWSER_CONTROL_NAVIGATION_DECISION_CHANNEL, validateBrowserCommandRequest, validateBrowserControlPlacement } from './browser-control-command';
import {
    BROWSER_ADDRESS_MENU_CHANNEL,
    BROWSER_CLICKONCE_SET_CHANNEL,
    BROWSER_HISTORY_QUERY_CHANNEL, BROWSER_HISTORY_SUGGEST_CHANNEL, BROWSER_HISTORY_DELETE_CHANNEL, BROWSER_HISTORY_CLEAR_CHANNEL,
    BROWSER_HISTORY_RECORDING_CHANNEL, BROWSER_HISTORY_CHANGED_CHANNEL, BROWSER_HISTORY_MOST_VISITED_CHANNEL,
    BROWSER_FAVORITES_QUERY_CHANNEL, BROWSER_FAVORITES_ADD_CHANNEL, BROWSER_FAVORITES_REMOVE_CHANNEL, BROWSER_FAVORITES_CHANGED_CHANNEL,
    BROWSER_IMPORT_COOKIES_CHANNEL, BROWSER_SHARE_SIGN_IN_CHANNEL, BROWSER_SITE_INFO_CHANNEL, BROWSER_CLEAR_DATA_CHANNEL, BROWSER_OPEN_EXTERNAL_CHANNEL, BROWSER_PREFERENCES_CHANGED_CHANNEL,
    BROWSER_PREFERENCES_GET_CHANNEL, BROWSER_PREFERENCES_SET_CHANNEL, BROWSER_PAGE_ZOOM_SET_CHANNEL, BROWSER_VIEW_CLOSE_CHANNEL,
    BROWSER_VIEW_HIDE_CHANNEL, BROWSER_VIEW_NAV_CHANNEL, BROWSER_VIEW_NAVIGATE_CHANNEL,
    BROWSER_VIEW_OPEN_CHANNEL, BROWSER_VIEW_ADOPT_CHANNEL, BROWSER_VIEW_SET_BOUNDS_CHANNEL,
    BROWSER_VIEW_FOCUS_CHANNEL,
    BROWSER_HOST_FOCUS_CHANNEL,
    BROWSER_TAB_SHORTCUTS_SET_CHANNEL,
    BROWSER_VIEW_OPEN_EXTERNAL_CHANNEL,
    isBrowserEngine, isBrowserNavAction, validateBrowserUrl,
} from './browser-view-policy';

let manager: BrowserHostManager | undefined;
let annotations: BrowserAnnotationBridge | undefined;
let downloads: BrowserDownloadStore | undefined;
let favorites: BrowserFavoritesStore | undefined;
let historyMaintenance: ReturnType<typeof setInterval> | undefined;
const owners = new Map<number, BrowserWindow>();
const controlRequests = new Map<number, Map<string, { controller: AbortController; sessionKey: string }>>();

function cancelControl(ownerId: number, includeOwned = true): void {
    manager?.finishControl(ownerId, undefined, includeOwned);
    for (const { controller } of controlRequests.get(ownerId)?.values() ?? []) controller.abort(new Error('CoC desktop window closed or workspace changed during browser command'));
    controlRequests.delete(ownerId);
}

/** Abort a window's requests whose owner session is not kept by `keep`. */
function cancelScopedControl(ownerId: number, keep: (sessionKey: string) => boolean): void {
    for (const { controller, sessionKey } of controlRequests.get(ownerId)?.values() ?? []) {
        if (!keep(sessionKey)) controller.abort(new Error('CoC desktop window closed or workspace changed during browser command'));
    }
}

export function registerBrowserEmbedder(window: BrowserWindow, url: string): void {
    registerEmbedder(window, url);
    wireOwner(window);
}

function broadcastDownloads(): void {
    for (const window of owners.values()) {
        if (window.isDestroyed() || window.webContents.isDestroyed() || !isBrowserEmbedder(window.webContents)) continue;
        try { window.webContents.send(DOWNLOADS_CHANGED_CHANNEL); } catch { /* destroyed during broadcast */ }
    }
}

function broadcastInvalidation(channel: string): void {
    for (const window of owners.values()) {
        if (window.isDestroyed() || window.webContents.isDestroyed() || !isBrowserEmbedder(window.webContents)) continue;
        try { window.webContents.send(channel); }
        catch (error) { console.error(`[coc-desktop] Browser notification failed on ${channel}:`, error); }
    }
}

function ownWindow(sender: WebContents): BrowserWindow | null {
    const window = BrowserWindow.fromWebContents(sender);
    return window && !window.isDestroyed() && window.webContents === sender ? window : null;
}

function confirmDiscardBrowserDemos(window?: BrowserWindow): boolean {
    const drafts = manager?.demos.unsent(window?.webContents.id) ?? [];
    if (!drafts.length) return true;
    const options = {
        type: 'warning' as const, title: 'Unsent browser demos',
        message: `Discard ${drafts.length === 1 ? 'the unsent browser demo' : `${drafts.length} unsent browser demos`}?`,
        detail: 'Recordings and review edits are kept only in memory. Closing, reloading or quitting deletes them. Cancel to return and send or discard them yourself.',
        buttons: ['Cancel', 'Discard demos and continue'], defaultId: 0, cancelId: 0, noLink: true,
    };
    return (window ? dialog.showMessageBoxSync(window, options) : dialog.showMessageBoxSync(options)) === 1;
}

/** Check every owning window before shutdown disposes its memory-only demos. */
export function confirmBrowserDemoQuit(): boolean {
    return confirmDiscardBrowserDemos();
}

function wireOwner(window: BrowserWindow): void {
    const id = window.webContents.id;
    if (owners.has(id)) { return; }
    owners.set(id, window);
    const failed = (error: unknown) => console.error('[coc-desktop] Browser cleanup failed:', error);
    let closeApproved = false;
    window.on('close', event => {
        closeApproved = false;
        if (!manager?.demos.unsent(id).length) return;
        closeApproved = confirmDiscardBrowserDemos(window);
        if (!closeApproved) event.preventDefault();
    });
    window.webContents.on('will-prevent-unload', event => {
        const approved = closeApproved;
        closeApproved = false;
        if (approved || manager?.demos.unsent(id).length && confirmDiscardBrowserDemos(window)) {
            event.preventDefault();
        }
    });
    // Reload closes guests without emitting onClosed into the next SPA document.
    window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) { annotations?.clearOwner(id); closeApproved = false; cancelControl(id); manager?.bindControlScope(id, null, null); void manager?.reloadOwner(id).catch(failed); }
    });
    window.webContents.on('render-process-gone', () => {
        annotations?.clearOwner(id);
        cancelControl(id);
        manager?.bindControlScope(id, null, null);
        void manager?.reloadOwner(id).catch(failed);
    });
    window.once('closed', () => { annotations?.clearOwner(id); cancelControl(id); manager?.bindControlScope(id, null, null); void manager?.closeOwner(id).catch(failed); owners.delete(id); });
}

export function registerBrowserViewIpc(dataDir = defaultDataDir()): void {
    if (manager) { return; }
    installBrowserWebviewGuard();
    downloads = new BrowserDownloadStore(dataDir, broadcastDownloads);
    const downloadOwnerCurrent = (ownerId: number) => {
        const window = owners.get(ownerId);
        return !!window && !window.isDestroyed() && !window.webContents.isDestroyed() && isBrowserEmbedder(window.webContents);
    };
    // Native engines ask main for every destination; the page never picks the path.
    const chooseDownload = async (ownerId: number, filename: string) => {
        if (!downloadOwnerCurrent(ownerId)) return;
        const window = owners.get(ownerId)!;
        const result = await dialog.showSaveDialog(window, {
            title: 'Save browser download',
            defaultPath: path.join(app.getPath('downloads'), filename),
            properties: ['showOverwriteConfirmation', 'createDirectory'],
        });
        if (result.canceled || !downloadOwnerCurrent(ownerId) || owners.get(ownerId) !== window) return;
        return result.filePath;
    };
    const webview2 = new WebView2BrowserHost(browserProfilePath(dataDir, 'webview2'), downloads, chooseDownload, downloadOwnerCurrent);
    const wkwebview = new WkWebViewBrowserHost(browserProfilePath(dataDir, 'wkwebview'), downloads, chooseDownload, downloadOwnerCurrent);
    const history = new BrowserHistoryStore(dataDir, Date.now, () => broadcastInvalidation(BROWSER_HISTORY_CHANGED_CHANNEL));
    const favoriteStore = favorites = new BrowserFavoritesStore(dataDir, Date.now, () => broadcastInvalidation(BROWSER_FAVORITES_CHANGED_CHANNEL));
    historyMaintenance = setInterval(() => {
        void history.pruneExpired().catch(error => console.error('[coc-desktop] Browser history maintenance failed:', error));
    }, 60 * 60 * 1000);
    historyMaintenance.unref();
    manager = new BrowserHostManager({
        isAppUrl: isBrowserAppUrl,
        clickOnce: {
            enabled: () => readBrowserClickOnce(dataDir),
            ownerCurrent: ownerId => {
                const window = owners.get(ownerId);
                return !!window && !window.isDestroyed() && !window.webContents.isDestroyed() && isBrowserEmbedder(window.webContents);
            },
            activate: url => {
                if (process.platform !== 'win32' || process.arch !== 'x64') throw new ClickOnceError('unsupported');
                return activateClickOnce(url, () =>
                    (require('@plusplusoneplusplus/coc-native') as typeof import('@plusplusoneplusplus/coc-native')).loadWebView2Binary());
            },
            report: (ownerId, message) => {
                const window = owners.get(ownerId);
                if (!window || window.isDestroyed() || !isBrowserEmbedder(window.webContents)) return;
                void dialog.showMessageBox(window, {
                    type: 'info', title: 'ClickOnce activation', message, buttons: ['OK'], noLink: true,
                }).catch(() => console.error('[coc-desktop] ClickOnce notification failed.'));
            },
        },
        richClipboard: clipboard,
        history,
        hosts: {
            electron: new ElectronBrowserHost(browserProfilePath(dataDir, 'electron'), downloads),
            webview2,
            wkwebview,
        },
        fileHost: new ElectronFilePreviewHost(downloads),
        getDefault: () => readBrowserEngine(dataDir),
        saveDefault: engine => writeBrowserEngine(dataDir, engine),
        getPageZoom: () => readBrowserPageZoom(dataDir),
        savePageZoom: percent => writeBrowserPageZoom(dataDir, percent),
        send: (id, channel, payload) => {
            const window = owners.get(id);
            if (!window || window.isDestroyed() || window.webContents.isDestroyed() || !isBrowserEmbedder(window.webContents)) { return; }
            if (channel === BROWSER_CONTROL_REVEAL_CHANNEL && (payload as { background?: boolean }).background !== true) {
                if (!isBrowserEmbedder(window.webContents)) return;
                window.show();
                window.focus();
            }
            window.webContents.send(channel, payload);
        },
        changed: () => {
            for (const window of owners.values()) {
                if (!window.isDestroyed()) { window.webContents.send(BROWSER_PREFERENCES_CHANGED_CHANNEL); }
            }
        },
    });
    annotations = new BrowserAnnotationBridge(manager);
    // Every history operation requires the exact registered SPA main document.
    const historyWindow = (event: Electron.IpcMainInvokeEvent) =>
        event.senderFrame === event.sender.mainFrame && isBrowserEmbedder(event.sender) ? ownWindow(event.sender) : null;
    ipcMain.handle(DOWNLOADS_QUERY_CHANNEL, async event => {
        if (!historyWindow(event)) return { ok: false, reason: 'no-window' };
        const result = await downloads!.query();
        return historyWindow(event) ? result : { ok: false, reason: 'no-window' };
    });
    ipcMain.handle(DOWNLOADS_ACTION_CHANNEL, async (event, id: unknown, action: unknown) => {
        if (!historyWindow(event)) return { ok: false, reason: 'no-window' };
        try {
            await downloads!.action(id, action, { open: file => shell.openPath(file), show: file => shell.showItemInFolder(file) }, () => !!historyWindow(event));
            return { ok: true };
        } catch (error) {
            return { ok: false, reason: error instanceof TypeError ? 'invalid' : 'unavailable',
                message: error instanceof TypeError ? error.message : 'Download action failed. The file or operation may be unavailable.' };
        }
    });
    ipcMain.handle(BROWSER_CLICKONCE_SET_CHANNEL, (event, enabled: unknown) => {
        if (!historyWindow(event)) return { ok: false, reason: 'no-window' };
        if (typeof enabled !== 'boolean') return { ok: false, reason: 'invalid' };
        if (enabled && (process.platform !== 'win32' || process.arch !== 'x64')) return { ok: false, reason: 'unsupported-platform', message: 'ClickOnce requires Windows x64.' };
        try {
            writeBrowserClickOnce(dataDir, enabled);
            for (const window of owners.values()) {
                if (!window.isDestroyed()) window.webContents.send(BROWSER_PREFERENCES_CHANGED_CHANNEL);
            }
            return { ok: true };
        } catch { return { ok: false, reason: 'storage-failed', message: 'Could not save ClickOnce preference.' }; }
    });
    ipcMain.handle(BROWSER_ADDRESS_MENU_CHANNEL, (event, hasSelection: unknown) => {
        const window = historyWindow(event);
        if (!window) return { ok: false, reason: 'no-window' };
        if (typeof hasSelection !== 'boolean') return { ok: false, reason: 'invalid' };
        const edit = (action: 'cut' | 'copy' | 'paste' | 'selectAll') => () => {
            if (!window.isDestroyed() && !event.sender.isDestroyed() && isBrowserEmbedder(event.sender)) event.sender[action]();
        };
        try {
            Menu.buildFromTemplate([
                { label: 'Cut', enabled: hasSelection, click: edit('cut') },
                { label: 'Copy', enabled: hasSelection, click: edit('copy') },
                { label: 'Paste', click: edit('paste') },
                { type: 'separator' },
                { label: 'Select All', click: edit('selectAll') },
            ]).popup({ window });
            return { ok: true };
        } catch {
            return { ok: false, reason: 'unavailable', message: 'Address menu unavailable. Use the keyboard to copy or edit.' };
        }
    });
    ipcMain.handle(BROWSER_CONTROL_SCOPE_CHANNEL, (event, workspaceId: unknown, sessionKey: unknown) => {
        if (!historyWindow(event)) throw new Error('Browser control requires a registered SPA main frame');
        const retained = manager!.retainedSessionKeys(event.sender.id);
        if (retained.size === 0) cancelControl(event.sender.id, false);
        else {
            // Retained background scopes keep their in-flight requests and activity across a workspace switch.
            manager!.finishUnretainedControl(event.sender.id);
            cancelScopedControl(event.sender.id, key => retained.has(key));
        }
        manager!.bindControlScope(event.sender.id, workspaceId, sessionKey);
        return { ownerId: event.sender.id };
    });
    ipcMain.handle(BROWSER_CONTROL_RETAIN_CHANNEL, (event, sessionKey: unknown, workspaceId: unknown) => {
        if (!historyWindow(event)) throw new Error('Browser control requires a registered SPA main frame');
        manager!.retainControlScope(event.sender.id, sessionKey, workspaceId);
        if (workspaceId === null) {
            const foreground = manager!.foregroundSessionKey(event.sender.id);
            if (foreground !== sessionKey) cancelScopedControl(event.sender.id, key => key !== sessionKey);
        }
    });
    ipcMain.handle(BROWSER_CONTROL_RELEASE_FRAMES_CHANNEL, (event, sessionKey: unknown) => {
        if (!historyWindow(event)) throw new Error('Browser control requires a registered SPA main frame');
        return manager!.releaseFrames(event.sender.id, sessionKey);
    });
    ipcMain.handle(BROWSER_CONTROL_REMOVE_CURSORS_CHANNEL, (event, routingRef: unknown) => {
        if (!historyWindow(event)) throw new Error('Browser control requires a registered SPA main frame');
        manager!.removeCursors(event.sender.id, routingRef);
    });
    ipcMain.handle(BROWSER_CONTROL_TAKEOVER_CHANNEL, (event, identity, action, note) => {
        if (!historyWindow(event)) throw new Error('Browser control requires a registered SPA main frame');
        if (action === 'policy') return manager!.setHumanTakeoverEnabled(event.sender.id, identity.routingRef, note === true);
        return manager!.humanTakeover(event.sender.id, identity, action, note);
    });
    ipcMain.handle(BROWSER_ANNOTATION_COMMAND_CHANNEL, (event, request: unknown) => {
        if (!historyWindow(event)) throw new Error('Browser annotation requires a registered SPA main frame');
        const frame = event.senderFrame;
        return annotations!.command(event.sender.id, request, notification => {
            if (event.sender.mainFrame === frame && historyWindow(event)) {
                event.sender.send(BROWSER_ANNOTATION_EVENT_CHANNEL, notification);
            }
        });
    });
    ipcMain.handle(BROWSER_DEMO_COMMAND_CHANNEL, (event, command: unknown) => {
        if (!historyWindow(event)) return { ok: false, reason: 'not-found', message: 'Browser demos require a registered SPA main frame.' };
        return runBrowserDemoCommand(manager!.demos, event.sender.id, command);
    });
    ipcMain.handle(BROWSER_CONTROL_COMMAND_CHANNEL, async (event, input: unknown, routingRef?: unknown, placementInput?: unknown) => {
        if (!historyWindow(event)) throw new Error('Browser control requires a registered SPA main frame');
        const request = validateBrowserCommandRequest(input);
        const placement = validateBrowserControlPlacement(placementInput);
        if (routingRef !== undefined && (typeof routingRef !== 'string' || !routingRef || routingRef.length > 512)) throw new TypeError('Invalid browser routing reference');
        const sessionKey = manager!.controlSessionKey(event.sender.id, request.workspaceId, routingRef);
        let requests = controlRequests.get(event.sender.id);
        if (!requests) { requests = new Map(); controlRequests.set(event.sender.id, requests); }
        if (requests.has(request.id)) throw new Error('Duplicate browser request');
        const controller = new AbortController();
        requests.set(request.id, { controller, sessionKey });
        const deadline = new ControlDeadline(60_000, () => controller.abort(new Error('Browser command timed out after 60s')));
        let aborted!: () => void;
        const cancellation = new Promise<never>((_resolve, reject) => {
            aborted = () => reject(controller.signal.reason);
            controller.signal.addEventListener('abort', aborted, { once: true });
        });
        try { return await Promise.race([manager!.executeControl(event.sender.id, request, controller.signal, sessionKey, () => deadline.hold(), placement), cancellation]); }
        finally {
            deadline.clear();
            controller.signal.removeEventListener('abort', aborted);
            requests.delete(request.id);
        }
    });
    ipcMain.on(BROWSER_CONTROL_CANCEL_CHANNEL, (event, id: unknown) => {
        if (event.senderFrame !== event.sender.mainFrame || !isBrowserEmbedder(event.sender) || !ownWindow(event.sender) || typeof id !== 'string') return;
        controlRequests.get(event.sender.id)?.get(id)?.controller.abort(new Error('Browser command cancelled'));
    });
    ipcMain.on(BROWSER_CONTROL_FINISH_CHANNEL, (event, turnId: unknown, routingRef: unknown) => {
        if (!historyWindow(event) || (turnId !== undefined && (typeof turnId !== 'string' || !turnId || turnId.length > 512))) return;
        if (routingRef !== undefined && (typeof routingRef !== 'string' || !routingRef || routingRef.length > 512)) return;
        manager!.finishControl(event.sender.id, turnId as string | undefined, true, routingRef as string | undefined);
    });
    ipcMain.on(BROWSER_CONTROL_VISIBLE_CHANNEL, (event, visible: unknown, routingRef: unknown) => {
        if (historyWindow(event) && typeof visible === 'boolean' && typeof routingRef === 'string') manager!.setControlVisible(event.sender.id, visible, routingRef);
    });
    ipcMain.on(BROWSER_CONTROL_NAVIGATION_DECISION_CHANNEL, (event, checkId: unknown, allow: unknown) => {
        if (historyWindow(event)) manager!.decideNavigation(event.sender.id, checkId, allow);
    });
    const historyHandler = (operation: (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>) =>
        async (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => {
            if (!historyWindow(event)) return { ok: false, reason: 'no-window' };
            try { return await operation(event, ...args); }
            catch (error) {
                return { ok: false, reason: error instanceof TypeError ? 'invalid' : error instanceof RangeError ? 'full' : 'storage-failed', message: String(error) };
            }
        };
    ipcMain.handle(BROWSER_HISTORY_QUERY_CHANNEL, historyHandler(async (_event, search = '', offset = 0, limit = 50) => {
        if (typeof search !== 'string' || typeof offset !== 'number' || typeof limit !== 'number') throw new TypeError('Invalid history query');
        return { ok: true, ...await history.query(search, offset, limit) };
    }));
    ipcMain.handle(BROWSER_HISTORY_SUGGEST_CHANNEL, historyHandler(async (_event, search = '') => {
        if (typeof search !== 'string') throw new TypeError('Invalid history query');
        return { ok: true, ...await history.suggest(search) };
    }));
    ipcMain.handle(BROWSER_HISTORY_MOST_VISITED_CHANNEL, historyHandler(async () => ({ ok: true, ...await history.mostVisited() })));
    ipcMain.handle(BROWSER_FAVORITES_QUERY_CHANNEL, historyHandler(async () => ({ ok: true, ...await favoriteStore.list() })));
    ipcMain.handle(BROWSER_FAVORITES_ADD_CHANNEL, historyHandler(async (_event, url, title) => {
        await favoriteStore.add(url, title);
        return { ok: true };
    }));
    ipcMain.handle(BROWSER_FAVORITES_REMOVE_CHANNEL, historyHandler(async (_event, url) => {
        await favoriteStore.remove(url);
        return { ok: true };
    }));
    ipcMain.handle(BROWSER_HISTORY_DELETE_CHANNEL, historyHandler(async (_event, url) => {
        if (!sanitizeHistoryUrl(url)) throw new TypeError('Invalid history URL');
        await history.delete(url);
        return { ok: true };
    }));
    ipcMain.handle(BROWSER_HISTORY_RECORDING_CHANNEL, historyHandler(async (_event, recording) => {
        if (typeof recording !== 'boolean') throw new TypeError('Invalid recording setting');
        await history.setRecording(recording);
        return { ok: true };
    }));
    ipcMain.handle(BROWSER_HISTORY_CLEAR_CHANNEL, historyHandler(async event => {
        const { response } = await dialog.showMessageBox(historyWindow(event)!, {
            type: 'warning', title: 'Clear browser history', message: 'Clear all browser history on this machine?',
            detail: 'This affects every workspace and desktop window. Sign-ins and open tabs are preserved.',
            buttons: ['Cancel', 'Clear history'], defaultId: 0, cancelId: 0, noLink: true,
        });
        if (!historyWindow(event)) return { ok: false, reason: 'no-window' };
        if (response !== 1) return { ok: false, reason: 'cancelled' };
        await history.clear();
        return { ok: true };
    }));
    ipcMain.handle(BROWSER_VIEW_OPEN_CHANNEL, (event, id: unknown, source: unknown, sessionKey: unknown, engine: unknown) => {
        const window = ownWindow(event.sender);
        if (!window || event.senderFrame !== event.sender.mainFrame || !isBrowserEmbedder(event.sender)) { return { ok: false, reason: 'no-window' }; }
        wireOwner(window);
        return manager!.openSource(event.sender.id, id, source, sessionKey, engine);
    });
    ipcMain.handle(BROWSER_VIEW_ADOPT_CHANNEL, (event, id: unknown, guestId: unknown) =>
        event.senderFrame === event.sender.mainFrame && isBrowserEmbedder(event.sender)
            ? manager!.adopt(event.sender.id, id, guestId) : { ok: false, reason: 'no-window' });
    ipcMain.handle(BROWSER_IMPORT_COOKIES_CHANNEL, (event, id: unknown, domain: unknown, cookies: unknown, engine: unknown) =>
        event.senderFrame === event.sender.mainFrame && isBrowserEmbedder(event.sender) && ownWindow(event.sender)
            ? manager!.importCookies(event.sender.id, id, domain, cookies, engine) : { ok: false, reason: 'no-window' });
    ipcMain.handle(BROWSER_SHARE_SIGN_IN_CHANNEL, async (event, id: unknown, sessionKey: unknown, serverName: unknown) => {
        const window = event.senderFrame === event.sender.mainFrame && isBrowserEmbedder(event.sender) && ownWindow(event.sender);
        if (!window || typeof serverName !== 'string') return { ok: false, reason: 'no-window' };
        return manager!.shareSignIn(event.sender.id, id, sessionKey, async site => {
            const server = serverName.slice(0, 100);
            const { response } = await dialog.showMessageBox(window, {
                type: 'question', title: 'Share sign-in', message: `Share your ${site} sign-in with ${server}?`,
                detail: `${server} can act as you on ${site} until you stop sharing, for 8 hours at most. Your password is not sent. Share only with a server you trust.`,
                buttons: ['Cancel', 'Share sign-in'], defaultId: 0, cancelId: 0, noLink: true,
            });
            return response === 1;
        });
    });
    ipcMain.handle(BROWSER_SITE_INFO_CHANNEL, (event, id: unknown, sessionKey: unknown) =>
        event.senderFrame === event.sender.mainFrame && isBrowserEmbedder(event.sender) && ownWindow(event.sender)
            ? manager!.siteInfo(event.sender.id, id, sessionKey) : { ok: false, reason: 'no-window' });
    ipcMain.handle(BROWSER_VIEW_NAVIGATE_CHANNEL, (event, id: unknown, url: unknown) =>
        ownWindow(event.sender) ? manager!.navigate(event.sender.id, id, url) : { ok: false, reason: 'no-window' });
    ipcMain.on(BROWSER_VIEW_NAV_CHANNEL, (event, id: unknown, action: unknown) => {
        if (ownWindow(event.sender) && isBrowserNavAction(action)) { void manager!.nav(event.sender.id, id, action); }
    });
    ipcMain.on(BROWSER_VIEW_SET_BOUNDS_CHANNEL, (event, id: unknown, rect: unknown) => {
        const window = ownWindow(event.sender);
        if (window) { void manager!.bounds(event.sender.id, id, toHtmlPageViewBounds(rect, event.sender.getZoomFactor())); }
    });
    ipcMain.on(BROWSER_VIEW_HIDE_CHANNEL, (event, id: unknown) => {
        if (ownWindow(event.sender)) { void manager!.bounds(event.sender.id, id, null); }
    });
    ipcMain.on(BROWSER_VIEW_FOCUS_CHANNEL, (event, id: unknown) => {
        if (ownWindow(event.sender)) { void manager!.command(event.sender.id, id, view => view.focus()); }
    });
    ipcMain.on(BROWSER_TAB_SHORTCUTS_SET_CHANNEL, (event, enabled: unknown) => {
        if (typeof enabled === 'boolean' && event.senderFrame === event.sender.mainFrame && isBrowserEmbedder(event.sender) && ownWindow(event.sender)) {
            manager!.setTabShortcuts(event.sender.id, enabled);
        }
    });
    ipcMain.on(BROWSER_HOST_FOCUS_CHANNEL, event => {
        const window = ownWindow(event.sender);
        if (window) {
            window.webContents.focus();
            void webview2.focusOwner(event.sender.id).catch(error => console.error('[coc-desktop] Browser focus handoff failed:', error));
            void wkwebview.focusOwner(event.sender.id).catch(error => console.error('[coc-desktop] Browser focus handoff failed:', error));
        }
    });
    ipcMain.on(BROWSER_VIEW_CLOSE_CHANNEL, (event, id: unknown) => {
        if (ownWindow(event.sender)) { void manager!.close(event.sender.id, id).catch(error => console.error('[coc-desktop] Browser close failed:', error)); }
    });
    ipcMain.handle(BROWSER_OPEN_EXTERNAL_CHANNEL, async (event, url: unknown) => {
        const check = validateBrowserUrl(url);
        if (!ownWindow(event.sender) || !check.ok) { return false; }
        try { await shell.openExternal(check.url); return true; }
        catch (error) { console.error('[coc-desktop] Browser external-open failed:', error); return false; }
    });
    ipcMain.on(BROWSER_VIEW_OPEN_EXTERNAL_CHANNEL, (event, id: unknown) => {
        if (ownWindow(event.sender)) { void manager!.openExternal(event.sender.id, id, url => shell.openExternal(url)); }
    });
    ipcMain.handle(BROWSER_PREFERENCES_GET_CHANNEL, event => {
        const window = ownWindow(event.sender);
        if (!window) { throw new Error('Browser preferences require a desktop window.'); }
        wireOwner(window);
        return manager!.preferences().then(preferences => ({ ...preferences,
            clickOnce: { enabled: readBrowserClickOnce(dataDir), supported: process.platform === 'win32' && process.arch === 'x64' },
        }));
    });
    ipcMain.handle(BROWSER_PREFERENCES_SET_CHANNEL, (event, engine: unknown) =>
        ownWindow(event.sender) ? manager!.select(engine) : { ok: false, reason: 'no-window' });
    ipcMain.handle(BROWSER_PAGE_ZOOM_SET_CHANNEL, (event, percent: unknown) =>
        event.senderFrame === event.sender.mainFrame && isBrowserEmbedder(event.sender) && ownWindow(event.sender)
            ? manager!.setPageZoom(percent) : { ok: false, reason: 'no-window' });
    ipcMain.handle(BROWSER_CLEAR_DATA_CHANNEL, async (event, engine: unknown) => {
        const window = historyWindow(event);
        if (!window) { return { ok: false, reason: 'no-window' }; }
        if (!isBrowserEngine(engine)) { return { ok: false, reason: 'bad-engine' }; }
        const label = engine === 'electron' ? 'Electron' : 'WebView2';
        const { response } = await dialog.showMessageBox(window, {
            type: 'warning', title: `Clear ${label} browser data`,
            message: `Close all ${label} browser tabs and clear sign-ins?`,
            detail: 'This affects every workspace and desktop window. Cookies, cache and site storage will be cleared. The other browser engine and CoC application data are not affected.',
            buttons: ['Cancel', 'Close tabs and clear data'], defaultId: 0, cancelId: 0, noLink: true,
        });
        if (!historyWindow(event)) return { ok: false, reason: 'no-window' };
        return response === 1 ? manager!.clear(engine) : { ok: false, reason: 'cancelled' };
    });
}

export async function disposeBrowserViews(): Promise<void> {
    annotations?.dispose();
    for (const ownerId of controlRequests.keys()) cancelControl(ownerId);
    clearInterval(historyMaintenance);
    historyMaintenance = undefined;
    // Retire downloads before source guests; terminal callbacks cannot mark shutdown transfers completed.
    await downloads?.dispose();
    await favorites?.flush();
    await manager?.dispose();
}
