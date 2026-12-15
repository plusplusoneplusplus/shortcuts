import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { randomUUID } from 'crypto';
import { constants as fsConstants, promises as fs } from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { pathToFileURL } from 'url';
import {
    createMessageConnection, ErrorCodes, ResponseError, StreamMessageReader, StreamMessageWriter,
    type MessageConnection,
} from 'vscode-jsonrpc/node';
import type { CanvasDeclaration } from '@github/copilot-sdk';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { DiscoveredCanvasExtension } from './discovery';
import { validateExtensionScriptTools } from './script-tools';
import type { OwnerToolScriptRequest, OwnerToolScriptOutcome } from '../canvas/owner-tool-script-service';
import type { CanvasMcpServerList } from './mcp-server-list';
import type { CanvasToolMetadataResult } from './tool-metadata';
import type { CanvasToolRequest, CanvasToolResult } from './tools';
import { sessionWorkspacePath } from './session-workspace';
import { FileCanvasServer } from './file-canvas-server';
import { SessionEventBridge, type SessionEventSource } from './session-events';
import { SESSION_RPC_METHODS, type RpcCanvas, type RpcExtension, type RpcOpenCanvas, type SessionRpcContext } from './session-rpc';

const bundledRequire = createRequire(__filename);
const loggedUnknownMethods = new Set<string>();

export interface CanvasExtensionHostOptions {
    config: Pick<CLIConfig, 'canvasExtensions'>;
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
    runScript?: (request: OwnerToolScriptRequest, tools: readonly string[], signal: AbortSignal) => Promise<OwnerToolScriptOutcome>;
    /** Bound by the registry to the owning workspace's MCP configuration. */
    listMcpServers?: () => Promise<CanvasMcpServerList>;
    /** Bound by the registry to the owning conversation's executable tool catalog. */
    getToolMetadata?: (signal: AbortSignal) => Promise<CanvasToolMetadataResult>;
    executeTool?: (request: CanvasToolRequest, signal: AbortSignal) => Promise<CanvasToolResult>;
    timeoutMs?: number;
    /** Startup cancellation terminates a child that has not declared its canvases yet. */
    signal?: AbortSignal;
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

export interface CanvasInstanceRequest {
    canvasId: string;
    instanceId: string;
    input?: Record<string, unknown>;
}

export interface CanvasExtensionOpenResult {
    title?: string;
    url?: string;
    status?: string;
}

/** Canvas runtime only. Provider clients and sessions are never involved. */
export class CanvasExtensionHost {
    private readonly child: ChildProcessWithoutNullStreams;
    private readonly connection: MessageConnection;
    private readonly exited: Promise<void>;
    private stopped = false;
    private scriptTools?: string[];
    private readonly scripts = new Map<string, AbortController>();
    private stopPromise?: Promise<void>;
    private readonly events: SessionEventBridge;
    private workspacePath?: string;
    private readonly files: FileCanvasServer;
    private rejectReady!: (error: Error) => void;
    private resolveReady!: (declarations: CanvasDeclaration[]) => void;
    private readonly ready = new Promise<CanvasDeclaration[]>((resolve, reject) => {
        this.resolveReady = resolve;
        this.rejectReady = reject;
    });
    readonly declarations: CanvasDeclaration[] = [];
    readonly tools: ExtensionToolDeclaration[] = [];
    readonly commands: ExtensionCommandDeclaration[] = [];
    private hooks = false;
    private readonly pending = new Map<string, { resolve: (value: { result?: unknown; error?: string }) => void }>();

    static async start(options: CanvasExtensionHostOptions): Promise<CanvasExtensionHost> {
        if (!options.config.canvasExtensions?.enabled) throw new Error('Canvas extensions are disabled');
        options.signal?.throwIfAborted();
        const host = new CanvasExtensionHost(options);
        const abort = () => { void host.dispose().catch(error => options.log(`Canvas startup cleanup failed: ${error}`)); };
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) abort();
        try {
            host.declarations.push(...await host.withDeadline(host.ready));
            return host;
        } catch (error) {
            try { await host.dispose(); } catch (cleanupError) { options.log(`Canvas startup cleanup failed: ${cleanupError}`); }
            throw error;
        } finally { options.signal?.removeEventListener('abort', abort); }
    }

