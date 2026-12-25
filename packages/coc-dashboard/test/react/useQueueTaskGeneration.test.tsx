import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
vi.unmock('../../src/react/api/rpc');
import { renderHook, waitFor, act } from '@testing-library/react';
import {
    useQueueTaskGeneration,
    type QueueTaskGenerationParams,
} from '../../src/react/queue/hooks/useQueueTaskGeneration';

vi.mock('../../src/react/utils/config', () => ({
    getApiBase: () => '/api',
    isRalphEnabled: () => false,
}));

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const created = (chatId?: string) => json(chatId ? { chat: { id: chatId } } : {});

describe('useQueueTaskGeneration (ChatService.CreateChat task)', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    const bodyOf = (call = 0) => {
        const body = fetchMock.mock.calls[call][1]?.body;
        return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
    };

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('has correct initial state', () => {
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        expect(result.current.status).toBe('idle');
        expect(result.current.taskId).toBeNull();
        expect(result.current.error).toBeNull();
    });

    it('enqueue() transitions status to submitting', async () => {
        fetchMock.mockReturnValueOnce(new Promise(() => {}));
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        act(() => { void result.current.enqueue({ prompt: 'test' }); });
        await waitFor(() => expect(result.current.status).toBe('submitting'));
    });

    it('calls CreateChat and answers the queue task id of the new chat', async () => {
        fetchMock.mockResolvedValueOnce(created('queue_task-abc-123'));
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        await act(async () => { await result.current.enqueue({ prompt: 'test' }); });

        expect(String(fetchMock.mock.calls[0][0])).toBe('/rpc/coc.v1.ChatService/CreateChat');
        expect(fetchMock.mock.calls[0][1].method).toBe('POST');
        expect(result.current.status).toBe('queued');
        expect(result.current.taskId).toBe('task-abc-123');
        expect(result.current.error).toBeNull();
    });

    it("shows the server's message on an RPC error", async () => {
        fetchMock.mockResolvedValueOnce(json({ code: 'invalid_argument', message: 'Invalid provider' }, 400));
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        await act(async () => { await result.current.enqueue({ prompt: 'test', provider: 'nope' }); });
        expect(result.current.status).toBe('error');
        expect(result.current.error).toBe('Invalid provider');
    });

    it('rejects an empty prompt without calling the server', async () => {
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        await act(async () => { await result.current.enqueue({ prompt: '   ' }); });
        expect(result.current.status).toBe('error');
        expect(result.current.error).toBe('prompt is required');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('network failure sets error', async () => {
        fetchMock.mockRejectedValueOnce(new Error('Network unreachable'));
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        await act(async () => { await result.current.enqueue({ prompt: 'test' }); });
        expect(result.current.status).toBe('error');
        expect(result.current.error).toContain('Network unreachable');
    });

    it('reset() clears all state', async () => {
        fetchMock.mockResolvedValueOnce(created('queue_task-123'));
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        await act(async () => { await result.current.enqueue({ prompt: 'test' }); });
        expect(result.current.status).toBe('queued');
        act(() => { result.current.reset(); });
        expect(result.current.status).toBe('idle');
        expect(result.current.taskId).toBeNull();
        expect(result.current.error).toBeNull();
    });

    it('sends every param as a task-generation queue task in the workspace', async () => {
        fetchMock.mockResolvedValueOnce(created('queue_t1'));
        const { result } = renderHook(() => useQueueTaskGeneration('ws/special chars'));
        const params: QueueTaskGenerationParams = {
            prompt: ' create a task ',
            targetFolder: 'features',
            name: 'my-task',
            model: 'gpt-4',
            provider: 'codex',
            reasoningEffort: 'high',
            effortTier: 'deep',
            mode: 'from-feature',
            depth: 'deep',
            priority: 'high',
        };
        await act(async () => { await result.current.enqueue(params); });
        expect(bodyOf()).toEqual({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, task: {
            type: 'chat',
            priority: 'high',
            repoId: 'ws/special chars',
            payload: {
                kind: 'chat', mode: 'ask', prompt: 'create a task', workspaceId: 'ws/special chars',
                model: 'gpt-4', provider: 'codex', reasoningEffort: 'high',
                context: { taskGeneration: { targetFolder: 'features', name: 'my-task', depth: 'deep', mode: 'from-feature' } },
            },
            config: { model: 'gpt-4', timeoutMs: 8 * 60 * 60 * 1000, reasoningEffort: 'high', effortTier: 'deep' },
            displayName: 'my-task',
        } });
    });

    it('sends only the prompt when nothing else is set', async () => {
        fetchMock.mockResolvedValueOnce(created('queue_t1'));
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        await act(async () => { await result.current.enqueue({ prompt: 'only prompt' }); });
        const { task } = bodyOf();
        expect(task.priority).toBe('normal');
        expect(task.payload).toEqual({ kind: 'chat', mode: 'ask', prompt: 'only prompt', workspaceId: 'ws-1', context: { taskGeneration: {} } });
        expect(task.config).toEqual({ timeoutMs: 8 * 60 * 60 * 1000 });
        expect(task.displayName).toBe('only prompt');
    });

    it('asks for auto provider routing', async () => {
        fetchMock.mockResolvedValueOnce(created('queue_t1'));
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        await act(async () => { await result.current.enqueue({ prompt: 'p', autoProviderRouting: true }); });
        expect(bodyOf().task.payload.context.autoProviderRouting).toEqual({ requested: true });
    });

    it('no state update after unmount', async () => {
        let resolveReq: (v: Response) => void;
        fetchMock.mockReturnValueOnce(new Promise<Response>(r => { resolveReq = r; }));
        const { result, unmount } = renderHook(() => useQueueTaskGeneration('ws-1'));
        let enqueuePromise: Promise<void>;
        act(() => { enqueuePromise = result.current.enqueue({ prompt: 'test' }); });
        unmount();
        resolveReq!(created('queue_t1'));
        await act(async () => { await enqueuePromise!; });
    });

    it('handles a response with no chat', async () => {
        fetchMock.mockResolvedValueOnce(created());
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        await act(async () => { await result.current.enqueue({ prompt: 'test' }); });
        expect(result.current.status).toBe('queued');
        expect(result.current.taskId).toBeNull();
    });

    it('sends at most 10 images at the payload top level and in the task-generation context', async () => {
        fetchMock.mockResolvedValueOnce(created('queue_t1'));
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        const images = Array.from({ length: 12 }, (_, i) => `data:image/png;base64,img${i}`);
        await act(async () => { await result.current.enqueue({ prompt: 'test', images }); });
        const { task } = bodyOf();
        expect(task.payload.images).toEqual(images.slice(0, 10));
        expect(task.payload.context.taskGeneration.images).toEqual(images.slice(0, 10));
    });

    it('omits images when there are none', async () => {
        fetchMock.mockResolvedValueOnce(created('queue_t1'));
        const { result } = renderHook(() => useQueueTaskGeneration('ws-1'));
        await act(async () => { await result.current.enqueue({ prompt: 'test', images: [] }); });
        expect(bodyOf().task.payload).not.toHaveProperty('images');
    });
});
