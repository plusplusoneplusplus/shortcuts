import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { FileService, RootKind, createCocClient, createCocTransport } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('FileService on the mock server', () => {
    let server: MockCocServer;
    const files = () => createCocClient(FileService, createCocTransport({ baseUrl: server.url }));
    const repo = { kind: RootKind.REPO, id: 'repo-shortcuts' };
    const notes = { kind: RootKind.NOTES, id: 'repo-shortcuts' };
    const project = { kind: RootKind.PROJECT_FILES, id: 'proj-coc' };

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('browses, searches and reads repo files', async () => {
        const top = await files().listFiles({ root: repo });
        expect(top.files.map(f => f.name)).toEqual(['media', 'packages', 'notes.txt', 'package.json', 'README.md']);
        expect(top.files[0]).toMatchObject({ isDir: true });
        const nested = await files().listFiles({ root: repo, path: 'packages/coc-api/' });
        expect(nested.files.map(f => f.path)).toEqual(['packages/coc-api/src', 'packages/coc-api/README.md']);
        await expect(files().listFiles({ root: repo, path: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
        const all = await files().listFiles({ root: repo, recursive: true });
        expect(all.files.every(f => !f.isDir)).toBe(true);
        expect(all.files.map(f => f.path)).toContain('packages/coc-api/README.md');
        expect((await files().getFile({ root: repo, path: 'media/logo.png' })).binary).toBe(true);
        expect((await files().getFile({ root: repo, path: 'README.md' })).content).toContain('#');
        const byName = await files().searchFiles({ root: repo, query: 'srvidx' });
        expect(byName.results[0]).toMatchObject({ path: 'packages/coc/src/server/index.ts', line: 0 });
        expect(byName.results[0]?.highlights.length).toBeGreaterThan(0);
        const byText = await files().searchFiles({ root: repo, query: 'listen', content: true });
        expect(byText.results[0]).toMatchObject({ path: 'packages/coc/src/server/index.ts', line: 3 });
        // Highlights index the raw line, leading spaces included.
        expect(byText.results[0]).toMatchObject({ text: '  return listen(4000);' });
        expect(byText.results[0]?.highlights[0]).toMatchObject({ start: 9, length: 6 });
        // Name search honours the folder it is scoped to.
        expect((await files().searchFiles({ root: repo, query: 'readme', path: 'packages/coc-api' })).results.map(r => r.path)).toEqual(['packages/coc-api/README.md']);
        // An untracked file git status lists can be read.
        expect((await files().getFile({ root: repo, path: 'notes.txt' })).content).toContain('Scratch notes');
        await expect(files().searchFiles({ root: repo, query: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(files().listFiles({ root: { kind: RootKind.REPO, id: 'no-repo' } })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('creates, edits with revisions, reorders, moves and deletes notes', async () => {
        const tree = await files().listFiles({ root: notes, recursive: true });
        expect(tree.files.map(f => f.path)).toContain('Plans/Launch.md');
        const { file: folder } = await files().createFile({ root: notes, path: 'Trips', isDir: true });
        expect(folder).toMatchObject({ isDir: true, name: 'Trips' });
        const { file: page } = await files().createFile({ root: notes, path: 'Trips/Kyoto.md', content: '# Kyoto\n' });
        await expect(files().createFile({ root: notes, path: 'Trips/Kyoto.md' })).rejects.toMatchObject({ code: Code.AlreadyExists });
        const read = await files().getFile({ root: notes, path: 'Trips/Kyoto.md' });
        expect(read).toMatchObject({ content: '# Kyoto\n', mimeType: 'text/markdown' });
        const { file: edited } = await files().updateFile({ root: notes, path: 'Trips/Kyoto.md', content: '# Kyoto\n\nTemples.\n', baseRevision: page!.revision, updateMask: { paths: ['content'] } });
        expect(edited!.revision).not.toBe(page!.revision);
        await expect(files().updateFile({ root: notes, path: 'Trips/Kyoto.md', content: 'stale', baseRevision: page!.revision, updateMask: { paths: ['content'] } }))
            .rejects.toMatchObject({ code: Code.Aborted });
        await files().createFile({ root: notes, path: 'Trips/Alps.md', content: '# Alps\n' });
        await files().updateFile({ root: notes, path: 'Trips', file: { order: ['Kyoto.md', 'Alps.md'] }, updateMask: { paths: ['order'] } });
        expect((await files().listFiles({ root: notes, path: 'Trips' })).files.map(f => f.name)).toEqual(['Kyoto.md', 'Alps.md']);
        const { file: moved } = await files().updateFile({ root: notes, path: 'Trips', file: { path: 'Travel' }, updateMask: { paths: ['path'] } });
        expect(moved!.path).toBe('Travel');
        expect((await files().getFile({ root: notes, path: 'Travel/Kyoto.md' })).content).toContain('Temples');
        const found = await files().searchFiles({ root: notes, query: 'temples', content: true });
        expect(found.results.map(r => [r.path, r.line])).toEqual([['Travel/Kyoto.md', 3]]);
        await files().deleteFile({ root: notes, path: 'Travel' });
        await expect(files().getFile({ root: notes, path: 'Travel/Kyoto.md' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('pins project files and rejects updates a root does not support', async () => {
        const listed = await files().listFiles({ root: project, recursive: true });
        expect(listed.files.map(f => f.path)).toEqual(['data', 'data/metrics.csv', 'brief.md']);
        const { file } = await files().updateFile({ root: project, path: 'brief.md', file: { pinned: true }, updateMask: { paths: ['pinned'] } });
        expect(file!.pinned).toBe(true);
        await expect(files().updateFile({ root: notes, path: 'Plans/Launch.md', file: { pinned: true }, updateMask: { paths: ['pinned'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(files().updateFile({ root: project, path: 'brief.md', updateMask: { paths: ['title'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(files().searchFiles({ root: project, query: 'chats', content: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect((await files().searchFiles({ root: project, query: 'metrics' })).results[0]?.path).toBe('data/metrics.csv');
    });
});
