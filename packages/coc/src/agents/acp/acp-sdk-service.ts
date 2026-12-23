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
 * The protocol side of a turn (handshake, session, MCP servers, prompt blocks,
 * update translation, permission options) is `AcpTurn` in coc-native (Rust), or
 * `RemoteAcpTurn`, the same turn in coc-server, with `COC_TURN_OWNER_ACP=server`.
 * This class keeps CoC's side: timers, usage, the tool bridge, tool call
 * records and the permission callback.
 *
 * Not offered by ACP v1 stable, so reported as unsupported: steering a running
 * turn, history rewind, compaction and forking.
 */

import { TurnText } from '../text-blocks';
import type { PermissionRequest } from '../copilot-cli/types';
import type {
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
import { unavailableToolInventory } from '@plusplusoneplusplus/coc-native';
import { idleTimeoutErrorMessage } from '../idle-watchdog';
import { TurnEngine } from '../turn-engine';
import { getSDKLogger } from '../logger';
import { CocToolRuntime } from '../llm-tools/coc-tool-runtime';
import { cocToolBridgeServer } from '../llm-tools/bridge-server';
import { buildCocLlmToolsHttpMcpConfig, buildCocLlmToolsMcpConfig } from '../llm-tools/mcp-config';
import {
    AcpTurn,
    acpTokenUsage,
    definedEnv,
    probeAcpAgent,
    probeRemoteAcpAgent,
    RemoteAcpTurn,
    turnOwner,
    type AcpPermissionVerdict,
    type AcpToolBridge,
    type AcpTurnHandle,
    type AcpTurnOutput,
    type StoreOwner,
} from '@plusplusoneplusplus/coc-native';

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
    /**
     * Model discovery, by the `owner` of the agent's turns. Defaults to an empty
     * list (the agent's own default).
     */
    listModels?: (owner: StoreOwner) => Promise<IModelInfo[]>;
    /** Shown when the agent cannot be started, e.g. how to install it. */
    installHint?: string;
    /** Handshake timeout for the availability probe. @default 15000 */
    probeTimeoutMs?: number;
    /**
     * Usage the agent records outside ACP, e.g. in its own session files.
     * Called once per turn, just before the prompt; the reader returns the usage
     * of the turn so far, or `undefined` when none is known. Overrides the
     * matching fields of ACP `usage_update`s. The `owner` of the agent's turns reads it.
     */
    trackUsage?: (sessionId: string, launch: AcpLaunchOptions, owner: StoreOwner) => Promise<AcpUsageReader | undefined>;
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
    /** Who runs the agent. Defaults to `COC_TURN_OWNER_ACP`, read once per process. */
    turnOwner?: StoreOwner;
}

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

/** A CoC MCP server config, as JSON, for the turn. */
interface AcpMcpServerConfig {
    name: string;
    configJson: string;
}

