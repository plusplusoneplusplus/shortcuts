/**
 * FileService repo and project files roots, served directly: repo roots over
 * the native file index (`RepoTreeService`, stubbed here), project files over
 * `createProjectFileOps` on a real project folder.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { RootKind } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { RepoTreeService } from '../../src/server/repos/tree-service';
import { createRepoGroup, readRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { fileRpcClient } from './helpers/file-rpc';

describe('FileService repo root', () => {
    const calls: unknown[][] = [];
    const notFound = () => Object.assign(new Error('File not found: x'), {});
    const tree = {
        resolveRepoRoot: async (id: string) => (id === 'ws1' ? '/repo' : undefined),
        resolveDeletionRoot: async (id: string) => (id === 'ws1' ? '/repo' : undefined),
        listDirectoryDeep: async (...args: unknown[]) => {
            calls.push(['tree', ...args]);
            return { entries: [
                { name: 'lib', type: 'dir', path: 'src/lib', children: [{ name: 'x.ts', type: 'file', size: 2, path: 'src/lib/x.ts' }] },
                { name: 'a.ts', type: 'file', size: 12, path: 'src/a.ts' },
            ], truncated: true };
        },
        listFilesRecursive: async (...args: unknown[]) => { calls.push(['files', ...args]); return { files: ['a.ts', 'src/b.ts'], truncated: false }; },
        readBlob: async (_id: string, p: string) => {
            if (p === 'logo.png') {return { content: 'iVBO', encoding: 'base64', invalidUtf8: false, mimeType: 'image/png' };}
            if (p === 'README.md') {return { content: '# hi', encoding: 'utf-8', invalidUtf8: false, mimeType: 'text/markdown' };}
            if (p === 'latin1.txt') {return { content: 'caf\uFFFD', encoding: 'utf-8', invalidUtf8: true, mimeType: 'text/plain' };}
            if (p === 'dir') {throw new Error('Not a file: dir');}
            throw notFound();
        },
        writeBlob: async (...args: unknown[]) => { calls.push(['write', ...args]); },
        deleteEntry: async (_id: string, p: string) => {
            if (p === 'busy') {throw Object.assign(new Error('changed'), { code: 'ENTRY_CHANGED' });}
            calls.push(['delete', p]);
        },
        searchFiles: async (...args: unknown[]) => { calls.push(['search', ...args]); return { results: [{ path: 'src/index.ts', score: 9, indices: [4, 5, 6] }], truncated: false }; },
        searchContent: async (_id: string, q: string, opts: unknown) => {
            calls.push(['content', q, opts]);
            if (q === '(') {throw Object.assign(new Error('regex parse error'), { code: 'InvalidArg' });}
            return { matches: [
                { path: 'a.ts', line: 2, text: 'foo = foo', startColumn: 0, endColumn: 3, before: ['// one'], after: [] },
                { path: 'a.ts', line: 2, text: 'foo = foo', startColumn: 6, endColumn: 9, before: ['// one'], after: [] },
                { path: 'b.ts', line: 7, text: 'foo', startColumn: 0, endColumn: 3, group: 1, before: [], after: [] },
            ], truncated: false };
        },
    } as unknown as RepoTreeService;
    const client = () => fileRpcClient({ tree });
    const repo = { kind: RootKind.REPO, id: 'ws1' };

    beforeEach(() => { calls.length = 0; });

    it('lists folders to a depth (flattened, folder first), recursively, and with ignored files', async () => {
        const listed = await client().listFiles({ root: repo, path: 'src/', depth: 2, showIgnored: true });
        expect(listed.files.map(f => [f.path, f.isDir, f.size])).toEqual([['src/lib', true, 0n], ['src/lib/x.ts', false, 2n], ['src/a.ts', false, 12n]]);
        expect(listed.truncated).toBe(true);
        expect(calls[0]).toEqual(['tree', 'ws1', 'src', 2, { showIgnored: true }]);
        expect((await client().listFiles({ root: repo, recursive: true })).files.map(f => f.path)).toEqual(['a.ts', 'src/b.ts']);
        expect(calls[1]).toEqual(['files', 'ws1', '.', { showIgnored: false }]);
        await expect(client().listFiles({ root: { kind: RootKind.REPO, id: 'missing' } })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('reads, creates only missing files, writes text and maps read errors', async () => {
        expect(await client().getFile({ root: repo, path: 'logo.png' })).toMatchObject({ content: 'iVBO', binary: true, mimeType: 'image/png', file: { size: 3n } });
        expect(await client().getFile({ root: repo, path: 'latin1.txt' })).toMatchObject({ content: 'caf\uFFFD', binary: false, invalidUtf8: true });
        await expect(client().getFile({ root: repo, path: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client().getFile({ root: repo, path: 'dir' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().createFile({ root: repo, path: 'README.md', content: 'x' })).rejects.toMatchObject({ code: Code.AlreadyExists });
        expect((await client().createFile({ root: repo, path: 'new.md', content: 'hello' })).file).toMatchObject({ path: 'new.md', size: 5n });
        await client().updateFile({ root: repo, path: 'README.md', content: '# hello', updateMask: { paths: ['content'] } });
        expect(calls).toEqual([['write', 'ws1', 'new.md', 'hello'], ['write', 'ws1', 'README.md', '# hello']]);
        await expect(client().createFile({ root: repo, path: 'dir', isDir: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('deletes entries, mapping a changed entry to Aborted', async () => {
        await client().deleteFile({ root: repo, path: 'old' });
        expect(calls).toEqual([['delete', 'old']]);
        await expect(client().deleteFile({ root: repo, path: 'busy' })).rejects.toMatchObject({ code: Code.Aborted });
        await expect(client().deleteFile({ root: { kind: RootKind.REPO, id: 'virtual' }, path: 'a' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('checks the revision read, preserves newer disk content, and returns each saved revision', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-repo-revision-'));
        const target = path.join(dir, 'a.txt');
        const rpc = fileRpcClient({ tree: {
            ...tree,
            resolveRepoRoot: async () => dir,
            readBlob: async () => {
                const bytes = fs.readFileSync(target);
                const binary = bytes.includes(0);
                return { content: bytes.toString(binary ? 'base64' : 'utf8'), encoding: binary ? 'base64' : 'utf-8', invalidUtf8: false, mimeType: 'text/plain' };
            },
            writeBlob: async (_id: string, _path: string, content: string) => { fs.writeFileSync(target, content); },
        } as RepoTreeService });
        const get = () => rpc.getFile({ root: repo, path: 'a.txt' });
        const save = (content: string, baseRevision: string) => rpc.updateFile({
            root: repo, path: 'a.txt', content, baseRevision, updateMask: { paths: ['content'] },
        });
        try {
            fs.writeFileSync(target, 'one');
            const first = (await get()).file!.revision;
            expect(first).toBe('7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed');
            fs.writeFileSync(target, 'newer');
            const newer = (await get()).file!.revision;
            expect(newer).not.toBe(first);
            for (const stale of [first, 'stale']) {
                await expect(save('mine', stale)).rejects.toMatchObject({ code: Code.Aborted });
                expect(fs.readFileSync(target, 'utf8')).toBe('newer');
            }
            const second = (await save('two', newer)).file!.revision;
            expect(second).toBe((await get()).file!.revision);
            const third = (await save('three', second)).file!.revision;
            expect(third).not.toBe(second);
            expect(third).toBe((await get()).file!.revision);
            const concurrent = await Promise.allSettled([save('left', third), save('right', third)]);
            expect(concurrent.filter(result => result.status === 'fulfilled')).toHaveLength(1);
            expect(concurrent.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: Code.Aborted } });
            fs.unlinkSync(target);
            await expect(save('mine', third)).rejects.toMatchObject({ code: Code.Aborted });
            expect(fs.existsSync(target)).toBe(false);
            const forced = (await save('forced', '')).file!.revision;
            expect(fs.readFileSync(target, 'utf8')).toBe('forced');
            const binary = (await save('with\0nul', forced)).file!.revision;
            expect((await get()).binary).toBe(true);
            expect((await get()).file!.revision).toBe(binary);
            await save('text again', binary);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('searches names with scores and text with context, one result per line', async () => {
        const byName = await client().searchFiles({ root: repo, query: 'idx', limit: 500, showIgnored: true });
        expect(byName.results[0]).toMatchObject({ path: 'src/index.ts', line: 0, text: 'index.ts', score: 9 });
        expect(byName.results[0].highlights).toEqual([expect.objectContaining({ start: 4, length: 3 })]);
        expect(calls[0]).toEqual(['search', 'ws1', 'idx', { limit: 200, showIgnored: true }]);
        const byText = await client().searchFiles({
            root: repo, query: 'foo', content: true, path: 'src', trackedOnly: true, includeUntracked: true, include: ['*.ts'], exclude: ['dist/**'],
        });
        expect(byText.results.map(r => [r.path, r.line, r.highlights.map(h => h.start), r.before, r.group])).toEqual([
            ['a.ts', 2, [0, 6], ['// one'], undefined],
            ['b.ts', 7, [0], [], 1],
        ]);
        expect(calls[1]).toEqual(['content', 'foo', expect.objectContaining({
            path: 'src', fileScope: 'tracked', includeUntracked: true, include: ['*.ts'], exclude: ['dist/**'], showIgnored: false,
        })]);
        await expect(client().searchFiles({ root: repo, query: '(', content: true, regex: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
});

describe('FileService project files root', () => {
    let dataDir: string;
    let groupId: string;
    let pinsChanged: string[];
    const client = () => fileRpcClient({ dataDir, onPinsChanged: id => pinsChanged.push(id) });
    const project = () => ({ kind: RootKind.PROJECT_FILES, id: groupId });

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-project-files-'));
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        groupId = (await createRepoGroup(dataDir, store, { name: 'App', members: [] })).id;
        pinsChanged = [];
    });

    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('writes text and base64, lists with storage and the folder, reads and pins', async () => {
        await client().createFile({ root: project(), path: 'data', isDir: true });
        await client().createFile({ root: project(), path: 'brief.md', content: '# Brief\n' });
        await client().createFile({ root: project(), path: 'data/m.bin', content: 'AQI=', binary: true });
        const top = await client().listFiles({ root: project() });
        expect(top.files.map(f => [f.path, f.isDir])).toEqual([['data', true], ['brief.md', false]]);
        expect(top.rootPath).toBe(path.join(dataDir, 'repos', groupId, 'files'));
        expect(top.storage?.usedBytes).toBe(10n);
        expect(await client().getFile({ root: project(), path: 'brief.md' })).toMatchObject({ content: '# Brief\n', binary: false, mimeType: 'text/markdown' });
        expect(await client().getFile({ root: project(), path: 'data/m.bin' })).toMatchObject({ content: 'AQI=', binary: true });
        await expect(client().getFile({ root: project(), path: 'nope.md' })).rejects.toMatchObject({ code: Code.NotFound });

        await client().updateFile({ root: project(), path: 'brief.md', file: { pinned: true }, updateMask: { paths: ['pinned'] } });
        expect(pinsChanged).toEqual([groupId]);
        const all = await client().listFiles({ root: project(), recursive: true });
        expect(all.files.map(f => [f.path, f.pinned])).toEqual([['data', false], ['data/m.bin', false], ['brief.md', true]]);
    });

    it('checks revisions, moves with pins, refuses taken paths and deletes', async () => {
        const { file } = await client().createFile({ root: project(), path: 'a.md', content: 'a' });
        await client().createFile({ root: project(), path: 'b.md', content: 'b' });
        await expect(client().createFile({ root: project(), path: 'a.md', content: 'x' })).rejects.toMatchObject({ code: Code.AlreadyExists });
        await expect(client().updateFile({ root: project(), path: 'a.md', content: 'x', baseRevision: 'old', updateMask: { paths: ['content'] } }))
            .rejects.toMatchObject({ code: Code.Aborted });
        await client().updateFile({ root: project(), path: 'a.md', content: 'aa', baseRevision: file!.revision, updateMask: { paths: ['content'] } });
        await client().updateFile({ root: project(), path: 'a.md', file: { pinned: true }, updateMask: { paths: ['pinned'] } });
        await expect(client().updateFile({ root: project(), path: 'a.md', file: { path: 'b.md' }, updateMask: { paths: ['path'] } }))
            .rejects.toMatchObject({ code: Code.AlreadyExists });
        const moved = await client().updateFile({ root: project(), path: 'a.md', file: { path: 'docs/a.md' }, updateMask: { paths: ['path'] } });
        expect(moved.file).toMatchObject({ path: 'docs/a.md', pinned: true });
        expect(readRepoGroup(dataDir, groupId)?.pinnedFiles).toEqual(['docs/a.md']);
        await client().deleteFile({ root: project(), path: 'docs' });
        expect(readRepoGroup(dataDir, groupId)?.pinnedFiles).toBeUndefined();
        await expect(client().updateFile({ root: project(), path: '../x', content: 'x', updateMask: { paths: ['content'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().listFiles({ root: { kind: RootKind.PROJECT_FILES, id: 'group-missing' } })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client().searchFiles({ root: project(), query: 'x', content: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
});
