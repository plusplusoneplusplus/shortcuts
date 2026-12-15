import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/features/canvas/canvasRecords');
import type { CocClient } from '../../../src/react/api/coc-client';
import { recordDocumentId } from '@plusplusoneplusplus/coc-api';
import { extensionCanvasesApi, recordErrorStatus } from '../../../src/react/features/canvas/canvasRecords';

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => {
    const body = fetchMock.mock.calls[call][1]?.body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};

const clientAt = (baseUrl: string, fetchMock: ReturnType<typeof vi.fn>) =>
    ({ options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } }) as unknown as CocClient;

describe('extensionCanvasesApi over the RPCs', () => {
    it('lists canvas extensions of the repo by kind on the client\'s own server', async () => {
        const fetchMock = vi.fn().mockResolvedValue(json({ extensions: [
            { id: 'canvas-extension:repo-a:counter', kind: 'EXTENSION_KIND_CANVAS_EXTENSION', name: 'counter', description: 'A counter' },
            { id: 'canvas-extension:global:plain', kind: 'EXTENSION_KIND_CANVAS_EXTENSION', name: 'plain' },
        ] }));
        const list = await extensionCanvasesApi(clientAt('https://remote.test', fetchMock)).listCopilotExtensions('repo-a');
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.ExtensionService/ListExtensions');
        expect(bodyOf(fetchMock)).toEqual({ kinds: ['EXTENSION_KIND_CANVAS_EXTENSION'], repoId: 'repo-a' });
        expect(list).toEqual([
            { extensionKey: 'repo-a:counter', name: 'counter', description: 'A counter' },
            { extensionKey: 'global:plain', name: 'plain' },
        ]);
    });

    it('opens an extension in the chat and answers with the record id', async () => {
        const fetchMock = vi.fn().mockResolvedValue(json({
            file: { path: recordDocumentId('repo-a', 'cv-1'), name: 'Counter', document: { kind: 'DOCUMENT_KIND_CANVAS' } },
            url: 'http://127.0.0.1:9/x', embed: 'canvas://cv-1', instanceId: 'inst-1', extensionKey: 'repo-a:counter',
        }));
        const opened = await extensionCanvasesApi(clientAt('', fetchMock))
            .openCopilotExtensionByKey('repo-a', { processId: 'chat-1', extensionKey: 'repo-a:counter' });
        expect(String(fetchMock.mock.calls[0][0])).toBe('/rpc/coc.v1.FileService/RunCanvas');
        expect(bodyOf(fetchMock)).toEqual({ root: { kind: 'ROOT_KIND_ARTIFACTS', name: 'chat-1' }, openExtension: { extensionKey: 'repo-a:counter' } });
        expect(opened).toEqual({
            canvasId: 'cv-1', instanceId: 'inst-1', title: 'Counter', url: 'http://127.0.0.1:9/x', embed: 'canvas://cv-1', extensionKey: 'repo-a:counter',
        });
    });

    it('runs a slash command and maps an older server\'s Unimplemented to 404', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(json({ handled: true }));
        const api = extensionCanvasesApi(clientAt('', fetchMock));
        expect(await api.runCopilotExtensionCommand('repo-a', { processId: 'chat-1', name: 'kusto', args: 'q' })).toEqual({ handled: true });
        expect(String(fetchMock.mock.calls[0][0])).toBe('/rpc/coc.v1.ChatService/RunCommand');
        expect(bodyOf(fetchMock)).toEqual({ chatId: 'chat-1', name: 'kusto', args: 'q' });

        fetchMock.mockResolvedValueOnce(json({ code: 'unimplemented', message: 'not here' }, 404));
        const error = await api.runCopilotExtensionCommand('repo-a', { processId: 'chat-1', name: 'kusto' }).catch(e => e);
        expect(recordErrorStatus(error)).toBe(404);
    });
});
