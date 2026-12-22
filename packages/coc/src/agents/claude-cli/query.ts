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
import { ClaudeCliConnection, type ClaudeCliMessage } from '@plusplusoneplusplus/coc-native';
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

/** Message types that are protocol plumbing, not for the caller. */
const HIDDEN_TYPES = new Set(['control_request', 'control_response', 'control_cancel_request', 'keep_alive', 'transcript_mirror']);

/**
 * Start a query. Never throws: a CLI that can't start, exits with an error
 * or is aborted ends the iteration with that error.
 */
export function query(params: ClaudeQueryOptions): ClaudeQuery {
    return new CliQuery(params);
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
    const base = `${CLAUDE_AGENT_SDK_PACKAGE}-${platform === 'android' ? 'linux' : platform}-${arch}`;
    if (platform === 'android') return [`${base}-android`];
    if (platform === 'linux') return preferMusl ? [`${base}-musl`, base] : [base, `${base}-musl`];
    return [base];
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

/** `--name=value`. */
const flag = (name: string, value: string | number) => `${name}=${value}`;
/** `--name value`, or `--name=value` when the value would read as a flag. */
const flagPair = (name: string, value: string) =>
    value.length > 1 && value.startsWith('-') ? [flag(name, value)] : [name, value];

/** The CLI flags for `options`, in the SDK's order (stream-json flags are added natively). */
export function buildClaudeCliArgs(options: NonNullable<ClaudeQueryOptions['options']>): string[] {
    const args: string[] = [];
    if (options.effort) args.push(flag('--effort', options.effort));
    if (options.model) args.push(flag('--model', options.model));
    if (options.canUseTool) args.push('--permission-prompt-tool=stdio');
    if (options.resume) args.push(flag('--resume', options.resume));
    if (options.tools) args.push('--tools', options.tools.join(','));
    if (options.allowedTools?.length) args.push(flag('--allowedTools', options.allowedTools.join(',')));
    if (options.disallowedTools?.length) args.push(flag('--disallowedTools', options.disallowedTools.join(',')));
    if (options.mcpServers && Object.keys(options.mcpServers).length > 0) {
        args.push(...flagPair('--mcp-config', JSON.stringify({ mcpServers: options.mcpServers })));
    }
    if (options.safeMode) args.push('--safe-mode', '--strict-mcp-config');
    if (options.persistSession === false) args.push('--no-session-persistence');
    if (options.settingSources !== undefined) args.push(flag('--setting-sources', options.settingSources.join(',')));
    if (options.permissionMode) args.push(flag('--permission-mode', options.permissionMode));
    if (options.allowDangerouslySkipPermissions) args.push('--allow-dangerously-skip-permissions');
    if (options.includePartialMessages) args.push('--include-partial-messages');
    for (const dir of options.additionalDirectories ?? []) args.push(flag('--add-dir', dir));
    for (const plugin of options.plugins ?? []) {
        if (plugin.type !== 'local') throw new Error(`Unsupported plugin type: ${(plugin as { type: string }).type}`);
        args.push(flag('--plugin-dir', plugin.path));
    }
    if (options.forkSession) args.push('--fork-session');
    if (options.resumeSessionAt) args.push(flag('--resume-session-at', options.resumeSessionAt));
    if (options.sessionId) args.push(flag('--session-id', options.sessionId));
    const settings = mergeSandbox(options.settings, options.sandbox);
    if (settings) args.push(...flagPair('--settings', JSON.stringify(settings)));
    return args;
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

/** Flag-level settings with the sandbox option folded in, like the SDK does. */
function mergeSandbox(
    settings: Record<string, unknown> | undefined,
    sandbox: NonNullable<ClaudeQueryOptions['options']>['sandbox'],
): Record<string, unknown> | undefined {
    if (!sandbox) return settings;
    const base = settings ?? {};
    const existing = typeof base.sandbox === 'object' && base.sandbox !== null ? base.sandbox as Record<string, unknown> : {};
    const merged: Record<string, unknown> = { ...existing, ...sandbox };
    if (sandbox.enabled === true && merged.failIfUnavailable === undefined) merged.failIfUnavailable = true;
    return { ...base, sandbox: merged };
}

/** The CLI's environment: the caller's (or this process's) plus the SDK's markers. */
export function buildClaudeCliEnv(env: Record<string, string | undefined> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env ?? claudeProcessEnv())) if (value !== undefined) out[key] = value;
    out.CLAUDE_CODE_ENTRYPOINT ||= 'sdk-ts';
    out.CLAUDE_AGENT_SDK_VERSION ||= CLAUDE_AGENT_SDK_VERSION;
    if (!Object.keys(out).some(key => key.toUpperCase() === 'CLAUDE_CODE_SDK_READS_SESSION_STATE')) {
        out.CLAUDE_CODE_SDK_READS_SESSION_STATE = '1';
    }
    delete out.NODE_OPTIONS;
    if (isTruthy(out.DEBUG_CLAUDE_AGENT_SDK)) out.DEBUG = '1';
    else delete out.DEBUG;
    return out;
}

