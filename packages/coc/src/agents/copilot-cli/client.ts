/**
 * CoC's Copilot client: the slice of `@github/copilot-sdk`'s `CopilotClient`
 * and `CopilotSession` CoC uses, spoken directly to
 * `copilot --headless --no-auto-update --stdio` over the native connection
 * (`@plusplusoneplusplus/coc-native` `CopilotCliConnection`).
 *
 * Wire messages follow what the pinned SDK sends (recorded from real CoC
 * turns): `connect`, `session.create` / `session.resume` with the session
 * config, `session.send`, `session.abort`, `session.model.switchTo`,
 * `session.detach`, `runtime.shutdown`, and every other call through the
 * generic `rpc` proxies (`session.<path>` with `sessionId`, or `<path>`).
 * Permission prompts and MCP OAuth arrive as `session.event`s and are
 * answered through RPC; user input arrives as the CLI request
 * `userInput.request`.
 */

import { randomUUID } from 'crypto';
import { statSync } from 'fs';
import { CopilotCliConnection } from '@plusplusoneplusplus/coc-native';
import type { WslAgent } from '../wsl/wsl-agent';
import type { McpAuthHandler, McpAuthRequest, PermissionHandler, SessionEvent, UserInputHandler, UserInputRequest } from './types';

export type * from './types';

/** The protocol version CoC speaks. */
export const COPILOT_PROTOCOL_VERSION = 3;
/** How long `stop` waits for each detach and for `runtime.shutdown`. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface CopilotCliLaunchOptions {
    /** The program: the CLI binary, or a Node runtime with the CLI script first in `args`. */
    command: string;
    args?: string[];
    cwd?: string;
    /** The child's whole environment. */
    env?: Record<string, string>;
    /** Runs the CLI in a WSL distribution instead of `command`; paths are translated. */
    wsl?: WslAgent;
    /** Passed as `COPILOT_SDK_AUTH_TOKEN` with `--auth-token-env`. */
    gitHubToken?: string;
    logLevel?: string;
    /** False adds `--no-auto-login` (default true). */
    useLoggedInUser?: boolean;
    /** Sent with `connect` (the CLI's own Entra sign-in for Microsoft accounts). */
    entra?: { clientId?: string; matsAppName?: string };
}


/** The `SessionConfig` fields CoC sets; handlers stay local, the rest goes on the wire. */
export interface CopilotSessionConfig {
    onPermissionRequest?: PermissionHandler;
    onUserInputRequest?: UserInputHandler;
    onMcpAuthRequest?: McpAuthHandler;
    model?: string;
    reasoningEffort?: string;
    contextTier?: string;
    workingDirectory?: string;
    streaming?: boolean;
    systemMessage?: unknown;
    availableTools?: string[];
    excludedTools?: string[];
    skillDirectories?: string[];
    disabledSkills?: string[];
    pluginDirectories?: string[];
    instructionDirectories?: string[];
    infiniteSessions?: unknown;
    mcpServers?: Record<string, object>;
    [key: string]: unknown;
}

/** SDK `toWireMcpServers`: `workingDirectory` goes on the wire as `cwd`. */
export function toWireMcpServers(servers: CopilotSessionConfig['mcpServers']): Record<string, unknown> | undefined {
    if (!servers) return undefined;
    return Object.fromEntries(Object.entries(servers).map(([name, server]) => {
        if ('workingDirectory' in server) {
            const { workingDirectory, ...rest } = server as { workingDirectory?: unknown };
            return [name, { ...rest, cwd: workingDirectory }];
        }
        return [name, server];
    }));
}

/**
 * Other `SessionConfig` fields the pinned SDK sends unchanged. Anything not
 * listed here or mapped below is dropped, as the SDK drops unknown keys.
 */
