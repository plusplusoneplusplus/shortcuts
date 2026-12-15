import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/notesGit');
vi.unmock('../../../src/react/api/notesFiles');
vi.unmock('../../../src/react/api/settings');
import { notesApi } from '../../../src/react/features/notes/notesApi';
import { resetSpaCocClientForTests } from '../../../src/react/api/cocClient';

vi.mock('../../../src/react/utils/config', () => ({
    isContainerMode: () => false,
    getApiBase: () => '/api',
    isRalphEnabled: () => false,
    isCommitChatLensEnabled: vi.fn(() => false),
}));


function jsonResponse(body: unknown, init?: ResponseInit): Response {
    return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    });
}

describe('notesApi', () => {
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

    it('sends note files over FileService with a NOTES root', async () => {
        mockFetch
            .mockResolvedValueOnce(jsonResponse({
                files: [
                    { path: 'Notebook', name: 'Notebook', isDir: true },
                    { path: 'Notebook/Page One.md', name: 'Page One.md' },
                ],
                rootPath: '/notes',
            }))
            .mockResolvedValueOnce(jsonResponse({ file: { path: 'Notebook/Page One.md', revision: '7' }, content: '# Hello' }))
            .mockResolvedValueOnce(jsonResponse({}));

        await expect(notesApi.getTree('ws/special chars')).resolves.toMatchObject({
            notesRoot: '/notes',
            tree: [{ name: 'Notebook', type: 'notebook', children: [{ name: 'Page One.md', path: 'Notebook/Page One.md', type: 'page' }] }],
        });
        await expect(notesApi.getContent('ws/special chars', 'Notebook/Page One.md')).resolves.toEqual({
            content: '# Hello', path: 'Notebook/Page One.md', mtime: 7,
        });
        await expect(notesApi.deleteNode('ws/special chars', 'Notebook/Old Page.md')).resolves.toBeUndefined();

        expect(mockFetch.mock.calls.map(call => call[0])).toEqual([
            '/rpc/coc.v1.FileService/ListFiles',
            '/rpc/coc.v1.FileService/GetFile',
            '/rpc/coc.v1.FileService/DeleteFile',
        ]);
        expect(bodyOf(0)).toEqual({
            root: { kind: 'ROOT_KIND_NOTES', id: 'ws/special chars' }, recursive: true,
        });
    });

    it('turns a stale save into a 409 conflict error with the note as it is now', async () => {
        mockFetch
            .mockResolvedValueOnce(jsonResponse({ code: 'aborted', message: 'the note changed since it was read' }, { status: 409 }))
            .mockResolvedValueOnce(jsonResponse({ file: { path: 'Page.md', revision: '20' }, content: '# Theirs' }));

        await expect(notesApi.saveContent('ws-1', 'Page.md', '# Updated', 10)).rejects.toMatchObject({
            message: 'conflict',
            status: 409,
            currentMtime: 20,
            currentContent: '# Theirs',
        });
        expect(bodyOf(0)).toMatchObject({ baseRevision: '10', content: '# Updated' });
    });

    it('sends notes git over GitService and auto-commit through the notesGit workspace setting', async () => {
        mockFetch
            .mockResolvedValueOnce(jsonResponse({ branch: 'main', changes: [] }))
            .mockResolvedValueOnce(jsonResponse({ values: { notesGit: { enabled: true, remoteUrl: 'https://example.test/notes.git' } } }))
            .mockResolvedValueOnce(jsonResponse({ values: {} }))
            .mockResolvedValueOnce(jsonResponse({ autoCommit: { enabled: true, intervalMs: '900000', lastCommittedAt: '2026-12-15T01:00:00Z', gitInitialized: true } }));

        await expect(notesApi.getGitStatus('repo/a')).resolves.toMatchObject({ initialized: true, branch: 'main', clean: true });
        await expect(notesApi.enableAutoCommit('repo/a', 900_000)).resolves.toEqual({ enabled: true, intervalMs: 900_000 });
        await expect(notesApi.getAutoCommitStatus('repo/a')).resolves.toEqual({
            enabled: true, intervalMs: 900_000, lastCommittedAt: '2026-12-15T01:00:00.000Z', lastError: null,
        });

        expect(mockFetch.mock.calls.map(call => call[0])).toEqual([
            '/rpc/coc.v1.GitService/GetStatus',
            '/rpc/coc.v1.SettingService/GetSettings',
            '/rpc/coc.v1.SettingService/UpdateSettings',
            '/rpc/coc.v1.GitService/GetStatus',
        ]);
        expect(bodyOf(2)).toEqual({
            scope: { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: 'repo/a' },
            values: { notesGit: { enabled: true, remoteUrl: 'https://example.test/notes.git', autoCommit: { enabled: true, intervalMs: 900000 } } },
        });
        expect(bodyOf(3)).toEqual({ repoId: 'repo/a', notes: true, skipBranch: true, skipChanges: true });
    });

    it('lists, adds and removes notes roots and previews files over FileService', async () => {
        mockFetch
            .mockResolvedValueOnce(jsonResponse({ roots: [{ root: { kind: 'ROOT_KIND_NOTES', id: 'ws' }, label: 'Notes', isDefault: true }], maxAdditional: 10 }))
            .mockResolvedValueOnce(jsonResponse({ root: { root: { kind: 'ROOT_KIND_NOTES', id: 'ws', name: 'docs' }, label: 'docs' } }))
            .mockResolvedValueOnce(jsonResponse({}))
            .mockResolvedValueOnce(jsonResponse({ code: 'not_found', message: 'missing' }, { status: 404 }))
            .mockResolvedValueOnce(jsonResponse({ file: { path: 'src/a.ts' }, content: 'export {};' }));

        await expect(notesApi.listRoots('ws')).resolves.toEqual({
            roots: [{ rootId: 'default', label: 'Notes', isDefault: true }], maxAdditionalRoots: 10,
        });
        await expect(notesApi.addRoot('ws', 'docs')).resolves.toEqual({ rootId: 'docs', label: 'docs', isDefault: false });
        await expect(notesApi.removeRoot('ws', 'docs')).resolves.toEqual({ removed: 'docs' });
        await expect(notesApi.getFilePreview('ws', 'src/a.ts')).resolves.toEqual({ content: 'export {};', exists: true, type: 'file' });

        expect(mockFetch.mock.calls.map(call => call[0])).toEqual([
            '/rpc/coc.v1.FileService/ListRoots',
            '/rpc/coc.v1.FileService/CreateRoot',
            '/rpc/coc.v1.FileService/DeleteRoot',
            '/rpc/coc.v1.FileService/GetFile',
            '/rpc/coc.v1.FileService/GetFile',
        ]);
        expect(bodyOf(2)).toEqual({ root: { kind: 'ROOT_KIND_NOTES', id: 'ws', name: 'docs' } });
        expect(bodyOf(4)).toEqual({ root: { kind: 'ROOT_KIND_REPO', id: 'ws' }, path: 'src/a.ts' });
    });
});
