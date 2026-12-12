/**
 * Shared DevTunnel Electron glue used by both CoC Desktop (`main.ts`) and
 * CoCContainer Desktop (`container-main.ts`).
 *
 * Every behavioural decision lives in the electron-free modules (config store,
 * CLI reconciler, host lifecycle, launch gate, modal renderer). This module
 * provides only the thin wiring that both entry points duplicated: safe config
 * reads, menu-input snapshots, public-URL caching, error dialogs, notifications,
 * modal lifecycle, config persistence with reconfigure, and start/stop flows.
 *
 * Call sites inject their own `dataDir`, `logPrefix`, `menuRebuild` callback,
 * and optional `devTunnelStore` so the module is identity-agnostic.
 */

import * as path from 'path';
import type { BrowserWindow } from 'electron';
import {
    DevTunnelConfig,
    defaultDevTunnelConfig,
    defaultTunnelId,
    readDevTunnelConfig,
    setDevTunnelPublicUrl,
    setDevTunnelEnabled,
    setDevTunnelId,
    type DevTunnelConfigStore,
} from '@plusplusoneplusplus/devtunnel';
import {
    createDevTunnelHostManager,
    defaultDevTunnelHostSpawner,
    deriveDevTunnelPublicUrl,
    DevTunnelHostErrorInfo,
    DevTunnelHostManager,
    DevTunnelHostState,
    readDevTunnelPublicUrl,
    probeDevTunnelHostConnections,
} from '@plusplusoneplusplus/devtunnel';
import {
    ensureDevTunnelHttpBinding,
    resolveDevTunnelCliPath,
} from '@plusplusoneplusplus/devtunnel';
import { autoStartDevTunnelOnLaunch } from '@plusplusoneplusplus/devtunnel';
import {
    devTunnelConfigDataUrl,
    DEVTUNNEL_MODAL_CANCEL_CHANNEL,
    DEVTUNNEL_MODAL_SUBMIT_CHANNEL,
} from './devtunnel-modal';
import type { DevTunnelMenuInput } from './app-menu';

// ---------------------------------------------------------------------------
// Injected dependencies — each entry point provides its own values.
// ---------------------------------------------------------------------------

export interface DevTunnelGlueOptions {
    /** Resolved app data directory (e.g. `~/.coc` or `~/.coccontainer`). */
    dataDir: () => string;
    /** Log-line prefix, e.g. `[coc-desktop]` or `[coccontainer-desktop]`. */
    logPrefix: string;
    /** Rebuild the native application menu (called on every observable state change). */
    rebuildMenu: () => void;
    /** Optional store seam for config read/write (CoCContainer passes its suffix). */
    store?: DevTunnelConfigStore;
    /** Current server port, if known. */
    getServerPort: () => number | undefined;
    /** Parent window provider for the Configure… modal. */
    getParentWindow: () => BrowserWindow | null;
    /** Absolute path to the preload script for modal windows. */
    preloadPath: string;
    /** Electron APIs that differ between test and real usage. */
    electron: DevTunnelElectronApis;
    /**
     * Look up the tunnel's public URL from the Dev Tunnels service without
     * hosting (defaults to `devtunnel port list`). Injectable for tests.
     */
    readPublicUrl?: (params: { tunnelId: string; port: number }) => Promise<string | undefined>;
}

export interface DevTunnelElectronApis {
    showMessageBox: (options: Electron.MessageBoxOptions) => Promise<Electron.MessageBoxReturnValue>;
    showNotification: (title: string, body: string) => void;
    isNotificationSupported: () => boolean;
    ipcMainOn: (channel: string, listener: (event: Electron.IpcMainEvent, ...args: unknown[]) => void) => void;
    clipboard: { writeText: (text: string) => void };
    createBrowserWindow: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow;
    /**
     * Subscribe to "the connection may have changed" OS events (Electron
     * `powerMonitor` `resume` / `unlock-screen`). Each one nudges the host
     * manager to check or reconnect right away instead of waiting on a timer.
     */
    onSystemWake?: (listener: (reason: string) => void) => void;
}

// ---------------------------------------------------------------------------
// Public surface — one instance per entry point.
// ---------------------------------------------------------------------------

export interface DevTunnelGlue {
    /** The host manager, null until {@link setup} is called. */
    readonly manager: DevTunnelHostManager | null;
    /** The modal window, if open. */
    readonly modalWindow: BrowserWindow | null;

