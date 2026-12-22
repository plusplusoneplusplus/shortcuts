/**
 * One language-server process session.
 *
 * A session owns a child process started from a definition's structured
 * command and argument vector, the LSP initialize/shutdown lifecycle, the
 * concise status a user sees, restart backoff after a crash, and disposal once
 * nothing has referenced it for a bounded idle interval.
 *
 * It knows nothing about TypeScript: everything language-specific arrives in
 * the definition. Transport work stays in `LanguageServerConnection`, so a
 * container relay can replace the process without touching this lifecycle.
 */

import type { LanguageServerDefinition, LanguageServerJsonValue as JsonValue } from '@plusplusoneplusplus/coc-native';
import { spawn } from 'child_process';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LanguageServerClientRequests, DEFAULT_CLIENT_CAPABILITIES } from './client-requests';
import type { DynamicRegistration } from './client-requests';
import { LanguageServerConnection, LanguageServerRequestError } from './connection';
import type { ServerNotificationHandler, ServerRequestHandler, SendRequestOptions } from './connection';
import { textDocumentUri } from './uri-mapping';
import type { LanguageServerPrimeDocument } from './types';

/**
 * Concise state shown next to the editor.
 *
 * `disabled` means the session is idle and starts on demand.
 */
export type LanguageServerStatus =
    | 'disabled'
    | 'unavailable'
    | 'starting'
    | 'indexing'
    | 'ready'
    | 'reconnecting'
    | 'timeout'
    | 'failed';

export interface LanguageServerSessionState {
    status: LanguageServerStatus;
    definitionId: string;
    displayName: string;
    /** Short, user-facing explanation. Never contains environment values. */
    detail?: string;
    /** Reported by the server's `initialize` result, when it sends one. */
    serverName?: string;
    serverVersion?: string;
    /** Negotiated capabilities, available once the status is `ready`. */
    capabilities?: Record<string, unknown>;
    /** Capabilities the running server registered after initialization. */
    dynamicRegistrations?: DynamicRegistration[];
    /**
     * Which executable and toolchain this session resolved, e.g. the workspace
     * TypeScript versus the packaged one. Short text only, never a host path.
     */
    runtime?: string;
    /** Safe recovery command supplied by a language adapter. */
    recoveryCommand?: string;
    /** ISO timestamp for the most recent process start attempt. */
    lastAttemptAt?: string;
    /** Restarts already attempted since the last successful start. */
    restarts: number;
    /**
     * Counts successful handshakes. Every restart, crash recovery or config
     * replacement produces a server that knows no documents, so the browser
     * uses a change here as its cue to replay its open buffers. Zero means the
     * process has never completed a handshake.
     */
    generation: number;
}

export interface LanguageServerSessionOptions {
    definition: LanguageServerDefinition;
    /** Project root for the server, normally from `resolveServerRoot`. */
    rootPath: string;
    /**
     * Summary of the resolved runtime, surfaced in the state so a user can see
     * which toolchain answered. Must not contain host paths.
     */
    runtimeLabel?: string;
    /**
     * Name to use for the executable in user-facing text. An adapter resolves
     * `command` to an absolute host path, which must not reach the browser.
     */
    commandLabel?: string;
    /** Safe guidance appended when the executable cannot be found. */
    unavailableDetail?: string;
    /** Safe command the UI may offer to copy. It is never executed by CoC. */
    recoveryCommand?: string;
    /**
     * Process environment, set when the workspace adds executable search
     * paths. Undefined inherits the server's environment. Never reported.
     */
    env?: NodeJS.ProcessEnv;
    /** Re-resolves executable and toolchain before every explicit start or retry. */
    prepareForStart?: () => Pick<
        LanguageServerSessionOptions,
        'definition' | 'runtimeLabel' | 'commandLabel' | 'unavailableDetail' | 'recoveryCommand' | 'env'
    >;
    /**
     * Resolves a document to open on the session's own behalf before a
     * workspace-scoped request when the editor has nothing open. Adapters
     * supply it for servers that answer such requests only from a loaded
     * project; see `prime-document.ts`.
     */
    primeDocument?: () => LanguageServerPrimeDocument | undefined;
    /** Client capabilities sent in `initialize`. Defaults to `DEFAULT_CLIENT_CAPABILITIES`. */
    clientCapabilities?: JsonValue;
    /** Bound on the initialize handshake. Defaults to 20 seconds. */
    startTimeoutMs?: number;
    /** Per-request bound passed to the connection. Defaults to 30 seconds. */
    requestTimeoutMs?: number;
    maxMessageBytes?: number;
    /** Stop the process this long after the last reference detaches. Defaults to 5 minutes. */
    idleTimeoutMs?: number;
    /** Automatic restarts after a crash before the session gives up. Defaults to 3. */
    maxRestarts?: number;
    /** First backoff delay; each further attempt doubles it. Defaults to 1 second. */
    restartBackoffMs?: number;
    /**
     * How long a stopping process is given to exit on its own before it is
     * killed outright. Defaults to 2 seconds.
     */
    killGraceMs?: number;
    onStateChange?: (state: LanguageServerSessionState) => void;
    onError?: (error: Error) => void;
}

