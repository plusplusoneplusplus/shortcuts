import { describe, expect, it, vi } from 'vitest';

vi.unmock('../../../src/react/features/repo-detail/explorer/repoFiles');

import { repoFiles, serverFiles } from '../../../src/react/features/repo-detail/explorer/repoFiles';

/** A client whose fetch answers FileService calls (Connect JSON) from `answers`, keyed by method name. */
function clientWith(answers: Record<string, { status?: number; body: unknown }>) {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        const raw = init?.body;
        calls.push({ url, body: JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array)) });
        const method = url.slice(url.lastIndexOf('/') + 1);
        const answer = answers[method] ?? { status: 404, body: { code: 'not_found', message: `no ${method}` } };
        return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'Content-Type': 'application/json' } });
    });
    return { client: { options: { baseUrl: 'http://owner.test', apiBasePath: '/api', fetch } } as never, calls };
}

describe('api/files over FileService', () => {
    it('asks the owning server for a repo tree and rebuilds nested entries', async () => {
        const { client, calls } = clientWith({ ListFiles: { body: { files: [
            { path: 'src', name: 'src', isDir: true }, { path: 'src/a.ts', name: 'a.ts', size: '3' }, { path: 'b.md', name: 'b.md' },
        ], truncated: false } } });
        const tree = await repoFiles(client).tree('ws/1', { path: '.', depth: 2, showIgnored: true });
        expect(calls[0]).toEqual({
            url: 'http://owner.test/rpc/coc.v1.FileService/ListFiles',
            body: { root: { kind: 'ROOT_KIND_REPO', id: 'ws/1' }, depth: 2, showIgnored: true },
        });
        expect(tree).toEqual({ truncated: false, entries: [
            { name: 'src', type: 'dir', path: 'src', children: [{ name: 'a.ts', type: 'file', size: 3, path: 'src/a.ts' }] },
            { name: 'b.md', type: 'file', size: 0, path: 'b.md' },
        ] });
    });

    it('maps content search hits back to UTF-16 columns with context', async () => {
        const { client } = clientWith({ SearchFiles: { body: { results: [
            { path: 'a.ts', line: 2, text: '😀 foo foo', highlights: [{ start: 2, length: 3 }, { start: 6, length: 3 }], before: ['x'] },
        ] } } });
        const res = await repoFiles(client).searchContent('ws', 'foo', { fileScope: 'tracked', include: ['*.ts'] });
        expect(res.matches.map(m => [m.startColumn, m.endColumn, m.before, m.after])).toEqual([[3, 6, ['x'], []], [7, 10, ['x'], []]]);
    });

    it('turns Connect errors into errors with the old HTTP status', async () => {
        const { client } = clientWith({ GetFile: { status: 400, body: { code: 'invalid_argument', message: 'Invalid path' } } });
        await expect(repoFiles(client).readBlob('ws', '../x')).rejects.toMatchObject({ status: 400, message: 'Invalid path' });
        await expect(repoFiles(client).deleteEntry('ws', 'a')).rejects.toMatchObject({ status: 404, message: 'no DeleteFile' });
    });

    it('reads the server own files on a SERVER root, as proto answers', async () => {
        const { client, calls } = clientWith({ GetFile: { body: { content: 'aGk=', binary: true, mimeType: 'image/png' } } });
        expect(await serverFiles(client).readFile('/repo/a.png')).toMatchObject({ content: 'aGk=', binary: true, mimeType: 'image/png' });
        expect(calls[0]).toEqual({ url: 'http://owner.test/rpc/coc.v1.FileService/GetFile', body: { root: { kind: 'ROOT_KIND_SERVER' }, path: '/repo/a.png' } });
    });

    it('carries read and saved revisions and sends base_revision to the owning server', async () => {
        const { client, calls } = clientWith({
            GetFile: { body: { content: 'one', file: { revision: 'r1' } } },
            UpdateFile: { body: { file: { revision: 'r2' } } },
        });
        const files = repoFiles(client);
        expect((await files.readBlob('ws', 'a')).revision).toBe('r1');
        expect(await files.writeBlob('ws', 'a', 'two', 'r1')).toEqual({ success: true, revision: 'r2' });
        expect(calls[1]).toEqual({
            url: 'http://owner.test/rpc/coc.v1.FileService/UpdateFile',
            body: { root: { kind: 'ROOT_KIND_REPO', id: 'ws' }, path: 'a', content: 'two', baseRevision: 'r1', updateMask: 'content' },
        });
    });
});
