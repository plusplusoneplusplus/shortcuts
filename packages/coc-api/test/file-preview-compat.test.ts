import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { FileService, PreviewFileResponseSchema, PreviewKind, createCocClient, createCocTransport, createFilePreviewFacade, filePreviewJson } from '../src';
import { create } from '@bufbuild/protobuf';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('file preview facade over FileService', () => {
    let server: MockCocServer;
    const files = () => createFilePreviewFacade(createCocClient(FileService, createCocTransport({ baseUrl: server.url })));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('previews a file in the old shape, with the whole text for lines 0', async () => {
        const head = await files().previewWorkspaceFile('repo-shortcuts', 'README.md', { lines: 1 });
        expect(head).toMatchObject({ type: 'file', path: 'README.md', resolvedWorkspaceId: 'repo-shortcuts', fileName: 'README.md', lines: ['# shortcuts'], truncated: true, language: 'md' });
        expect(head.content).toBeUndefined();
        const all = await files().previewWorkspaceFile('repo-shortcuts', 'README.md', { lines: 0 });
        expect(all.content).toBe('# shortcuts\n\nCoC lives here.\n');
        expect(all.truncated).toBe(false);
    });

    it('lists a folder and resolves files and folders', async () => {
        const dir = await files().previewWorkspaceFile('repo-shortcuts', 'packages');
        expect(dir).toMatchObject({ type: 'directory', dirName: 'packages', entries: expect.arrayContaining([{ name: 'coc-api', isDirectory: true }]) });
        expect(await files().resolveWorkspaceFile('repo-shortcuts', 'packages')).toMatchObject({ type: 'directory', fileName: 'packages' });
        expect(await files().resolveWorkspaceFile('repo-shortcuts', 'README.md')).toMatchObject({ type: 'file', fileName: 'README.md' });
    });

    it('fails like the routes did: missing, outside the repo, not HTML', async () => {
        await expect(files().previewWorkspaceFile('repo-shortcuts', 'nope.md')).rejects.toMatchObject({ code: Code.NotFound });
        await expect(files().previewWorkspaceFile('repo-shortcuts', '../etc/passwd')).rejects.toMatchObject({ code: Code.PermissionDenied });
        await expect(files().resolveWorkspaceHtml('repo-shortcuts', 'README.md')).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('encodes images as base64', () => {
        const json = filePreviewJson(create(PreviewFileResponseSchema, {
            kind: PreviewKind.IMAGE, path: '/r/a.png', resolvedRepoId: 'r', name: 'a.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]), size: 3n,
        }));
        expect(json).toEqual({ type: 'image', path: '/r/a.png', resolvedWorkspaceId: 'r', fileName: 'a.png', mimeType: 'image/png', content: 'AQID', size: 3 });
    });
});
