import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { FileSchema, FileService, createCocClient, createCocTransport, createProjectFilesFacade, createProjectSearchFacade, createRepoFilesFacade, createServerFilesFacade, ProjectService, repoTreeOf } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('files compat facades', () => {
    let server: MockCocServer;
    const rpc = () => createCocClient(FileService, createCocTransport({ baseUrl: server.url }));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('rebuilds nested tree entries from a depth-first listing', () => {
        const f = (path: string, isDir = false) => create(FileSchema, { path, name: path.slice(path.lastIndexOf('/') + 1), isDir, size: 3n });
        expect(repoTreeOf([f('src', true), f('src/a', true), f('src/a/x.ts'), f('src/b.ts'), f('README.md')], '')).toEqual([
            { name: 'src', type: 'dir', path: 'src', children: [
                { name: 'a', type: 'dir', path: 'src/a', children: [{ name: 'x.ts', type: 'file', size: 3, path: 'src/a/x.ts' }] },
                { name: 'b.ts', type: 'file', size: 3, path: 'src/b.ts' },
            ] },
            { name: 'README.md', type: 'file', size: 3, path: 'README.md' },
        ]);
    });

    it('answers the old Explorer shapes for a repo', async () => {
        const repo = createRepoFilesFacade(rpc());
        const top = await repo.tree('repo-shortcuts', { path: '.' });
        expect(top.entries.map(e => [e.name, e.type])).toContainEqual(['media', 'dir']);
        expect((await repo.listFiles('repo-shortcuts')).files).toContain('packages/coc-api/README.md');
        expect(await repo.readBlob('repo-shortcuts', 'media/logo.png')).toMatchObject({ encoding: 'base64' });
        const byName = await repo.searchFiles('repo-shortcuts', 'srvidx');
        expect(byName.results[0]?.path).toBe('packages/coc/src/server/index.ts');
        expect(byName.results[0]?.indices.length).toBeGreaterThan(0);
        const byText = await repo.searchContent('repo-shortcuts', 'listen');
        const hit = byText.matches[0]!;
        expect(hit.text.slice(hit.startColumn, hit.endColumn).toLowerCase()).toBe('listen');
        await repo.writeBlob('repo-shortcuts', 'README.md', 'hello');
        expect((await repo.readBlob('repo-shortcuts', 'README.md')).content).toBe('hello');
        await expect(repo.deleteEntry('repo-shortcuts', 'README.md')).resolves.toEqual({ success: true });
    });

    it('replaces search spans, reveals and confirms file spelling in a repo', async () => {
        const repo = createRepoFilesFacade(rpc());
        await repo.writeBlob('repo-shortcuts', 'packages/coc-api/README.md', 'const needle = 1;\n');
        const replaced = await repo.replaceContent('repo-shortcuts', 'needle', 'pin', [
            { path: 'packages/coc-api/README.md', targets: [{ line: 1, text: 'const needle = 1;', startColumn: 6, endColumn: 12 }] },
            { path: 'notes/missing.txt', targets: [{ line: 1, text: 'needle', startColumn: 0, endColumn: 6 }] },
        ]);
        expect(replaced.replacedMatches).toBe(1);
        expect(replaced.skipped.map(s => [s.path, s.reason])).toEqual([['notes/missing.txt', 'missing']]);
        expect((await repo.readBlob('repo-shortcuts', 'packages/coc-api/README.md')).content).toBe('const pin = 1;\n');
        await expect(repo.reveal('repo-shortcuts', 'packages/coc-api/README.md')).resolves.toBeUndefined();
        await expect(repo.fileIdentity('repo-shortcuts', 'PACKAGES/coc-api/readme.md')).resolves.toEqual({ path: 'packages/coc-api/README.md' });
    });

    it('browses the server folder picker in the old shape and refuses untrusted reads', async () => {
        const files = createServerFilesFacade(rpc());
        const home = await files.browseFolders('~');
        expect(home.path).toBe('/home/mock');
        expect(home.entries.map(e => [e.name, e.type])).toContainEqual(['code', 'directory']);
        const code = await files.browseFolders('/home/mock/code');
        expect(code.parent).toBe('/home/mock');
        expect(code.entries.find(e => e.name === 'api')?.isGitRepo).toBe(true);
        await expect(files.readTrustedBlob('/etc/passwd')).rejects.toThrow(/outside trusted/);
    });

    it('lists, writes, pins, moves and deletes project files', async () => {
        const files = createProjectFilesFacade(rpc());
        await files.createFolder('proj-coc', 'docs');
        const written = await files.write('proj-coc', 'docs/a.txt', Buffer.from('hi').toString('base64'));
        expect(written.entry).toMatchObject({ path: 'docs/a.txt', type: 'file' });
        expect((await files.pin('proj-coc', 'docs/a.txt', true)).pinnedFiles).toContain('docs/a.txt');
        expect((await files.move('proj-coc', 'docs/a.txt', 'docs/b.txt')).pinnedFiles).toContain('docs/b.txt');
        const listed = await files.list('proj-coc', 'docs');
        expect(listed.entries.map(e => e.path)).toEqual(['docs/b.txt']);
        expect(listed.pinnedFiles).toContain('docs/b.txt');
        expect((await files.remove('proj-coc', 'docs/b.txt')).pinnedFiles).not.toContain('docs/b.txt');
    });
    it('searches a project across member repos in the old repo-group shapes', async () => {
        const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: server.url }));
        const { project } = await projects.createProject({ name: 'Search compat', repoIds: ['repo-shortcuts'] });
        const search = createProjectSearchFacade(rpc());
        const names = await search.searchFiles(project!.id, 'srvidx');
        expect(names.status).toBe('complete');
        expect(names.results[0]).toMatchObject({ workspaceId: 'repo-shortcuts', path: 'packages/coc/src/server/index.ts' });
        expect(names.results[0]!.indices.length).toBeGreaterThan(0);
        const text = await search.searchContent(project!.id, 'listen', { limit: 3 });
        expect(text.limit).toBe(3);
        expect(text.members.map(m => m.workspaceId)).toEqual(['repo-shortcuts']);
        const hit = text.members[0]!.matches[0]!;
        expect(hit.text.slice(hit.startColumn, hit.endColumn).toLowerCase()).toBe('listen');
        expect(text.totalMatches).toBe(text.members[0]!.matches.length);
        await expect(search.searchFiles('no-such-project', 'x')).rejects.toThrow(/not found/i);
    });
});
