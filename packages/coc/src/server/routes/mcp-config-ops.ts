/**
 * The MCP servers a repo uses as `coc-server` shows them (`mcp-front-registration.ts`):
 * whether each can be used, and what connecting to it gives. Failures throw APIError.
 */

import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { badRequest, notFound } from '../errors';
import { discoverWorkspaceMcpTools, type CreateMcpProbeClient, type McpServerToolsResult } from './mcp-tools-discovery';
import { resolveWorkspaceMcp, mcpConnectionFingerprint, type EffectiveMcpServer } from '../workspaces/workspace-mcp-resolver';
import { createCache } from '../cache/in-memory-cache';
import { readMcpServerAuthInfo, type McpOAuthTokenStore, type McpServerAuthStatus } from '../mcp-oauth';
import { isTeamsMcpServer, teamsNativeAuthStatus } from '../messaging/teams-native-auth';

export interface McpServerState {
    status: 'ok' | 'auth' | 'off' | 'err' | 'unknown';
    authStatus: McpServerAuthStatus;
    /** Token expiry (epoch seconds), when known. */
    authExpiresAt?: number;
}

interface ProbeObservation {
    sequence: number;
    status: 'ok' | 'auth' | 'err' | 'off';
}

const observations = createCache<ProbeObservation>({ namespace: 'mcp-connection-status', ttlMs: 30_000 });

export interface McpConfigOpsOptions {
    store: ProcessStore;
    dataDir?: string;
    createCopilotMcpClient?: CreateMcpProbeClient;
    mcpTokenStore?: McpOAuthTokenStore;
}

export interface McpConfigOps {
    /** The state of each server the repo's chats can use, by name, read from the config files again. */
    states(workspaceId: string): Promise<Record<string, McpServerState>>;
    discoverTools(workspaceId: string, refresh?: boolean): Promise<Record<string, McpServerToolsResult>>;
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
    const stateOf = (ws: WorkspaceInfo, name: string, server: EffectiveMcpServer): McpServerState => {
        const { config } = server;
        const isEnabled = config.enabled !== false && (!ws.enabledMcpServers || ws.enabledMcpServers.includes(name));
        const type = config.type ?? 'stdio';
        const url = 'url' in config ? config.url : undefined;
        const remote = type === 'http' || type === 'sse';
        const auth = dataDir && url && isTeamsMcpServer(name, config)
            ? { status: teamsNativeAuthStatus(dataDir, url) }
            : remote && !options.createCopilotMcpClient
                ? options.mcpTokenStore?.getAuthInfo(url, type, { name, headers: 'headers' in config ? config.headers : undefined })
                    ?? { status: 'unknown' as const }
                : readMcpServerAuthInfo(url, type);
        const observed = remote && isEnabled ? observations.get(probeKey(ws.id, name, server))?.status : undefined;
        const authStatus = observed === 'auth' ? 'required'
            // A live connection does not reveal whether OAuth or anonymous access worked.
            : observed === 'ok' && auth.status !== 'authenticated' ? 'unknown' : auth.status;
        return {
            status: !isEnabled ? 'off' : observed
                ?? (authStatus === 'required' || authStatus === 'expired' ? 'auth' : authStatus === 'unknown' ? 'unknown' : 'ok'),
            authStatus,
            ...('expiresAt' in auth && authStatus === auth.status ? { authExpiresAt: auth.expiresAt } : {}),
        };
    };

    return {
        async states(workspaceId) {
            const ws = await workspace(workspaceId);
            const { servers } = await resolveWorkspaceMcp({ store, dataDir, workspace: ws, forceReload: true });
            return Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, stateOf(ws, name, server)]));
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
    };
}
