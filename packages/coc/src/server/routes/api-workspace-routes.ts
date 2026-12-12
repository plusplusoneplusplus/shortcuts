/**
 * Workspace CRUD, discovery, git-info (single + batch), MCP config, and skills config.
 * Extracted from `api-handler.ts` to keep each route module focused on one domain.
 */

import * as url from 'url';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import type { MCPServerConfig } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { BranchService, detectRemoteUrl, computeWorkspaceId } from '@plusplusoneplusplus/forge';
import { resolvePathForHostFilesystem } from '@plusplusoneplusplus/coc-core/platform';
import type { Route } from '../types';
import { sendJSON } from '../core/api-handler';
import { setStaticConfigCacheHeaders } from '../shared/router';
import { handleAPIError, missingFields, notFound, badRequest, conflict } from '../errors';
import { gitCache } from '../git/git-cache';
import { gitInfoCache, type GitInfoResult } from '../git/git-info-cache';
import { resolveWorkspaceOrFail, parseBodyOrReject } from '../shared/handler-utils';
import type { ApiRouteContext } from './api-shared';
import {
    readApprovalRequiredLlmTools,
    toApprovalPreferences,
    readEffectiveDisabledLlmTools,
    readRepoPreferences,
    writeRepoPreferences,
    validatePerRepoPreferences,
} from '../preferences-handler';
import { getEffectiveDefaultDisabledTools, getEffectiveLlmToolRegistry, isLlmToolApprovalGateable, type LlmToolMeta } from '../llm-tools/llm-tool-registry';
import { withToolParameterMetadata } from '../llm-tools/llm-tool-parameter-schemas';
import { DEFAULT_CONFIG } from '../../config';
import { detectEnDevEligibility } from '../endev/endev-detector';
import { resolveHostCopyPath } from '../host-copy-path';
import { disposeLanguageServersForWorkspace } from '../language-servers/active';
import { detectWslWorkspace } from '../wsl-workspace';
import { isNativeWslEnvironment } from '../endev/endev-detector';
import { skillCache } from '../skills/skill-handler';
import {
    getServerDetail,
    updateServerConfig,
    deleteServerFromConfig,
    addServerToConfig,
    migrateServerScope,
    readAllDescriptions,
    readRawWorkspaceConfig,
    findServerSource,
    type McpToolScope,
    type McpConfigScope,
} from './mcp-config-writer';
import { testMcpConnection } from './mcp-connection-tester';
import { discoverWorkspaceMcpTools } from './mcp-tools-discovery';
import { resolveWorkspaceMcp, mcpConnectionFingerprint, type EffectiveMcpServer, type McpDefinitionSource, type McpMemberRef } from '../workspaces/workspace-mcp-resolver';
import { createCache } from '../cache/in-memory-cache';
import { isRepoGroupWorkspaceId, projectAppearance, readRepoGroup } from '../workspaces/repo-group-workspace';
import { readMcpServerAuthInfo, type McpOAuthTokenStore, type McpServerAuthStatus } from '../mcp-oauth';
import { getServerLogger } from '../logging/server-logger';
import { isTeamsMcpServer, teamsNativeAuthStatus } from '../messaging/teams-native-auth';

// Lazy singleton service
let _branchService: BranchService | undefined;
function getBranchService(): BranchService {
    if (!_branchService) { _branchService = new BranchService(); }
    return _branchService;
}

function hasGitDirectory(rootPath: string): boolean {
    try {
        return fs.existsSync(resolvePathForHostFilesystem(rootPath, '.git'));
    } catch {
        return false;
    }
}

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
let nextProbeScope = 0;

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
        if (server.member) entry.member = { workspaceId: server.member.workspaceId, ...(server.member.name ? { name: server.member.name } : {}) };
        if (server.sharedWith) entry.sharedWith = server.sharedWith;
        if (server.conflicts) entry.conflicts = server.conflicts;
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
        if (observed === 'auth') entry.authStatus = 'required';
        // A live connection does not reveal whether OAuth or anonymous access worked.
        if (observed === 'ok' && auth.status !== 'authenticated') entry.authStatus = 'unknown';
        if ('expiresAt' in auth && entry.authStatus === auth.status) entry.authExpiresAt = auth.expiresAt;
        entry.status = !isEnabled ? 'off' : observed
            ?? (entry.authStatus === 'required' || entry.authStatus === 'expired' ? 'auth'
                : entry.authStatus === 'unknown' ? 'unknown' : 'ok');
        const desc = server.member ? readMemberDescription(server.member.rootPath, name) : descriptions[name];
        if (desc) entry.description = desc;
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
    if (!isRepoGroupWorkspaceId(ws.id)) return { rootPath: ws.rootPath };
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

