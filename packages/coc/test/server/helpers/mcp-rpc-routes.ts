/**
 * The old MCP config REST routes (`/api/workspaces/:id/mcp-config*`) as
 * test-only routes that answer through ExtensionService over
 * `createMcpConfigOps`, in the old wire's statuses and shapes (via coc-api's
 * `createMcpFacade`).
 *
 * The REST MCP routes are gone; this keeps the MCP suites' scenarios running
 * end to end over the RPC.
 */

import { createClient, createRouterTransport, Code, ConnectError } from '@connectrpc/connect';
import { ExtensionService, createCocClient, createCocTransport, createMcpFacade } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createExtensionService } from '../../../src/server/rpc/extension-service';
import { createMcpExtensions } from '../../../src/server/rpc/mcp-extensions';
import { createMcpConfigOps, type McpConfigOpsOptions } from '../../../src/server/routes/mcp-config-ops';
import { sendJSON } from '../../../src/server/core/api-handler';
import { parseBodyOrReject } from '../../../src/server/shared/handler-utils';
import type { Route } from '../../../src/server/types';

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.AlreadyExists]: 400,
    [Code.FailedPrecondition]: 409,
};

type Facade = ReturnType<typeof createMcpFacade>;
type Answer = [number, unknown?];
interface Wire { method: string; pattern: RegExp; run: (facade: Facade, m: RegExpMatchArray, body: any, url: URL, store?: ProcessStore) => Promise<Answer> }

const id = (m: RegExpMatchArray, i = 1) => decodeURIComponent(m[i]);
const bad = (message: string, code = 'BAD_REQUEST'): Answer => [400, { error: message, code }];
const CODES: Record<number, string> = { 400: 'BAD_REQUEST', 404: 'NOT_FOUND', 409: 'CONFLICT' };
const reload = (url: URL) => url.searchParams.get('forceReload') === 'true' || url.searchParams.get('refresh') === 'true'
    ? { forceReload: true } : undefined;
const obj = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);

const WIRE: Wire[] = [
    { method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config$/, run: async (f, m, _b, url) => [200, await f.getConfig(id(m), reload(url))] },
    { method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/tools$/, run: async (f, m, _b, url) => [200, await f.discoverTools(id(m), reload(url))] },
    {
        method: 'PUT', pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config$/, run: async (f, m, b) => {
            const hasServers = Object.prototype.hasOwnProperty.call(b, 'enabledMcpServers');
            const hasTools = Object.prototype.hasOwnProperty.call(b, 'enabledMcpTools');
            if (!hasServers && !hasTools) {return bad('Missing required fields: enabledMcpServers', 'MISSING_FIELDS');}
            if (hasServers && b.enabledMcpServers !== null && !Array.isArray(b.enabledMcpServers)) {return bad('`enabledMcpServers` must be an array of strings or null');}
            if (hasServers && Array.isArray(b.enabledMcpServers) && b.enabledMcpServers.some((e: unknown) => typeof e !== 'string')) {return bad('`enabledMcpServers` items must be strings');}
            if (hasTools && b.enabledMcpTools !== null && !obj(b.enabledMcpTools)) {return bad('`enabledMcpTools` must be a Record<string, string[]> or null');}
            return [200, await f.updateConfig(id(m), b)];
        },
    },
    { method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/([^/]+)\/detail$/, run: async (f, m) => [200, await f.detail(id(m), id(m, 2))] },
    {
        method: 'POST', pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config$/, run: async (f, m, b) => {
            if (typeof b.name !== 'string' || !b.name.trim()) {return bad('Missing required fields: name', 'MISSING_FIELDS');}
            if (!['stdio', 'http', 'sse'].includes(b.type)) {return bad('`type` must be "stdio", "http", or "sse"');}
            if (!['global', 'workspace'].includes(b.scope)) {return bad('`scope` must be "global" or "workspace"');}
            if ((b.type === 'http' || b.type === 'sse') && !(typeof b.url === 'string' && b.url.trim())) {return bad('`url` is required for http/sse transport');}
            return [201, await f.add(id(m), {
                name: b.name, type: b.type, scope: b.scope,
                command: typeof b.command === 'string' ? b.command : undefined,
                url: typeof b.url === 'string' ? b.url : undefined,
                args: Array.isArray(b.args) ? b.args : undefined,
                env: obj(b.env) ? b.env : undefined,
                description: typeof b.description === 'string' ? b.description : undefined,
                toolScope: ['all', 'readonly', 'allowlist'].includes(b.toolScope) ? b.toolScope : undefined,
            })];
        },
    },
    {
        method: 'PUT', pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/([^/]+)$/, run: async (f, m, b) => [200, await f.update(id(m), id(m, 2), {
            ...(typeof b.description === 'string' ? { description: b.description } : {}),
            ...(Array.isArray(b.args) ? { args: b.args } : {}),
            ...(obj(b.env) ? { env: b.env } : {}),
            ...(['all', 'readonly', 'allowlist'].includes(b.toolScope) ? { toolScope: b.toolScope } : {}),
        })],
    },
    { method: 'DELETE', pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/([^/]+)$/, run: async (f, m) => [200, await f.delete(id(m), id(m, 2))] },
    {
        method: 'POST', pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/([^/]+)\/migrate$/, run: async (f, m, b) =>
            ['global', 'workspace'].includes(b.targetScope) ? [200, await f.migrate(id(m), id(m, 2), b.targetScope)] : bad('`targetScope` must be "global" or "workspace"'),
    },
];

