/**
 * ExtensionService MCP answers in proto JSON for dashboard tests.
 *
 * `mcpServerJson` builds an MCP server extension, `mcpListJson` a
 * ListExtensions answer (servers, policy, config sources), `mcpToolsJson`
 * a ListExtensions answer with tool discovery. `mcpPolicyPatch` reads an
 * UpdateExtension policy request back as the fields it changes, and
 * `mcpRpcOptions` gives client options whose fetch answers the MCP calls.
 */

import type { McpServerToolsResult } from '@plusplusoneplusplus/coc-shared/coc';
import { rpcFetch, type RpcHandler } from './rpc-fetch';

type Json = any;

export const MCP_KIND = 'EXTENSION_KIND_MCP_SERVER';

export interface McpServerFixture {
    name: string;
    type?: string;
    url?: string;
    command?: string;
    source?: string;
    overriddenBy?: string;
    effective?: boolean;
    status?: string;
    authStatus?: string;
    description?: string;
    member?: { workspaceId: string; name?: string };
    sharedWith?: { workspaceId: string; name?: string }[];
    conflicts?: { workspaceId: string; name?: string }[];
}

/** One MCP server extension (proto JSON). Servers are effective unless the fixture says otherwise. */
export function mcpServerJson(s: McpServerFixture): Json {
    const { name, type, description, effective, ...mcp } = s;
    return {
        id: `mcp:${name}`, kind: MCP_KIND, name,
        ...(description ? { description } : {}),
        mcp: { transport: type ?? 'stdio', effective: effective ?? true, ...mcp },
    };
}

/** An McpPolicy (proto JSON); `null` or absent lists mean no restriction. */
export function mcpPolicyJson(servers?: string[] | null, tools?: Record<string, string[]> | null): Json {
    return {
        serversRestricted: Array.isArray(servers),
        enabledServers: servers ?? [],
        toolsRestricted: !!tools,
        enabledTools: Object.fromEntries(Object.entries(tools ?? {}).map(([k, names]) => [k, { names }])),
    };
}

/** A ListExtensions answer for MCP servers. */
export function mcpListJson(
    servers: McpServerFixture[],
    policy: { enabledMcpServers?: string[] | null; enabledMcpTools?: Record<string, string[]> | null } = {},
    extra: Json = {},
): Json {
    return { extensions: servers.map(mcpServerJson), mcpPolicy: mcpPolicyJson(policy.enabledMcpServers, policy.enabledMcpTools), ...extra };
}

/** A ListExtensions answer with tool discovery, one extension per result. */
export function mcpToolsJson(results: Record<string, McpServerToolsResult>): Json {
    return {
        extensions: Object.entries(results).map(([name, r]) => ({
            id: `mcp:${name}`, kind: MCP_KIND, name,
            mcp: {
                discoveryStatus: r.status,
                tools: r.tools.map(t => ({ name: t.name, ...(t.description ? { description: t.description } : {}), ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}) })),
                ...(r.error ? { discoveryError: r.error } : {}),
                ...(r.errorKind ? { discoveryErrorKind: r.errorKind } : {}),
                ...(r.serverName ? { serverName: r.serverName } : {}),
            },
        })),
    };
}

/** The policy fields an UpdateExtension request changes (`null` = no restriction). */
export function mcpPolicyPatch(req: Json): { enabledMcpServers?: string[] | null; enabledMcpTools?: Record<string, string[]> | null } {
    const paths = String(req.updateMask ?? '').split(',').filter(Boolean);
    const policy = req.extension?.mcpPolicy ?? {};
    const patch: { enabledMcpServers?: string[] | null; enabledMcpTools?: Record<string, string[]> | null } = {};
    if (paths.includes('mcpPolicy.enabledServers')) {
        patch.enabledMcpServers = policy.serversRestricted ? policy.enabledServers ?? [] : null;
    }
    if (paths.includes('mcpPolicy.enabledTools')) {
        patch.enabledMcpTools = policy.toolsRestricted
            ? Object.fromEntries(Object.entries(policy.enabledTools ?? {}).map(([k, v]) => [k, (v as { names?: string[] }).names ?? []]))
            : null;
    }
    return patch;
}

/** Client options whose fetch answers ExtensionService calls from `handlers`; other calls go to the global fetch. */
export function mcpRpcOptions(handlers: Partial<Record<'ListExtensions' | 'GetExtension' | 'UpdateExtension' | 'InstallExtension' | 'DeleteExtension' | 'CreateMcpAuthRequest', RpcHandler>>) {
    const routes = Object.fromEntries(Object.entries(handlers).map(([m, h]) => [`ExtensionService/${m}`, h!]));
    return { baseUrl: '', apiBasePath: '/api', fetch: rpcFetch(routes, (url, init) => globalThis.fetch(url, init)) };
}

/** A GetExtension answer for an MCP server (proto JSON); `mcp` adds detail fields (`args`, `envKeys`, `toolScope`, `rawJson`, ...). */
export function mcpDetailJson(name: string, description = '', mcp: Json = {}): Json {
    return { extension: { id: `mcp:${name}`, kind: MCP_KIND, name, ...(description ? { description } : {}), mcp } };
}

/**
 * A fake fetch for the MCP panel's ExtensionService calls. ListExtensions
 * with `discoverTools` answers `discover(repoId, reload?)`'s `{ servers }`
 * (tool results by server name); without it, `config(repoId, reload?)`'s
 * ListExtensions answer. GetExtension answers `detail(repoId, name)`. The
 * writes get the request JSON. Unset calls answer empty.
 */
export function mcpFetch(fakes: {
    discover?: (repoId: string, reload?: { forceReload: true }) => Json;
    config?: (repoId: string, reload?: { forceReload: true }) => Json;
    detail?: (repoId: string, name: string) => Json;
    update?: RpcHandler;
    install?: RpcHandler;
    remove?: RpcHandler;
    startAuth?: RpcHandler;
}, fallback?: (url: string, init?: RequestInit) => Promise<Response>) {
    const reload = (req: Json) => (req.refresh ? { forceReload: true as const } : undefined);
    return rpcFetch({
        'ExtensionService/ListExtensions': async req => (req.discoverTools
            ? mcpToolsJson((await fakes.discover?.(req.repoId, reload(req)))?.servers ?? {})
            : (await fakes.config?.(req.repoId, reload(req))) ?? {}),
        'ExtensionService/GetExtension': req => fakes.detail?.(req.repoId, String(req.id).replace(/^mcp:/, '')) ?? {},
        'ExtensionService/UpdateExtension': (req, url) => fakes.update?.(req, url) ?? {},
        'ExtensionService/InstallExtension': (req, url) => fakes.install?.(req, url) ?? {},
        'ExtensionService/DeleteExtension': (req, url) => fakes.remove?.(req, url) ?? {},
        'ExtensionService/CreateMcpAuthRequest': (req, url) => fakes.startAuth?.(req, url) ?? {},
    }, fallback);
}
