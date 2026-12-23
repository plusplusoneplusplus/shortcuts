/**
 * `CodexAppServerClient`: Codex turns on a long-lived `codex app-server`
 * process, run natively (`rust/core/src/codex/client.rs`).
 *
 * It keeps the `startThread` / `resumeThread` / `runStreamed` shape of the
 * `@openai/codex-sdk` client and yields its exec-style events (`thread.started`,
 * `item.*`, `turn.*`), plus {@link CodexAppServerClient.steer} (`turn/steer`
 * into the running turn). One client owns one process; threads loaded on it
 * stay loaded, so a warm client answers the next turn without a cold start.
 * Rust owns the process, thread loading, turn start, the event translation,
 * steering, interrupts (5 s grace), config-driven restarts and idle close.
 * This wrapper resolves the spawn command per turn and turns the output
 * callback into an async generator.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

/** How to launch `codex` so that `command [...prefixArgs, 'app-server', '--listen', 'stdio://']` works. */
export interface CodexAppServerSpawnSpec {
    command: string;
    prefixArgs: string[];
    /** The whole environment; omitted, the server inherits this process's. */
    env?: NodeJS.ProcessEnv;
}

/** Exec-style events, as `@openai/codex-sdk` streams them, plus `agent_message.delta`. */
export type CodexAppServerEvent =
    | { type: 'agent_message.delta'; item_id: string; delta: string }
    | { type: 'thread.started'; thread_id: string }
    | { type: 'turn.completed'; usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number; reasoning_output_tokens?: number } }
    | { type: 'turn.failed'; error?: { message?: string } }
    | { type: 'item.started' | 'item.updated' | 'item.completed'; item: Record<string, unknown> & { id?: string; type?: string } };

/** Thread options, in the SDK's `ThreadOptions` vocabulary. */
export interface CodexAppServerThreadOptions {
    model?: string;
    workingDirectory?: string;
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
    approvalPolicy?: 'never' | 'on-request' | 'on-failure' | 'untrusted';
    modelReasoningEffort?: string;
    /** A new thread's instructions, in place of Codex's own. */
    baseInstructions?: string;
    /** Start a thread Codex does not save. */
    ephemeral?: boolean;
    [key: string]: unknown;
}

export type CodexAppServerInput = string | Array<{ type: 'text'; text: string } | { type: 'local_image'; path: string }>;

/** A command Codex wants to run, held until the client answers. */
export interface CodexCommandApproval {
    command: string;
    cwd: string | null;
}

export interface CodexAppServerTurnOptions {
    signal?: AbortSignal;
    /**
     * Answers each command approval of an `untrusted` thread: `true` runs the
     * command, `false` (or a throw) declines it. Without it, all are declined.
     */
    onCommandApproval?: (request: CodexCommandApproval) => Promise<boolean> | boolean;
}

/** A thread handle, as the SDK's `Thread`. `id` is set once the thread starts. */
export interface CodexAppServerThread {
    id: string | null;
    run(): Promise<never>;
    runStreamed(input: CodexAppServerInput, options?: CodexAppServerTurnOptions): Promise<{ events: AsyncGenerator<CodexAppServerEvent> }>;
}

/** The slice of the addon this capability needs. */
export interface NativeCodexClientAddon {
    NativeCodexClient: typeof Bindings.NativeCodexClient;
    codexReadRateLimits: typeof Bindings.codexReadRateLimits;
    codexCompactThread: typeof Bindings.codexCompactThread;
}

function isCodexClientAddon(addon: unknown): addon is NativeCodexClientAddon {
    const candidate = addon as Partial<NativeCodexClientAddon> | null;
    return typeof candidate?.NativeCodexClient === 'function' &&
        typeof candidate.NativeCodexClient.prototype?.runTurn === 'function' &&
        typeof candidate.codexReadRateLimits === 'function' &&
        typeof candidate.codexCompactThread === 'function';
}

