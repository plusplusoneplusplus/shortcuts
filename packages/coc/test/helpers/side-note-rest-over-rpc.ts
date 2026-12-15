/**
 * Test helper: answers the old Quick Ask REST wire (`/api/processes/:id/sidenotes`,
 * `.../:noteId/follow-up`, `/api/quick-ask/answer`) through the ChatService
 * side-note RPCs, so route-level suites keep their request/status assertions.
 */
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { ChatService, createSideNotesFacade } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { registerChatService } from '../../src/server/rpc/chat-service';
import { createSideNoteOps, type SideNoteOpsOptions } from '../../src/server/processes/chat-sidenotes/side-note-ops';

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    // The old routes answered 404 while the feature flag was off.
    [Code.FailedPrecondition]: 404,
    [Code.ResourceExhausted]: 409,
    [Code.Unavailable]: 503,
    [Code.Unknown]: 502,
    [Code.Internal]: 500,
};

export type SideNoteRestRequest = (method: string, path: string, body?: any) => Promise<{ status: number; body: any }>;

export function sideNoteRestOverRpc(options: SideNoteOpsOptions): SideNoteRestRequest {
    const client = createClient(ChatService, createRouterTransport(router => {
        registerChatService(router, {
            dataDir: options.dataDir,
            store: options.store ?? ({} as ProcessStore),
            getLocalBaseUrl: () => 'http://127.0.0.1:1',
            searchWarmupMs: -1,
            sideNotes: createSideNoteOps(options),
        });
    }));
    const facade = createSideNotesFacade(client);

    return async (method, path, body) => {
        const url = new URL(path, 'http://local');
        const ws = url.searchParams.get('workspace') ?? url.searchParams.get('workspaceId') ?? '';
        const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        try {
            if (url.pathname === '/api/quick-ask/answer' && method === 'POST') {
                // Protobuf types the history; coerce the loose JSON the old route tolerated.
                const history = Array.isArray(body?.history)
                    ? body.history.filter((t: unknown) => t && typeof t === 'object').map((t: any) => ({
                        question: typeof t.question === 'string' ? t.question : undefined,
                        answer: typeof t.answer === 'string' ? t.answer : '',
                    }))
                    : undefined;
                return { status: 200, body: await facade.answer(ws, { ...body, history }) };
            }
            if (parts[0] === 'api' && parts[1] === 'processes' && parts[3] === 'sidenotes') {
                const [chatId, noteId, action] = [parts[2], parts[4], parts[5]];
                if (!noteId && method === 'GET') {return { status: 200, body: await facade.list(ws, chatId) };}
                if (!noteId && method === 'POST') {return { status: 201, body: await facade.create(ws, chatId, body ?? {}) };}
                if (noteId && action === 'follow-up' && method === 'POST') {
                    return { status: 200, body: await facade.followUp(ws, chatId, noteId, typeof body?.question === 'string' ? body.question : '') };
                }
                if (noteId && !action && method === 'DELETE') {
                    await facade.delete(ws, chatId, noteId);
                    return { status: 204, body: undefined };
                }
            }
            return { status: 404, body: { error: 'Not found' } };
        } catch (error) {
            const e = ConnectError.from(error);
            return { status: STATUS[e.code] ?? 500, body: { error: e.rawMessage } };
        }
    };
}
