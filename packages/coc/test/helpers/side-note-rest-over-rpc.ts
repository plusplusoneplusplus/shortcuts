/**
 * Test helper: answers the old Quick Ask REST wire (`/api/processes/:id/sidenotes`,
 * `.../:noteId/follow-up`, `/api/quick-ask/answer`) through ChatService side-note
 * Messages (ListMessages side_notes_only, SendMessage side_note, DeleteMessage),
 * so route-level suites keep their request/status assertions.
 */
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { ChatService, type Message } from '@plusplusoneplusplus/coc-api';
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

const textOf = (m: Message) => m.parts.map(p => (p.kind.case === 'text' ? p.kind.value : '')).join('');

/** The old REST side-note shape. */
function shape(m: Message) {
    const n = m.sideNote!;
    return {
        id: m.id,
        processId: m.chatId,
        turnIndex: n.turnIndex,
        anchor: {
            selectedText: n.anchor?.selectedText ?? '',
            contextBefore: n.anchor?.contextBefore ?? '',
            contextAfter: n.anchor?.contextAfter ?? '',
            fingerprint: n.anchor?.fingerprint ?? '',
        },
        ...(n.question !== undefined ? { question: n.question } : {}),
        answer: textOf(m),
        label: n.label,
        ...(n.model !== undefined ? { model: n.model } : {}),
        ...(n.turns.length ? { turns: n.turns.map(t => ({ ...(t.question !== undefined ? { question: t.question } : {}), answer: t.answer })) } : {}),
        createdAt: m.createdAt ? timestampDate(m.createdAt).toISOString() : '',
    };
}

export function sideNoteRestOverRpc(options: SideNoteOpsOptions): SideNoteRestRequest {
    const client = createClient(ChatService, createRouterTransport(router => {
        registerChatService(router, {
            dataDir: options.dataDir,
            store: options.store ?? ({} as ProcessStore),
            searchWarmupMs: -1,
            sideNotes: createSideNoteOps(options),
        });
    }));

    return async (method, path, body) => {
        const url = new URL(path, 'http://local');
        const workspaceId = url.searchParams.get('workspace') ?? url.searchParams.get('workspaceId') ?? '';
        const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        try {
            if (url.pathname === '/api/quick-ask/answer' && method === 'POST') {
                // Protobuf types the history; coerce the loose JSON the old route tolerated.
                const history = Array.isArray(body?.history)
                    ? body.history.filter((t: unknown) => t && typeof t === 'object').map((t: any) => ({
                        question: typeof t.question === 'string' ? t.question : undefined,
                        answer: typeof t.answer === 'string' ? t.answer : '',
                    }))
                    : [];
                const res = await client.sendMessage({
                    workspaceId,
                    text: typeof body?.question === 'string' ? body.question : '',
                    sideNote: {
                        anchor: {
                            selectedText: typeof body?.selectedText === 'string' ? body.selectedText : '',
                            contextBefore: typeof body?.contextBefore === 'string' ? body.contextBefore : '',
                            contextAfter: typeof body?.contextAfter === 'string' ? body.contextAfter : '',
                        },
                        history,
                        image: typeof body?.image === 'string' ? body.image : '',
                    },
                });
                const m = res.message!;
                return { status: 200, body: { answer: textOf(m), model: m.sideNote?.model || undefined, ...(m.sideNote?.usedVision ? { usedVision: true } : {}) } };
            }
            if (parts[0] === 'api' && parts[1] === 'processes' && parts[3] === 'sidenotes') {
                const [chatId, noteId, action] = [parts[2], parts[4], parts[5]];
                if (!noteId && method === 'GET') {
                    const res = await client.listMessages({ chatId, workspaceId, sideNotesOnly: true });
                    return { status: 200, body: { sidenotes: res.messages.map(shape) } };
                }
                if (!noteId && method === 'POST') {
                    const res = await client.sendMessage({
                        chatId, workspaceId,
                        text: typeof body?.question === 'string' ? body.question : '',
                        sideNote: {
                            turnIndex: typeof body?.turnIndex === 'number' ? body.turnIndex : 0,
                            anchor: { selectedText: body?.selectedText ?? '', contextBefore: body?.contextBefore ?? '', contextAfter: body?.contextAfter ?? '' },
                        },
                    });
                    return { status: 201, body: { sidenote: shape(res.message!) } };
                }
                if (noteId && action === 'follow-up' && method === 'POST') {
                    const res = await client.sendMessage({
                        chatId, workspaceId, text: typeof body?.question === 'string' ? body.question : '', sideNote: { sideNoteId: noteId },
                    });
                    return { status: 200, body: { sidenote: shape(res.message!) } };
                }
                if (noteId && !action && method === 'DELETE') {
                    await client.deleteMessage({ chatId, workspaceId, messageId: noteId });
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
