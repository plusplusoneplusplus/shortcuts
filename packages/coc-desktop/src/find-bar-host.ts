/**
 * CoC Desktop — find-bar host (main-process side).
 *
 * Owns the per-window find-bar WebContentsView and the find-in-page IPC. The
 * bar page itself (`buildFindBarHtml`) lives in its own webContents pinned to
 * the window's top-right, so the searched SPA or canvas never contains the query
 * text — see the rationale in `find-in-page.ts`.
 *
 * Routing is covered by mocked WebContents tests and the live Electron harness.
 */

import * as path from 'path';
import { BrowserWindow, WebContentsView, ipcMain, type WebContents } from 'electron';
import {
    FIND_IN_PAGE_CHANNEL,
    STOP_FIND_IN_PAGE_CHANNEL,
    FIND_RESULT_CHANNEL,
    OPEN_FIND_BAR_CHANNEL,
    CLOSE_FIND_BAR_CHANNEL,
    FIND_BAR_WIDTH,
    FIND_BAR_HEIGHT,
    FIND_BAR_MARGIN,
    FIND_BAR_TOP,
    buildFindBarHtml,
    buildFindShortcutScript,
} from './find-in-page';

interface FindBarEntry {
    win: BrowserWindow;
    view: WebContentsView;
    shown: boolean;
    target: WebContents;
    requestId?: number;
    guests: Set<() => void>;
}

/** Keyed by the owning SPA webContents id; guests never gain renderer IPC access. */
const entriesByTargetId = new Map<number, FindBarEntry>();
/** Keyed by the find-bar view's webContents id. */
const entriesByBarId = new Map<number, FindBarEntry>();

let ipcRegistered = false;

function positionFindBar(entry: FindBarEntry): void {
    const [width] = entry.win.getContentSize();
    entry.view.setBounds({
        x: Math.max(0, width - FIND_BAR_WIDTH - FIND_BAR_MARGIN),
        y: FIND_BAR_TOP,
        width: FIND_BAR_WIDTH,
        height: FIND_BAR_HEIGHT,
    });
}

function showFindBar(entry: FindBarEntry): void {
    positionFindBar(entry);
    if (!entry.shown) {
        entry.win.contentView.addChildView(entry.view);
        entry.shown = true;
    }
    entry.view.webContents.focus();
    // Focus + select the query; re-runs it so highlights return on reopen.
    entry.view.webContents
        .executeJavaScript('window.__cocFindBarFocus && window.__cocFindBarFocus()')
        .catch(() => { /* focusing is a nicety — never break the app */ });
}

function stopFinding(entry: FindBarEntry): void {
    entry.requestId = undefined;
    if (!entry.target.isDestroyed()) {
        // Keep the focused editable's caret intact.
        entry.target.stopFindInPage('keepSelection');
    }
}

function hideFindBar(entry: FindBarEntry, focusTarget = true): void {
    if (entry.shown) {
        if (!entry.win.isDestroyed()) entry.win.contentView.removeChildView(entry.view);
        entry.shown = false;
    }
    stopFinding(entry);
    if (focusTarget && !entry.target.isDestroyed()) {
        const target = entry.target;
        // A webview guest needs its embedder's native view focused first.
        if (target !== entry.win.webContents) entry.win.webContents.focus();
        target.focus();
    }
}

function selectTarget(entry: FindBarEntry, target: WebContents): void {
    if (entry.target === target) return;
    hideFindBar(entry, false);
    entry.target = target;
}

function relayResults(entry: FindBarEntry, target: WebContents): () => void {
    const found = (_event: Electron.Event, result: Electron.Result) => {
        if (entry.shown && entry.target === target && entry.requestId === result.requestId
            && !entry.view.webContents.isDestroyed()) {
            entry.view.webContents.send(FIND_RESULT_CHANNEL, result);
        }
    };
    target.on('found-in-page', found);
    return () => target.removeListener('found-in-page', found);
}

