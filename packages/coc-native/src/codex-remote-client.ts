/**
 * `RemoteCodexClient`: Codex turns run in `coc-server`, the Rust front, for
 * this Node server (`COC_TURN_OWNER_CODEX=server`, see `turn-owner.ts`).
 *
 * It stands where {@link CodexAppServerClient} stands for coc's Codex service:
 * one client is one `codex app-server` process (in coc-server), threads stay
 * loaded on it, a running turn can be steered, interrupted or asked about a
 * command. The difference is what a turn yields: coc-server also runs the
 * turn's translation (`ExecTurn`, file diffs), so a turn yields the addon's
 * `CodexExecOutput`s (`sessionId`, `inventory`, `chunk`, `tool`), an `event`
 * mark per app-server event (for the idle watchdog), and last a `done`
 * output with the reply, usage and tool records. The operations are
 * `store/codex_turns/*` on the internal channel (`rust/server/src/codex_turns.rs`).
 *
 * No fallback: when coc-server cannot be reached, or does not run Codex
 * turns, the turn fails with an error that says so; it never runs in Node.
 */

import { randomUUID } from 'crypto';
import type { CodexAppServerInput, CodexAppServerSpawnSpec, CodexCommandApproval } from './codex-client';
import { internalChannel, InternalChannelError, type InternalChannelClient } from './internal-channel';

const AREA = 'codex_turns';
const ABORTED = 'Request aborted';
/** What a turn on a closed client fails with, as the addon's client says it. */
const CLIENT_CLOSED = 'Codex app-server client is closed';

/** One thing a remote turn produced, in order; `done` comes last. */
export type RemoteCodexOutput =
    | { kind: 'event'; activeTools: number }
    | { kind: 'sessionId' | 'chunk' | 'tool'; text: string }
    | { kind: 'inventory' }
    | { kind: 'done'; response: string; tokenUsage: string | null; toolCalls: string };

/** Thread options, the fields of `RemoteCodexThreadOptions` a turn sends. */
export interface RemoteCodexThreadOptions {
    model?: string;
    workingDirectory?: string;
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
    approvalPolicy?: 'never' | 'on-request' | 'on-failure' | 'untrusted';
    modelReasoningEffort?: string;
    baseInstructions?: string;
    ephemeral?: boolean;
}

export interface RemoteCodexTurnOptions {
    signal?: AbortSignal;
    /** As {@link CodexAppServerClient}'s: `true` runs the command; without it, all are declined. */
    onCommandApproval?: (request: CodexCommandApproval) => Promise<boolean> | boolean;
    /** The model's known context window, for the usage's context meter. */
    contextWindow?: number;
    /** The folder whose repository the turn's file diffs are read from. */
    diffDirectory?: string;
    /**
     * The chat whose reply coc-server writes itself (`turn-writes.ts`): its
     * live turn stores the reply's row and publishes its events.
     */
    writesTurnOf?: string;
}

export interface RemoteCodexThread {
    id: string | null;
    /** Run a turn: its outputs in order, `done` last. A failed turn throws its message. */
    runTurn(input: CodexAppServerInput, options?: RemoteCodexTurnOptions): AsyncGenerator<RemoteCodexOutput>;
}

/** An error with Node's spawn `code` (`spawn codex ENOENT`), as the addon's client throws. */
function turnError(message: string): Error {
    const error = new Error(message) as Error & { code?: string };
    const code = /^spawn .* (E[A-Z0-9]+)$/.exec(message)?.[1];
    if (code) error.code = code;
    return error;
}

/** A channel failure, named as one: the turn could not run in coc-server. */
function channelError(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(`Codex turn could not run in coc-server (COC_TURN_OWNER_CODEX=server): ${message}`);
}

function spawnBody(spec: CodexAppServerSpawnSpec): { command: string; prefixArgs: string[]; env: Record<string, string> } {
    // Always the whole environment: a process coc-server starts must see
    // this server's environment, as one the addon starts here does.
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(spec.env ?? process.env)) {
        if (value !== undefined) env[key] = value;
    }
    return { command: spec.command, prefixArgs: spec.prefixArgs, env };
}

