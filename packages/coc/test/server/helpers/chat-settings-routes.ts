/**
 * The old `/api/processes/:id` chat-settings REST routes, rebuilt over
 * `createChatSettingsOps` for server suites written against that wire (status
 * codes, error codes, the Chat Pad 409 body). Production serves these only
 * through ChatService; this exercises the same ops.
 */

import type * as http from 'http';
import { createChatSettingsOps, PadConflictError, type ChatSettingsDeps } from '../../../src/server/processes/chat-settings-ops';
import { APIError } from '../../../src/server/errors';
import { projectProcessBotControl } from '../../../src/server/processes/bot-control-read-model';
import type { Route } from '../../../src/server/types';

async function body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {chunks.push(chunk as Buffer);}
    const text = Buffer.concat(chunks).toString('utf8');
    try {
        return text ? JSON.parse(text) : {};
    } catch {
        throw new APIError(400, 'Invalid JSON body');
    }
}

function send(res: http.ServerResponse, status: number, payload?: unknown): void {
    if (payload === undefined) {
        res.writeHead(status);
        res.end();
        return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
}

export function registerChatSettingsTestRoutes(routes: Route[], deps: ChatSettingsDeps): void {
    const ops = createChatSettingsOps(deps);
    const route = (method: string, suffix: string, run: (id: string, req: http.IncomingMessage) => Promise<unknown>, status = 200) => {
        // PATCH goes first: the real raw-field PATCH refuses titles and metadata.
        routes[method === 'PATCH' ? 'unshift' : 'push']({
            method,
            pattern: new RegExp(`^/api/processes/([^/]+)${suffix}$`),
            handler: async (req, res, match) => {
                try {
                    const result = await run(decodeURIComponent(match![1]), req);
                    send(res, result === undefined ? 204 : status, result);
                } catch (error) {
                    if (error instanceof PadConflictError) {return send(res, 409, { error: error.message, code: 'revision-conflict', ...error.pad });}
                    if (error instanceof APIError) {return send(res, error.statusCode, { error: error.message, ...(error.code ? { code: error.code } : {}) });}
                    send(res, 500, { error: error instanceof Error ? error.message : String(error), code: 'INTERNAL_ERROR' });
                }
            },
        });
    };
    route('PATCH', '', async (id, req) => {
        const b = await body(req);
        if ('botControl' in b || (b.metadata && typeof b.metadata === 'object' && 'botControl' in b.metadata)) {
            throw new APIError(400, 'Bot control is managed by integration bindings');
        }
        // Whole-metadata replacement is gone: UpdateChat only merges keys.
        if ('metadata' in b) {throw new APIError(400, 'metadata replacement is not supported; send metadataPatch');}
        if (b.customTitle === undefined && b.metadataPatch === undefined) {
            // Raw field writes (status, result, ...) as the real route does them.
            const raw: Record<string, unknown> = {};
            for (const key of ['status', 'result', 'error', 'structuredResult', 'sdkSessionId', 'conversationTurns']) {
                if (b[key] !== undefined) {raw[key] = b[key];}
            }
            if (b.endTime !== undefined) {raw.endTime = new Date(b.endTime as string);}
            const existing = await deps.store.getProcess(id);
            if (!existing) {throw new APIError(404, 'Process not found', 'NOT_FOUND');}
            await deps.store.updateProcess(existing.id, raw as never);
            const updated = await deps.store.getProcess(existing.id);
            return { process: updated ? projectProcessBotControl(updated, true) : undefined };
        }
        const patch = b.metadataPatch as { set?: Record<string, unknown>; unset?: string[] } | undefined;
        const metadata = patch ? { ...(patch.set ?? {}), ...Object.fromEntries((patch.unset ?? []).map(k => [k, null])) } : undefined;
        return { process: projectProcessBotControl(await ops.patch(id, { ...(b.customTitle !== undefined ? { customTitle: b.customTitle as string | null } : {}), ...(metadata ? { metadata } : {}) }), true) };
    });
    route('DELETE', '', async id => { await ops.remove(id); return undefined; });
    route('POST', '/cancel', async id => {
        const result = await ops.cancel(id);
        const process = await deps.store.getProcess(result.processId);
        return { ...result, process: process ? projectProcessBotControl(process, true) : undefined };
    });
    route('POST', '/compact', async (id, req) => ops.compact(id, (await body(req)).customInstructions as string | undefined));
    route('DELETE', '/compact', async id => { await ops.cancelCompaction(id); return { cancelled: true }; });
    route('PUT', '/auto-compact', async (id, req) => ({ autoCompact: await ops.setAutoCompact(id, await body(req) as never) }));
    route('POST', '/auto-compact/resume', async id => ({ autoCompact: await ops.resumeAutoCompact(id) }));
    route('GET', '/pad', async id => {
        const pad = await ops.getPad(id);
        if (!pad) {throw new APIError(404, 'Chat Pad is disabled.', 'CHAT_PAD_DISABLED');}
        return pad;
    });
    route('PUT', '/pad', async (id, req) => ops.replacePad(id, await body(req) as never));
    const pending = (run: (id: string) => Promise<boolean>, what: string) => async (id: string) => {
        if (!await run(id)) {throw new APIError(404, `No pending ${what}`);}
        return { ok: true };
    };
    route('DELETE', '/usage-limit-retry', pending(id => ops.cancelUsageLimitRetry(id), 'usage-limit retry'));
    route('POST', '/restart-resume/now', pending(id => ops.resumeRestartNow(id), 'restart resume'));
    route('DELETE', '/restart-resume', pending(id => ops.cancelRestartResume(id), 'restart resume'));
}
