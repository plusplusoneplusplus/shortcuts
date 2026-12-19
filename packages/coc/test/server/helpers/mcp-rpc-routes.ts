/**
 * The old MCP config REST routes (`/api/workspaces/:id/mcp-config*`) as
 * test-only routes that answer through ExtensionService over
 * `createMcpConfigOps`, in the old wire's statuses and shapes.
 *
 * The REST MCP routes are gone and the dashboard reads ExtensionService's
 * answers directly; this keeps the MCP suites' scenarios running end to end
 * over the RPC.
 */

import { toJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { createClient, createRouterTransport, Code, ConnectError, type Client } from '@connectrpc/connect';
import { ExtensionKind, ExtensionService, createCocClient, createCocTransport, type Extension, type McpMember, type McpPolicy, type McpSource } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createExtensionService } from '../../../src/server/rpc/extension-service';
import { createMcpExtensions } from '../../../src/server/rpc/mcp-extensions';
import { createMcpConfigOps, type McpConfigOpsOptions } from '../../../src/server/routes/mcp-config-ops';
import { sendJSON } from '../../../src/server/core/api-handler';
import { parseBodyOrReject } from '../../../src/server/shared/handler-utils';
import type { Route } from '../../../src/server/types';

type Rec = Record<string, unknown>;

const MCP = [ExtensionKind.MCP_SERVER];
const extId = (name: string) => `mcp:${name}`;

function member(m: McpMember | undefined): Rec | undefined {
    return m ? { workspaceId: m.workspaceId, ...(m.name ? { name: m.name } : {}) } : undefined;
}

/** One MCP server extension as the REST row. */
function mcpServerRecord(x: Extension): Rec {
    const m = x.mcp;
    const row: Rec = { name: x.name, type: m?.transport || 'stdio', effective: m?.effective ?? true };
    if (m?.url) {row.url = m.url;}
    if (m?.command) {row.command = m.command;}
    if (m?.source) {row.source = m.source;}
    if (m?.overriddenBy) {row.overriddenBy = m.overriddenBy;}
    if (m?.status) {row.status = m.status;}
    if (m?.authStatus) {row.authStatus = m.authStatus;}
    if (m?.authExpiresAt) {row.authExpiresAt = Number(m.authExpiresAt);}
    if (x.description) {row.description = x.description;}
    if (m?.member) {row.member = member(m.member);}
    if (m?.sharedWith.length) {row.sharedWith = m.sharedWith.map(s => member(s)!);}
    if (m?.conflicts.length) {row.conflicts = m.conflicts.map(s => member(s)!);}
    return row;
}

function section(s: McpSource | undefined): Rec {
    return {
        configPath: s?.configPath ?? '',
        fileExists: s?.fileExists ?? false,
        success: s?.success ?? true,
        ...(s?.error ? { error: s.error } : {}),
        servers: (s?.servers ?? []).map(mcpServerRecord),
    };
}

function policy(p: McpPolicy | undefined) {
    return {
        enabledMcpServers: p?.serversRestricted ? [...p.enabledServers] : null,
        enabledMcpTools: p?.toolsRestricted ? Object.fromEntries(Object.entries(p.enabledTools).map(([k, v]) => [k, [...v.names]])) : null,
    };
}

