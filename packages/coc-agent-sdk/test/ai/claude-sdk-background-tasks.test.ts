/**
 * ClaudeSDKService — long-running background-task support.
 *
 * Covers the streaming-input transport, the in-flight background-task counter,
 * deferred settle, the wall-clock drain cap, and the original drop-the-task
 * regression. See the goal "Support long-running background tasks in the Claude
 * provider" (AC-01 … AC-06).
 *
 * The provider drives a turn in streaming-input mode: `query()` receives an
 * AsyncIterable prompt that stays open until all background tasks drain, then
 * EOFs. The {@link makeDeferredStreamingFake} helper models the real SDK's
 * behavior: it consumes the input to detect EOF and only delivers the
 * re-invocation batch(es) while the input is still open — if the loop closes the
 * input early (single-shot regression), the background result is dropped.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../src/claude-cli/runtime', async importOriginal => ({
    ...await importOriginal<typeof import('../../src/claude-cli/runtime')>(),
    loadClaudeRuntime: vi.fn(),
}));

import {
    ClaudeSDKService,
    applyClaudeTaskInflight,
    type ClaudeTaskSystemMessage,
} from '../../src/claude-sdk-service';
import { loadClaudeRuntime } from '../../src/claude-cli/runtime';
import { resetSDKLogger } from '../../src/logger';

const mockDynamicImport = vi.mocked(loadClaudeRuntime);

/** Flush pending microtasks (real timers). */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface DeferredFakeOptions {
    /** Messages emitted before the loop's first settle decision (includes result #1). */
    pre: object[];
    /**
     * Re-invocation batches. Each batch is released by one `releaseBatch()` call
     * and is delivered ONLY if the input is still open at that point (mirrors the
     * SDK dropping the task when the session ends).
     */
    batches?: object[][];
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
}

/**
 * A fake `query()` whose output is coupled to the input channel staying open.
 */
function makeDeferredStreamingFake(opts: DeferredFakeOptions) {
    const batches = opts.batches ?? [];
    const gates = batches.map(() => deferred());
    const reached = batches.map(() => deferred());
    let nextBatch = 0;
    const releaseBatch = () => {
        if (nextBatch < gates.length) gates[nextBatch++].resolve();
    };

    const recordedInput: unknown[] = [];
    let inputEnded = false;
    const inputClosed = deferred();

    const queryFn = vi.fn((callOptions: { prompt: AsyncIterable<unknown>; abortController?: AbortController }) => {
        // Background-consume the input to detect EOF (the SDK reads stdin).
        void (async () => {
            try {
                for await (const msg of callOptions.prompt) recordedInput.push(msg);
            } finally {
                inputEnded = true;
                inputClosed.resolve();
            }
        })();

        return {
            [Symbol.asyncIterator]() {
                return (async function* () {
                    for (const m of opts.pre) yield m;
                    for (let i = 0; i < batches.length; i++) {
                        // Signal that the loop has consumed everything up to this
                        // batch boundary (so result #i's settle decision is made).
                        reached[i].resolve();
                        // Deliver this batch only while the input is still open.
                        const dropped = await Promise.race([
                            inputClosed.promise.then(() => true),
                            gates[i].promise.then(() => false),
                        ]);
                        // Re-check synchronously: if the input was closed by the
                        // time the gate fired, the SDK would have dropped the task.
                        if (dropped || inputEnded) return;
                        for (const m of batches[i]) yield m;
                    }
                })();
            },
            return: async (v?: unknown) => ({ done: true as const, value: v }),
        };
    });

    return {
        queryFn,
        releaseBatch,
        recordedInput,
        isInputEnded: () => inputEnded,
        whenInputClosed: () => inputClosed.promise,
        whenReachedBatch: (i: number) => reached[i].promise,
    };
}

/**
 * Wait until the loop has made its settle decision for the result preceding
 * batch `i`, with input state settled. Returns whether stdin is still open —
 * `true` means the loop correctly deferred settle (held stdin open). Under a
 * single-shot regression this returns `false`, so callers can assert on it.
 */
async function reachedBatchWithOpenInput(
    fake: ReturnType<typeof makeDeferredStreamingFake>,
    i: number,
): Promise<boolean> {
    await fake.whenReachedBatch(i);
    await flush();
    return !fake.isInputEnded();
}

