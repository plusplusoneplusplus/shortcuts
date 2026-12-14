/**
 * The old REST MCP config calls (`client.workspaces.*Mcp*` in coc-client)
 * over ExtensionService (EXTENSION_KIND_MCP_SERVER), keeping the REST
 * answers' shapes, so the dashboard's MCP panel moves onto the RPC without
 * changing its shapes. Browser-safe.
 */
import type { JsonObject } from '@bufbuild/protobuf';
import { toJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import type { Client } from '@connectrpc/connect';
import { ExtensionKind, type Extension, type ExtensionService, type McpMember, type McpPolicy, type McpSource } from './gen/coc/v1/extension_pb';

/** The REST shapes (coc-client contracts/workspaces.ts), kept structural so this file stays dependency-free. */
export interface McpMemberRecord {
    workspaceId: string;
    name?: string;
}

export interface McpServerRecord {
    name: string;
    type: string;
    url?: string;
    command?: string;
    source?: 'global' | 'workspace' | 'member';
    effective?: boolean;
    overriddenBy?: 'global' | 'workspace' | 'member';
    status?: 'ok' | 'auth' | 'off' | 'err' | 'unknown';
    authStatus?: 'authenticated' | 'expired' | 'required' | 'not-required' | 'unknown';
    authExpiresAt?: number;
    description?: string;
    member?: McpMemberRecord;
    sharedWith?: McpMemberRecord[];
    conflicts?: McpMemberRecord[];
}

export interface McpSourceRecord {
    configPath: string;
    fileExists: boolean;
    success: boolean;
    error?: string;
    servers: McpServerRecord[];
}

export interface McpMemberSourceRecord extends McpSourceRecord, McpMemberRecord {
    stale?: boolean;
    staleReason?: 'workspace-removed' | 'path-missing';
    disabledByMember: string[];
}

export interface McpConfigRecord {
    availableServers: McpServerRecord[];
    enabledMcpServers: string[] | null;
    sources: {
        global: McpSourceRecord;
        workspace: McpSourceRecord;
        members?: McpMemberSourceRecord[];
        membersError?: string;
    };
    enabledMcpTools: Record<string, string[]> | null;
}

export interface McpPolicyPatchRecord {
    enabledMcpServers?: string[] | null;
    enabledMcpTools?: Record<string, string[]> | null;
}

export interface McpToolsResultRecord {
    status: 'ok' | 'error';
    tools: { name: string; description?: string; inputSchema?: unknown }[];
    error?: string;
    errorKind?: 'auth' | 'connection' | 'disabled';
    serverName?: string;
}

export interface McpServerDetailRecord {
    description: string;
    envKeys: string[];
    args: string[];
    toolScope: 'all' | 'readonly' | 'allowlist';
    source: 'global' | 'workspace' | 'member';
    member?: McpMemberRecord;
    rawJson: Record<string, unknown>;
}

export interface McpServerCreateRecord {
    name: string;
    type: 'stdio' | 'http' | 'sse';
    command?: string;
    url?: string;
    args?: string[];
    env?: Record<string, string>;
    description?: string;
    toolScope?: 'all' | 'readonly' | 'allowlist';
    scope: 'global' | 'workspace';
}

export interface McpServerUpdateRecord {
    description?: string;
    args?: string[];
    env?: Record<string, string>;
    toolScope?: 'all' | 'readonly' | 'allowlist';
}

const MCP = [ExtensionKind.MCP_SERVER];
const id = (name: string) => `mcp:${name}`;
const opt = <T extends string>(value: string): T | undefined => (value ? value as T : undefined);

function member(m: McpMember | undefined): McpMemberRecord | undefined {
    return m ? { workspaceId: m.workspaceId, ...(m.name ? { name: m.name } : {}) } : undefined;
}

/** One MCP server extension as the REST row. */
export function mcpServerRecord(x: Extension): McpServerRecord {
    const m = x.mcp;
    const row: McpServerRecord = { name: x.name, type: m?.transport || 'stdio', effective: m?.effective ?? true };
    if (m?.url) {row.url = m.url;}
    if (m?.command) {row.command = m.command;}
    if (m?.source) {row.source = m.source as McpServerRecord['source'];}
    if (m?.overriddenBy) {row.overriddenBy = m.overriddenBy as McpServerRecord['overriddenBy'];}
    if (m?.status) {row.status = m.status as McpServerRecord['status'];}
    if (m?.authStatus) {row.authStatus = m.authStatus as McpServerRecord['authStatus'];}
    if (m?.authExpiresAt) {row.authExpiresAt = Number(m.authExpiresAt);}
    if (x.description) {row.description = x.description;}
    if (m?.member) {row.member = member(m.member);}
    if (m?.sharedWith.length) {row.sharedWith = m.sharedWith.map(s => member(s)!);}
    if (m?.conflicts.length) {row.conflicts = m.conflicts.map(s => member(s)!);}
    return row;
}

function section(s: McpSource | undefined): McpSourceRecord {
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

export function createMcpFacade(rpc: Client<typeof ExtensionService>) {
    return {
        async getConfig(workspaceId: string, options?: { forceReload?: boolean }): Promise<McpConfigRecord> {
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
                            ...(m.staleReason ? { staleReason: m.staleReason as McpMemberSourceRecord['staleReason'] } : {}),
                            disabledByMember: [...m.disabledByMember],
                        })),
                    } : {}),
                    ...(res.mcpMembersError ? { membersError: res.mcpMembersError } : {}),
                },
            };
        },

        /** Patch the policy: an omitted field is left alone, null clears it. */
        async updateConfig(workspaceId: string, patch: McpPolicyPatchRecord) {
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

        async discoverTools(workspaceId: string, options?: { forceReload?: boolean }): Promise<{ servers: Record<string, McpToolsResultRecord> }> {
            const res = await rpc.listExtensions({ kinds: MCP, repoId: workspaceId, refresh: !!options?.forceReload, discoverTools: true });
            const servers: Record<string, McpToolsResultRecord> = {};
            for (const x of res.extensions) {
                const m = x.mcp;
                if (!m?.discoveryStatus) {continue;}
                servers[x.name] = {
                    status: m.discoveryStatus as McpToolsResultRecord['status'],
                    tools: m.tools.map(t => ({
                        name: t.name,
                        ...(t.description ? { description: t.description } : {}),
                        ...(t.inputSchema ? { inputSchema: toJson(ValueSchema, t.inputSchema) } : {}),
                    })),
                    ...(m.discoveryError ? { error: m.discoveryError } : {}),
                    ...(m.discoveryErrorKind ? { errorKind: opt<'auth'>(m.discoveryErrorKind) } : {}),
                    ...(m.serverName ? { serverName: m.serverName } : {}),
                };
            }
            return { servers };
        },

        async detail(workspaceId: string, name: string): Promise<McpServerDetailRecord> {
            const x = (await rpc.getExtension({ id: id(name), repoId: workspaceId })).extension;
            const m = x?.mcp;
            return {
                description: x?.description ?? '',
                envKeys: [...(m?.envKeys ?? [])],
                args: [...(m?.args ?? [])],
                toolScope: (m?.toolScope || 'all') as McpServerDetailRecord['toolScope'],
                source: (m?.source || 'workspace') as McpServerDetailRecord['source'],
                ...(m?.member ? { member: member(m.member) } : {}),
                rawJson: (m?.rawJson ?? {}) as JsonObject,
            };
        },

        async add(workspaceId: string, req: McpServerCreateRecord): Promise<{ name: string; scope: string }> {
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

        async update(workspaceId: string, name: string, req: McpServerUpdateRecord): Promise<{ name: string; updated: boolean }> {
            const paths: string[] = [];
            if (req.description !== undefined) {paths.push('description');}
            if (req.args !== undefined) {paths.push('mcp.args');}
            if (req.env !== undefined) {paths.push('mcp.env');}
            if (req.toolScope !== undefined) {paths.push('mcp.tool_scope');}
            if (paths.length) {
                await rpc.updateExtension({
                    repoId: workspaceId,
                    updateMask: { paths },
                    extension: { id: id(name), description: req.description ?? '', mcp: { args: req.args ?? [], env: req.env ?? {}, toolScope: req.toolScope ?? '' } },
                });
            }
            return { name, updated: true };
        },

        async migrate(workspaceId: string, name: string, targetScope: 'global' | 'workspace'): Promise<{ name: string; scope: string }> {
            await rpc.updateExtension({ repoId: workspaceId, updateMask: { paths: ['mcp.source'] }, extension: { id: id(name), mcp: { source: targetScope } } });
            return { name, scope: targetScope };
        },

        async delete(workspaceId: string, name: string): Promise<{ name: string; deleted: boolean }> {
            await rpc.deleteExtension({ id: id(name), repoId: workspaceId });
            return { name, deleted: true };
        },
    };
}

export type McpFacade = ReturnType<typeof createMcpFacade>;
