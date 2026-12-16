import { test, expect } from '@playwright/test';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { connect } from 'node:net';
import { CanvasExtensionHost } from '../../src/server/canvas-extensions/extension-host';
import { startServer, stopServer } from '../fixtures/canvas-extensions/built-app/src/server';

// The npm-built sample in a real browser: a localhost canvas URL, a code-split chunk loaded with
// import(), a module Worker, streamed WASM and bundled CSS, with results posted back to the
// extension and read through an agent action.
const formats = ['mjs', 'cjs'] as const;

test('built app shutdown closes an accepted browser preconnect without HTTP headers', async () => {
    const server = await startServer(os.tmpdir(), () => {});
    const accepted = once(server, 'connection');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture listener unavailable');
    const socket = connect(address.port, '127.0.0.1');
    try {
        await accepted;
        await stopServer(server);
    } finally {
        socket.destroy();
        server.closeAllConnections();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

for (const format of formats) {
    test(`built ${format} canvas extension runs its web app`, async ({ page }) => {
        const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'coc-built-app-e2e-')));
        const folder = path.join(root, 'repo', '.github', 'extensions', 'built-app');
        const { buildExtension } = await import(pathToFileURL(path.resolve(__dirname, '../fixtures/canvas-extensions/built-app/build.mjs')).href) as {
            buildExtension(outDir: string, format: string): Promise<string>;
        };
        const extensionPath = await buildExtension(folder, format);
        const host = await CanvasExtensionHost.start({
            config: { canvasExtensions: { enabled: true } },
            extension: {
                extensionKey: 'ws:built-app', name: 'built-app', ownerWorkspaceId: 'ws',
                extensionPath, cwd: path.join(root, 'repo'), contentHash: 'e2e',
            },
            workspaceId: 'ws', processId: `conversation-${format}`, dataDir: path.join(root, 'data'), log: () => undefined,
            send: async () => ({ messageId: 'message-1' }), ephemeralQuery: async () => ({ answer: '' }),
            timeoutMs: 20_000,
        });
        try {
            const instance = { canvasId: 'built-app', instanceId: 'instance-1' };
            const opened = await host.open(instance);
            expect(new URL(opened.url!).hostname).toBe('localhost');
            const errors: string[] = [];
            page.on('pageerror', error => errors.push(error.message));
            const report = host.invoke({ ...instance, actionName: 'page_report' });
            await page.goto(opened.url!);
            await expect(report).resolves.toEqual({
                lazyChunk: 'browser chunk loaded', worker: 42, wasm: 5, css: 'rgb(1, 2, 3)',
            });
            await expect(page.locator('#report')).toContainText('"worker": 42');
            expect(errors).toEqual([]);
            await host.close(instance);
        } finally {
            await host.dispose();
            await fs.rm(root, { recursive: true, force: true });
        }
    });
}
