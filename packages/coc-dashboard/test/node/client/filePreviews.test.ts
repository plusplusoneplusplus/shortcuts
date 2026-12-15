import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/filePreviews');
import { filePreviews } from '../../../src/react/api/filePreviews';
import { getSpaCocClient, resetSpaCocClientForTests } from '../../../src/react/api/cocClient';

vi.mock('../../../src/react/utils/config', () => ({
    isContainerMode: () => false,
    getApiBase: () => '/api',
    isRalphEnabled: () => false,
    isCommitChatLensEnabled: vi.fn(() => false),
}));

const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('filePreviews (FileService PreviewFile / ResolveFile)', () => {
    const mockFetch = vi.fn();
    const bodyOf = (i: number) => {
        const body = mockFetch.mock.calls[i][1]?.body;
        return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
    };

    beforeEach(() => {
        resetSpaCocClientForTests();
        globalThis.fetch = mockFetch as unknown as typeof fetch;
    });
    afterEach(() => {
        resetSpaCocClientForTests();
        vi.resetAllMocks();
    });

    it('previews a text file in the old JSON shape', async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse({
            kind: 'PREVIEW_KIND_FILE', path: '/repo/a.md', resolvedRepoId: 'ws', name: 'a.md',
            lines: ['# A'], totalLines: 1, language: 'markdown', mtimeMs: 5, content: '# A\n',
        }));
        const res = await filePreviews(getSpaCocClient()).previewWorkspaceFile('ws', 'a.md', { lines: 0 });
        expect(String(mockFetch.mock.calls[0][0])).toContain('/rpc/coc.v1.FileService/PreviewFile');
        expect(bodyOf(0)).toEqual({ repoId: 'ws', path: 'a.md', lines: 0 });
        expect(res).toMatchObject({ type: 'file', fileName: 'a.md', lines: ['# A'], totalLines: 1, content: '# A\n', mtime: 5, resolvedWorkspaceId: 'ws' });
    });

    it('decodes images to base64 and maps directories', async () => {
        mockFetch
            .mockResolvedValueOnce(jsonResponse({ kind: 'PREVIEW_KIND_IMAGE', path: '/r/x.png', name: 'x.png', mimeType: 'image/png', data: 'AQID', size: '3' }))
            .mockResolvedValueOnce(jsonResponse({ kind: 'PREVIEW_KIND_DIRECTORY', path: '/r/d', name: 'd', entries: [{ name: 'f', isDir: false }], totalEntries: 1 }));
        const api = filePreviews(getSpaCocClient());
        expect(await api.previewWorkspaceFile('ws', 'x.png')).toMatchObject({ type: 'image', content: 'AQID', mimeType: 'image/png', size: 3 });
        expect(await api.previewWorkspaceFile('ws', 'd')).toMatchObject({ type: 'directory', dirName: 'd', entries: [{ name: 'f', isDirectory: false }] });
    });

    it('resolves files and HTML embeds', async () => {
        mockFetch
            .mockResolvedValueOnce(jsonResponse({ isDir: true, path: '/r/src', resolvedRepoId: 'member', name: 'src' }))
            .mockResolvedValueOnce(jsonResponse({ path: '/r/out.html' }));
        const api = filePreviews(getSpaCocClient());
        expect(await api.resolveWorkspaceFile('ws', 'src')).toMatchObject({ type: 'directory', path: '/r/src', resolvedWorkspaceId: 'member' });
        expect(await api.resolveWorkspaceHtml('ws', 'out.html')).toEqual({ path: '/r/out.html' });
        expect(bodyOf(1)).toEqual({ repoId: 'ws', path: 'out.html', html: true });
    });

    it('throws the server message as a plain Error', async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse({ code: 'permission_denied', message: 'Access denied: file is outside workspace' }, 403));
        await expect(filePreviews(getSpaCocClient()).previewWorkspaceFile('ws', '../x'))
            .rejects.toThrow('Access denied: file is outside workspace');
    });
});
