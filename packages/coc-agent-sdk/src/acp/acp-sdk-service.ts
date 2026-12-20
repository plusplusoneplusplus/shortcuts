/**
 * AcpSDKService — an {@link ISDKService} for any agent that speaks the Agent
 * Client Protocol (ACP v1) over stdio.
 *
 * The agent is described by an {@link AcpAgentSpec} (command, args, model
 * listing), so a new ACP agent is a spec, not a new provider class.
 *
 * Each turn is cold, like Claude's per-turn `query()`: spawn the agent,
 * `initialize`, `session/new` (or `session/load` to continue a CoC
 * conversation), `session/prompt`, then kill the process. Nothing is cached
 * between turns; conversation continuity lives in the agent's own session store.
 *
 * Not offered by ACP v1 stable, so reported as unsupported: steering a running
 * turn, history rewind, compaction and forking.
 */

import { separateTextBlock } from '../text-blocks';
import type { PermissionRequest } from '@github/copilot-sdk';
import type {
    Attachment,
    MCPServerConfig,
    ProviderCompactionEvent,
    SendMessageOptions,
    TokenUsage,
    ToolEvent,
} from '../types';
import type { ReasoningEffort } from '@plusplusoneplusplus/coc-shared';
import { denyAllPermissions, isPermissionApproved } from '../types';
import type { ToolCall } from '../tool-call';
import type {
    CompactResult,
    IAvailabilityResult,
    IInvocationResult,
    IModelInfo,
    ISDKService,
    RewindResult,
    TransformOptions,
    TransformResult,
} from '../sdk-service-interface';
import { CompactUnsupportedError, RewindUnsupportedError } from '../sdk-service-interface';
import { sdkServiceRegistry } from '../sdk-service-registry';
import { unavailableToolInventory } from '../tool-inventory';
import { idleTimeoutErrorMessage } from '../idle-watchdog';
import { TurnEngine } from '../turn-engine';
import { getSDKLogger } from '../logger';
import { CocToolRuntime } from '../llm-tools/coc-tool-runtime';
import { cocToolBridgeServer } from '../llm-tools/bridge-server';
import { buildCocLlmToolsHttpMcpConfig, buildCocLlmToolsMcpConfig, COC_LLM_TOOLS_MCP_SERVER_NAME } from '../llm-tools/mcp-config';
import { createMidTurnUsagePoller } from '../mid-turn-usage';
import { AcpConnection, AcpConnectionClosedError, AcpRpcError, type AcpNotificationHandler, type AcpRequestHandler } from '@plusplusoneplusplus/coc-native';
import * as fs from 'fs';
import * as path from 'path';

/** ACP protocol version this client speaks. */
export const ACP_PROTOCOL_VERSION = 1;

/** Per-turn launch settings an agent spec may turn into CLI arguments. */
export interface AcpLaunchOptions {
    model?: string;
    reasoningEffort?: ReasoningEffort;
}

/** Describes how to start and talk to one ACP agent. */
export interface AcpAgentSpec {
    /** Registry name, e.g. `freehand`. */
    provider: string;
    /** Human-readable name used in error messages. */
    displayName: string;
    /** Executable to spawn. */
    command: string;
    /** Arguments, or a builder that places model/effort flags where the agent expects them. */
    args: string[] | ((launch: AcpLaunchOptions) => string[]);
    /** Extra environment variables for the agent process. */
    env?: Record<string, string>;
    /** Model discovery. Defaults to an empty list (the agent's own default). */
    listModels?: () => Promise<IModelInfo[]>;
    /** Shown when the agent cannot be started, e.g. how to install it. */
    installHint?: string;
    /** Handshake timeout for the availability probe. @default 15000 */
    probeTimeoutMs?: number;
    /**
     * Usage the agent records outside ACP, e.g. in its own session files.
     * Called once per turn, just before the prompt; the reader returns the usage
     * of the turn so far, or `undefined` when none is known. Overrides the
     * matching fields of ACP `usage_update`s.
     */
    trackUsage?: (sessionId: string, launch: AcpLaunchOptions) => Promise<AcpUsageReader | undefined>;
}

/** Reads one turn's usage from wherever the agent records it. */
export interface AcpUsageReader {
    read(): Promise<TokenUsage | undefined>;
    /**
     * Compactions the agent ran on its own so far this turn, from the same
     * records. Each call returns all of them; ids are stable across calls.
     */
    compactions?(): Promise<ProviderCompactionEvent[]>;
}

