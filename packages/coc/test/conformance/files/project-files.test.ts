/**
 * Project files: the shared `files/` folder of a project and its pins, over FileService's
 * PROJECT_FILES root: list, upload, folder, move (pins follow), pin, delete (pins drop).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { FileService, RootKind, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRepoGroup, readRepoGroup, projectFilesRoot } from '../../../src/server/workspaces/repo-group-workspace';
import { wire } from '../../helpers/file-rpc';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';

const connect = (url: string) => createCocClient(FileService, createCocTransport({ baseUrl: url }));

describe.skipIf(rustFrontUnavailable())('project files', () => {
    let dataDir: string;
    let server: Awaited<ReturnType<typeof startFilesServer>>;
    let groupId: string;
    let root: string;
    let rpc: ReturnType<typeof connect>;
    const at = (project: string) => ({ kind: RootKind.PROJECT_FILES, id: project });
    const list = (project: string, folder: string) => rpc.listFiles({ root: at(project), path: folder });
    const pins = async () => (await rpc.listFiles({ root: at(groupId), recursive: true })).files.filter(f => f.pinned).map(f => f.path);
    const pin = (p: string, pinned: boolean) => rpc.updateFile({ root: at(groupId), path: p, file: { pinned }, updateMask: { paths: ['pinned'] } });
    const move = (from: string, to: string) => rpc.updateFile({ root: at(groupId), path: from, file: { path: to }, updateMask: { paths: ['path'] } });

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-files-test-'));
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        groupId = (await createRepoGroup(dataDir, store, { name: 'Files', members: [] })).id;
        store.close();
        root = projectFilesRoot(dataDir, groupId);
        server = await startFilesServer(dataDir);
        rpc = connect(server.url);
    });

    afterEach(() => server.close());

    const upload = (filePath: string, text: string) => wire(rpc.createFile({ root: at(groupId), path: filePath, content: Buffer.from(text).toString('base64'), binary: true }));

    it('lists an empty, not yet created folder', async () => {
        expect(await list(groupId, '')).toMatchObject({ rootPath: root, files: [], storage: { usedBytes: 0n } });
        expect(await pins()).toEqual([]);
    });

    it('uploads, lists folders first, and counts their size', async () => {
        expect((await upload('notes/plan.md', '# Plan')).status).toBe(200);
        expect((await upload('b.txt', 'bee')).status).toBe(200);
        const top = await list(groupId, '');
        expect(top.files.map(e => [e.path, e.isDir])).toEqual([['notes', true], ['b.txt', false]]);
        expect(top.storage?.usedBytes).toBe(BigInt('# Plan'.length + 'bee'.length));
        const inner = await list(groupId, 'notes');
        expect(inner.files).toMatchObject([{ path: 'notes/plan.md', name: 'plan.md', isDir: false, size: 6n }]);
    });

    it('refuses paths outside the folder and unknown projects', async () => {
        expect((await upload('../escape.txt', 'x')).status).toBe(400);
        expect(fs.existsSync(path.join(dataDir, 'repos', groupId, 'escape.txt'))).toBe(false);
        expect((await wire(list('group-missing', ''))).status).toBe(404);
    });

    it('pins a file, follows it through a folder move, and drops it on delete', async () => {
        await upload('specs/api.md', 'spec');
        expect((await wire(pin('nope.md', true))).status).toBe(404);
        await pin('specs/api.md', true);
        expect(await pins()).toEqual(['specs/api.md']);
        expect(readRepoGroup(dataDir, groupId)?.pinnedFiles).toEqual(['specs/api.md']);

        await move('specs', 'docs/specs');
        expect(await pins()).toEqual(['docs/specs/api.md']);
        expect(fs.readFileSync(path.join(root, 'docs', 'specs', 'api.md'), 'utf-8')).toBe('spec');
        expect((await wire(move('docs', 'docs/inner'))).status).toBe(400);

        await rpc.deleteFile({ root: at(groupId), path: 'docs' });
        expect(await pins()).toEqual([]);
        expect(fs.existsSync(path.join(root, 'docs'))).toBe(false);
        expect(readRepoGroup(dataDir, groupId)?.pinnedFiles).toBeUndefined();
    });

    it('creates folders and refuses to overwrite on move', async () => {
        expect((await rpc.createFile({ root: at(groupId), path: 'out', isDir: true })).file).toMatchObject({ path: 'out', isDir: true });
        await upload('a.txt', 'a');
        await upload('b.txt', 'b');
        expect((await wire(move('a.txt', 'b.txt'))).status).toBe(409);
        expect((await wire(move('a.txt', 'out/a.txt'))).status).toBe(200);
        expect(fs.readFileSync(path.join(root, 'out', 'a.txt'), 'utf-8')).toBe('a');
    });
});
