/**
 * CoC Desktop — native menu templates.
 *
 * Pure, electron-free builders for the two native menus this app owns:
 *
 *   - the application menu (macOS app-menu bar / Windows menu bar), set via
 *     `Menu.setApplicationMenu` in `main.ts`, and
 *   - the tray context menu, set via `tray.setContextMenu` in `main.ts`.
 *
 * Like `update-check.ts`, this module imports NOTHING from `electron` at
 * runtime — the only electron reference is a type-only `MenuItemConstructorOptions`
 * import, which is erased at compile time. That keeps the template *shape* (item
 * order, separators, roles, and which click handler is wired where) unit-testable
 * under plain Node, while the electron wiring (`Menu.buildFromTemplate`,
 * `setApplicationMenu`, `setContextMenu`) stays in `main.ts`.
 */

import type { MenuItemConstructorOptions } from 'electron';
import type { AutoUpdateMode, UpdateChannel } from './update-check';
import type { DevTunnelHostState, DevTunnelHostStatus } from '@plusplusoneplusplus/devtunnel';
import { elevationStatusLabel, type ElevationState } from './elevation';
import { buildMcpServerMenu, type McpServerMenuInput } from './mcp-server-menu';

/** Click handlers the application menu needs wired from `main.ts`. */
export interface AppMenuHandlers {
    /**
     * Invoked by "Check for Updates…". Must behave identically to the former tray
     * item — i.e. `runUpdateCheck(false)`: always report status, ignore the skip
     * marker.
     */
    onCheckForUpdates: () => void;
    /** Present while downloading; absent fraction means unknown total size. */
    updateDownload?: { fraction?: number };
    /** A verified download is retained for a later restart. */
    updateReady?: boolean;
    /** The currently active update channel, used to render the channel checkmarks. */
    currentChannel?: UpdateChannel;
    /** Invoked when the user selects a new update channel from the menu. */
    onSetUpdateChannel?: (channel: UpdateChannel) => void;
    /** The current Auto Update mode, used to render the radio checkmarks. Defaults to 'off'. */
    autoUpdateMode?: AutoUpdateMode;
    /** Invoked when the user selects a new Auto Update mode from the menu. */
    onSetAutoUpdateMode?: (mode: AutoUpdateMode) => void;
    /**
     * Windows-only Dev Tunnel menu (AC-01). When present, a top-level
     * "Dev Tunnel" menu is added on win32 (only). Omit it (or pass a non-win32
     * platform) to keep macOS/Linux menus unchanged.
     */
    devTunnel?: DevTunnelMenuInput;
    /**
     * Fix 3: debug affordances. When present, a top-level "Debug" menu is added
     * (on both macOS and Windows) with "Open Logs Viewer", "Reveal Log Files",
     * and a "Toggle Developer Tools" item. Omit it to keep the menu unchanged.
     */
    debug?: DebugMenuHandlers;
    /**
     * The top-level "MCP Server" menu (every platform), which switches the
     * server's local `/mcp` endpoint on and off. Omit it to leave the menu out.
     */
    mcpServer?: McpServerMenuInput;
    /**
     * Whether the app is running elevated (administrator on Windows, root
     * elsewhere). When present, a disabled status row is added to the menu next
     * to "About <app>" — the app submenu on macOS, the Help submenu elsewhere —
     * so the privilege level is visible without opening the About panel. Omit it
     * to keep the menu unchanged.
     */
    elevation?: ElevationState;
    /**
     * Invoked by "Report an Issue…", the first row of the Help submenu on every
     * platform. `main.ts` opens the report modal from here. Omit it and the row
     * is still rendered (so the menu shape is stable) but clicking does nothing.
     */
    onReportIssue?: () => void;
    /**
     * Invoked by Edit ▸ Copy instead of the stock `role: 'copy'`. Provided so a
     * focused xterm.js terminal — whose selection is painted, not a DOM
     * selection — can claim the copy before the main process falls back to
     * `webContents.copy()`. See `terminal-copy.ts`. Omit it and Copy keeps its
     * standard role.
     */
    onCopy?: () => void;
}