export interface AcpServiceOptions {
    /** Gap between mid-turn usage reads. Defaults to the shared mid-turn interval. */
    usagePollIntervalMs?: number;
}

/** Grace period between a soft cancel and killing the agent. */
const CANCEL_GRACE_MS = 5_000;
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const PROGRESS_MAX_CHARS = 200;
const IMAGE_MIME_TYPES: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};

interface AgentCapabilities {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean };
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    sessionCapabilities?: { systemPrompt?: unknown };
}

interface ActiveTurn {
    connection: AcpConnection;
    sessionId: string;
    cancel(): void;
}

type JsonRecord = Record<string, unknown>;

export class AcpSDKService implements ISDKService {
    private availabilityCache: IAvailabilityResult | null = null;
    private disposed = false;
    /** Turns in flight, by agent session id. Holds no state past the turn. */
    private readonly active = new Map<string, ActiveTurn>();

    constructor(public readonly spec: AcpAgentSpec, private readonly serviceOptions: AcpServiceOptions = {}) {}

    // ── Availability ─────────────────────────────────────────────────────────

    public async isAvailable(): Promise<IAvailabilityResult> {
        if (this.disposed) {return { available: false, error: `${this.spec.displayName} provider has been disposed` };}
        if (this.availabilityCache) {return this.availabilityCache;}
        const connection = this.spawn({}, undefined, () => {}, async () => { throw new AcpRpcError(-32601, 'Method not found'); });
        const timeoutMs = this.spec.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                this.initialize(connection),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`no ACP handshake within ${timeoutMs}ms`)), timeoutMs);
                }),
            ]);
            this.availabilityCache = { available: true };
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.availabilityCache = {
                available: false,
                error: `${this.spec.displayName} is not available: ${message}` +
                    (this.spec.installHint ? `\n${this.spec.installHint}` : ''),
            };
        } finally {
            if (timer) {clearTimeout(timer);}
            connection.dispose();
        }
        return this.availabilityCache;
    }

    public isTransformAvailable(): Promise<IAvailabilityResult> {
        return this.isAvailable();
    }

    public clearAvailabilityCache(): void {
        this.availabilityCache = null;
    }

    // ── Models ───────────────────────────────────────────────────────────────

    public async listModels(): Promise<IModelInfo[]> {
        if (this.disposed) {throw new Error(`${this.spec.displayName} provider has been disposed`);}
        return this.spec.listModels ? this.spec.listModels() : [];
    }

    // ── Message dispatch ─────────────────────────────────────────────────────

    public async sendMessage(options: SendMessageOptions): Promise<IInvocationResult> {
        const provider = this.spec.provider;
        const name = this.spec.displayName;
        if (this.disposed) {return { success: false, error: `${name} provider has been disposed` };}
        if (options.readOnlyDirectories?.length) {
            return { success: false, error: `${name} cannot enforce read-only Project members. Switch to Copilot or Claude.` };
        }
        if (options.signal?.aborted) {return { success: false, error: 'Request aborted', sessionId: options.sessionId };}

        const cwd = options.workingDirectory ?? process.cwd();
        let sessionId: string | undefined;
        let replaying = false;
        let failure: string | undefined;
        let cancelled = false;
        const chunks: string[] = [];
        let afterTool = false;
        const toolCalls = new Map<string, ToolCall>();
        const runningTools = new Set<string>();
        let tokenUsage: TokenUsage | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let toolsCleanup: () => void = () => {};
        let usagePoll: { dispose(): void } | undefined;

        const watchdog = new TurnEngine({
            idleTimeoutMs: options.idleTimeoutMs,
            timeoutMs: options.timeoutMs,
        }, {
            // A running tool (or a pending permission prompt) is blocked, not idle.
            isIdleSuppressed: () => runningTools.size > 0,
            onIdleTimeout: () => abortHard(idleTimeoutErrorMessage(options.idleTimeoutMs ?? 0)),
            onTimeout: () => abortHard(`Request timed out after ${options.timeoutMs}ms`),
        });

        const onUpdate = (update: JsonRecord): void => {
            watchdog.resetIdleTimer();
            switch (update.sessionUpdate) {
                case 'agent_message_chunk': {
                    const raw = textOf(update.content);
                    if (raw) {
                        // The first text after a tool call starts a new block.
                        const text = afterTool ? separateTextBlock(chunks[chunks.length - 1], raw) : raw;
                        afterTool = false;
                        chunks.push(text);
                        options.onStreamingChunk?.(text);
                    }
                    return;
                }
                case 'tool_call':
                case 'tool_call_update':
                    afterTool = true;
                    this.handleToolUpdate(update, options, toolCalls, runningTools);
                    return;
                case 'usage_update':
                    tokenUsage = usageFrom(update, tokenUsage);
                    return;
                default:
                    return; // thoughts, plans, commands, mode changes: not surfaced
            }
        };

        const connection = this.spawn(
            { model: options.model, reasoningEffort: options.reasoningEffort },
            cwd,
            (method, params) => {
                if (method !== 'session/update' || replaying) {return;}
                if (sessionId && params.sessionId !== sessionId) {return;}
                if (params.update && typeof params.update === 'object') {onUpdate(params.update as JsonRecord);}
            },
            async (method, params) => {
                if (method === 'session/request_permission') {
                    return this.answerPermission(params, options, toolCalls, () => cancelled);
                }
                throw new AcpRpcError(-32601, `Method not found: ${method}`);
            },
            options.environmentVariables,
        );

        function abortHard(reason: string): void {
            failure ??= reason;
            connection.dispose();
        }
        const cancelTurn = (): void => {
            if (cancelled) {return;}
            cancelled = true;
            if (sessionId) {connection.notify('session/cancel', { sessionId });}
            killTimer = setTimeout(() => connection.dispose(), CANCEL_GRACE_MS);
        };
        const onSignal = () => cancelTurn();
        options.signal?.addEventListener('abort', onSignal);

        try {
            const capabilities = await this.initialize(connection);
            const mcp = await this.buildMcpServers(options, capabilities);
            toolsCleanup = mcp.cleanup;

            const systemText = options.systemMessage?.content?.trim();
            const supportsSystemPrompt = Boolean(capabilities.sessionCapabilities?.systemPrompt);
            let prependSystem = false;

            if (options.sessionId && capabilities.loadSession) {
                replaying = true;
                try {
                    await connection.request('session/load', { sessionId: options.sessionId, cwd, mcpServers: mcp.servers });
                    sessionId = options.sessionId;
                } catch (err) {
                    if (options.strictSessionResume || connection.closed) {throw err;}
                    getSDKLogger().warn({ provider, sessionId: options.sessionId, error: errorText(err) },
                        'ACP session/load failed; starting a new session');
                } finally {
                    replaying = false;
                }
            } else if (options.sessionId && options.strictSessionResume) {
                return { success: false, error: `${name} cannot resume sessions (no loadSession capability)`, sessionId: options.sessionId };
            }

            if (!sessionId) {
                const created = await connection.request<{ sessionId?: string }>('session/new', {
                    cwd,
                    mcpServers: mcp.servers,
                    ...(systemText && supportsSystemPrompt ? { systemPrompt: systemText } : {}),
                });
                if (typeof created.sessionId !== 'string' || !created.sessionId) {
                    throw new Error('session/new returned no sessionId');
                }
                sessionId = created.sessionId;
                prependSystem = Boolean(systemText) && !supportsSystemPrompt;
            }

            this.active.set(sessionId, { connection, sessionId, cancel: cancelTurn });
            options.onSessionCreated?.(sessionId);
            if (options.onToolInventory) {await options.onToolInventory(unavailableToolInventory(provider));}
            if (cancelled) {return { success: false, error: 'Request aborted', sessionId };}

            const prompt = buildPromptBlocks(
                prependSystem ? `<system>\n${systemText}\n</system>\n\n${options.prompt}` : options.prompt,
                options.attachments,
                Boolean(capabilities.promptCapabilities?.image),
            );
            const usageReader = await this.startUsageTracking(sessionId, { model: options.model, reasoningEffort: options.reasoningEffort });
            // Report each compaction once per phase; re-reported only when it changes.
            const reportedCompactions = new Map<string, string>();
            const reportCompactions = async (): Promise<void> => {
                if (!usageReader?.compactions || !options.onCompaction) {return;}
                for (const event of await usageReader.compactions().catch(() => [])) {
                    const key = JSON.stringify(event);
                    if (reportedCompactions.get(event.id) === key) {continue;}
                    reportedCompactions.set(event.id, key);
                    try { options.onCompaction(event); } catch { /* observational only */ }
                }
            };
            if (usageReader) {
                usagePoll = createMidTurnUsagePoller({
                    callback: options.onTokenUsage,
                    read: () => {
                        void reportCompactions();
                        return usageReader.read();
                    },
                    intervalMs: this.serviceOptions.usagePollIntervalMs,
                    onError: err => getSDKLogger().debug({ provider, error: errorText(err) }, 'ACP mid-turn usage read failed'),
                });
            }
            watchdog.start();
            const response = await connection.request<{ stopReason?: string }>('session/prompt', { sessionId, prompt });
            usagePoll?.dispose();
            options.onStreamingChunk?.('');
            await reportCompactions();
            const tracked = usageReader ? await usageReader.read().catch(() => undefined) : undefined;
            if (tracked) {tokenUsage = { ...tokenUsage, ...tracked };}

            if (failure) {return { success: false, error: failure, sessionId };}
            if (cancelled || response.stopReason === 'cancelled') {return { success: false, error: 'Request aborted', sessionId };}
            return {
                success: true,
                response: chunks.join(''),
                sessionId,
                effectiveModel: options.model,
                ...(toolCalls.size ? { toolCalls: [...toolCalls.values()] } : {}),
                ...(tokenUsage ? { tokenUsage } : {}),
            };
        } catch (err) {
            if (failure) {return { success: false, error: failure, sessionId };}
            if (cancelled) {return { success: false, error: 'Request aborted', sessionId };}
            getSDKLogger().error({ provider, sessionId, error: errorText(err) }, 'ACP sendMessage failed');
            return { success: false, error: `${name} error: ${errorText(err)}`, sessionId };
        } finally {
            usagePoll?.dispose();
            watchdog.cleanup();
            if (killTimer) {clearTimeout(killTimer);}
            options.signal?.removeEventListener('abort', onSignal);
            toolsCleanup();
            connection.dispose();
            if (sessionId && this.active.get(sessionId)?.connection === connection) {this.active.delete(sessionId);}
        }
    }

    private async startUsageTracking(sessionId: string, launch: AcpLaunchOptions): Promise<AcpUsageReader | undefined> {
        if (!this.spec.trackUsage) {return undefined;}
        try {
            return await this.spec.trackUsage(sessionId, launch);
        } catch (err) {
            getSDKLogger().debug({ provider: this.spec.provider, error: errorText(err) }, 'ACP usage tracking unavailable');
            return undefined;
        }
    }

    public async transform(input: string, options?: TransformOptions): Promise<TransformResult> {
        const result = await this.sendMessage({
            prompt: input,
            model: options?.model,
            workingDirectory: options?.cwd,
            timeoutMs: options?.timeoutMs,
            signal: options?.signal,
            loadDefaultMcpConfig: options?.loadDefaultMcpConfig ?? false,
            onPermissionRequest: options?.onPermissionRequest ?? denyAllPermissions,
        });
        return result.success
            ? { success: true, text: result.response ?? '', effectiveModel: result.effectiveModel, tokenUsage: result.tokenUsage }
            : { success: false, text: '', error: result.error ?? `${this.spec.displayName} transform failed`, effectiveModel: result.effectiveModel };
    }

    // ── Session control ──────────────────────────────────────────────────────

    public async forkSession(_sessionId: string): Promise<string> {
        throw new Error(`Forking sessions is not supported for provider '${this.spec.provider}'.`);
    }

    public async rewindSession(_sessionId: string, _eventId: string): Promise<RewindResult> {
        throw new RewindUnsupportedError(this.spec.provider);
    }

    public async compactSession(_sessionId: string, _customInstructions?: string): Promise<CompactResult> {
        throw new CompactUnsupportedError(this.spec.provider);
    }

    public async abortSession(sessionId: string): Promise<boolean> {
        const turn = this.active.get(sessionId);
        if (!turn) {return false;}
        turn.cancel();
        turn.connection.dispose();
        return true;
    }

    public async softAbortSession(sessionId: string): Promise<boolean> {
        const turn = this.active.get(sessionId);
        if (!turn) {return false;}
        turn.cancel();
        return true;
    }

    public async steerSession(_sessionId: string, _prompt: string): Promise<boolean> {
        return false; // ACP has no mid-turn message injection.
    }

    public hasActiveSession(sessionId: string): boolean {
        return this.active.has(sessionId);
    }

    public getActiveSessionCount(): number {
        return this.active.size;
    }

    // ── Lifecycle ────────────────────────────────────────────────────────────

    public async cleanup(): Promise<void> {
        for (const turn of this.active.values()) {turn.connection.dispose();}
        this.active.clear();
        this.availabilityCache = null;
    }

    public dispose(): void {
        this.disposed = true;
        void this.cleanup();
    }

    // ── Internals ────────────────────────────────────────────────────────────

    private spawn(
        launch: AcpLaunchOptions,
        cwd: string | undefined,
        onNotification: AcpNotificationHandler,
        onRequest: AcpRequestHandler,
        extraEnv?: Record<string, string>,
    ): AcpConnection {
        const args = typeof this.spec.args === 'function' ? this.spec.args(launch) : this.spec.args;
        return new AcpConnection({
            command: this.spec.command,
            args,
            cwd,
            env: this.spec.env || extraEnv ? { ...process.env, ...this.spec.env, ...extraEnv } : process.env,
            onNotification,
            onRequest,
        });
    }

    private async initialize(connection: AcpConnection): Promise<AgentCapabilities> {
        const result = await connection.request<{ protocolVersion?: number; agentCapabilities?: AgentCapabilities }>('initialize', {
            protocolVersion: ACP_PROTOCOL_VERSION,
            // CoC does not host the agent's file system or terminals; the agent uses its own tools.
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: 'coc', version: '1' },
        });
        if (result.protocolVersion !== ACP_PROTOCOL_VERSION) {
            throw new Error(`unsupported ACP protocol version ${String(result.protocolVersion)}`);
        }
        return result.agentCapabilities ?? {};
    }

    /** Convert CoC MCP configs (plus the CoC LLM-tools bridge) to ACP `McpServer` entries. */
    private async buildMcpServers(
        options: SendMessageOptions,
        capabilities: AgentCapabilities,
    ): Promise<{ servers: JsonRecord[]; cleanup: () => void }> {
        const servers: JsonRecord[] = [];
        for (const [serverName, config] of Object.entries(options.mcpServers ?? {})) {
            const server = toAcpMcpServer(serverName, config, capabilities);
            if (server) {servers.push(server);}
        }
        if (!options.tools?.length) {return { servers, cleanup: () => {} };}

        const runtime = new CocToolRuntime(options.tools, { sessionId: options.sessionId });
        const registration = await cocToolBridgeServer.register(runtime);
        if (capabilities.mcpCapabilities?.http) {
            const http = buildCocLlmToolsHttpMcpConfig(registration);
            servers.push({
                type: 'http',
                name: COC_LLM_TOOLS_MCP_SERVER_NAME,
                url: http.url,
                headers: Object.entries(http.headers).map(([key, value]) => ({ name: key, value })),
            });
        } else {
            // Agents without HTTP MCP support get the stdio bridge child.
            const bridge = buildCocLlmToolsMcpConfig({ endpoint: registration.endpoint, token: registration.token });
            servers.push({
                name: COC_LLM_TOOLS_MCP_SERVER_NAME,
                command: bridge.command,
                args: bridge.args,
                env: Object.entries(bridge.env).map(([key, value]) => ({ name: key, value })),
            });
        }
        return {
            servers,
            cleanup: () => {
                registration.unregister();
                runtime.dispose();
            },
        };
    }

    private handleToolUpdate(
        update: JsonRecord,
        options: SendMessageOptions,
        toolCalls: Map<string, ToolCall>,
        running: Set<string>,
    ): void {
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
        if (!toolCallId) {return;}
        let call = toolCalls.get(toolCallId);
        const parameters = isRecord(update.rawInput) ? update.rawInput : undefined;
        if (!call) {
            call = {
                id: toolCallId,
                name: toolNameOf(update),
                status: 'running',
                startTime: new Date(),
                args: parameters ?? {},
            };
            toolCalls.set(toolCallId, call);
            running.add(toolCallId);
            options.onToolEvent?.({ type: 'tool-start', toolCallId, toolName: call.name, parameters });
        } else if (parameters) {
            call.args = parameters;
        }

        const output = contentText(update.content) ?? (update.rawOutput !== undefined ? stringify(update.rawOutput) : undefined);
        const emit = (event: ToolEvent) => options.onToolEvent?.(event);
        if (update.status === 'completed') {
            call.status = 'completed';
            call.endTime = new Date();
            call.result = output ?? '';
            call.progressMessage = undefined;
            running.delete(toolCallId);
            emit({ type: 'tool-complete', toolCallId, toolName: call.name, result: call.result });
        } else if (update.status === 'failed') {
            call.status = 'failed';
            call.endTime = new Date();
            call.error = output || 'Tool execution failed';
            call.progressMessage = undefined;
            running.delete(toolCallId);
            emit({ type: 'tool-failed', toolCallId, toolName: call.name, error: call.error });
        } else if (output) {
            call.progressMessage = lastLine(output);
            emit({ type: 'tool-progress', toolCallId, toolName: call.name, progressMessage: call.progressMessage });
        }
    }

    private async answerPermission(
        params: JsonRecord,
        options: SendMessageOptions,
        toolCalls: Map<string, ToolCall>,
        isCancelled: () => boolean,
    ): Promise<JsonRecord> {
        const cancelledOutcome = { outcome: { outcome: 'cancelled' } };
        if (isCancelled()) {return cancelledOutcome;}
        const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
        const offered = Array.isArray(params.options) ? params.options.filter(isRecord) : [];
        const request = toPermissionRequest(toolCall);
        const handler = options.onPermissionRequest ?? denyAllPermissions;
        let result = await handler(request, { sessionId: String(params.sessionId ?? '') });
        if (result.kind === 'attributed') {result = result.result;}
        if (isCancelled()) {return cancelledOutcome;}

        const approved = isPermissionApproved(result);
        const lasting = result.kind === 'approve-for-session' || result.kind === 'approve-for-location';
        const preferred = approved ? (lasting ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always']) : ['reject_once', 'reject_always'];
        const option = preferred.map(kind => offered.find(o => o.kind === kind)).find(Boolean);

        const call = typeof toolCall.toolCallId === 'string' ? toolCalls.get(toolCall.toolCallId) : undefined;
        if (call) {
            call.permissionRequest = { kind: request.kind, timestamp: new Date() };
            call.permissionResult = { approved, timestamp: new Date(), ...(approved ? {} : { reason: result.kind }) };
        }
        return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelledOutcome;
    }
}

