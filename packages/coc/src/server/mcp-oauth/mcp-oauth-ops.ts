/**
 * What a sign-in to an MCP server needs of this process while `coc-server`
 * answers the calls (`front-mcp-sign-ins.ts`).
 */

import {
    type ProcessStore,
    type ProcessOutputEvent,
} from '@plusplusoneplusplus/forge';
import {
    type ISDKService,
} from '../../agents';
import type { PendingMcpOAuth } from '@plusplusoneplusplus/coc-native';

export interface McpOauthOpsContext {
    cancelTeamsOAuth?: (requestId: string) => void;
    isTeamsOAuthPending?: (requestId: string) => boolean;
    /** Where the pages hear that a chat's sign-in is done. */
    store?: ProcessStore;
    /** Sends a chat's message again after its sign-in. */
    executeFollowUp?: (processId: string, message: string) => Promise<void>;
    /** The agent whose CLI coc-server starts for a sign-in; without one only Teams can sign in. */
    aiService?: ISDKService;
}

/** Whether `service` is Copilot's, whose CLI signs in to MCP servers. */
export function supportsMcpOauthStart(service: ISDKService): boolean {
    return typeof (service as { createClient?: unknown }).createClient === 'function';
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