const SAME_NAME_KEYS = [
    'allowedModels', 'name', 'clientName', 'allowMultipleToolCalls', 'reasoningSummary', 'toolSearch', 'imageGeneration',
    'provider', 'capi', 'providers', 'models', 'enableSessionTelemetry', 'enableCitations', 'enableFileChangeTracking',
    'sessionLimits', 'autopilot', 'modelCapabilities', 'askUserVariant', 'githubMcpToolConfig', 'trustWorkingDirectory',
    'additionalDirectories', 'mcpOAuthTokenStorage', 'authClientIdMetadataUrl', 'customAgentsLocalOnly', 'defaultAgent',
    'agent', 'enableConfigDiscovery', 'refreshCustomInstructions', 'skipEmbeddingRetrieval', 'embeddingCacheStorage',
    'organizationCustomInstructions', 'enableOnDemandInstructionDiscovery', 'enableFileHooks', 'enableHostGitOperations',
    'enableSessionStore', 'enableSkills', 'agentDirectories', 'hookDirectories', 'disabledMcpServers', 'sandboxConfig',
    'gitHubToken', 'cloud', 'featureFlags', 'expAssignments', 'enableManagedSettings', 'excludedManagedSettings',
    'enforceManagedModelDefaults', 'interactiveUser', 'permissionMode', 'managedSettings',
] as const;

/** `config` with this computer's paths as the CLI in WSL opens them. */
function wslSessionConfig(config: CopilotSessionConfig, wsl: WslAgent): CopilotSessionConfig {
    const { workingDirectory, skillDirectories, pluginDirectories, instructionDirectories, mcpServers, ...rest } = config;
    return {
        ...rest,
        ...wsl.toLinux({ workingDirectory, skillDirectories, pluginDirectories, instructionDirectories }),
        ...(mcpServers ? { mcpServers: wsl.mcpServers(mcpServers) } : {}),
    };
}

/** The `session.create` / `session.resume` params for `config`, in the SDK's field order. */
export function sessionWireParams(sessionId: string, config: CopilotSessionConfig): Record<string, unknown> {
    const known: Record<string, unknown> = {
        sessionId,
        model: config.model,
        reasoningEffort: config.reasoningEffort,
        contextTier: config.contextTier,
        systemMessage: config.systemMessage,
        availableTools: config.availableTools,
        excludedTools: config.excludedTools,
        requestPermission: !!config.onPermissionRequest,
        requestUserInput: !!config.onUserInputRequest,
        requestElicitation: false,
        requestExitPlanMode: false,
        requestAutoModeSwitch: false,
        hooks: false,
        workingDirectory: config.workingDirectory,
        streaming: config.streaming,
        includeSubAgentStreamingEvents: true,
        mcpServers: toWireMcpServers(config.mcpServers),
        envValueMode: 'direct',
        skillDirectories: config.skillDirectories,
        pluginDirectories: config.pluginDirectories,
        instructionDirectories: config.instructionDirectories,
        disabledSkills: config.disabledSkills,
        infiniteSessions: config.infiniteSessions,
        // Fields the SDK renames on the wire.
        configDir: config.configDirectory,
        ...(config.enableMcpApps ? { requestMcpApps: true } : {}),
    };
    for (const key of SAME_NAME_KEYS) {
        if (config[key] !== undefined) known[key] = config[key];
    }
    // `JSON.stringify` drops `undefined`, as the SDK's wire did.
    return known;
}

/** Any `rpc.<path>(params)` call; the CLI's `api.schema.json` lists them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RpcProxy = any;

/** Keys runtimes and inspectors probe on any object (awaiting, printing, JSON); never RPC namespaces. */
const NOT_RPC_KEYS = new Set([
    'then', 'constructor', 'toString', 'toLocaleString', 'valueOf', 'toJSON', 'inspect', 'prototype', 'name', 'length',
    'hasAttribute', 'nodeType', 'tagName', 'asymmetricMatch', '$$typeof', '_isMockFunction', '__esModule',
]);

/**
 * `rpc.a.b(params)` → request(`<prefix>a.b`, params) with `extra` merged in.
 * Each path is one stable object, so a property set on it (a test spy, say)
 * replaces that method.
 */
