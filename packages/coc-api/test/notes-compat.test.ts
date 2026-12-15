import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { FileService, NotesConflict, createCocClient, createCocTransport, createNotesFilesFacade } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('notes facade over FileService', () => {
    let server: MockCocServer;
    const notes = () => createNotesFilesFacade(createCocClient(FileService, createCocTransport({ baseUrl: server.url })));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('rebuilds the nested tree of notebooks, sections and pages', async () => {
        await notes().createNode('repo-shortcuts', 'Plans/Q1', 'section');
        const { tree, rootId } = await notes().getTree('repo-shortcuts');
        expect(rootId).toBe('default');
        const plans = tree.find(n => n.path === 'Plans');
        expect(plans).toMatchObject({ type: 'notebook' });
        expect(plans?.children?.map(c => [c.path, c.type])).toEqual(expect.arrayContaining([
            ['Plans/Q1', 'section'], ['Plans/Launch.md', 'page'], ['Plans/Ideas.md', 'page'],
        ]));
        expect(tree.find(n => n.path === 'Plans/Launch.md')).toBeUndefined();
    });

    it('reads and saves with the mtime, and turns a stale save into a conflict with the note as it is now', async () => {
        const read = await notes().getContent('repo-shortcuts', 'Plans/Ideas.md');
        expect(read).toMatchObject({ path: 'Plans/Ideas.md', content: expect.stringContaining('# Ideas') });
        const saved = await notes().saveContent('repo-shortcuts', 'Plans/Ideas.md', '# Ideas v2', read.mtime);
        expect(saved).toMatchObject({ path: 'Plans/Ideas.md', updated: true });
        const stale = notes().saveContent('repo-shortcuts', 'Plans/Ideas.md', '# Mine', read.mtime);
        await expect(stale).rejects.toBeInstanceOf(NotesConflict);
        await expect(stale).rejects.toMatchObject({ status: 409, currentContent: '# Ideas v2', currentMtime: saved.mtime });
    });

    it('renames, orders, deletes and searches names and text together', async () => {
        await notes().saveContent('repo-shortcuts', 'Journal/2026-12-14.md', '# Monday\n\nShipped the launch plan.');
        expect(await notes().renameNode('repo-shortcuts', 'Journal/2026-12-14.md', 'Journal/monday.md')).toEqual({
            oldPath: 'Journal/2026-12-14.md', newPath: 'Journal/monday.md',
        });
        expect(await notes().reorder('repo-shortcuts', '', ['Journal', 'Plans'])).toEqual({ parentPath: '', order: ['Journal', 'Plans'] });
        const found = await notes().search('repo-shortcuts', 'launch');
        expect(found.results.map(r => r.path)).toEqual(expect.arrayContaining(['Plans/Launch.md', 'Journal/monday.md']));
        expect(found.results.find(r => r.path === 'Plans/Launch.md')?.matches[0]?.line).toBe(0);
        await notes().deleteNode('repo-shortcuts', 'Journal/monday.md');
        await expect(notes().getContent('repo-shortcuts', 'Journal/monday.md')).rejects.toMatchObject({ code: expect.any(Number) });
    });

    it('stores an image or PDF data URL as an attachment and refuses other data', async () => {
        const png = await notes().uploadAttachment('repo-shortcuts', 'data:image/png;base64,iVBO');
        expect(png.path).toMatch(/^\.attachments\/[^/]+\.png$/);
        const jpeg = await notes().uploadAttachment('repo-shortcuts', 'data:image/jpeg;base64,/9j/');
        expect(jpeg.path).toMatch(/\.jpg$/);
        expect((await notes().uploadAttachment('repo-shortcuts', 'data:application/pdf;base64,JVBE')).path).toMatch(/\.pdf$/);
        await expect(notes().uploadAttachment('repo-shortcuts', 'data:text/plain;base64,aGk=')).rejects.toThrow(/Invalid data URL format/);
    });

    it('lists, adds and removes notes roots in the old roots shape', async () => {
        expect(await notes().listRoots('repo-shortcuts')).toEqual({
            roots: [{ rootId: 'default', label: 'Notes', isDefault: true }],
            maxAdditionalRoots: 10,
        });
        expect(await notes().addRoot('repo-shortcuts', 'docs/notes/')).toEqual({ rootId: 'docs/notes', label: 'docs/notes', isDefault: false });
        await expect(notes().addRoot('repo-shortcuts', 'docs/notes')).rejects.toMatchObject({ code: Code.AlreadyExists });
        expect((await notes().listRoots('repo-shortcuts')).roots.map(r => r.rootId)).toEqual(['default', 'docs/notes']);
        expect(await notes().removeRoot('repo-shortcuts', 'docs/notes')).toEqual({ removed: 'docs/notes' });
        await expect(notes().removeRoot('repo-shortcuts', 'docs/notes')).rejects.toMatchObject({ code: Code.NotFound });
        await expect(notes().removeRoot('repo-shortcuts', '')).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('previews a note first, then a repo file, then answers missing', async () => {
        expect(await notes().filePreview('repo-shortcuts', 'Plans/Launch.md')).toEqual({
            content: expect.stringContaining('# Launch'), exists: true, type: 'note',
        });
        expect(await notes().filePreview('repo-shortcuts', 'README.md')).toEqual({
            content: expect.stringContaining('# shortcuts'), exists: true, type: 'file',
        });
        expect(await notes().filePreview('repo-shortcuts', 'nope/missing.md')).toEqual({ content: '', exists: false, type: 'file' });
    });
});
