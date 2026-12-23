/**
 * CoC's Claude client: the slice of `@anthropic-ai/claude-agent-sdk`'s
 * `query()` CoC uses, spoken directly to the Claude Code CLI in stream-json
 * mode over the native connection (`@plusplusoneplusplus/coc-native`
 * `ClaudeCliConnection`).
 *
 * What goes on the wire follows the pinned SDK (see
 * {@link CLAUDE_AGENT_SDK_VERSION}): the same flags for the options CoC sets,
 * the same environment markers, `initialize` first (hooks and system prompt),
 * then the caller's user messages. CLI `can_use_tool` and `hook_callback`
 * requests reach the caller's callbacks. Like the SDK, stdin stays open after
 * the input ends until the run ends (a `result` with the session idle), so
 * the CLI can still ask for permissions and run hooks.
 */

import { existsSync } from 'fs';
import {
    ClaudeCliConnection,
    claudeCliArgs,
    claudeCliEnv,
    claudeCliPackages,
    claudeSystemPromptFields,
    createClaudeRun,
    RemoteClaudeQuery,
    RemoteClaudeTurn,
    turnOwner,
    type ClaudeCliMessage,
    type InternalChannelClient,
    type NativeClaudeRun,
} from '@plusplusoneplusplus/coc-native';
import { claudeProcessEnv } from './base-url';
import type { WslAgent } from '../wsl/wsl-agent';

/** The SDK release whose wire behaviour this client follows (and whose CLI binary it runs). */
export const CLAUDE_AGENT_SDK_VERSION = '0.3.327';
/** The SDK's package; its per-platform packages carry the CLI binary. */
export const CLAUDE_AGENT_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
/** How long a closed query waits for the CLI to exit before killing it (the SDK's). */
export const CLOSE_GRACE_MS = 2_000;
/** How long after a `result` the run may stay busy before it counts as ended (the SDK's). */
export const RUN_END_CEILING_MS = 600_000;
/** The error a query aborted through its `AbortController` ends with (the SDK's). */
export const ABORTED_MESSAGE = 'Claude Code process aborted by user';

export type ClaudePermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto';

/** MCP servers CoC passes (`--mcp-config`); in-process SDK servers are not supported. */
export type ClaudeMcpServerConfig =
    | { type?: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; alwaysLoad?: boolean }
    | { type: 'http'; url: string; headers?: Record<string, string>; alwaysLoad?: boolean; timeout?: number }
    | { type: 'sse'; url: string; headers?: Record<string, string> };

/** A lifecycle hook callback; its result is the CLI's hook answer (e.g. `{ continue: false }`). */
export type ClaudeHookCallback = (
    input: unknown,
    toolUseId?: string,
    options?: { signal: AbortSignal },
) => Promise<Record<string, unknown>>;

export interface ClaudeHookCallbackMatcher {
    matcher?: string;
    timeout?: number;
    hooks: ClaudeHookCallback[];
}

/** The host permission prompt. Resolve an explicit allow or deny. */
export type ClaudeCanUseTool = (
    toolName: string,
    input: Record<string, unknown>,
    options: { signal: AbortSignal; toolUseID: string },
) => Promise<
    | { behavior: 'allow'; updatedInput?: Record<string, unknown> }
    | { behavior: 'deny'; message: string }
>;

/** One user message written to the CLI. */
export interface ClaudeStreamingUserMessage {
    type: 'user';
    message: { role: 'user'; content: unknown };
    parent_tool_use_id: string | null;
}

