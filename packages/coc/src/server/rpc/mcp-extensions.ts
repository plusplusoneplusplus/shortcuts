/**
 * MCP servers on ExtensionService: maps routes/mcp-config-ops.ts (former REST
 * shapes) to Extension records of kind EXTENSION_KIND_MCP_SERVER.
 */

import { create, fromJson, type JsonValue, type MessageInitShape } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    ExtensionKind, ExtensionSchema, McpPolicySchema, type McpSourceSchema, type Extension, type GetExtensionRequest, type InstallExtensionRequest,
    type ListExtensionsRequest, type ListExtensionsResponseSchema, type McpMember, type McpPolicy, type UpdateExtensionRequest,
} from '@plusplusoneplusplus/coc-api';
import { APIError } from '../errors';
import type {
    McpConfigOps, McpConfigScope, McpMemberRef, McpServerPatch, McpToolScope, WorkspaceMcpServerEntry, WorkspaceMcpSourceSection, WorkspaceMcpMemberSection,
} from '../routes/mcp-config-ops';
import type { McpServerToolsResult } from '../routes/mcp-tools-discovery';

export const mcpExtensionId = (name: string) => `mcp:${name}`;

const TOOL_SCOPES: McpToolScope[] = ['all', 'readonly', 'allowlist'];
const DEFINITION_PATHS = ['description', 'enabled', 'mcp.args', 'mcp.env', 'mcp.tool_scope'];
const UPDATE_PATHS = [...DEFINITION_PATHS, 'mcp.source'];
const POLICY_PATHS = ['mcp_policy.enabled_servers', 'mcp_policy.enabled_tools'];

const member = (m: McpMemberRef | undefined): McpMember | undefined =>
    m ? { $typeName: 'coc.v1.McpMember', workspaceId: m.workspaceId, name: m.name ?? '' } : undefined;

/** One server row (list or source section) as an extension. */
export function mcpServerExtension(entry: WorkspaceMcpServerEntry, tools?: McpServerToolsResult): Extension {
    return create(ExtensionSchema, {
        id: mcpExtensionId(entry.name),
        kind: ExtensionKind.MCP_SERVER,
        name: entry.name,
        description: entry.description ?? '',
        installed: true,
        supported: true,
        enabled: entry.status !== undefined && entry.status !== 'off',
        source: entry.member ? (entry.member.name ?? entry.member.workspaceId) : entry.source ?? '',
        mcp: {
            transport: entry.type,
            command: entry.command ?? '',
            url: entry.url ?? '',
            source: entry.source ?? '',
            overriddenBy: entry.overriddenBy ?? '',
            effective: entry.effective !== false,
            status: entry.status ?? '',
            authStatus: entry.authStatus ?? '',
            authExpiresAt: BigInt(Math.floor(entry.authExpiresAt ?? 0)),
            member: member(entry.member),
            sharedWith: (entry.sharedWith ?? []).map(m => member(m)!),
            conflicts: (entry.conflicts ?? []).map(m => member(m)!),
            ...(tools ? {
                discoveryStatus: tools.status,
                tools: tools.tools.map(t => ({
                    name: t.name,
                    description: t.description ?? '',
                    inputSchema: t.inputSchema === undefined ? undefined : fromJson(ValueSchema, t.inputSchema as JsonValue),
                })),
                discoveryError: tools.error ?? '',
                discoveryErrorKind: tools.errorKind ?? '',
                serverName: tools.serverName ?? '',
            } : {}),
        },
    });
}

function policy(servers: string[] | null, tools: Record<string, string[]> | null): McpPolicy {
    return create(McpPolicySchema, {
        serversRestricted: servers !== null,
        enabledServers: servers ?? [],
        toolsRestricted: tools !== null,
        enabledTools: Object.fromEntries(Object.entries(tools ?? {}).map(([name, names]) => [name, { names }])),
    });
}

