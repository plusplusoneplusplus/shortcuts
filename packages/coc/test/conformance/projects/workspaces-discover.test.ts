/**
 * Tests for GET /api/workspaces/discover?path=<dir>
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';
import { workspaceRequest } from '../../helpers/workspace-rpc-request';

// ── Helpers ───────────────────────────────────────────────────────────────────

let tmpDir: string;
let dataDir: string;
let store: SqliteProcessStore;
let server: Awaited<ReturnType<typeof startFilesServer>>;

function makeGitDir(parentDir: string, name: string): string {
    const dir = path.join(parentDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    return dir;
}

function makePlainDir(parentDir: string, name: string): string {
    const dir = path.join(parentDir, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

async function get(urlPath: string): Promise<{ status: number; body: any }> {
    const r = await workspaceRequest(`${server.url}${urlPath}`);
    return { status: r.status, body: JSON.parse(r.body) };
}

// ── Setup / Teardown ──────────────────────────────────────────────────────────

beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-discover-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-discover-data-'));
    server = await startFilesServer(dataDir);
    store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
});

afterEach(async () => {
    store?.close();
    await server?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe.skipIf(rustFrontUnavailable())('GET /api/workspaces/discover', { timeout: 30_000 }, () => {
    it('returns git repos found in child directories', async () => {
        makeGitDir(tmpDir, 'repo-a');
        makeGitDir(tmpDir, 'repo-b');
        makePlainDir(tmpDir, 'not-a-repo');

        const { status, body } = await get(
            `/api/workspaces/discover?path=${encodeURIComponent(tmpDir)}`,
        );

        expect(status).toBe(200);
        expect(Array.isArray(body.repos)).toBe(true);
        expect(body.repos).toHaveLength(2);
        const names = body.repos.map((r: any) => r.name).sort();
        expect(names).toEqual(['repo-a', 'repo-b']);
    });

    it('sets name to basename of directory path', async () => {
        makeGitDir(tmpDir, 'my-project');

        const { body } = await get(
            `/api/workspaces/discover?path=${encodeURIComponent(tmpDir)}`,
        );

        expect(body.repos[0].name).toBe('my-project');
        expect(body.repos[0].path).toContain('my-project');
    });

    it('excludes already-registered repos', async () => {
        const repoA = makeGitDir(tmpDir, 'repo-a');
        makeGitDir(tmpDir, 'repo-b');

        await store.registerWorkspace({ id: 'ws-1', name: 'repo-a', rootPath: repoA });

        const { status, body } = await get(
            `/api/workspaces/discover?path=${encodeURIComponent(tmpDir)}`,
        );

        expect(status).toBe(200);
        expect(body.repos).toHaveLength(1);
        expect(body.repos[0].name).toBe('repo-b');
    });

    it('returns empty array when no git repos found', async () => {
        makePlainDir(tmpDir, 'plain-a');
        makePlainDir(tmpDir, 'plain-b');

        const { status, body } = await get(
            `/api/workspaces/discover?path=${encodeURIComponent(tmpDir)}`,
        );

        expect(status).toBe(200);
        expect(body.repos).toEqual([]);
    });

    it('returns 400 when path param is missing', async () => {
        const { status, body } = await get('/api/workspaces/discover');
        expect(status).toBe(400);
        expect(body.error).toMatch(/path/i);
    });

    it('returns 400 when path does not exist', async () => {
        const nonExistent = path.join(tmpDir, 'does-not-exist');
        const { status, body } = await get(
            `/api/workspaces/discover?path=${encodeURIComponent(nonExistent)}`,
        );
        expect(status).toBe(400);
        expect(body.error).toMatch(/does not exist/i);
    });

    it('returns 400 when path is a file, not a directory', async () => {
        const filePath = path.join(tmpDir, 'some-file.txt');
        fs.writeFileSync(filePath, 'hello');

        const { status, body } = await get(
            `/api/workspaces/discover?path=${encodeURIComponent(filePath)}`,
        );
        expect(status).toBe(400);
        expect(body.error).toMatch(/not a directory/i);
    });

    // ── Self-detection: scanned directory is itself a git repo ─────────────

    it('includes the scanned directory itself when it is a git repo', async () => {
        // Make tmpDir itself a git repo (no child repos)
        fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });

        const { status, body } = await get(
            `/api/workspaces/discover?path=${encodeURIComponent(tmpDir)}`,
        );

        expect(status).toBe(200);
        expect(body.repos).toHaveLength(1);
        expect(body.repos[0].path).toBe(tmpDir);
        expect(body.repos[0].name).toBe(path.basename(tmpDir));
    });

    it('excludes self from results when already registered', async () => {
        fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });

        await store.registerWorkspace({ id: 'ws-self', name: path.basename(tmpDir), rootPath: tmpDir });

        const { status, body } = await get(
            `/api/workspaces/discover?path=${encodeURIComponent(tmpDir)}`,
        );

        expect(status).toBe(200);
        expect(body.repos).toEqual([]);
    });

    it('returns self when self is git repo but only children are registered', async () => {
        fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
        const childRepo = makeGitDir(tmpDir, 'child-repo');

        await store.registerWorkspace({ id: 'ws-child', name: 'child-repo', rootPath: childRepo });

        const { status, body } = await get(
            `/api/workspaces/discover?path=${encodeURIComponent(tmpDir)}`,
        );

        expect(status).toBe(200);
        expect(body.repos).toHaveLength(1);
        expect(body.repos[0].path).toBe(tmpDir);
    });
});
