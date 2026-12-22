import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import * as readline from 'node:readline';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { wkWebViewBinaryCandidates, wkWebViewBinaryName } from '../src/wkwebview';
// @ts-expect-error -- build scripts have no type declarations.
import { supportsWkWebView, wkWebViewBinaryName as scriptBinaryName } from '../scripts/build-wkwebview.mjs';
// @ts-expect-error -- build scripts have no type declarations.
import { builtBinaryPaths } from '../scripts/ensure-native.mjs';
// @ts-expect-error -- build scripts have no type declarations.
import { isStageableBinary, tripleFromBinaryName } from '../../../scripts/stage-native-binaries.mjs';

const helper = process.env.COC_WKWEBVIEW_PATH || [
    path.resolve('rust', 'target', `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`, 'debug', 'skiff'),
    path.resolve('rust', 'target', 'debug', 'skiff'),
].find(existsSync) || '';

// Darwin 23 is macOS 14, the first release the helper supports.
const supportedMacos = process.platform === 'darwin' && Number(os.release().split('.')[0]) >= 23;

describe('desktop native WKWebView packaging contract', () => {
    it('builds and ensures the helper only for macOS arm64 and x64', () => {
        for (const arch of ['arm64', 'x64']) {
            expect(supportsWkWebView('darwin', arch)).toBe(true);
            expect(builtBinaryPaths('package', 'darwin', arch)).toContain(path.join('package', `skiff.darwin-${arch}`));
        }
        for (const [platform, arch] of [['linux', 'x64'], ['win32', 'x64'], ['darwin', 'ia32']]) {
            expect(supportsWkWebView(platform, arch)).toBe(false);
            expect(builtBinaryPaths('package', platform, arch).some((file: string) => path.basename(file).startsWith('skiff.darwin-'))).toBe(false);
        }
    });

    it('names binaries identically in the build script and the resolver', () => {
        for (const arch of ['arm64', 'x64']) {
            expect(scriptBinaryName(arch)).toBe(wkWebViewBinaryName(arch));
        }
    });

    it('resolves executable artifacts outside ASAR and from staged prebuilts', () => {
        expect(path.dirname(wkWebViewBinaryCandidates()[0])).toBe(path.resolve(__dirname, '..'));
        const root = path.join('resources', 'app.asar', 'node_modules', 'native');
        const unpacked = path.join('resources', 'app.asar.unpacked', 'node_modules', 'native');
        expect(wkWebViewBinaryCandidates(root, 'arm64')).toEqual([
            path.join(unpacked, 'skiff.darwin-arm64'),
            path.join(unpacked, 'prebuilt', 'darwin-arm64', 'skiff.darwin-arm64'),
        ]);
    });

    it('stages both darwin helpers under their exact targets', () => {
        for (const arch of ['arm64', 'x64']) {
            expect(isStageableBinary(`skiff.darwin-${arch}`)).toBe(true);
            expect(tripleFromBinaryName(`skiff.darwin-${arch}`)).toBe(`darwin-${arch}`);
        }
        expect(tripleFromBinaryName('skiff.linux-x64-gnu')).toBeNull();
    });

    it.skipIf(process.platform !== 'darwin' || !helper)('reports availability and answers the stdio handshake', () => {
        const check = spawnSync(helper, ['--check'], { encoding: 'utf8', timeout: 10_000 });
        expect(check.status).toBe(0);
        expect(JSON.parse(check.stdout)).toEqual(supportedMacos
            ? { available: true }
            : expect.objectContaining({ available: false, reason: 'unsupported-platform' }));
        if (!supportedMacos) {return;}
        const profile = path.join(os.tmpdir(), `skiff-test-${process.pid}`);
        const run = spawnSync(helper, [profile], { input: '{"id":1,"op":"quit"}\n', encoding: 'utf8', timeout: 10_000 });
        expect(run.status).toBe(0);
        expect(run.stdout.trim().split('\n').map(line => JSON.parse(line))).toEqual([{ event: 'ready', engine: 'wkwebview', protocol: 1 }, { id: 1, ok: true }]);
    });

    it.skipIf(!supportedMacos || !helper)('places overlay panels from main-pushed bounds, parent state and background control', async () => {
        const profile = path.join(os.tmpdir(), `skiff-overlay-${process.pid}`);
        const child = spawn(helper, [profile], { stdio: ['pipe', 'pipe', 'inherit'] });
        const lines = readline.createInterface({ input: child.stdout });
        const pending = new Map<number, (reply: any) => void>();
        let ready!: () => void;
        const isReady = new Promise<void>(resolve => { ready = resolve; });
        lines.on('line', line => {
            const message = JSON.parse(line);
            if (message.event === 'ready') {ready();}
            else {pending.get(message.id)?.(message);}
        });
        let nextId = 1;
        const send = (command: Record<string, unknown>) => new Promise<any>(resolve => {
            const id = nextId++;
            pending.set(id, resolve);
            child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
        });
        const state = async () => (await send({ op: 'view-state', viewId: 'v1' })).result;
        try {
            await isReady;
            const bounds = { x: 40, y: 60, width: 320, height: 240 };
            expect(await send({ op: 'open', viewId: 'v1', url: 'http://127.0.0.1:9/', bounds, visible: true })).toEqual({ id: 1, ok: true });
            expect(await state()).toMatchObject({ mode: 'shown', visible: true, key: false, frame: bounds });
            // Move/resize follow main-pushed bounds.
            const moved = { x: 90, y: 110, width: 400, height: 300 };
            await send({ op: 'bounds', viewId: 'v1', bounds: moved });
            expect(await state()).toMatchObject({ mode: 'shown', frame: moved });
            // Only an explicit focus makes the panel key; hiding drops it.
            expect(await send({ op: 'focus', viewId: 'v1' })).toMatchObject({ ok: true });
            expect(await state()).toMatchObject({ key: true });
            // A minimized/hidden parent hides the panel.
            await send({ op: 'parent', viewId: 'v1', visible: false });
            expect(await state()).toMatchObject({ mode: 'hidden', visible: false });
            // Background control keeps rendering in place, invisible and click-through, without focus.
            await send({ op: 'background', viewId: 'v1', enabled: true });
            expect(await state()).toMatchObject({ mode: 'background', visible: true, transparent: true, key: false, frame: moved });
            await send({ op: 'background', viewId: 'v1', enabled: false });
            await send({ op: 'parent', viewId: 'v1', visible: true });
            expect(await state()).toMatchObject({ mode: 'shown', transparent: false, key: false, frame: moved });
            // An unplaced view hides; a parent missing from the active Space hides too.
            await send({ op: 'bounds', viewId: 'v1' });
            expect(await send({ op: 'focus', viewId: 'v1' })).toMatchObject({ ok: false });
            expect(await state()).toMatchObject({ mode: 'hidden', visible: false });
            await send({ op: 'bounds', viewId: 'v1', bounds });
            expect(await state()).toMatchObject({ mode: 'shown', frame: bounds });
            // An empty place is no place, on both systems.
            expect(await send({ op: 'bounds', viewId: 'v1', bounds: { x: 0, y: 0, width: 0, height: 10 } })).toMatchObject({ ok: true });
            expect(await state()).toMatchObject({ mode: 'hidden', visible: false });
            await send({ op: 'bounds', viewId: 'v1', bounds });
            await send({ op: 'parent', viewId: 'v1', visible: true, parent: '2000000000' });
            expect(await state()).toMatchObject({ mode: 'hidden', parentOnActiveSpace: false });
            expect(await send({ op: 'bounds', viewId: 'v1', bounds: { x: 0, y: 0, width: 0.5, height: 10 } })).toMatchObject({ ok: false, reason: 'invalid' });
            expect(await send({ op: 'view-state', viewId: 'missing' })).toMatchObject({ ok: false, reason: 'not-found' });
            await send({ op: 'close', viewId: 'v1' });
            expect(await send({ op: 'view-state', viewId: 'v1' })).toMatchObject({ ok: false });
            await send({ op: 'quit' });
        } finally {
            child.kill();
        }
    }, 30_000);

    it.skipIf(!supportedMacos || !helper)('navigates and reports state, visits and titles like WebView2', async () => {
        const pages: Record<string, string> = {
            '/a': '<title>Page A</title><a id="hash" href="#section">x</a>',
            '/b': '<title>Page B</title><script>setTimeout(() => { document.title = "Page B2"; }, 300)</script>',
        };
        // `/hang` never answers, so a load of it stays in flight until the test stops it.
        const hanging: http.ServerResponse[] = [];
        const server = http.createServer((request, response) => {
            if (request.url === '/hang') { hanging.push(response); return; }
            const page = pages[request.url ?? ''];
            response.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
            response.end(page ?? 'missing');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const profile = path.join(os.tmpdir(), `skiff-nav-${process.pid}`);
        const child = spawn(helper, [profile], { stdio: ['pipe', 'pipe', 'inherit'] });
        const lines = readline.createInterface({ input: child.stdout });
        const pending = new Map<number, (reply: any) => void>();
        const events: any[] = [];
        const waiters: Array<{ match: (event: any) => boolean; resolve: (event: any) => void }> = [];
        let ready!: () => void;
        const isReady = new Promise<void>(resolve => { ready = resolve; });
        lines.on('line', line => {
            const message = JSON.parse(line);
            if (message.event === 'ready') { ready(); return; }
            if (message.event) {
                events.push(message);
                for (const waiter of waiters.splice(0)) {
                    if (waiter.match(message)) { waiter.resolve(message); } else { waiters.push(waiter); }
                }
                return;
            }
            pending.get(message.id)?.(message);
        });
        const waitFor = (match: (event: any) => boolean, from = 0) => new Promise<any>(resolve => {
            const found = events.slice(from).find(match);
            if (found) { resolve(found); } else { waiters.push({ match, resolve }); }
        });
        let nextId = 1;
        const send = (command: Record<string, unknown>) => new Promise<any>(resolve => {
            const id = nextId++;
            pending.set(id, resolve);
            child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
        });
        try {
            await isReady;
            expect(await send({ op: 'open', viewId: 'v1', url: `${origin}/a`, pageZoomPercent: 125 })).toEqual({ id: 1, ok: true });
            // The request is published as loading before WebKit starts the navigation.
            expect(events[0]).toMatchObject({ event: 'state', viewId: 'v1', state: { engine: 'wkwebview', url: `${origin}/a`, loading: true } });
            expect(await waitFor(event => event.event === 'visited')).toMatchObject({ event: 'visited', viewId: 'v1', sourceViewId: 'v1', url: `${origin}/a` });
            // WebKit publishes the title after didFinishNavigation; it only updates the visit.
            expect(await waitFor(event => event.event === 'title-updated')).toMatchObject({ url: `${origin}/a`, title: 'Page A' });
            expect((await waitFor(event => event.event === 'state' && event.state.title === 'Page A')).state).toMatchObject({ loading: false, canGoBack: false });

            expect(await send({ op: 'navigate', viewId: 'v1', url: `${origin}/b` })).toMatchObject({ ok: true });
            await waitFor(event => event.event === 'visited' && event.url === `${origin}/b`);
            // A title change after load updates the entry without creating a visit.
            expect(await waitFor(event => event.event === 'title-updated' && event.title === 'Page B2')).toMatchObject({ url: `${origin}/b` });
            expect(events.filter(event => event.event === 'visited')).toHaveLength(2);
            // Repeated KVO/delegate callbacks never resend an unchanged state.
            const states = events.filter(event => event.event === 'state').map(event => JSON.stringify(event.state));
            expect(states.every((state, index) => index === 0 || state !== states[index - 1])).toBe(true);

            const beforeBack = events.length;
            await send({ op: 'nav', viewId: 'v1', action: 'back' });
            await waitFor(event => event.event === 'visited' && event.url === `${origin}/a`, beforeBack);
            await waitFor(event => event.event === 'state' && event.state.url === `${origin}/a` && !event.state.loading && event.state.canGoForward, beforeBack);
            expect(events.filter(event => event.event === 'visited')).toHaveLength(3);

            expect(await send({ op: 'navigate', viewId: 'v1', url: 'file:///etc/passwd' })).toMatchObject({ ok: false, reason: 'invalid' });
            expect(await send({ op: 'nav', viewId: 'v1', action: 'sideways' })).toMatchObject({ ok: false });
            expect(await send({ op: 'page-zoom', viewId: 'v1', pageZoomPercent: 101 })).toMatchObject({ ok: false });
            expect(await send({ op: 'page-zoom', viewId: 'v1', pageZoomPercent: 150 })).toMatchObject({ ok: true });
            expect(await send({ op: 'tab-shortcuts', viewId: 'v1', tabShortcuts: true })).toMatchObject({ ok: true });
            expect(await send({ op: 'tab-shortcuts', viewId: 'v1', tabShortcuts: false })).toMatchObject({ ok: true });
            expect(await send({ op: 'tab-shortcuts', viewId: 'v1' })).toMatchObject({ ok: false, reason: 'invalid' });
            // Turning shortcuts off without a reported hold sends no release.
            expect(events.some(event => event.event === 'tab-modifier')).toBe(false);

            // A refused connection is a page error; reload retries the requested URL.
            // A just-closed port refuses the connection (port 9 is on WebKit's blocked list).
            const probe = net.createServer();
            await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
            const dead = `http://127.0.0.1:${(probe.address() as AddressInfo).port}/`;
            await new Promise(resolve => probe.close(resolve));
            const beforeDead = events.length;
            await send({ op: 'navigate', viewId: 'v1', url: dead });
            expect((await waitFor(event => event.event === 'state' && event.state.errorCode === 'navigation-failed', beforeDead)).state)
                .toMatchObject({ url: dead, title: '', loading: false });
            expect(events.some(event => event.event === 'visited' && event.url === dead)).toBe(false);
            // The refused port can fail the retry before a later command runs, so read the
            // loading state reload publishes before its reply, then wait for the retry to fail.
            const beforeReload = events.length;
            await send({ op: 'nav', viewId: 'v1', action: 'reload' });
            expect(events.slice(beforeReload).find(event => event.event === 'state')?.state)
                .toMatchObject({ url: dead, loading: true });
            expect((await waitFor(event => event.event === 'state' && event.state.errorCode === 'navigation-failed', beforeReload)).state)
                .toMatchObject({ url: dead, loading: false });

            // Stop ends a load that is still in flight; the server never answers `/hang`.
            const hang = `${origin}/hang`;
            await send({ op: 'navigate', viewId: 'v1', url: hang });
            expect((await send({ op: 'view-state', viewId: 'v1' })).result.page).toMatchObject({ loading: true });
            const beforeStop = events.length;
            await send({ op: 'nav', viewId: 'v1', action: 'stop' });
            expect((await send({ op: 'view-state', viewId: 'v1' })).result.page).toMatchObject({ loading: false });
            // A stopped load is cancelled, not a page error.
            expect(events.slice(beforeStop).some(event => event.event === 'state' && event.state.error)).toBe(false);

            // WebKit loads a blank page for its blocked ports and reports success; the helper
            // fails them like Chromium's ERR_UNSAFE_PORT, without a visit.
            const blocked = 'http://127.0.0.1:1/failed';
            const beforeBlocked = events.length;
            await send({ op: 'navigate', viewId: 'v1', url: blocked });
            expect((await waitFor(event => event.event === 'state' && event.state.errorCode === 'navigation-failed', beforeBlocked)).state)
                .toMatchObject({ url: blocked, title: '', loading: false });
            // The failed loads never committed, so WebKit still shows Page A and the request
            // below is first published as loading with that title. Wait for the new load to finish
            // before evaluating, or the evaluation races the document it replaces.
            const beforeReturn = events.length;
            await send({ op: 'navigate', viewId: 'v1', url: `${origin}/a` });
            await waitFor(event => event.event === 'visited' && event.url === `${origin}/a`, beforeReturn);
            await waitFor(event => event.event === 'state' && event.state.url === `${origin}/a` && event.state.title === 'Page A'
                && !event.state.loading && !event.state.error, beforeReturn);
            expect(events.some(event => event.event === 'visited' && event.url === blocked)).toBe(false);
            // WebKit would never answer a location request here; it fails like Chromium's denial.
            const location = await send({ op: 'evaluate', viewId: 'v1', world: 'page', expression: `new Promise(resolve => {
                setTimeout(() => resolve('unanswered'), 3000);
                navigator.geolocation.getCurrentPosition(() => resolve('allowed'),
                    error => resolve([error instanceof GeolocationPositionError, error.code, error.PERMISSION_DENIED]));
            })` });
            // Matching the whole reply shows a failed evaluation's reason instead of a TypeError.
            expect(location).toMatchObject({ ok: true, result: { value: [true, 1, 1] } });

            await send({ op: 'close', viewId: 'v1' });
            const count = events.length;
            await send({ op: 'quit' });
            expect(events.slice(count)).toEqual([]);
        } finally {
            child.kill();
            for (const response of hanging) { response.destroy(); }
            server.close();
        }
    }, 30_000);

    it.skipIf(!supportedMacos || !helper)('holds gated cross-host navigations until main allows or denies them', async () => {
        let port = 0;
        const server = http.createServer((request, response) => {
            if (request.url === '/to-ip') {
                response.writeHead(302, { location: `http://127.0.0.1:${port}/c` });
                response.end();
                return;
            }
            response.writeHead(200, { 'content-type': 'text/html' });
            response.end(`<title>${request.url}</title>`);
        });
        // Both 127.0.0.1 and localhost reach the server; they are different hosts to the gate.
        await new Promise<void>(resolve => server.listen(0, resolve));
        port = (server.address() as AddressInfo).port;
        const ip = `http://127.0.0.1:${port}`;
        const named = `http://localhost:${port}`;
        const loopback = `http://[::1]:${port}`;
        const helperRun = runHelper(`skiff-gate-${process.pid}`);
        const { events, send, waitFor } = helperRun;
        const page = async () => (await send({ op: 'view-state', viewId: 'v1' })).result.page;
        const go = (url: string) => send({ op: 'evaluate', viewId: 'v1', expression: `location.href = ${JSON.stringify(url)}` });
        try {
            await helperRun.ready;
            await send({ op: 'open', viewId: 'v1', url: `${ip}/a` });
            await waitFor(event => event.event === 'visited' && event.url === `${ip}/a`);
            expect(await send({ op: 'navigation-gate', viewId: 'v1' })).toMatchObject({ ok: false, reason: 'invalid' });
            expect(await send({ op: 'navigation-gate', viewId: 'v1', navigationGate: true })).toMatchObject({ ok: true });

            // Same host is never asked about.
            let from = events.length;
            await go(`${ip}/same`);
            await waitFor(event => event.event === 'visited' && event.url === `${ip}/same`, from);
            expect(events.slice(from).some(event => event.event === 'navigation-gate')).toBe(false);

            // A cross-host page load waits for main; a denial cancels it.
            from = events.length;
            await go(`${named}/b`);
            const denied = await waitFor(event => event.event === 'navigation-gate', from);
            expect(denied).toMatchObject({ viewId: 'v1', url: `${named}/b`, gateId: expect.any(Number) });
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(await page()).toMatchObject({ url: `${ip}/same`, loading: false });
            expect(await send({ op: 'navigation-decision', viewId: 'v1', gateId: denied.gateId, allow: false })).toMatchObject({ ok: true });
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(await page()).toMatchObject({ url: `${ip}/same` });
            expect(events.slice(from).some(event => event.event === 'visited')).toBe(false);
            // A stale or repeated decision is ignored.
            expect(await send({ op: 'navigation-decision', viewId: 'v1', gateId: denied.gateId, allow: true })).toMatchObject({ ok: true });
            expect(await send({ op: 'navigation-decision', viewId: 'v1', gateId: denied.gateId })).toMatchObject({ ok: false, reason: 'invalid' });

            // Allow lets the held load continue, and the approved origin is not asked about again.
            from = events.length;
            await go(`${named}/b`);
            const allowed = await waitFor(event => event.event === 'navigation-gate', from);
            const approving = events.length;
            await send({ op: 'navigation-decision', viewId: 'v1', gateId: allowed.gateId, allow: true });
            // The approved load is published as loading before the reply.
            expect(events.slice(approving).some(event => event.event === 'state' && event.state.loading)).toBe(true);
            await waitFor(event => event.event === 'visited' && event.url === `${named}/b`, from);

            // A same-host load that redirects to another host is held at the redirect.
            from = events.length;
            await go(`${named}/to-ip`);
            const redirect = await waitFor(event => event.event === 'navigation-gate', from);
            expect(redirect.url).toBe(`${ip}/c`);
            const decided = events.length;
            await send({ op: 'navigation-decision', viewId: 'v1', gateId: redirect.gateId, allow: false });
            await waitFor(event => event.event === 'state' && !event.state.loading, decided);
            expect(events.slice(from).some(event => event.event === 'visited')).toBe(false);
            expect(await page()).toMatchObject({ url: `${named}/b`, loading: false });
            expect((await page()).errorCode).toBeUndefined();

            // Back/forward is not a new page.
            from = events.length;
            await send({ op: 'nav', viewId: 'v1', action: 'back' });
            await waitFor(event => event.event === 'visited' && event.url === `${ip}/same`, from);
            expect(events.slice(from).some(event => event.event === 'navigation-gate')).toBe(false);

            // Main's own navigation replaces a held one; turning the gate off forgets approvals.
            from = events.length;
            await go(`${loopback}/b`);
            const superseded = await waitFor(event => event.event === 'navigation-gate', from);
            await send({ op: 'navigate', viewId: 'v1', url: `${ip}/main` });
            await waitFor(event => event.event === 'visited' && event.url === `${ip}/main`, from);
            await send({ op: 'navigation-decision', viewId: 'v1', gateId: superseded.gateId, allow: true });
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(await page()).toMatchObject({ url: `${ip}/main` });

            // Closing a view with a held load cancels it cleanly; the helper keeps serving.
            from = events.length;
            await go(`${loopback}/b`);
            await waitFor(event => event.event === 'navigation-gate', from);
            await send({ op: 'close', viewId: 'v1' });
            expect(await send({ op: 'view-state', viewId: 'v1' })).toMatchObject({ ok: false, reason: 'not-found' });

            // A view opened with the gate holds its first cross-host document too.
            from = events.length;
            await send({ op: 'open', viewId: 'v2', url: `${named}/first`, navigationGate: true });
            const first = await waitFor(event => event.event === 'navigation-gate' && event.viewId === 'v2', from);
            await send({ op: 'navigation-gate', viewId: 'v2', navigationGate: false });
            await send({ op: 'navigation-decision', viewId: 'v2', gateId: first.gateId, allow: true });
            await waitFor(event => event.event === 'visited' && event.viewId === 'v2', from);
            from = events.length;
            await send({ op: 'evaluate', viewId: 'v2', expression: `location.href = ${JSON.stringify(`${ip}/free`)}` });
            await waitFor(event => event.event === 'visited' && event.url === `${ip}/free`, from);
            expect(events.slice(from).some(event => event.event === 'navigation-gate')).toBe(false);

            // A popup of a gated tab holds its first document under the popup's own id.
            await send({ op: 'navigation-gate', viewId: 'v2', navigationGate: true });
            from = events.length;
            await send({ op: 'evaluate', viewId: 'v2', expression: `String(window.open(${JSON.stringify(`${ip}/pop`)}, "pop", "width=300,height=300"))` });
            const opened = await waitFor(event => event.event === 'popup-opened', from);
            const popupGate = await waitFor(event => event.event === 'navigation-gate' && event.viewId === opened.viewId, from);
            expect(popupGate.url).toBe(`${ip}/pop`);
            await send({ op: 'navigation-decision', viewId: opened.viewId, gateId: popupGate.gateId, allow: true });
            await waitFor(event => event.event === 'visited' && event.sourceViewId === opened.viewId, from);
            await send({ op: 'quit' });
        } finally {
            helperRun.child.kill();
            server.close();
        }
    }, 30_000);

    it.skipIf(!supportedMacos || !helper)('evaluates on pages whose CSP and Trusted Types refuse eval, like CDP', async () => {
        const server = http.createServer((_request, response) => {
            response.writeHead(200, { 'content-type': 'text/html',
                'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; require-trusted-types-for 'script'" });
            response.end('<title>Strict</title><script>window.marks = 0;</script>');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const helperRun = runHelper(`skiff-csp-${process.pid}`);
        const { send, waitFor } = helperRun;
        const evaluate = (expression: string, world?: string) => send({ op: 'evaluate', viewId: 'v1', expression, ...(world ? { world } : {}) });
        try {
            await helperRun.ready;
            await send({ op: 'open', viewId: 'v1', url: `${origin}/` });
            await waitFor(event => event.event === 'visited' && event.viewId === 'v1');
            // The page itself really refuses eval.
            expect((await evaluate('(() => { try { eval("1"); return "allowed"; } catch (error) { return error.name; } })()', 'page')).result.value)
                .toBe('EvalError');
            for (const world of ['page', 'coc-test', undefined]) {
                expect(await evaluate('({ title: document.title, n: 1 + 1 })', world)).toMatchObject({ ok: true, result: { value: { title: 'Strict', n: 2 } } });
                expect(await evaluate('new Promise(resolve => setTimeout(() => resolve("later"), 10))', world)).toMatchObject({ result: { value: 'later' } });
                expect(await evaluate('undefined', world)).toMatchObject({ ok: true, result: { value: null } });
                // Statement lists keep their completion value; each statement runs once.
                expect(await evaluate('globalThis.runs = (globalThis.runs || 0) + 1; document.title = "Strict"; [globalThis.runs, 1]', world))
                    .toMatchObject({ ok: true, result: { value: [1, 1] } });
                expect(await evaluate('throw new Error("boom")', world)).toMatchObject({ ok: false, reason: 'evaluation-failed', message: expect.stringContaining('boom') });
                // A page exception from an expression is reported once, not retried as a script.
                expect(await evaluate('(globalThis.tries = (globalThis.tries || 0) + 1, JSON.parse("{"))', world))
                    .toMatchObject({ ok: false, reason: 'evaluation-failed', message: expect.stringContaining('SyntaxError') });
                expect((await evaluate('globalThis.tries', world)).result.value).toBe(1);
                // Main's document guard runs first and its post-processing applies in every path.
                const extra = (expression: string, fields: Record<string, string>) => send({ op: 'evaluate', viewId: 'v1', expression, ...(world ? { world } : {}), ...fields });
                const then = 'value => ({ got: value })';
                expect(await extra('Promise.resolve(4)', { then })).toMatchObject({ ok: true, result: { value: { got: 4 } } });
                expect(await extra('globalThis.n = 2; globalThis.n * 3', { then })).toMatchObject({ ok: true, result: { value: { got: 6 } } });
                expect(await extra('undefined', { then: 'value => [value]' })).toMatchObject({ ok: true, result: { value: [null] } });
                for (const expression of ['globalThis.guarded = 1', 'globalThis.guarded = 1; 2']) {
                    expect(await extra(expression, { guard: 'throw new Error("skiff-stale-context");', then }))
                        .toMatchObject({ ok: false, reason: 'evaluation-failed', message: expect.stringContaining('skiff-stale-context') });
                }
                expect((await evaluate('typeof globalThis.guarded', world)).result.value).toBe('undefined');
                expect(await extra('globalThis.n', { guard: 'if (false) throw 0;', then })).toMatchObject({ ok: true, result: { value: { got: 2 } } });
            }
        } finally {
            helperRun.child.kill();
            server.close();
        }
    }, 30_000);

    it.skipIf(!supportedMacos || !helper)('hosts page-opened popups under their root tab and closes them with it', async () => {
        const pages: Record<string, string> = {
            '/opener': '<title>Opener</title>',
            '/popup': '<title>Popup</title>',
        };
        const server = http.createServer((request, response) => {
            const page = pages[request.url ?? ''];
            response.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
            response.end(page ?? 'missing');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const helperRun = runHelper(`skiff-popup-${process.pid}`);
        const { events, send, waitFor } = helperRun;
        try {
            await helperRun.ready;
            await send({ op: 'open', viewId: 'v1', url: `${origin}/opener` });
            await waitFor(event => event.event === 'visited' && event.viewId === 'v1');
            expect(await send({ op: 'evaluate', viewId: 'v1', expression: '({ title: document.title, n: 1 + 1 })' }))
                .toEqual({ id: 2, ok: true, result: { value: { title: 'Opener', n: 2 } } });
            expect(await send({ op: 'evaluate', viewId: 'v1', expression: 'undefined' })).toMatchObject({ ok: true, result: { value: null } });
            expect(await send({ op: 'evaluate', viewId: 'v1', expression: 'throw new Error("boom")' }))
                .toMatchObject({ ok: false, reason: 'evaluation-failed', message: expect.stringContaining('boom') });

            // A window without features is a tab request for main; nothing is hosted.
            await send({ op: 'evaluate', viewId: 'v1', expression: 'String(window.open("/popup"))' });
            expect(await waitFor(event => event.event === 'new-tab')).toEqual({ event: 'new-tab', viewId: 'v1', url: `${origin}/popup` });

            await send({ op: 'evaluate', viewId: 'v1', expression: 'window.open("/popup", "p", "width=320,height=240") ? "opened" : "blocked"' });
            const opened = await waitFor(event => event.event === 'popup-opened');
            expect(opened).toEqual({ event: 'popup-opened', viewId: expect.stringMatching(/^v1:popup:[1-9]\d*$/), rootId: 'v1', url: `${origin}/popup` });
            const popupId = opened.viewId as string;
            // History is recorded against the root tab, with the popup as the source.
            expect(await waitFor(event => event.event === 'visited' && event.sourceViewId === popupId))
                .toMatchObject({ viewId: 'v1', url: `${origin}/popup` });
            await waitFor(event => event.event === 'state' && event.viewId === popupId && event.state.title === 'Popup' && !event.state.loading);
            const popupState = (await send({ op: 'view-state', viewId: popupId })).result;
            expect(popupState).toMatchObject({ mode: 'popup', visible: true, page: { url: `${origin}/popup`, title: 'Popup' } });
            expect(popupState.frame).toMatchObject({ width: 320 });
            // Background work opened the popup, so it appears without taking the keyboard.
            expect(popupState.key).toBe(false);

            // A control turn shows the native "AI controlling" bar above the page; tabs have none.
            expect(popupState.controlBar).toBe(false);
            const fullHeight = popupState.pageHeight as number;
            expect(await send({ op: 'control-activity', viewId: 'v1', turnId: 'turn-1' })).toMatchObject({ ok: false });
            expect(await send({ op: 'control-activity', viewId: popupId, turnId: '' })).toMatchObject({ ok: false });
            expect(await send({ op: 'control-activity', viewId: popupId, turnId: 'turn-1' })).toMatchObject({ ok: true });
            expect((await send({ op: 'view-state', viewId: popupId })).result).toMatchObject({ controlBar: true, pageHeight: fullHeight - 40 });
            const innerHeight = async () => (await send({ op: 'evaluate', viewId: popupId, expression: 'innerHeight' })).result.value;
            for (let i = 0; i < 50 && await innerHeight() !== fullHeight - 40; i++) await new Promise(resolve => setTimeout(resolve, 50));
            expect(await innerHeight()).toBe(fullHeight - 40);
            expect(await send({ op: 'control-activity', viewId: popupId, turnId: null })).toMatchObject({ ok: true });
            expect((await send({ op: 'view-state', viewId: popupId })).result).toMatchObject({ controlBar: false, pageHeight: fullHeight });

            // The page closing its own window closes the popup.
            await send({ op: 'evaluate', viewId: popupId, expression: 'window.close()' });
            expect(await waitFor(event => event.event === 'popup-closed')).toEqual({ event: 'popup-closed', viewId: popupId, rootId: 'v1' });
            expect(await send({ op: 'view-state', viewId: popupId })).toMatchObject({ ok: false, reason: 'not-found' });

            // Closing the root tab closes its remaining popups.
            await send({ op: 'evaluate', viewId: 'v1', expression: 'window.open("/popup", "q", "left=10,top=20") ? "opened" : "blocked"' });
            const second = await waitFor(event => event.event === 'popup-opened' && event.viewId !== popupId);
            await send({ op: 'close', viewId: 'v1' });
            expect(await waitFor(event => event.event === 'popup-closed' && event.viewId === second.viewId)).toMatchObject({ rootId: 'v1' });
            expect(await send({ op: 'view-state', viewId: second.viewId })).toMatchObject({ ok: false, reason: 'not-found' });
            await send({ op: 'quit' });
        } finally {
            helperRun.child.kill();
            server.close();
        }
    }, 30_000);

    it.skipIf(!supportedMacos || !helper)('imports, counts and clears cookies in the persistent profile store', async () => {
        const seen: string[] = [];
        const server = http.createServer((request, response) => {
            seen.push(request.headers.cookie ?? '');
            response.end('<title>cookies</title>');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const name = `skiff-cookies-${process.pid}`;
        let run = runHelper(name);
        try {
            await run.ready;
            const cookie = (values: Record<string, unknown>) => ({ url: `${origin}/`, name: 'session', value: 'token', path: '/', secure: false, httpOnly: true, sameSite: 'lax', ...values });
            // A bad item rejects the whole batch before anything is added.
            expect(await run.send({ op: 'import-profile-cookies', cookies: [cookie({ name: 'first' }), cookie({ url: 'file:///etc/passwd' })] }))
                .toMatchObject({ ok: false, reason: 'invalid' });
            expect(await run.send({ op: 'import-profile-cookies', cookies: [] })).toMatchObject({ ok: false });
            expect(await run.send({ op: 'cookie-count', url: `${origin}/` })).toEqual({ id: 3, ok: true, result: { count: 0 } });
            expect(await run.send({ op: 'import-profile-cookies', cookies: [
                cookie({}),
                cookie({ name: 'scoped', path: '/app', sameSite: 'strict', expirationDate: Math.floor(Date.now() / 1000) + 3600 }),
                // WebKit can send Secure cookies over loopback HTTP. Keep the TLS
                // fixture on a distinct HTTPS host so the page assertion is portable.
                cookie({ url: 'https://secure.example.test/', name: 'tls', secure: true, sameSite: 'no_restriction' }),
                cookie({ name: 'expired', expirationDate: Math.floor(Date.now() / 1000) - 3600 }),
            ] })).toEqual({ id: 4, ok: true });
            const count = async (url: string) => (await run.send({ op: 'cookie-count', url })).result?.count;
            expect(await count(`${origin}/`)).toBe(1);
            expect(await count(`${origin}/app/page`)).toBe(2);
            expect(await count('https://secure.example.test/')).toBe(1);
            expect(await count('http://secure.example.test/')).toBe(0);
            expect(await count('https://other.test/')).toBe(0);
            expect(await count('http://other.test/')).toBe(0);
            expect(await run.send({ op: 'cookie-count', url: 'file:///tmp' })).toMatchObject({ ok: false, reason: 'invalid' });
            // Pages get imported cookies from the same store.
            expect(await run.send({ op: 'open', viewId: 'cookies', url: `${origin}/app/page` })).toMatchObject({ ok: true });
            await run.waitFor(event => event.event === 'visited' && event.viewId === 'cookies');
            expect(seen.at(-1)?.split('; ').sort()).toEqual(['scoped=token', 'session=token']);
            await run.send({ op: 'close', viewId: 'cookies' });
            expect((await run.quit()).code).toBe(0);
            // The store is persistent: a new helper on the profile keeps the cookie with an expiry.
            // WebKit loads saved cookies with the first network load, so open a page first.
            run = runHelper(name);
            await run.ready;
            expect(await run.send({ op: 'open', viewId: 'cookies', url: `${origin}/app/x` })).toMatchObject({ ok: true });
            await run.waitFor(event => event.event === 'visited' && event.viewId === 'cookies');
            expect(seen.at(-1)).toBe('scoped=token');
            expect((await run.send({ op: 'cookie-count', url: `${origin}/app/x` })).result?.count).toBe(1);
            expect(await run.send({ op: 'clear' })).toEqual({ id: 3, ok: true });
            expect((await run.send({ op: 'cookie-count', url: `${origin}/app/x` })).result?.count).toBe(0);
        }
        finally {
            run.child.kill();
            server.close();
        }
    }, 60_000);

    it.skipIf(!supportedMacos || !helper)('keeps cookies imported right before quit in the persistent profile store', async () => {
        const seen: string[] = [];
        const server = http.createServer((request, response) => {
            seen.push(request.headers.cookie ?? '');
            response.end('<title>cookies</title>');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const name = `skiff-cookie-quit-${process.pid}`;
        rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
        let run = runHelper(name);
        try {
            await run.ready;
            expect(await run.send({ op: 'import-profile-cookies', cookies: [{ url: `${origin}/`, name: 'kept', value: 'token', path: '/',
                secure: false, httpOnly: true, sameSite: 'lax', expirationDate: Math.floor(Date.now() / 1000) + 3600 }] })).toEqual({ id: 1, ok: true });
            // WebKit saves cookies lazily; quit must write them before the helper exits.
            expect(await run.quit()).toEqual({ reply: { id: 2, ok: true }, code: 0 });
            run = runHelper(name);
            await run.ready;
            expect(await run.send({ op: 'open', viewId: 'cookies', url: `${origin}/` })).toMatchObject({ ok: true });
            await run.waitFor(event => event.event === 'visited' && event.viewId === 'cookies');
            expect(seen.at(-1)).toBe('kept=token');
            await run.send({ op: 'quit' });
        }
        finally {
            run.child.kill();
            server.close();
        }
    }, 30_000);

    it.skipIf(!supportedMacos || !helper)('reports certificate rejections and no certificate for plain HTTP in site info', async () => {
        // A throwaway self-signed certificate; macOS ships openssl (LibreSSL).
        const dir = mkdtempSync(path.join(os.tmpdir(), 'skiff-tls-'));
        const fixture = (file: string) => readFileSync(path.join(dir, file));
        expect(spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
            '-keyout', path.join(dir, 'wkwebview-self-signed.key'), '-out', path.join(dir, 'wkwebview-self-signed.crt')]).status).toBe(0);
        const page = (_request: http.IncomingMessage, response: http.ServerResponse) => response.end('<title>site</title>');
        const secure = https.createServer({ key: fixture('wkwebview-self-signed.key'), cert: fixture('wkwebview-self-signed.crt') }, page);
        const plain = http.createServer(page);
        await Promise.all([secure, plain].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))));
        const secureUrl = `https://127.0.0.1:${(secure.address() as AddressInfo).port}/`;
        const plainUrl = `http://127.0.0.1:${(plain.address() as AddressInfo).port}/`;
        const run = runHelper(`skiff-site-${process.pid}`);
        try {
            await run.ready;
            // WebKit rejects the self-signed certificate: the helper has no way past it.
            await run.send({ op: 'open', viewId: 'site', url: secureUrl });
            await run.waitFor(event => event.event === 'state' && event.state.errorCode === 'navigation-failed');
            expect((await run.send({ op: 'site-info', viewId: 'site', url: secureUrl })).result).toEqual({ certificateError: true });
            // A later load clears the failure; plain HTTP has no certificate.
            await run.send({ op: 'navigate', viewId: 'site', url: plainUrl });
            await run.waitFor(event => event.event === 'visited' && event.url === plainUrl);
            expect((await run.send({ op: 'site-info', viewId: 'site', url: plainUrl })).result).toEqual({ certificateError: false });
            expect((await run.send({ op: 'site-info', viewId: 'site' })).result).toEqual({ certificateError: false });
            expect(await run.send({ op: 'site-info', viewId: 'missing' })).toMatchObject({ ok: false, reason: 'not-found' });
            await run.send({ op: 'quit' });
        } finally {
            run.child.kill();
            secure.close();
            plain.close();
            rmSync(dir, { recursive: true, force: true });
        }
    }, 30_000);

    it.skipIf(!supportedMacos || !helper)('holds downloads for a main-approved destination and reports progress', async () => {
        const body = 'downloaded '.repeat(1000);
        let release: (() => void) | undefined;
        const server = http.createServer((request, response) => {
            if (request.url === '/file') {
                response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"' });
                response.end(body);
            } else if (request.url === '/binary') {
                response.writeHead(200, { 'content-type': 'application/x-coc-test' });
                response.end('binary');
            } else if (request.url === '/slow') {
                response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '2000000' });
                response.write(Buffer.alloc(1000));
                release = () => response.destroy();
            } else {
                response.writeHead(200, { 'content-type': 'text/html' });
                response.end('<title>Downloads</title>');
            }
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const dir = mkdtempSync(path.join(os.tmpdir(), 'skiff-downloads-'));
        const run = runHelper(`skiff-downloads-${process.pid}`);
        const download = async (url: string) => {
            const from = run.events.length;
            await run.send({ op: 'navigate', viewId: 'dl', url });
            return run.waitFor(event => event.event === 'download', from);
        };
        const final = (id: string) => run.waitFor(event => event.event === 'download-progress' && event.downloadId === id && event.final);
        try {
            await run.ready;
            await run.send({ op: 'open', viewId: 'dl', url: `${origin}/` });
            await run.waitFor(event => event.event === 'visited');

            // An attachment waits for main's destination; replacing a file is the Save dialog's choice.
            const first = await download(`${origin}/file`);
            expect(first).toMatchObject({ viewId: 'dl', url: `${origin}/file`, filename: 'report.txt' });
            expect(first.downloadId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
            const destination = path.join(dir, 'saved.txt');
            writeFileSync(destination, 'old');
            expect(await run.send({ op: 'download-decide', viewId: 'other', downloadId: first.downloadId, action: 'approve', destination }))
                .toMatchObject({ ok: false });
            expect(await run.send({ op: 'download-decide', viewId: 'dl', downloadId: first.downloadId, action: 'approve', destination }))
                .toMatchObject({ ok: true });
            expect(await final(first.downloadId)).toMatchObject({ viewId: 'dl', state: 'completed', received: body.length, total: body.length, canPause: false });
            expect(readFileSync(destination, 'utf8')).toBe(body);
            // The download is not a failed navigation, and decisions are single-use.
            expect((await run.send({ op: 'view-state', viewId: 'dl' })).result.error).toBeUndefined();
            expect(await run.send({ op: 'download-decide', viewId: 'dl', downloadId: first.downloadId, action: 'cancel' })).toMatchObject({ ok: false });

            // A type WebKit cannot show downloads too; a bad destination fails it.
            const second = await download(`${origin}/binary`);
            expect(second.filename).toBe('binary');
            expect(await run.send({ op: 'download-decide', viewId: 'dl', downloadId: second.downloadId, action: 'approve', destination: 'relative.txt' }))
                .toMatchObject({ ok: false });
            expect(await final(second.downloadId)).toMatchObject({ state: 'failed' });

            // Main can refuse; a new document revokes an unanswered approval.
            const third = await download(`${origin}/file`);
            expect(await run.send({ op: 'download-decide', viewId: 'dl', downloadId: third.downloadId, action: 'cancel' })).toMatchObject({ ok: true });
            expect(await final(third.downloadId)).toMatchObject({ state: 'cancelled' });
            const fourth = await download(`${origin}/file`);
            await run.send({ op: 'navigate', viewId: 'dl', url: `${origin}/` });
            expect(await final(fourth.downloadId)).toMatchObject({ state: 'cancelled' });

            // A running transfer reports progress, cannot pause, and can be cancelled.
            const slow = await download(`${origin}/slow`);
            expect(await run.send({ op: 'download-decide', viewId: 'dl', downloadId: slow.downloadId, action: 'approve', destination: path.join(dir, 'slow.bin') }))
                .toMatchObject({ ok: true });
            expect(await run.waitFor(event => event.event === 'download-progress' && event.downloadId === slow.downloadId && event.received > 0))
                .toMatchObject({ state: 'downloading', total: 2000000, final: false, canPause: false });
            expect(await run.send({ op: 'download-action', viewId: 'dl', downloadId: slow.downloadId, action: 'pause' })).toMatchObject({ ok: false });
            expect(await run.send({ op: 'download-action', viewId: 'dl', downloadId: slow.downloadId, action: 'cancel' })).toMatchObject({ ok: true });
            expect(await final(slow.downloadId)).toMatchObject({ state: 'cancelled' });
            release?.();

            // `<a download>` with a page blob goes through the same approval.
            const from = run.events.length;
            await run.send({ op: 'evaluate', viewId: 'dl', world: 'page', expression:
                `(() => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['blob body'])); a.download = 'blob.txt'; document.body.append(a); a.click(); return true; })()` });
            const blob = await run.waitFor(event => event.event === 'download', from);
            expect(blob).toMatchObject({ filename: 'blob.txt' });
            expect(blob.url).toMatch(/^blob:/);
            expect(await run.send({ op: 'download-decide', viewId: 'dl', downloadId: blob.downloadId, action: 'approve', destination: path.join(dir, 'blob.txt') }))
                .toMatchObject({ ok: true });
            expect(await final(blob.downloadId)).toMatchObject({ state: 'completed' });
            expect(readFileSync(path.join(dir, 'blob.txt'), 'utf8')).toBe('blob body');
            await run.send({ op: 'quit' });
        } finally {
            release?.();
            run.child.kill();
            server.close();
            rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);

    it.skipIf(!supportedMacos || !helper)('drives background views with synthesized input, content worlds and screenshots', async () => {
        const page = `<title>Control</title><style>
            body { margin: 0; height: 3000px; }
            #red, #blue { position: absolute; top: 0; width: 100px; height: 100px; }
            #red { left: 0; background: #f00; } #blue { left: 100px; background: #00f; }
            #field { position: absolute; left: 20px; top: 150px; width: 200px; height: 30px; }
            #button { position: absolute; left: 20px; top: 200px; width: 100px; height: 40px; }
            #pane { position: absolute; left: 300px; top: 300px; width: 200px; height: 100px; overflow: auto; }
            </style><div id="red"></div><div id="blue"></div><input id="field"><button id="button">Go</button>
            <div id="pane"><div style="height: 2000px"></div></div>
            <script>
            window.log = [];
            button.addEventListener('click', event => log.push(['click', event.isTrusted, event.clientX, event.clientY]));
            field.addEventListener('keydown', event => log.push(['keydown', event.key, event.isTrusted]));
            document.addEventListener('wheel', event => log.push(['wheel', event.deltaY, event.clientX, event.clientY, event.isTrusted]));
            </script>`;
        const server = http.createServer((_request, response) => {
            response.writeHead(200, { 'content-type': 'text/html' });
            response.end(page);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const helperRun = runHelper(`skiff-control-${process.pid}`);
        const { send, waitFor } = helperRun;
        const evaluate = async (expression: string, world = 'page') => {
            const reply = await send({ op: 'evaluate', viewId: 'v1', expression, world });
            expect(reply).toMatchObject({ ok: true });
            return reply.result.value;
        };
        const until = async (expression: string) => {
            for (let attempt = 0; attempt < 50 && !await evaluate(expression); attempt++) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            return evaluate(expression);
        };
        const mouse = (input: Record<string, unknown>) => send({ op: 'input', viewId: 'v1', input: { kind: 'mouse', ...input } });
        const key = (input: Record<string, unknown>) => send({ op: 'input', viewId: 'v1', input: { kind: 'key', ...input } });
        const text = (value: string) => send({ op: 'input', viewId: 'v1', input: { kind: 'text', text: value } });
        try {
            await helperRun.ready;
            // Hidden parent + background control: the page renders off-screen, never key.
            await send({ op: 'open', viewId: 'v1', url: `${origin}/control`, bounds: { x: 40, y: 60, width: 640, height: 480 }, visible: false });
            await send({ op: 'background', viewId: 'v1', enabled: true });
            await waitFor(event => event.event === 'state' && event.state.title === 'Control' && !event.state.loading);

            // WebKit throttles windows that are off-screen or occluded; background panels keep animation frames.
            expect(await evaluate(`Promise.race([
                new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve('frame')))),
                new Promise(resolve => setTimeout(() => resolve('throttled'), 2000))])`)).toBe('frame');

            // The page world sees page globals; isolated worlds do not, and named worlds keep theirs.
            expect(await evaluate('typeof window.log')).toBe('object');
            expect(await evaluate('typeof window.log', 'coc-test')).toBe('undefined');
            await evaluate('globalThis.mark = 7', 'coc-test');
            expect(await evaluate('globalThis.mark', 'coc-test')).toBe(7);
            expect(await evaluate('typeof globalThis.mark')).toBe('undefined');
            expect(await send({ op: 'evaluate', viewId: 'v1', expression: '1', world: 'not a world' })).toMatchObject({ ok: false, reason: 'invalid' });

            // Trusted click at viewport CSS coordinates.
            for (const type of ['move', 'down', 'up']) {
                expect(await mouse({ type, x: 70, y: 220, clickCount: 1 })).toMatchObject({ ok: true });
            }
            expect(await until('log.some(entry => entry[0] === "click")')).toBe(true);
            expect(await evaluate('log.find(entry => entry[0] === "click")')).toEqual(['click', true, 70, 220]);

            // Click focuses the field; keys and text insertion edit it.
            for (const type of ['move', 'down', 'up']) {await mouse({ type, x: 120, y: 165, clickCount: 1 });}
            expect(await until('document.activeElement === field')).toBe(true);
            await key({ type: 'down', key: 'a', code: 'KeyA', text: 'a', unmodifiedText: 'a' });
            await key({ type: 'up', key: 'a', code: 'KeyA' });
            expect(await until('field.value === "a"')).toBe(true);
            expect(await evaluate('log.find(entry => entry[0] === "keydown")')).toEqual(['keydown', 'a', true]);
            await text('hello');
            expect(await until('field.value === "ahello"')).toBe(true);
            await key({ type: 'down', key: 'a', code: 'KeyA', modifiers: 4, commands: ['selectAll'] });
            await key({ type: 'up', key: 'a', code: 'KeyA', modifiers: 4 });
            await text('X');
            expect(await until('field.value === "X"')).toBe(true);
            await key({ type: 'down', key: 'Backspace', code: 'Backspace' });
            await key({ type: 'up', key: 'Backspace', code: 'Backspace' });
            expect(await until('field.value === ""')).toBe(true);
            expect(await key({ type: 'down', key: 'a', commands: ['terminate'] })).toMatchObject({ ok: false, reason: 'invalid' });
            // Agent keys reach the page only; they never become browser chords.
            await send({ op: 'tab-shortcuts', viewId: 'v1', tabShortcuts: true });
            for (const [code, k] of [['KeyW', 'w'], ['Digit1', '1']]) {
                await key({ type: 'down', key: k, code, modifiers: 4 });
                await key({ type: 'up', key: k, code, modifiers: 4 });
            }
            expect(await until('log.filter(entry => entry[0] === "keydown").length >= 5')).toBe(true);
            expect(helperRun.events.filter(event => /requested|tab-modifier/.test(event.event))).toEqual([]);

            // Wheel scrolls what is under the point: the inner pane, then the page.
            expect(await mouse({ type: 'wheel', x: 400, y: 350, deltaX: 0, deltaY: 300 })).toMatchObject({ ok: true });
            expect(await until('pane.scrollTop > 0')).toBe(true);
            expect(await until('log.some(entry => entry[0] === "wheel")')).toBe(true);
            expect(await evaluate('log.find(entry => entry[0] === "wheel")')).toEqual(['wheel', 300, 400, 350, true]);
            expect(await evaluate('window.scrollY')).toBe(0);
            expect(await mouse({ type: 'wheel', x: 600, y: 100, deltaX: 0, deltaY: 600 })).toMatchObject({ ok: true });
            expect(await until('window.scrollY > 0')).toBe(true);
            await evaluate('window.scrollTo(0, 0)');
            expect(await mouse({ type: 'wheel', x: Number.MAX_VALUE, y: 0 })).toMatchObject({ ok: false });

            // Points stay in CSS pixels under page zoom. Measure the backing scale first:
            // macOS 15 WebKit leaves devicePixelRatio out of page zoom, later releases fold it in.
            const backingScale = await evaluate('window.devicePixelRatio') as number;
            await send({ op: 'page-zoom', viewId: 'v1', pageZoomPercent: 150 });
            await evaluate('log.length = 0');
            for (const type of ['move', 'down', 'up']) {await mouse({ type, x: 70, y: 220, clickCount: 1 });}
            expect(await until('log.some(entry => entry[0] === "click")')).toBe(true);
            expect(await evaluate('log.find(entry => entry[0] === "click")')).toEqual(['click', true, 70, 220]);

            // Screenshots cover a viewport rect at device pixels times scale.
            const ratio = backingScale * 1.5;
            const red = await send({ op: 'screenshot', viewId: 'v1', rect: { x: 0, y: 0, width: 100, height: 100 }, format: 'png' });
            expect(red).toMatchObject({ ok: true });
            expect(pngSize(red.result.data)).toEqual({ width: Math.round(100 * ratio), height: Math.round(100 * ratio) });
            const [r, g, b] = pngFirstPixel(red.result.data);
            expect(r).toBeGreaterThan(200); expect(g).toBeLessThan(80); expect(b).toBeLessThan(80);
            const blue = await send({ op: 'screenshot', viewId: 'v1', rect: { x: 100, y: 0, width: 100, height: 100 }, format: 'png', scale: 0.5 });
            expect(pngSize(blue.result.data)).toEqual({ width: Math.round(50 * ratio), height: Math.round(50 * ratio) });
            const [br, , bb] = pngFirstPixel(blue.result.data);
            expect(bb).toBeGreaterThan(200); expect(br).toBeLessThan(80);
            const jpeg = await send({ op: 'screenshot', viewId: 'v1', rect: { x: 0, y: 0, width: 640, height: 480 }, format: 'jpeg', quality: 75 });
            expect(jpeg.result.data.startsWith('/9j/')).toBe(true);
            expect(await send({ op: 'screenshot', viewId: 'v1', rect: { x: 0, y: 0, width: 0, height: 10 } })).toMatchObject({ ok: false, reason: 'invalid' });
            expect(await send({ op: 'screenshot', viewId: 'v1', rect: { x: 0, y: 0, width: 10, height: 10 }, format: 'gif' })).toMatchObject({ ok: false, reason: 'invalid' });

            // Annotation previews are the whole viewport at device pixels, as a PNG data URL.
            const preview = await send({ op: 'capture-annotation', viewId: 'v1' });
            expect(preview).toMatchObject({ ok: true });
            expect(preview.result.startsWith('data:image/png;base64,')).toBe(true);
            const previewData = preview.result.slice('data:image/png;base64,'.length);
            const [innerWidth, innerHeight] = await evaluate('[innerWidth, innerHeight]') as number[];
            const previewSize = pngSize(previewData);
            expect(Math.abs(previewSize.width - innerWidth * ratio)).toBeLessThanOrEqual(Math.ceil(2 * ratio) + 1);
            expect(Math.abs(previewSize.height - innerHeight * ratio)).toBeLessThanOrEqual(Math.ceil(2 * ratio) + 1);
            const [pr, pg, pb] = pngFirstPixel(previewData);
            expect(pr).toBeGreaterThan(200); expect(pg).toBeLessThan(80); expect(pb).toBeLessThan(80);
            expect(await send({ op: 'capture-annotation', viewId: 'missing' })).toMatchObject({ ok: false, reason: 'not-found' });

            // None of it showed the panel or took the keyboard.
            expect((await send({ op: 'view-state', viewId: 'v1' })).result).toMatchObject({ mode: 'background', transparent: true, key: false });
            await send({ op: 'quit' });
        } finally {
            helperRun.child.kill();
            server.close();
        }
    }, 30_000);

    it.skipIf(!supportedMacos || !helper)('tracks child frames across origins and evaluates inside one frame', async () => {
        const serve = (pages: Record<string, string>) => http.createServer((request, response) => {
            const page = pages[request.url ?? ''];
            response.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
            response.end(page ?? 'missing');
        });
        const other = serve({
            '/child': '<p>child</p><iframe src="/leaf"></iframe>',
            '/leaf': '<p>leaf</p>',
            '/next': '<p>next</p>',
        });
        await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
        // A different host name is a different origin (and process-separable site).
        const cross = `http://localhost:${(other.address() as AddressInfo).port}`;
        const server = serve({
            '/top': `<iframe id="x" src="${cross}/child"></iframe><iframe id="y" src="/same"></iframe>`,
            '/same': '<p>same</p>',
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const helperRun = runHelper(`skiff-frames-${process.pid}`);
        const { events, send, waitFor } = helperRun;
        const navigated = (url: string, from = 0) => waitFor(event => event.event === 'frame-navigated' && event.url === url, from);
        try {
            await helperRun.ready;
            await send({ op: 'open', viewId: 'v1', url: `${origin}/top` });
            const main = await navigated(`${origin}/top`);
            expect(main).toMatchObject({ viewId: 'v1', frameId: 'main', parentFrameId: null, origin });
            const child = await navigated(`${cross}/child`);
            const same = await navigated(`${origin}/same`);
            const leaf = await navigated(`${cross}/leaf`);
            expect(child).toMatchObject({ parentFrameId: 'main', origin: cross, frameId: `main/${child.owner}` });
            expect(same).toMatchObject({ parentFrameId: 'main', frameId: `main/${same.owner}` });
            expect(leaf).toMatchObject({ parentFrameId: child.frameId, frameId: `${child.frameId}/1` });
            expect((await send({ op: 'frames', viewId: 'v1' })).result.frames.map((frame: any) => frame.frameId).sort())
                .toEqual([child.frameId, leaf.frameId, 'main', same.frameId].sort());

            // Evaluation runs in the chosen frame, in any world.
            expect(await send({ op: 'evaluate', viewId: 'v1', frame: leaf.frameId, expression: 'location.href', world: 'page' }))
                .toMatchObject({ ok: true, result: { value: `${cross}/leaf` } });
            expect(await send({ op: 'evaluate', viewId: 'v1', frame: child.frameId, expression: "globalThis[Symbol.for('skiff.frame')].token", world: 'skiff-frames' }))
                .toMatchObject({ ok: true, result: { value: child.token } });
            expect(await send({ op: 'evaluate', viewId: 'v1', frame: 'main', expression: 'location.href' }))
                .toMatchObject({ ok: true, result: { value: `${origin}/top` } });
            // The parent document resolves the owner element of its child frames.
            expect(await send({ op: 'evaluate', viewId: 'v1', expression: `globalThis[Symbol.for('skiff.frame')].owner(${child.owner}).id`, world: 'skiff-frames' }))
                .toMatchObject({ ok: true, result: { value: 'x' } });
            // Page scripts cannot reach the tracking handler or the frame world's globals.
            expect(await send({ op: 'evaluate', viewId: 'v1', expression: "[typeof window.webkit?.messageHandlers?.skiffFrames, typeof globalThis[Symbol.for('skiff.frame')]]", world: 'page' }))
                .toMatchObject({ ok: true, result: { value: ['undefined', 'undefined'] } });
            expect(await send({ op: 'evaluate', viewId: 'v1', frame: 'main/99', expression: '1' }))
                .toMatchObject({ ok: false, message: 'No frame for given id found.' });

            // A child frame navigation keeps its frame id and drops its descendants.
            let from = events.length;
            await send({ op: 'evaluate', viewId: 'v1', expression: `document.getElementById('x').src = ${JSON.stringify(`${cross}/next`)}`, world: 'page' });
            const next = await navigated(`${cross}/next`, from);
            expect(next).toMatchObject({ frameId: child.frameId, parentFrameId: 'main' });
            expect(next.token).not.toBe(child.token);
            expect(events.slice(from).some(event => event.event === 'frame-detached' && event.frameId === leaf.frameId)).toBe(true);
            expect(await send({ op: 'evaluate', viewId: 'v1', frame: leaf.frameId, expression: '1' })).toMatchObject({ ok: false });

            // Removing a frame element detaches the frame.
            from = events.length;
            await send({ op: 'evaluate', viewId: 'v1', expression: "document.getElementById('y').remove()", world: 'page' });
            await waitFor(event => event.event === 'frame-detached' && event.frameId === same.frameId, from);
            expect((await send({ op: 'frames', viewId: 'v1' })).result.frames.map((frame: any) => frame.frameId).sort())
                .toEqual([child.frameId, 'main'].sort());

            // Removing the focused frame hands focus back to the main frame, as Chromium does.
            // WebKit applies activity-state changes asynchronously.
            const hasFocus = async () => {
                for (let attempt = 0; attempt < 20; attempt++) {
                    if ((await send({ op: 'evaluate', viewId: 'v1', expression: 'document.hasFocus()', world: 'page' })).result.value) {return true;}
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
                return false;
            };
            await send({ op: 'background', viewId: 'v1', enabled: true });
            await send({ op: 'focus-emulation', viewId: 'v1', enabled: true });
            await send({ op: 'evaluate', viewId: 'v1', frame: (await navigated(`${cross}/next`)).frameId, expression: "document.body.tabIndex = 0; document.body.focus(); document.hasFocus()", world: 'page' });
            expect(await send({ op: 'evaluate', viewId: 'v1', expression: "document.activeElement.id", world: 'page' }))
                .toMatchObject({ ok: true, result: { value: 'x' } });
            expect(await hasFocus()).toBe(true);
            from = events.length;
            await send({ op: 'evaluate', viewId: 'v1', expression: "document.getElementById('x').remove()", world: 'page' });
            await waitFor(event => event.event === 'frame-detached' && event.frameId === child.frameId, from);
            expect(await hasFocus()).toBe(true);
            // Same when the frame went away while the view was unfocused.
            await send({ op: 'focus-emulation', viewId: 'v1', enabled: false });
            from = events.length;
            await send({ op: 'evaluate', viewId: 'v1', expression: "const z = document.createElement('iframe'); z.id = 'z'; z.src = '/same'; document.body.append(z)", world: 'page' });
            const late = await navigated(`${origin}/same`, from);
            await send({ op: 'evaluate', viewId: 'v1', frame: late.frameId, expression: 'document.body.tabIndex = 0; document.body.focus()', world: 'page' });
            expect(await send({ op: 'evaluate', viewId: 'v1', expression: 'document.activeElement.id', world: 'page' }))
                .toMatchObject({ ok: true, result: { value: 'z' } });
            from = events.length;
            await send({ op: 'evaluate', viewId: 'v1', expression: "document.getElementById('z').remove()", world: 'page' });
            await waitFor(event => event.event === 'frame-detached' && event.frameId === late.frameId, from);
            await send({ op: 'focus-emulation', viewId: 'v1', enabled: true });
            expect(await hasFocus()).toBe(true);
            // A child frame that has focus keeps it: the restore runs before WebKit applies the
            // new active state, while hasFocus() still reads false.
            await send({ op: 'focus-emulation', viewId: 'v1', enabled: false });
            from = events.length;
            await send({ op: 'evaluate', viewId: 'v1', expression: "const k = document.createElement('iframe'); k.id = 'k'; k.src = '/same'; document.body.append(k)", world: 'page' });
            const kept = await navigated(`${origin}/same`, from);
            await send({ op: 'evaluate', viewId: 'v1', frame: kept.frameId, expression: 'document.body.tabIndex = 0; document.body.focus()', world: 'page' });
            await send({ op: 'focus-emulation', viewId: 'v1', enabled: true });
            const childFocused = async () => {
                for (let attempt = 0; attempt < 20; attempt++) {
                    if ((await send({ op: 'evaluate', viewId: 'v1', frame: kept.frameId, expression: 'document.hasFocus()', world: 'page' })).result.value) {return true;}
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
                return false;
            };
            expect(await childFocused()).toBe(true);
            expect(await send({ op: 'evaluate', viewId: 'v1', expression: 'document.activeElement.id', world: 'page' }))
                .toMatchObject({ ok: true, result: { value: 'k' } });
            // Restoring frame focus never makes the panel key.
            expect((await send({ op: 'view-state', viewId: 'v1' })).result).toMatchObject({ key: false });
            await send({ op: 'quit' });
        } finally {
            helperRun.child.kill();
            server.close();
            other.close();
        }
    }, 30_000);
});

function pngSize(base64: string): { width: number; height: number } {
    const data = Buffer.from(base64, 'base64');
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

/** Row 0's first pixel is stored unfiltered under every PNG filter type. */
function pngFirstPixel(base64: string): number[] {
    const data = Buffer.from(base64, 'base64');
    const chunks: Buffer[] = [];
    for (let offset = 8; offset < data.length;) {
        const length = data.readUInt32BE(offset);
        if (data.toString('latin1', offset + 4, offset + 8) === 'IDAT') {chunks.push(data.subarray(offset + 8, offset + 8 + length));}
        offset += length + 12;
    }
    const raw = zlib.inflateSync(Buffer.concat(chunks));
    return [raw[1], raw[2], raw[3]];
}

function runHelper(name: string) {
    const child = spawn(helper, [path.join(os.tmpdir(), name)], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = readline.createInterface({ input: child.stdout });
    const pending = new Map<number, (reply: any) => void>();
    const events: any[] = [];
    const waiters: Array<{ match: (event: any) => boolean; resolve: (event: any) => void }> = [];
    let isReady!: () => void;
    let notReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { isReady = resolve; notReady = reject; });
    ready.catch(() => {}); // Observed by the test's `await run.ready`, not unhandled.
    // A helper that cannot start (for example `profile-locked` while a previous helper
    // on the profile is still exiting) replies to id 0 and exits without `ready`.
    const exited = new Promise<number | null>(resolve => child.once('exit', code => {
        notReady(new Error(`skiff exited with code ${code} before it was ready`));
        resolve(code);
    }));
    lines.on('line', line => {
        const message = JSON.parse(line);
        if (message.event === 'ready') { isReady(); return; }
        if (message.event) {
            events.push(message);
            for (const waiter of waiters.splice(0)) {
                if (waiter.match(message)) { waiter.resolve(message); } else { waiters.push(waiter); }
            }
            return;
        }
        if (message.id === 0 && message.ok === false) {
            notReady(new Error(`skiff failed to start: ${message.reason}: ${message.message}`));
            return;
        }
        pending.get(message.id)?.(message);
    });
    const waitFor = (match: (event: any) => boolean, from = 0) => new Promise<any>(resolve => {
        const found = events.slice(from).find(match);
        if (found) { resolve(found); } else { waiters.push({ match, resolve }); }
    });
    let nextId = 1;
    const send = (command: Record<string, unknown>) => new Promise<any>(resolve => {
        const id = nextId++;
        pending.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    });
    // The quit reply precedes process exit, and the helper holds the profile lock until
    // it exits. Wait for the exit, as the desktop does, before reusing the profile.
    const quit = async () => {
        const reply = await send({ op: 'quit' });
        return { reply, code: await exited };
    };
    return { child, events, ready, send, waitFor, quit };
}