function source(scope: string, section: WorkspaceMcpSourceSection | WorkspaceMcpMemberSection): MessageInitShape<typeof McpSourceSchema> {
    const m = 'workspaceId' in section ? section : undefined;
    return {
        scope,
        configPath: section.configPath,
        fileExists: section.fileExists,
        success: section.success,
        error: section.error ?? '',
        servers: section.servers.map(s => mcpServerExtension(s)),
        member: m ? member(m) : undefined,
        stale: m?.stale ?? false,
        staleReason: m?.staleReason ?? '',
        disabledByMember: m?.disabledByMember ?? [],
    };
}

/** APIError (400/404/409/422) as Connect codes; 409 = `conflict`, 422 = a config file that must be fixed first. */
function connectError(error: unknown, conflictCode: Code): unknown {
    if (!(error instanceof APIError)) {return error;}
    const code = error.statusCode === 404 ? Code.NotFound : error.statusCode === 409 ? conflictCode
        : error.statusCode === 422 ? Code.FailedPrecondition : Code.InvalidArgument;
    return new ConnectError(error.message, code);
}

async function wrap<R>(fn: () => Promise<R>, conflictCode = Code.FailedPrecondition): Promise<R> {
    try {
        return await fn();
    } catch (error) {
        throw connectError(error, conflictCode);
    }
}

function needRepo(repoId: string): void {
    if (!repoId) {throw new ConnectError('repo_id is required for MCP servers', Code.InvalidArgument);}
}