function isTruthy(value: string | undefined): boolean {
    return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** `systemPrompt` as `initialize` takes it. */
function systemPromptFields(systemPrompt: NonNullable<ClaudeQueryOptions['options']>['systemPrompt']): Record<string, unknown> {
    if (systemPrompt === undefined) return { systemPrompt: [''] };
    if (typeof systemPrompt === 'string') return { systemPrompt: [systemPrompt] };
    if (Array.isArray(systemPrompt)) return { systemPrompt };
    return systemPrompt.append === undefined ? {} : { appendSystemPrompt: systemPrompt.append };
}

function abortError(): Error {
    const error = new Error(ABORTED_MESSAGE);
    error.name = 'AbortError';
    return error;
}

/** True for the close reason of a clean `exit 0`. */
function isCleanExit(reason: string): boolean {
    const head = reason.split('\n', 1)[0];
    return head === 'Claude Code process exited with code 0';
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

    // The run (the SDK's end-of-run rule).
    private resultReceived = false;
    private runEnded = false;
    private sessionState: string | undefined;
    private lastErrorResultText: string | undefined;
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
        this.exited = new Promise(resolve => (this.markExited = resolve));

        let initializeResult: Promise<Record<string, unknown>>;
        try {
            const command = options.pathToClaudeCodeExecutable ?? resolveClaudeCodeBinary();
            if (!command && !this.wsl) {
                throw new Error(
                    `Native CLI binary for ${process.platform}-${process.arch} not found. Reinstall ${CLAUDE_AGENT_SDK_PACKAGE} ` +
                        'without --omit=optional, or set options.pathToClaudeCodeExecutable.',
                );
            }
            if (this.abortController.signal.aborted) throw abortError();
            const env = buildClaudeCliEnv(options.env);
            const launch = this.wsl?.launch(buildClaudeCliArgs(wslOptions(options, this.wsl)), env);
            const cli = new ClaudeCliConnection(launch ? { command: launch.command, args: launch.args, env: launch.env } : {
                command: command!,
                args: buildClaudeCliArgs(options),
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
                hooks: this.hookPayload(options.hooks),
                ...systemPromptFields(options.systemPrompt),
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
        cli.onMessage(message => this.onMessage(message));
        cli.onRequest('can_use_tool', async (request, signal) => {
            if (!options.canUseTool) throw new Error('canUseTool callback is not provided.');
            const toolUseID = request.tool_use_id as string;
            const answer = await options.canUseTool(
                request.tool_name as string,
                (request.input ?? {}) as Record<string, unknown>,
                { signal, toolUseID },
            );
            return { ...answer, toolUseID };
        });
        cli.onRequest('hook_callback', (request, signal) => {
            const id = request.callback_id as string;
            const callback = this.hookCallbacks.get(id);
            if (!callback) throw new Error(`No hook callback found for ID: ${id}`);
            return callback(request.input, request.tool_use_id as string | undefined, { signal });
        });
        cli.onClose(reason => this.onExit(reason));
    }

    private hookPayload(hooks: NonNullable<ClaudeQueryOptions['options']>['hooks']): Record<string, unknown> | undefined {
        if (!hooks) return undefined;
        const payload: Record<string, unknown> = {};
        for (const [event, matchers] of Object.entries(hooks)) {
            if (!matchers?.length) continue;
            payload[event] = matchers.map(matcher => ({
                matcher: matcher.matcher,
                hookCallbackIds: matcher.hooks.map(callback => {
                    const id = `hook_${this.hookCallbacks.size}`;
                    this.hookCallbacks.set(id, callback);
                    return id;
                }),
                timeout: matcher.timeout,
            }));
        }
        return payload;
    }

    private async pumpInput(prompt: AsyncIterable<ClaudeStreamingUserMessage>): Promise<void> {
        let count = 0;
        try {
            for await (const message of prompt) {
                if (this.closing) return;
                count += 1;
                this.runEnded = false;
                this.resultReceived = false;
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

    private onMessage(message: ClaudeCliMessage): void {
        if (HIDDEN_TYPES.has(message.type)) return;
        if (message.type === 'result') {
            this.lastErrorResultText = message.is_error === true ? errorResultText(message) : undefined;
            this.resultReceived = true;
            if (this.sessionState === undefined || this.sessionState === 'idle' || !this.bidirectional) this.endRun();
            else this.armRunEndCeiling();
        } else if (message.type === 'system' && message.subtype === 'session_state_changed') {
            this.sessionState = message.state as string | undefined;
            if (this.sessionState === 'idle') {
                if (this.resultReceived) this.endRun();
            } else {
                this.runEnded = false;
                if (this.sessionState === 'requires_action') this.clearRunEndCeiling();
                else if (this.resultReceived) this.armRunEndCeiling();
            }
            if (message.sdk_host_only === true) return;
        } else {
            this.lastErrorResultText = undefined;
            if ((message.type === 'assistant' || message.type === 'stream_event') && message.parent_tool_use_id === null) {
                this.runEnded = false;
                this.clearRunEndCeiling();
            }
        }
        this.push(message);
    }

    private onExit(reason: string): void {
        this.clearRunEndCeiling();
        this.releaseRunEndWaiters();
        this.markExited();
        if (this.closing || isCleanExit(reason)) {
            this.finish();
            return;
        }
        const text = this.lastErrorResultText;
        this.fail(new Error(text !== undefined ? `Claude Code returned an error result: ${text}` : reason));
    }

    private endRun(): void {
        if (this.runEnded) return;
        this.runEnded = true;
        this.clearRunEndCeiling();
        this.releaseRunEndWaiters();
    }

    private waitForRunEnd(): Promise<void> {
        if (this.runEnded || this.closing) return Promise.resolve();
        return new Promise(resolve => this.runEndWaiters.push(resolve));
    }

    private releaseRunEndWaiters(): void {
        for (const resolve of this.runEndWaiters.splice(0)) resolve();
    }

    private armRunEndCeiling(): void {
        this.clearRunEndCeiling();
        if (this.runEnded || this.closing) return;
        this.runEndCeiling = setTimeout(() => this.endRun(), RUN_END_CEILING_MS);
        this.runEndCeiling.unref?.();
    }

    private clearRunEndCeiling(): void {
        clearTimeout(this.runEndCeiling);
        this.runEndCeiling = undefined;
    }
}

/** The text of an error `result`, as the SDK reports it. */
function errorResultText(message: ClaudeCliMessage): string | undefined {
    if (message.subtype === 'success') return typeof message.result === 'string' && message.result ? message.result : undefined;
    const errors = Array.isArray(message.errors) ? message.errors : [];
    const text = errors.filter((e): e is string => typeof e === 'string').map(e => e.trim()).filter(Boolean).join('; ');
    return text || undefined;
}