/**
 * Fetch git-info for a single workspace by ID.
 * Used by both the HTTP handler and the GitInfoCacheService background refresh.
 */
async function fetchOneGitInfo(workspaceId: string, store: ProcessStore) {
    const workspaces = await store.getWorkspaces();
    const ws = workspaces.find(w => w.id === workspaceId);
    if (!ws) {
        throw new Error(`Workspace ${workspaceId} not found`);
    }

    const remoteUrl = ws.remoteUrl || null;
    const recordedGitRepo = (ws as WorkspaceInfo & { isGitRepo?: boolean }).isGitRepo;
    if (recordedGitRepo === false || (recordedGitRepo !== true && !hasGitDirectory(ws.rootPath))) {
        return {
            data: { branch: null, dirty: false, isGitRepo: false, remoteUrl } satisfies GitInfoResult,
            gitProcessCount: 0,
            gitDurationMs: 0,
        };
    }

    const startedAt = Date.now();
    const status = await getBranchService().getRepositoryStatus(ws.rootPath);
    const gitDurationMs = Date.now() - startedAt;
    if (!status) {
        return {
            data: { branch: null, dirty: false, isGitRepo: false, remoteUrl } satisfies GitInfoResult,
            gitProcessCount: 1,
            gitDurationMs,
            error: true,
        };
    }

    return {
        data: {
            branch: status.branch,
            dirty: status.dirty,
            ahead: status.ahead,
            behind: status.behind,
            upstream: status.trackingBranch ?? null,
            detached: status.isDetached,
            isGitRepo: true,
            remoteUrl,
        } satisfies GitInfoResult,
        gitProcessCount: 1,
        gitDurationMs,
    };
}


