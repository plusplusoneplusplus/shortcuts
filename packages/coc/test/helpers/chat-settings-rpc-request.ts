/**
 * Old chat-settings REST calls (`PATCH /api/processes/:id` with customTitle or
 * metadataPatch, `DELETE /api/processes/:id`, `POST /api/processes/:id/cancel`)
 * sent over ChatService instead, for server suites written against that wire.
 * Answers in the old shape: `{ process }` read back over ChatService.GetChat.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { chatReadsRequest } from './chat-reads-rpc-request';

export interface WireResponse { status: number; body: string; headers: Record<string, string> }

const HTTP_OF: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.NotFound]: 404, [Code.FailedPrecondition]: 409, [Code.Aborted]: 409, [Code.Unimplemented]: 501,
};

function reply(status: number, payload?: unknown): WireResponse {
    return { status, body: payload === undefined ? '' : JSON.stringify(payload), headers: { 'content-type': 'application/json' } };
}

/** The old route's answer over RPC, or undefined when `url` is not one of those routes. */
export async function chatSettingsRequest(url: string, options: { method?: string; body?: string } = {}): Promise<WireResponse | undefined> {
    const parsed = new URL(url);
    const method = (options.method ?? 'GET').toUpperCase();
    const match = /^\/api\/processes\/([^/]+)(\/cancel)?$/.exec(parsed.pathname);
    if (!match || match[1] === 'summaries' || match[1] === 'search') {return undefined;}
    const id = decodeURIComponent(match[1]);
    const body = options.body ? JSON.parse(options.body) as Record<string, unknown> : {};
    const isPatch = method === 'PATCH' && !match[2] && (body.customTitle !== undefined || body.metadataPatch !== undefined);
    const isDelete = method === 'DELETE' && !match[2];
    const isCancel = method === 'POST' && !!match[2];
    if (!isPatch && !isDelete && !isCancel) {return undefined;}

    const rpc = createCocClient(ChatService, createCocTransport({ baseUrl: parsed.origin }));
    const readBack = async () => {
        const res = await chatReadsRequest(`${parsed.origin}/api/processes/${encodeURIComponent(id)}${parsed.search}`);
        return res && res.status === 200 ? (JSON.parse(res.body) as { process?: unknown }).process : undefined;
    };
    try {
        if (isDelete) {
            await rpc.deleteChat({ id });
            return reply(204);
        }
        if (isCancel) {
            await rpc.stopChat({ id });
            return reply(200, { process: await readBack() });
        }
        const paths: string[] = [];
        let title = '';
        if (body.customTitle !== undefined) {
            if (body.customTitle !== null && typeof body.customTitle !== 'string') {return reply(400, { error: 'customTitle must be a string or null' });}
            paths.push('title');
            title = (body.customTitle as string | null) ?? '';
        }
        let metadata: Record<string, unknown> | undefined;
        if (body.metadata !== undefined) {return reply(400, { error: 'metadata replacement is not supported; send metadataPatch' });}
        if (body.metadataPatch !== undefined) {
            const patch = body.metadataPatch as { set?: Record<string, unknown>; unset?: string[] };
            const isObject = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
            if (!isObject(patch) || (patch.set !== undefined && !isObject(patch.set)) || (patch.unset !== undefined && !Array.isArray(patch.unset))) {
                return reply(400, { error: 'metadataPatch must be { set?: object, unset?: string[] }' });
            }
            metadata = { ...(patch.set ?? {}) };
            for (const key of patch.unset ?? []) {metadata[key] = null;}
            paths.push('metadata');
        }
        await rpc.updateChat({ chat: { id, title, ...(metadata ? { metadata: metadata as never } : {}) }, updateMask: { paths } });
        return reply(200, { process: await readBack() });
    } catch (error) {
        if (error instanceof ConnectError) {
            const status = HTTP_OF[error.code] ?? 500;
            return reply(status, { error: error.rawMessage, ...(status === 404 ? { code: 'NOT_FOUND' } : {}) });
        }
        throw error;
    }
}