/**
 * Requests answered from a loaded project rather than from a document named in
 * the request itself. Only these are worth priming for: everything else either
 * carries its own document or needs no project at all.
 */
const SEMANTIC_TOKENS_REFRESH = 'workspace/semanticTokens/refresh';

const PRIME_BEFORE_REQUESTS = new Set(['workspace/symbol']);

const DEFAULT_START_TIMEOUT_MS = 20_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_RESTART_BACKOFF_MS = 1_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const MAX_STDERR_CHARS = 4_000;

export class LanguageServerSession {
    private readonly options: LanguageServerSessionOptions;
    private definition: LanguageServerDefinition;
    private commandLabel?: string;
    private unavailableDetail?: string;
    private recoveryCommand?: string;
    private env?: NodeJS.ProcessEnv;
    private readonly readyHandlers = new Set<(connection: LanguageServerConnection) => void>();
    private readonly stateHandlers = new Set<(state: LanguageServerSessionState) => void>();
    private readonly notificationHandlers = new Map<string, Set<ServerNotificationHandler>>();
    private readonly requestHandlers = new Map<string, ServerRequestHandler>();
    private readonly clientRequests: LanguageServerClientRequests;
    private child?: ChildProcessWithoutNullStreams;
    private connection?: LanguageServerConnection;
    private starting?: Promise<void>;
    /** In-flight {@link stop}; a start waits for it rather than racing its teardown. */
    private stopping?: Promise<void>;
    private restartTimer?: NodeJS.Timeout;
    private idleTimer?: NodeJS.Timeout;
    private stderrTail = '';
    private references = 0;
    private restarts = 0;
    private generation = 0;
    private reachedReady = false;
    private lastCrashDetail?: string;
    private readonly progressTokens = new Set<string | number>();
    /** Document URIs the editor has open on this process, for priming. */
    private readonly openDocuments = new Set<string>();
    /** URI of the document this session opened itself, while it is open. */
    private primedUri?: string;
    private disposed = false;
    private state: LanguageServerSessionState;

    constructor(options: LanguageServerSessionOptions) {
        this.options = options;
        this.definition = options.definition;
        this.commandLabel = options.commandLabel;
        this.unavailableDetail = options.unavailableDetail;
        this.recoveryCommand = options.recoveryCommand;
        this.env = options.env;
        this.clientRequests = new LanguageServerClientRequests({
            settings: this.definition.settings,
            workspaceFolders: () => [this.workspaceFolder()],
            onRegistrationsChanged: (registrations) => this.setState({ dynamicRegistrations: registrations }),
            // A server request, delivered to subscribers like a notification
            // so the bridge can forward it to every attached browser.
            onSemanticTokensRefresh: () => {
                for (const handler of [...(this.notificationHandlers.get(SEMANTIC_TOKENS_REFRESH) ?? [])]) {
                    handler(undefined);
                }
            },
        });
        this.state = {
            status: 'disabled',
            definitionId: this.definition.id,
            displayName: this.definition.displayName,
            restarts: 0,
            generation: 0,
            runtime: options.runtimeLabel,
        };
    }

    /** Current user-facing state. Safe to send to the browser. */
    getState(): LanguageServerSessionState {
        return { ...this.state };
    }

    /** Capabilities the running server registered dynamically. */
    getDynamicRegistrations(): DynamicRegistration[] {
        return this.clientRequests.getRegistrations();
    }