async function answer(facade: Facade, wire: Wire, m: RegExpMatchArray, body: any, url: URL, store?: ProcessStore): Promise<Answer> {
    try {
        return await wire.run(facade, m, body ?? {}, url, store);
    } catch (err) {
        const e = ConnectError.from(err);
        const status = STATUS[e.code] ?? 500;
        return [status, { error: e.rawMessage, ...(CODES[status] ? { code: CODES[status] } : {}) }];
    }
}

/** An in-process ExtensionService over fresh MCP ops, through the REST-shaped facade. */
export function mcpFacadeFor(options: McpConfigOpsOptions): Facade {
    const mcp = createMcpExtensions(createMcpConfigOps(options));
    const transport = createRouterTransport(router => {
        router.service(ExtensionService, createExtensionService({ dataDir: options.dataDir ?? '', isEnabled: () => false, skills: undefined as never, mcp }));
    });
    return createMcpFacade(createClient(ExtensionService, transport));
}

/** Push the old MCP config routes onto `routes`, answered by an in-process ExtensionService. */
export function registerMcpRpcRoutes(routes: Route[], options: McpConfigOpsOptions): void {
    const facade = mcpFacadeFor(options);
    for (const wire of WIRE) {
        routes.push({
            method: wire.method, pattern: wire.pattern,
            handler: async (req, res, match) => {
                let body: any = {};
                if (wire.method === 'POST' || wire.method === 'PUT') {
                    body = await parseBodyOrReject(req, res);
                    if (body === null) {return;}
                }
                const [status, out] = await answer(facade, wire, match!, body, new URL(req.url ?? '', 'http://localhost'), options.store);
                sendJSON(res, status, out ?? {});
            },
        });
    }
}

/** Run an old-wire MCP request against a running server's ExtensionService; answers `{ status, body }` like the old route. */
export async function mcpRequest(url: string, options: { method?: string; body?: string } = {}): Promise<{ status: number; body: string }> {
    const parsed = new URL(url);
    const method = (options.method ?? 'GET').toUpperCase();
    for (const wire of WIRE) {
        const m = wire.method === method ? wire.pattern.exec(parsed.pathname) : null;
        if (!m) {continue;}
        const facade = createMcpFacade(createCocClient(ExtensionService, createCocTransport({ baseUrl: parsed.origin })));
        const [status, out] = await answer(facade, wire, m, options.body ? JSON.parse(options.body) : {}, parsed);
        return { status, body: JSON.stringify(out ?? {}) };
    }
    return { status: 404, body: JSON.stringify({ error: 'Not found' }) };
}

/** Whether a URL names the old MCP config wire. */
export function isMcpUrl(url: string, method = 'GET'): boolean {
    const pathname = new URL(url).pathname;
    return WIRE.some(w => w.method === method.toUpperCase() && w.pattern.test(pathname));
}
