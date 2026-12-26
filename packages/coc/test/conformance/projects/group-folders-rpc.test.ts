/**
 * Tests the REST API for filing whole chat *groups* into chat folders, against a
 * real SqliteProcessStore through the actual server.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';
import type { ChatFolder } from '@plusplusoneplusplus/coc-native';
import { chatListRequest, isChatListUrl } from '../../helpers/chat-list-rpc-request';

const GROUP_FOLDER_TYPES = ['ralph-session', 'spawned-tree'];
function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
    if (isChatListUrl(url)) {return chatListRequest(url, options) as never;}
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf-8') });
                });
            },
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

function withJSON(method: string) {
    return (url: string, data?: unknown) =>
        request(url, {
            method,
            body: data === undefined ? undefined : JSON.stringify(data),
            headers: { 'Content-Type': 'application/json' },
        });
}

const postJSON = withJSON('POST');
const patchJSON = withJSON('PATCH');
const deleteJSON = withJSON('DELETE');

// ============================================================================
// Routes
// ============================================================================

describe.skipIf(rustFrontUnavailable())('Group Folder REST API', { timeout: 30_000 }, () => {
    let server: Awaited<ReturnType<typeof startFilesServer>>;
    let baseUrl: string;
    let tmpDir: string;
    let store: SqliteProcessStore;
    let wsId: string;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-group-folder-'));
        store = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'processes.db') });
        await store.registerWorkspace({ id: 'ws-group-folder', name: 'Group Folder WS', rootPath: '/tmp/test-repo' });

        server = await startFilesServer(tmpDir);
        baseUrl = server.url;

        const workspaces = await store.getWorkspaces();
        wsId = workspaces.find(ws => ws.name === 'Group Folder WS')!.id;
    });

    afterEach(async () => {
        store.close();
        await server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function createFolder(name: string): Promise<ChatFolder> {
        const res = await postJSON(`${baseUrl}/api/workspaces/${wsId}/chat-folders`, { name });
        expect(res.status).toBe(200);
        return JSON.parse(res.body).folder as ChatFolder;
    }

    async function readGroupFolders(): Promise<Record<string, string>> {
        const res = await request(`${baseUrl}/api/workspaces/${wsId}/group-folders`);
        expect(res.status).toBe(200);
        return JSON.parse(res.body).groups as Record<string, string>;
    }

    function groupFolderUrl(type: string, groupId: string) {
        return `${baseUrl}/api/workspaces/${wsId}/group-folders/${encodeURIComponent(type)}/${encodeURIComponent(groupId)}`;
    }

    it('files a ralph session, then unfiles it with null', async () => {
        const folder = await createFolder('Auth rewrite');

        const filed = await patchJSON(groupFolderUrl('ralph-session', 'sess-1'), { folderId: folder.id });
        expect(filed.status).toBe(200);
        expect(JSON.parse(filed.body)).toMatchObject({
            type: 'ralph-session',
            groupId: 'sess-1',
            folderId: folder.id,
        });

        expect(await readGroupFolders()).toEqual({ [`ralph-session:sess-1`]: folder.id });

        const unfiled = await patchJSON(groupFolderUrl('ralph-session', 'sess-1'), { folderId: null });
        expect(unfiled.status).toBe(200);
        expect(JSON.parse(unfiled.body).folderId).toBeNull();
        expect(await readGroupFolders()).toEqual({});
    });

    it('files each of the four group types, including spawned-tree', async () => {
        const folder = await createFolder('Everything');
        for (const type of GROUP_FOLDER_TYPES) {
            const res = await patchJSON(groupFolderUrl(type, `g-${type}`), { folderId: folder.id });
            expect(res.status).toBe(200);
        }
        const map = await readGroupFolders();
        expect(Object.keys(map).sort()).toEqual(
            GROUP_FOLDER_TYPES.map(type => `${type}:g-${type}`).sort(),
        );
    });

    it('moves a group between folders without leaving the old assignment', async () => {
        const a = await createFolder('A');
        const b = await createFolder('B');
        await patchJSON(groupFolderUrl('spawned-tree', 'run-1'), { folderId: a.id });
        await patchJSON(groupFolderUrl('spawned-tree', 'run-1'), { folderId: b.id });
        expect(await readGroupFolders()).toEqual({ 'spawned-tree:run-1': b.id });
    });

    it('rejects an unknown group type with 400', async () => {
        const folder = await createFolder('Auth rewrite');
        const res = await patchJSON(groupFolderUrl('chat-folder', 'sess-1'), { folderId: folder.id });
        expect(res.status).toBe(400);
        expect(JSON.parse(res.body).error).toMatch(/group type/i);
    });

    it('rejects a missing folder with 404', async () => {
        const missing = await patchJSON(groupFolderUrl('ralph-session', 'sess-1'), { folderId: 'folder-nope' });
        expect(missing.status).toBe(404);

        expect(await readGroupFolders()).toEqual({});
    });

    it('404s an unknown workspace', async () => {
        const res = await request(`${baseUrl}/api/workspaces/ws-does-not-exist/group-folders`);
        expect(res.status).toBe(404);
    });

    it('deleting the folder unfiles its groups and reports them', async () => {
        const folder = await createFolder('Auth rewrite');
        const other = await createFolder('Keep me');
        await patchJSON(groupFolderUrl('ralph-session', 'sess-1'), { folderId: folder.id });
        await patchJSON(groupFolderUrl('spawned-tree', 'root-1'), { folderId: folder.id });
        await patchJSON(groupFolderUrl('ralph-session', 'sess-9'), { folderId: other.id });

        const res = await deleteJSON(`${baseUrl}/api/workspaces/${wsId}/chat-folders/${folder.id}`);
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.deleted).toBe(true);
        expect([...body.unfiledGroups].sort()).toEqual(['ralph-session:sess-1', 'spawned-tree:root-1']);

        expect(await readGroupFolders()).toEqual({ 'ralph-session:sess-9': other.id });
    });
});