export interface ClaudeQueryOptions {
    prompt: AsyncIterable<ClaudeStreamingUserMessage>;
    abortController?: AbortController;
    options?: {
        cwd?: string;
        /** Called with the CLI's process id once it starts. */
        onProcessSpawned?: (pid: number) => void;
        model?: string;
        effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
        additionalDirectories?: string[];
        sandbox?: Record<string, unknown> & { enabled?: boolean; failIfUnavailable?: boolean };
        /** A string replaces the system prompt; the preset keeps Claude Code's, with `append` added. Omitted: empty. */
        systemPrompt?: string | string[] | { type: 'preset'; preset: 'claude_code'; append?: string };
        permissionMode?: ClaudePermissionMode;
        allowDangerouslySkipPermissions?: boolean;
        allowedTools?: string[];
        disallowedTools?: string[];
        mcpServers?: Record<string, ClaudeMcpServerConfig>;
        resume?: string;
        /** With `resume`: write the history to a new session (`sessionId`, or a fresh id) instead of appending. */
        forkSession?: boolean;
        /** With `resume`: keep the history only up to and including this transcript entry. */
        resumeSessionAt?: string;
        sessionId?: string;
        /** The CLI binary; omitted: the one the SDK's platform package installs. */
        pathToClaudeCodeExecutable?: string;
        hooks?: Partial<Record<string, ClaudeHookCallbackMatcher[]>>;
        includePartialMessages?: boolean;
        canUseTool?: ClaudeCanUseTool;
        settingSources?: Array<'user' | 'project' | 'local'>;
        plugins?: Array<{ type: 'local'; path: string }>;
        settings?: Record<string, unknown>;
        /** Built-in tools to offer; `[]` offers none. Omitted: Claude Code's own set. */
        tools?: string[];
        /** Start without CLAUDE.md, skills, plugins, hooks and configured MCP servers; sign-in settings still apply. */
        safeMode?: boolean;
        /** `false`: write no session transcript. */
        persistSession?: boolean;
        /** The CLI's whole environment; omitted: this process's. */
        env?: Record<string, string | undefined>;
        /** Runs the CLI in a WSL distribution; paths in the other options are this computer's. */
        wsl?: WslAgent;
    };
}

export interface ClaudeAccountInfo {
    email?: string;
    organization?: string;
    subscriptionType?: string;
    tokenSource?: string;
    apiKeySource?: string;
    apiProvider?: string;
}

/** A running query: the CLI's messages in order, plus its control requests. */
export interface ClaudeQuery extends AsyncIterable<Record<string, unknown>> {
    accountInfo(): Promise<ClaudeAccountInfo>;
    supportedModels(): Promise<Array<{ value?: string; displayName?: string; description?: string }>>;
    supportedCommands(): Promise<Array<{ name?: string; aliases?: string[] }>>;
    getContextUsage(): Promise<Record<string, unknown>>;
    interrupt(): Promise<void>;
    /** End the query: close the CLI's input, give it {@link CLOSE_GRACE_MS} to exit, then kill it. */
    return(value?: unknown): Promise<{ done: true; value: unknown }>;
}

/** A query whose turns are translated where it runs (coc-server, `COC_TURN_OWNER_CLAUDE=server`). */
export interface RemoteClaudeCliQuery extends ClaudeQuery {
    /** A new turn: the frames read from now on are its own. */
    beginTurn(promptUuid: string, sessionId: string, live: boolean): RemoteClaudeTurn;
}

/**
 * Start a query. Never throws: a CLI that can't start, exits with an error
 * or is aborted ends the iteration with that error. With
 * `COC_TURN_OWNER_CLAUDE=server` the CLI runs in coc-server
 * ({@link remoteQuery}), never here.
 */
export function query(params: ClaudeQueryOptions): ClaudeQuery {
    return turnOwner('claude') === 'server' ? remoteQuery(params) : new CliQuery(params);
}

/**
 * Start a query whose CLI process, run rule and turn translation run in
 * coc-server. The same options, flags, environment and callbacks as
 * {@link query} in this process; when coc-server cannot run it, the
 * iteration fails with an error naming `COC_TURN_OWNER_CLAUDE=server`.
 */
export function remoteQuery(params: ClaudeQueryOptions, channel?: () => InternalChannelClient): RemoteClaudeCliQuery {
    return new RemoteCliQuery(params, channel);
}

/**
 * The Claude Code CLI packages for a platform, preferred first: on Linux the
 * musl build first when Node runs without glibc. CoC pins these at
 * {@link CLAUDE_AGENT_SDK_VERSION} as optional dependencies.
 */
export function claudeCodeBinaryPackages(
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
    preferMusl: boolean = platform === 'linux' && !hasGlibc(),
): string[] {
    return claudeCliPackages(platform, arch, preferMusl);
}

/** The CLI binary's path inside its package. */
export const claudeCodeBinaryName = (platform: NodeJS.Platform = process.platform): string =>
    platform === 'win32' ? 'claude.exe' : 'claude';

