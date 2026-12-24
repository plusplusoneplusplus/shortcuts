/**
 * ExtensionService MCP sign-in RPCs (List/Get/Create/Update/DeleteMcpAuthRequest).
 *
 * Calls the ops in `mcp-oauth/mcp-oauth-ops.ts`, which keep the validation,
 * Teams native sign-in checks and auto-retry.
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    McpAuthRequestSchema, McpAuthStatus, type ExtensionService, type McpAuthRequest,
} from '@plusplusoneplusplus/coc-api';
import type { McpOauthOps } from '../mcp-oauth/mcp-oauth-ops';
import { toConnectError } from './api-error';

export type McpAuthRpcs = Pick<ServiceImpl<typeof ExtensionService>,
    'listMcpAuthRequests' | 'getMcpAuthRequest' | 'createMcpAuthRequest' | 'updateMcpAuthRequest' | 'deleteMcpAuthRequest'>;

interface PendingRecord {
    id: string; serverName: string; serverUrl: string; authorizationUrl?: string;
    processId?: string; workspaceId?: string; status: string; createdAt: number; updatedAt: number; error?: string;
}

const STATUS: Record<string, McpAuthStatus> = {
    pending: McpAuthStatus.PENDING, completed: McpAuthStatus.COMPLETED, failed: McpAuthStatus.FAILED,
};
const STATUS_NAME: Partial<Record<McpAuthStatus, string>> = {
    [McpAuthStatus.PENDING]: 'pending', [McpAuthStatus.COMPLETED]: 'completed', [McpAuthStatus.FAILED]: 'failed',
};

export function toMcpAuthRequest(r: PendingRecord): McpAuthRequest {
    return create(McpAuthRequestSchema, {
        id: r.id, serverName: r.serverName, serverUrl: r.serverUrl, authorizationUrl: r.authorizationUrl ?? '',
        chatId: r.processId ?? '', repoId: r.workspaceId ?? '', status: STATUS[r.status] ?? McpAuthStatus.UNSPECIFIED,
        createdAt: BigInt(r.createdAt ?? 0), updatedAt: BigInt(r.updatedAt ?? 0), error: r.error ?? '',
    });
}

/** The chat owner guard: both ids, or neither. */
const ownerOf = (req: { repoId: string; chatId: string }) => ({ workspaceId: req.repoId || undefined, processId: req.chatId || undefined });

async function connect<T>(work: () => T | Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        throw toConnectError(error);
    }
}

/**
 * MCP sign-in RPCs over `ops` (from `createMcpOauthOps`). Without them (MCP
 * OAuth off) every call is FailedPrecondition.
 */
export function createMcpAuthRpcs(ops: McpOauthOps | undefined): McpAuthRpcs {
    const api = () => {
        if (!ops) {throw new ConnectError('MCP sign-in is not available on this server', Code.FailedPrecondition);}
        return ops;
    };

    return {
        async listMcpAuthRequests(req) {
            const items = await api().listPending({
                status: STATUS_NAME[req.status] as 'pending' | 'completed' | 'failed' | undefined,
                workspaceId: req.repoId || undefined, processId: req.chatId || undefined,
            });
            return { requests: items.map(toMcpAuthRequest) };
        },

        async getMcpAuthRequest(req) {
            return { request: toMcpAuthRequest(await connect(() => api().getPending(req.id, ownerOf(req)))) };
        },

        async createMcpAuthRequest(req) {
            if (!req.serverName) {throw new ConnectError('server_name is required', Code.InvalidArgument);}
            const start = api().start;
            if (!start) {throw new ConnectError('MCP sign-in can not start flows on this server', Code.NotFound);}
            const answer = await connect(() => start({ serverName: req.serverName, workspaceId: req.repoId || undefined, force: req.force }));
            if (answer.alreadyAuthenticated || !answer.requestId) {return { alreadyAuthenticated: true };}
            return {
                request: create(McpAuthRequestSchema, {
                    id: answer.requestId, serverName: req.serverName, authorizationUrl: answer.authorizationUrl ?? '',
                    repoId: req.repoId, status: McpAuthStatus.PENDING,
                }),
            };
        },

        async updateMcpAuthRequest(req) {
            if (req.retry) {
                const answer = await connect(() => api().completeAndRetry(req.id, ownerOf(req)));
                return { request: toMcpAuthRequest(answer), retryEnqueued: answer.retryEnqueued === true };
            }
            const status = STATUS_NAME[req.status];
            if (status !== 'completed' && status !== 'failed') {throw new ConnectError('status must be COMPLETED or FAILED', Code.InvalidArgument);}
            const answer = await connect(() => api().resolvePending(req.id, { status, ...(req.error ? { error: req.error } : {}) }));
            return { request: toMcpAuthRequest(answer) };
        },

        async deleteMcpAuthRequest(req) {
            await connect(() => api().removePending(req.id, ownerOf(req)));
            return {};
        },
    };
}
