/**
 * What `coc-server` asks this process for when it answers the MCP sign-in calls
 * itself (`rust/server/src/services/mcp_auth.rs` in coc-native): how Copilot's
 * CLI starts, the Teams sign-in, which runs here, and to tell a chat that its
 * sign-in is done. No answer holds a token.
 */
import * as os from 'os';
import { AuthError } from '@plusplusoneplusplus/coc-native';
import type { AgentLaunch } from '../../agents/server-agent-catalog';
import type { FrontRegistration } from '../front-events';
import { completeSignIn, supportsMcpOauthStart, type McpOauthOpsContext } from './mcp-oauth-ops';
import { pendingSignIn } from './pending-sign-ins';

/** An agent that can say how its tool starts. */
interface Launches { catalogLaunch(): Promise<AgentLaunch> }

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const text = (value: unknown) => typeof value === 'string' ? value : undefined;

export function mcpSignInFrontRegistration({ mcpSignIns: ctx }: { mcpSignIns: McpOauthOpsContext | undefined }): FrontRegistration {
    if (!ctx) {return {};}
    const ai = ctx.aiService && supportsMcpOauthStart(ctx.aiService) ? ctx.aiService as unknown as Launches : undefined;
    return {
        queries: {
            'mcp-sign-in': async ({ launch }) => ({
                home: os.homedir(),
                copilot: ai !== undefined,
                ...(ai && launch === true ? { launch: { ...await ai.catalogLaunch().catch((error: unknown) => ({ error: messageOf(error) })) } } : {}),
            }),
            /** The sign-in to Teams `op`: `start` for `serverUrl`, or `cancel` or `isPending` for the request `id`. */
            'mcp-teams-sign-in': async ({ op, id, serverUrl, repoId }) => {
                if (op === 'isPending') {return ctx.isTeamsOAuthPending?.(String(id)) ?? false;}
                if (op === 'cancel') {
                    ctx.cancelTeamsOAuth?.(String(id));
                    return true;
                }
                if (op !== 'start' || typeof serverUrl !== 'string') {return undefined;}
                if (!ctx.startTeamsOAuth) {return { error: 'Teams native authentication is unavailable' };}
                try {
                    const { requestId, authorizationUrl } = await ctx.startTeamsOAuth(serverUrl, { workspaceId: text(repoId) });
                    return { requestId, authorizationUrl };
                } catch (error) {
                    return { error: error instanceof AuthError ? error.code : 'Teams authentication failed' };
                }
            },
            /** Answers whether the chat's message was sent again. */
            'mcp-sign-in-completed': async entry => completeSignIn(ctx, pendingSignIn(entry ?? {})),
        },
    };
}
