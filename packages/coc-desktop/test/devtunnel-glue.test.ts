/**
 * Stable public URL wiring in the shared Dev Tunnel glue: Copy Public URL must
 * hand out the persistent tunnel's URL (live, cached, or looked up from the
 * service) — never a URL guessed from the tunnel ID.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { loadNativeDevTunnel } from '@plusplusoneplusplus/coc-native';
import { COC_DEVTUNNEL_PROFILE, createDevTunnelRuntime, type DevTunnelConfigStore, type DevTunnelProfile } from '@plusplusoneplusplus/coc-native/devtunnel';
import { createDevTunnelGlue, type DevTunnelGlueOptions } from '../src/devtunnel-glue';
import { DEVTUNNEL_MODAL_SUBMIT_CHANNEL } from '../src/devtunnel-modal';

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
    const ipcMainOn = vi.fn();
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
            ipcMainOn,
            clipboard: { writeText },
            createBrowserWindow: vi.fn() as never,
        },
        ...extra,
    });
    return { glue, writeText, ipcMainOn };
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

describe('devtunnel glue — profile/runtime wiring', () => {
    it('selects SHORTCUTS_PROFILE once, reusing its preferences for hosting and writes', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-profile-'));
        const profileFile = path.join(tmp, 'profile.json');
        const profile: DevTunnelProfile = { ...COC_DEVTUNNEL_PROFILE, id: 'alternate', defaultTunnelSuffix: 'alternate' };
        fs.writeFileSync(profileFile, JSON.stringify(profile));
        vi.stubEnv('SHORTCUTS_PROFILE', profileFile);
        const { store, files } = memStore({ version: 1, enabled: false, tunnelId: 'alternate-id', publicUrl: STABLE });
        const preferencePath = path.join(DATA_DIR, profile.preferenceFileName);
        try {
            const { glue } = makeGlue(store);
            expect(glue.readConfigSafe().tunnelId).toBe('alternate-id');
            // File edits and later environment changes apply on the next startup only.
            fs.writeFileSync(profileFile, '{invalid');
            vi.stubEnv('SHORTCUTS_PROFILE', path.join(tmp, 'missing.json'));
            glue.setup(4000);
            try {
                const start = vi.spyOn(glue.manager!, 'start').mockResolvedValue({ status: 'off' });
                await glue.start();
                expect(start).toHaveBeenCalledWith({ tunnelId: 'alternate-id', port: 4000 }, { trigger: 'manual' });
                expect(JSON.parse(files.get(preferencePath)!)).toMatchObject({ enabled: true, tunnelId: 'alternate-id' });
                expect(files.size).toBe(1);
            } finally {
                glue.dispose();
            }
        } finally {
            vi.unstubAllEnvs();
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('rejects invalid supplied JSON or capabilities before reading or writing preferences', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-profile-'));
        const profileFile = path.join(tmp, 'profile.json');
        const store: DevTunnelConfigStore = { readText: vi.fn(), writeText: vi.fn(), ensureDir: vi.fn(), rename: vi.fn() };
        try {
            fs.writeFileSync(profileFile, '{invalid');
            expect(() => makeGlue(store, { profileFile })).toThrow(/Dev Tunnel profile/);
            fs.writeFileSync(profileFile, JSON.stringify({ ...COC_DEVTUNNEL_PROFILE, pairing: { capability: 'unknown' } }));
            expect(() => makeGlue(store, { profileFile })).toThrow(/Unsupported Dev Tunnel pairing capability/);
            expect(store.readText).not.toHaveBeenCalled();
            expect(store.writeText).not.toHaveBeenCalled();
            expect(store.ensureDir).not.toHaveBeenCalled();
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('wires one startup selection to port discovery, hosting and the fork without changing external servers', () => {
        const main = fs.readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
        const selection = main.slice(main.indexOf('function getDevTunnelGlue()'), main.indexOf('function setupDevTunnel('));
        expect(selection.match(/selectDevTunnelProfile\(/g)).toHaveLength(1);
        expect(selection).toContain('profilePath ? path.resolve(profilePath) : undefined');
        expect(selection).toContain('profileFile: profilePath || undefined');
        expect(selection.indexOf('selectDevTunnelProfile(')).toBeLessThan(selection.indexOf('path.resolve(profilePath)'));
        expect(selection).toMatch(/createDevTunnelGlue\(\{\s*profile,/);
        const startup = main.slice(main.indexOf('async function bootstrap()'), main.indexOf('// AC-05: single-instance lock'));
        expect(startup).toMatch(/try \{[\s\S]*const tunnel = getDevTunnelGlue\(\);[\s\S]*const devTunnelConfig = process.platform/);
        expect(startup).toContain('await tunnel.readHttpPort()');
        expect(startup).toContain('tunnelProfileFile: devTunnelProfileFile');
        expect(startup).toContain('!serverHandle.started && devTunnelProfileFile');
        expect(startup).toContain('External server profile is unchanged.');
        const entry = fs.readFileSync(new URL('../src/server-entry.ts', import.meta.url), 'utf8');
        const launch = entry.slice(entry.indexOf('async function main()'));
        expect(launch.indexOf('selectDevTunnelProfile()')).toBeLessThan(launch.indexOf('fs.mkdirSync('));
        expect(launch.indexOf('createDevTunnelRuntime(')).toBeLessThan(launch.indexOf('setupServerLogging({'));
        expect(launch).toContain('createExecutionServer({ port, host, dataDir, devTunnelProfile, store, fileConfig })');
    });

    it.each([undefined, COC_DEVTUNNEL_PROFILE])('preserves first-run CoC defaults and Start/Stop with profile %j', async profile => {
        const { store, files } = memStore(undefined);
        const { glue } = makeGlue(store, { profile, readPublicUrl: async () => undefined });
        const config = glue.readConfigSafe();
        expect(config).toMatchObject({ enabled: false, version: 1, tunnelId: expect.stringMatching(/-coc$/) });
        expect(files.size).toBe(0);
        glue.setup(4000);
        try {
            const start = vi.spyOn(glue.manager!, 'start').mockResolvedValue({ status: 'off' });
            await glue.start();
            expect(start).toHaveBeenCalledWith({ tunnelId: config.tunnelId, port: 4000 }, { trigger: 'manual' });
            expect(JSON.parse(files.get(CONFIG_PATH)!)).toMatchObject({ ...config, enabled: true });
            await glue.stop();
            expect(JSON.parse(files.get(CONFIG_PATH)!)).toEqual(config);
        } finally {
            glue.dispose();
        }
    });

    it('uses custom preferences and preserves an explicitly injected default suffix on missing or corrupt config', async () => {
        const profile: DevTunnelProfile = { ...COC_DEVTUNNEL_PROFILE, id: 'alternate', preferenceFileName: 'alternate-tunnel.json', defaultTunnelSuffix: 'alternate', pairing: { capability: 'sample' } };
        const { store, files } = memStore(undefined);
        const pairingAdapters = { sample: { create: vi.fn(), mintAccess: vi.fn() } };
        const { glue } = makeGlue(store, { profile, pairingAdapters });
        expect(glue.readConfigSafe().tunnelId).toMatch(/-alternate$/);
        await glue.stop();
        const preferencePath = path.join(DATA_DIR, profile.preferenceFileName);
        expect(JSON.parse(files.get(preferencePath)!)).toMatchObject({ enabled: false, tunnelId: expect.stringMatching(/-alternate$/) });
        expect(files.has(CONFIG_PATH)).toBe(false);

        store.defaultSuffix = 'injected';
        const { glue: overridden } = makeGlue(store, { profile, pairingAdapters });
        files.delete(preferencePath);
        expect(overridden.readConfigSafe().tunnelId).toMatch(/-injected$/);
        files.set(preferencePath, '{invalid');
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
            expect(overridden.readConfigSafe()).toMatchObject({ enabled: false, tunnelId: expect.stringMatching(/-injected$/) });
        } finally {
            stderr.mockRestore();
        }
    });

    it('uses one bound runtime for port discovery, URL lookup, host creation, and config writes', async () => {
        const profile: DevTunnelProfile = { ...COC_DEVTUNNEL_PROFILE, id: 'alternate', preferenceFileName: 'alternate-tunnel.json', defaultTunnelSuffix: 'alternate', pairing: { capability: 'sample' } };
        const { store, files } = memStore(undefined);
        let dataDir = DATA_DIR;
        let port: number | undefined;
        const runner = vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify([{ port: 4000, protocol: 'http', portUri: STABLE }]), stderr: '' }));
        const cliPath = path.join(DATA_DIR, 'alternate-cli');
        const runtime = createDevTunnelRuntime({
            profile, pairingAdapters: { sample: { create: vi.fn(), mintAccess: vi.fn() } },
            store, dataDir: () => dataDir, getPort: () => port, cliPath, runner,
        });
        runtime.setTunnelId('alternate-id');
        const readPublicUrl = vi.spyOn(runtime, 'readPublicUrl');
        const createHostManager = vi.spyOn(runtime, 'createHostManager');
        const { glue, writeText, ipcMainOn } = makeGlue(store, { runtime, dataDir: () => dataDir, getServerPort: () => port });
        await expect(glue.readHttpPort()).resolves.toBe(4000);
        expect(runner).toHaveBeenLastCalledWith(cliPath, ['port', 'list', 'alternate-id']);
        port = 4000;
        glue.setup(port);
        try {
            await new Promise(resolve => setImmediate(resolve));
            expect(createHostManager).toHaveBeenCalledTimes(1);
            expect(readPublicUrl).toHaveBeenCalledWith('alternate-id', 4000);
            expect(JSON.parse(files.get(path.join(DATA_DIR, profile.preferenceFileName))!).publicUrl).toBe(STABLE);
            glue.copyPublicUrl();
            expect(writeText).toHaveBeenCalledWith(STABLE);
            const manager = glue.manager!;
            const start = vi.spyOn(manager, 'start').mockResolvedValue({ status: 'off' });
            await glue.start();
            expect(start).toHaveBeenCalledWith({ tunnelId: 'alternate-id', port: 4000 }, { trigger: 'manual' });
            expect(runtime.readConfig().enabled).toBe(true);
            await glue.stop();
            expect(runtime.readConfig().enabled).toBe(false);
            const reconfigure = vi.spyOn(manager, 'reconfigure').mockResolvedValue({ status: 'off' });
            const submit = ipcMainOn.mock.calls.find(([channel]) => channel === DEVTUNNEL_MODAL_SUBMIT_CHANNEL)![1];
            submit({}, 'replacement-id');
            await new Promise(resolve => setImmediate(resolve));
            expect(runtime.readConfig().tunnelId).toBe('replacement-id');
            expect(reconfigure).toHaveBeenCalledWith({ tunnelId: 'replacement-id', port: 4000 });
            dataDir = path.join(DATA_DIR, 'second');
            runtime.setTunnelId('second-id');
            await glue.readHttpPort();
            expect(runner).toHaveBeenLastCalledWith(cliPath, ['port', 'list', 'second-id']);
        } finally {
            glue.dispose();
        }
    });

    it('keeps the existing readPublicUrl injection ahead of the runtime lookup', async () => {
        const { store } = memStore({ tunnelId: 'box-coc', enabled: false, version: 1 });
        const runtime = createDevTunnelRuntime({ store, dataDir: DATA_DIR, getPort: () => 4000 });
        const lookup = vi.spyOn(runtime, 'readPublicUrl');
        const readPublicUrl = vi.fn(async () => STABLE);
        const { glue } = makeGlue(store, { runtime, readPublicUrl });
        glue.setup(4000);
        try {
            await new Promise(resolve => setImmediate(resolve));
            expect(readPublicUrl).toHaveBeenCalledWith({ tunnelId: 'box-coc', port: 4000 });
            expect(lookup).not.toHaveBeenCalled();
        } finally {
            glue.dispose();
        }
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