/** The "Check for Updates…" label — shared so tests and both platforms agree. */
export const CHECK_FOR_UPDATES_LABEL = 'Check for Updates…';

/** The "Report an Issue…" label — the first row of the Help submenu. */
export const REPORT_ISSUE_LABEL = 'Report an Issue…';

/** The top-level "Debug" menu label (Fix 3). */
export const DEBUG_MENU_LABEL = 'Debug';
/** Debug action labels — shared so tests and `main.ts` wiring agree. */
export const OPEN_LOGS_VIEWER_LABEL = 'Open Logs Viewer';
export const REVEAL_LOG_FILES_LABEL = 'Reveal Log Files';
export const TOGGLE_DEVTOOLS_LABEL = 'Toggle Developer Tools';

/** Click handlers the Debug menu needs wired from `main.ts` (Fix 3). */
export interface DebugMenuHandlers {
    /** Navigate the main window to the in-app Logs viewer (`#logs`). */
    onOpenLogsViewer: () => void;
    /** Reveal the on-disk log directory in the OS file browser. */
    onRevealLogFiles: () => void;
    /** Toggle the renderer's DevTools (promoted out of the View submenu). */
    onToggleDevTools: () => void;
}

/**
 * Build the top-level "Debug" menu (Fix 3). Pure — the click wiring is asserted
 * under Node. Rows, in order:
 *   - Open Logs Viewer  → navigate the window to `#logs`;
 *   - Reveal Log Files  → open the OS file browser at the log directory;
 *   - (separator)
 *   - Toggle Developer Tools → promote the DevTools toggle for discoverability
 *     (the `viewMenu` role still carries its own toggle too).
 */
export function buildDebugMenu(handlers: DebugMenuHandlers): MenuItemConstructorOptions {
    return {
        label: DEBUG_MENU_LABEL,
        submenu: [
            { label: OPEN_LOGS_VIEWER_LABEL, click: handlers.onOpenLogsViewer },
            { label: REVEAL_LOG_FILES_LABEL, click: handlers.onRevealLogFiles },
            { type: 'separator' },
            { label: TOGGLE_DEVTOOLS_LABEL, click: handlers.onToggleDevTools },
        ],
    };
}

/** The "Update Channel" submenu label. */
export const UPDATE_CHANNEL_LABEL = 'Update Channel';
/** The "Auto Update" submenu label and its radio items. */
export const AUTO_UPDATE_LABEL = 'Auto Update';
export const AUTO_UPDATE_OFF_LABEL = 'Off';
export const AUTO_UPDATE_IDLE_LABEL = 'When Idle';

/** The top-level "Dev Tunnel" menu label (Windows only). */
export const DEV_TUNNEL_MENU_LABEL = 'Dev Tunnel';
/** Dev Tunnel action labels — shared so tests and `main.ts` wiring agree. */
export const DEV_TUNNEL_CONFIGURE_LABEL = 'Configure…';
export const DEV_TUNNEL_START_LABEL = 'Start';
export const DEV_TUNNEL_STOP_LABEL = 'Stop';
export const DEV_TUNNEL_RETRY_LABEL = 'Retry';
export const DEV_TUNNEL_SHOW_ERROR_LABEL = 'Show Last Error…';
export const DEV_TUNNEL_COPY_URL_LABEL = 'Copy Public URL';