/**
 * The installed CLI binary (see {@link claudeCodeBinaryPackages}), or
 * `undefined` when none is installed.
 */
export function resolveClaudeCodeBinary(
    resolve: (request: string) => string = request => require.resolve(request),
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
    preferMusl: boolean = platform === 'linux' && !hasGlibc(),
): string | undefined {
    const binary = claudeCodeBinaryName(platform);
    for (const name of claudeCodeBinaryPackages(platform, arch, preferMusl)) {
        try {
            const candidate = resolve(`${name}/${binary}`);
            if (existsSync(candidate)) return candidate;
        } catch {
            // not installed
        }
    }
    return undefined;
}

function hasGlibc(): boolean {
    const report = typeof process.report?.getReport === 'function'
        ? (process.report.getReport() as { header?: { glibcVersionRuntime?: string } })
        : undefined;
    return report?.header?.glibcVersionRuntime !== undefined;
}

/** `options` with this computer's paths as the CLI in WSL opens them. */
function wslOptions(options: NonNullable<ClaudeQueryOptions['options']>, wsl: WslAgent): NonNullable<ClaudeQueryOptions['options']> {
    return {
        ...options,
        ...(options.additionalDirectories ? { additionalDirectories: wsl.toLinux(options.additionalDirectories) } : {}),
        ...(options.plugins ? { plugins: wsl.toLinux(options.plugins) } : {}),
        ...(options.settings ? { settings: wsl.toLinux(options.settings) } : {}),
        ...(options.mcpServers ? { mcpServers: wsl.mcpServers(options.mcpServers) } : {}),
    };
}

/** The CLI's environment: the caller's (or this process's) plus the SDK's markers. */
export function buildClaudeCliEnv(env: Record<string, string | undefined> | undefined): Record<string, string> {
    return claudeCliEnv(env ?? claudeProcessEnv(), CLAUDE_AGENT_SDK_VERSION);
}

/** The `initialize` hooks payload; registers each callback under its id. */
function hookPayload(
    hooks: NonNullable<ClaudeQueryOptions['options']>['hooks'],
    callbacks: Map<string, ClaudeHookCallback>,
): Record<string, unknown> | undefined {
    if (!hooks) return undefined;
    const payload: Record<string, unknown> = {};
    for (const [event, matchers] of Object.entries(hooks)) {
        if (!matchers?.length) continue;
        payload[event] = matchers.map(matcher => ({
            matcher: matcher.matcher,
            hookCallbackIds: matcher.hooks.map(callback => {
                const id = `hook_${callbacks.size}`;
                callbacks.set(id, callback);
                return id;
            }),
            timeout: matcher.timeout,
        }));
    }
    return payload;
}

/** Answers the CLI's `can_use_tool` request with the caller's callback. */
async function answerCanUseTool(
    canUseTool: ClaudeCanUseTool | undefined,
    request: Record<string, unknown>,
    signal: AbortSignal,
): Promise<Record<string, unknown>> {
    if (!canUseTool) throw new Error('canUseTool callback is not provided.');
    const toolUseID = request.tool_use_id as string;
    const answer = await canUseTool(
        request.tool_name as string,
        (request.input ?? {}) as Record<string, unknown>,
        { signal, toolUseID },
    );
    return { ...answer, toolUseID };
}

/** Answers the CLI's `hook_callback` request with the registered callback. */
function answerHookCallback(
    callbacks: Map<string, ClaudeHookCallback>,
    request: Record<string, unknown>,
    signal: AbortSignal,
): Promise<Record<string, unknown>> {
    const id = request.callback_id as string;
    const callback = callbacks.get(id);
    if (!callback) throw new Error(`No hook callback found for ID: ${id}`);
    return callback(request.input, request.tool_use_id as string | undefined, { signal });
}

/** The CLI binary to run, or the SDK's error when none is installed. */
function claudeCommand(options: NonNullable<ClaudeQueryOptions['options']>): string | undefined {
    const command = options.pathToClaudeCodeExecutable ?? resolveClaudeCodeBinary();
    if (!command && !options.wsl) {
        throw new Error(
            `Native CLI binary for ${process.platform}-${process.arch} not found. Reinstall ${CLAUDE_AGENT_SDK_PACKAGE} ` +
                'without --omit=optional, or set options.pathToClaudeCodeExecutable.',
        );
    }
    return command;
}