export function registerApiWorkspaceRoutes(ctx: Omit<ApiRouteContext, 'gitOpsStore'>): void {
    const { routes, store } = ctx;
    // Never share credential evidence between hosts or different definitions of a server.
    const scope = ++nextProbeScope;
    const probeKey = (workspaceId: string, name: string, server: EffectiveMcpServer) =>
        JSON.stringify([scope, workspaceId, name, server.executionRoot, mcpConnectionFingerprint(server.config)]);
    let probeSequence = 0;

    // Start the git-info cache background refresh for this server instance.
    // Only workspaces a dashboard client currently has open are proactively
    // refreshed; everything else is served lazily on demand.
    gitInfoCache.start(
        (wsId) => fetchOneGitInfo(wsId, store),
        () => ctx.activeWorkspaceTracker?.getSnapshot().activeWorkspaceIds ?? [],
    );

    // POST /api/workspaces — Register a workspace
    routes.push({
        method: 'POST',
        pattern: '/api/workspaces',
        handler: async (req, res) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if (!body.name || !body.rootPath) {
                return handleAPIError(res, missingFields(['name', 'rootPath']));
            }

            let remoteUrl: string | undefined = body.remoteUrl;
            if (!remoteUrl) {
                remoteUrl = await detectRemoteUrl(body.rootPath);
            }

            // Workspace identity is server-authoritative for the UI registration
            // paths (Add Repo / Add Folder / Clone), which no longer author ids:
            // when no id is supplied the server derives a machine-scoped id from
            // this machine's raw OS hostname + root path, so two machines
            // registering the same absolute path produce distinct ids and never
            // collide in the remote view. An explicitly supplied id is honored
            // as-is — virtual/system workspaces (My Work, My Life, Global) keep
            // their fixed, machine-independent ids, and explicit callers (data
            // import, fixtures) keep theirs.
            const providedId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined;
            const id = providedId ?? computeWorkspaceId(os.hostname(), body.rootPath);

            const workspace: WorkspaceInfo = {
                id,
                name: body.name,
                rootPath: body.rootPath,
                color: body.color,
                remoteUrl,
            };

            await store.registerWorkspace(workspace);
            ctx.getWsServer?.()?.broadcastProcessEvent({
                type: 'workspace-topology-changed',
                action: 'added',
                workspaceId: workspace.id,
                timestamp: Date.now(),
            });
            sendJSON(res, 201, workspace);
        },
    });

    // GET /api/workspaces — List all workspaces
    routes.push({
        method: 'GET',
        pattern: '/api/workspaces',
        handler: async (_req, res) => {
            const workspaces = await store.getWorkspaces();
            // `copyPath` is the host-reachable form of `rootPath` — identical to it
            // everywhere except a native-WSL server, where it becomes the Windows
            // UNC path so the dashboard's "Copy path" pastes into Windows apps.
            // `wsl` marks checkouts living inside WSL so the repo dropdown can
            // tell a WSL clone apart from a native clone of the same remote.
            const wslEnv = {
                isNativeWsl: isNativeWslEnvironment(),
                wslDistro: process.env.WSL_DISTRO_NAME,
            };
            const enriched = workspaces.map(ws => {
                const wsl = detectWslWorkspace(ws.rootPath, wslEnv);
                // Projects (repo groups) carry their icon, color and archive state from group.json.
                const group = ctx.dataDir && isRepoGroupWorkspaceId(ws.id) ? readRepoGroup(ctx.dataDir, ws.id) : undefined;
                return {
                    ...ws,
                    ...(group ? projectAppearance(group) : {}),
                    isGitRepo: hasGitDirectory(ws.rootPath),
                    copyPath: resolveHostCopyPath(ws.rootPath),
                    ...(wsl ? { wsl } : {}),
                };
            });
            sendJSON(res, 200, { workspaces: enriched });
        },
    });

    // GET /api/workspaces/discover?path=<dir> — Scan a directory for git repos not yet registered
    routes.push({
        method: 'GET',
        pattern: '/api/workspaces/discover',
        handler: async (req, res) => {
            const parsed = url.parse(req.url || '', true);
            const dirPath = parsed.query['path'] as string | undefined;

            if (!dirPath) {
                return handleAPIError(res, badRequest('path query parameter is required'));
            }

            const resolvedPath = path.resolve(dirPath);

            if (!fs.existsSync(resolvedPath)) {
                return handleAPIError(res, badRequest('path does not exist'));
            }

            let stat: fs.Stats;
            try {
                stat = fs.statSync(resolvedPath);
            } catch {
                return handleAPIError(res, badRequest('path is not accessible'));
            }

            if (!stat.isDirectory()) {
                return handleAPIError(res, badRequest('path is not a directory'));
            }

            let entries: fs.Dirent[];
            try {
                entries = fs.readdirSync(resolvedPath, { withFileTypes: true });
            } catch {
                return handleAPIError(res, badRequest('unable to read directory'));
            }

            const existingWorkspaces = await store.getWorkspaces();
            const registeredPaths = new Set(
                existingWorkspaces.map(ws => path.resolve(ws.rootPath))
            );

            const repos: Array<{ path: string; name: string }> = [];

            // Check if the scanned directory itself is a git repo
            if (fs.existsSync(path.join(resolvedPath, '.git'))) {
                if (!registeredPaths.has(resolvedPath)) {
                    repos.push({ path: resolvedPath, name: path.basename(resolvedPath) });
                }
            }

            // Scan direct child directories for git repos
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const childPath = path.join(resolvedPath, entry.name);
                if (!fs.existsSync(path.join(childPath, '.git'))) continue;
                if (registeredPaths.has(path.resolve(childPath))) continue;
                repos.push({ path: childPath, name: path.basename(childPath) });
            }

            sendJSON(res, 200, { repos });
        },
    });

    // DELETE /api/workspaces/:id — Remove a workspace
    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/workspaces\/([^/]+)$/,
        handler: async (_req, res, match) => {
            const id = decodeURIComponent(match![1]);
            const removed = await store.removeWorkspace(id);
            if (!removed) {
                return handleAPIError(res, notFound('Workspace'));
            }
            // Language servers are child processes rooted in the workspace
            // directory; a removed workspace must not leave one running.
            await disposeLanguageServersForWorkspace(id);
            // Unfinished mirror work owned by the removed workspace ends; other owners are untouched.
            ctx.getSentinelMirror?.()?.workspaceRemoved(id);
            ctx.getWsServer?.()?.broadcastProcessEvent({
                type: 'workspace-topology-changed',
                action: 'removed',
                workspaceId: id,
                timestamp: Date.now(),
            });
            res.writeHead(204);
            res.end();
        },
    });

    // PATCH /api/workspaces/:id — Update workspace fields
    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/workspaces\/([^/]+)$/,
        handler: async (req, res, match) => {
            const id = decodeURIComponent(match![1]);
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            const updates: Partial<Omit<WorkspaceInfo, 'id'>> = {};
            if (body.name !== undefined) { updates.name = body.name; }
            if (body.color !== undefined) { updates.color = body.color; }
            if (body.rootPath !== undefined) { updates.rootPath = body.rootPath; }
            if (body.remoteUrl !== undefined) { updates.remoteUrl = body.remoteUrl; }
            if (body.description !== undefined) { updates.description = body.description; }

            const updated = await store.updateWorkspace(id, updates);
            if (!updated) {
                return handleAPIError(res, notFound('Workspace'));
            }
            gitInfoCache.invalidate(id);
            ctx.getWsServer?.()?.broadcastProcessEvent({
                type: 'workspace-topology-changed',
                action: 'updated',
                workspaceId: id,
                timestamp: Date.now(),
            });
            sendJSON(res, 200, { workspace: updated });
        },
    });

    // GET /api/workspaces/:id/git-info — Git branch and status
    // Routed through gitInfoCache to avoid blocking the request on a live
    // `git status`+`git rev-list` subprocess pair on every repo switch.
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git-info$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const refresh = url.parse(req.url || '/', true).query.refresh === 'true';
            try {
                const data = await gitInfoCache.getOrFetch(ws.id, refresh);
                sendJSON(res, 200, data);
            } catch {
                sendJSON(res, 503, { error: 'Could not read Git status.' });
            }
        },
    });

    // POST /api/git-info/batch — Fetch git-info for multiple workspaces in one round-trip
    routes.push({
        method: 'POST',
        pattern: '/api/git-info/batch',
        handler: async (req, res) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            const { workspaceIds } = body;
            if (!Array.isArray(workspaceIds)) {
                return handleAPIError(res, missingFields(['workspaceIds']));
            }

            const workspaces = await store.getWorkspaces();
            const knownIds = new Set(workspaces.map(w => w.id));

            const CONCURRENCY = 4;
            const results: Record<string, any> = {};
            const outcomes: Record<string, number> = {};
            let liveFetches = 0;
            let cacheHits = 0;
            let gitProcessCount = 0;
            let gitDurationMs = 0;
            for (let i = 0; i < workspaceIds.length; i += CONCURRENCY) {
                const batch = workspaceIds.slice(i, i + CONCURRENCY);
                await Promise.all(batch.map(async (wsId: string) => {
                    if (!knownIds.has(wsId)) { results[wsId] = null; return; }
                    try {
                        const read = await gitInfoCache.getOrFetchWithOutcome(wsId, body.refresh === true);
                        results[wsId] = read.data;
                        outcomes[read.outcome] = (outcomes[read.outcome] ?? 0) + 1;
                        if (read.outcome === 'hit' || read.outcome === 'inflight' || read.outcome === 'error-retry') cacheHits++;
                        if (read.gitProcessCount > 0) liveFetches++;
                        gitProcessCount += read.gitProcessCount;
                        gitDurationMs += read.gitDurationMs;
                    } catch {
                        results[wsId] = null;
                    }
                }));
            }

            const allowedTriggers = new Set(['initial-topology-load', 'remote-topology-load', 'topology-change', 'manual-refresh', 'reconnect']);
            const trigger = typeof body.trigger === 'string' && allowedTriggers.has(body.trigger)
                ? body.trigger
                : 'unspecified';
            if (liveFetches > 0 || (outcomes['error-retry'] ?? 0) > 0 || Math.random() < 0.1) {
                getServerLogger().debug({
                    requestedWorkspaces: workspaceIds.length,
                    liveFetches,
                    cacheHits,
                    gitProcessCount,
                    gitDurationMs,
                    outcomes,
                    trigger,
                    scope: 'local-server',
                }, 'Git-info batch summary');
            }

            sendJSON(res, 200, { results });
        },
    });

    // GET /api/workspaces/:id/mcp-config — Get available MCP servers and workspace-enabled list
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const parsed = url.parse(req.url || '/', true);
            const forceReload = parsed.query.forceReload === 'true' || parsed.query.refresh === 'true';
            // Surface the per-repo enabled-tools allow-list so the UI can render
            // and round-trip per-tool toggles (AC-03 allow-list semantics).
            const enabledMcpTools = ctx.dataDir
                ? readRepoPreferences(ctx.dataDir, ws.id).enabledMcpTools ?? null
                : null;
            sendJSON(res, 200, { ...(await buildMcpConfigResponse(store, ws, forceReload, ctx.dataDir,
                !!ctx.createCopilotMcpClient, ctx.mcpTokenStore, (name, server) => observations.get(probeKey(ws.id, name, server))?.status)), enabledMcpTools });
        },
    });

    // GET /api/workspaces/:id/mcp-config/tools — Live-discover tools for all enabled MCP servers
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/tools$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const parsed = url.parse(req.url || '/', true);
            const forceReload = parsed.query.forceReload === 'true' || parsed.query.refresh === 'true';
            const sequence = ++probeSequence;
            const resolution = await resolveWorkspaceMcp({ store, dataDir: ctx.dataDir, workspace: ws, forceReload });
            const servers = await discoverWorkspaceMcpTools(resolution.servers, ws.enabledMcpServers, {
                dataDir: ctx.dataDir, createCopilotClient: ctx.createCopilotMcpClient,
            });
            for (const [name, result] of Object.entries(servers)) {
                const server = resolution.servers[name];
                if (server.config.type === 'http' || server.config.type === 'sse') {
                    const key = probeKey(ws.id, name, server);
                    if ((observations.get(key)?.sequence ?? 0) > sequence) continue;
                    const status = result.status === 'ok' ? 'ok' : result.errorKind === 'auth' ? 'auth'
                        : result.errorKind === 'disabled' ? 'off' : 'err';
                    observations.set(key, { sequence, status }, { workspaceId: ws.id });
                }
            }
            sendJSON(res, 200, { servers });
        },
    });

    // GET /api/workspaces/:id/endev/status — Detect or read cached EnDev xDPU eligibility
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/endev\/status$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            if (!ctx.dataDir) {
                return handleAPIError(res, badRequest('dataDir is required for EnDev detection'));
            }
            const parsed = url.parse(req.url || '/', true);
            const forceRefresh = parsed.query.forceRefresh === 'true' || parsed.query.refresh === 'true';
            const status = await detectEnDevEligibility(ctx.dataDir, ws, { forceRefresh });
            if (forceRefresh) {
                skillCache.delete(ws.id);
            }
            sendJSON(res, 200, status);
        },
    });

    // POST /api/workspaces/:id/endev/revalidate — Force EnDev xDPU eligibility revalidation
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/endev\/revalidate$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            if (!ctx.dataDir) {
                return handleAPIError(res, badRequest('dataDir is required for EnDev detection'));
            }
            const status = await detectEnDevEligibility(ctx.dataDir, ws, { forceRefresh: true });
            skillCache.delete(ws.id);
            sendJSON(res, 200, status);
        },
    });

    // PUT /api/workspaces/:id/mcp-config — Patch the workspace MCP policy.
    //
    // The two policy fields have separate persistence owners (the workspace
    // record vs. the per-repo preference file), so each is patched
    // INDEPENDENTLY by property presence: an omitted field is left untouched,
    // an explicit `null` clears it. A tools-only caller therefore never has to
    // send a server-list snapshot — sending a stale one is exactly how a newer
    // server toggle used to get silently reverted. At least one field is
    // required. The response carries the canonical resulting policy.
    routes.push({
        method: 'PUT',
        pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const id = ws.id;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            const hasServers = Object.prototype.hasOwnProperty.call(body, 'enabledMcpServers');
            const hasTools = Object.prototype.hasOwnProperty.call(body, 'enabledMcpTools');
            if (!hasServers && !hasTools) {
                return handleAPIError(res, missingFields(['enabledMcpServers']));
            }

            let workspace = ws;
            if (hasServers) {
                if (body.enabledMcpServers !== null && !Array.isArray(body.enabledMcpServers)) {
                    return handleAPIError(res, badRequest('`enabledMcpServers` must be an array of strings or null'));
                }
                if (Array.isArray(body.enabledMcpServers) && body.enabledMcpServers.some((e: any) => typeof e !== 'string')) {
                    return handleAPIError(res, badRequest('`enabledMcpServers` items must be strings'));
                }
                const updated = await store.updateWorkspace(id, { enabledMcpServers: body.enabledMcpServers });
                if (!updated) {
                    return handleAPIError(res, notFound('Workspace'));
                }
                workspace = updated;
            }

            // enabledMcpTools — stored in per-repo preferences
            if (hasTools) {
                if (!ctx.dataDir) {
                    return handleAPIError(res, badRequest('dataDir is required to save enabledMcpTools'));
                }
                if (body.enabledMcpTools !== null
                    && (typeof body.enabledMcpTools !== 'object' || Array.isArray(body.enabledMcpTools))) {
                    return handleAPIError(res, badRequest('`enabledMcpTools` must be a Record<string, string[]> or null'));
                }
                const existing = readRepoPreferences(ctx.dataDir, id);
                const patch = body.enabledMcpTools === null ? { enabledMcpTools: undefined } : { enabledMcpTools: body.enabledMcpTools };
                const merged = validatePerRepoPreferences({ ...existing, ...patch });
                writeRepoPreferences(ctx.dataDir, id, merged);
            }

            const enabledMcpTools = ctx.dataDir
                ? (readRepoPreferences(ctx.dataDir, id).enabledMcpTools ?? null)
                : null;
            sendJSON(res, 200, {
                workspace,
                enabledMcpServers: workspace.enabledMcpServers ?? null,
                enabledMcpTools,
            });
        },
    });

    // GET /api/workspaces/:id/mcp-config/:server/detail — Full server detail
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/([^/]+)\/detail$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const serverName = decodeURIComponent(match![2]);
            const owner = await resolveMcpDefinitionOwner(store, ws, serverName, ctx.dataDir);
            const detail = getServerDetail(serverName, owner.rootPath);
            if (!detail) {
                return handleAPIError(res, notFound('MCP server'));
            }
            sendJSON(res, 200, owner.member ? { ...detail, source: 'member', member: owner.member } : detail);
        },
    });

    // POST /api/workspaces/:id/mcp-config — Add a new MCP server entry
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if (typeof body.name !== 'string' || !body.name.trim()) {
                return handleAPIError(res, missingFields(['name']));
            }
            if (!['stdio', 'http', 'sse'].includes(body.type)) {
                return handleAPIError(res, badRequest('`type` must be "stdio", "http", or "sse"'));
            }
            if (!['global', 'workspace'].includes(body.scope)) {
                return handleAPIError(res, badRequest('`scope` must be "global" or "workspace"'));
            }
            if (body.type === 'http' || body.type === 'sse') {
                if (typeof body.url !== 'string' || !body.url.trim()) {
                    return handleAPIError(res, badRequest('`url` is required for http/sse transport'));
                }
            }

            // Check for name conflict
            const existing = findServerSource(body.name, ws.rootPath);
            if (existing) {
                return handleAPIError(res, badRequest(`Server "${body.name}" already exists in ${existing.source} config`));
            }

            await addServerToConfig(ws.rootPath, {
                name: body.name,
                type: body.type,
                command: typeof body.command === 'string' ? body.command : undefined,
                url: typeof body.url === 'string' ? body.url : undefined,
                args: Array.isArray(body.args) ? body.args : undefined,
                env: (typeof body.env === 'object' && body.env !== null && !Array.isArray(body.env)) ? body.env : undefined,
                description: typeof body.description === 'string' ? body.description : undefined,
                toolScope: (['all', 'readonly', 'allowlist'] as McpToolScope[]).includes(body.toolScope) ? body.toolScope as McpToolScope : undefined,
                scope: body.scope as McpConfigScope,
            });

            sendJSON(res, 201, { name: body.name, scope: body.scope });
        },
    });

    // PUT /api/workspaces/:id/mcp-config/:server — Update a server's config in its source file
    routes.push({
        method: 'PUT',
        pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/([^/]+)$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const serverName = decodeURIComponent(match![2]);
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            const update: { description?: string; args?: string[]; env?: Record<string, string>; toolScope?: McpToolScope } = {};
            if (typeof body.description === 'string') update.description = body.description;
            if (Array.isArray(body.args)) update.args = body.args;
            if (typeof body.env === 'object' && body.env !== null && !Array.isArray(body.env)) {
                update.env = body.env;
            }
            if (['all', 'readonly', 'allowlist'].includes(body.toolScope)) {
                update.toolScope = body.toolScope as McpToolScope;
            }

            const owner = await resolveMcpDefinitionOwner(store, ws, serverName, ctx.dataDir);
            if (owner.member) return handleAPIError(res, memberOwnedConflict(serverName, owner.member));
            const ok = await updateServerConfig(serverName, ws.rootPath, update);
            if (!ok) {
                return handleAPIError(res, notFound('MCP server'));
            }
            sendJSON(res, 200, { name: serverName, updated: true });
        },
    });

    // DELETE /api/workspaces/:id/mcp-config/:server — Remove a server from its source config
    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/([^/]+)$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const serverName = decodeURIComponent(match![2]);
            const owner = await resolveMcpDefinitionOwner(store, ws, serverName, ctx.dataDir);
            if (owner.member) return handleAPIError(res, memberOwnedConflict(serverName, owner.member));
            const ok = await deleteServerFromConfig(serverName, ws.rootPath);
            if (!ok) {
                return handleAPIError(res, notFound('MCP server'));
            }
            sendJSON(res, 200, { name: serverName, deleted: true });
        },
    });

    // POST /api/workspaces/:id/mcp-config/:server/migrate — Move a server between global/workspace
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/([^/]+)\/migrate$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const serverName = decodeURIComponent(match![2]);
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if (!['global', 'workspace'].includes(body.targetScope)) {
                return handleAPIError(res, badRequest('`targetScope` must be "global" or "workspace"'));
            }

            const owner = await resolveMcpDefinitionOwner(store, ws, serverName, ctx.dataDir);
            if (owner.member) return handleAPIError(res, memberOwnedConflict(serverName, owner.member));
            const ok = await migrateServerScope(serverName, ws.rootPath, body.targetScope as McpConfigScope);
            if (!ok) {
                return handleAPIError(res, notFound('MCP server'));
            }
            sendJSON(res, 200, { name: serverName, scope: body.targetScope });
        },
    });

    // POST /api/workspaces/:id/mcp-config/test — Test MCP server connectivity
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/mcp-config\/test$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if (!['stdio', 'http', 'sse'].includes(body.type)) {
                return handleAPIError(res, badRequest('`type` must be "stdio", "http", or "sse"'));
            }
            if (body.type === 'stdio' && (typeof body.command !== 'string' || !body.command.trim())) {
                return handleAPIError(res, badRequest('`command` is required for stdio transport'));
            }
            if ((body.type === 'http' || body.type === 'sse') && (typeof body.url !== 'string' || !body.url.trim())) {
                return handleAPIError(res, badRequest('`url` is required for http/sse transport'));
            }

            const result = await testMcpConnection({
                type: body.type as 'stdio' | 'http' | 'sse',
                command: typeof body.command === 'string' ? body.command : undefined,
                url: typeof body.url === 'string' ? body.url : undefined,
                args: Array.isArray(body.args) ? body.args : undefined,
                env: (typeof body.env === 'object' && body.env !== null && !Array.isArray(body.env)) ? body.env : undefined,
            });

            sendJSON(res, result.success ? 200 : 422, result);
        },
    });

    // GET /api/workspaces/:id/skills-config — Get workspace skill list and disabled skills
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/skills-config$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const disabledSkills: string[] = ws.disabledSkills ?? [];
            const extraSkillFolders: string[] = ws.extraSkillFolders ?? [];
            sendJSON(res, 200, { disabledSkills, extraSkillFolders });
        },
    });

    // PUT /api/workspaces/:id/skills-config — Save workspace disabled skills list
    routes.push({
        method: 'PUT',
        pattern: /^\/api\/workspaces\/([^/]+)\/skills-config$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const id = ws.id;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            if (!Object.prototype.hasOwnProperty.call(body, 'disabledSkills')) {
                return handleAPIError(res, missingFields(['disabledSkills']));
            }
            if (!Array.isArray(body.disabledSkills)) {
                return handleAPIError(res, badRequest('`disabledSkills` must be an array of strings'));
            }
            if (body.disabledSkills.some((e: any) => typeof e !== 'string')) {
                return handleAPIError(res, badRequest('`disabledSkills` items must be strings'));
            }
            const wsUpdates: Partial<Omit<WorkspaceInfo, 'id'>> = { disabledSkills: body.disabledSkills };
            if (Object.prototype.hasOwnProperty.call(body, 'extraSkillFolders')) {
                if (!Array.isArray(body.extraSkillFolders)) {
                    return handleAPIError(res, badRequest('`extraSkillFolders` must be an array of strings'));
                }
                if (body.extraSkillFolders.some((e: any) => typeof e !== 'string')) {
                    return handleAPIError(res, badRequest('`extraSkillFolders` items must be strings'));
                }
                wsUpdates.extraSkillFolders = body.extraSkillFolders;
            }
            const updated = await store.updateWorkspace(id, wsUpdates);
            if (!updated) {
                return handleAPIError(res, notFound('Workspace'));
            }
            sendJSON(res, 200, { workspace: updated });
        },
    });

    // GET /api/workspaces/:id/llm-tools-config — Get LLM tool registry, disabled and approval-required state
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/llm-tools-config$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            // Static config — short-lived private cache (both branches below are 200s).
            setStaticConfigCacheHeaders(res);
            const liveFlags = ctx.getLiveFeatureFlags?.() ?? { excalidrawEnabled: false, canvasEnabled: false, canvasExtensionsEnabled: false, kustoEnabled: false, llmToolSystemOneEnabled: DEFAULT_CONFIG.LLMToolSystemOne.enabled, chatStyleSelectorEnabled: false, chatProviderSwitchingEnabled: false };
            const effectiveRegistry = buildSettingsToolList(getEffectiveLlmToolRegistry({ cronEnabled: ctx.cronEnabled, canvasEnabled: liveFlags.canvasEnabled, canvasExtensionsEnabled: liveFlags.canvasExtensionsEnabled, kustoEnabled: liveFlags.kustoEnabled, browserControlEnabled: ctx.getLiveFeatureFlags?.().browserControlEnabled, llmToolSystemOneEnabled: liveFlags.llmToolSystemOneEnabled ?? DEFAULT_CONFIG.LLMToolSystemOne.enabled, toolScriptingEnabled: ctx.getLiveFeatureFlags?.()?.toolScriptingEnabled ?? DEFAULT_CONFIG.features.toolScripting, queryPullRequestToolEnabled: ctx.getLiveFeatureFlags?.()?.queryPullRequestToolEnabled ?? DEFAULT_CONFIG.features.queryPullRequestTool, chatPadEnabled: ctx.getLiveFeatureFlags?.()?.chatPadEnabled === true }));
            const conversationRetrievalAvailable = typeof ctx.store.searchConversations === 'function';
            if (!ctx.dataDir) {
                sendJSON(res, 200, {
                    tools: effectiveRegistry,
                    disabledLlmTools: getEffectiveDefaultDisabledTools(),
                    approvalRequiredLlmTools: [],
                    conversationRetrievalAvailable,
                });
                return;
            }
            sendJSON(res, 200, {
                tools: effectiveRegistry,
                disabledLlmTools: readEffectiveDisabledLlmTools(ctx.dataDir, ws.id),
                approvalRequiredLlmTools: readApprovalRequiredLlmTools(ctx.dataDir, ws.id),
                conversationRetrievalAvailable,
            });
        },
    });

    // PUT /api/workspaces/:id/llm-tools-config — Save disabled and/or approval-required LLM tool lists.
    // Each list is optional; at least one must be present. Omitted lists are left unchanged.
    routes.push({
        method: 'PUT',
        pattern: /^\/api\/workspaces\/([^/]+)\/llm-tools-config$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            if (!ctx.dataDir) {
                return handleAPIError(res, badRequest('dataDir not configured'));
            }
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            const hasDisabled = Object.prototype.hasOwnProperty.call(body, 'disabledLlmTools');
            const hasApproval = Object.prototype.hasOwnProperty.call(body, 'approvalRequiredLlmTools');
            if (!hasDisabled && !hasApproval) {
                return handleAPIError(res, missingFields(['disabledLlmTools']));
            }
            for (const field of ['disabledLlmTools', 'approvalRequiredLlmTools'] as const) {
                if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
                if (!Array.isArray(body[field])) {
                    return handleAPIError(res, badRequest(`\`${field}\` must be an array of strings`));
                }
                if (body[field].some((e: any) => typeof e !== 'string')) {
                    return handleAPIError(res, badRequest(`\`${field}\` items must be strings`));
                }
            }
            const existing = readRepoPreferences(ctx.dataDir, ws.id);
            const merged = validatePerRepoPreferences({
                ...existing,
                ...(hasDisabled ? { disabledLlmTools: body.disabledLlmTools } : {}),
                ...(hasApproval ? toApprovalPreferences(body.approvalRequiredLlmTools) : {}),
            });
            writeRepoPreferences(ctx.dataDir, ws.id, merged);
            sendJSON(res, 200, {
                tools: buildSettingsToolList(getEffectiveLlmToolRegistry({ cronEnabled: ctx.cronEnabled, canvasEnabled: ctx.getLiveFeatureFlags?.()?.canvasEnabled ?? false, canvasExtensionsEnabled: ctx.getLiveFeatureFlags?.()?.canvasExtensionsEnabled ?? false, kustoEnabled: ctx.getLiveFeatureFlags?.()?.kustoEnabled ?? false, browserControlEnabled: ctx.getLiveFeatureFlags?.().browserControlEnabled, llmToolSystemOneEnabled: ctx.getLiveFeatureFlags?.()?.llmToolSystemOneEnabled ?? DEFAULT_CONFIG.LLMToolSystemOne.enabled, toolScriptingEnabled: ctx.getLiveFeatureFlags?.()?.toolScriptingEnabled ?? DEFAULT_CONFIG.features.toolScripting, queryPullRequestToolEnabled: ctx.getLiveFeatureFlags?.()?.queryPullRequestToolEnabled ?? DEFAULT_CONFIG.features.queryPullRequestTool, chatPadEnabled: ctx.getLiveFeatureFlags?.()?.chatPadEnabled === true })),
                disabledLlmTools: merged.disabledLlmTools ?? getEffectiveDefaultDisabledTools(),
                approvalRequiredLlmTools: readApprovalRequiredLlmTools(ctx.dataDir, ws.id),
                conversationRetrievalAvailable: typeof ctx.store.searchConversations === 'function',
            });
        },
    });
}

/** Registry entries for the settings UI: parameter summaries plus approval gateability. */
function buildSettingsToolList(registry: readonly LlmToolMeta[]): LlmToolMeta[] {
    return withToolParameterMetadata(registry).map(tool => ({
        ...tool,
        approvalGateable: isLlmToolApprovalGateable(tool.name),
    }));
}