    private constructor(private readonly options: CanvasExtensionHostOptions) {
        this.files = new FileCanvasServer(path.dirname(options.extension.extensionPath));
        this.child = spawn(process.execPath, [
            '--import', pathToFileURL(path.join(__dirname, 'coc-sdk-resolver.mjs')).href,
            options.extension.extensionPath,
        ], {
            cwd: options.extension.cwd,
            env: {
                ...process.env,
                SESSION_ID: options.processId,
                COPILOT_HOME: path.join(options.dataDir, 'canvas-ext', 'home'),
                ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
            },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        this.connection = createMessageConnection(
            new StreamMessageReader(this.child.stdout), new StreamMessageWriter(this.child.stdin),
        );
        this.exited = new Promise(resolve => {
            this.child.once('close', (code, signal) => {
                this.fail(new Error(`Canvas extension exited (${signal ?? code})`));
                resolve();
            });
        });
        this.child.once('error', error => {
            this.fail(error);
            void this.dispose();
        });
        this.child.stderr.setEncoding('utf8');
        this.child.stderr.on('data', (chunk: string) => this.log(chunk.trimEnd()));
        this.connection.onError(([error]) => {
            this.fail(error);
            void this.dispose();
        });
        this.connection.onClose(() => {
            this.fail(new Error('Canvas extension connection closed'));
            void this.dispose();
        });
        this.connection.onRequest((method, params, token) => {
            const controller = new AbortController();
            token.onCancellationRequested(() => controller.abort(new Error('Request cancelled')));
            return this.handleRequest(method, params, controller.signal);
        });
        this.connection.listen();
        // Without a conversation stream the bridge still carries tool and command requests.
        this.events = new SessionEventBridge(options.events ?? { subscribe: () => () => {}, read: async () => undefined }, event => {
            // A child that exits mid-turn rejects the write (EPIPE); exit handling already fails the host.
            if (!this.stopped) this.connection.sendNotification('session.event', { sessionId: options.processId, event })
                .catch(error => this.log(`Canvas extension session event was not delivered: ${error}`));
        }, message => this.log(message), (hookType, input) => this.runHook(hookType, input));
    }

    get running(): boolean { return !this.stopped; }

    /** A `file://` page inside the extension folder is served on a private loopback port. */
    async open(request: CanvasInstanceRequest): Promise<CanvasExtensionOpenResult> {
        const result = await this.request<CanvasExtensionOpenResult>('canvas.open', request);
        return result?.url ? { ...result, url: await this.files.resolve(result.url) } : result;
    }

    invoke(request: CanvasInstanceRequest & { actionName: string }): Promise<unknown> {
        return this.request('canvas.action.invoke', request);
    }

    /** Closing any instance revokes this extension host's outstanding scripts immediately. */
    cancelScripts(): void {
        for (const controller of this.scripts.values()) controller.abort();
    }

    close(request: Pick<CanvasInstanceRequest, 'canvasId' | 'instanceId'>): Promise<void> {
        this.cancelScripts();
        return this.request('canvas.close', request);
    }

    dispose(): Promise<void> {
        if (this.stopPromise) return this.stopPromise;
        this.fail(new Error('Canvas extension stopped'));
        this.events.dispose();
        this.files.dispose();
        for (const waiter of this.pending.values()) waiter.resolve({ error: 'Canvas extension stopped' });
        this.pending.clear();
        this.stopPromise = (async () => {
            if (this.child.exitCode !== null || this.child.signalCode !== null) return;
            this.child.kill();
            const timer = setTimeout(() => this.child.kill('SIGKILL'), 2000);
            try { await this.exited; } finally { clearTimeout(timer); }
        })();
        return this.stopPromise;
    }

    private request<T>(method: string, params: object): Promise<T> {
        if (this.stopped) return Promise.reject(new Error('Canvas extension is not running'));
        return this.withDeadline(this.connection.sendRequest<T>(method, {
            ...params,
            sessionId: this.options.processId,
            extensionId: this.options.extension.extensionKey,
            session: { workingDirectory: this.options.extension.cwd },
        }), method === 'canvas.action.invoke' ? 360_000 : undefined);
    }

    private async handleRequest(method: string, raw: unknown, signal?: AbortSignal): Promise<unknown> {
        if (method === 'connect' || method === 'ping') {
            // This internal module is read from the exact installed SDK, keeping its pin authoritative.
            const sdkDirectory = path.dirname(bundledRequire.resolve('@github/copilot-sdk'));
            const { getSdkProtocolVersion } = bundledRequire(path.join(sdkDirectory, 'sdkProtocolVersion.js'));
            return { protocolVersion: getSdkProtocolVersion() };
        }
        if (method.startsWith('coc.toolScripts.v1.')) return this.handleToolScript(method, raw);
        const supported = ['session.resume', 'session.log', 'session.send', 'session.ui.ephemeralQuery', 'session.mcp.list',
            ...(this.options.events ? ['session.sendAndWait', ...Object.keys(SESSION_RPC_METHODS)] : []),
            'session.tools.handlePendingToolCall', 'session.commands.handlePendingCommand',
            'session.tools.getCurrentMetadata', 'session.tools.initializeAndValidate', 'session.tools.execute'];
        if (!supported.includes(method)) {
            const key = `${this.options.extension.extensionKey}\0${method}`;
            if (!loggedUnknownMethods.has(key)) {
                loggedUnknownMethods.add(key);
                this.log(`Unsupported JSON-RPC method: ${method}`);
            }
            throw new ResponseError(ErrorCodes.MethodNotFound, `Method not found: ${method}`);
        }
        if (!raw || typeof raw !== 'object' || !('sessionId' in raw)
            || raw.sessionId !== this.options.processId) {
            throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid canvas extension sessionId');
        }
        const params = raw as Record<string, unknown>;
        if (method === 'session.resume') {
            const canvases = params.canvases ?? [];
            if (!Array.isArray(canvases) || canvases.some(canvas => !canvas
                || typeof canvas.id !== 'string' || typeof canvas.displayName !== 'string'
                || typeof canvas.description !== 'string')) {
                throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid canvas declarations');
            }
            try {
                const sessionRoot = sessionWorkspacePath(this.options.dataDir, this.options);
                const generatedId = this.options.extension.generatedId;
                const workspacePath = generatedId ? path.join(sessionRoot, 'generated', generatedId) : sessionRoot;
                await fs.mkdir(workspacePath, { recursive: true });
                await fs.access(workspacePath, fsConstants.W_OK);
                this.captureRegistrations(params);
                this.resolveReady(canvases);
                this.workspacePath = workspacePath;
                // The CLI runs sessionStart hooks once the session is up; the reply must go out first.
                setImmediate(() => this.runHook('sessionStart', { source: 'new' }));
                return { sessionId: this.options.processId, capabilities: {}, workspacePath };
            } catch (error) {
                this.rejectReady(error instanceof Error ? error : new Error(String(error)));
                throw error;
            }
        }
        if (this.options.events && Object.prototype.hasOwnProperty.call(SESSION_RPC_METHODS, method)) return SESSION_RPC_METHODS[method](this.rpcContext());
        if (method === 'session.tools.handlePendingToolCall' || method === 'session.commands.handlePendingCommand') {
            const waiter = typeof params.requestId === 'string' ? this.pending.get(params.requestId) : undefined;
            if (!waiter) return { success: false };
            this.pending.delete(params.requestId as string);
            waiter.resolve({ result: params.result, ...(typeof params.error === 'string' ? { error: params.error } : {}) });
            return { success: true };
        }
        if (method === 'session.mcp.list') {
            if (!this.options.listMcpServers) throw new Error('Canvas extension MCP server list is unavailable');
            return this.options.listMcpServers();
        }
        if (method === 'session.tools.getCurrentMetadata' || method === 'session.tools.initializeAndValidate') {
            if (!this.options.getToolMetadata) throw new Error('Canvas extension tool metadata is unavailable');
            const metadata = await this.toolRequest(signal => this.options.getToolMetadata!(signal));
            return method === 'session.tools.initializeAndValidate' ? {} : metadata;
        }
        if (method === 'session.tools.execute') {
            if (typeof params.name !== 'string' || !params.name || !params.arguments
                || typeof params.arguments !== 'object' || Array.isArray(params.arguments)) {
                throw new ResponseError(ErrorCodes.InvalidParams, 'Expected tool name and object arguments');
            }
            if (!this.options.executeTool) throw new Error('Canvas extension tool execution is unavailable');
            return this.toolRequest(signal => this.options.executeTool!({
                name: params.name as string, arguments: params.arguments as Record<string, unknown>,
            }, signal), 300_000);
        }
        const field = method === 'session.log' ? 'message' : method.startsWith('session.send') ? 'prompt' : 'question';
        if (typeof params[field] !== 'string') {
            throw new ResponseError(ErrorCodes.InvalidParams, `Expected ${field}`);
        }
        if (method === 'session.log') {
            this.log(params.message as string);
            return { eventId: randomUUID() };
        }
        if (method === 'session.send') {
            const { messageId } = await this.options.send(params.prompt as string);
            return { messageId };
        }
        if (method === 'session.sendAndWait') {
            const delivery = this.options.send(params.prompt as string);
            return this.events.waitForReply(delivery, signal);
        }
        return this.options.ephemeralQuery(params.question as string);
    }

    /**
     * Run one of the extension's `joinSession` tools the way the CLI does: an
     * `external_tool.requested` event, answered by `session.tools.handlePendingToolCall`.
     */
    async callTool(request: { name: string; arguments: Record<string, unknown>; toolCallId: string }, signal?: AbortSignal): Promise<unknown> {
        if (!this.tools.some(tool => tool.name === request.name)) throw new Error(`Unknown extension tool: ${request.name}`);
        const requestId = randomUUID();
        const outcome = this.awaitPending(requestId, signal, 300_000);
        this.events.publish('external_tool.requested', {
            requestId, sessionId: this.options.processId, toolCallId: request.toolCallId, toolName: request.name,
            arguments: request.arguments, workingDirectory: this.options.extension.cwd, hasHandler: true,
        });
        try {
            const { result, error } = await outcome;
            if (error !== undefined) throw new Error(error);
            return result ?? '';
        } finally {
            this.events.publish('external_tool.completed', { requestId }, true);
        }
    }

    /** Run one of the extension's slash commands: `command.execute`, answered by `handlePendingCommand`. */
    async runCommand(name: string, args: string, signal?: AbortSignal): Promise<void> {
        if (!this.commands.some(command => command.name === name)) throw new Error(`Unknown extension command: ${name}`);
        const requestId = randomUUID();
        const outcome = this.awaitPending(requestId, signal, 360_000);
        this.events.publish('command.execute', {
            requestId, command: `/${name}${args ? ` ${args}` : ''}`, commandName: name, args,
        }, true);
        try {
            const { error } = await outcome;
            if (error !== undefined) throw new Error(error);
        } finally {
            this.events.publish('command.completed', { requestId }, true);
        }
    }

    private awaitPending(requestId: string, signal: AbortSignal | undefined, timeoutMs: number) {
        if (this.stopped) return Promise.reject(new Error('Canvas extension is not running'));
        return new Promise<{ result?: unknown; error?: string }>((resolve, reject) => {
            const timer = setTimeout(() => finish(new Error('Canvas extension did not answer in time')), timeoutMs);
            const abort = () => finish(signal?.reason instanceof Error ? signal.reason : new Error('Cancelled'));
            const finish = (error?: Error, value?: { result?: unknown; error?: string }) => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', abort);
                this.pending.delete(requestId);
                if (error) reject(error); else resolve(value!);
            };
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted) return abort();
            this.pending.set(requestId, { resolve: value => finish(undefined, value) });
        });
    }