function rpcProxy(call: (method: string, params: Record<string, unknown>) => Promise<unknown>, prefix: string, extra: Record<string, unknown>): RpcProxy {
    const make = (path: string[]): any => {
        const children = new Map<string | symbol, unknown>();
        return new Proxy(function () { /* callable */ }, {
            get: (_target, key) => {
                if (!children.has(key)) {
                    if (typeof key !== 'string' || NOT_RPC_KEYS.has(key)) return undefined;
                    children.set(key, make([...path, key]));
                }
                return children.get(key);
            },
            set: (_target, key, value) => { children.set(key, value); return true; },
            defineProperty: (_target, key, descriptor) => { children.set(key, descriptor.value); return true; },
            apply: (_target, _this, args: unknown[]) => {
                const params = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>;
                return call(prefix + path.join('.'), { ...params, ...extra });
            },
        });
    };
    return make([]);
}

/** One CLI session (`CopilotSession`'s surface CoC uses). */
export class CopilotCliSession {
    // Set in the constructor as a non-enumerable property (no `declare`:
    // Playwright's Babel transform rejects declare fields).
    readonly rpc!: RpcProxy;
    private readonly handlers = new Set<(event: SessionEvent) => void>();
    private readonly typedHandlers = new Map<string, Set<(event: SessionEvent) => void>>();
    private disconnected = false;
    /** The `workspacePath` the CLI answered with. */
    workspacePath: string | undefined;

    constructor(
        readonly sessionId: string,
        private readonly client: CopilotCliClient,
        private readonly config: CopilotSessionConfig,
    ) {
        // Not enumerable, so printing or cloning a session does not walk the proxy.
        Object.defineProperty(this, 'rpc', { value: rpcProxy((method, params) => this.request(method, params), 'session.', { sessionId }), enumerable: false });
    }

    /**
     * A request for this session. Never starts the CLI: a session lives and
     * dies with the process it was opened on, so a late call after `stop()`
     * (an abort, a detach) must fail instead of spawning a runtime nobody stops.
     */
    private request<T = any>(method: string, params: Record<string, unknown>): Promise<T> {
        if (this.disconnected) return Promise.reject(new Error(`Copilot session ${this.sessionId} is disconnected`));
        return this.client.requestStarted<T>(method, params);
    }

    /** `on(handler)` for every event, or `on(type, handler)`; returns the unsubscribe. */
    on(typeOrHandler: string | ((event: SessionEvent) => void), handler?: (event: SessionEvent) => void): () => void {
        if (this.disconnected) throw new Error('Session is disconnected');
        if (typeof typeOrHandler === 'string' && handler) {
            const set = this.typedHandlers.get(typeOrHandler) ?? new Set();
            this.typedHandlers.set(typeOrHandler, set);
            set.add(handler);
            return () => { set.delete(handler); };
        }
        const all = typeOrHandler as (event: SessionEvent) => void;
        this.handlers.add(all);
        return () => { this.handlers.delete(all); };
    }

    /** Send a message; resolves with its message id. */
    async send(options: { prompt: string; attachments?: unknown; mode?: string; [key: string]: unknown } | string): Promise<string> {
        const message = typeof options === 'string' ? { prompt: options } : { ...options, attachments: this.client.wsl ? this.client.wsl.toLinux(options.attachments) : options.attachments };
        const result = await this.request<{ messageId: string }>('session.send', { sessionId: this.sessionId, ...message });
        return result.messageId;
    }

    async abort(): Promise<void> {
        await this.request('session.abort', { sessionId: this.sessionId });
    }

    /** Switch the model for later messages; `options` may carry `reasoningEffort` and `contextTier`. */
    async setModel(model: string, options?: Record<string, unknown>): Promise<void> {
        await this.rpc.model.switchTo({ modelId: model, ...options });
    }

    /** Detach from the CLI session (two tries, like the SDK); later events are dropped. */
    async disconnect(): Promise<void> {
        if (this.disconnected) return;
        let response: { success?: boolean; error?: string } = { success: false };
        for (let attempt = 0; attempt < 2 && !response.success; attempt++) {
            response = await this.request('session.detach', { sessionId: this.sessionId });
        }
        if (!response.success) {
            throw new Error(`Failed to disconnect session ${this.sessionId}: ${response.error || 'Unknown error'}`);
        }
        this.markDisconnected();
    }

