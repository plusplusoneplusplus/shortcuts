/**
 * One language-server process session.
 *
 * A session owns a child process started from a definition's structured
 * command and argument vector, the LSP initialize/shutdown handshake, the
 * timers and the handlers callers register. The concise status a user sees,
 * restart backoff after a crash, failure texts, `$/progress` tracking,
 * document references and priming are decided natively
 * (`LanguageServerSessionLifecycle` in `coc-native`); this class tells it
 * what happened and publishes the state it answers.
 *
 * It knows nothing about TypeScript: everything language-specific arrives in
 * the definition. The process and its transport are `LanguageServerConnection`
 * (native, in `coc-native`).
 */

import {
    LanguageServerClientRequests,
    LanguageServerConnection,
    LanguageServerRequestError,
    LanguageServerSessionLifecycle,
    defaultClientCapabilities,
    textDocumentUri,
    type DynamicRegistration,
    type LanguageServerDefinition,
    type LanguageServerJsonValue as JsonValue,
    type LanguageServerPrimeDocument,
    type LanguageServerSessionState,
    type LanguageServerStatus,
    type SendRequestOptions,
    type ServerNotificationHandler,
    type ServerRequestHandler,
} from '@plusplusoneplusplus/coc-native';
import * as path from 'path';
import { pathToFileURL } from 'url';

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
     * project; see `resolvePrimeDocument` in coc-native.
     */
    primeDocument?: () => LanguageServerPrimeDocument | undefined;
    /** Client capabilities sent in `initialize`. Defaults to `defaultClientCapabilities()`. */
    clientCapabilities?: JsonValue;
    /** Bound on the initialize handshake. Defaults to 20 seconds. */
    startTimeoutMs?: number;
    /** Per-request bound passed to the connection. Defaults to 30 seconds. */
    requestTimeoutMs?: number;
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

const SEMANTIC_TOKENS_REFRESH = 'workspace/semanticTokens/refresh';

const DEFAULT_START_TIMEOUT_MS = 20_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_KILL_GRACE_MS = 2_000;

export class LanguageServerSession {
    private readonly options: LanguageServerSessionOptions;
    private definition: LanguageServerDefinition;
    private env?: NodeJS.ProcessEnv;
    private readonly readyHandlers = new Set<(connection: LanguageServerConnection) => void>();
    private readonly stateHandlers = new Set<(state: LanguageServerSessionState) => void>();
    private readonly notificationHandlers = new Map<string, Set<ServerNotificationHandler>>();
    private readonly requestHandlers = new Map<string, ServerRequestHandler>();
    private readonly clientRequests: LanguageServerClientRequests;
    /** Status, restarts, progress, references and priming, decided natively. */
    private readonly lifecycle: LanguageServerSessionLifecycle;
    /** The running process, until it is gone; outlives {@link connection} during teardown. */
    private child?: LanguageServerConnection;
    /** The same process while its traffic is live. */
    private connection?: LanguageServerConnection;
    /** The latest process, for its stderr tail in failure messages. */
    private lastProcess?: LanguageServerConnection;
    private starting?: Promise<void>;
    /** In-flight {@link stop}; a start waits for it rather than racing its teardown. */
    private stopping?: Promise<void>;
    private restartTimer?: NodeJS.Timeout;
    private idleTimer?: NodeJS.Timeout;
    private disposed = false;
    private state: LanguageServerSessionState;