    /** Hooks observe CoC's turn; their outputs cannot change CoC's prompt or tool decisions. */
    private runHook(hookType: string, input: Record<string, unknown>): void {
        if (!this.hooks || this.stopped) return;
        void this.withDeadline(this.connection.sendRequest('hooks.invoke', {
            sessionId: this.options.processId, hookType,
            input: { sessionId: this.options.processId, timestamp: Date.now(), cwd: this.options.extension.cwd, ...input },
        }), 30_000).catch(error => this.log(`Canvas extension ${hookType} hook failed: ${error}`));
    }

    private captureRegistrations(params: Record<string, unknown>): void {
        const tools = Array.isArray(params.tools) ? params.tools : [];
        this.tools.splice(0, this.tools.length, ...tools.filter((tool): tool is Record<string, unknown> => !!tool
            && typeof tool === 'object' && typeof tool.name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(tool.name)
            && tool.hasHandler !== false)
            .map(tool => ({
                name: tool.name as string,
                ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
                ...(tool.parameters && typeof tool.parameters === 'object' ? { parameters: tool.parameters as Record<string, unknown> } : {}),
                ...(tool.skipPermission === true ? { skipPermission: true } : {}),
                ...(tool.overridesBuiltInTool === true ? { overridesBuiltInTool: true } : {}),
            })));
        const commands = Array.isArray(params.commands) ? params.commands : [];
        this.commands.splice(0, this.commands.length, ...commands.filter((command): command is Record<string, unknown> => !!command
            && typeof command === 'object' && typeof command.name === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(command.name))
            .map(command => ({ name: command.name as string, description: typeof command.description === 'string' ? command.description : '' })));
        this.hooks = params.hooks === true;
    }

