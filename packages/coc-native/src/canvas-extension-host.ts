/**
 * One running canvas extension, hosted natively
 * (`rust/core/src/canvas_extensions/host/`): the Node child process that runs
 * the extension's JavaScript, the Copilot SDK's JSON-RPC with it, the
 * conversation as session events, the read-only `session.*` answers and the
 * loopback server for its `file://` pages. This wrapper answers what only
 * CoC's services know: the conversation, sending a message, running a tool.
 * An extension that `coc-server` runs asks the same
 * ({@link followConversation}, {@link answerCanvasExtensionCall}).
 */

import * as path from 'node:path';

import type { CanvasInstanceRequest, CanvasMcpServerList, CanvasToolMetadataResult, DiscoveredCanvasExtension } from './canvas-extensions';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeCanvasExtensionHostAddon {
    NativeCanvasExtensionHost: typeof Bindings.NativeCanvasExtensionHost;
    canvasExtIsScriptTool: typeof Bindings.canvasExtIsScriptTool;
    canvasExtScriptToolsError: typeof Bindings.canvasExtScriptToolsError;
}

let cached: NativeCanvasExtensionHostAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeCanvasExtensionHost(): NativeCanvasExtensionHostAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Partial<NativeCanvasExtensionHostAddon> | null;
    if (typeof addon?.NativeCanvasExtensionHost === 'function') {
        return (cached = addon as NativeCanvasExtensionHostAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the canvas extension host capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// ------------------------------------------------------------- script tools

/** Whether a canvas script may call this tool: registered, scriptable, read-only, not `run_tool_script`. */
export function isExtensionScriptTool(name: string): boolean {
    return loadNativeCanvasExtensionHost().canvasExtIsScriptTool(name);
}

/** Validate an extension's declared script tools. Absent is valid and means no tool access. */
export function validateExtensionScriptTools(tools: unknown): { ok: true; tools: string[] } | { ok: false; error: string } {
    const error = loadNativeCanvasExtensionHost().canvasExtScriptToolsError(JSON.stringify(tools ?? null));
    return error == null ? { ok: true, tools: [...(tools as string[] | null | undefined) ?? []] } : { ok: false, error };
}

// --------------------------------------------------------------------- host

/** One canvas an extension declared through `joinSession({ canvases })`. */
export interface ExtensionCanvasDeclaration {
    id: string;
    displayName: string;
    description: string;
    icon?: string;
    inputSchema?: Record<string, unknown>;
    actions?: { name: string; description?: string; inputSchema?: Record<string, unknown> }[];
}

export interface RpcCanvas extends Omit<ExtensionCanvasDeclaration, 'id' | 'actions'> {
    canvasId: string;
    extensionId: string;
    extensionName?: string;
    actions?: { name: string; description: string; inputSchema?: unknown }[];
}

export interface RpcOpenCanvas {
    instanceId: string;
    canvasId: string;
    extensionId: string;
    extensionName?: string;
    title?: string;
    url?: string;
    status?: string;
    input?: unknown;
}

export interface RpcExtension {
    id: string;
    name: string;
    source: 'project' | 'user' | 'plugin' | 'session';
    status: 'running' | 'dormant' | 'disabled' | 'failed' | 'starting';
    pid?: number;
}

interface SnapshotUsage {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
}

/** What a CoC conversation can tell an extension about itself. */
export interface ConversationSnapshot {
    status?: string;
    model?: string;
    turns: readonly { role: string; turnIndex: number; content: string; streaming?: boolean; tokenUsage?: SnapshotUsage }[];
    /** CoC chat mode (`ask`, `plan`, `autopilot`, ...). */
    mode?: string;
    title?: string;
    /** The title was set by the user rather than generated. */
    userNamed?: boolean;
    startTime?: Date | string;
    modifiedTime?: Date | string;
    usage?: SnapshotUsage;
}

/** The owning conversation's process output; other event types are ignored. */
export interface ConversationOutputEvent {
    type: string;
}

export interface SessionEventSource {
    /** Subscribe to the owning conversation's live output; returns an unsubscribe function. */
    subscribe(listener: (event: ConversationOutputEvent) => void): () => void;
    /** Read the owning conversation's turns and status. */
    read(): Promise<ConversationSnapshot | undefined>;
}

export interface CanvasExtensionDelivery {
    messageId: string;
    /** Appended user-turn index, or -1 when the message waits behind a running turn. */
    turnIndex: number;
    /** The user-turn text as stored in the conversation. */
    content: string;
}

/** A tool an extension registered through `joinSession({ tools })`. */
export interface ExtensionToolDeclaration {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    skipPermission?: boolean;
    overridesBuiltInTool?: boolean;
}

/** A slash command an extension registered through `joinSession({ commands })`. */
export interface ExtensionCommandDeclaration {
    name: string;
    description: string;
}

export interface CanvasExtensionOpenResult {
    title?: string;
    url?: string;
    status?: string;
}

export interface CanvasExtensionToolRequest {
    name: string;
    arguments: Record<string, unknown>;
}

export interface CanvasExtensionScriptRequest {
    code: string;
    state?: unknown;
}

/** How to run the extension's JavaScript. */
export interface CanvasExtensionRuntime {
    /** `file://` URL of the module hook that resolves `@github/copilot-sdk` to CoC's copy. */
    sdkResolverUrl: string;
    /** The installed Copilot SDK's protocol version. */
    protocolVersion: number;
}

export interface CanvasExtensionHostStartOptions<ToolResult = unknown, ScriptOutcome = unknown> {
    extension: DiscoveredCanvasExtension;
    workspaceId: string;
    processId: string;
    dataDir: string;
    log: (message: string) => void;
    /** Bound by the registry to this extension's owning conversation. */
    send: (prompt: string) => Promise<CanvasExtensionDelivery>;
    /** The owning conversation's live output, forwarded to the extension as session events. */
    events?: SessionEventSource;
    /** Canvases and open instances of the owning conversation's running extension runtimes. */
    listCanvases?: () => Promise<{ canvases: RpcCanvas[]; openCanvases: RpcOpenCanvas[] }>;
    /** Extensions discovered for the owning conversation, with their runtime status. */
    listExtensions?: () => Promise<RpcExtension[]>;
    ephemeralQuery: (question: string) => Promise<{ answer: string }>;
    runScript?: (request: CanvasExtensionScriptRequest, tools: readonly string[], signal: AbortSignal) => Promise<ScriptOutcome>;
    /** Bound by the registry to the owning workspace's MCP configuration. */
    listMcpServers?: () => Promise<CanvasMcpServerList>;
    /** Bound by the registry to the owning conversation's executable tool catalog. */
    getToolMetadata?: (signal: AbortSignal) => Promise<CanvasToolMetadataResult>;
    executeTool?: (request: CanvasExtensionToolRequest, signal: AbortSignal) => Promise<ToolResult>;
    timeoutMs?: number;
    /** Startup cancellation terminates a child that has not declared its canvases yet. */
    signal?: AbortSignal;
}

/** Output events that become session events; the host reads the conversation for the `true` ones. */
const OUTPUT_EVENTS: Record<string, boolean> = {
    'message-queued': true, chunk: false, 'tool-start': false, 'tool-complete': false, 'tool-failed': false,
    'token-usage': true, complete: true,
};

/** The snapshot fields the host uses, without the bulk of a long conversation. */
function trimmed(snapshot: ConversationSnapshot | undefined) {
    if (!snapshot) return null;
    const { startTime, modifiedTime, turns, ...rest } = snapshot;
    const lastAssistant = turns.map(turn => turn.role).lastIndexOf('assistant');
    return {
        ...rest, startTime: iso(startTime), modifiedTime: iso(modifiedTime),
        turns: turns.map(({ role, turnIndex, content, streaming, tokenUsage }, index) => ({
            role, turnIndex, streaming, tokenUsage,
            ...(role === 'user' || index === lastAssistant ? { content } : {}),
        })),
    };
}

function iso(value: Date | string | undefined): string | undefined {
    const date = value === undefined ? undefined : new Date(value);
    return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What the conversation puts out, for the extension's session events: in order, even when an event needs the conversation read first. */
export function followConversation(source: SessionEventSource, emit: (event: string, snapshot?: string) => void, failed: (error: unknown) => void): () => void {
    let unsubscribe: (() => void) | undefined;
    let output: Promise<void> = Promise.resolve();
    const follow = () => {
        unsubscribe = source.subscribe(event => {
            if (!Object.hasOwn(OUTPUT_EVENTS, event.type)) return;
            output = output.then(async () => {
                emit(JSON.stringify(event), OUTPUT_EVENTS[event.type] ? JSON.stringify(trimmed(await source.read())) : undefined);
            }).catch(failed);
            // A completed turn releases its output channel; the next turn opens a new one.
            if (event.type === 'complete') queueMicrotask(() => {
                if (!unsubscribe) return;
                unsubscribe();
                follow();
            });
        });
    };
    follow();
    return () => {
        unsubscribe?.();
        unsubscribe = undefined;
    };
}

/** What an extension may ask of this server; coc-server puts its messages into the chat itself. */
export type CanvasExtensionCallbacks = Pick<CanvasExtensionHostStartOptions, 'events' | 'listCanvases' | 'listExtensions'
    | 'ephemeralQuery' | 'runScript' | 'listMcpServers' | 'getToolMetadata' | 'executeTool'>;

/** Answers what the host asks (`HostEvent::Call`). */
export async function answerCanvasExtensionCall(callbacks: CanvasExtensionCallbacks, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    switch (method) {
        case 'read': return trimmed(await callbacks.events?.read());
        case 'ephemeralQuery': return callbacks.ephemeralQuery(params.question as string);
        case 'listCanvases': return callbacks.listCanvases?.();
        case 'listExtensions': return callbacks.listExtensions?.();
        case 'listMcpServers': return callbacks.listMcpServers?.();
        case 'getToolMetadata': return callbacks.getToolMetadata?.(signal);
        case 'executeTool': return callbacks.executeTool?.(params as unknown as CanvasExtensionToolRequest, signal);
        case 'runScript': {
            const { tools, ...request } = params;
            return callbacks.runScript?.(request as unknown as CanvasExtensionScriptRequest, tools as string[], signal);
        }
        default: throw new Error(`Unknown canvas extension callback: ${method}`);
    }
}

export class CanvasExtensionHost {
    private readonly native: Bindings.NativeCanvasExtensionHost;
    private readonly requests = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    private readonly aborts = new Map<number, AbortController>();
    private nextRequest = 1;
    /** Host events do not keep Node running; a request in flight must. */
    private keepAlive?: NodeJS.Timeout;
    private unsubscribe?: () => void;
    private disposing?: Promise<void>;
    private settleStart?: (error?: Error) => void;
    readonly declarations: ExtensionCanvasDeclaration[] = [];
    readonly tools: ExtensionToolDeclaration[] = [];
    readonly commands: ExtensionCommandDeclaration[] = [];

    /** Runs the extension and waits until it joined; a failed start leaves no process behind. */
    static async start(options: CanvasExtensionHostStartOptions, runtime: CanvasExtensionRuntime): Promise<CanvasExtensionHost> {
        options.signal?.throwIfAborted();
        let host!: CanvasExtensionHost;
        const abort = () => { void host.dispose(); };
        try {
            await new Promise<void>((resolve, reject) => {
                host = new CanvasExtensionHost(options, runtime, error => (error ? reject(error) : resolve()));
                options.signal?.addEventListener('abort', abort, { once: true });
            });
            return host;
        } finally {
            options.signal?.removeEventListener('abort', abort);
        }
    }

    private constructor(
        private readonly options: CanvasExtensionHostStartOptions,
        runtime: CanvasExtensionRuntime,
        started: (error?: Error) => void,
    ) {
        this.settleStart = started;
        const { extension, events, workspaceId, processId, dataDir, timeoutMs } = options;
        const callbacks = ['send', 'ephemeralQuery', ...(events ? ['read'] : []),
            ...(['listCanvases', 'listExtensions', 'listMcpServers', 'getToolMetadata', 'executeTool', 'runScript'] as const)
                .filter(name => options[name])];
        this.hold();
        const env = {
            ...process.env, SESSION_ID: processId, COPILOT_HOME: path.join(dataDir, 'canvas-ext', 'home'),
            ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        };
        this.native = new (loadNativeCanvasExtensionHost().NativeCanvasExtensionHost)({
            command: process.execPath,
            args: ['--import', runtime.sdkResolverUrl, extension.extensionPath],
            env: Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
            cwd: extension.cwd, workspaceId, processId, dataDir,
            extensionKey: extension.extensionKey, extensionPath: extension.extensionPath,
            generatedId: extension.generatedId, protocolVersion: runtime.protocolVersion, timeoutMs, callbacks,
        }, event => this.handleEvent(event));
        if (events) this.unsubscribe = followConversation(events, (event, snapshot) => this.native.output(event, snapshot),
            error => options.log(`[canvas-extension ${extension.extensionKey}] Canvas session event failed: ${error}`));
    }

    get running(): boolean { return this.native.running; }

    /** A `file://` page inside the extension folder is served on a private loopback port. */
    open(request: CanvasInstanceRequest): Promise<CanvasExtensionOpenResult> {
        return this.request('open', request) as Promise<CanvasExtensionOpenResult>;
    }

    invoke(request: CanvasInstanceRequest & { actionName: string }): Promise<unknown> {
        return this.request('invoke', request);
    }

    /** Revokes this extension's outstanding scripts and tool requests immediately. */
    cancelScripts(): void {
        this.native.cancelScripts();
    }

    /** Closing any instance also revokes the extension's outstanding scripts. */
    async close(request: Pick<CanvasInstanceRequest, 'canvasId' | 'instanceId'>): Promise<void> {
        await this.request('close', request);
    }

    /** Run one of the extension's `joinSession` tools. */
    callTool(request: CanvasExtensionToolRequest & { toolCallId: string }, signal?: AbortSignal): Promise<unknown> {
        return this.request('callTool', request, signal);
    }

    /** Run one of the extension's slash commands. */
    async runCommand(name: string, args: string, signal?: AbortSignal): Promise<void> {
        await this.request('runCommand', { name, args }, signal);
    }

    /** Stops the extension; resolves once its process ended. */
    dispose(): Promise<void> {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        this.disposing ??= this.request('dispose', {}).then(() => undefined);
        return this.disposing;
    }

    private request(op: string, params: object, signal?: AbortSignal): Promise<unknown> {
        const cancelled = () => (signal?.reason instanceof Error ? signal.reason : new Error('Cancelled'));
        if (signal?.aborted) return Promise.reject(cancelled());
        return new Promise((resolve, reject) => {
            const id = this.nextRequest++;
            const abort = () => { reject(cancelled()); this.native.cancel(id); };
            signal?.addEventListener('abort', abort, { once: true });
            const settled = () => signal?.removeEventListener('abort', abort);
            this.requests.set(id, {
                resolve: value => { settled(); resolve(value); },
                reject: error => { settled(); reject(error); },
            });
            this.hold();
            this.native.request(id, op, JSON.stringify(params));
        });
    }

    private hold(): void {
        this.keepAlive ??= setInterval(() => undefined, 2 ** 30);
    }

    private release(): void {
        if (this.requests.size > 0 || this.settleStart) return;
        clearInterval(this.keepAlive);
        this.keepAlive = undefined;
    }

    private handleEvent(event: Bindings.CanvasExtensionHostEvent): void {
        switch (event.kind) {
            case 'log':
                this.options.log(event.text!);
                return;
            case 'joined': {
                const joined = JSON.parse(event.text!) as Pick<CanvasExtensionHost, 'declarations' | 'tools' | 'commands'>;
                this.tools.splice(0, this.tools.length, ...joined.tools);
                this.commands.splice(0, this.commands.length, ...joined.commands);
                if (this.settleStart) this.declarations.push(...joined.declarations);
                this.started();
                return;
            }
            case 'startFailed':
                this.unsubscribe?.();
                this.unsubscribe = undefined;
                this.started(new Error(event.error!));
                return;
            case 'call':
                void this.answer(event.id!, event.method!, JSON.parse(event.text!) as Record<string, unknown>);
                return;
            case 'abort':
                this.aborts.get(event.id!)?.abort(event.error == null ? undefined : new Error(event.error));
                return;
            case 'reply': {
                const waiting = this.requests.get(event.id!);
                this.requests.delete(event.id!);
                if (event.error != null) {
                    const { message, ...details } = JSON.parse(event.error) as { message: string };
                    waiting?.reject(Object.assign(new Error(message), details));
                } else {
                    waiting?.resolve(JSON.parse(event.text!));
                }
                this.release();
                return;
            }
        }
    }

    private started(error?: Error): void {
        const settle = this.settleStart;
        this.settleStart = undefined;
        settle?.(error);
        this.release();
    }

    private async answer(id: number, method: string, params: Record<string, unknown>): Promise<void> {
        const controller = new AbortController();
        this.aborts.set(id, controller);
        try {
            const result = await (method === 'send'
                ? this.options.send(params.prompt as string)
                : answerCanvasExtensionCall(this.options, method, params, controller.signal));
            this.native.answer(id, JSON.stringify(result ?? null));
        } catch (error) {
            this.native.answer(id, undefined, messageOf(error));
        } finally {
            this.aborts.delete(id);
        }
    }
}