// ============================================================================
// Mapping helpers
// ============================================================================

function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
    if (err instanceof AcpConnectionClosedError || err instanceof AcpRpcError) {return err.message;}
    return err instanceof Error ? err.message : String(err);
}

function stringify(value: unknown): string {
    return typeof value === 'string' ? value : JSON.stringify(value);
}

function textOf(block: unknown): string | undefined {
    return isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : undefined;
}

/** Text of a tool call's `content` list (content blocks, diffs, terminals). */
function contentText(content: unknown): string | undefined {
    if (!Array.isArray(content)) {return undefined;}
    const parts: string[] = [];
    for (const item of content) {
        if (!isRecord(item)) {continue;}
        if (item.type === 'content') {
            const text = textOf(item.content);
            if (text) {parts.push(text);}
        } else if (item.type === 'diff' && typeof item.path === 'string') {
            parts.push(`Edited ${item.path}`);
        }
    }
    return parts.length ? parts.join('\n') : undefined;
}

function lastLine(text: string): string {
    const line = text.trimEnd().split('\n').pop() ?? '';
    return line.length > PROGRESS_MAX_CHARS ? line.slice(-PROGRESS_MAX_CHARS) : line;
}

/** Tool name for display: CoC bridge tools lose their MCP server prefix. */
function toolNameOf(update: JsonRecord): string {
    const title = typeof update.title === 'string' && update.title ? update.title : undefined;
    const kind = typeof update.kind === 'string' ? update.kind : undefined;
    const name = title ?? kind ?? 'tool';
    for (const prefix of [`${COC_LLM_TOOLS_MCP_SERVER_NAME}__`, `${COC_LLM_TOOLS_MCP_SERVER_NAME}_`, `mcp__${COC_LLM_TOOLS_MCP_SERVER_NAME}__`]) {
        if (name.startsWith(prefix)) {return name.slice(prefix.length);}
    }
    return name;
}