/** ExtensionService's MCP answers in the old REST shapes. */
function createMcpFacade(rpc: Client<typeof ExtensionService>) {
    return {
        async getConfig(workspaceId: string, options?: { forceReload?: boolean }) {
            const res = await rpc.listExtensions({ kinds: MCP, repoId: workspaceId, refresh: !!options?.forceReload });
            const members = res.mcpSources.filter(s => s.scope === 'member');
            return {
                availableServers: res.extensions.map(mcpServerRecord),
                ...policy(res.mcpPolicy),
                sources: {
                    global: section(res.mcpSources.find(s => s.scope === 'global')),
                    workspace: section(res.mcpSources.find(s => s.scope === 'workspace')),
                    ...(members.length ? {
                        members: members.map(m => ({
                            ...section(m),
                            workspaceId: m.member?.workspaceId ?? '',
                            ...(m.member?.name ? { name: m.member.name } : {}),
                            ...(m.stale ? { stale: true } : {}),
                            ...(m.staleReason ? { staleReason: m.staleReason } : {}),
                            disabledByMember: [...m.disabledByMember],
                        })),
                    } : {}),
                    ...(res.mcpMembersError ? { membersError: res.mcpMembersError } : {}),
                },
            };
        },

        /** Patch the policy: an omitted field is left alone, null clears it. */
        async updateConfig(workspaceId: string, patch: { enabledMcpServers?: string[] | null; enabledMcpTools?: Record<string, string[]> | null }) {
            const paths: string[] = [];
            const servers = Object.prototype.hasOwnProperty.call(patch, 'enabledMcpServers');
            const tools = Object.prototype.hasOwnProperty.call(patch, 'enabledMcpTools');
            if (servers) {paths.push('mcp_policy.enabled_servers');}
            if (tools) {paths.push('mcp_policy.enabled_tools');}
            if (!paths.length) {throw new Error('updateConfig requires at least one of `enabledMcpServers` or `enabledMcpTools`');}
            const res = await rpc.updateExtension({
                repoId: workspaceId,
                updateMask: { paths },
                extension: {
                    kind: ExtensionKind.MCP_SERVER,
                    mcpPolicy: {
                        serversRestricted: servers && patch.enabledMcpServers != null,
                        enabledServers: patch.enabledMcpServers ?? [],
                        toolsRestricted: tools && patch.enabledMcpTools != null,
                        enabledTools: Object.fromEntries(Object.entries(patch.enabledMcpTools ?? {}).map(([k, names]) => [k, { names }])),
                    },
                },
            });
            return policy(res.extension?.mcpPolicy);
        },

        async discoverTools(workspaceId: string, options?: { forceReload?: boolean }) {
            const res = await rpc.listExtensions({ kinds: MCP, repoId: workspaceId, refresh: !!options?.forceReload, discoverTools: true });
            const servers: Record<string, Rec> = {};
            for (const x of res.extensions) {
                const m = x.mcp;
                if (!m?.discoveryStatus) {continue;}
                servers[x.name] = {
                    status: m.discoveryStatus,
                    tools: m.tools.map(t => ({
                        name: t.name,
                        ...(t.description ? { description: t.description } : {}),
                        ...(t.inputSchema ? { inputSchema: toJson(ValueSchema, t.inputSchema) } : {}),
                    })),
                    ...(m.discoveryError ? { error: m.discoveryError } : {}),
                    ...(m.discoveryErrorKind ? { errorKind: m.discoveryErrorKind } : {}),
                    ...(m.serverName ? { serverName: m.serverName } : {}),
                };
            }
            return { servers };
        },

        async detail(workspaceId: string, name: string) {
            const x = (await rpc.getExtension({ id: extId(name), repoId: workspaceId })).extension;
            const m = x?.mcp;
            return {
                description: x?.description ?? '',
                envKeys: [...(m?.envKeys ?? [])],
                args: [...(m?.args ?? [])],
                toolScope: m?.toolScope || 'all',
                source: m?.source || 'workspace',
                ...(m?.member ? { member: member(m.member) } : {}),
                rawJson: m?.rawJson ?? {},
            };
        },

        async add(workspaceId: string, req: { name: string; type: string; command?: string; url?: string; args?: string[]; env?: Record<string, string>; description?: string; toolScope?: string; scope: string }) {
            await rpc.installExtension({
                kind: ExtensionKind.MCP_SERVER,
                repoId: workspaceId,
                extension: {
                    name: req.name,
                    description: req.description ?? '',
                    mcp: {
                        transport: req.type, command: req.command ?? '', url: req.url ?? '', args: req.args ?? [], env: req.env ?? {},
                        toolScope: req.toolScope ?? '', source: req.scope,
                    },
                },
            });
            return { name: req.name, scope: req.scope };
        },

        async update(workspaceId: string, name: string, req: { description?: string; args?: string[]; env?: Record<string, string>; toolScope?: string }) {
            const paths: string[] = [];
            if (req.description !== undefined) {paths.push('description');}
            if (req.args !== undefined) {paths.push('mcp.args');}
            if (req.env !== undefined) {paths.push('mcp.env');}
            if (req.toolScope !== undefined) {paths.push('mcp.tool_scope');}
            if (paths.length) {
                await rpc.updateExtension({
                    repoId: workspaceId,
                    updateMask: { paths },
                    extension: { id: extId(name), description: req.description ?? '', mcp: { args: req.args ?? [], env: req.env ?? {}, toolScope: req.toolScope ?? '' } },
                });
            }
            return { name, updated: true };
        },

        async migrate(workspaceId: string, name: string, targetScope: string) {
            await rpc.updateExtension({ repoId: workspaceId, updateMask: { paths: ['mcp.source'] }, extension: { id: extId(name), mcp: { source: targetScope } } });
            return { name, scope: targetScope };
        },

        async delete(workspaceId: string, name: string) {
            await rpc.deleteExtension({ id: extId(name), repoId: workspaceId });
            return { name, deleted: true };
        },
    };
}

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
