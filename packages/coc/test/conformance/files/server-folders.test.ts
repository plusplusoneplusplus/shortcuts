/** Browsing this machine's folders (FileService ListFiles, server root). */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FileService, RootKind, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';

describe.skipIf(rustFrontUnavailable())('server folders', () => {
    let server: Awaited<ReturnType<typeof startFilesServer>>;

    beforeAll(async () => {
        server = await startFilesServer(fs.mkdtempSync(path.join(os.tmpdir(), 'server-folders-test-')));
    });
    afterAll(() => server?.close());

    /** The old `GET /api/fs/browse` answer, read over the server's FileService. */
    async function browse(dir: string, showHidden = false): Promise<{ status: number; body: string }> {
        const rpc = createCocClient(FileService, createCocTransport({ baseUrl: server.url }));
        try {
            const res = await rpc.listFiles({ root: { kind: RootKind.SERVER }, path: dir, showHidden });
            return { status: 200, body: JSON.stringify({
                path: res.rootPath,
                parent: res.parent || null,
                entries: res.files.map(f => ({ name: f.name, type: 'directory', isGitRepo: f.isGitRepo })),
                ...(res.drives.length ? { drives: res.drives } : {}),
            }) };
        } catch (err) {
            if (!(err instanceof ConnectError)) {throw err;}
            return { status: err.code === Code.NotFound ? 404 : 500, body: JSON.stringify({ error: err.rawMessage }) };
        }
    }

    it('should browse a valid directory', async () => {
        // Create a temp dir with subdirectories
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-test-'));
        fs.mkdirSync(path.join(tmpDir, 'subdir-a'));
        fs.mkdirSync(path.join(tmpDir, 'subdir-b'));
        fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'hello');

        const res = await browse(tmpDir);
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.path).toBe(tmpDir);
        expect(body.parent).toBe(path.dirname(tmpDir));
        // Only directories returned, not files
        expect(body.entries).toHaveLength(2);
        expect(body.entries[0].name).toBe('subdir-a');
        expect(body.entries[0].type).toBe('directory');
        expect(body.entries[1].name).toBe('subdir-b');

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('should return 404 for non-existent path', async () => {
        const fakePath = path.join(os.tmpdir(), 'nonexistent-browse-' + Date.now());

        const res = await browse(fakePath);
        expect(res.status).toBe(404);
        const body = JSON.parse(res.body);
        expect(body.error).toMatch(/not found/i);
    });

    it('should default to home directory when no path provided', async () => {

        const res = await browse('');
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.path).toBe(os.homedir());
        expect(Array.isArray(body.entries)).toBe(true);
    });

    it('should allow browsing the parent of home directory', async () => {
        const parentDir = path.dirname(os.homedir());

        const res = await browse(parentDir);
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.path).toBe(parentDir);
        expect(Array.isArray(body.entries)).toBe(true);
    });

    it('should include drive list metadata on Windows', async () => {
        if (process.platform !== 'win32') {
            return;
        }
        const homeDir = os.homedir();
        const currentDriveRoot = path.parse(homeDir).root;

        const res = await browse(homeDir);
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(Array.isArray(body.drives)).toBe(true);
        expect(body.drives).toContain(currentDriveRoot);
    });

    it('should show hidden directories with showHidden=true', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-show-hidden-'));
        fs.mkdirSync(path.join(tmpDir, '.hidden'));
        fs.mkdirSync(path.join(tmpDir, 'visible'));

        const res = await browse(tmpDir, true);
        const body = JSON.parse(res.body);
        expect(body.entries).toHaveLength(2);
        const names = body.entries.map((e: any) => e.name);
        expect(names).toContain('.hidden');
        expect(names).toContain('visible');

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
});
