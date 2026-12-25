/**
 * MCP sign-in operations, called by ExtensionService (rpc/mcp-auth.ts):
 * list, read, resolve and remove pending OAuth requests, start a new flow for
 * an MCP server, and complete a request and retry its chat message.
 *
 * Failures are {@link APIError}s (400/404/409/500/503).
 */

import { APIError } from '../errors';
import {
    type ProcessStore,
    type ProcessOutputEvent,
} from '@plusplusoneplusplus/forge';
import {
    type ISDKService,
    type MCPServerConfig,
    loadDefaultMcpConfig,
    loadWorkspaceMcpConfig,
} from '../../agents';
import { initiateMcpOAuth, type McpOauthSdkService } from './mcp-oauth-initiator';
import {
    clearMcpServerAuth,
    readMcpServerAuthInfo,
    type PendingMcpOAuth,
} from '@plusplusoneplusplus/coc-native';
import type { PendingSignInFilter, PendingSignIns } from './pending-sign-ins';
import { AuthError } from '@plusplusoneplusplus/coc-native';
import { getTeamsOAuthCredential, isTeamsMcpServer } from '../messaging/teams-native-auth';

export interface McpOauthOpsContext {
    dataDir?: string;
    startTeamsOAuth?: (serverUrl: string, context?: { workspaceId?: string }) =>
        Promise<{ requestId: string; authorizationUrl: string }>;
    cancelTeamsOAuth?: (requestId: string) => void;
    isTeamsOAuthPending?: (requestId: string) => boolean;
    manager: PendingSignIns;
    /** Process store — needed for emitting SSE events on completion. */
    store?: ProcessStore;
    /** Follow-up executor — needed for auto-retry after OAuth completes. */
    executeFollowUp?: (processId: string, message: string) => Promise<void>;
    /**
     * SDK service — required by `start`, which spawns a transient session and
     * calls `mcp.oauth.login`. Without it (and without Teams) `start` is absent.
     */
    aiService?: ISDKService;
    /** Resolve a workspace id to its root path. Required alongside `aiService`. */
    resolveWorkspaceRoot?: (workspaceId: string) => Promise<string | undefined>;
    /**
     * Resolve a server through the workspace's effective MCP resolution, so a
     * repo group finds servers its members define. Falls back to the root-path
     * lookup when omitted.
     */
    resolveWorkspaceServer?: (workspaceId: string, serverName: string) => Promise<MCPServerConfig | undefined>;
}

function serialize(entry: PendingMcpOAuth) {
    return {
        id: entry.id,
        serverName: entry.serverName,
        serverUrl: entry.serverUrl,
        authorizationUrl: entry.authorizationUrl,
        processId: entry.processId,
        workspaceId: entry.workspaceId,
        status: entry.status,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        error: entry.error,
    };
}

/** A chat's exact-owner guard: both set, or neither (settings). */
export interface McpOauthOwner {
    workspaceId?: string;
    processId?: string;
}

/** Optional exact-owner guard used by chat; settings retain their server-owned access. */
function matchesChatOwner(owner: McpOauthOwner, entry: PendingMcpOAuth): boolean {
    const { workspaceId, processId } = owner;
    if (workspaceId === undefined && processId === undefined) return true;
    return !!workspaceId && !!processId && entry.workspaceId === workspaceId && entry.processId === processId;
}

const notFound = () => new APIError(404, 'Pending OAuth request not found');
const notSignedIn = () => new APIError(409, 'Teams native sign-in has not completed');

/**
 * Find a server's config by name. Returns the workspace-scoped definition
 * when present (matching the effective merge order used elsewhere) and falls
 * back to the global config.
 */
function findServerConfig(serverName: string, workspaceRoot: string | undefined): MCPServerConfig | undefined {
    if (workspaceRoot) {
        const workspace = loadWorkspaceMcpConfig(workspaceRoot);
        if (workspace.mcpServers[serverName]) return workspace.mcpServers[serverName];
    }
    const global = loadDefaultMcpConfig();
    return global.mcpServers[serverName];
}

export function supportsMcpOauthStart(service: ISDKService): service is McpOauthSdkService {
    return typeof (service as { createClient?: unknown }).createClient === 'function';
}

export interface McpOauthStartResult {
    requestId: string;
    authorizationUrl?: string;
    alreadyAuthenticated: boolean;
    authStatus?: string;
}

