/**
 * Calls MCP sign-in ops by their former REST shape, for tests written as
 * `dispatch(method, url, body)`. ExtensionService calls the ops directly;
 * these tests check op behaviour, so this maps each path to its op and an
 * APIError to its status and `{ error }` body. `start` is a 404 when the ops
 * have none.
 */
import { APIError } from '../../../src/server/errors';
import type { McpOauthOps } from '../../../src/server/mcp-oauth/mcp-oauth-ops';

export interface McpOauthOpsResponse {
    statusCode: number;
    status: number;
    body: any;
    json(): Promise<any>;
}

function answer(statusCode: number, body: unknown): McpOauthOpsResponse {
    const copy = JSON.parse(JSON.stringify(body ?? null));
    return { statusCode, status: statusCode, body: copy, json: async () => copy };
}

export async function callMcpOauthOp(ops: McpOauthOps, method: string, url: string, body: Record<string, unknown> = {}): Promise<McpOauthOpsResponse> {
    const parsed = new URL(url, 'http://localhost');
    const q = (key: string) => parsed.searchParams.get(key) ?? undefined;
    const owner = { workspaceId: q('workspaceId'), processId: q('processId') };
    const path = parsed.pathname;
    const item = path.match(/^\/api\/mcp-oauth\/pending\/([^/]+)(\/resolve|\/complete-and-retry)?$/);
    const id = item ? decodeURIComponent(item[1]) : '';
    try {
        if (method === 'GET' && /^\/api\/mcp-oauth\/pending\/?$/.test(path)) {
            return answer(200, { items: await ops.listPending({ status: q('status') as never, workspaceId: q('workspaceId'), processId: q('processId') }) });
        }
        if (method === 'POST' && /^\/api\/mcp-oauth\/start\/?$/.test(path)) {
            if (!ops.start) {return answer(404, { error: 'Not found' });}
            return answer(200, await ops.start(body));
        }
        if (item && method === 'GET' && !item[2]) {return answer(200, await ops.getPending(id, owner));}
        if (item && method === 'DELETE' && !item[2]) {return answer(200, await ops.removePending(id, owner));}
        if (item && method === 'POST' && item[2] === '/resolve') {return answer(200, await ops.resolvePending(id, body));}
        if (item && method === 'POST' && item[2] === '/complete-and-retry') {return answer(200, await ops.completeAndRetry(id, owner));}
        return answer(404, { error: 'Not found' });
    } catch (error) {
        if (error instanceof APIError) {return answer(error.statusCode, { error: error.message });}
        return answer(500, { error: error instanceof Error ? error.message : String(error) });
    }
}
