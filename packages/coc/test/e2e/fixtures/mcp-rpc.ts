/**
 * MCP servers are served by ExtensionService now (ListExtensions for the
 * config, UpdateExtension without an id for the policy). Specs written
 * against the old `/api/workspaces/:id/mcp-config` route keep their handlers:
 * `routeMcpConfig(page, workspaceId, handler)` hands the handler a fake
 * route/request pair in the old REST shapes (GET = the config, PUT = the
 * policy patch) and turns its answers into Connect JSON. `route.continue()`
 * lets the RPC reach the real server.
 */

import type { Page, Route } from '@playwright/test';

const SERVICE = '/rpc/coc.v1.ExtensionService/';
const KIND = 'EXTENSION_KIND_MCP_SERVER';

interface FakeRequest { method(): string; postData(): string | null }
interface FakeRoute { fulfill(options: { status?: number; contentType?: string; body?: string }): Promise<void>; continue(): Promise<void> }
export type LegacyMcpHandler = (route: FakeRoute, request: FakeRequest) => Promise<void> | void;

interface RestServer { name: string; type?: string; url?: string; command?: string; source?: string; description?: string; status?: string }
interface RestConfig { availableServers?: RestServer[]; enabledMcpServers?: string[] | null; enabledMcpTools?: Record<string, string[]> | null }

function policyOf(servers: string[] | null | undefined, tools: Record<string, string[]> | null | undefined) {
    return {
        serversRestricted: Array.isArray(servers),
        enabledServers: servers ?? [],
        toolsRestricted: !!tools,
        enabledTools: Object.fromEntries(Object.entries(tools ?? {}).map(([k, names]) => [k, { names }])),
    };
}

function listAnswer(config: RestConfig) {
    const enabled = config.enabledMcpServers;
    return {
        extensions: (config.availableServers ?? []).map(s => ({
            id: `mcp:${s.name}`, kind: KIND, name: s.name, description: s.description ?? '', installed: true, supported: true,
            enabled: !Array.isArray(enabled) || enabled.includes(s.name),
            mcp: { transport: s.type ?? 'stdio', url: s.url ?? '', command: s.command ?? '', source: s.source ?? 'workspace', effective: true, status: s.status ?? '' },
        })),
        mcpPolicy: policyOf(config.enabledMcpServers, config.enabledMcpTools),
        mcpSources: [],
    };
}

const connectError = (route: Route, status: number, body: string | undefined) => {
    let message = 'request failed';
    try { message = JSON.parse(body ?? '{}').error ?? message; } catch { /* keep default */ }
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code: status === 404 ? 'not_found' : 'internal', message }) });
};

/** Route the old mcp-config handler for one workspace over the ExtensionService RPCs. */
export async function routeMcpConfig(page: Page, workspaceId: string, handler: LegacyMcpHandler): Promise<void> {
    await page.route(url => url.pathname.endsWith(`${SERVICE}ListExtensions`) || url.pathname.endsWith(`${SERVICE}UpdateExtension`), async (route, request) => {
        const rpc = JSON.parse(request.postData() ?? '{}');
        const list = request.url().endsWith('ListExtensions');
        const mine = rpc.repoId === workspaceId && (list
            ? (rpc.kinds ?? []).includes(KIND) && !rpc.discoverTools
            : !rpc.extension?.id && rpc.extension?.kind === KIND);
        if (!mine) { return route.fallback(); }
        const paths: string[] = typeof rpc.updateMask === 'string' ? rpc.updateMask.split(',') : rpc.updateMask?.paths ?? [];
        const policy = rpc.extension?.mcpPolicy ?? {};
        const patch: Record<string, unknown> = {};
        if (paths.includes('mcpPolicy.enabledServers')) { patch.enabledMcpServers = policy.serversRestricted ? policy.enabledServers ?? [] : null; }
        if (paths.includes('mcpPolicy.enabledTools')) {
            patch.enabledMcpTools = policy.toolsRestricted
                ? Object.fromEntries(Object.entries(policy.enabledTools ?? {}).map(([k, v]) => [k, (v as { names?: string[] }).names ?? []]))
                : null;
        }
        let handled = false;
        await handler({
            fulfill: async ({ status = 200, body }) => {
                handled = true;
                if (status >= 400) { return connectError(route, status, body); }
                const answer = list
                    ? listAnswer(JSON.parse(body ?? '{}') as RestConfig)
                    : { extension: { kind: KIND, mcpPolicy: { ...policyOf(patch.enabledMcpServers as string[] | null, patch.enabledMcpTools as Record<string, string[]> | null) } } };
                return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
            },
            continue: async () => { handled = true; return route.fallback(); },
        }, {
            method: () => (list ? 'GET' : 'PUT'),
            postData: () => (list ? null : JSON.stringify(patch)),
        });
        if (!handled) { await route.fallback(); }
    });
}

/** A workspace's enabled MCP servers on a running server (null = all on), like the old record's `enabledMcpServers`. */
export async function getMcpEnabledServers(serverUrl: string, workspaceId: string): Promise<string[] | null> {
    const res = await fetch(`${serverUrl}${SERVICE}ListExtensions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kinds: [KIND], repoId: workspaceId }),
    });
    if (!res.ok) { throw new Error(`ListExtensions failed: ${res.status} ${await res.text()}`); }
    const policy = ((await res.json()) as { mcpPolicy?: { serversRestricted?: boolean; enabledServers?: string[] } }).mcpPolicy;
    return policy?.serversRestricted ? (policy.enabledServers ?? []) : null;
}

/** Set a workspace's MCP policy on a running server (the old `PUT /api/workspaces/:id/mcp-config`). */
export async function setMcpPolicy(serverUrl: string, workspaceId: string, enabledMcpServers: string[] | null): Promise<number> {
    const res = await fetch(`${serverUrl}${SERVICE}UpdateExtension`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            repoId: workspaceId,
            updateMask: 'mcpPolicy.enabledServers',
            extension: { kind: KIND, mcpPolicy: policyOf(enabledMcpServers, null) },
        }),
    });
    return res.status;
}
