import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import { release } from 'node:os';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diskCookies } from './browser-cookie-diagnostics';

const here = path.dirname(fileURLToPath(import.meta.url));
const skip = (!!process.env.CI && process.env.COC_DESKTOP_E2E !== '1') || (process.platform === 'linux' && !process.env.DISPLAY) || !existsSync(path.join(here, '..', '..', 'dist', 'browser-view-host.js'));
// The real WKWebView helper: an explicit path, else the local debug build, else the binary
// `build:native` stages (CI's artifact).
const wkWebViewHelper = process.env.COC_WKWEBVIEW_PATH || [
    path.join(here, '../../../coc-native/rust/target/debug/skiff'),
    path.join(here, `../../../coc-native/skiff.darwin-${process.arch}`),
].find(file => existsSync(file));
const wkWebView = process.platform === 'darwin' && Number(release().split('.')[0]) >= 23 && !!wkWebViewHelper;
const engines = process.platform === 'win32' && process.arch === 'x64' ? ['electron', 'webview2']
    : wkWebView ? ['electron', 'wkwebview'] : ['electron'];
const temporary: string[] = [];
const profileRoot = (prefix: string) => mkdtempSync(path.join(here, '..', '..', `.e2e-${prefix}`));

async function scenario(engine: string, userData: string, ...args: string[]) {
    return new Promise<Map<string, Record<string, any>>>((resolve, reject) => {
        const env = { ...process.env, COC_BROWSER_E2E_ENGINE: engine, COC_BROWSER_E2E_USER_DATA: userData,
            ...(wkWebViewHelper ? { COC_WKWEBVIEW_PATH: wkWebViewHelper } : {}) };
        delete env.ELECTRON_RUN_AS_NODE;
        const electron = createRequire(import.meta.url)('electron') as string;
        const child = spawn(electron, [...(process.env.COC_DESKTOP_E2E_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), path.join(here, 'browser-engines-runner.cjs'), ...args], { env });
        let output = '';
        let errors = '';
        child.stdout.on('data', data => { output += data; });
        child.stderr.on('data', data => { errors += data; });
        const timer = setTimeout(() => { child.kill(); reject(new Error(`Browser engine scenario timed out.\n${output}\n${errors}`)); }, 75_000);
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('exit', code => {
            clearTimeout(timer);
            if (code !== 0) { reject(new Error(`Browser engine scenario exited ${code}.\n${output}\n${errors}`)); return; }
            const records = new Map<string, Record<string, any>>();
            for (const line of output.split('\n').filter(line => line.startsWith('E2E::'))) {
                const record = JSON.parse(line.slice(5));
                records.set(record.step, record);
            }
            resolve(records);
        });
    });
}