    private rpcContext(): SessionRpcContext {
        const { options } = this;
        return {
            sessionId: options.processId,
            workingDirectory: options.extension.cwd,
            workspacePath: () => this.workspacePath,
            read: () => options.events!.read(),
            ...(options.listCanvases ? { listCanvases: options.listCanvases } : {}),
            ...(options.listExtensions ? { listExtensions: options.listExtensions } : {}),
            ...(options.listMcpServers ? { listMcpServers: options.listMcpServers } : {}),
        };
    }

    private async toolRequest<T>(callback: (signal: AbortSignal) => Promise<T>, timeoutMs = 30_000): Promise<T> {
        if (this.stopped) throw new Error('Canvas extension is not running');
        if (this.scripts.size >= 4) throw new Error('Canvas extension has too many pending tool requests');
        const id = randomUUID();
        const controller = new AbortController();
        this.scripts.set(id, controller);
        const timer = setTimeout(() => controller.abort(new Error('Extension tool request timed out')), timeoutMs);
        let abort: (() => void) | undefined;
        try {
            return await Promise.race([
                callback(controller.signal),
                new Promise<never>((_, reject) => {
                    abort = () => reject(controller.signal.reason);
                    controller.signal.addEventListener('abort', abort, { once: true });
                    if (controller.signal.aborted) abort();
                }),
            ]);
        } finally {
            clearTimeout(timer);
            if (abort) controller.signal.removeEventListener('abort', abort);
            this.scripts.delete(id);
        }
    }

