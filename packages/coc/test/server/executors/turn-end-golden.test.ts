/**
 * Golden turns for coc-server's `turn_end`: the follow-up executor runs scripted
 * provider turns (plain, tools, failed, stopped, steered, a /goal of two
 * rounds) against a real chat database, and the stored assistant turn, the
 * chat row and the turn-performance row it leaves are kept, with the script
 * that produced them, in
 * `coc-native/rust/server/tests/fixtures/turn_end/golden.json`. The Rust side
 * (`turn_end::tests::golden`) replays each script through `TurnEnd` and must
 * write the same three things.
 *
 * `UPDATE_TURN_END_GOLDEN=1` rewrites the file; otherwise this test fails when
 * what Node writes drifts from it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { TurnPerformanceStore } from '@plusplusoneplusplus/coc-native';
import { FollowUpExecutor } from '../../../src/server/executors/follow-up-executor';
import type { InFlightTurn } from '../../../src/server/executors/executor-runtime-contracts';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { nestRuntime } from './runtime-options-helper';

vi.mock('../../../src/server/executors/prompt-builder', () => ({
    appendBoundedMemoryContext: (msg: unknown) => msg,
    buildBoundedMemoryAddon: () => Promise.resolve({ systemMessageSuffix: undefined, tools: [], suffix: '' }),
    buildAskUserAddon: () => ({ tools: [], suffix: '', answerQuestion: () => false, skipQuestion: () => false, cancelAll: () => {}, hasPending: () => false }),
    buildSearchConversationsAddon: () => ({ tools: [], suffix: '' }),
    buildTavilyWebSearchAddon: () => ({ tools: [], suffix: '' }),
    buildFollowUpSuggestionsAddon: () => ({ tools: [], suffix: '' }),
    applyLlmToolPreferences: () => ({ tools: [], toolGuidance: '' }),
    assertNoAskUserConflict: () => {},
}));

vi.mock('../../../src/server/executors/chat-tool-builder', () => ({
    buildChatToolBundle: () => ({
        tools: [], toolGuidance: '',
        askUser: { answerQuestion: () => false, skipQuestion: () => false, cancelAll: () => {}, hasPending: () => false },
    }),
}));

vi.mock('../../../src/server/streaming/sse-handler', () => ({ emitMessageSteering: () => {} }));

const GOLDEN = path.resolve(__dirname, '../../../../coc-native/rust/server/tests/fixtures/turn_end/golden.json');

/** One thing the scripted provider does; the Rust replay reads the same shape. */
type Step =
    | { text: string }
    | { tool: Record<string, unknown> }
    | { session: string }
    | { usage: Record<string, unknown> }
    | { steer: string }
    | { untilStopped: true };

interface Round {
    steps: Step[];
    reply: { success: boolean; response?: string; error?: string; sessionId?: string; effectiveModel?: string; tokenUsage?: Record<string, unknown>; toolCalls?: unknown[] };
}

interface Scenario {
    name: string;
    message: string;
    rounds: Round[];
    /** The goal checker's verdicts, in order. */
    checks?: string[];
}

const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120, turnCount: 1, tokenLimit: 1000, currentTokens: 300 };
const answered = (response: string, extra: Partial<Round['reply']> = {}): Round['reply'] =>
    ({ success: true, response, sessionId: 's1', effectiveModel: 'm2', tokenUsage: usage, ...extra });

const SCENARIOS: Scenario[] = [
    {
        name: 'plain',
        message: 'More',
        rounds: [{ steps: [{ session: 's1' }, { text: 'Hel' }, { text: 'lo again' }, { usage: { tokenLimit: 1000, currentTokens: 250 } }], reply: answered('Hello again') }],
    },
    {
        name: 'tools',
        message: 'More',
        rounds: [{
            steps: [
                { session: 's1' },
                { tool: { type: 'tool-start', toolCallId: 't1', toolName: 'shell', parameters: { cmd: 'ls' } } },
                { tool: { type: 'tool-complete', toolCallId: 't1', toolName: 'shell', result: 'a.txt' } },
                { text: 'Listed.' },
            ],
            reply: answered('Listed.', {
                toolCalls: [{ id: 't1', name: 'shell', status: 'completed', startTime: '2026-01-01T00:00:00.000Z', endTime: '2026-01-01T00:00:00.000Z', args: { cmd: 'ls' }, result: 'a.txt' }],
            }),
        }],
    },
    {
        name: 'failed',
        message: 'More',
        rounds: [{ steps: [{ session: 's1' }, { text: 'Part' }], reply: { success: false, error: 'model exploded', response: 'Part' } }],
    },
    {
        name: 'stopped',
        message: 'More',
        rounds: [{
            steps: [
                { session: 's1' },
                { text: 'Working' },
                { tool: { type: 'tool-start', toolCallId: 't1', toolName: 'shell', parameters: { cmd: 'sleep 60' } } },
                { untilStopped: true },
            ],
            reply: { success: false, error: 'aborted', response: 'Working' },
        }],
    },
    {
        name: 'steered',
        message: 'More',
        rounds: [{ steps: [{ session: 's1' }, { text: 'Before ' }, { steer: 'st1' }, { text: 'after' }], reply: answered('Before after') }],
    },
    {
        name: 'goal',
        message: '/goal tests pass',
        rounds: [
            { steps: [{ session: 's1' }, { text: 'Fixed one.' }], reply: answered('Fixed one.') },
            { steps: [{ text: 'All green.' }], reply: answered('All green.') },
        ],
        checks: [
            '{"verdict":"not_met","reason":"one test still fails"}',
            '{"verdict":"met","reason":"all tests pass"}',
        ],
    },
];

