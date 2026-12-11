import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileCanvasServer } from '../../../src/server/canvas-extensions/file-canvas-server';

describe('FileCanvasServer', () => {
    let tmp: string;
    let extensionDir: string;
    let server: FileCanvasServer;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'file-canvas-'));
        extensionDir = path.join(tmp, 'my-extension');
        fs.mkdirSync(path.join(extensionDir, 'dist', 'assets'), { recursive: true });
        fs.writeFileSync(path.join(extensionDir, 'dist', 'index.html'), '<script src="assets/app.js"></script>');
        fs.writeFileSync(path.join(extensionDir, 'dist', 'assets', 'app.js'), 'console.log(1)');
        fs.writeFileSync(path.join(extensionDir, 'dist', 'my page.html'), 'spaced');
        fs.writeFileSync(path.join(tmp, 'secret.txt'), 'secret');
        server = new FileCanvasServer(extensionDir);
    });

    afterEach(() => {
        server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('passes non-file URLs through unchanged', async () => {
        expect(await server.resolve(undefined)).toBeUndefined();
        expect(await server.resolve('http://localhost:3000/x')).toBe('http://localhost:3000/x');
    });

    it('serves a file page inside the extension folder on loopback, with its relative assets', async () => {
        const fileUrl = pathToFileURL(path.join(extensionDir, 'dist', 'index.html')).href + '?a=1#top';
        const url = await server.resolve(fileUrl);
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/dist\/index\.html\?a=1#top$/);
        const page = await fetch(url!);
        expect(page.status).toBe(200);
        expect(page.headers.get('content-type')).toContain('text/html');
        expect(page.headers.get('cache-control')).toBe('no-store');
        expect(await page.text()).toContain('assets/app.js');
        const asset = await fetch(new URL('assets/app.js', url!));
        expect(asset.headers.get('content-type')).toContain('text/javascript');
        expect(await asset.text()).toBe('console.log(1)');
        const spaced = await server.resolve(pathToFileURL(path.join(extensionDir, 'dist', 'my page.html')).href);
        expect(await (await fetch(spaced!)).text()).toBe('spaced');
        const index = await fetch(new URL('/dist/', url!));
        expect(await index.text()).toContain('assets/app.js');
    });

    it('refuses file pages outside the extension folder or missing', async () => {
        await expect(server.resolve(pathToFileURL(path.join(tmp, 'secret.txt')).href)).rejects.toThrow('inside the extension folder');
        await expect(server.resolve(pathToFileURL(path.join(extensionDir, 'nope.html')).href)).rejects.toThrow('not a readable file');
    });

    it('never serves files outside the extension folder, including through traversal and links', async () => {
        const url = new URL((await server.resolve(pathToFileURL(path.join(extensionDir, 'dist', 'index.html')).href))!);
        expect((await fetch(`${url.origin}/..%2fsecret.txt`)).status).toBe(404);
        expect((await fetch(`${url.origin}/dist/%2e%2e/%2e%2e/secret.txt`)).status).toBe(404);
        expect((await fetch(`${url.origin}/missing.html`)).status).toBe(404);
        expect((await fetch(url, { method: 'POST' })).status).toBe(405);
        let linked = false;
        try {
            fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(extensionDir, 'link.txt'));
            linked = true;
        } catch { /* symlinks need privileges on some Windows machines */ }
        if (linked) {
            expect((await fetch(`${url.origin}/link.txt`)).status).toBe(404);
            await expect(server.resolve(pathToFileURL(path.join(extensionDir, 'link.txt')).href)).rejects.toThrow('inside the extension folder');
        }
    });

    it('stops serving after dispose', async () => {
        const url = (await server.resolve(pathToFileURL(path.join(extensionDir, 'dist', 'index.html')).href))!;
        server.dispose();
        await expect(fetch(url)).rejects.toThrow();
    });
});