/** Click handlers the Dev Tunnel menu needs wired from `main.ts` (AC-01/03/04). */
export interface DevTunnelMenuHandlers {
    /** Opens the fixed-size Configure… modal. */
    onConfigure: () => void;
    /** Persists `enabled: true` and starts the host (shown only while disabled). */
    onStart: () => void;
    /** Persists `enabled: false` and stops the host (shown only while enabled). */
    onStop: () => void;
    /** Cancels a pending backoff and attempts immediately (shown only when failed). */
    onRetry: () => void;
    /** Surfaces the bounded last-error detail (shown only when an error exists). */
    onShowLastError: () => void;
    /** Copies the public URL to the clipboard (shown only when online). */
    onCopyPublicUrl: () => void;
}

/** Everything the top-level Dev Tunnel menu needs to render one snapshot. */
export interface DevTunnelMenuInput {
    /** The latest observable tunnel state (drives status row, Retry, Copy URL). */
    state: DevTunnelHostState;
    /** The persisted feature gate (drives Start vs Stop). */
    enabled: boolean;
    /**
     * The URL predicted from the configured tunnel ID, the active port, and the
     * cached cluster. Shown (marked expected) while Starting, before the host has
     * reported its real URL. Omitted when no cluster has been observed yet.
     */
    expectedUrl?: string;
    handlers: DevTunnelMenuHandlers;
}

/** Suffix marking a predicted — not yet confirmed — public URL row. */
export const DEV_TUNNEL_EXPECTED_URL_SUFFIX = ' (expected)';

/** Max characters of the public URL rendered in the menu row before eliding. */
export const DEV_TUNNEL_URL_LABEL_MAX = 60;

/**
 * Display form of the public URL for the disabled menu row: the `https://`
 * scheme and any trailing slash are dropped (a native menu row is narrow), and
 * an over-long URL is elided in the middle so both the tunnel ID at the front
 * and the `devtunnels.ms` host at the end stay readable.
 */