    /** @internal */
    markDisconnected(): void {
        this.disconnected = true;
        this.client.forget(this.sessionId, this);
    }

    /** @internal Run broadcast requests, then typed handlers, then the rest; handler throws are ignored. */
    dispatch(event: SessionEvent): void {
        if (this.disconnected) return;
        this.handleBroadcast(event);
        for (const handler of [...(this.typedHandlers.get(event.type) ?? [])]) {
            try { handler(event); } catch { /* like the SDK */ }
        }
        for (const handler of [...this.handlers]) {
            try { handler(event); } catch { /* like the SDK */ }
        }
    }

    /** @internal */
    async answerUserInput(request: UserInputRequest): Promise<unknown> {
        if (!this.config.onUserInputRequest) throw new Error('User input requested but no handler registered');
        return await this.config.onUserInputRequest(request, { sessionId: this.sessionId });
    }

    private handleBroadcast(event: SessionEvent): void {
        if (event.type === 'permission.requested') {
            const data = event.data ?? {};
            if (data.resolvedByHook || !this.config.onPermissionRequest) return;
            void this.answerPermission(data);
        } else if (event.type === 'mcp.oauth_required') {
            if (!event.data?.requestId || !this.config.onMcpAuthRequest) return;
            void this.answerMcpAuth(event.data);
        }
    }

    private async answerPermission(data: Record<string, any>): Promise<void> {
        const { requestId, permissionRequest, promptRequest, assistedApprovalAssessment, programToolCallId } = data;
        try {
            const invocation = {
                sessionId: this.sessionId,
                managedSettingsEnabled: false,
                ...(promptRequest === undefined ? {} : { promptRequest }),
                ...(assistedApprovalAssessment === undefined ? {} : { assistedApprovalAssessment }),
                ...(programToolCallId === undefined ? {} : { programToolCallId }),
            };
            const outcome = await this.config.onPermissionRequest!(permissionRequest, invocation);
            const result = outcome.kind === 'attributed' ? outcome.result : outcome;
            const decisionContext = outcome.kind === 'attributed' ? outcome.decisionContext : undefined;
            if (result.kind === 'no-result' || this.disconnected) return;
            await this.rpc.permissions.handlePendingPermissionRequest(
                decisionContext === undefined ? { requestId, result } : { requestId, result, decisionContext },
            );
        } catch {
            if (this.disconnected) return;
            await this.rpc.permissions.handlePendingPermissionRequest({ requestId, result: { kind: 'user-not-available' } }).catch(() => undefined);
        }
    }

    private async answerMcpAuth(request: McpAuthRequest): Promise<void> {
        try {
            const result = await this.config.onMcpAuthRequest!(request, { sessionId: this.sessionId }) as Record<string, any> | undefined;
            const response = result && result.kind === 'cancelled' ? { kind: 'cancelled' }
                : result && typeof result.accessToken === 'string' && result.accessToken.length > 0 ? { ...result, kind: 'token' }
                : result && result.kind === 'runtimeRefresh' && request.runtimeRefreshSupported === true ? { kind: 'runtimeRefresh' }
                : { kind: 'cancelled' };
            await this.rpc.mcp.oauth.handlePendingRequest({ requestId: request.requestId, result: response });
        } catch {
            await this.rpc.mcp.oauth.handlePendingRequest({ requestId: request.requestId, result: { kind: 'cancelled' } }).catch(() => undefined);
        }
    }
}

/** A CLI child and its sessions (`CopilotClient`'s surface CoC uses). */
export class CopilotCliClient {
    // Set in the constructor as a non-enumerable property (no `declare`:
    // Playwright's Babel transform rejects declare fields).
    readonly rpc!: RpcProxy;
    private connection: CopilotCliConnection | undefined;
    private startPromise: Promise<void> | undefined;
    private readonly sessions = new Map<string, CopilotCliSession>();
    private models: Promise<any[]> | undefined;