/**
 * A fake `query()` that mirrors the observed Claude ordering for a turn that
 * ends with a terminal assistant message and NO `result`/idle frame before it
 * waits on stdin EOF: it yields the `pre` frames (typically an assistant
 * `end_turn` message), then BLOCKS draining the streaming input until the
 * provider closes the gate in response to that terminal frame, and only then
 * yields the `postClose` frames (e.g. a late `result`/usage frame the SDK
 * flushes after EOF). It proves the provider settles on `end_turn` alone AND
 * still consumes trailing telemetry without a duplicate close or duplicated text.
 */
function makeTerminalAssistantFake(opts: { pre: object[]; postClose?: object[] }) {
    const recordedInput: unknown[] = [];
    let inputEnded = false;
    const inputClosed = deferred();

    const queryFn = vi.fn((callOptions: { prompt: AsyncIterable<unknown> }) => {
        return {
            [Symbol.asyncIterator]() {
                return (async function* () {
                    for (const m of opts.pre) yield m;
                    // Block until the provider closes stdin in response to the
                    // terminal assistant frame — no result/idle frame preceded it.
                    for await (const m of callOptions.prompt) recordedInput.push(m);
                    inputEnded = true;
                    inputClosed.resolve();
                    // Trailing telemetry the SDK flushes after EOF.
                    for (const m of opts.postClose ?? []) yield m;
                })();
            },
            return: async (v?: unknown) => ({ done: true as const, value: v }),
        };
    });

    return {
        queryFn,
        recordedInput,
        isInputEnded: () => inputEnded,
        whenInputClosed: () => inputClosed.promise,
    };
}

const assistantText = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
/** Terminal assistant message: final text with the nested `end_turn` stop reason. */
const endTurnAssistant = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
const taskStarted = (taskId: string) => ({ type: 'system', subtype: 'task_started', task_id: taskId, task_type: 'local_bash' });
const taskUpdated = (taskId: string) => ({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status: 'completed' } });
const taskNotification = (taskId: string, status = 'completed') => ({
    type: 'system', subtype: 'task_notification', task_id: taskId, status, output_file: `/tmp/${taskId}.out`, summary: `task ${taskId} ${status}`,
});
const resultMsg = (extra: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'success', ...extra });
/** Assistant frame launching a background Bash via `run_in_background`. */
const bgToolUseAssistant = (toolUseId: string) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: 'npm test', run_in_background: true } }] },
});

/** Mirrors CLAUDE_POST_DRAIN_SETTLE_GRACE_MS in claude-sdk-service.ts. */
const POST_DRAIN_GRACE_MS = 30_000;

/**
 * Drive the message loop to a standstill under fake timers: each pass lets the
 * pending microtasks and zero-delay timers run so the loop can consume every
 * already-yielded frame and make its settle decision.
 */
const settleLoop = async () => {
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
};