function usageFrom(update: JsonRecord, previous: TokenUsage | undefined): TokenUsage {
    const usage: TokenUsage = previous ?? {
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, turnCount: 1,
    };
    if (typeof update.used === 'number') {usage.currentTokens = update.used;}
    if (typeof update.size === 'number') {usage.tokenLimit = update.size;}
    if (isRecord(update.cost) && typeof update.cost.amount === 'number') {usage.cost = update.cost.amount;}
    return usage;
}

/** Map an ACP tool call awaiting approval onto CoC's (Copilot-shaped) permission request. */
function toPermissionRequest(toolCall: JsonRecord): PermissionRequest {
    const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined;
    const title = typeof toolCall.title === 'string' ? toolCall.title : '';
    const input = isRecord(toolCall.rawInput) ? toolCall.rawInput : {};
    const firstPath = Array.isArray(toolCall.locations) && isRecord(toolCall.locations[0]) ? toolCall.locations[0].path : undefined;
    const filePath = typeof firstPath === 'string' ? firstPath : (typeof input.path === 'string' ? input.path : '');
    let request: JsonRecord;
    switch (toolCall.kind) {
        case 'execute': {
            const command = typeof input.command === 'string' ? input.command : title;
            request = { kind: 'shell', fullCommandText: command, intention: title, commands: [], possiblePaths: [], possibleUrls: [], hasWriteFileRedirection: false, canOfferSessionApproval: false };
            break;
        }
        case 'edit': case 'delete': case 'move':
            request = { kind: 'write', fileName: filePath, intention: title, diff: '' };
            break;
        case 'read': case 'search':
            request = { kind: 'read', path: filePath, intention: title };
            break;
        case 'fetch':
            request = { kind: 'url', url: typeof input.url === 'string' ? input.url : '', intention: title };
            break;
        default:
            request = { kind: 'custom-tool', toolName: title || 'tool', toolDescription: title, args: input };
    }
    return { ...request, ...(toolCallId ? { toolCallId } : {}) } as unknown as PermissionRequest;
}

