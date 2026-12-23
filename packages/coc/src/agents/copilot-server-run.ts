/**
 * A Copilot chat turn run by coc-server (`COC_TURN_OWNER_COPILOT=server`).
 *
 * `RequestRunner` prepares the turn as always (MCP config, CoC tool bridge,
 * attachments, the guarded permission handler) and hands it over here.
 * coc-server does what the rest of `RequestRunner` and `StreamingSession` do
 * when Node owns the turn; this passes its callbacks on and answers its
 * questions. Both must behave the same
 * (`test/conformance/rust-front-copilot-turns.conformance.test.ts`).
 */

import * as os from 'os';
import * as path from 'path';
import { turnWrites } from '@plusplusoneplusplus/coc-native';
import type { RemoteCopilotRun, RuntimeToolInventory } from '@plusplusoneplusplus/coc-native';
import type { CopilotCliClient, CopilotSessionConfig } from './copilot-cli/client';
import type { PermissionHandler } from './copilot-cli/types';
import { createSessionLogger, getAIServiceLogger } from './logger';
import type { SessionManager } from './session-manager';
import type { BackgroundTasksInfo } from './streaming-session';
import type { ToolCall } from './tool-call';
import type {
    Attachment, McpOAuthEvent, ProviderCompactionEvent, SDKInvocationResult, SendMessageOptions, TokenUsage, ToolEvent,
} from './types';

/** What `RequestRunner` prepared for the turn. */
export interface CopilotServerTurn {
    options: SendMessageOptions;
    /** The effective MCP servers, CoC's tool bridge included. */
    mcpServers: CopilotSessionConfig['mcpServers'];
    excludedTools: string[] | undefined;
    attachments: Attachment[] | undefined;
    /** The caller's handler behind the dangerous-command guard. */
    onPermissionRequest: PermissionHandler;
    timeoutMs: number;
    idleTimeoutMs: number;
    startTime: number;
}

/** Options that reach coc-server as they are. */
const PLAIN_OPTIONS = [
    'prompt', 'sessionId', 'strictSessionResume', 'model', 'modelIsDefault', 'reasoningEffort', 'contextTier',
    'workingDirectory', 'streaming', 'systemMessage', 'availableTools', 'skillDirectories', 'disabledSkills',
    'pluginDirectories', 'additionalDirectories', 'readOnlyDirectories', 'infiniteSessions', 'managedMcpAuthServers',
    'mode', 'deliveryMode',
] as const satisfies ReadonlyArray<keyof SendMessageOptions>;

/** Run `call`; a broken observer must not fail the turn. */
function observe(call: () => void): void {
    try {
        call();
    } catch (err) {
        getAIServiceLogger().debug({ err }, 'Copilot turn callback error');
    }
}

type JsonToolCall = Omit<ToolCall, 'startTime' | 'endTime'> & { startTime: number; endTime?: number };

/** Times cross the channel as epoch ms. */
function reviveToolCall(call: JsonToolCall): ToolCall {
    const { permissionRequest, permissionResult } = call;
    return {
        ...call,
        startTime: new Date(call.startTime),
        endTime: call.endTime === undefined ? undefined : new Date(call.endTime),
        ...(permissionRequest ? { permissionRequest: { ...permissionRequest, timestamp: new Date(permissionRequest.timestamp) } } : {}),
        ...(permissionResult ? { permissionResult: { ...permissionResult, timestamp: new Date(permissionResult.timestamp) } } : {}),
    };
}