export function devTunnelPublicUrlLabel(url: string): string {
    const compact = (url ?? '').trim().replace(/^https:\/\//i, '').replace(/\/+$/, '');
    if (compact.length <= DEV_TUNNEL_URL_LABEL_MAX) {
        return compact;
    }
    const head = Math.ceil((DEV_TUNNEL_URL_LABEL_MAX - 1) / 2);
    const tail = DEV_TUNNEL_URL_LABEL_MAX - 1 - head;
    return `${compact.slice(0, head)}…${compact.slice(compact.length - tail)}`;
}

/** Human-readable status-row label for the disabled first menu item (AC-01). */
export function devTunnelStatusLabel(status: DevTunnelHostStatus): string {
    switch (status) {
        case 'off':
            return 'Status: Off';
        case 'starting':
            return 'Status: Starting';
        case 'online':
            return 'Status: Online';
        case 'failed':
            return 'Status: Failed';
    }
}

/**
 * Build the top-level "Dev Tunnel" menu (AC-01). Pure — the click wiring and the
 * enablement/visibility of each row are asserted under Node.
 *
 * Rows, in order:
 *   - a disabled status row (Off / Starting / Online / Failed);
 *   - a disabled public-URL row (the reported URL when Online, or the predicted
 *     one marked "(expected)" while Starting);
 *   - Configure… (always available);
 *   - Start (while the feature is disabled) OR Stop (while enabled) — Start/Stop
 *     toggles the persisted `enabled` gate; Retry never touches it;
 *   - Retry (only when the current status is Failed);
 *   - Show Last Error… (only when a normalized error is present);
 *   - Copy Public URL (only when Online with a resolved public URL).
 */
export function buildDevTunnelMenu(
    input: DevTunnelMenuInput,
): MenuItemConstructorOptions {
    const { state, enabled, expectedUrl, handlers } = input;
    const items: MenuItemConstructorOptions[] = [
        // Disabled status row — reflects the runtime status, not the gate.
        { label: devTunnelStatusLabel(state.status), enabled: false },
    ];

    // Disabled public-URL row, right under the status row, so the address is
    // visible without having to copy it first. Online shows the URL the host
    // actually reported; Starting shows the predicted one (marked expected) when
    // a cluster has been cached from an earlier run.
    if (state.status === 'online' && state.publicUrl) {
        items.push({ label: devTunnelPublicUrlLabel(state.publicUrl), enabled: false });
    } else if (state.status === 'starting' && expectedUrl) {
        items.push({
            label: `${devTunnelPublicUrlLabel(expectedUrl)}${DEV_TUNNEL_EXPECTED_URL_SUFFIX}`,
            enabled: false,
        });
    }

    items.push(
        { type: 'separator' },
        { label: DEV_TUNNEL_CONFIGURE_LABEL, click: handlers.onConfigure },
    );

    // Start (feature off) or Stop (feature on) — mutually exclusive.
    items.push(
        enabled
            ? { label: DEV_TUNNEL_STOP_LABEL, click: handlers.onStop }
            : { label: DEV_TUNNEL_START_LABEL, click: handlers.onStart },
    );

    // Retry only while failed; it cancels a pending backoff and attempts now.
    if (state.status === 'failed') {
        items.push({ label: DEV_TUNNEL_RETRY_LABEL, click: handlers.onRetry });
    }

    // Show Last Error… only when a normalized error is present.
    if (state.error) {
        items.push({ label: DEV_TUNNEL_SHOW_ERROR_LABEL, click: handlers.onShowLastError });
    }

    // Copy Public URL only when online with a resolved URL.
    if (state.status === 'online' && state.publicUrl) {
        items.push(
            { type: 'separator' },
            { label: DEV_TUNNEL_COPY_URL_LABEL, click: handlers.onCopyPublicUrl },
        );
    }

    return { label: DEV_TUNNEL_MENU_LABEL, submenu: items };
}

/** The Edit submenu label — shared so tests and both platforms agree. */
export const EDIT_MENU_LABEL = 'Edit';
/** The Edit ▸ Copy row label, used when Copy is delegated to the renderer. */
export const EDIT_COPY_LABEL = 'Copy';

/**
 * Build the Edit submenu.
 *
 * This is the `role: 'editMenu'` shape expanded into explicit items so exactly
 * one row can be customized: Copy. When `onCopy` is supplied, Copy drops its
 * role (a role's accelerator is handled by the menu and never reaches the
 * renderer's key handler, which is what stopped Cmd+C from copying terminal
 * output on macOS) and becomes a plain item with the same accelerator, wired to
 * the delegate in `terminal-copy.ts`. Every other row — Undo, Redo, Cut, Paste,
 * Delete, Select All, and the macOS-only Paste and Match Style / Speech rows —
 * keeps its standard role and behaviour.
 */
export function buildEditMenu(
    platform: NodeJS.Platform,
    onCopy?: () => void,
): MenuItemConstructorOptions {
    const copyItem: MenuItemConstructorOptions = onCopy
        ? { label: EDIT_COPY_LABEL, accelerator: 'CmdOrCtrl+C', click: onCopy }
        : { role: 'copy' };

    const submenu: MenuItemConstructorOptions[] = [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        copyItem,
        { role: 'paste' },
    ];

    if (platform === 'darwin') {
        submenu.push(
            { role: 'pasteAndMatchStyle' },
            { role: 'delete' },
            { role: 'selectAll' },
            { type: 'separator' },
            { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] },
        );
    } else {
        submenu.push({ role: 'delete' }, { type: 'separator' }, { role: 'selectAll' });
    }

    return { label: EDIT_MENU_LABEL, submenu };
}

/**
 * The standard View menu with Reload / Force Reload kept as clickable items but
 * without their Ctrl/Cmd+R and Ctrl/Cmd+Shift+R accelerators. A menu accelerator
 * fires for whatever owns focus — chat, editor, terminal — and reloads the whole
 * SPA, which also restarts every hosted browser page. The key belongs to content
 * routing instead: a focused browser page or its toolbar reloads that page only.
 */
