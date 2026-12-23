/**
 * One running canvas extension, hosted natively
 * (`rust/core/src/canvas_extensions/host/`): the Node child process that runs
 * the extension's JavaScript, the Copilot SDK's JSON-RPC with it, the
 * conversation as session events, the read-only `session.*` answers and the
 * loopback server for its `file://` pages. This wrapper answers what only
 * CoC's services know: the conversation, sending a message, running a tool.
 * The host itself runs in this process, or in `coc-server` when that owns it
 * ({@link StartCanvasExtensionChild}).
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

/** The host as the wrapper uses it; the addon's, or one that `coc-server` runs. */
export type CanvasExtensionChild = Pick<Bindings.NativeCanvasExtensionHost,
    'running' | 'request' | 'cancel' | 'answer' | 'output' | 'cancelScripts'>;

/** Starts the host. `env` is what the extension gets on top of this process's environment. */
export type StartCanvasExtensionChild =
    (start: Bindings.CanvasExtensionHostStart, onEvent: (event: Bindings.CanvasExtensionHostEvent) => void) => CanvasExtensionChild;

const startInProcess: StartCanvasExtensionChild = ({ env, ...start }, onEvent) =>
    new (loadNativeCanvasExtensionHost().NativeCanvasExtensionHost)({
        ...start,
        env: Object.entries({ ...process.env, ...Object.fromEntries(env) }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    }, onEvent);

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

export class CanvasExtensionHost {
    private readonly native: CanvasExtensionChild;
    private readonly requests = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    private readonly aborts = new Map<number, AbortController>();
    private nextRequest = 1;
    /** Host events do not keep Node running; a request in flight must. */
    private keepAlive?: NodeJS.Timeout;
    private unsubscribe?: () => void;
    private disposing?: Promise<void>;
    /** Process output is handed over in order even when a step has to read the conversation. */
    private output: Promise<void> = Promise.resolve();
    private settleStart?: (error?: Error) => void;
    readonly declarations: ExtensionCanvasDeclaration[] = [];
    readonly tools: ExtensionToolDeclaration[] = [];
    readonly commands: ExtensionCommandDeclaration[] = [];

    /** Runs the extension and waits until it joined; a failed start leaves no process behind. */
    static async start(options: CanvasExtensionHostStartOptions, runtime: CanvasExtensionRuntime,
        startChild: StartCanvasExtensionChild = startInProcess): Promise<CanvasExtensionHost> {
        options.signal?.throwIfAborted();
        let host!: CanvasExtensionHost;
        const abort = () => { void host.dispose(); };
        try {
            await new Promise<void>((resolve, reject) => {
                host = new CanvasExtensionHost(options, runtime, startChild, error => (error ? reject(error) : resolve()));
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
        startChild: StartCanvasExtensionChild,
        started: (error?: Error) => void,
    ) {
        this.settleStart = started;
        const { extension, events, workspaceId, processId, dataDir, timeoutMs } = options;
        const callbacks = ['send', 'ephemeralQuery', ...(events ? ['read'] : []),
            ...(['listCanvases', 'listExtensions', 'listMcpServers', 'getToolMetadata', 'executeTool', 'runScript'] as const)
                .filter(name => options[name])];
        this.hold();
        this.native = startChild({
            command: process.execPath,
            args: ['--import', runtime.sdkResolverUrl, extension.extensionPath],
            env: [
                ['SESSION_ID', processId],
                ['COPILOT_HOME', path.join(dataDir, 'canvas-ext', 'home')],
                ...(process.versions.electron ? [['ELECTRON_RUN_AS_NODE', '1']] : []),
            ],
            cwd: extension.cwd, workspaceId, processId, dataDir,
            extensionKey: extension.extensionKey, extensionPath: extension.extensionPath,
            generatedId: extension.generatedId, protocolVersion: runtime.protocolVersion, timeoutMs, callbacks,
        }, event => this.handleEvent(event));
        if (events) this.follow(events);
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

    private follow(source: SessionEventSource): void {
        this.unsubscribe = source.subscribe(event => {
            if (!Object.hasOwn(OUTPUT_EVENTS, event.type)) return;
            this.output = this.output.then(async () => {
                const snapshot = OUTPUT_EVENTS[event.type] ? JSON.stringify(trimmed(await source.read())) : undefined;
                this.native.output(JSON.stringify(event), snapshot);
            }).catch(error => this.options.log(
                `[canvas-extension ${this.options.extension.extensionKey}] Canvas session event failed: ${error}`));
            // A completed turn releases its output channel; the next turn opens a new one.
            if (event.type === 'complete') queueMicrotask(() => {
                if (!this.unsubscribe) return;
                this.unsubscribe();
                this.follow(source);
            });
        });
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
            const result = await this.callback(method, params, controller.signal);
            this.native.answer(id, JSON.stringify(result ?? null));
        } catch (error) {
            this.native.answer(id, undefined, messageOf(error));
        } finally {
            this.aborts.delete(id);
        }
    }

    private async callback(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
        const { options } = this;
        switch (method) {
            case 'read': return trimmed(await options.events?.read());
            case 'send': return options.send(params.prompt as string);
            case 'ephemeralQuery': return options.ephemeralQuery(params.question as string);
            case 'listCanvases': return options.listCanvases?.();
            case 'listExtensions': return options.listExtensions?.();
            case 'listMcpServers': return options.listMcpServers?.();
            case 'getToolMetadata': return options.getToolMetadata?.(signal);
            case 'executeTool': return options.executeTool?.(params as unknown as CanvasExtensionToolRequest, signal);
            case 'runScript': {
                const { tools, ...request } = params;
                return options.runScript?.(request as unknown as CanvasExtensionScriptRequest, tools as string[], signal);
            }
            default: throw new Error(`Unknown canvas extension callback: ${method}`);
        }
    }
}
