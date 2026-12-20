/**
 * A repo's MCP servers: the effective list with status, the config files it
 * comes from, the repo's policy (servers and tools turned on), live tool
 * discovery and edits to the definitions. Shared by ExtensionService
 * (rpc/extension-service.ts) and nothing else: the REST routes are gone.
 * Results keep the former REST shapes; failures throw APIError.
 */

import type { MCPServerConfig } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { badRequest, conflict, notFound } from '../errors';
import { readRepoPreferences, writeRepoPreferences, validatePerRepoPreferences } from '../preferences-handler';
import {
    getServerDetail,
    updateServerConfig,
    deleteServerFromConfig,
    addServerToConfig,
    migrateServerScope,
    readAllDescriptions,
    readRawWorkspaceConfig,
    findServerSource,
    type McpServerDetail,
    type McpToolScope,
    type McpConfigScope,
} from './mcp-config-writer';
import { discoverWorkspaceMcpTools, type CreateMcpProbeClient, type McpServerToolsResult } from './mcp-tools-discovery';
import { resolveWorkspaceMcp, mcpConnectionFingerprint, type EffectiveMcpServer, type McpDefinitionSource, type McpMemberRef } from '../workspaces/workspace-mcp-resolver';
import { createCache } from '../cache/in-memory-cache';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { readMcpServerAuthInfo, type McpOAuthTokenStore, type McpServerAuthStatus } from '../mcp-oauth';
import { isTeamsMcpServer, teamsNativeAuthStatus } from '../messaging/teams-native-auth';

type WorkspaceMcpServerSource = McpDefinitionSource;

interface WorkspaceMcpServerEntry {
    name: string;
    type: string;
    url?: string;
    command?: string;
    source?: WorkspaceMcpServerSource;
    effective?: boolean;
    overriddenBy?: WorkspaceMcpServerSource;
    /** Defining member repo (`member` source only). */
    member?: McpMemberRef;
    /** Other members whose identical definition was folded into this server. */
    sharedWith?: McpMemberRef[];
    /** Members whose distinct same-name definition lost to `member` (first in group order). */
    conflicts?: McpMemberRef[];
    /** Derived server status (added to availableServers only). */
    status?: 'ok' | 'auth' | 'off' | 'err' | 'unknown';
    /** Auth state for remote servers (added to availableServers only). */
    authStatus?: McpServerAuthStatus;
    /** Token expiry (epoch seconds), when known (added to availableServers only). */
    authExpiresAt?: number;
    /** User-provided description from config file (added to availableServers only). */
    description?: string;
}

interface WorkspaceMcpSourceSection {
    configPath: string;
    fileExists: boolean;
    success: boolean;
    error?: string;
    servers: WorkspaceMcpServerEntry[];
}

interface WorkspaceMcpMemberSection extends WorkspaceMcpSourceSection, McpMemberRef {
    stale?: boolean;
    staleReason?: 'workspace-removed' | 'path-missing';
    /** Names the member's own settings disable, so the group does not inherit them. */
    disabledByMember: string[];
}

/** List-safe row: never env, headers, or args. */
function toMcpServerEntry(
    name: string,
    config: MCPServerConfig,
    source: WorkspaceMcpServerSource,
    overriddenBy?: WorkspaceMcpServerSource,
): WorkspaceMcpServerEntry {
    return {
        name,
        type: config.type ?? 'stdio',
        source,
        effective: !overriddenBy,
        ...('url' in config && config.url ? { url: config.url } : {}),
        ...('command' in config && config.command ? { command: config.command } : {}),
        ...(overriddenBy ? { overriddenBy } : {}),
    };
}

function toMcpSourceSection(
    config: { configPath?: string; fileExists?: boolean; success?: boolean; error?: string },
    servers: WorkspaceMcpServerEntry[],
): WorkspaceMcpSourceSection {
    return {
        configPath: config.configPath ?? '',
        fileExists: Boolean(config.fileExists),
        success: config.success !== false,
        ...(config.error ? { error: config.error } : {}),
        servers,
    };
}

interface ProbeObservation {
    sequence: number;
    status: 'ok' | 'auth' | 'err' | 'off';
}

const observations = createCache<ProbeObservation>({ namespace: 'mcp-connection-status', ttlMs: 30_000 });

function readMemberDescription(rootPath: string, name: string): string | undefined {
    const entry = (readRawWorkspaceConfig(rootPath).servers as Record<string, { description?: unknown }> | undefined)?.[name];
    return typeof entry?.description === 'string' ? entry.description : undefined;
}