afterEach(async () => {
    // Browser subprocesses can release profile handles just after Electron exits.
    for (const dir of temporary) {
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    temporary.length = 0;
});

describe.skipIf(skip).each(engines)('%s live desktop browser contract', engine => {
    it.skipIf(process.platform !== 'win32' || process.arch !== 'x64')('intercepts ClickOnce navigation, window.open, popups and redirects without launching untrusted code', async () => {
        const directory = profileRoot('clickonce-');
        temporary.push(directory);
        const steps = await scenario(engine, directory, '--clickonce-check');
        const result = steps.get('clickonce')!;
        expect(result.activations).toEqual(Array(4).fill('https://fixture.test/App.application?value=a%2Fb+z&value=two&empty='));
        expect(result.consents).toEqual([]);
        expect(result.externalCalls).toEqual([]);
        expect(result.newTabs).toEqual([]);
        expect(result.downloads).toEqual([]);
        expect(result.home.url).not.toContain('.application');
        const history = JSON.stringify(steps.get('saved-history')?.history);
        expect(history).not.toContain('.application');
        expect(history).not.toContain('application-redirect');
    }, 90_000);
    it('qualifies address-copy page identity through redirects, title updates, popups and stopped loads', async () => {
        const directory = profileRoot('address-copy-');
        temporary.push(directory);
        const steps = await scenario(engine, directory, '--address-copy-state-check');
        const result = steps.get('address-copy-state')!;
        expect(result.committed.committedPage).toMatchObject({ url: result.committed.url, title: 'Home' });
        expect(result.afterPopup.committedPage).toEqual(result.committed.committedPage);
        expect(result.redirected.committedPage).toMatchObject({ url: result.redirected.url, title: 'Second' });
        expect(result.updated.committedPage).toMatchObject({ url: result.redirected.url, title: 'Updated page',
            revision: result.redirected.committedPage.revision });
        expect(result.loading.committedPage).toBeUndefined();
        expect(result.stopped.committedPage).toBeUndefined();
    }, 90_000);

    it('shares page zoom across active and hidden guests, windows, navigation and new/restored tabs without zooming the shell', async () => {
        const directory = profileRoot('browser-zoom-');
        temporary.push(directory);
        const steps = await scenario(engine, directory, '--zoom-check');
        const zoom = steps.get('zoom');
        expect(zoom).toMatchObject({ update: { ok: true }, saved: 150, reset: { ok: true }, shell: 1.25 });
        // WebKit before macOS 26 shows page zoom only in the width of views with known bounds.
        const measured = (keys: string[]) => zoom?.dprExcludesZoom ? keys.filter(key => ['active', 'created', 'earlyResetActive', 'resetActive'].includes(key)) : keys;
        if (engine !== 'wkwebview') expect(zoom?.dprExcludesZoom).toBe(false);
        for (const key of measured(['active', 'inactive', 'created', 'navigated', 'restored'])) expect(zoom?.[key]).toBeCloseTo(1.5);
        for (const key of measured(['earlyResetActive', 'earlyResetInactive', 'resetActive', 'resetInactive', 'resetNew'])) expect(zoom?.[key]).toBeCloseTo(1);
    }, 90_000);

    it.skipIf(engine !== 'webview2')('keeps the page below the address bar with a Windows menu bar and renderer zoom', async () => {
        const directory = profileRoot('browser-layout-');
        temporary.push(directory);
        const steps = await scenario(engine, directory, '--layout-check');
        expect(steps.get('layout')?.layouts).toEqual([
            { menu: true, zoom: 1, aligned: true },
            { menu: false, zoom: 1, aligned: true },
            { menu: true, zoom: 1.25, aligned: true },
        ]);
    }, 90_000);

    it('imports cookies from a blank tab before opening the first page', async () => {
        const directory = profileRoot('blank-import-');
        temporary.push(directory);
        const steps = await scenario(engine, directory, '--blank-cookie-import-check');
        expect(steps.get('blank-import')).toMatchObject({ imported: { ok: true, count: 2 }, remaining: { ok: true, count: 2 }, states: [] });
        expect(steps.get('blank-authenticated')?.url).toContain('localhost');
        expect(steps.get('blank-authenticated')?.report.authenticated).toBe(true);
        expect(steps.get('blank-authenticated')?.report.cookie).toBe('');
        expect(steps.get('blank-authenticated')?.receivedCookies).toEqual(expect.arrayContaining([
            'imported=auth-token', 'fixture_session="fixture\\segment"', 'fixture_auth_0=fixture-part-0==%2F+/', 'fixture_auth_1=fixture-part-1==',
        ]));
    }, 90_000);

    it('clears imported session cookies before opening the first page', async () => {
        const directory = profileRoot('blank-import-clear-');
        temporary.push(directory);
        const steps = await scenario(engine, directory, '--blank-cookie-import-clear-check');
        expect(steps.get('blank-import')).toMatchObject({ imported: { ok: true, count: 2 }, remaining: { ok: true, count: 2 }, states: [] });
        expect(steps.get('blank-clear')?.result).toEqual({ ok: true });
        expect(steps.get('blank-authenticated')?.report.authenticated).toBe(false);
        expect(steps.get('blank-authenticated')?.receivedCookies).toEqual([]);
    }, 90_000);

    it('imports an HttpOnly auth cookie for the original domain after a cross-domain login redirect', async () => {
        const directory = profileRoot('cookie-import-');
        temporary.push(directory);
        const steps = await scenario(engine, directory, '--cookie-import-check');
        const result = steps.get('cookie-import');
        expect(result?.imported).toEqual({ ok: true, count: 4 });
        expect(result?.redirected).toContain('127.0.0.1');
        expect(result?.afterImport).toBe(result?.redirected);
        expect(result?.authenticated).toContain('localhost');
        expect(result?.report.authenticated).toBe(true);
        expect(result?.report.cookie).toBe('');
        expect(result?.receivedCookies).toEqual(expect.arrayContaining([
            'imported=auth-token', 'fixture_session="fixture\\segment"', 'fixture_auth_0=fixture-part-0==%2F+/', 'fixture_auth_1=fixture-part-1==',
        ]));
    }, 90_000);

    it.skipIf(process.platform !== 'win32')('keeps native keyboard input in the composer after clicking away from the browser and updating layout', async () => {
        const directory = profileRoot('browser-focus-');
        temporary.push(directory);
        const steps = await scenario(engine, directory, '--focus-check');
        expect(steps.get('browser-keyboard')?.value).toBe('/');
        expect(steps.get('composer-click'), JSON.stringify([...steps])).toMatchObject({ value: '/', active: 'composer', focused: true });
        expect(steps.get('composer-layout')).toMatchObject({ value: '//', browserInput: '/' });
        expect(steps.get('composer-refocus')?.value).toBe(engine === 'webview2' ? '////' : '///');
    }, 90_000);

    it('supports navigation, popups, security policy, profiles, mixed engines and explicit cleanup', async () => {
        const directory = profileRoot('browser-engines-');
        temporary.push(directory);
        const steps = await scenario(engine, directory);
        expect(steps.get('open')?.result).toMatchObject({ ok: true, engine, sourceKind: 'url', ...(engine === 'electron' ? { embed: 'webview' } : {}) });
        expect(steps.get('open')?.report).toMatchObject({ bridge: 'undefined', require: 'undefined', storage: null });
        expect(steps.get('focus')?.focused).toBe(true);
        expect(steps.get('history')?.back).toMatchObject({ title: 'Home', canGoForward: true });
        expect(steps.get('history')?.forward).toMatchObject({ title: 'Second' });
        expect(steps.get('navigation')?.failure.error).toBeTruthy();
        expect(steps.get('navigation')?.failure.url).toMatch(/:1\/failed$/);
        expect(steps.get('navigation')?.retried).toMatchObject({ title: 'Home', loading: false });
        expect(steps.get('permissions')?.permission).toBe(engine === 'webview2' ? 'asked' : 'denied');
        expect(steps.get('permissions')?.refused.ok).toBe(false);
        expect(steps.get('popup')?.report.popupMessage).toBe('authenticated');
        expect(steps.get('popup')?.popup.cookie).toContain('fixture=remembered');
        expect(steps.get('sharing')?.report.storage).toBe('stored');
        expect(steps.get('sharing')?.foreign).toEqual({ ok: false, reason: 'not-found' });
        if (steps.has('mixed')) {
            expect(steps.get('mixed')?.engine).not.toBe(engine);
            // macOS switches the default from Electron to WebKit; new tabs follow it, existing ones keep their engine.
            if (process.platform === 'darwin' && engine === 'electron') expect(steps.get('mixed')?.engine).toBe('wkwebview');
            expect(steps.get('mixed')?.report).toMatchObject({ storage: null, cookie: '' });
            expect(steps.get('mixed')?.existing.engine).toBe(engine);
        }
        expect(steps.get('related')?.result).toMatchObject({ ok: true, engine, sourceKind: 'url' });
        expect(steps.get('download')).toMatchObject({
            download: { engine, state: 'completed', fileAvailable: true, filename: 'fixture.zip' },
            content: 'fixture', externalCalls: [], notices: [],
        });
        expect(steps.get('cancel')?.result).toEqual({ ok: false, reason: 'cancelled' });
        expect(steps.get('cancel')?.tab).toEqual({ ok: true, engine });
        if (engine === 'webview2') expect(steps.get('profile-lock')?.result).toMatchObject({ ok: false, reason: 'profile-locked' });
        const saved = steps.get('saved-history')!;
        const entries = new Map<string, any>(saved.history.entries.map((entry: any) => [entry.url, entry]));
        expect(entries.get(saved.base + '/?tab=main')?.engines[engine]).toMatchObject({ title: 'Home', visitCount: 5 });
        expect(entries.get(saved.base + '/second?tab=main')?.engines[engine]).toMatchObject({ title: 'Second', visitCount: 4 });
        expect(entries.get(saved.base + '/second?tab=main&inpage=1')?.engines[engine]).toMatchObject({ title: 'Updated page', visitCount: 2 });
        expect(entries.get(saved.base + '/login?tab=popup')?.engines[engine]).toMatchObject({ title: 'Login', visitCount: 1 });
        expect(entries.get(saved.base + '/?tab=other')?.engines[engine]).toMatchObject({ title: 'Home', visitCount: 1 });
        for (const url of [saved.base + '/redirect', saved.base + '/slow', saved.base + '/download', 'http://127.0.0.1:1/failed', saved.base + '/?tab=ignored']) {
            expect(entries.has(url), url).toBe(false);
        }
        const disk = diskCookies(directory);
        const restart = await scenario(engine, directory, '--restart-check');
        expect(restart.get('restart')).toMatchObject({ engine, history: false, preference: engine, report: { storage: 'stored' } });
        expect(restart.get('restart')?.savedHistory).toEqual(saved.history);
        const cookieTrail = JSON.stringify({ seeded: steps.get('seeded'), disposed: steps.get('disposed'), disk, restart: restart.get('restart') });
        expect(restart.get('restart')?.report.cookie, cookieTrail).toContain('fixture=remembered');
        expect(restart.get('clear')?.result).toEqual({ ok: true });
        if (engine === 'electron') expect(restart.get('clear')?.jar).toEqual([]);
        expect(restart.get('clear')?.firstWindowClosed).toContainEqual({ viewId: 'main', engine });
        expect(restart.get('clear')?.secondWindowClosed).toContainEqual({ viewId: 'other', engine });
        expect(restart.get('clear')?.closedNavigation).toEqual({ ok: false, reason: 'not-found' });
        if (restart.get('clear')?.preserved) expect(restart.get('clear')?.preserved).toMatchObject({ ok: true, engine: engine === 'electron' ? 'webview2' : 'electron' });
        const cleared = await scenario(engine, directory, '--restart-check', '--after-clear');
        expect(cleared.get('restart')?.report, JSON.stringify([...cleared])).toMatchObject({ storage: null, cookie: '' });
    }, 180_000);
});