describe('ClaudeSDKService background tasks', () => {
    let svc: ClaudeSDKService;

    beforeEach(() => {
        svc = new ClaudeSDKService();
        mockDynamicImport.mockReset();
    });

    afterEach(() => {
        delete process.env.COC_CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS;
        resetSDKLogger();
        svc.dispose();
        vi.useRealTimers();
    });

    // ── AC-03: the in-flight counter rule (unit) ───────────────────────────────

    describe('applyClaudeTaskInflight (AC-03 counter rule)', () => {
        it('increments on task_started and decrements on terminal task_notification', () => {
            const set = new Set<string>();
            applyClaudeTaskInflight(set, taskStarted('t1') as ClaudeTaskSystemMessage);
            expect(set.has('t1')).toBe(true);
            expect(set.size).toBe(1);

            applyClaudeTaskInflight(set, taskNotification('t1', 'completed') as ClaudeTaskSystemMessage);
            expect(set.has('t1')).toBe(false);
            expect(set.size).toBe(0);
        });

        it('treats failed and stopped notifications as terminal (decrement)', () => {
            for (const status of ['failed', 'stopped'] as const) {
                const set = new Set<string>(['t1']);
                applyClaudeTaskInflight(set, taskNotification('t1', status) as ClaudeTaskSystemMessage);
                expect(set.size).toBe(0);
            }
        });

        it('ignores informational task_updated / task_progress (no double-count)', () => {
            const set = new Set<string>();
            applyClaudeTaskInflight(set, taskStarted('t1') as ClaudeTaskSystemMessage);
            applyClaudeTaskInflight(set, taskUpdated('t1') as ClaudeTaskSystemMessage);
            applyClaudeTaskInflight(set, { type: 'system', subtype: 'task_progress', task_id: 't1' } as ClaudeTaskSystemMessage);
            // Still exactly one in flight: only the terminal notification clears it.
            expect(set.size).toBe(1);
            expect(set.has('t1')).toBe(true);
        });

        it('tracks multiple concurrent tasks independently and ignores missing task_id', () => {
            const set = new Set<string>();
            applyClaudeTaskInflight(set, taskStarted('a') as ClaudeTaskSystemMessage);
            applyClaudeTaskInflight(set, taskStarted('b') as ClaudeTaskSystemMessage);
            applyClaudeTaskInflight(set, { type: 'system', subtype: 'task_started' } as ClaudeTaskSystemMessage);
            expect(set.size).toBe(2);
            applyClaudeTaskInflight(set, taskNotification('a') as ClaudeTaskSystemMessage);
            expect([...set]).toEqual(['b']);
        });
    });

    // ── AC-01: streaming-input transport + immediate close on no-background ─────

    it('AC-01: invokes query() with an async-iterable prompt carrying the user text', async () => {
        const fake = makeDeferredStreamingFake({ pre: [assistantText('hi'), resultMsg({ result: 'hi' })] });
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        await svc.sendMessage({ prompt: 'hello there' });

        const call = fake.queryFn.mock.calls[0][0];
        expect(typeof call.prompt).not.toBe('string');
        await fake.whenInputClosed();
        expect(fake.recordedInput).toEqual([
            { type: 'user', message: { role: 'user', content: 'hello there' }, parent_tool_use_id: null, uuid: expect.any(String) },
        ]);
    });

    it('AC-01: a no-background turn closes stdin at result #1 with unchanged response/usage', async () => {
        const fake = makeDeferredStreamingFake({
            pre: [assistantText('done'), resultMsg({ result: 'done', usage: { input_tokens: 11, output_tokens: 4 }, num_turns: 1 })],
        });
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const result = await svc.sendMessage({ prompt: 'do it' });
        await fake.whenInputClosed();

        expect(result.success).toBe(true);
        expect(result.response).toBe('done');
        expect(result.tokenUsage).toMatchObject({ inputTokens: 11, outputTokens: 4, totalTokens: 15, turnCount: 1 });
        // No background task in flight → input EOF'd immediately at result #1.
        expect(fake.isInputEnded()).toBe(true);
    });

    // ── AC-02 / AC-05: deferred settle + re-invocation capture ──────────────────

    it('AC-02/AC-05: holds stdin open for a backgrounded task, captures the re-invocation, sums usage', async () => {
        const fake = makeDeferredStreamingFake({
            pre: [
                assistantText('started'),
                taskStarted('bg1'),
                resultMsg({ result: 'started', usage: { input_tokens: 10, output_tokens: 5 }, num_turns: 1, session_id: 'sess-1' }),
            ],
            batches: [[
                taskUpdated('bg1'),
                taskNotification('bg1', 'completed'),
                assistantText('background finished: exit 0'),
                resultMsg({ result: 'background finished', usage: { input_tokens: 20, output_tokens: 7 }, num_turns: 1 }),
            ]],
        });
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const sendP = svc.sendMessage({ prompt: 'run a long background task' });
        // The loop must hold stdin OPEN past result #1 while the task is in
        // flight. Under a single-shot regression this is false → the fake drops
        // the re-invocation batch and the response/usage assertions below fail.
        expect(await reachedBatchWithOpenInput(fake, 0)).toBe(true);
        fake.releaseBatch();
        const result = await sendP;

        expect(result.success).toBe(true);
        // Combined turn-1 + re-invocation text, one paragraph each.
        expect(result.response).toBe('started\n\nbackground finished: exit 0');
        // Usage summed across both results.
        expect(result.tokenUsage).toMatchObject({ inputTokens: 30, outputTokens: 12, totalTokens: 42, turnCount: 2 });
        await fake.whenInputClosed();
        expect(fake.isInputEnded()).toBe(true);
    });

    it('AC-02: a chained background task started by the re-invocation also defers settle', async () => {
        const fake = makeDeferredStreamingFake({
            pre: [assistantText('A'), taskStarted('bgA'), resultMsg({ result: 'A' })],
            batches: [
                [taskNotification('bgA'), assistantText('B'), taskStarted('bgB'), resultMsg({ result: 'B' })],
                [taskNotification('bgB'), assistantText('C'), resultMsg({ result: 'C' })],
            ],
        });
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const sendP = svc.sendMessage({ prompt: 'chain background tasks' });
        // Defer #1: stdin held open past result A while bgA runs.
        expect(await reachedBatchWithOpenInput(fake, 0)).toBe(true);
        fake.releaseBatch();
        // Defer #2: the re-invocation (turn B) started bgB, so stdin must STILL be
        // held open past result B — a chained background task also defers settle.
        expect(await reachedBatchWithOpenInput(fake, 1)).toBe(true);
        fake.releaseBatch();
        const result = await sendP;

        expect(result.success).toBe(true);
        // All three turns captured — settle deferred through BOTH background tasks.
        expect(result.response).toBe('A\n\nB\n\nC');
    });

    // ── AC-04: timeout / abort guards ───────────────────────────────────────────

    it('AC-04: a never-settling background task is bounded by the drain cap (returns, no hang)', async () => {
        vi.useFakeTimers();
        const fake = makeDeferredStreamingFake({
            pre: [assistantText('started'), taskStarted('wedged'), resultMsg({ result: 'started' })],
            // A batch that is NEVER released → the SDK would wait forever.
            batches: [[taskNotification('wedged'), assistantText('never'), resultMsg({})]],
        });
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        // timeoutMs caps the drain wait (honored up to the 20-minute ceiling).
        const sendP = svc.sendMessage({ prompt: 'wedged background', timeoutMs: 5_000 });
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await sendP;

        // The cap closed the input and aborted; sendMessage resolves with turn-1.
        expect(result).toBeDefined();
        expect(result.response).toBe('started');
        expect(fake.isInputEnded()).toBe(true);
    });

    it('AC-04: in-flight tasks prevent settle until the cap fires', async () => {
        vi.useFakeTimers();
        const fake = makeDeferredStreamingFake({
            pre: [assistantText('started'), taskStarted('t'), resultMsg({ result: 'started' })],
            batches: [[taskNotification('t'), resultMsg({})]],
        });
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const sendP = svc.sendMessage({ prompt: 'pending task', timeoutMs: 30_000 });

        // Advance short of the cap: the task is still in flight, so the turn must
        // NOT have settled (input still open).
        await vi.advanceTimersByTimeAsync(29_000);
        expect(fake.isInputEnded()).toBe(false);

        // Cross the cap → settles.
        await vi.advanceTimersByTimeAsync(2_000);
        await sendP;
        expect(fake.isInputEnded()).toBe(true);
    });

    it('AC-04: an external abort mid-wait closes input and resolves', async () => {
        const controller = new AbortController();
        const fake = makeDeferredStreamingFake({
            pre: [assistantText('started'), taskStarted('t'), resultMsg({ result: 'started' })],
            batches: [[taskNotification('t'), resultMsg({})]], // never released
        });
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const sendP = svc.sendMessage({ prompt: 'abort me', signal: controller.signal });
        // Let the loop consume result #1 and reach the open-stdin wait.
        await flush();
        await flush();
        expect(fake.isInputEnded()).toBe(false);

        controller.abort();
        const result = await sendP;

        expect(result).toBeDefined();
        await fake.whenInputClosed();
        expect(fake.isInputEnded()).toBe(true);
    });

    // ── Terminal assistant (`stop_reason: 'end_turn'`) settlement ───────────────
    // Regression for a completed Claude turn hanging `running` forever when the
    // CLI writes its final assistant message and then blocks on stdin EOF without
    // emitting a `result` or a `session_state_changed: idle` frame.

    describe('terminal assistant end_turn settlement', () => {
        it('settles a no-background turn on end_turn alone and streams the final text once', async () => {
            const fake = makeTerminalAssistantFake({
                // Only a terminal assistant frame — no result / idle frame follows
                // before the CLI blocks on stdin EOF.
                pre: [endTurnAssistant('the answer')],
            });
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const chunks: string[] = [];
            const result = await svc.sendMessage({
                prompt: 'ask something',
                onStreamingChunk: (c) => { if (c) chunks.push(c); },
            });
            await fake.whenInputClosed();

            expect(result.success).toBe(true);
            // Final assistant text returned and streamed exactly once.
            expect(result.response).toBe('the answer');
            expect(chunks).toEqual(['the answer']);
            // The input iterable EOF'd (gate closed) and the registry is empty.
            expect(fake.isInputEnded()).toBe(true);
            expect(svc.getActiveSessionCount()).toBe(0);
        });

        it('consumes a result/usage frame delivered after the end_turn close without duplicating text', async () => {
            const fake = makeTerminalAssistantFake({
                pre: [endTurnAssistant('the answer')],
                // The SDK flushes its result telemetry AFTER stdin EOF; the loop
                // must still consume the usage without a second close or re-stream.
                postClose: [resultMsg({ result: 'the answer', usage: { input_tokens: 12, output_tokens: 3 }, num_turns: 1 })],
            });
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const chunks: string[] = [];
            const result = await svc.sendMessage({
                prompt: 'ask something',
                onStreamingChunk: (c) => { if (c) chunks.push(c); },
            });
            await fake.whenInputClosed();

            expect(result.success).toBe(true);
            // Text not duplicated by the trailing result frame.
            expect(result.response).toBe('the answer');
            expect(chunks).toEqual(['the answer']);
            // Usage from the post-close result frame was still folded in.
            expect(result.tokenUsage).toMatchObject({ inputTokens: 12, outputTokens: 3, totalTokens: 15 });
            expect(fake.isInputEnded()).toBe(true);
            expect(svc.getActiveSessionCount()).toBe(0);
        });

        it('does not settle on end_turn while a background task is still in flight, then settles when it drains', async () => {
            const fake = makeDeferredStreamingFake({
                // A background task starts, THEN the terminal assistant frame
                // arrives while the task is still running. end_turn must NOT close
                // input here — that would cut off the background work.
                pre: [
                    assistantText('working'),
                    taskStarted('bg1'),
                    endTurnAssistant('done'),
                ],
                // Released only if input stayed open (the SDK drops it otherwise).
                batches: [[taskNotification('bg1', 'completed')]],
            });
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const sendP = svc.sendMessage({ prompt: 'background then finish' });
            // The pending end_turn signal must leave stdin OPEN while bg1 runs.
            expect(await reachedBatchWithOpenInput(fake, 0)).toBe(true);
            // Draining the final task releases the held end_turn signal → settle.
            fake.releaseBatch();
            const result = await sendP;

            expect(result.success).toBe(true);
            expect(result.response).toBe('working\n\ndone');
            await fake.whenInputClosed();
            expect(fake.isInputEnded()).toBe(true);
        });
    });

    // ── Drain-after-result settlement ──────────────────────────────────────────
    // Regression for a turn hanging until the drain cap aborts it: a `result`
    // deferred settle, the last background task then drained, and no `result`
    // re-invocation or `session_state_changed: idle` frame followed — so nothing
    // closed the gate. A `result` is a terminal signal too, so the drain settles
    // the turn, but only after a quiet window (the SDK re-invokes the model after
    // a background task reports, and that arrives as new frames).

    describe('settles when the last background task drains after a result', () => {
        it('closes the gate after the quiet window when a task_notification is the last frame', async () => {
            vi.useFakeTimers();
            const fake = makeTerminalAssistantFake({
                pre: [
                    assistantText('started'),
                    bgToolUseAssistant('tu1'),
                    resultMsg({ result: 'started' }),
                    // Terminal drain, then silence — no re-invocation, no idle.
                    taskNotification('tu1', 'completed'),
                ],
            });
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const sendP = svc.sendMessage({ prompt: 'background then silence' });
            await settleLoop();
            // Still inside the quiet window: the gate stays open in case the SDK
            // re-invokes with the task's output.
            expect(fake.isInputEnded()).toBe(false);

            await vi.advanceTimersByTimeAsync(POST_DRAIN_GRACE_MS + 1_000);
            const result = await sendP;

            expect(result.success).toBe(true);
            expect(result.response).toBe('started');
            expect(fake.isInputEnded()).toBe(true);
        });

        it('closes the gate after the quiet window when a terminal task_updated is the last frame', async () => {
            vi.useFakeTimers();
            const fake = makeTerminalAssistantFake({
                pre: [
                    assistantText('started'),
                    taskStarted('bg1'),
                    resultMsg({ result: 'started' }),
                    taskUpdated('bg1'),
                ],
            });
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const sendP = svc.sendMessage({ prompt: 'background then silence' });
            await settleLoop();
            expect(fake.isInputEnded()).toBe(false);

            await vi.advanceTimersByTimeAsync(POST_DRAIN_GRACE_MS + 1_000);
            const result = await sendP;

            expect(result.success).toBe(true);
            expect(result.response).toBe('started');
            expect(fake.isInputEnded()).toBe(true);
        });

        it('does not settle on the deferred result itself while the task is still in flight', async () => {
            vi.useFakeTimers();
            const fake = makeDeferredStreamingFake({
                pre: [assistantText('started'), taskStarted('bg1'), resultMsg({ result: 'started' })],
                batches: [[taskNotification('bg1'), assistantText(' finished'), resultMsg({})]],
            });
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const sendP = svc.sendMessage({ prompt: 'slow background task' });
            await fake.whenReachedBatch(0);
            // Well past the quiet window — the task never drained, so the window
            // was never armed and the gate must still be open.
            await vi.advanceTimersByTimeAsync(POST_DRAIN_GRACE_MS * 4);
            expect(fake.isInputEnded()).toBe(false);

            // The re-invocation lands and is still consumed in full.
            fake.releaseBatch();
            const result = await sendP;
            expect(result.success).toBe(true);
            expect(result.response).toBe('started finished');
        });

        it('cancels the quiet window when the SDK re-invokes after the drain', async () => {
            vi.useFakeTimers();
            const fake = makeTerminalAssistantFake({
                pre: [
                    assistantText('started'),
                    taskStarted('bg1'),
                    resultMsg({ result: 'started' }),
                    // Drain arms the quiet window...
                    taskNotification('bg1'),
                    // ...and the re-invocation cancels it and settles instead.
                    assistantText(' finished'),
                    resultMsg({ result: ' finished' }),
                ],
            });
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const sendP = svc.sendMessage({ prompt: 'background with re-invocation' });
            await settleLoop();
            const result = await sendP;

            expect(result.success).toBe(true);
            expect(result.response).toBe('started finished');
            expect(fake.isInputEnded()).toBe(true);
        });

        it('the no-background fast path settles at the first result without waiting for the window', async () => {
            vi.useFakeTimers();
            const fake = makeDeferredStreamingFake({
                pre: [assistantText('done'), resultMsg({ result: 'done' })],
            });
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const sendP = svc.sendMessage({ prompt: 'no background' });
            await settleLoop();
            // Closed immediately — no drain timer, no quiet window.
            expect(fake.isInputEnded()).toBe(true);
            expect(await sendP).toMatchObject({ success: true, response: 'done' });
        });
    });

    // ── Drain-cap ceiling (default + env override) ─────────────────────────────

    describe('background drain cap ceiling', () => {
        /** A turn whose background task never reports — only the cap can end it. */
        const wedgedFake = () => makeDeferredStreamingFake({
            pre: [assistantText('started'), taskStarted('wedged'), resultMsg({ result: 'started' })],
            batches: [[taskNotification('wedged'), resultMsg({})]], // never released
        });

        it('defaults to 60 minutes', async () => {
            vi.useFakeTimers();
            const fake = wedgedFake();
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const sendP = svc.sendMessage({ prompt: 'wedged background' });
            await vi.advanceTimersByTimeAsync(59 * 60_000);
            expect(fake.isInputEnded()).toBe(false);

            await vi.advanceTimersByTimeAsync(2 * 60_000);
            await sendP;
            expect(fake.isInputEnded()).toBe(true);
        });

        it('honors COC_CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS as the ceiling', async () => {
            process.env.COC_CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS = '10000';
            vi.useFakeTimers();
            const fake = wedgedFake();
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const sendP = svc.sendMessage({ prompt: 'wedged background' });
            await vi.advanceTimersByTimeAsync(9_000);
            expect(fake.isInputEnded()).toBe(false);

            await vi.advanceTimersByTimeAsync(2_000);
            await sendP;
            expect(fake.isInputEnded()).toBe(true);
        });

        it('ignores a non-numeric override and still lets a smaller caller timeoutMs lower the cap', async () => {
            process.env.COC_CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS = 'not-a-number';
            vi.useFakeTimers();
            const fake = wedgedFake();
            mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

            const sendP = svc.sendMessage({ prompt: 'wedged background', timeoutMs: 5_000 });
            await vi.advanceTimersByTimeAsync(4_000);
            expect(fake.isInputEnded()).toBe(false);

            await vi.advanceTimersByTimeAsync(2_000);
            await sendP;
            expect(fake.isInputEnded()).toBe(true);
        });
    });
});