    constructor(private readonly options: CopilotCliLaunchOptions) {
        Object.defineProperty(this, 'rpc', { value: rpcProxy((method, params) => this.request(method, params), '', {}), enumerable: false });
    }

    /** Spawn the CLI and `connect` (protocol 3). Idempotent. */
    start(): Promise<void> {
        this.startPromise ??= this.doStart().catch((error: unknown) => {
            // A failed start leaves nothing running, so the next call may try again.
            this.connection = undefined;
            this.startPromise = undefined;
            throw error;
        });
        return this.startPromise;
    }

    private async doStart(): Promise<void> {
        const cwd = this.options.cwd;
        if (cwd !== undefined && !isDirectory(cwd)) {
            throw new Error(`Working directory ${cwd} does not exist or is not a directory`);
        }
        const args = [...(this.options.args ?? [])];
        const env = this.options.env ? { ...this.options.env } : { ...process.env } as Record<string, string>;
        delete env.NODE_DEBUG;
        env.COPILOT_RUNTIME_PROCESS_FILE_LOGGING = '1';
        if (this.options.logLevel) args.push('--log-level', this.options.logLevel);
        if (this.options.gitHubToken) {
            env.COPILOT_SDK_AUTH_TOKEN = this.options.gitHubToken;
            args.push('--auth-token-env', 'COPILOT_SDK_AUTH_TOKEN');
        }
        if (this.options.useLoggedInUser === false) args.push('--no-auto-login');
        const wsl = this.options.wsl;
        const launch = wsl?.launch(args, env);
        const connection = new CopilotCliConnection(launch
            ? { command: launch.command, args: launch.args, env: launch.env }
            : { command: this.options.command, args, cwd, env });
        this.connection = connection;
        connection.onNotification('session.event', params => this.onSessionEvent(params));
        connection.onNotification('session.lifecycle', () => { /* CoC reads none */ });
        connection.onRequest('userInput.request', params => this.onUserInput(params));
        connection.onClose(() => {
            for (const session of [...this.sessions.values()]) session.markDisconnected();
            void wsl?.stop();
        });
        const entra = this.options.entra && { clientId: this.options.entra.clientId, matsAppName: this.options.entra.matsAppName };
        const result = await connection.request<{ protocolVersion?: number }>('connect', { entra, supportedTaskKinds: ['agent', 'client', 'shell'] })
            .catch((error: unknown) => {
                connection.dispose();
                throw error;
            });
        if (result?.protocolVersion !== COPILOT_PROTOCOL_VERSION) {
            connection.dispose();
            throw new Error(`Copilot CLI speaks protocol ${String(result?.protocolVersion)}; CoC needs ${COPILOT_PROTOCOL_VERSION}`);
        }
    }

    /** @internal A request on the running CLI; rejects instead of starting one. */
    requestStarted<T = any>(method: string, params: Record<string, unknown>): Promise<T> {
        const connection = this.connection;
        if (!connection || connection.closedReason !== undefined) {
            return Promise.reject(new Error(`Copilot CLI is not running (${method})`));
        }
        return connection.request<T>(method, params);
    }

    /** @internal Send a request on the started connection. */
    async request<T = any>(method: string, params?: Record<string, unknown>): Promise<T> {
        await this.start();
        return await this.connection!.request<T>(method, params ?? {});
    }

    async createSession(config: CopilotSessionConfig): Promise<CopilotCliSession> {
        return this.openSession('session.create', randomUUID(), config);
    }

    async resumeSession(sessionId: string, config: CopilotSessionConfig): Promise<CopilotCliSession> {
        return this.openSession('session.resume', sessionId, config);
    }

    /** The distribution this client's CLI runs in, if any. */
    get wsl(): WslAgent | undefined {
        return this.options.wsl;
    }

