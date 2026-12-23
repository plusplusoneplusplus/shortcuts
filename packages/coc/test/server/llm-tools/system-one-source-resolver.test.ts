import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { LedgerEntry, ToolCallLedger } from '@plusplusoneplusplus/coc-native';
import { callNativeTool } from '../../../src/server/llm-tools/native-tool';

const SYSTEM_ONE_LIMITS = { maxTextBytes: 4 * 1024, maxSourceBytes: 64 * 1024 };

interface Resolved {
    /** The labelled text of every source. */
    state?: string;
    sources?: { ref: string; bytes: number; toolCallId?: string; trimmed?: true }[];
    error?: string;
    message?: string;
    source?: number;
}

function entry(id: string, name: string, extra: Partial<LedgerEntry> = {}): LedgerEntry {
    return { id, name, status: 'completed', result: `result of ${id}`, current: false, ...extra };
}

/** Fake ledger that honours `scope` and `excludeId` like the real one. */
function fakeLedger(entries: LedgerEntry[]): ToolCallLedger {
    return {
        list: async ({ excludeId, scope }) => entries
            .filter(e => e.id !== excludeId)
            .filter(e => scope === 'any' || e.current),
    };
}

describe('resolveSources', () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'system-one-'));
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    const resolve = (sources: unknown[], entries: LedgerEntry[] = [], excludeId?: string) =>
        callNativeTool<Resolved>('systemOne.resolve', { sources }, {
            context: () => ({ workingDirectory: root, toolCallId: excludeId }),
            host: { 'ledger.list': query => fakeLedger(entries).list(query) },
        });

    describe('tool refs', () => {
        const calls = [
            entry('b1', 'bash'),
            entry('v1', 'view'),
            entry('b2', 'Bash'),
            entry('b3', 'bash', { current: true }),
        ];

        it('limits to the current turn when turn is "current"', async () => {
            const result = await resolve([{ tool: 'bash', nth: 1, turn: 'current' }], calls);
            expect(result.sources?.[0].toolCallId).toBe('b3');
            const missing = await resolve([{ tool: 'view', turn: 'current' }], calls);
            expect(missing.error).toBe('SOURCE_NOT_FOUND');
        });

        it('never counts its own call or running calls', async () => {
            const result = await resolve([{ tool: 'bash' }], [
                entry('b1', 'bash'),
                entry('b2', 'bash', { status: 'running', result: undefined }),
                entry('self', 'bash'),
            ], 'self');
            expect(result.sources?.[0].toolCallId).toBe('b1');
        });

        it('matches MCP-prefixed tool names', async () => {
            const result = await resolve([{ tool: 'kusto_query' }], [entry('k1', 'mcp__coc_llm_tools__kusto_query')]);
            expect(result.sources?.[0].toolCallId).toBe('k1');
            const prefixed = await resolve([{ tool: 'mcp__coc_llm_tools__Kusto_Query' }], [entry('k1', 'kusto_query')]);
            expect(prefixed.sources?.[0].toolCallId).toBe('k1');
        });
    });

    describe('last refs', () => {
        it('returns the last N completed results oldest first', async () => {
            const result = await resolve([{ last: 2 }], [
                entry('a', 'bash'),
                entry('b', 'view'),
                entry('c', 'grep', { status: 'failed', error: 'x' }),
                entry('d', 'grep'),
            ]);
            expect(result.sources?.map(s => s.toolCallId)).toEqual(['b', 'd']);
        });
    });

    describe('file refs', () => {
        it('reads a workspace file and slices lines', async () => {
            fs.mkdirSync(path.join(root, 'src'));
            fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'one\ntwo\nthree\nfour\n');
            const result = await resolve([{ file: 'src/a.ts', lines: '2-3' }]);
            expect(result).toEqual({
                state: '### [1] file src/a.ts:2-3\ntwo\nthree',
                sources: [{ ref: 'src/a.ts:2-3', bytes: 9 }],
            });
        });

        it('rejects paths that escape the workspace', async () => {
            const result = await resolve([{ file: path.join('..', 'outside.txt') }]);
            expect(result.error).toBe('SOURCE_OUTSIDE_WORKSPACE');
            const absolute = await resolve([{ file: path.resolve(os.tmpdir(), 'elsewhere.txt') }]);
            expect(absolute.error).toBe('SOURCE_OUTSIDE_WORKSPACE');
        });

        it('rejects a symlink that points outside the workspace', async () => {
            const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'system-one-outside-'));
            try {
                fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');
                try {
                    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(root, 'link.txt'));
                } catch {
                    return; // Symlinks need extra privileges on some Windows setups.
                }
                const result = await resolve([{ file: 'link.txt' }]);
                expect(result.error).toBe('SOURCE_OUTSIDE_WORKSPACE');
            } finally {
                fs.rmSync(outsideDir, { recursive: true, force: true });
            }
        });

        it('rejects binary files and bad line ranges', async () => {
            fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([1, 0, 2]));
            const binary = await resolve([{ file: 'bin.dat' }]);
            expect(binary.error).toBe('SOURCE_UNSUPPORTED');
            fs.writeFileSync(path.join(root, 'a.txt'), 'x');
            const badRange = await resolve([{ file: 'a.txt', lines: '5-2' }]);
            expect(badRange.error).toBe('DECISION_INVALID_REQUEST');
        });
    });

    describe('text refs and shape', () => {
        it('requires 1..8 sources of a known kind', async () => {
            expect((await resolve([])).error).toBe('DECISION_INVALID_REQUEST');
            expect((await resolve(Array.from({ length: 9 }, () => ({ text: 'x' })))).error).toBe('DECISION_INVALID_REQUEST');
            const unknown = await resolve([{ url: 'https://example.com' }]);
            expect(unknown).toMatchObject({ error: 'DECISION_INVALID_REQUEST', source: 0 });
        });
    });

    describe('budget', () => {
        it('trims each source head+tail and reports it', async () => {
            const big = `HEAD${'x'.repeat(SYSTEM_ONE_LIMITS.maxSourceBytes * 2)}TAIL`;
            const { state, sources } = await resolve([{ tool: 'bash' }], [entry('b1', 'bash', { result: big })]);
            expect(sources).toEqual([{ ref: 'bash#-1', bytes: Buffer.byteLength(big), toolCallId: 'b1', trimmed: true }]);
            const content = state!.slice(state!.indexOf('\n') + 1);
            expect(content.startsWith('HEAD')).toBe(true);
            expect(content.endsWith('TAIL')).toBe(true);
            expect(content).toContain('[trimmed');
            expect(Buffer.byteLength(content)).toBeLessThan(SYSTEM_ONE_LIMITS.maxSourceBytes + 100);
        });

        it('builds labeled state and rejects state over the total budget', async () => {
            const built = await resolve([{ tool: 'bash' }, { text: 'fact' }], [entry('b1', 'bash', { result: 'out' })]);
            expect(built.state).toBe('### [1] tool bash #-1 (toolCallId b1, 3 bytes)\nout\n\n### [2] text\nfact');

            const chunk = 'y'.repeat(SYSTEM_ONE_LIMITS.maxSourceBytes);
            const tooLarge = await resolve(
                [1, 2, 3, 4].map(nth => ({ tool: 'bash', nth })),
                [1, 2, 3, 4].map(i => entry(`b${i}`, 'bash', { result: chunk })),
            );
            expect(tooLarge.error).toBe('STATE_TOO_LARGE');
        });
    });
});