function toAcpMcpServer(serverName: string, config: MCPServerConfig, capabilities: AgentCapabilities): JsonRecord | undefined {
    if (config.enabled === false) {return undefined;}
    const pairs = (values: Record<string, string> | undefined) =>
        Object.entries(values ?? {}).map(([key, value]) => ({ name: key, value }));
    if (config.type === 'http' || config.type === 'sse') {
        if (!capabilities.mcpCapabilities?.[config.type]) {
            getSDKLogger().warn({ server: serverName, type: config.type }, 'ACP agent does not support this MCP transport; skipping server');
            return undefined;
        }
        return { type: config.type, name: serverName, url: config.url, headers: pairs(config.headers) };
    }
    if (!('command' in config)) {return undefined;}
    return { name: serverName, command: config.command, args: config.args ?? [], env: pairs(config.env) };
}

/** Prompt content: the text plus attachments (images inline when supported, otherwise as paths). */
function buildPromptBlocks(text: string, attachments: Attachment[] | undefined, imagesSupported: boolean): JsonRecord[] {
    const blocks: JsonRecord[] = [];
    const listed: string[] = [];
    for (const attachment of attachments ?? []) {
        const mimeType = IMAGE_MIME_TYPES[path.extname(attachment.path).toLowerCase()];
        if (attachment.type === 'file' && mimeType && imagesSupported) {
            try {
                blocks.push({ type: 'image', mimeType, data: fs.readFileSync(attachment.path).toString('base64') });
                continue;
            } catch {
                // Unreadable image: fall back to listing its path.
            }
        }
        listed.push(attachment.path);
    }
    const fullText = listed.length
        ? `${text}\n\nAttached files/directories:\n${listed.map(p => `- ${p}`).join('\n')}`
        : text;
    return [{ type: 'text', text: fullText }, ...blocks];
}

// ============================================================================
// Registration
// ============================================================================

/** Create an {@link AcpSDKService} for `spec` and register it under `spec.provider`. */
export function registerAcpSDKService(spec: AcpAgentSpec, serviceOptions?: AcpServiceOptions): AcpSDKService {
    const service = new AcpSDKService(spec, serviceOptions);
    sdkServiceRegistry.register(spec.provider, service);
    return service;
}