/** Tells the chat that its sign-in is done, and re-sends its message; whether that was sent. */
export async function completeSignIn(ctx: McpOauthOpsContext, entry: PendingMcpOAuth): Promise<boolean> {
    // Emit mcp-oauth-completed SSE event to the process
    if (ctx.store && entry.processId) {
        try {
            ctx.store.emitProcessEvent(entry.processId, {
                type: 'mcp-oauth-completed',
                mcpOAuth: {
                    requestId: entry.id,
                    serverName: entry.serverName,
                    serverUrl: entry.serverUrl,
                    authorizationUrl: entry.authorizationUrl,
                },
            } as ProcessOutputEvent);
        } catch {
            // Non-fatal
        }
    }

    // Auto-retry: re-send the original message as a follow-up
    let retryEnqueued = false;
    if (ctx.executeFollowUp && entry.processId && entry.originalMessage) {
        try {
            await ctx.executeFollowUp(entry.processId, entry.originalMessage);
            retryEnqueued = true;
        } catch {
            // Non-fatal: retry failed, user can manually re-send
        }
    }

    return retryEnqueued;
}

export function createMcpOauthOps(ctx: McpOauthOpsContext) {
    const { manager } = ctx;

    /** Teams sign-ins resolve only once the native credential holds a token. */
    async function requireTeamsSignedIn(id: string, pending: PendingMcpOAuth): Promise<void> {
        if (ctx.isTeamsOAuthPending?.(id)) {
            throw notSignedIn();
        }
        try {
            await getTeamsOAuthCredential(ctx.dataDir!, pending.serverUrl).getToken();
        } catch {
            throw notSignedIn();
        }
    }

    // Start a new OAuth flow on demand (not tied to a chat session).
    //
    // The flow:
    //   1. Look up the server's config (workspace-scoped, falls back to global).
    //   2. If it's not HTTP/SSE, 400 — only remote servers do OAuth.
    //   3. If a valid cached token already exists, answer { alreadyAuthenticated: true }.
    //   4. Otherwise spawn a transient SDK session and call mcp.oauth.login.
    //   5. Answer the authorization URL so the dashboard can open it.
    const oauthAiService = ctx.aiService && supportsMcpOauthStart(ctx.aiService) ? ctx.aiService : undefined;
    async function start(params: { serverName?: unknown; workspaceId?: unknown; force?: unknown }): Promise<McpOauthStartResult> {
        if (manager.refusal) {throw manager.refusal;}
        const serverName = typeof params.serverName === 'string' ? params.serverName : undefined;
        const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : undefined;
        const force = params.force === true;
        if (!serverName) {
            throw new APIError(400, 'Body must include `serverName: string`');
        }

        let workspaceRoot: string | undefined;
        if (workspaceId && ctx.resolveWorkspaceRoot) {
            try {
                workspaceRoot = await ctx.resolveWorkspaceRoot(workspaceId);
            } catch {
                throw new APIError(503, 'Workspace MCP configuration is unavailable');
            }
            if (!workspaceRoot) {
                throw new APIError(404, 'Workspace not found');
            }
        }

        const serverConfig = workspaceId && ctx.resolveWorkspaceServer
            ? await ctx.resolveWorkspaceServer(workspaceId, serverName)
            : findServerConfig(serverName, workspaceRoot);
        if (!serverConfig) {
            throw new APIError(404, `MCP server "${serverName}" not found in config`);
        }

        const transport = serverConfig.type ?? 'stdio';
        if (transport !== 'http' && transport !== 'sse') {
            throw new APIError(400, `MCP server "${serverName}" is ${transport}; only HTTP/SSE servers use OAuth`);
        }

        const serverUrl = 'url' in serverConfig ? serverConfig.url : undefined;
        if (!serverUrl) {
            throw new APIError(400, `MCP server "${serverName}" has no URL configured`);
        }

        if (isTeamsMcpServer(serverName, serverConfig)) {
            if (!ctx.dataDir || !ctx.startTeamsOAuth) {
                throw new APIError(503, 'Teams native authentication is unavailable');
            }
            try {
                if (!force) {
                    try {
                        await getTeamsOAuthCredential(ctx.dataDir, serverUrl).getToken();
                        return { requestId: '', alreadyAuthenticated: true, authStatus: 'authenticated' };
                    } catch (error) {
                        if (!(error instanceof AuthError) || !['InteractionRequired', 'LoginRequired'].includes(error.code)) throw error;
                    }
                }
                const result = await ctx.startTeamsOAuth(serverUrl, { workspaceId });
                return { ...result, alreadyAuthenticated: false };
            } catch (error) {
                throw new APIError(500, error instanceof AuthError ? error.code : 'Teams authentication failed');
            }
        }

        if (!oauthAiService) {
            throw new APIError(503, 'MCP OAuth provider is unavailable');
        }

        if (force) {
            clearMcpServerAuth(serverUrl);
        }

        // Short-circuit: if we already have a valid token, no flow needed.
        const cached = readMcpServerAuthInfo(serverUrl, transport);
        if (cached.status === 'authenticated') {
            return { requestId: '', alreadyAuthenticated: true, authStatus: cached.status };
        }

        try {
            const result = await initiateMcpOAuth({
                serverName,
                serverConfig,
                workspaceId,
                workingDirectory: workspaceRoot,
                forceReauth: force,
                aiService: oauthAiService,
                manager,
            });
            return {
                requestId: result.requestId,
                authorizationUrl: result.authorizationUrl,
                alreadyAuthenticated: result.alreadyAuthenticated,
            };
        } catch (err) {
            throw new APIError(500, err instanceof Error ? err.message : String(err));
        }
    }

    return {
        /** What the ops are wired to, for `coc-server` (`front-mcp-sign-ins.ts`). */
        context: ctx,

        /** Pending requests, filtered by status and owner. */
        async listPending(filter: PendingSignInFilter = {}) {
            return (await manager.listPending(filter)).map(serialize);
        },

        async getPending(id: string, owner: McpOauthOwner = {}) {
            const entry = await manager.getPending(id);
            if (!entry || !matchesChatOwner(owner, entry)) {
                throw notFound();
            }
            return serialize(entry);
        },

        /** Marks a request `completed` or `failed`. */
        async resolvePending(id: string, body: { status?: unknown; error?: unknown }) {
            const status = body.status;
            if (status !== 'completed' && status !== 'failed') {
                throw new APIError(400, "Body must include status: 'completed' | 'failed'");
            }
            const error = typeof body.error === 'string' ? body.error : undefined;
            const pending = await manager.getPending(id);
            if (pending?.serverName === 'Teams messaging') {
                if (status === 'failed') ctx.cancelTeamsOAuth?.(id);
                else if (pending.status !== 'completed' || ctx.isTeamsOAuthPending?.(id)) {
                    throw notSignedIn();
                }
            }
            if (pending?.serverName === 'Microsoft Teams' && ctx.dataDir) {
                if (status === 'failed') ctx.cancelTeamsOAuth?.(id);
                else await requireTeamsSignedIn(id, pending);
            }
            const entry = await manager.resolve(id, status, error);
            if (!entry) {
                throw notFound();
            }
            return serialize(entry);
        },

        async removePending(id: string, owner: McpOauthOwner = {}) {
            const pending = await manager.getPending(id);
            if (!pending || !matchesChatOwner(owner, pending)) {
                throw notFound();
            }
            ctx.cancelTeamsOAuth?.(id);
            if (!await manager.remove(id)) {
                throw notFound();
            }
            return { removed: true, id };
        },

        /** Starts a flow; absent when neither an OAuth-capable SDK nor Teams sign-in is wired. */
        start: oauthAiService || ctx.startTeamsOAuth ? start : undefined,

        /** Marks a request completed, tells its chat, and re-sends the chat's original message. */
        async completeAndRetry(id: string, owner: McpOauthOwner = {}) {
            const pending = await manager.getPending(id);
            if (!pending || !matchesChatOwner(owner, pending)) {
                throw notFound();
            }
            if (pending.serverName === 'Teams messaging'
                && (pending.status !== 'completed' || ctx.isTeamsOAuthPending?.(id))) {
                throw notSignedIn();
            }
            if (pending?.serverName === 'Microsoft Teams' && ctx.dataDir) {
                await requireTeamsSignedIn(id, pending);
            }
            if (!await manager.getPending(id)) {
                throw notFound();
            }
            const entry = await manager.resolve(id, 'completed');
            if (!entry) {
                throw notFound();
            }

            return { ...serialize(entry), retryEnqueued: await completeSignIn(ctx, entry) };
        },
    };
}

export type McpOauthOps = ReturnType<typeof createMcpOauthOps>;