    constructor(options: LanguageServerSessionOptions) {
        this.options = options;
        this.definition = options.definition;
        this.env = options.env;
        this.lifecycle = new LanguageServerSessionLifecycle({
            definitionId: this.definition.id,
            displayName: this.definition.displayName,
            runtimeLabel: options.runtimeLabel,
            rootPath: options.rootPath,
            command: this.definition.command,
            commandLabel: options.commandLabel,
            unavailableDetail: options.unavailableDetail,
            recoveryCommand: options.recoveryCommand,
            maxRestarts: options.maxRestarts,
            restartBackoffMs: options.restartBackoffMs,
        });
        this.clientRequests = new LanguageServerClientRequests({
            settings: this.definition.settings,
            workspaceFolders: () => [this.workspaceFolder()],
            onRegistrationsChanged: (registrations) => this.publish(this.lifecycle.setRegistrations(registrations)),
            // A server request, delivered to subscribers like a notification
            // so the bridge can forward it to every attached browser.
            onSemanticTokensRefresh: () => {
                for (const handler of [...(this.notificationHandlers.get(SEMANTIC_TOKENS_REFRESH) ?? [])]) {
                    handler(undefined);
                }
            },
        });
        this.state = this.lifecycle.state;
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
        this.lifecycle.attach();
        this.clearIdleTimer();
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            if (this.lifecycle.release()) {
                this.scheduleIdleStop();
            }
        };
    }

    get referenceCount(): number {
        return this.lifecycle.references;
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
        if (this.lifecycle.wantsPrime(method)) {
            this.openPrimeDocument();
        }
        return connection.sendRequest<T>(method, params, options);
    }

    /** Sends a notification to a running server. Returns false when it is not running. */
    sendNotification(method: string, params?: unknown): boolean {
        // The editor's document has to lead: a server that answers workspace
        // queries from the first open file would otherwise keep answering
        // from the primed one for the rest of the session.
        const primed = this.lifecycle.noteNotification(method, textDocumentUri(params));
        if (primed) {
            this.connection?.sendNotification('textDocument/didClose', { textDocument: { uri: primed } });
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
        this.lifecycle.resetRestarts();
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
        this.publish(this.lifecycle.stopped(detail));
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
    private terminate(child: LanguageServerConnection): Promise<void> {
        if (child.hasExited) {
            return Promise.resolve();
        }
        const graceMs = this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
        return new Promise<void>((resolve) => {
            const timers: NodeJS.Timeout[] = [];
            let finished = false;
            const finish = (): void => {
                if (finished) {
                    return;
                }
                finished = true;
                for (const timer of timers) {
                    clearTimeout(timer);
                }
                resolve();
            };
            void child.waitForExit().then(finish);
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

    /** Signals the process tree, reporting rather than throwing if it is already gone. */
    private signal(child: LanguageServerConnection, signal?: 'SIGTERM' | 'SIGKILL'): boolean {
        try {
            child.kill(signal);
            return true;
        } catch (error) {
            this.report(toError(error));
            return false;
        }
    }

    /**
     * Opens the priming document, if this session has one. Doing it here
     * rather than at handshake keeps the cost off sessions that only ever
     * serve the file a user is editing.
     */
    private openPrimeDocument(): void {
        const document = this.options.primeDocument?.();
        if (!document) {
            return;
        }
        const sent = this.connection?.sendNotification('textDocument/didOpen', {
            textDocument: { uri: document.uri, languageId: document.languageId, version: 1, text: document.text },
        });
        if (sent) {
            this.lifecycle.primed(document.uri);
        }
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
            this.env = prepared.env;
            this.lifecycle.prepared({
                command: prepared.definition.command,
                runtimeLabel: prepared.runtimeLabel,
                commandLabel: prepared.commandLabel,
                unavailableDetail: prepared.unavailableDetail,
                recoveryCommand: prepared.recoveryCommand,
            });
            this.state = this.lifecycle.state;
        }
        this.publish(this.lifecycle.beginLaunch(new Date().toISOString()));
        this.lastProcess = undefined;
        let child: LanguageServerConnection;
        try {
            // Never a shell: the command and arguments stay a structured
            // vector, so nothing in a repository can be executed as script.
            // Workspace search paths reach the server and the tools it runs
            // itself (cargo, rustup proxies) through `env`; undefined inherits.
            child = new LanguageServerConnection({
                command: this.definition.command,
                args: this.definition.args,
                cwd: this.options.rootPath,
                env: this.env,
                requestTimeoutMs: this.options.requestTimeoutMs,
                onError: (error) => this.report(error),
                // Bound to this specific process: a restart leaves the previous
                // child's late exit in flight, and it must not tear down the
                // connection its successor already owns.
                onExit: (how) => this.handleProcessExit(child, how),
            });
        } catch (error) {
            this.report(toError(error));
            this.failUnavailable(error);
            throw new LanguageServerRequestError('closed', 'initialize', 'Language server could not start');
        }
        this.child = child;
        this.lastProcess = child;
        const connection = child;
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
            const result = await connection.sendRequest('initialize', this.initializeParams(), {
                timeoutMs: this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS,
            });
            connection.sendNotification('initialized', {});
            if (this.definition.settings !== undefined) {
                connection.sendNotification('workspace/didChangeConfiguration', { settings: this.definition.settings });
            }
            this.publish(this.lifecycle.handshakeSucceeded(result, this.clientRequests.getRegistrations()));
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
            // A process that never finished `initialize` gets the same
            // escalation as one being stopped. Wait for it to exit before
            // rejecting so callers may safely remove its working directory.
            await this.terminate(child);
            // A spawn `error` event already classified this as `unavailable`;
            // the lifecycle keeps that rather than overwriting it.
            const timeout = error instanceof LanguageServerRequestError && error.failure === 'timeout';
            const state = this.lifecycle.handshakeFailed(timeout, error ? toError(error).message : undefined, this.stderrTail());
            if (state) {
                this.publish(state);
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
            capabilities: this.options.clientCapabilities ?? defaultClientCapabilities(),
            initializationOptions: this.definition.initializationOptions,
        };
    }

    private workspaceFolder(): { uri: string; name: string } {
        const rootPath = path.resolve(this.options.rootPath);
        return { uri: pathToFileURL(rootPath).href, name: path.basename(rootPath) };
    }

    /** `how` is `signal SIGTERM` or `exit code 1`. */
    private handleProcessExit(child: LanguageServerConnection, how: string): void {
        if (this.disposed || this.child !== child) {
            return;
        }
        this.child = undefined;
        this.connection?.dispose('Language server exited');
        this.connection = undefined;
        this.clientRequests.reset();
        const outcome = this.lifecycle.processExited(how, this.stderrTail());
        this.publish(outcome.state);
        if (outcome.action === 'restart') {
            this.scheduleRestart(outcome.delayMs);
        }
    }

    /** A crash while something still holds the session is retried after the lifecycle's backoff. */
    private scheduleRestart(delayMs: number): void {
        this.clearRestartTimer();
        this.restartTimer = setTimeout(() => {
            this.restartTimer = undefined;
            if (this.disposed || !this.lifecycle.restartDue()) {
                return;
            }
            this.start().catch((error: unknown) => this.report(toError(error)));
        }, delayMs);
        this.restartTimer.unref?.();
    }

    private scheduleIdleStop(): void {
        this.clearIdleTimer();
        const idleTimeoutMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
        this.idleTimer = setTimeout(() => {
            this.idleTimer = undefined;
            if (this.disposed || !this.lifecycle.idleDue()) {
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
        this.clientRequests.reset();
        const code = (error as { code?: unknown } | undefined)?.code;
        this.publish(this.lifecycle.spawnFailed(
            typeof code === 'string' ? code : undefined,
            toError(error).message,
            this.stderrTail(),
        ));
    }

    /** A bounded tail of the latest process's stderr (4000 characters), never the whole log. */
    private stderrTail(): string {
        return this.lastProcess?.stderrTail() ?? '';
    }

    private handleProgress(connection: LanguageServerConnection, params: unknown): void {
        const { suspend, state } = this.lifecycle.progress(params, this.connection !== undefined, this.connection === connection);
        if (suspend !== undefined) {
            connection.setRequestTimeoutsSuspended(suspend);
        }
        if (state) {
            this.publish(state);
        }
    }

    private publish(state: LanguageServerSessionState): void {
        this.state = state;
        const snapshot = this.getState();
        this.options.onStateChange?.(snapshot);
        for (const handler of [...this.stateHandlers]) {
            try {
                handler(snapshot);
            } catch (error) {
                this.report(toError(error));
            }
        }
    }

    private report(error: Error): void {
        this.options.onError?.(error);
    }
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}