/** The chat every scenario continues: one exchange and the next message stored. */
function seed(): AIProcess {
    return {
        id: 'c', type: 'chat', promptPreview: 'Hi', fullPrompt: 'Hi', status: 'running',
        startTime: new Date('2026-01-01T00:00:00.000Z'), sdkSessionId: 's1',
        activeProviderSession: { provider: 'copilot', sessionId: 's1', segmentId: 'seg-a', firstTurnIndex: 0, boundAt: '2026-01-01T00:00:00.000Z' },
        cumulativeTokenUsage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, turnCount: 1 },
        metadata: { type: 'chat', workspaceId: 'w', provider: 'copilot', model: 'm1', mode: 'ask' },
        conversationTurns: [
            { role: 'user', content: 'Hi', timestamp: new Date('2026-01-01T00:00:01.000Z'), turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'Hello', timestamp: new Date('2026-01-01T00:00:02.000Z'), turnIndex: 1, timeline: [] },
            { role: 'user', content: 'More', timestamp: new Date('2026-01-01T00:00:03.000Z'), turnIndex: 2, timeline: [] },
        ],
    } as unknown as AIProcess;
}

const TIME_KEYS = new Set(['timestamp', 'startTime', 'endTime', 'boundAt', 'startedAt', 'firstOutputAt', 'completedAt', 'checkedAt', 'capturedAt', 'endedAt', 'lastEventAt']);
const NUMBER_KEYS = new Set(['durationMs', 'ttftMs', 'tpsGeneration', 'tpsWall', 'queueWaitMs', 'generationMs', 'wallMs']);

/** Times and ids that differ from run to run become placeholders. */
function normalize(value: unknown, key = ''): unknown {
    if (Array.isArray(value)) return value.map(item => normalize(item));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, normalize(v, k)]));
    }
    if (value === null || value === undefined) return value;
    if (TIME_KEYS.has(key)) return '<time>';
    if (NUMBER_KEYS.has(key)) return '<number>';
    if ((key === 'id' || key === 'segmentId' || key === 'goalCheckId') && typeof value === 'string' && value.length > 20) return '<id>';
    return value;
}

async function runScenario(scenario: Scenario, dataDir: string) {
    const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
    await store.addProcess(seed());
    const performance = new TurnPerformanceStore(store.getDatabase());
    const inFlightTurns = new Map<string, InFlightTurn>();
    const rounds = [...scenario.rounds];
    const checks = [...(scenario.checks ?? [])];
    const sdk = createMockSDKService();
    sdk.mockSendMessage.mockImplementation(async (opts: any) => {
        if (typeof opts.prompt === 'string' && opts.prompt.startsWith('You check whether')) {
            return { success: true, response: checks.shift() };
        }
        const round = rounds.shift()!;
        for (const step of round.steps) {
            if ('text' in step) opts.onStreamingChunk?.(step.text);
            else if ('tool' in step) opts.onToolEvent?.(step.tool);
            else if ('session' in step) opts.onSessionCreated?.(step.session);
            else if ('usage' in step) opts.onTokenUsage?.(step.usage);
            else if ('steer' in step) await inFlightTurns.get('c')!.steer!(step.steer, async () => true);
            else if ('untilStopped' in step) inFlightTurns.get('c')!.controller.abort();
        }
        return round.reply;
    });
    const executor = new FollowUpExecutor(store, nestRuntime({
        aiService: sdk.service as any,
        defaultTimeoutMs: 30_000,
        followUpSuggestions: { enabled: false, count: 3 },
        resolveWorkspaceIdForPath: async () => 'w',
        resolveSkillConfig: async () => ({ skillDirectories: undefined, disabledSkills: undefined }),
        resolveAiServiceForProvider: () => sdk.service as any,
        getTurnPerformanceStore: () => performance,
        inFlightTurns,
    }) as ConstructorParameters<typeof FollowUpExecutor>[1], dataDir);
    try {
        await executor.executeFollowUp('c', scenario.message, undefined, 'ask', undefined, undefined, undefined, 'm1', undefined, 'high');
    } catch { /* a failed follow-up throws after settling */ }
    const chat = await store.getProcess('c');
    const turns = chat?.conversationTurns ?? [];
    // Written before the provider runs (prompt, style, output file), not by
    // the turn's end, so coc-server's turn_end does not own them.
    const { conversationTurns: _turns, rawStdoutFilePath: _file, ...row } = chat as AIProcess;
    const { systemPrompt: _prompt, chatStyleContext: _style, ...metadata } = (row.metadata ?? {}) as Record<string, unknown>;
    row.metadata = metadata as AIProcess['metadata'];
    const perf = performance.queryEvents({ processId: 'c', days: 3650 });
    store.close?.();
    return {
        turn: normalize(JSON.parse(JSON.stringify(turns[turns.length - 1]))),
        chat: normalize(JSON.parse(JSON.stringify(row))),
        performance: normalize(JSON.parse(JSON.stringify(perf))),
    };
}

describe('turn_end golden turns', () => {
    let dataDir: string;
    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-end-golden-')); });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('match what the follow-up executor writes', async () => {
        const golden = [];
        for (const scenario of SCENARIOS) {
            const dir = fs.mkdtempSync(path.join(dataDir, `${scenario.name}-`));
            golden.push({ ...scenario, expected: await runScenario(scenario, dir) });
        }
        const text = `${JSON.stringify(golden, null, 2)}\n`;
        if (process.env.UPDATE_TURN_END_GOLDEN === '1') {
            fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
            fs.writeFileSync(GOLDEN, text);
        }
        expect(JSON.parse(text)).toEqual(JSON.parse(fs.readFileSync(GOLDEN, 'utf8')));
    });
});