async function buildMcpConfigResponse(
    store: ProcessStore,
    ws: WorkspaceInfo,
    forceReload: boolean,
    dataDir: string | undefined,
    copilot: boolean,
    tokenStore: McpOAuthTokenStore | undefined,
    observedStatus: (name: string, server: EffectiveMcpServer) => ProbeObservation['status'] | undefined,
) {
    const resolution = await resolveWorkspaceMcp({ store, dataDir, workspace: ws, forceReload });
    const effectiveSource = (name: string) => resolution.servers[name]?.source;

    const globalServers = Object.entries(resolution.global.mcpServers).map(([name, config]) => {
        const winner = effectiveSource(name);
        return toMcpServerEntry(name, config, 'global', winner !== 'global' ? winner : undefined);
    });
    const workspaceServers = Object.entries(resolution.workspace.mcpServers).map(([name, config]) =>
        toMcpServerEntry(name, config, 'workspace')
    );

    // Read descriptions from raw config files (not filtered/normalized by loader)
    const descriptions = readAllDescriptions(ws.rootPath);

    // Compute effective server list with status and description
    const enabledSet = ws.enabledMcpServers;
    const availableServers = Object.entries(resolution.servers).map(([name, server]) => {
        const { config } = server;
        const isEnabled = config.enabled !== false && (!enabledSet || enabledSet.includes(name));
        const type = config.type ?? 'stdio';
        const entry = toMcpServerEntry(name, config, server.source);
        if (server.member) {entry.member = { workspaceId: server.member.workspaceId, ...(server.member.name ? { name: server.member.name } : {}) };}
        if (server.sharedWith) {entry.sharedWith = server.sharedWith;}
        if (server.conflicts) {entry.conflicts = server.conflicts;}
        const url = 'url' in config ? config.url : undefined;
        const remote = type === 'http' || type === 'sse';
        const auth = dataDir && url && isTeamsMcpServer(name, config)
            ? { status: teamsNativeAuthStatus(dataDir, url) }
            : remote && !copilot
                ? tokenStore?.getAuthInfo(url, type, { name, headers: 'headers' in config ? config.headers : undefined })
                    ?? { status: 'unknown' as const }
                : readMcpServerAuthInfo(url, type);
        const observed = remote && isEnabled ? observedStatus(name, server) : undefined;
        entry.authStatus = auth.status;
        if (observed === 'auth') {entry.authStatus = 'required';}
        // A live connection does not reveal whether OAuth or anonymous access worked.
        if (observed === 'ok' && auth.status !== 'authenticated') {entry.authStatus = 'unknown';}
        if ('expiresAt' in auth && entry.authStatus === auth.status) {entry.authExpiresAt = auth.expiresAt;}
        entry.status = !isEnabled ? 'off' : observed
            ?? (entry.authStatus === 'required' || entry.authStatus === 'expired' ? 'auth'
                : entry.authStatus === 'unknown' ? 'unknown' : 'ok');
        const desc = server.member ? readMemberDescription(server.member.rootPath, name) : descriptions[name];
        if (desc) {entry.description = desc;}
        return entry;
    });

    const members: WorkspaceMcpMemberSection[] | undefined = resolution.isGroup
        ? resolution.members.map(member => {
            const servers = Object.entries(member.servers).map(([name, config]) => {
                const winner = resolution.servers[name];
                const wins = winner?.source === 'member'
                    && (winner.member?.workspaceId === member.workspaceId
                        || winner.sharedWith?.some(m => m.workspaceId === member.workspaceId));
                return toMcpServerEntry(name, config, 'member', wins ? undefined : (winner?.source ?? 'member'));
            });
            return {
                ...toMcpSourceSection(member, servers),
                workspaceId: member.workspaceId,
                ...(member.name ? { name: member.name } : {}),
                ...(member.stale ? { stale: true } : {}),
                ...(member.staleReason ? { staleReason: member.staleReason } : {}),
                disabledByMember: member.disabledByMember,
            };
        })
        : undefined;

    return {
        availableServers,
        enabledMcpServers: ws.enabledMcpServers ?? null,
        sources: {
            global: toMcpSourceSection(resolution.global, globalServers),
            workspace: toMcpSourceSection(resolution.workspace, workspaceServers),
            ...(members ? { members } : {}),
            ...(resolution.membersError ? { membersError: resolution.membersError } : {}),
        },
    };
}