interface ActiveTurn {
    turn: AcpTurnHandle;
    cancel(): void;
}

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
        const args = typeof this.spec.args === 'function' ? this.spec.args({}) : this.spec.args;
        try {
            await (this.inServer() ? probeRemoteAcpAgent : probeAcpAgent)(
                { command: this.spec.command, args, env: this.agentEnv() },
                this.spec.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
            );
            this.availabilityCache = { available: true };
        } catch (err) {
            this.availabilityCache = {
                available: false,
                error: `${this.spec.displayName} is not available: ${errorText(err)}` +
                    (this.spec.installHint ? `\n${this.spec.installHint}` : ''),
            };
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
        return this.spec.listModels ? this.spec.listModels(this.owner()) : [];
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
        const launch: AcpLaunchOptions = { model: options.model, reasoningEffort: options.reasoningEffort };
        let sessionId: string | undefined;
        let failure: string | undefined;
        let cancelled = false;
        const reply = new TurnText(chunk => options.onStreamingChunk?.(chunk));
        const toolCalls = new Map<string, ToolCall>();
        const runningTools = new Set<string>();
        let tokenUsage: TokenUsage | undefined;
        let usageReader: AcpUsageReader | undefined;
        // Report each compaction once per phase; re-reported only when it changes.
        const reportedCompactions = new Map<string, string>();

        const tools = await this.registerToolBridge(options);
        let turn: AcpTurnHandle | undefined;
        let finish!: (end: { stopReason?: string } | { error: string; noLoadSession: boolean }) => void;
        const ended = new Promise<{ stopReason?: string } | { error: string; noLoadSession: boolean }>(resolve => { finish = resolve; });

        const watchdog = new TurnEngine({
            idleTimeoutMs: options.idleTimeoutMs,
            timeoutMs: options.timeoutMs,
        }, {
            onCompaction: options.onCompaction,
            // A running tool (or a pending permission prompt) is blocked, not idle.
            isIdleSuppressed: () => runningTools.size > 0,
            onIdleTimeout: () => abortHard(idleTimeoutErrorMessage(options.idleTimeoutMs ?? 0)),
            onTimeout: () => abortHard(`Request timed out after ${options.timeoutMs}ms`),
        });
        function abortHard(reason: string): void {
            failure ??= reason;
            turn?.dispose();
        }
        const cancelTurn = (): void => {
            if (cancelled) {return;}
            cancelled = true;
            turn?.cancel();
        };
        const onSignal = () => cancelTurn();
        options.signal?.addEventListener('abort', onSignal);

        const reportCompactions = async (): Promise<void> => {
            if (!usageReader?.compactions || !options.onCompaction) {return;}
            for (const event of await usageReader.compactions().catch(() => [])) {
                const key = JSON.stringify(event);
                if (reportedCompactions.get(event.id) === key) {continue;}
                reportedCompactions.set(event.id, key);
                watchdog.reportCompaction(event);
            }
        };

        /** The session is open: register the turn, then send the prompt. */
        const onOpened = async (active: AcpTurnHandle, opened: string): Promise<void> => {
            sessionId = opened;
            this.active.set(opened, { turn: active, cancel: cancelTurn });
            options.onSessionCreated?.(opened);
            if (options.onToolInventory) {await options.onToolInventory(unavailableToolInventory(provider));}
            if (cancelled) {
                active.dispose();
                return;
            }
            usageReader = await this.startUsageTracking(opened, launch);
            if (usageReader) {
                const reader = usageReader;
                watchdog.startUsagePolling({
                    callback: options.onTokenUsage,
                    read: () => {
                        void reportCompactions();
                        return reader.read();
                    },
                    intervalMs: this.serviceOptions.usagePollIntervalMs,
                    onError: err => getSDKLogger().debug({ provider, error: errorText(err) }, 'ACP mid-turn usage read failed'),
                });
            }
            watchdog.start();
            active.prompt(options.prompt, (options.attachments ?? []).map(a => ({ path: a.path, type: a.type })));
        };

        const onOutput = (active: AcpTurnHandle, output: AcpTurnOutput): void => {
            switch (output.kind) {
                case 'skippedServer':
                    getSDKLogger().warn({ server: output.name, type: output.transport }, 'ACP agent does not support this MCP transport; skipping server');
                    return;
                case 'loadFailed':
                    getSDKLogger().warn({ provider, sessionId: options.sessionId, error: output.message },
                        'ACP session/load failed; starting a new session');
                    return;
                case 'opened':
                    onOpened(active, output.sessionId ?? '').catch(err => abortHard(`${name} error: ${errorText(err)}`));
                    return;
                case 'activity':
                    watchdog.resetIdleTimer();
                    return;
                case 'text':
                    reply.append(output.text ?? '', output.newBlock ?? false);
                    return;
                case 'usage':
                    tokenUsage = acpTokenUsage(output, tokenUsage);
                    return;
                case 'permission':
                    this.answerPermission(active, output, options, toolCalls, () => cancelled);
                    return;
                case 'ended':
                    finish({ stopReason: output.stopReason });
                    return;
                case 'error':
                    finish({ error: output.message ?? '', noLoadSession: output.noLoadSession ?? false });
                    return;
                default:
                    handleToolOutput(output, options, toolCalls, runningTools);
            }
        };

        try {
            const args = typeof this.spec.args === 'function' ? this.spec.args(launch) : this.spec.args;
            turn = new (this.inServer() ? RemoteAcpTurn : AcpTurn)({
                agent: { command: this.spec.command, args, cwd, env: this.agentEnv(options.environmentVariables) },
                cwd,
                sessionId: options.sessionId,
                strictResume: options.strictSessionResume ?? false,
                systemText: options.systemMessage?.content?.trim() ?? '',
                mcpServers: toMcpServerConfigs(options.mcpServers),
                bridge: tools?.bridge,
            }, output => onOutput(turn!, output));
            if (options.signal?.aborted) {cancelTurn();}

            const end = await ended;
            watchdog.stopUsagePolling();
            reply.finish();
            if ('error' in end) {
                if (failure) {return { success: false, error: failure, sessionId };}
                if (end.noLoadSession) {
                    return { success: false, error: `${name} cannot resume sessions (no loadSession capability)`, sessionId: options.sessionId };
                }
                if (cancelled) {return { success: false, error: 'Request aborted', sessionId };}
                getSDKLogger().error({ provider, sessionId, error: end.error }, 'ACP sendMessage failed');
                return { success: false, error: `${name} error: ${end.error}`, sessionId };
            }
            await reportCompactions();
            const tracked = usageReader ? await usageReader.read().catch(() => undefined) : undefined;
            if (tracked) {tokenUsage = { ...tokenUsage, ...tracked };}

            if (failure) {return { success: false, error: failure, sessionId };}
            if (cancelled || end.stopReason === 'cancelled') {return { success: false, error: 'Request aborted', sessionId };}
            return {
                success: true,
                response: reply.response,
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
            watchdog.cleanup();
            options.signal?.removeEventListener('abort', onSignal);
            tools?.cleanup();
            turn?.dispose();
            if (sessionId && this.active.get(sessionId)?.turn === turn) {this.active.delete(sessionId);}
        }
    }

    private async startUsageTracking(sessionId: string, launch: AcpLaunchOptions): Promise<AcpUsageReader | undefined> {
        if (!this.spec.trackUsage) {return undefined;}
        try {
            return await this.spec.trackUsage(sessionId, launch, this.owner());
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
        turn.turn.dispose();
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
        for (const active of this.active.values()) {active.turn.dispose();}
        this.active.clear();
        this.availabilityCache = null;
    }

    public dispose(): void {
        this.disposed = true;
        void this.cleanup();
    }

    // ── Internals ────────────────────────────────────────────────────────────

    /** The process that runs the agent. */
    private owner(): StoreOwner {
        return this.serviceOptions.turnOwner ?? turnOwner('acp');
    }

    /** Whether coc-server runs the agent; then it never runs here. */
    private inServer(): boolean {
        return this.owner() === 'server';
    }

    /** The agent's whole environment. */
    private agentEnv(extraEnv?: Record<string, string>): Record<string, string> {
        return definedEnv(this.spec.env || extraEnv ? { ...process.env, ...this.spec.env, ...extraEnv } : process.env);
    }

    /**
     * Serve the chat's CoC LLM tools over the bridge; the turn offers the
     * agent the HTTP form when it takes HTTP MCP servers, else the stdio child.
     */
    private async registerToolBridge(options: SendMessageOptions): Promise<{ bridge: AcpToolBridge; cleanup: () => void } | undefined> {
        if (!options.tools?.length) {return undefined;}
        const runtime = new CocToolRuntime(options.tools, { sessionId: options.sessionId });
        const registration = await cocToolBridgeServer.register(runtime);
        const http = buildCocLlmToolsHttpMcpConfig(registration);
        const stdio = buildCocLlmToolsMcpConfig({ endpoint: registration.endpoint, token: registration.token });
        return {
            bridge: {
                httpUrl: http.url,
                httpHeaders: pairs(http.headers),
                command: stdio.command,
                args: stdio.args,
                env: pairs(stdio.env),
            },
            cleanup: () => {
                registration.unregister();
                runtime.dispose();
            },
        };
    }

    private answerPermission(
        active: AcpTurnHandle,
        output: AcpTurnOutput,
        options: SendMessageOptions,
        toolCalls: Map<string, ToolCall>,
        isCancelled: () => boolean,
    ): void {
        const ask = output.ask ?? 0;
        const decide = async (): Promise<AcpPermissionVerdict | undefined> => {
            if (isCancelled()) {return undefined;}
            const request = JSON.parse(output.request ?? '{}') as PermissionRequest;
            const handler = options.onPermissionRequest ?? denyAllPermissions;
            let result = await handler(request, { sessionId: output.sessionId ?? '' });
            if (result.kind === 'attributed') {result = result.result;}
            if (isCancelled()) {return undefined;}
            const approved = isPermissionApproved(result);
            const call = output.toolCallId ? toolCalls.get(output.toolCallId) : undefined;
            if (call) {
                call.permissionRequest = { kind: request.kind, timestamp: new Date() };
                call.permissionResult = { approved, timestamp: new Date(), ...(approved ? {} : { reason: result.kind }) };
            }
            return { approved, lasting: result.kind === 'approve-for-session' || result.kind === 'approve-for-location' };
        };
        decide().then(
            verdict => active.answer(ask, verdict),
            err => {
                getSDKLogger().warn({ provider: this.spec.provider, error: errorText(err) }, 'ACP permission handler failed');
                active.answer(ask, { approved: false, lasting: false });
            },
        );
    }
}

// ============================================================================
// Mapping helpers
// ============================================================================

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function pairs(values: Record<string, string> | undefined): { name: string; value: string }[] {
    return Object.entries(values ?? {}).map(([name, value]) => ({ name, value }));
}

/** Tool outputs from the turn onto CoC's tool calls and events. */
function handleToolOutput(
    output: AcpTurnOutput,
    options: SendMessageOptions,
    toolCalls: Map<string, ToolCall>,
    running: Set<string>,
): void {
    const toolCallId = output.toolCallId;
    if (!toolCallId) {return;}
    const emit = (event: ToolEvent) => options.onToolEvent?.(event);
    if (output.kind === 'toolStart') {
        const parameters = output.parameters ? JSON.parse(output.parameters) as Record<string, unknown> : undefined;
        const call: ToolCall = {
            id: toolCallId,
            name: output.toolName ?? 'tool',
            status: 'running',
            startTime: new Date(),
            args: parameters ?? {},
        };
        toolCalls.set(toolCallId, call);
        running.add(toolCallId);
        emit({ type: 'tool-start', toolCallId, toolName: call.name, parameters });
        return;
    }
    const call = toolCalls.get(toolCallId);
    if (!call) {return;}
    switch (output.kind) {
        case 'toolInput':
            if (output.parameters) {call.args = JSON.parse(output.parameters) as Record<string, unknown>;}
            return;
        case 'toolProgress':
            call.progressMessage = output.message ?? '';
            emit({ type: 'tool-progress', toolCallId, toolName: call.name, progressMessage: call.progressMessage });
            return;
        case 'toolCompleted':
            call.status = 'completed';
            call.endTime = new Date();
            call.result = output.result ?? '';
            call.progressMessage = undefined;
            running.delete(toolCallId);
            emit({ type: 'tool-complete', toolCallId, toolName: call.name, result: call.result });
            return;
        case 'toolFailed':
            call.status = 'failed';
            call.endTime = new Date();
            call.error = output.message ?? '';
            call.progressMessage = undefined;
            running.delete(toolCallId);
            emit({ type: 'tool-failed', toolCallId, toolName: call.name, error: call.error });
            return;
        default:
    }
}

/** CoC MCP configs for the turn; Rust maps them to ACP `McpServer` entries. */
function toMcpServerConfigs(servers: Record<string, MCPServerConfig> | undefined): AcpMcpServerConfig[] {
    return Object.entries(servers ?? {}).map(([name, config]) => ({ name, configJson: JSON.stringify(config) }));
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