    get status(): LanguageServerStatus {
        return this.state.status;
    }

    get isDisposed(): boolean {
        return this.disposed;
    }

    /** True while a process is running and has completed initialize. */
    get isReady(): boolean {
        return (this.state.status === 'ready' || this.state.status === 'indexing') && this.connection !== undefined;
    }

    /**
     * Registers interest in this session and returns the release function.
     *
     * The process stops after the last reference releases and the idle
     * interval elapses, so an open document keeps its server alive and a
     * closed one does not.
     */
    attach(): () => void {
        this.references++;
        this.clearIdleTimer();
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            this.references = Math.max(0, this.references - 1);
            if (this.references === 0) {
                this.scheduleIdleStop();
            }
        };
    }

    get referenceCount(): number {
        return this.references;
    }

    /**
     * Starts the process and completes the handshake. Concurrent callers share
     * one attempt; an already-ready session resolves immediately.
     */
    start(): Promise<void> {
        if (this.disposed) {
            return Promise.reject(new Error(`Language server ${this.definition.id} is disposed`));
        }
        if (this.isReady) {
            return Promise.resolve();
        }
        if (!this.starting) {
            // A request arriving while a restart is still stopping the old
            // process would otherwise launch a second one, and the stop would
            // then finish by marking that live process `disabled`.
            const stopping = this.stopping;
            this.starting = (stopping ? stopping.then(() => this.launchAfterStop()) : this.launch()).finally(() => {
                this.starting = undefined;
            });
        }
        return this.starting;
    }

    private launchAfterStop(): Promise<void> {
        if (this.disposed) {
            return Promise.reject(new Error(`Language server ${this.definition.id} is disposed`));
        }
        return this.isReady ? Promise.resolve() : this.launch();
    }

    /**
     * Sends a request, starting the server first when it is not running.
     * Callers never have to sequence startup themselves.
     */
    async sendRequest<T = unknown>(method: string, params?: unknown, options?: SendRequestOptions): Promise<T> {
        await this.start();
        const connection = this.connection;
        if (!connection) {
            throw new LanguageServerRequestError('closed', method, `Language server ${this.definition.id} is not running`);
        }
        if (PRIME_BEFORE_REQUESTS.has(method)) {
            this.openPrimeDocument();
        }
        return connection.sendRequest<T>(method, params, options);
    }

    /** Sends a notification to a running server. Returns false when it is not running. */
    sendNotification(method: string, params?: unknown): boolean {
        const uri = textDocumentUri(params);
        if (uri && method === 'textDocument/didOpen') {
            // The editor's document has to lead: a server that answers
            // workspace queries from the first open file would otherwise keep
            // answering from the primed one for the rest of the session.
            this.closePrimeDocument();
            this.openDocuments.add(uri);
        } else if (uri && method === 'textDocument/didClose') {
            this.openDocuments.delete(uri);
        }
        return this.connection?.sendNotification(method, params) ?? false;
    }

    /**
     * Subscribes to a server notification across restarts, so a caller
     * registers once and keeps receiving diagnostics after a reconnect.
     */
    onNotification(method: string, handler: ServerNotificationHandler): () => void {
        let handlers = this.notificationHandlers.get(method);
        if (!handlers) {
            handlers = new Set();
            this.notificationHandlers.set(method, handlers);
        }
        handlers.add(handler);
        this.connection?.onNotification(method, handler);
        return () => {
            this.notificationHandlers.get(method)?.delete(handler);
        };
    }

    /** Registers a server-to-client request handler across restarts. */
    onRequest(method: string, handler: ServerRequestHandler): () => void {
        this.requestHandlers.set(method, handler);
        this.connection?.onRequest(method, handler);
        return () => {
            if (this.requestHandlers.get(method) === handler) {
                this.requestHandlers.delete(method);
            }
        };
    }

    /**
     * Every transition of the user-facing state, in order. This is what a
     * status display subscribes to: `starting`, `reconnecting`, `failed` and
     * `disabled` are otherwise invisible to anything outside this class,
     * because only `ready` has a handler of its own.
     *
     * The `ready` transition fires here before {@link onReady} does, and the
     * connection is already live at that point, so a listener may send on it.
     */
    onStateChange(handler: (state: LanguageServerSessionState) => void): () => void {
        this.stateHandlers.add(handler);
        return () => {
            this.stateHandlers.delete(handler);
        };
    }

    /**
     * Runs after every successful handshake, including reconnects. The
     * document layer replays its open buffers here before sending queries.
     */
    onReady(handler: (connection: LanguageServerConnection) => void): () => void {
        this.readyHandlers.add(handler);
        return () => {
            this.readyHandlers.delete(handler);
        };
    }

    /**
     * User-initiated restart. Clears the backoff budget so a session that gave
     * up can be revived without restarting CoC.
     */
    async restart(): Promise<void> {
        this.clearRestartTimer();
        this.restarts = 0;
        await this.stop();
        if (this.disposed) {
            return;
        }
        await this.start();
    }

    /** Stops the process, keeping the session reusable. */
    stop(detail?: string): Promise<void> {
        const stopping = this.teardown(detail).finally(() => {
            if (this.stopping === stopping) {
                this.stopping = undefined;
            }
        });
        this.stopping = stopping;
        return stopping;
    }

    private async teardown(detail?: string): Promise<void> {
        this.clearRestartTimer();
        this.clearIdleTimer();
        const connection = this.connection;
        const child = this.child;
        this.connection = undefined;
        this.child = undefined;
        if (connection) {
            try {
                await connection.sendRequest('shutdown', null, { timeoutMs: 2_000, suspendable: false });
                connection.sendNotification('exit');
            } catch {
                // A server that will not shut down cleanly is killed below.
            }
            connection.dispose('Language server stopped');
        }
        if (child) {
            await this.terminate(child);
        }
        this.clientRequests.reset();
        this.progressTokens.clear();
        this.setState({ status: 'disabled', detail, capabilities: undefined, dynamicRegistrations: [] });
    }

    /** Releases the process and every listener. The session cannot be restarted. */
    async dispose(): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        await this.stop('Session disposed');
        this.readyHandlers.clear();
        this.stateHandlers.clear();
        this.notificationHandlers.clear();
        this.requestHandlers.clear();
    }

    /**
     * Ends a child process for good and resolves only once it is really gone.
     *
     * The polite `exit` notification has already been sent by the caller, so
     * this is the escalation path: a signal first, then an unignorable kill
     * once the grace period elapses. A language server that traps SIGTERM —
     * or is stuck in a long request — must not outlive the CoC process that
     * started it, and `stop` must not resolve while it is still running, or
     * shutdown would report a teardown it has not finished.
     */
    private terminate(child: ChildProcessWithoutNullStreams): Promise<void> {
        // The exit belongs to this teardown now, not to the crash-restart path.
        child.removeAllListeners('exit');
        if (child.exitCode !== null || child.signalCode !== null) {
            child.stderr.removeAllListeners('data');
            return Promise.resolve();
        }
        const graceMs = this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
        return new Promise<void>((resolve) => {
            const timers: NodeJS.Timeout[] = [];
            const finish = (): void => {
                for (const timer of timers) {
                    clearTimeout(timer);
                }
                child.off('exit', finish);
                child.stderr.removeAllListeners('data');
                resolve();
            };
            child.once('exit', finish);
            if (!this.signal(child)) {
                finish();
                return;
            }
            timers.push(this.later(graceMs, () => this.signal(child, 'SIGKILL')));
            // Nothing survives SIGKILL, but a teardown that waits forever on
            // one is worse than one that gives up and lets the rest proceed.
            timers.push(
                this.later(graceMs * 2, () => {
                    this.report(new Error(`Language server ${this.definition.id} did not exit after SIGKILL`));
                    finish();
                }),
            );
        });
    }

    /** Signals the child, reporting rather than throwing if it is already gone. */
    private signal(child: ChildProcessWithoutNullStreams, signal?: NodeJS.Signals): boolean {
        try {
            child.kill(signal);
            return true;
        } catch (error) {
            this.report(toError(error));
            return false;
        }
    }

    /**
     * Opens the priming document, if this session has one and the editor has
     * nothing open. Doing it here rather than at handshake keeps the cost off
     * sessions that only ever serve the file a user is editing.
     */
    private openPrimeDocument(): void {
        if (this.primedUri || this.openDocuments.size > 0) {
            return;
        }
        const document = this.options.primeDocument?.();
        if (!document) {
            return;
        }
        const sent = this.connection?.sendNotification('textDocument/didOpen', {
            textDocument: { uri: document.uri, languageId: document.languageId, version: 1, text: document.text },
        });
        if (sent) {
            this.primedUri = document.uri;
        }
    }

    /** Closes the priming document, if one is open. */
    private closePrimeDocument(): void {
        const uri = this.primedUri;
        if (!uri) {
            return;
        }
        this.primedUri = undefined;
        this.connection?.sendNotification('textDocument/didClose', { textDocument: { uri } });
    }

    /**
     * Deliberately not `unref`ed, unlike the idle and restart timers: this one
     * runs during teardown, and an event loop free to exit before it fires
     * would orphan the very process it is there to kill.
     */
    private later(delayMs: number, run: () => void): NodeJS.Timeout {
        return setTimeout(run, delayMs);
    }

    private async launch(): Promise<void> {
        const prepared = this.options.prepareForStart?.();
        if (prepared) {
            this.definition = prepared.definition;
            this.commandLabel = prepared.commandLabel;
            this.unavailableDetail = prepared.unavailableDetail;
            this.recoveryCommand = prepared.recoveryCommand;
            this.env = prepared.env;
            this.state = {
                ...this.state,
                runtime: prepared.runtimeLabel,
                recoveryCommand: undefined,
            };
        }
        this.setState({
            status: this.restarts > 0 ? 'reconnecting' : 'starting',
            detail: this.lastCrashDetail,
            lastAttemptAt: new Date().toISOString(),
        });
        this.stderrTail = '';
        // A new process knows no documents, primed or editor-owned.
        this.openDocuments.clear();
        this.primedUri = undefined;
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(this.definition.command, this.definition.args, {
                cwd: this.options.rootPath,
                // Workspace search paths reach the server and the tools it
                // runs itself (cargo, rustup proxies). Undefined inherits.
                env: this.env,
                stdio: ['pipe', 'pipe', 'pipe'],
                // Never a shell: the command and arguments stay a structured
                // vector, so nothing in a repository can be executed as script.
                shell: false,
                windowsHide: true,
            });
        } catch (error) {
            this.failUnavailable(error);
            throw error;
        }
        this.child = child;
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => this.appendStderr(chunk));
        // Both handlers are bound to this specific process: a restart leaves
        // the previous child's late `exit` in flight, and it must not tear
        // down the connection its successor already owns.
        child.on('error', (error: NodeJS.ErrnoException) => this.handleProcessError(child, error));
        child.on('exit', (code, signal) => this.handleProcessExit(child, code, signal));

        const connection = new LanguageServerConnection({
            input: child.stdout,
            output: child.stdin,
            requestTimeoutMs: this.options.requestTimeoutMs,
            maxMessageBytes: this.options.maxMessageBytes,
            onError: (error) => this.report(error),
        });
        connection.onNotification('$/progress', (params) => this.handleProgress(connection, params));
        // Built-in answers go on first; a caller's own handler for the same
        // method is installed after and wins.
        this.clientRequests.reset();
        for (const [method, handler] of this.clientRequests.handlers()) {
            connection.onRequest(method, handler);
        }
        for (const [method, handler] of this.requestHandlers) {
            connection.onRequest(method, handler);
        }
        for (const [method, handlers] of this.notificationHandlers) {
            for (const handler of handlers) {
                connection.onNotification(method, handler);
            }
        }
        this.connection = connection;

        try {
            const result = await connection.sendRequest<InitializeResult>('initialize', this.initializeParams(), {
                timeoutMs: this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS,
            });
            connection.sendNotification('initialized', {});
            if (this.definition.settings !== undefined) {
                connection.sendNotification('workspace/didChangeConfiguration', { settings: this.definition.settings });
            }
            this.restarts = 0;
            this.generation += 1;
            this.reachedReady = true;
            this.lastCrashDetail = undefined;
            this.setState({
                status: this.progressTokens.size > 0 ? 'indexing' : 'ready',
                detail: undefined,
                capabilities: result?.capabilities ?? {},
                dynamicRegistrations: this.clientRequests.getRegistrations(),
                serverName: result?.serverInfo?.name,
                serverVersion: result?.serverInfo?.version,
                recoveryCommand: undefined,
                restarts: 0,
                generation: this.generation,
            });
            for (const handler of [...this.readyHandlers]) {
                try {
                    handler(connection);
                } catch (error) {
                    this.report(toError(error));
                }
            }
        } catch (error) {
            connection.dispose('Handshake failed');
            this.connection = undefined;
            this.child = undefined;
            this.progressTokens.clear();
            // A process that never finished `initialize` gets the same
            // escalation as one being stopped. Wait for it to exit before
            // rejecting so callers may safely remove its working directory.
            await this.terminate(child);
            // A spawn `error` event already classified this as `unavailable`;
            // the handshake rejection it caused must not overwrite that.
            if (this.state.status !== 'unavailable') {
                const timeout = error instanceof LanguageServerRequestError && error.failure === 'timeout';
                const rustupMissing = this.recoveryCommand && /(?:not installed|does not contain|unknown proxy)/i.test(this.stderrTail);
                const prefix = this.lastCrashDetail
                    ? `${this.lastCrashDetail}; restart failed`
                    : timeout ? 'Language server initialization timed out' : 'Language server initialization failed';
                this.setState({
                    status: rustupMissing ? 'unavailable' : timeout ? 'timeout' : 'failed',
                    detail: rustupMissing
                        ? `${this.unavailableDetail ?? 'Required component is unavailable'}.`
                        : this.describeFailure(prefix, error),
                    recoveryCommand: rustupMissing ? this.recoveryCommand : undefined,
                });
            }
            throw toError(error);
        }
    }

    private initializeParams(): Record<string, unknown> {
        const folder = this.workspaceFolder();
        return {
            processId: process.pid,
            clientInfo: { name: 'CoC' },
            rootUri: folder.uri,
            workspaceFolders: [folder],
            capabilities: this.options.clientCapabilities ?? DEFAULT_CLIENT_CAPABILITIES,
            initializationOptions: this.definition.initializationOptions,
        };
    }

    private workspaceFolder(): { uri: string; name: string } {
        const rootPath = path.resolve(this.options.rootPath);
        return { uri: pathToFileURL(rootPath).href, name: path.basename(rootPath) };
    }

    private handleProcessError(child: ChildProcessWithoutNullStreams, error: NodeJS.ErrnoException): void {
        this.report(error);
        if (this.child !== child) {
            return;
        }
        this.failUnavailable(error);
    }

    private handleProcessExit(
        child: ChildProcessWithoutNullStreams,
        code: number | null,
        signal: NodeJS.Signals | null,
    ): void {
        if (this.disposed || this.child !== child) {
            return;
        }
        this.child = undefined;
        this.connection?.dispose('Language server exited');
        this.connection = undefined;
        this.progressTokens.clear();
        const how = signal ? `signal ${signal}` : `exit code ${code}`;
        this.lastCrashDetail = this.reachedReady
            ? `Language server crashed (${how})`
            : `Language server exited during initialization (${how})`;
        this.clientRequests.reset();
        if (this.references === 0) {
            this.setState({
                status: 'disabled',
                detail: `Language server stopped (${how})`,
                capabilities: undefined,
                dynamicRegistrations: [],
            });
            return;
        }
        this.scheduleRestart(how);
    }

    /**
     * A crash while something still holds the session is retried with doubling
     * backoff; exhausting the budget leaves a `failed` state the user can retry.
     */
    private scheduleRestart(how: string): void {
        const maxRestarts = this.options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
        if (this.restarts >= maxRestarts) {
            this.setState({
                status: 'failed',
                detail: this.describeFailure(`${this.lastCrashDetail} and did not recover`),
                capabilities: undefined,
                dynamicRegistrations: [],
            });
            return;
        }
        const base = this.options.restartBackoffMs ?? DEFAULT_RESTART_BACKOFF_MS;
        const delay = base * 2 ** this.restarts;
        this.restarts++;
        this.setState({
            status: 'reconnecting',
            detail: `${this.lastCrashDetail}; restarting`,
            capabilities: undefined,
            dynamicRegistrations: [],
            restarts: this.restarts,
        });
        this.clearRestartTimer();
        this.restartTimer = setTimeout(() => {
            this.restartTimer = undefined;
            if (this.disposed || this.references === 0) {
                return;
            }
            this.start().catch((error: unknown) => this.report(toError(error)));
        }, delay);
        this.restartTimer.unref?.();
    }

    private scheduleIdleStop(): void {
        this.clearIdleTimer();
        const idleTimeoutMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
        this.idleTimer = setTimeout(() => {
            this.idleTimer = undefined;
            if (this.disposed || this.references > 0) {
                return;
            }
            void this.stop('Stopped after idle timeout').catch((error: unknown) => this.report(toError(error)));
        }, idleTimeoutMs);
        this.idleTimer.unref?.();
    }

    private clearIdleTimer(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
    }

    private clearRestartTimer(): void {
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = undefined;
        }
    }

    /** A missing or unrunnable executable is configuration, not a crash. */
    private failUnavailable(error: unknown): void {
        this.child = undefined;
        this.connection?.dispose('Language server could not start');
        this.connection = undefined;
        this.progressTokens.clear();
        this.clientRequests.reset();
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const missing = code === 'ENOENT';
        this.setState({
            status: missing ? 'unavailable' : 'failed',
            detail: missing
                ? [
                      `Executable not found: ${this.commandLabel ?? this.definition.command}`,
                      this.unavailableDetail,
                  ]
                      .filter(Boolean)
                      .join('. ')
                : this.describeFailure('Language server could not start', error),
            capabilities: undefined,
            dynamicRegistrations: [],
            recoveryCommand: missing ? this.recoveryCommand : undefined,
        });
    }

    private describeFailure(prefix: string, error?: unknown): string {
        const parts = [prefix];
        if (error) {
            parts.push(this.sanitizeDetail(toError(error).message));
        }
        const stderr = this.stderrTail.trim();
        if (stderr) {
            parts.push(this.sanitizeDetail(stderr.split('\n').slice(-3).join(' ')));
        }
        return parts.join(': ');
    }

    private sanitizeDetail(value: string): string {
        let sanitized = value;
        for (const secret of [this.options.rootPath, this.definition.command]) {
            if (path.isAbsolute(secret)) {
                sanitized = sanitized.split(secret).join(path.basename(secret));
            }
        }
        return sanitized
            .replace(/\b[A-Z_][A-Z0-9_]*=[^\s]+/g, '[environment value]')
            .replace(/(?:[A-Za-z]:[\\/]|\/)(?:[^\s:;,.()[\]]+[\\/])+[^\s:;,.()[\]]*/g, '[path]');
    }

    /** Keeps a bounded tail of stderr for failure messages, never the whole log. */
    private appendStderr(chunk: string): void {
        this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_CHARS);
    }

    private handleProgress(connection: LanguageServerConnection, params: unknown): void {
        if (!params || typeof params !== 'object') {
            return;
        }
        const progress = params as { token?: unknown; value?: { kind?: unknown } };
        if ((typeof progress.token !== 'string' && typeof progress.token !== 'number') || !progress.value) {
            return;
        }
        if (progress.value.kind === 'begin') {
            const wasIdle = this.progressTokens.size === 0;
            this.progressTokens.add(progress.token);
            if (wasIdle) {
                connection.setRequestTimeoutsSuspended(true);
                if (this.isReady) {
                    this.setState({ status: 'indexing' });
                }
            }
            return;
        }
        if (progress.value.kind !== 'end' || !this.progressTokens.delete(progress.token)) {
            return;
        }
        if (this.progressTokens.size === 0) {
            connection.setRequestTimeoutsSuspended(false);
            if (this.connection === connection && this.state.status === 'indexing') {
                this.setState({ status: 'ready' });
            }
        }
    }

    private setState(patch: Partial<LanguageServerSessionState>): void {
        this.state = { ...this.state, ...patch };
        const state = this.getState();
        this.options.onStateChange?.(state);
        for (const handler of [...this.stateHandlers]) {
            try {
                handler(state);
            } catch (error) {
                this.report(toError(error));
            }
        }
    }

    private report(error: Error): void {
        this.options.onError?.(error);
    }
}

interface InitializeResult {
    capabilities?: Record<string, unknown>;
    serverInfo?: { name?: string; version?: string };
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}