function abortError(): Error {
    const error = new Error(ABORTED_MESSAGE);
    error.name = 'AbortError';
    return error;
}

class CliQuery implements ClaudeQuery {
    private readonly abortController: AbortController;
    private readonly wsl: WslAgent | undefined;
    private cli: ClaudeCliConnection | undefined;
    private readonly hookCallbacks = new Map<string, ClaudeHookCallback>();
    private readonly initialization: Promise<Record<string, unknown>>;
    private readonly bidirectional: boolean;

    // Messages for the iterator.
    private readonly queue: Array<Record<string, unknown>> = [];
    private wake: (() => void) | undefined;
    private finished = false;
    private failure: Error | undefined;

    // The run (the SDK's end-of-run rule, decided natively).
    private readonly run: NativeClaudeRun;
    private runEndCeiling: ReturnType<typeof setTimeout> | undefined;
    private readonly runEndWaiters: Array<() => void> = [];

    private closing = false;
    private exited: Promise<void>;
    private markExited!: () => void;

    constructor(params: ClaudeQueryOptions) {
        const options = params.options ?? {};
        this.wsl = options.wsl;
        this.abortController = params.abortController ?? new AbortController();
        this.bidirectional = !!options.canUseTool || Object.keys(options.hooks ?? {}).length > 0;
        this.run = createClaudeRun(this.bidirectional);
        this.exited = new Promise(resolve => (this.markExited = resolve));

        let initializeResult: Promise<Record<string, unknown>>;
        try {
            const command = claudeCommand(options);
            if (this.abortController.signal.aborted) throw abortError();
            const env = buildClaudeCliEnv(options.env);
            const launch = this.wsl?.launch(claudeCliArgs(wslOptions(options, this.wsl)), env);
            const cli = new ClaudeCliConnection(launch ? { command: launch.command, args: launch.args, env: launch.env } : {
                command: command!,
                args: claudeCliArgs(options),
                ...(options.cwd ? { cwd: options.cwd } : {}),
                env,
            });
            this.cli = cli;
            try {
                options.onProcessSpawned?.(cli.pid);
            } catch {
                // the caller's bookkeeping must not stop the query
            }
            this.wire(cli, options);
            initializeResult = cli.request('initialize', {
                hooks: hookPayload(options.hooks, this.hookCallbacks),
                ...claudeSystemPromptFields(options.systemPrompt),
            });
            this.abortController.signal.addEventListener('abort', this.onAbort, { once: true });
            void this.pumpInput(params.prompt);
        } catch (error) {
            initializeResult = Promise.reject(error);
            this.fail(error instanceof Error ? error : new Error(String(error)));
            this.markExited();
        }
        this.initialization = initializeResult;
        this.initialization.catch(() => {});
    }

    // ── Control requests ────────────────────────────────────────────────────

    async accountInfo(): Promise<ClaudeAccountInfo> {
        return ((await this.initialization).account ?? {}) as ClaudeAccountInfo;
    }

    async supportedModels(): Promise<Array<{ value?: string; displayName?: string; description?: string }>> {
        return ((await this.initialization).models ?? []) as Array<{ value?: string; displayName?: string; description?: string }>;
    }

    async supportedCommands(): Promise<Array<{ name?: string; aliases?: string[] }>> {
        return ((await this.initialization).commands ?? []) as Array<{ name?: string; aliases?: string[] }>;
    }

    getContextUsage(): Promise<Record<string, unknown>> {
        return this.control('get_context_usage');
    }

    async interrupt(): Promise<void> {
        await this.control('interrupt');
    }

    private control(subtype: string): Promise<Record<string, unknown>> {
        if (!this.cli || this.closing) return Promise.reject(new Error('Query closed before response received'));
        return this.cli.request(subtype);
    }

    // ── Iteration ───────────────────────────────────────────────────────────

    [Symbol.asyncIterator](): AsyncIterator<Record<string, unknown>> {
        return {
            next: () => this.next(),
            return: value => this.return(value),
        };
    }