/** Run the prepared turn in coc-server, on the CLI `client` started there. */
export async function runCopilotTurnInServer(
    client: CopilotCliClient,
    sessionManager: SessionManager,
    turn: CopilotServerTurn,
): Promise<SDKInvocationResult> {
    const { options } = turn;
    if (options.deliveryMode && !options.sessionId) {
        getAIServiceLogger().warn('deliveryMode is set but this is a one-shot session; it is only meaningful for resumed sessions (pass sessionId)');
    }
    let connection;
    try {
        connection = await client.serverConnection();
    } catch (error) {
        // A CLI that cannot start cannot resume either: the same answer as from `session.resume`.
        if (!options.sessionId || !options.strictSessionResume) throw error;
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, error: `Session resume failed: ${message}`, sessionId: options.sessionId, effectiveModel: options.model };
    }

    // coc-server writes the chat's reply too: its events reach the store's
    // bus from there from now on.
    if (options.writesTurnOf) await turnWrites().begin(options.writesTurnOf);

    let sessionId = options.sessionId ?? '';
    let release: (() => void) | undefined;
    const cancel = () => run.cancel();
    const run: RemoteCopilotRun = connection.run({
        ...Object.fromEntries(PLAIN_OPTIONS.map(key => [key, options[key]])),
        prompt: options.prompt,
        mcpServers: turn.mcpServers,
        excludedTools: turn.excludedTools,
        attachments: turn.attachments,
        ...(options.writesTurnOf ? { writesTurnOf: options.writesTurnOf } : {}),
        timeoutMs: turn.timeoutMs,
        idleTimeoutMs: turn.idleTimeoutMs,
        deadline: turn.startTime + turn.timeoutMs,
        cwd: process.cwd(),
        cocHome: path.join(os.homedir(), '.coc'),
        tempDir: os.tmpdir(),
        interceptTools: Object.keys(options.toolResultInterceptors ?? {}),
        wantsChunks: !!options.onStreamingChunk,
        wantsUsage: !!options.onTokenUsage,
        wantsUserInput: !!options.onUserInputRequest,
        wantsMcpAuth: !!options.onMcpAuthRequest,
        wantsOauthNotice: !!options.onMcpOAuthRequired,
        wantsToolInventory: !!options.onToolInventory,
        wantsBackgroundTasks: !!options.onBackgroundTasksChanged,
    }, {
        onSession: id => {
            sessionId = id;
            options.onSessionCreated?.(id);
        },
        onRunning: () => {
            // Stop ends the session's shells in coc-server, so this side only asks for it.
            sessionManager.track({ sessionId, abort: () => run.abort(), disconnect: () => run.detach() } as Parameters<SessionManager['track']>[0]);
            const detachSteer = sessionManager.attachSteerTarget(sessionId, {
                steer: (prompt, attachments) => run.steer({ prompt, ...(attachments?.length ? { attachments } : {}) }),
            });
            release = () => {
                detachSteer();
                sessionManager.untrack(sessionId);
            };
        },
        onChunk: text => observe(() => options.onStreamingChunk?.(text)),
        onTool: (raw, content) => {
            const event = raw as ToolEvent;
            observe(() => options.onToolEvent?.(event));
            if (event.type === 'tool-complete' && event.toolName) {
                observe(() => options.toolResultInterceptors?.[event.toolName!]?.(event.parameters ?? {}, content, event.toolCallId));
            }
        },
        onUsage: usage => observe(() => options.onTokenUsage?.(usage as Partial<TokenUsage>)),
        onCompaction: event => observe(() => options.onCompaction?.(event as ProviderCompactionEvent)),
        onBackgroundTasks: raw => {
            const shells = raw as BackgroundTasksInfo['backgroundShells'] | undefined;
            observe(() => options.onBackgroundTasksChanged?.({
                backgroundAgents: [],
                backgroundShells: shells ?? [],
                backgroundTotalActive: shells?.length ?? 0,
                backgroundWaitingForDrain: !shells,
                ...(shells ? { afterTurn: true } : {}),
            }));
        },
        onOauth: event => observe(() => options.onMcpOAuthRequired?.(event as McpOAuthEvent)),
        onQuestion: (type, payload) => {
            if (type === 'inventory') return options.onToolInventory!(payload as RuntimeToolInventory);
            const { request, invocation } = payload as { request: never; invocation: never };
            if (type === 'permission') return turn.onPermissionRequest(request, invocation);
            return type === 'mcpAuth' ? options.onMcpAuthRequest!(request, invocation) : options.onUserInputRequest!(request, invocation);
        },
        onLog: (level, message, fields) => createSessionLogger(sessionId)[level](fields, message),
    });
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();
    try {
        const result = await run.done as SDKInvocationResult & { toolCalls?: JsonToolCall[] };
        const log = createSessionLogger(sessionId);
        const durationMs = Date.now() - turn.startTime;
        if (result.success) log.debug({ durationMs }, 'Request completed');
        else log.error({ durationMs, error: result.error }, 'Request failed');
        return { ...result, toolCalls: result.toolCalls?.map(reviveToolCall) };
    } catch (error) {
        // coc-server could not run the turn, or a callback that must work threw.
        const message = error instanceof Error ? error.message : String(error);
        createSessionLogger(sessionId).error({ err: error }, 'Request failed');
        return { success: false, error: `Copilot SDK error: ${message}`, sessionId: sessionId || undefined, effectiveModel: options.model };
    } finally {
        options.signal?.removeEventListener('abort', cancel);
        release?.();
    }
}
