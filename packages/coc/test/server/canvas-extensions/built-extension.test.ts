import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { CanvasExtensionHost } from '../../../src/server/canvas-extensions/extension-host';
import { discoverCanvasExtensions } from '../../../src/server/canvas-extensions/discovery';

// The built-app sample ships the way npm-built extensions do: an esbuild bundle in each entry
// format the Copilot CLI loads, code-split chunks, a web app with Worker/WASM/CSS assets, and a
// runtime dependency in the extension's own node_modules.
const sample = path.resolve(__dirname, '../../fixtures/canvas-extensions/built-app/build.mjs');
const formats = ['mjs', 'cjs', 'js'] as const;

describe('npm-built canvas extensions', () => {
    let root: string;
    let repo: string;
    let dataDir: string;
    const hosts: CanvasExtensionHost[] = [];

    beforeAll(async () => {
        root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'coc-built-ext-')));
        repo = path.join(root, 'repo');
        dataDir = path.join(root, 'data');
        const { buildExtension } = await import(pathToFileURL(sample).href) as {
            buildExtension(outDir: string, format: string): Promise<string>;
        };
        for (const format of formats) {
            await buildExtension(path.join(repo, '.github', 'extensions', `built-${format}`), format);
        }
    }, 60_000);

    afterAll(async () => {
        await Promise.all(hosts.splice(0).map(host => host.dispose()));
        await fs.rm(root, { recursive: true, force: true });
    });

    async function discover() {
        const store = { getWorkspaces: async () => [{ id: 'ws', name: 'repo', rootPath: repo }] };
        return (await discoverCanvasExtensions({
            config: { canvasExtensions: { enabled: true } }, store: store as never, dataDir, workspaceId: 'ws',
        })).filter(extension => extension.ownerWorkspaceId === 'ws');
    }

    it('discovers .mjs, .cjs and .js entries like the Copilot CLI', async () => {
        const found = await discover();
        expect(found.map(extension => [extension.name, path.basename(extension.extensionPath)])).toEqual([
            ['built-cjs', 'extension.cjs'], ['built-js', 'extension.js'], ['built-mjs', 'extension.mjs'],
        ]);
        expect(found.every(extension => extension.description === 'Bundled sample canvas extension')).toBe(true);
    });

    it.each(formats)('runs the %s bundle end to end through the real host', async format => {
        const extension = (await discover()).find(candidate => candidate.name === `built-${format}`)!;
        const send = vi.fn(async () => ({ messageId: 'message-1' }));
        const host = await CanvasExtensionHost.start({
            config: { canvasExtensions: { enabled: true } }, extension, workspaceId: 'ws',
            processId: `conversation-${format}`, dataDir, log: vi.fn(), send,
            ephemeralQuery: vi.fn(async () => ({ answer: '' })), timeoutMs: 20_000,
        });
        hosts.push(host);
        // Declarations come from a JSON module bundled into the entry.
        expect(host.declarations).toEqual([expect.objectContaining({
            id: 'built-app', actions: [expect.objectContaining({ name: 'node_checks' }), expect.objectContaining({ name: 'page_report' })],
        })]);

        const instance = { canvasId: 'built-app', instanceId: `instance-${format}` };
        const opened = await host.open(instance);
        const url = new URL(opened.url!);
        expect(url.hostname).toBe('localhost');
        const base = `http://127.0.0.1:${url.port}`;
        for (const [file, type] of [
            ['/', 'text/html'], ['/main.js', 'text/javascript'], ['/worker.js', 'text/javascript'],
            ['/main.css', 'text/css'], ['/add.wasm', 'application/wasm'],
        ]) {
            const response = await fetch(base + file);
            expect(response.status, file).toBe(200);
            expect(response.headers.get('content-type'), file).toContain(type);
        }
        const main = await (await fetch(`${base}/main.js`)).text();
        const chunk = /["'](\.\/chunks\/lazy-panel-[A-Z0-9]+\.js)["']/.exec(main)?.[1];
        expect(chunk).toBeDefined();
        expect((await fetch(new URL(chunk!, `${base}/`))).status).toBe(200);

        await expect(host.invoke({ ...instance, actionName: 'node_checks' })).resolves.toEqual({
            entryFormat: format,
            lazy: 'node chunk loaded',
            dependency: 'hello from node_modules',
            manifestCanvas: 'built-app',
            workingDirectory: repo,
            workspacePath: expect.stringContaining(path.join(dataDir, 'repos')),
        });

        // The page posts its checks back to the extension; an agent action reads them.
        const pending = host.invoke({ ...instance, actionName: 'page_report' });
        await fetch(`${base}/report`, { method: 'POST', body: JSON.stringify({ worker: 42, wasm: 5 }) });
        await expect(pending).resolves.toEqual({ worker: 42, wasm: 5 });
        await host.close(instance);
    }, 40_000);

    it('loads extension.mjs first when a folder holds several entries', async () => {
        const folder = path.join(repo, '.github', 'extensions', 'built-cjs');
        await fs.writeFile(path.join(folder, 'extension.js'), 'throw new Error("never loaded");');
        await fs.writeFile(path.join(folder, 'extension.mjs'), 'throw new Error("never loaded");');
        try {
            const entry = (await discover()).find(candidate => candidate.name === 'built-cjs')!;
            expect(path.basename(entry.extensionPath)).toBe('extension.mjs');
            await fs.rm(path.join(folder, 'extension.mjs'));
            const next = (await discover()).find(candidate => candidate.name === 'built-cjs')!;
            expect(path.basename(next.extensionPath)).toBe('extension.cjs');
        } finally {
            await fs.rm(path.join(folder, 'extension.js'), { force: true });
            await fs.rm(path.join(folder, 'extension.mjs'), { force: true });
        }
    });
});