export function createMcpExtensions(ops: McpConfigOps) {
    return {
        list(req: ListExtensionsRequest): Promise<MessageInitShape<typeof ListExtensionsResponseSchema>> {
            needRepo(req.repoId);
            return wrap(async () => {
                const [config, tools] = await Promise.all([
                    ops.config(req.repoId, req.refresh),
                    req.discoverTools ? ops.discoverTools(req.repoId, req.refresh) : Promise.resolve(undefined),
                ]);
                const sources: MessageInitShape<typeof McpSourceSchema>[] = [
                    source('global', config.sources.global),
                    source('workspace', config.sources.workspace),
                    ...(config.sources.members ?? []).map(m => source('member', m)),
                ];
                return {
                    extensions: config.availableServers.map(s => mcpServerExtension(s, tools?.[s.name])),
                    mcpPolicy: policy(config.enabledMcpServers, config.enabledMcpTools),
                    mcpSources: sources,
                    mcpMembersError: config.sources.membersError ?? '',
                };
            });
        },

        get(req: GetExtensionRequest, name: string): Promise<{ extension: Extension }> {
            needRepo(req.repoId);
            return wrap(async () => {
                const detail = await ops.detail(req.repoId, name);
                return {
                    extension: create(ExtensionSchema, {
                        id: mcpExtensionId(name),
                        kind: ExtensionKind.MCP_SERVER,
                        name,
                        description: detail.description,
                        installed: true,
                        supported: true,
                        mcp: {
                            args: detail.args,
                            envKeys: detail.envKeys,
                            toolScope: detail.toolScope,
                            source: detail.source,
                            member: member(detail.member),
                            rawJson: detail.rawJson as never,
                            transport: typeof detail.rawJson.type === 'string' ? detail.rawJson.type : '',
                            command: typeof detail.rawJson.command === 'string' ? detail.rawJson.command : '',
                            url: typeof detail.rawJson.url === 'string' ? detail.rawJson.url : '',
                        },
                    }),
                };
            });
        },

        install(req: InstallExtensionRequest): Promise<{ extension: Extension }> {
            needRepo(req.repoId);
            const x = req.extension;
            const mcp = x?.mcp;
            if (!x || !mcp) {throw new ConnectError('extension with mcp is required', Code.InvalidArgument);}
            const toolScope = TOOL_SCOPES.find(s => s === mcp.toolScope);
            if (mcp.toolScope && !toolScope) {throw new ConnectError(`tool_scope must be one of ${TOOL_SCOPES.join(', ')}`, Code.InvalidArgument);}
            return wrap(async () => {
                await ops.add(req.repoId, {
                    name: x.name.trim(),
                    type: mcp.transport as 'stdio',
                    command: mcp.command || undefined,
                    url: mcp.url || undefined,
                    args: mcp.args.length ? mcp.args : undefined,
                    env: Object.keys(mcp.env).length ? mcp.env : undefined,
                    description: x.description || undefined,
                    toolScope,
                    scope: (mcp.source || 'workspace') as McpConfigScope,
                });
                return { extension: create(ExtensionSchema, { id: mcpExtensionId(x.name.trim()), kind: ExtensionKind.MCP_SERVER, name: x.name.trim(), installed: true, supported: true, mcp: { source: mcp.source || 'workspace' } }) };
            }, Code.AlreadyExists);
        },

        /** An update with an id (definition) or without one (the repo's policy). */
        update(req: UpdateExtensionRequest, name: string | undefined): Promise<{ extension?: Extension }> {
            needRepo(req.repoId);
            const paths = req.updateMask?.paths ?? [];
            if (!paths.length) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const x = req.extension!;
            if (name === undefined) {
                const bad = paths.find(p => !POLICY_PATHS.includes(p));
                if (bad) {throw new ConnectError(`without an id only ${POLICY_PATHS.join(' and ')} can be set for MCP servers`, Code.InvalidArgument);}
                const p = x.mcpPolicy;
                return wrap(async () => {
                    const result = await ops.setPolicy(req.repoId, {
                        ...(paths.includes('mcp_policy.enabled_servers') ? { enabledMcpServers: p?.serversRestricted ? [...p.enabledServers] : null } : {}),
                        ...(paths.includes('mcp_policy.enabled_tools') ? {
                            enabledMcpTools: p?.toolsRestricted ? Object.fromEntries(Object.entries(p.enabledTools).map(([k, v]) => [k, [...v.names]])) : null,
                        } : {}),
                    });
                    return { extension: create(ExtensionSchema, { kind: ExtensionKind.MCP_SERVER, mcpPolicy: policy(result.enabledMcpServers, result.enabledMcpTools) }) };
                });
            }
            const bad = paths.find(p => !UPDATE_PATHS.includes(p));
            if (bad) {throw new ConnectError(`cannot update ${bad} of an MCP server`, Code.InvalidArgument);}
            const mcp = x.mcp;
            const patch: McpServerPatch = {};
            if (paths.includes('description')) {patch.description = x.description;}
            if (paths.includes('enabled')) {patch.enabled = x.enabled;}
            if (paths.includes('mcp.args')) {patch.args = [...(mcp?.args ?? [])];}
            if (paths.includes('mcp.env')) {patch.env = { ...(mcp?.env ?? {}) };}
            if (paths.includes('mcp.tool_scope')) {
                const scope = TOOL_SCOPES.find(s => s === mcp?.toolScope);
                if (!scope) {throw new ConnectError(`tool_scope must be one of ${TOOL_SCOPES.join(', ')}`, Code.InvalidArgument);}
                patch.toolScope = scope;
            }
            return wrap(async () => {
                if (Object.keys(patch).length) {await ops.update(req.repoId, name, patch);}
                if (paths.includes('mcp.source')) {await ops.migrate(req.repoId, name, (mcp?.source ?? '') as McpConfigScope);}
                return { extension: create(ExtensionSchema, { id: mcpExtensionId(name), kind: ExtensionKind.MCP_SERVER, name, installed: true, supported: true }) };
            });
        },

        delete(repoId: string, name: string): Promise<void> {
            needRepo(repoId);
            return wrap(() => ops.delete(repoId, name));
        },
    };
}

export type McpExtensions = ReturnType<typeof createMcpExtensions>;