/**
 * Repo-group servers defined by a member are owned by that member's repo:
 * detail reads its file, and definition edits are refused here so a group page
 * never writes an arbitrary member (or a same-named global entry).
 */
async function resolveMcpDefinitionOwner(
    store: ProcessStore,
    ws: WorkspaceInfo,
    serverName: string,
    dataDir: string | undefined,
): Promise<{ rootPath: string; member?: McpMemberRef }> {
    if (!isRepoGroupWorkspaceId(ws.id)) {return { rootPath: ws.rootPath };}
    const server = (await resolveWorkspaceMcp({ store, dataDir, workspace: ws })).servers[serverName];
    if (server?.source === 'member' && server.member) {
        const { rootPath, ...member } = server.member;
        return { rootPath, member };
    }
    return { rootPath: ws.rootPath };
}

function memberOwnedConflict(serverName: string, member: McpMemberRef) {
    return conflict(`MCP server "${serverName}" is defined by member repo "${member.name ?? member.workspaceId}"; edit it in that repo's settings`);
}

export type { WorkspaceMcpServerEntry, WorkspaceMcpSourceSection, WorkspaceMcpMemberSection, McpToolScope, McpConfigScope, McpMemberRef };

export interface McpServerInput {
    name: string;
    type: 'stdio' | 'http' | 'sse';
    command?: string;
    url?: string;
    args?: string[];
    env?: Record<string, string>;
    description?: string;
    toolScope?: McpToolScope;
    scope: McpConfigScope;
}

export interface McpServerPatch {
    description?: string;
    args?: string[];
    env?: Record<string, string>;
    toolScope?: McpToolScope;
    enabled?: boolean;
}

/** A partial policy patch: an omitted field is left alone, null clears it. */
export interface McpPolicyPatch {
    enabledMcpServers?: string[] | null;
    enabledMcpTools?: Record<string, string[]> | null;
}

export interface McpConfigOpsOptions {
    store: ProcessStore;
    dataDir?: string;
    createCopilotMcpClient?: CreateMcpProbeClient;
    mcpTokenStore?: McpOAuthTokenStore;
}

export type McpConfig = Awaited<ReturnType<typeof buildMcpConfigResponse>> & { enabledMcpTools: Record<string, string[]> | null };

export interface McpConfigOps {
    config(workspaceId: string, refresh?: boolean): Promise<McpConfig>;
    discoverTools(workspaceId: string, refresh?: boolean): Promise<Record<string, McpServerToolsResult>>;
    setPolicy(workspaceId: string, patch: McpPolicyPatch): Promise<{ enabledMcpServers: string[] | null; enabledMcpTools: Record<string, string[]> | null }>;
    detail(workspaceId: string, name: string): Promise<Omit<McpServerDetail, 'source'> & { source: McpConfigScope | 'member'; member?: McpMemberRef }>;
    add(workspaceId: string, input: McpServerInput): Promise<void>;
    update(workspaceId: string, name: string, patch: McpServerPatch): Promise<void>;
    migrate(workspaceId: string, name: string, scope: McpConfigScope): Promise<void>;
    delete(workspaceId: string, name: string): Promise<void>;
}

let nextOpsScope = 0;