/** Required Codex client capability; a missing or stale addon is a hard error. */
export function loadNativeCodexClient(): NativeCodexClientAddon {
    const addon = loadNativeAddon();
    if (isCodexClientAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Codex client capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeCodexClientStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isCodexClientAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: `${status.binaryPath} does not export the Codex client capability` };
}

const ABORTED = 'Request aborted';

function spawnOptions(spec: CodexAppServerSpawnSpec): Bindings.CodexAppServerConnectionOptions {
    let env: Record<string, string> | undefined;
    if (spec.env) {
        env = {};
        for (const [key, value] of Object.entries(spec.env)) {
            if (value !== undefined) env[key] = value;
        }
    }
    return { command: spec.command, prefixArgs: spec.prefixArgs, env };
}

/** An error with Node's spawn `code` (`spawn codex ENOENT`), as the old connection threw. */
function turnError(message: string): Error {
    const error = new Error(message) as Error & { code?: string };
    const code = /^spawn .* (E[A-Z0-9]+)$/.exec(message)?.[1];
    if (code) error.code = code;
    return error;
}

/**
 * A Codex client backed by one app-server process. Implements the subset of
 * the `@openai/codex-sdk` client that CoC's Codex service uses, plus steering.
 */
export class CodexAppServerClient {
    private readonly native: Bindings.NativeCodexClient;

    /**
     * @param resolveSpawn how to launch `codex`; called for each turn (and
     *   `connect`), used when a process must start.
     * @param options.idleClose stop the process whenever no turn is running.
     */
    constructor(
        private readonly resolveSpawn: () => CodexAppServerSpawnSpec,
        _logger?: unknown,
        options: { idleClose?: boolean } = {},
        addon?: NativeCodexClientAddon,
    ) {
        const { NativeCodexClient } = addon ?? loadNativeCodexClient();
        this.native = new NativeCodexClient(options.idleClose === true);
    }

    /** Start the process now. */
    async connect(): Promise<void> {
        await this.native.connect(spawnOptions(this.resolveSpawn())).catch((error: Error) => {
            throw turnError(error.message);
        });
    }

    /**
     * Set the config new and resumed threads get (`mcp_servers` for CoC's tool
     * bridge). A different config than the process was loaded with restarts
     * the process before the next turn, so no thread keeps a stale tool list.
     */
    setThreadConfig(config: Record<string, unknown> | undefined): void {
        this.native.setThreadConfig(config ? JSON.stringify(config) : undefined);
    }

    /** Skill folders Codex offers besides its own (`skills/extraRoots/set`). */
    setSkillRoots(roots: string[]): void {
        this.native.setSkillRoots(roots);
    }

    startThread(options: CodexAppServerThreadOptions = {}): CodexAppServerThread {
        return this.makeThread(null, options);
    }

    resumeThread(threadId: string, options: CodexAppServerThreadOptions = {}): CodexAppServerThread {
        return this.makeThread(threadId, options);
    }

    /** True while a turn of `threadId` is running on this client. */
    hasActiveTurn(threadId: string): boolean {
        return this.native.hasActiveTurn(threadId);
    }

    /**
     * Steer the running turn of `threadId`. Resolves false when no turn is
     * live, or Codex rejects it (the turn just ended), so the caller can queue.
     */
    steer(threadId: string, input: CodexAppServerInput): Promise<boolean> {
        return this.native.steer(threadId, JSON.stringify(input));
    }

    close(): void {
        this.native.close();
    }

    private makeThread(initialId: string | null, options: CodexAppServerThreadOptions): CodexAppServerThread {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const client = this;
        const thread: CodexAppServerThread = {
            id: initialId,
            async run(): Promise<never> {
                throw new Error('CodexAppServerClient supports runStreamed only');
            },
            async runStreamed(input, turnOptions = {}) {
                return { events: client.streamTurn(thread, options, input, turnOptions) };
            },
        };
        return thread;
    }

