/**
 * Workspace CRUD, discovery, git-info (single + batch) and LLM tool settings.
 * (MCP servers are on ExtensionService: mcp-config-ops.ts.)
 * Extracted from `api-handler.ts` to keep each route module focused on one domain.
 */

import * as url from 'url';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { BranchService, detectRemoteUrl, computeWorkspaceId } from '@plusplusoneplusplus/forge';
import { resolvePathForHostFilesystem } from '@plusplusoneplusplus/coc-core/platform';
import type { Route } from '../types';
import { sendJSON } from '../core/api-handler';
import { setStaticConfigCacheHeaders } from '../shared/router';
import { handleAPIError, missingFields, notFound, badRequest } from '../errors';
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
import { resolveHostCopyPath } from '../host-copy-path';
import { disposeLanguageServersForWorkspace } from '../language-servers/active';
import { detectWslWorkspace } from '../wsl-workspace';
import { isNativeWslEnvironment } from '../endev/endev-detector';
import { skillCache } from '../skills/skill-handler';
import { isRepoGroupWorkspaceId, projectAppearance, readRepoGroup } from '../workspaces/repo-group-workspace';
import { getServerLogger } from '../logging/server-logger';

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