export function createMcpConfigOps(options: McpConfigOpsOptions): McpConfigOps {
    const { store, dataDir } = options;
    // Never share credential evidence between hosts or different definitions of a server.
    const scope = ++nextOpsScope;
    const probeKey = (workspaceId: string, name: string, server: EffectiveMcpServer) =>
        JSON.stringify([scope, workspaceId, name, server.executionRoot, mcpConnectionFingerprint(server.config)]);
    let probeSequence = 0;

    const workspace = async (id: string): Promise<WorkspaceInfo> => {
        if (!id) {throw badRequest('repo_id is required');}
        const ws = (await store.getWorkspaces()).find(w => w.id === id);
        if (!ws) {throw notFound('Workspace');}
        return ws;
    };
    const tools = (id: string) => dataDir ? readRepoPreferences(dataDir, id).enabledMcpTools ?? null : null;
    const ownedHere = async (ws: WorkspaceInfo, name: string) => {
        const owner = await resolveMcpDefinitionOwner(store, ws, name, dataDir);
        if (owner.member) {throw memberOwnedConflict(name, owner.member);}
    };

    return {
        async config(workspaceId, refresh = false) {
            const ws = await workspace(workspaceId);
            const config = await buildMcpConfigResponse(store, ws, refresh, dataDir, !!options.createCopilotMcpClient, options.mcpTokenStore,
                (name, server) => observations.get(probeKey(ws.id, name, server))?.status);
            return { ...config, enabledMcpTools: tools(ws.id) };
        },

        async discoverTools(workspaceId, refresh = false) {
            const ws = await workspace(workspaceId);
            const sequence = ++probeSequence;
            const resolution = await resolveWorkspaceMcp({ store, dataDir, workspace: ws, forceReload: refresh });
            const servers = await discoverWorkspaceMcpTools(resolution.servers, ws.enabledMcpServers, {
                dataDir, createCopilotClient: options.createCopilotMcpClient,
            });
            for (const [name, result] of Object.entries(servers)) {
                const server = resolution.servers[name];
                if (server.config.type === 'http' || server.config.type === 'sse') {
                    const key = probeKey(ws.id, name, server);
                    if ((observations.get(key)?.sequence ?? 0) > sequence) {continue;}
                    const status = result.status === 'ok' ? 'ok' : result.errorKind === 'auth' ? 'auth'
                        : result.errorKind === 'disabled' ? 'off' : 'err';
                    observations.set(key, { sequence, status }, { workspaceId: ws.id });
                }
            }
            return servers;
        },

        async setPolicy(workspaceId, patch) {
            const ws = await workspace(workspaceId);
            const hasServers = Object.prototype.hasOwnProperty.call(patch, 'enabledMcpServers');
            const hasTools = Object.prototype.hasOwnProperty.call(patch, 'enabledMcpTools');
            if (!hasServers && !hasTools) {throw badRequest('nothing to update');}
            let updated = ws;
            if (hasServers) {
                const next = await store.updateWorkspace(ws.id, { enabledMcpServers: patch.enabledMcpServers ?? null });
                if (!next) {throw notFound('Workspace');}
                updated = next;
            }
            if (hasTools) {
                if (!dataDir) {throw badRequest('dataDir is required to save enabledMcpTools');}
                const existing = readRepoPreferences(dataDir, ws.id);
                const merged = validatePerRepoPreferences({ ...existing, enabledMcpTools: patch.enabledMcpTools ?? undefined });
                writeRepoPreferences(dataDir, ws.id, merged);
            }
            return { enabledMcpServers: updated.enabledMcpServers ?? null, enabledMcpTools: tools(ws.id) };
        },

        async detail(workspaceId, name) {
            const ws = await workspace(workspaceId);
            const owner = await resolveMcpDefinitionOwner(store, ws, name, dataDir);
            const detail = getServerDetail(name, owner.rootPath);
            if (!detail) {throw notFound('MCP server');}
            return owner.member ? { ...detail, source: 'member', member: owner.member } : detail;
        },

        async add(workspaceId, input) {
            const ws = await workspace(workspaceId);
            if (!input.name.trim()) {throw badRequest('name is required');}
            if (!['stdio', 'http', 'sse'].includes(input.type)) {throw badRequest('transport must be "stdio", "http", or "sse"');}
            if (!['global', 'workspace'].includes(input.scope)) {throw badRequest('source must be "global" or "workspace"');}
            if (input.type === 'stdio' && !input.command?.trim()) {throw badRequest('command is required for stdio transport');}
            if (input.type !== 'stdio' && !input.url?.trim()) {throw badRequest('url is required for http/sse transport');}
            const existing = findServerSource(input.name, ws.rootPath);
            if (existing) {throw conflict(`Server "${input.name}" already exists in ${existing.source} config`);}
            await addServerToConfig(ws.rootPath, input);
        },

        async update(workspaceId, name, patch) {
            const ws = await workspace(workspaceId);
            await ownedHere(ws, name);
            if (!await updateServerConfig(name, ws.rootPath, patch)) {throw notFound('MCP server');}
        },

        async migrate(workspaceId, name, target) {
            if (!['global', 'workspace'].includes(target)) {throw badRequest('source must be "global" or "workspace"');}
            const ws = await workspace(workspaceId);
            await ownedHere(ws, name);
            if (!await migrateServerScope(name, ws.rootPath, target)) {throw notFound('MCP server');}
        },

        async delete(workspaceId, name) {
            const ws = await workspace(workspaceId);
            await ownedHere(ws, name);
            if (!await deleteServerFromConfig(name, ws.rootPath)) {throw notFound('MCP server');}
        },
    };
}