    /** Ask the handler without blocking the event stream; any failure declines. */
    private answerApproval(
        turn: number,
        requestJson: string,
        handler: CodexAppServerTurnOptions['onCommandApproval'],
    ): void {
        const request = JSON.parse(requestJson) as { approvalId: number; command: string; cwd: string | null };
        const answer = async (): Promise<boolean> => {
            if (!handler) return false;
            try {
                return (await handler({ command: request.command, cwd: request.cwd ?? null })) === true;
            } catch {
                return false;
            }
        };
        void answer().then(allow => this.native.answerApproval(turn, request.approvalId, allow));
    }

    private async *streamTurn(
        thread: CodexAppServerThread,
        options: CodexAppServerThreadOptions,
        input: CodexAppServerInput,
        turnOptions: CodexAppServerTurnOptions,
    ): AsyncGenerator<CodexAppServerEvent> {
        const { signal, onCommandApproval } = turnOptions;
        if (signal?.aborted) throw new Error(ABORTED);
        const queue: Bindings.CodexClientTurnOutput[] = [];
        let wake: (() => void) | null = null;
        const turn = this.native.runTurn(
            spawnOptions(this.resolveSpawn()),
            thread.id,
            {
                model: options.model,
                workingDirectory: options.workingDirectory,
                sandboxMode: options.sandboxMode,
                approvalPolicy: options.approvalPolicy,
                modelReasoningEffort: options.modelReasoningEffort,
                baseInstructions: options.baseInstructions,
                ephemeral: options.ephemeral,
            },
            JSON.stringify(input),
            batch => {
                queue.push(...batch);
                const w = wake; wake = null; w?.();
            },
        );
        const onAbort = () => this.native.cancel(turn);
        signal?.addEventListener('abort', onAbort);
        let ended = false;
        try {
            for (;;) {
                const next = queue.shift();
                if (!next) {
                    await new Promise<void>(resolve => { wake = resolve; });
                    continue;
                }
                if (next.kind === 'done') {
                    ended = true;
                    // A turn that completed after the caller aborted is still an abort.
                    if (signal?.aborted) throw new Error(ABORTED);
                    return;
                }
                if (next.kind === 'error') {
                    ended = true;
                    throw turnError(next.message ?? 'Codex turn failed');
                }
                if (next.kind === 'approval') {
                    this.answerApproval(turn, next.event!, onCommandApproval);
                    continue;
                }
                const event = JSON.parse(next.event!) as CodexAppServerEvent;
                if (event.type === 'thread.started') thread.id = (event as { thread_id: string }).thread_id;
                yield event;
            }
        } finally {
            signal?.removeEventListener('abort', onAbort);
            // The consumer stopped early: interrupt the turn rather than leave it running.
            if (!ended) this.native.cancel(turn);
        }
    }
}

/**
 * `account/rateLimits/read` on a fresh `codex app-server` (10 s), the
 * process stopped afterwards: the answer's `result`, `undefined` when it had
 * none.
 */
export async function readCodexRateLimits(spawn: CodexAppServerSpawnSpec, addon?: NativeCodexClientAddon): Promise<unknown> {
    const result = await (addon ?? loadNativeCodexClient()).codexReadRateLimits(spawnOptions(spawn))
        .catch((error: Error) => { throw turnError(error.message); });
    return result === null ? undefined : JSON.parse(result);
}

/** A finished compaction's token totals; `unsupported` when the app-server has no `thread/compact/start`. */
export type CodexCompaction =
    | { unsupported: true }
    | { unsupported: false; firstTotal?: number; latestTotal?: number };

/**
 * Compact `threadId` on a fresh `codex app-server` (`thread/resume`, then
 * `thread/compact/start`, done at `thread/compacted` or a `contextCompaction`
 * item). No deadline. The thread must not be loaded on another app-server.
 */
export async function compactCodexThread(spawn: CodexAppServerSpawnSpec, threadId: string, addon?: NativeCodexClientAddon): Promise<CodexCompaction> {
    const done = await (addon ?? loadNativeCodexClient()).codexCompactThread(spawnOptions(spawn), threadId)
        .catch((error: Error) => { throw turnError(error.message); });
    if (done.unsupported) return { unsupported: true };
    return { unsupported: false, firstTotal: done.firstTotal ?? undefined, latestTotal: done.latestTotal ?? undefined };
}