export const VIEW_MENU: MenuItemConstructorOptions = {
    role: 'viewMenu',
    submenu: [
        // null/undefined would restore Electron's default accelerators.
        { role: 'reload', accelerator: '', registerAccelerator: false },
        { role: 'forceReload', accelerator: '', registerAccelerator: false },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
    ],
};

/**
 * Build the full application-menu template for the given platform.
 *
 * On both macOS and Windows the menu carries a "Check for Updates…" item placed
 * directly after "About <app>" (across the separator that follows it), followed
 * by an "Update Channel" submenu (Stable / Prerelease) and an "Auto Update"
 * submenu (Off / When Idle). The template is a
 * complete custom menubar — it reconstructs the standard Edit/View/Window items
 * (via roles) so setting it does not strip the default editing/window commands.
 *
 *   - macOS: a custom app submenu (About, Check for Updates…, Update Channel,
 *     Auto Update, Services, the Hide/Quit cluster) plus the standard Edit/View/Window menus.
 *   - Windows: the standard File/Edit/View/Window menus plus a Help menu holding
 *     "About <app>" then "Check for Updates…", "Update Channel" and "Auto Update".
 *
 * Linux shares the non-darwin menu so it also avoids native Ctrl+W window close.
 */
export function buildAppMenuTemplate(
    platform: NodeJS.Platform,
    appName: string,
    handlers: AppMenuHandlers,
): MenuItemConstructorOptions[] {
    const channel = handlers.currentChannel ?? 'stable';
    const autoUpdateMode = handlers.autoUpdateMode ?? 'off';

    const aboutItem: MenuItemConstructorOptions = {
        label: `About ${appName}`,
        role: 'about',
    };
    // Disabled status row showing the privilege level the app was started with,
    // following the Dev Tunnel status-row pattern. Rendered right under About.
    const elevationItems: MenuItemConstructorOptions[] = handlers.elevation
        ? [{ label: elevationStatusLabel(platform, handlers.elevation), enabled: false }]
        : [];
    let updateLabel = handlers.updateReady ? 'Restart to update…' : CHECK_FOR_UPDATES_LABEL;
    if (handlers.updateDownload) {
        updateLabel = 'Downloading update…';
        if (handlers.updateDownload.fraction !== undefined) {
            updateLabel += ` ${Math.round(handlers.updateDownload.fraction * 100)}%`;
        }
    }
    const checkForUpdatesItem: MenuItemConstructorOptions = {
        label: updateLabel,
        enabled: !handlers.updateDownload,
        click: handlers.onCheckForUpdates,
    };
    const updateChannelItem: MenuItemConstructorOptions = {
        label: UPDATE_CHANNEL_LABEL,
        submenu: [
            {
                label: 'Stable',
                type: 'radio',
                checked: channel === 'stable',
                click: () => handlers.onSetUpdateChannel?.('stable'),
            },
            {
                label: 'Prerelease',
                type: 'radio',
                checked: channel === 'prerelease',
                click: () => handlers.onSetUpdateChannel?.('prerelease'),
            },
        ],
    };
    const autoUpdateItem: MenuItemConstructorOptions = {
        label: AUTO_UPDATE_LABEL,
        submenu: [
            {
                label: AUTO_UPDATE_OFF_LABEL,
                type: 'radio',
                checked: autoUpdateMode === 'off',
                click: () => handlers.onSetAutoUpdateMode?.('off'),
            },
            {
                label: AUTO_UPDATE_IDLE_LABEL,
                type: 'radio',
                checked: autoUpdateMode === 'idle',
                click: () => handlers.onSetAutoUpdateMode?.('idle'),
            },
        ],
    };

    // "Report an Issue…" heads the Help submenu on every platform, separated from
    // the About/update rows below it.
    const reportIssueItems: MenuItemConstructorOptions[] = [
        { label: REPORT_ISSUE_LABEL, click: handlers.onReportIssue ?? (() => {}) },
        { type: 'separator' },
    ];

    if (platform === 'darwin') {
        const template: MenuItemConstructorOptions[] = [
            {
                label: appName,
                submenu: [
                    aboutItem,
                    ...elevationItems,
                    { type: 'separator' },
                    checkForUpdatesItem,
                    updateChannelItem,
                    autoUpdateItem,
                    { type: 'separator' },
                    { role: 'services' },
                    { type: 'separator' },
                    { role: 'hide' },
                    { role: 'hideOthers' },
                    { role: 'unhide' },
                    { type: 'separator' },
                    { role: 'quit' },
                ],
            },
            buildEditMenu(platform, handlers.onCopy),
            VIEW_MENU,
            { role: 'windowMenu' },
        ];
        if (handlers.mcpServer) {
            template.push(buildMcpServerMenu(handlers.mcpServer));
        }
        // Fix 3: a top-level Debug menu, after Window, when handlers are provided.
        if (handlers.debug) {
            template.push(buildDebugMenu(handlers.debug));
        }
        // macOS has no Help submenu of its own, so one is added to host
        // "Report an Issue…". The About/update rows are repeated here (they also
        // stay in the app submenu above, which is untouched) so the Help menu
        // reads the same on every platform.
        template.push({
            label: 'Help',
            submenu: [
                ...reportIssueItems,
                aboutItem,
                { type: 'separator' },
                checkForUpdatesItem,
                updateChannelItem,
                autoUpdateItem,
            ],
        });
        return template;
    }

    // Windows (and any other non-darwin platform a caller passes): the default
    // menu has no "About", so a Help submenu hosts "About <app>" followed
    // directly (across a separator) by "Check for Updates…" and "Update Channel".
    const template: MenuItemConstructorOptions[] = [
        { role: 'fileMenu' },
        buildEditMenu(platform, handlers.onCopy),
        VIEW_MENU,
        {
            role: 'windowMenu',
            // Electron's default submenu binds Close Window to Ctrl+W. Keep
            // explicit window close, but leave this key to content/tab routing.
            submenu: [
                { role: 'minimize' },
                { role: 'zoom' },
                { role: 'close', accelerator: '', registerAccelerator: false },
            ],
        },
    ];

    // Windows-only top-level Dev Tunnel menu (AC-01), placed before Help. Gated on
    // win32 so macOS/Linux menus stay unchanged even if a caller passes devTunnel.
    if (platform === 'win32' && handlers.devTunnel) {
        template.push(buildDevTunnelMenu(handlers.devTunnel));
    }

    if (handlers.mcpServer) {
        template.push(buildMcpServerMenu(handlers.mcpServer));
    }

    // Fix 3: a top-level Debug menu, placed before Help, when handlers are provided.
    if (handlers.debug) {
        template.push(buildDebugMenu(handlers.debug));
    }

    template.push({
        label: 'Help',
        submenu: [
            ...reportIssueItems,
            aboutItem,
            ...elevationItems,
            { type: 'separator' },
            checkForUpdatesItem,
            updateChannelItem,
            autoUpdateItem,
        ],
    });
    return template;
}

/** Click handlers the tray context menu needs wired from `main.ts`. */
export interface TrayMenuHandlers {
    onShow: () => void;
    onHide: () => void;
    onQuit: () => void;
}

/**
 * Build the tray context-menu template. Intentionally does NOT include a
 * "Check for Updates…" item — that action now lives solely in the application
 * menu (see {@link buildAppMenuTemplate}), so the tray keeps only show/hide/quit.
 */
export function buildTrayMenuTemplate(
    handlers: TrayMenuHandlers,
): MenuItemConstructorOptions[] {
    return [
        { label: 'Show CoC', click: handlers.onShow },
        { label: 'Hide CoC', click: handlers.onHide },
        { type: 'separator' },
        { label: 'Quit CoC', click: handlers.onQuit },
    ];
}