/** A Codex client whose process and turns run in coc-server. */
export class RemoteCodexClient {
    /** Marks this client for code that handles both kinds. */
    readonly remote = true;
    readonly #id = `codex-${randomUUID()}`;
    readonly #idleClose: boolean;
    readonly #channel: () => InternalChannelClient;
    #closed = false;
    /** `setThreadConfig` / `setSkillRoots` since the last turn, sent with the next one. */
    #pending: { threadConfig?: string | null; skillRoots?: string[] } = {};
    readonly #activeThreads = new Map<string, number>();

    /**
     * @param resolveSpawn how to launch `codex`; called for each turn (and
     *   `connect`), used when a process must start.
     * @param options.idleClose stop the process whenever no turn is running.
     */
    constructor(
        private readonly resolveSpawn: () => CodexAppServerSpawnSpec,
        options: { idleClose?: boolean } = {},
        channel: () => InternalChannelClient = internalChannel,
    ) {
        this.#idleClose = options.idleClose === true;
        this.#channel = channel;
    }

    /** Start the process now. */
    async connect(): Promise<void> {
        if (this.#closed) throw new Error(CLIENT_CLOSED);
        const answer = await this.#channel().call<{ error?: string }>(AREA, 'connect', {
            client: this.#id, idleClose: this.#idleClose, spawn: spawnBody(this.resolveSpawn()),
        }).catch(error => { throw channelError(error); });
        if (answer?.error !== undefined) throw turnError(answer.error);
    }

    /** As {@link CodexAppServerClient.setThreadConfig}; takes effect with the next turn. */
    setThreadConfig(config: Record<string, unknown> | undefined): void {
        this.#pending.threadConfig = config ? JSON.stringify(config) : null;
    }

    /** As {@link CodexAppServerClient.setSkillRoots}; takes effect with the next turn. */
    setSkillRoots(roots: string[]): void {
        this.#pending.skillRoots = [...roots];
    }

    startThread(options: RemoteCodexThreadOptions = {}): RemoteCodexThread {
        return this.#thread(null, options);
    }

    resumeThread(threadId: string, options: RemoteCodexThreadOptions = {}): RemoteCodexThread {
        return this.#thread(threadId, options);
    }

    /** True while a turn of `threadId` runs on this client. */
    hasActiveTurn(threadId: string): boolean {
        return (this.#activeThreads.get(threadId) ?? 0) > 0;
    }

    /** Steer the running turn of `threadId`; false when no turn took it. */
    async steer(threadId: string, input: CodexAppServerInput): Promise<boolean> {
        if (this.#closed) return false;
        const steered = await this.#channel().call<boolean>(AREA, 'steer', {
            client: this.#id, threadId, inputJson: JSON.stringify(input),
        }).catch(() => false);
        return steered === true;
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        void this.#channel().call(AREA, 'close', { client: this.#id }).catch(() => undefined);
    }

    #thread(initialId: string | null, options: RemoteCodexThreadOptions): RemoteCodexThread {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const client = this;
        const thread: RemoteCodexThread = {
            id: initialId,
            runTurn(input, turnOptions = {}) {
                return client.#runTurn(thread, options, input, turnOptions);
            },
        };
        return thread;
    }

    #track(threadId: string | null, delta: number): void {
        if (!threadId) return;
        const count = (this.#activeThreads.get(threadId) ?? 0) + delta;
        if (count > 0) this.#activeThreads.set(threadId, count);
        else this.#activeThreads.delete(threadId);
    }

    async *#runTurn(
        thread: RemoteCodexThread,
        options: RemoteCodexThreadOptions,
        input: CodexAppServerInput,
        turnOptions: RemoteCodexTurnOptions,
    ): AsyncGenerator<RemoteCodexOutput> {
        const { signal, onCommandApproval } = turnOptions;
        if (signal?.aborted) throw new Error(ABORTED);
        if (this.#closed) throw new Error(CLIENT_CLOSED);
        const channel = this.#channel();
        const run = randomUUID();
        const pending = this.#pending;
        this.#pending = {};
        const body = {
            client: this.#id,
            idleClose: this.#idleClose,
            run,
            spawn: spawnBody(this.resolveSpawn()),
            threadId: thread.id,
            options: {
                model: options.model,
                workingDirectory: options.workingDirectory,
                sandboxMode: options.sandboxMode,
                approvalPolicy: options.approvalPolicy,
                modelReasoningEffort: options.modelReasoningEffort,
                baseInstructions: options.baseInstructions,
                ephemeral: options.ephemeral,
            },
            inputJson: JSON.stringify(input),
            ...('threadConfig' in pending ? { threadConfig: pending.threadConfig } : {}),
            ...(pending.skillRoots ? { skillRoots: pending.skillRoots } : {}),
            ...(turnOptions.contextWindow !== undefined ? { contextWindow: turnOptions.contextWindow } : {}),
            ...(turnOptions.diffDirectory ? { diffDirectory: turnOptions.diffDirectory } : {}),
            ...(turnOptions.writesTurnOf ? { processId: turnOptions.writesTurnOf, writesTurn: true } : {}),
        };

        type Item = { line: Record<string, unknown> } | { failed: Error } | { ended: true };
        const queue: Item[] = [];
        let wake: (() => void) | null = null;
        const push = (item: Item): void => { queue.push(item); const w = wake; wake = null; w?.(); };
        const stream = new AbortController();
        const streamed = channel.stream(AREA, 'run', body, line => push({ line: line as Record<string, unknown> }), stream.signal)
            .then(() => push({ ended: true }), error => push({ failed: channelError(error) }));
        const cancel = (): void => { void channel.call(AREA, 'cancel', { run }).catch(() => undefined); };
        signal?.addEventListener('abort', cancel);
        let ended = false;
        let tracked: string | null = thread.id;
        this.#track(tracked, 1);
        try {
            for (;;) {
                const next = queue.shift();
                if (!next) {
                    await new Promise<void>(resolve => { wake = resolve; });
                    continue;
                }
                if ('failed' in next) { ended = true; throw next.failed; }
                if ('ended' in next) {
                    ended = true;
                    throw channelError(new InternalChannelError('protocol', 'coc-server ended the turn without an outcome'));
                }
                const line = next.line;
                switch (line.kind) {
                    case 'ping':
                        continue;
                    case 'approval':
                        this.#answerApproval(channel, run, String(line.request), onCommandApproval);
                        continue;
                    case 'error':
                        ended = true;
                        throw turnError(String(line.message ?? 'Codex turn failed'));
                    case 'done':
                        ended = true;
                        // A turn that completed after the caller aborted is still an abort.
                        if (signal?.aborted) throw new Error(ABORTED);
                        yield {
                            kind: 'done',
                            response: String(line.response ?? ''),
                            tokenUsage: typeof line.tokenUsage === 'string' ? line.tokenUsage : null,
                            toolCalls: typeof line.toolCalls === 'string' ? line.toolCalls : '[]',
                        };
                        return;
                    case 'event':
                        yield { kind: 'event', activeTools: Number(line.activeTools ?? 0) };
                        continue;
                    case 'inventory':
                        yield { kind: 'inventory' };
                        continue;
                    case 'sessionId':
                        thread.id = String(line.text ?? '');
                        if (!tracked) { tracked = thread.id; this.#track(tracked, 1); }
                        yield { kind: 'sessionId', text: thread.id };
                        continue;
                    case 'chunk':
                    case 'tool':
                        yield { kind: line.kind, text: String(line.text ?? '') };
                        continue;
                    default:
                        continue;
                }
            }
        } finally {
            signal?.removeEventListener('abort', cancel);
            this.#track(tracked, -1);
            // The consumer stopped early: interrupt the turn rather than leave it running.
            if (!ended) cancel();
            stream.abort();
            void streamed;
        }
    }

    /** Ask the handler without blocking the stream; any failure declines. */
    #answerApproval(
        channel: InternalChannelClient,
        run: string,
        requestJson: string,
        handler: RemoteCodexTurnOptions['onCommandApproval'],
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
        void answer().then(allow => channel.call(AREA, 'approve', { run, approvalId: request.approvalId, allow }))
            .catch(() => undefined);
    }
}
