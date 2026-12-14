/**
 * Stable public URL wiring in the shared Dev Tunnel glue: Copy Public URL must
 * hand out the persistent tunnel's URL (live, cached, or looked up from the
 * service) — never a URL guessed from the tunnel ID.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { loadNativeDevTunnel } from '@plusplusoneplusplus/coc-native';
import type { DevTunnelConfigStore } from '@plusplusoneplusplus/devtunnel';
import { createDevTunnelGlue, type DevTunnelGlueOptions } from '../src/devtunnel-glue';

const DATA_DIR = '/data';
const CONFIG_PATH = path.join(DATA_DIR, 'desktop-devtunnel.json');
const STABLE = 'https://k0n84s8w-4000.usw2.devtunnels.ms';

function memStore(initial: Record<string, unknown> | undefined): { store: DevTunnelConfigStore; files: Map<string, string> } {
    const files = new Map<string, string>();
    if (initial) {
        files.set(CONFIG_PATH, JSON.stringify(initial));
    }
    const store: DevTunnelConfigStore = {
        readText: (p) => {
            const v = files.get(p);
            if (v === undefined) {
                throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
            }
            return v;
        },
        writeText: (p, d) => { files.set(p, d); },
        rename: (from, to) => { files.set(to, files.get(from)!); files.delete(from); },
        ensureDir: () => {},
    };
    return { store, files };
}

function makeGlue(store: DevTunnelConfigStore, extra: Partial<DevTunnelGlueOptions> = {}) {
    const writeText = vi.fn();
    const glue = createDevTunnelGlue({
        dataDir: () => DATA_DIR,
        logPrefix: '[test]',
        rebuildMenu: vi.fn(),
        store,
        getServerPort: () => 4000,
        getParentWindow: () => null,
        preloadPath: '/preload.js',
        electron: {
            showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
            showNotification: vi.fn(),
            isNotificationSupported: () => false,
            ipcMainOn: vi.fn(),
            clipboard: { writeText },
            createBrowserWindow: vi.fn() as never,
        },
        ...extra,
    });
    return { glue, writeText };
}

// devtunnel's logic is in the native addon. Load it for the real platform
// before tests pretend to be Windows; the loader caches the binary.
loadNativeDevTunnel();

describe('devtunnel glue — stable public URL', () => {
    const platform = process.platform;
    beforeEach(() => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
    });
    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: platform });
    });

    it('copies the cached stable URL even before the host is online', () => {
        const { store } = memStore({ tunnelId: 'box-coc', enabled: false, version: 1, publicUrl: STABLE });
        const { glue, writeText } = makeGlue(store);
        glue.copyPublicUrl();
        expect(writeText).toHaveBeenCalledWith(STABLE);
    });

    it('re-targets the cached URL at the active server port', () => {
        const { store } = memStore({ tunnelId: 'box-coc', enabled: false, version: 1, publicUrl: STABLE });
        const { glue, writeText } = makeGlue(store, { getServerPort: () => 5123 });
        glue.copyPublicUrl();
        expect(writeText).toHaveBeenCalledWith('https://k0n84s8w-5123.usw2.devtunnels.ms');
    });

    it('copies nothing rather than a URL guessed from the tunnel ID', () => {
        const { store } = memStore({ tunnelId: 'box-coc', enabled: false, version: 1, cluster: 'usw2' });
        const { glue, writeText } = makeGlue(store);
        glue.copyPublicUrl();
        expect(writeText).not.toHaveBeenCalled();
    });

    it('looks the URL up from the service on setup when none is cached, then caches it', async () => {
        const { store, files } = memStore({ tunnelId: 'box-coc', enabled: false, version: 1 });
        const readPublicUrl = vi.fn(async () => STABLE);
        const { glue, writeText } = makeGlue(store, { readPublicUrl });
        glue.setup(4000);
        await new Promise((r) => setImmediate(r));
        expect(readPublicUrl).toHaveBeenCalledWith({ tunnelId: 'box-coc', port: 4000 });
        expect(JSON.parse(files.get(CONFIG_PATH)!).publicUrl).toBe(STABLE);
        glue.copyPublicUrl();
        expect(writeText).toHaveBeenCalledWith(STABLE);
        expect(glue.buildMenuInput()?.stableUrl).toBe(STABLE);
        glue.dispose();
    });

    it('skips the service lookup when a URL is already cached', () => {
        const { store } = memStore({ tunnelId: 'box-coc', enabled: false, version: 1, publicUrl: STABLE });
        const readPublicUrl = vi.fn(async () => undefined);
        const { glue } = makeGlue(store, { readPublicUrl });
        glue.setup(4000);
        expect(readPublicUrl).not.toHaveBeenCalled();
        glue.dispose();
    });
});

describe('devtunnel glue — wake nudge', () => {
    it('nudges the host manager on system wake, registering the listener once', () => {
        const { store } = memStore({ tunnelId: 'box-coc', enabled: false, version: 1, publicUrl: STABLE });
        let wake: ((reason: string) => void) | undefined;
        const onSystemWake = vi.fn((listener: (reason: string) => void) => { wake = listener; });
        const { glue } = makeGlue(store, {
            readPublicUrl: async () => undefined,
            electron: {
                showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
                showNotification: vi.fn(),
                isNotificationSupported: () => false,
                ipcMainOn: vi.fn(),
                clipboard: { writeText: vi.fn() },
                createBrowserWindow: vi.fn() as never,
                onSystemWake,
            },
        });
        glue.setup(4000);
        glue.setup(4000);
        expect(onSystemWake).toHaveBeenCalledTimes(1);
        const nudge = vi.spyOn(glue.manager!, 'nudge');
        wake?.('resume');
        expect(nudge).toHaveBeenCalledWith('resume');
        glue.dispose();
    });
});