    private async openSession(method: 'session.create' | 'session.resume', sessionId: string, config: CopilotSessionConfig): Promise<CopilotCliSession> {
        if (this.wsl) config = wslSessionConfig(config, this.wsl);
        await this.start();
        // Registered before the request so events sent while it runs reach it.
        const session = new CopilotCliSession(sessionId, this, config);
        this.sessions.set(sessionId, session);
        try {
            const response = await this.request<{ sessionId?: string; workspacePath?: string }>(method, sessionWireParams(sessionId, config));
            if (!response?.sessionId) throw new Error(`${method} response did not include a sessionId`);
            if (response.sessionId !== sessionId) {
                throw new Error(`${method} returned sessionId ${response.sessionId} but the caller requested ${sessionId}`);
            }
            session.workspacePath = response.workspacePath;
            if (config.onMcpAuthRequest) {
                await this.request('session.eventLog.registerInterest', { sessionId, eventType: 'mcp.oauth_required' });
            }
            return session;
        } catch (error) {
            this.forget(sessionId, session);
            throw error;
        }
    }

    /**
     * The models the account can use, read once per client. Like the SDK, a
     * model without capabilities gets empty `supports` and a 0 context window.
     */
    listModels(): Promise<any[]> {
        this.models ??= this.request<{ models?: any[] }>('models.list', {}).then(result => {
            const models = result.models ?? [];
            for (const model of models) {
                model.capabilities ??= {};
                model.capabilities.supports ??= {};
                model.capabilities.limits ??= {};
                model.capabilities.limits.max_context_window_tokens ??= 0;
            }
            return models;
        });
        this.models.catch(() => { this.models = undefined; });
        return this.models.then(models => [...models]);
    }

    /**
     * Detach every session, ask the CLI to shut down, and kill it. Resolves
     * with the errors met on the way (empty when all went well).
     */
    async stop(): Promise<Error[]> {
        const errors: Error[] = [];
        const connection = this.connection;
        if (!connection) return errors;
        if (connection.closedReason === undefined) {
            for (const session of [...this.sessions.values()]) {
                try {
                    await withTimeout(session.disconnect(), SHUTDOWN_TIMEOUT_MS, `Failed to disconnect session ${session.sessionId}: session.detach did not complete within the ${SHUTDOWN_TIMEOUT_MS}ms shutdown timeout`);
                } catch (error) {
                    if (connection.closedReason !== undefined) break;
                    errors.push(error instanceof Error ? error : new Error(String(error)));
                }
            }
            const exited = new Promise<void>(resolve => connection.onClose(() => resolve()));
            await withTimeout(connection.request('runtime.shutdown', {}), SHUTDOWN_TIMEOUT_MS, 'runtime.shutdown timed out').catch(() => undefined);
            // Like the SDK: EOF on stdin lets the runtime finish writing session
            // state and exit on its own; it is killed only if it lingers.
            connection.endInput();
            await withTimeout(exited, SHUTDOWN_TIMEOUT_MS, 'Copilot CLI did not exit').catch(() => undefined);
        }
        for (const session of [...this.sessions.values()]) session.markDisconnected();
        connection.dispose();
        this.connection = undefined;
        this.startPromise = undefined;
        return errors;
    }

    /** @internal */
    forget(sessionId: string, session: CopilotCliSession): void {
        if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
    }

    private onSessionEvent(params: unknown): void {
        const notification = params as { sessionId?: unknown; event?: SessionEvent } | undefined;
        if (!notification || typeof notification.sessionId !== 'string' || !notification.event) return;
        this.sessions.get(notification.sessionId)?.dispatch(notification.event);
    }

    private async onUserInput(params: unknown): Promise<unknown> {
        const p = params as { sessionId?: unknown; question?: unknown; choices?: string[]; allowFreeform?: boolean; requestId?: string } | undefined;
        if (!p || typeof p.sessionId !== 'string' || typeof p.question !== 'string') throw new Error('Invalid user input request payload');
        const session = this.sessions.get(p.sessionId);
        if (!session) throw new Error(`Session not found: ${p.sessionId}`);
        return session.answerUserInput({ question: p.question, choices: p.choices, allowFreeform: p.allowFreeform, requestId: p.requestId });
    }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
        promise,
        new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]).finally(() => clearTimeout(timer));
}

function isDirectory(dir: string): boolean {
    try {
        return statSync(dir).isDirectory();
    } catch {
        return false;
    }
}
