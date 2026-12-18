/**
 * A repo's MCP servers on ExtensionService (EXTENSION_KIND_MCP_SERVER), and
 * the panel's row models built from its answers.
 *
 * Calls go to the server behind the client the caller holds, so a remote
 * clone's MCP config is read and written on the server that owns the repo.
 */

import { toJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { ExtensionKind, ExtensionService, type Extension, type ListExtensionsResponse, type McpMember, type McpPolicy, type McpSource } from '@plusplusoneplusplus/coc-api';
import type { McpServerToolsResult } from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from '../../api/coc-client';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';
import type { McpMemberRef, McpMemberSourceSection, McpServerEntry, McpServerSourceSection, McpServerSources } from './mcp-server-list-model';

export const MCP_KINDS = [ExtensionKind.MCP_SERVER];

/** The extension id of the MCP server named `name`. */
export const mcpExtensionId = (name: string) => `mcp:${name}`;

/** ExtensionService on the server behind `client`. */
export function mcpExtensions(client: Pick<CocClient, 'options'>) {
    return createRpcClient(ExtensionService, rpcTargetOf(client));
}

/** The enabled-server list and tool allow-list; `null` means no restriction. */
export interface McpPolicyLists {
    enabledMcpServers: string[] | null;
    enabledMcpTools: Record<string, string[]> | null;
}

export function mcpPolicyLists(p: McpPolicy | undefined): McpPolicyLists {
    return {
        enabledMcpServers: p?.serversRestricted ? [...p.enabledServers] : null,
        enabledMcpTools: p?.toolsRestricted ? Object.fromEntries(Object.entries(p.enabledTools).map(([k, v]) => [k, [...v.names]])) : null,
    };
}

function memberRef(m: McpMember): McpMemberRef {
    return { workspaceId: m.workspaceId, ...(m.name ? { name: m.name } : {}) };
}

/** One MCP server extension as a panel row. */
export function mcpServerEntry(x: Extension): McpServerEntry {
    const m = x.mcp;
    const row: McpServerEntry = { name: x.name, type: m?.transport || 'stdio', effective: m?.effective ?? true };
    if (m?.url) {row.url = m.url;}
    if (m?.command) {row.command = m.command;}
    if (m?.source) {row.source = m.source as McpServerEntry['source'];}
    if (m?.overriddenBy) {row.overriddenBy = m.overriddenBy as McpServerEntry['overriddenBy'];}
    if (m?.status) {row.status = m.status as McpServerEntry['status'];}
    if (m?.authStatus) {row.authStatus = m.authStatus as McpServerEntry['authStatus'];}
    if (m?.authExpiresAt) {row.authExpiresAt = Number(m.authExpiresAt);}
    if (x.description) {row.description = x.description;}
    if (m?.member) {row.member = memberRef(m.member);}
    if (m?.sharedWith.length) {row.sharedWith = m.sharedWith.map(memberRef);}
    if (m?.conflicts.length) {row.conflicts = m.conflicts.map(memberRef);}
    return row;
}

function sourceSection(s: McpSource | undefined): McpServerSourceSection {
    return {
        configPath: s?.configPath ?? '',
        fileExists: s?.fileExists ?? false,
        success: s?.success ?? true,
        ...(s?.error ? { error: s.error } : {}),
        servers: (s?.servers ?? []).map(mcpServerEntry),
    };
}

/** The config files a ListExtensions answer read, by scope. */
export function mcpServerSources(res: ListExtensionsResponse): McpServerSources {
    const members: McpMemberSourceSection[] = res.mcpSources.filter(s => s.scope === 'member').map(s => ({
        ...sourceSection(s),
        workspaceId: s.member?.workspaceId ?? '',
        ...(s.member?.name ? { name: s.member.name } : {}),
        ...(s.stale ? { stale: true } : {}),
        ...(s.staleReason ? { staleReason: s.staleReason as McpMemberSourceSection['staleReason'] } : {}),
        disabledByMember: [...s.disabledByMember],
    }));
    return {
        global: sourceSection(res.mcpSources.find(s => s.scope === 'global')),
        workspace: sourceSection(res.mcpSources.find(s => s.scope === 'workspace')),
        ...(members.length ? { members } : {}),
        ...(res.mcpMembersError ? { membersError: res.mcpMembersError } : {}),
    };
}

/** Tool discovery results by server name, from a ListExtensions answer with `discoverTools`. */
export function mcpDiscovery(res: ListExtensionsResponse): Record<string, McpServerToolsResult> {
    const servers: Record<string, McpServerToolsResult> = {};
    for (const x of res.extensions) {
        const m = x.mcp;
        if (!m?.discoveryStatus) {continue;}
        servers[x.name] = {
            status: m.discoveryStatus as McpServerToolsResult['status'],
            tools: m.tools.map(t => ({
                name: t.name,
                ...(t.description ? { description: t.description } : {}),
                ...(t.inputSchema ? { inputSchema: toJson(ValueSchema, t.inputSchema) } : {}),
            })),
            ...(m.discoveryError ? { error: m.discoveryError } : {}),
            ...(m.discoveryErrorKind ? { errorKind: m.discoveryErrorKind as McpServerToolsResult['errorKind'] } : {}),
            ...(m.serverName ? { serverName: m.serverName } : {}),
        };
    }
    return servers;
}