    /**
     * CoC-owned RPC, not a GitHub SDK API. register: {sessionId, tools};
     * run: {sessionId, requestId, code, state?}; cancel: {sessionId, requestId}.
     * Ownership and permissions come from this host, never the payload.
     */
    private async handleToolScript(method: string, raw: unknown): Promise<unknown> {
        const action = method.slice('coc.toolScripts.v1.'.length);
        const fields = action === 'register' ? ['sessionId', 'tools']
            : action === 'run' ? ['sessionId', 'requestId', 'code', 'state']
            : action === 'cancel' ? ['sessionId', 'requestId'] : undefined;
        if (!fields) throw new ResponseError(ErrorCodes.MethodNotFound, `Method not found: ${method}`);
        if (this.stopped || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid tool script request');
        }
        const params = raw as Record<string, unknown>;
        if (params.sessionId !== this.options.processId || Object.keys(params).some(key => !fields.includes(key))) {
            throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid tool script identity or fields');
        }
        if (action === 'register') {
            if (this.scriptTools) throw new ResponseError(ErrorCodes.InvalidParams, 'Tool script declaration is already registered');
            const declaration = validateExtensionScriptTools(params.tools);
            if (!declaration.ok) throw new ResponseError(ErrorCodes.InvalidParams, declaration.error);
            this.scriptTools = declaration.tools;
            return { version: 1 };
        }
        if (typeof params.requestId !== 'string' || !params.requestId || params.requestId.length > 128) {
            throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid tool script requestId');
        }
        if (action === 'cancel') {
            this.scripts.get(params.requestId)?.abort();
            return {};
        }
        if (typeof params.code !== 'string' || !params.code.trim() || Buffer.byteLength(params.code, 'utf8') > 256 * 1024) {
            throw new ResponseError(ErrorCodes.InvalidParams, 'Tool script code must be non-empty and at most 256 KiB');
        }
        if (!this.scriptTools || !this.options.runScript) {
            return { ok: false, code: 'unavailable', error: 'Tool script bridge or declaration is unavailable', logs: [], callCount: 0 };
        }
        if (this.scripts.has(params.requestId) || this.scripts.size >= 4) {
            throw new ResponseError(ErrorCodes.InvalidParams, 'Duplicate requestId or too many pending tool scripts');
        }
        const controller = new AbortController();
        this.scripts.set(params.requestId, controller);
        try {
            return await this.options.runScript({ code: params.code, state: params.state }, this.scriptTools, controller.signal);
        } finally {
            this.scripts.delete(params.requestId);
        }
    }

    private fail(error: Error): void {
        if (this.stopped) return;
        this.stopped = true;
        this.cancelScripts();
        this.rejectReady(error);
        this.connection.dispose();
    }

    private async withDeadline<T>(promise: Promise<T>, timeoutMs = 60_000): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([promise, new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error('Canvas extension request timed out'));
                    void this.dispose();
                }, this.options.timeoutMs ?? timeoutMs);
            })]);
        } finally {
            clearTimeout(timer);
        }
    }

    private log(message: string): void {
        for (const line of message.split(/\r?\n/)) {
            this.options.log(`[canvas-extension ${this.options.extension.extensionKey}] ${line}`);
        }
    }
}