    private async next(): Promise<IteratorResult<Record<string, unknown>>> {
        for (;;) {
            const message = this.queue.shift();
            if (message) return { done: false, value: message };
            if (this.failure) {
                const failure = this.failure;
                return Promise.reject(failure);
            }
            if (this.finished) return { done: true, value: undefined };
            await new Promise<void>(resolve => (this.wake = resolve));
            this.wake = undefined;
        }
    }

    async return(value?: unknown): Promise<{ done: true; value: unknown }> {
        await this.close();
        this.queue.length = 0;
        this.finish();
        return { done: true, value };
    }

    /** Close the input, wait {@link CLOSE_GRACE_MS} for the CLI to exit, then kill it. */
    private async close(): Promise<void> {
        if (this.closing) return this.exited;
        this.closing = true;
        this.clearRunEndCeiling();
        this.releaseRunEndWaiters();
        this.abortController.signal.removeEventListener('abort', this.onAbort);
        const cli = this.cli;
        if (!cli || cli.closedReason !== undefined) return;
        cli.endInput();
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([this.exited, new Promise<void>(resolve => (timer = setTimeout(resolve, CLOSE_GRACE_MS)))]);
        clearTimeout(timer);
        cli.dispose();
    }

    private readonly onAbort = (): void => {
        if (this.closing) return;
        this.closing = true;
        this.clearRunEndCeiling();
        this.releaseRunEndWaiters();
        this.fail(abortError());
        this.cli?.dispose();
        void this.wsl?.stop();
    };

    private push(message: Record<string, unknown>): void {
        if (this.finished || this.failure) return;
        this.queue.push(message);
        this.wake?.();
    }

    private finish(): void {
        this.finished = true;
        this.wake?.();
    }

    private fail(error: Error): void {
        if (this.finished || this.failure) return;
        this.failure = error;
        this.wake?.();
    }

    // ── The CLI ─────────────────────────────────────────────────────────────

    private wire(cli: ClaudeCliConnection, options: NonNullable<ClaudeQueryOptions['options']>): void {
        cli.onMessage((message, line) => this.onMessage(message, line));
        cli.onRequest('can_use_tool', (request, signal) => answerCanUseTool(options.canUseTool, request, signal));
        cli.onRequest('hook_callback', (request, signal) => answerHookCallback(this.hookCallbacks, request, signal));
        cli.onClose(reason => this.onExit(reason));
    }

    private async pumpInput(prompt: AsyncIterable<ClaudeStreamingUserMessage>): Promise<void> {
        let count = 0;
        try {
            for await (const message of prompt) {
                if (this.closing) return;
                count += 1;
                this.run.input();
                this.clearRunEndCeiling();
                this.cli?.send(message as unknown as ClaudeCliMessage);
            }
            if (this.closing) return;
            if (count > 0 && this.bidirectional) await this.waitForRunEnd();
            if (!this.closing) this.cli?.endInput();
        } catch (error) {
            this.fail(error instanceof Error ? error : new Error(String(error)));
            await this.close();
        }
    }

    private onMessage(message: ClaudeCliMessage, line: string): void {
        const { deliver, ceiling } = this.run.message(line);
        if (ceiling) this.clearRunEndCeiling();
        if (ceiling === 'arm' && !this.closing) this.armRunEndCeiling();
        if (this.run.ended) this.releaseRunEndWaiters();
        if (deliver) this.push(message);
    }

    private onExit(reason: string): void {
        this.clearRunEndCeiling();
        this.releaseRunEndWaiters();
        this.markExited();
        const error = this.closing ? null : this.run.exitError(reason);
        if (error === null) this.finish();
        else this.fail(new Error(error));
    }

    private waitForRunEnd(): Promise<void> {
        if (this.run.ended || this.closing) return Promise.resolve();
        return new Promise(resolve => this.runEndWaiters.push(resolve));
    }

    private releaseRunEndWaiters(): void {
        for (const resolve of this.runEndWaiters.splice(0)) resolve();
    }

    private armRunEndCeiling(): void {
        this.runEndCeiling = setTimeout(() => {
            this.run.expire();
            this.releaseRunEndWaiters();
        }, RUN_END_CEILING_MS);
        this.runEndCeiling.unref?.();
    }

    private clearRunEndCeiling(): void {
        clearTimeout(this.runEndCeiling);
        this.runEndCeiling = undefined;
    }
}