/** Register only an already-authorized extension guest, without a preload bridge. */
export function attachFindBarGuest(owner: WebContents, guest: WebContents): () => void {
    const entry = entriesByTargetId.get(owner.id);
    if (!entry) return () => {};
    const focus = () => selectTarget(entry, guest);
    const reset = () => {
        if (entry.target === guest) selectTarget(entry, owner);
    };
    const navigation = (_event: Electron.Event, _url: string, _inPlace: boolean, mainFrame: boolean) => {
        if (mainFrame) reset();
    };
    const input = (event: Electron.Event, key: Electron.Input) => {
        const modifier = process.platform === 'darwin' ? key.meta : key.control;
        if (key.type === 'keyDown' && modifier && !key.alt && !key.shift
            && key.key.toLowerCase() === 'f') {
            event.preventDefault();
            selectTarget(entry, guest);
            showFindBar(entry);
        } else if (key.type === 'keyDown' && key.key === 'Escape'
            && entry.shown && entry.target === guest) {
            event.preventDefault();
            hideFindBar(entry);
        }
    };
    const removeResults = relayResults(entry, guest);
    const dispose = () => {
        reset();
        removeResults();
        guest.removeListener('focus', focus);
        guest.removeListener('before-input-event', input);
        guest.removeListener('did-start-navigation', navigation);
        guest.removeListener('render-process-gone', reset);
        guest.removeListener('destroyed', dispose);
        entry.guests.delete(dispose);
    };
    guest.on('focus', focus);
    guest.on('before-input-event', input);
    guest.on('did-start-navigation', navigation);
    guest.on('render-process-gone', reset);
    guest.once('destroyed', dispose);
    entry.guests.add(dispose);
    return dispose;
}

/**
 * Register the app-wide find-bar IPC handlers exactly once. Requests are
 * routed through the entry registries, so this stays correct with multiple
 * windows: open requests come from a target (SPA) webContents, everything
 * else from a bar webContents.
 */
export function registerFindBarIpc(): void {
    if (ipcRegistered) {
        return;
    }
    ipcRegistered = true;
    ipcMain.on(OPEN_FIND_BAR_CHANNEL, (event) => {
        const entry = entriesByTargetId.get(event.sender.id);
        if (entry) {
            selectTarget(entry, entry.win.webContents);
            showFindBar(entry);
        }
    });
    ipcMain.on(CLOSE_FIND_BAR_CHANNEL, (event) => {
        const entry = entriesByBarId.get(event.sender.id);
        if (entry && entry.shown) {
            hideFindBar(entry);
        }
    });
    ipcMain.on(FIND_IN_PAGE_CHANNEL, (event, text: string, options?: Electron.FindInPageOptions) => {
        const entry = entriesByBarId.get(event.sender.id);
        // Electron throws on an empty query; the bar guards too, but be safe.
        if (!entry || !entry.shown || typeof text !== 'string' || text.length === 0) {
            return;
        }
        if (!entry.target.isDestroyed()) {
            entry.requestId = entry.target.findInPage(text, options ?? {});
        }
    });
    ipcMain.on(STOP_FIND_IN_PAGE_CHANNEL, (event) => {
        const entry = entriesByBarId.get(event.sender.id);
        if (entry && entry.shown) {
            stopFinding(entry);
        }
    });
}

/**
 * Wire find-in-page for a window: create its (initially hidden) find-bar view,
 * relay `found-in-page` results to it, inject the Ctrl+F shortcut listener into
 * the SPA on every load (idempotent, so reloads are safe), and keep the bar
 * pinned to the top-right across resizes.
 */
export function attachFindBar(win: BrowserWindow): void {
    const view = new WebContentsView({
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    void view.webContents.loadURL(
        'data:text/html;charset=utf-8,' + encodeURIComponent(buildFindBarHtml()),
    );

    const entry: FindBarEntry = { win, view, shown: false, target: win.webContents, guests: new Set() };
    const targetId = win.webContents.id;
    const barId = view.webContents.id;
    entriesByTargetId.set(targetId, entry);
    entriesByBarId.set(barId, entry);

    const removeResults = relayResults(entry, win.webContents);
    win.webContents.on('focus', () => selectTarget(entry, win.webContents));
    win.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) {
            hideFindBar(entry, false);
            entry.target = win.webContents;
        }
    });
    win.webContents.on('did-finish-load', () => {
        win.webContents.executeJavaScript(buildFindShortcutScript()).catch(() => {
            /* injection is a nicety — never break the app if it fails */
        });
    });
    win.on('resize', () => {
        if (entry.shown) {
            positionFindBar(entry);
        }
    });
    win.on('closed', () => {
        for (const dispose of [...entry.guests]) dispose();
        removeResults();
        entriesByTargetId.delete(targetId);
        entriesByBarId.delete(barId);
        view.webContents.close();
    });
}