    /** Read config, degrading malformed to default. */
    readConfigSafe(): DevTunnelConfig;
    /** Build the menu snapshot for buildAppMenuTemplate. */
    buildMenuInput(): DevTunnelMenuInput | undefined;
    /** Create the host manager, rebuild the menu, and auto-start if enabled. */
    setup(port: number): void;
    /** Open the Configure… modal. */
    openConfigModal(parent: BrowserWindow | null, preloadPath: string): void;
    /** Close the Configure… modal. */
    closeConfigModal(): void;
    /** Start the tunnel (manual trigger). */
    start(): Promise<void>;
    /** Stop the tunnel. */
    stop(): Promise<void>;
    /** Show the last error dialog. */
    showLastError(): void;
    /** Copy the tunnel's stable public URL (live or cached) to the clipboard. */
    copyPublicUrl(): void;
    /** Dispose the manager (on quit). */
    dispose(): void;
}

export function createDevTunnelGlue(opts: DevTunnelGlueOptions): DevTunnelGlue {
    const lookupPublicUrl = opts.readPublicUrl ?? ((params) => readDevTunnelPublicUrl(params));
    let manager: DevTunnelHostManager | null = null;
    let modalWindow: BrowserWindow | null = null;
    let modalIpcRegistered = false;
    let wakeRegistered = false;

    function readConfigSafe(): DevTunnelConfig {
        try {
            return readDevTunnelConfig(opts.dataDir(), opts.store);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            process.stderr.write(`${opts.logPrefix} devtunnel config unreadable: ${message}\n`);
            return defaultDevTunnelConfig(undefined, opts.store?.defaultSuffix);
        }
    }

    function buildMenuInput(): DevTunnelMenuInput | undefined {
        if (process.platform !== 'win32' || !manager) {
            return undefined;
        }
        const config = readConfigSafe();
        return {
            state: manager.state,
            enabled: config.enabled,
            stableUrl: stablePublicUrl(config),
            handlers: {
                onConfigure: () => glue.openConfigModal(opts.getParentWindow(), opts.preloadPath),
                onStart: () => void glue.start(),
                onStop: () => void glue.stop(),
                onRetry: () => void manager?.retry(),
                onShowLastError: () => glue.showLastError(),
                onCopyPublicUrl: () => glue.copyPublicUrl(),
            },
        };
    }

    /**
     * The persistent tunnel's public URL: the live one while Online, otherwise
     * the cached one (re-targeted at the active port). Dev Tunnels keeps this
     * URL for the life of the tunnel, so it is safe to copy even while the host
     * is starting, failed, or off.
     */
    function stablePublicUrl(config: DevTunnelConfig = readConfigSafe()): string | undefined {
        const state = manager?.state;
        if (state?.status === 'online' && state.publicUrl) {
            return state.publicUrl;
        }
        return deriveDevTunnelPublicUrl({ knownUrl: config.publicUrl, port: opts.getServerPort() });
    }

    function cachePublicUrl(url: string | undefined, tunnelId?: string): void {
        if (!url) {
            return;
        }
        try {
            const config = readConfigSafe();
            // A lookup that finished after the tunnel ID changed is stale.
            if (tunnelId !== undefined && config.tunnelId !== tunnelId) {
                return;
            }
            if (config.publicUrl === url) {
                return;
            }
            setDevTunnelPublicUrl(opts.dataDir(), url, opts.store);
            opts.rebuildMenu();
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            process.stderr.write(`${opts.logPrefix} failed to cache devtunnel public URL: ${message}\n`);
        }
    }

    /** Fill the cache from the service when this machine has never seen the URL. */
    function primePublicUrl(port: number): void {
        const config = readConfigSafe();
        if (deriveDevTunnelPublicUrl({ knownUrl: config.publicUrl, port })) {
            return;
        }
        const tunnelId = config.tunnelId;
        void lookupPublicUrl({ tunnelId, port })
            .then((url) => cachePublicUrl(url, tunnelId))
            .catch(() => { /* best-effort */ });
    }

    function showErrorDialog(title: string, error: DevTunnelHostErrorInfo): void {
        void opts.electron.showMessageBox({
            type: 'error',
            title,
            message: error.message,
            detail: error.detail,
            buttons: ['OK'],
            noLink: true,
        }).catch(() => { /* dialog failures are non-fatal */ });
    }

    function showNotification(error: DevTunnelHostErrorInfo): void {
        try {
            if (!opts.electron.isNotificationSupported()) {
                return;
            }
            opts.electron.showNotification('Dev Tunnel', error.message);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            process.stderr.write(`${opts.logPrefix} devtunnel notification failed: ${message}\n`);
        }
    }

    function registerModalIpc(): void {
        if (modalIpcRegistered) {
            return;
        }
        modalIpcRegistered = true;
        opts.electron.ipcMainOn(DEVTUNNEL_MODAL_SUBMIT_CHANNEL, (_event: unknown, rawId: unknown) => {
            const id = typeof rawId === 'string' ? rawId.trim() : '';
            glue.closeConfigModal();
            if (id) {
                void saveConfig(id);
            }
        });
        opts.electron.ipcMainOn(DEVTUNNEL_MODAL_CANCEL_CHANNEL, () => {
            glue.closeConfigModal();
        });
    }

    async function saveConfig(tunnelId: string): Promise<void> {
        try {
            setDevTunnelId(opts.dataDir(), tunnelId, opts.store);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            process.stderr.write(`${opts.logPrefix} failed to save devtunnel id: ${message}\n`);
            return;
        }
        const port = opts.getServerPort();
        if (port !== undefined) {
            primePublicUrl(port);
        }
        if (manager && port !== undefined) {
            try {
                await manager.reconfigure({ tunnelId, port });
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                process.stderr.write(`${opts.logPrefix} devtunnel reconfigure failed: ${message}\n`);
            }
        }
        opts.rebuildMenu();
    }

    const glue: DevTunnelGlue = {
        get manager() { return manager; },
        get modalWindow() { return modalWindow; },

        readConfigSafe,
        buildMenuInput,

        setup(port: number): void {
            registerModalIpc();
            manager = createDevTunnelHostManager({
                ensureBinding: (o) => ensureDevTunnelHttpBinding(o),
                resolveCliPath: () => resolveDevTunnelCliPath(),
                spawn: defaultDevTunnelHostSpawner,
                probeHostConnections: ({ cliPath, tunnelId }) => probeDevTunnelHostConnections(cliPath, tunnelId),
                onStateChange: (state) => {
                    if (state.status === 'online') {
                        cachePublicUrl(state.publicUrl);
                    }
                    opts.rebuildMenu();
                },
                onFailureNotification: (error) => showNotification(error),
            });
            if (!wakeRegistered) {
                wakeRegistered = true;
                opts.electron.onSystemWake?.((reason) => manager?.nudge(reason));
            }
            opts.rebuildMenu();
            primePublicUrl(port);
            autoStartDevTunnelOnLaunch({
                port,
                readConfig: () => readDevTunnelConfig(opts.dataDir(), opts.store),
                manager,
            });
        },

        openConfigModal(parent: BrowserWindow | null, preloadPath: string): void {
            if (process.platform !== 'win32') {
                return;
            }
            if (modalWindow && !modalWindow.isDestroyed()) {
                modalWindow.focus();
                return;
            }
            const tunnelId = readConfigSafe().tunnelId ||
                defaultTunnelId(undefined, opts.store?.defaultSuffix);
            const modal = opts.electron.createBrowserWindow({
                width: 440,
                height: 250,
                parent: parent ?? undefined,
                modal: true,
                resizable: false,
                minimizable: false,
                maximizable: false,
                fullscreenable: false,
                show: false,
                backgroundColor: '#0d1117',
                title: 'Configure Dev Tunnel',
                webPreferences: {
                    preload: preloadPath,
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
                modalWindow = null;
            });
            void modal.loadURL(devTunnelConfigDataUrl({ tunnelId }));
            modalWindow = modal;
        },

        closeConfigModal(): void {
            if (modalWindow && !modalWindow.isDestroyed()) {
                modalWindow.close();
            }
            modalWindow = null;
        },

        async start(): Promise<void> {
            const port = opts.getServerPort();
            if (!manager || port === undefined) {
                return;
            }
            const config = setDevTunnelEnabled(opts.dataDir(), true, opts.store);
            opts.rebuildMenu();
            const state = await manager.start(
                { tunnelId: config.tunnelId, port },
                { trigger: 'manual' },
            );
            if (state.status === 'failed' && state.error) {
                showErrorDialog('Dev Tunnel failed to start', state.error);
            }
        },

        async stop(): Promise<void> {
            setDevTunnelEnabled(opts.dataDir(), false, opts.store);
            opts.rebuildMenu();
            await manager?.stop();
        },

        showLastError(): void {
            const error = manager?.state.error;
            if (error) {
                showErrorDialog('Dev Tunnel Error', error);
            }
        },

        copyPublicUrl(): void {
            const url = stablePublicUrl();
            if (url) {
                opts.electron.clipboard.writeText(url);
            }
        },

        dispose(): void {
            manager?.dispose();
        },
    };

    return glue;
}