/**
 * {@link query} with the CLI in coc-server: this side builds the launch and
 * the `initialize` request exactly as {@link CliQuery} does and answers the
 * CLI's callbacks; coc-server runs the process, the run rule and, for turns
 * ({@link RemoteCliQuery.beginTurn}), the frame translation.
 */
class RemoteCliQuery implements RemoteClaudeCliQuery {
    private readonly remote: RemoteClaudeQuery | undefined;
    private readonly failure: Error | undefined;
    private readonly hookCallbacks = new Map<string, ClaudeHookCallback>();

    constructor(params: ClaudeQueryOptions, channel?: () => InternalChannelClient) {
        const options = params.options ?? {};
        const wsl = options.wsl;
        const abortController = params.abortController ?? new AbortController();
        try {
            const command = claudeCommand(options);
            if (abortController.signal.aborted) throw abortError();
            const env = buildClaudeCliEnv(options.env);
            const launch = wsl?.launch(claudeCliArgs(wslOptions(options, wsl)), env);
            const initialize = {
                hooks: hookPayload(options.hooks, this.hookCallbacks),
                ...claudeSystemPromptFields(options.systemPrompt),
            };
            abortController.signal.addEventListener('abort', () => { void wsl?.stop(); }, { once: true });
            this.remote = new RemoteClaudeQuery({
                launch: launch
                    ? { command: launch.command, args: launch.args, ...(launch.env ? { env: launch.env as Record<string, string> } : {}) }
                    : { command: command!, args: claudeCliArgs(options), ...(options.cwd ? { cwd: options.cwd } : {}), env },
                initialize: JSON.parse(JSON.stringify(initialize)) as Record<string, unknown>,
                bidirectional: !!options.canUseTool || Object.keys(options.hooks ?? {}).length > 0,
                prompt: params.prompt,
                signal: abortController.signal,
                abortError,
                ...(options.onProcessSpawned ? { onProcessSpawned: options.onProcessSpawned } : {}),
                onRequest: (subtype, request, signal) => {
                    if (subtype === 'can_use_tool') return answerCanUseTool(options.canUseTool, request, signal);
                    if (subtype === 'hook_callback') return answerHookCallback(this.hookCallbacks, request, signal);
                    throw new Error(`Unsupported control request subtype: ${subtype}`);
                },
                translate: true,
            }, channel);
        } catch (error) {
            this.failure = error instanceof Error ? error : new Error(String(error));
        }
    }

    beginTurn(promptUuid: string, sessionId: string, live: boolean): RemoteClaudeTurn {
        if (!this.remote) throw this.failure!;
        return this.remote.beginTurn(promptUuid, sessionId, live);
    }

    async accountInfo(): Promise<ClaudeAccountInfo> {
        return ((await this.initialized()).account ?? {}) as ClaudeAccountInfo;
    }

    async supportedModels(): Promise<Array<{ value?: string; displayName?: string; description?: string }>> {
        return ((await this.initialized()).models ?? []) as Array<{ value?: string; displayName?: string; description?: string }>;
    }

    async supportedCommands(): Promise<Array<{ name?: string; aliases?: string[] }>> {
        return ((await this.initialized()).commands ?? []) as Array<{ name?: string; aliases?: string[] }>;
    }

    getContextUsage(): Promise<Record<string, unknown>> {
        return this.control('get_context_usage');
    }

    async interrupt(): Promise<void> {
        await this.control('interrupt');
    }

    [Symbol.asyncIterator](): AsyncIterator<Record<string, unknown>> {
        if (!this.remote) {
            const failure = this.failure!;
            return { next: () => Promise.reject(failure), return: async value => ({ done: true, value }) };
        }
        return this.remote[Symbol.asyncIterator]();
    }

    async return(value?: unknown): Promise<{ done: true; value: unknown }> {
        if (this.remote) await this.remote.return(value);
        return { done: true, value };
    }

    private initialized(): Promise<Record<string, unknown>> {
        return this.remote ? this.remote.initialization : Promise.reject(this.failure);
    }

    private control(subtype: string): Promise<Record<string, unknown>> {
        return this.remote ? this.remote.control(subtype) : Promise.reject(new Error('Query closed before response received'));
    }
}
