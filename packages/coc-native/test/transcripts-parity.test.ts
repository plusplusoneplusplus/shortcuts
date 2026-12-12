/**
 * Native transcript reconstruction must match the TypeScript parsers it
 * replaced. `fixtures/transcripts/golden.json` holds their output over the
 * fixture corpus (Copilot `events.jsonl`, Claude Code and Codex stores); a
 * deliberate output change is a golden update, never a silent drift.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { resetNativeAddonCache } from '../src/loader';
import { loadNativeTranscripts, NativeTranscriptStore, readCopilotSessionState } from '../src/transcripts';

resetNativeAddonCache();

interface GoldenCase {
    turns: unknown;
    metadata?: Record<string, unknown> | null;
    snippets?: Record<string, string[]>;
}
interface Golden {
    mtime: string;
    queries: string[];
    cases: Record<string, GoldenCase>;
}

const fixtures = path.join(__dirname, 'fixtures', 'transcripts');
const golden = JSON.parse(fs.readFileSync(path.join(fixtures, 'golden.json'), 'utf8')) as Golden;
let corpus: string;

function walk(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
    });
}

function relative(file: string): string {
    return path.relative(corpus, file).split(path.sep).join('/');
}

beforeAll(() => {
    corpus = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-transcripts-'));
    fs.cpSync(path.join(fixtures, 'corpus'), corpus, { recursive: true });
    const mtime = new Date(golden.mtime);
    for (const file of walk(corpus)) fs.utimesSync(file, mtime, mtime);
});

afterAll(() => {
    fs.rmSync(corpus, { recursive: true, force: true });
});

describe('Copilot events.jsonl', () => {
    const cases = Object.entries(golden.cases).filter(([key]) => key.startsWith('copilot/'));

    it.each(cases)('%s', async (key, expected) => {
        const id = key.slice('copilot/'.length);
        expect(await readCopilotSessionState(path.join(corpus, 'copilot'), id)).toEqual(expected.turns);
    });

    it('rejects ids that leave the session-state directory', async () => {
        for (const id of ['', '.', '..', 'a/b', 'a\\b', 'a\0b']) {
            expect(await readCopilotSessionState(path.join(corpus, 'copilot'), id), JSON.stringify(id)).toBeNull();
        }
    });
});

describe.each(['claude', 'codex'] as const)('%s store', format => {
    const cases = Object.entries(golden.cases).filter(([key]) => key.startsWith(`${format}/`));

    it('reconstructs every conversation', async () => {
        const store = new NativeTranscriptStore({ format });
        for (const [key, expected] of cases) {
            expect(await store.readConversation(path.join(corpus, key)), key).toEqual(expected.turns);
        }
    });

    it('lists the same metadata', async () => {
        const store = new NativeTranscriptStore({ format });
        const listed = await store.list([path.join(corpus, format)]);
        const actual = Object.fromEntries(listed.map(entry => {
            const { filePath, ...metadata } = entry;
            const shaped: Record<string, unknown> = {
                ...metadata,
                branch: metadata.branch ?? null,
                createdAt: metadata.createdAt ?? null,
                updatedAt: metadata.updatedAt ?? null,
            };
            if (format === 'codex') delete shaped.recordedCwds;
            return [relative(filePath), shaped];
        }));
        const expected = Object.fromEntries(
            cases.filter(([, value]) => value.metadata).map(([key, value]) => [key, value.metadata]),
        );
        expect(actual).toEqual(expected);
    });

    it('finds the same search snippets', async () => {
        const store = new NativeTranscriptStore({ format });
        const files = cases.map(([key]) => path.join(corpus, key));
        for (const query of golden.queries) {
            const snippets = await store.snippets(files, query);
            cases.forEach(([key, value], index) => {
                expect(snippets[index] === null ? [] : [snippets[index]], `${key} ${query}`).toEqual(value.snippets![query]);
            });
        }
    });

    it('lists only files with the requested name prefix', async () => {
        const store = new NativeTranscriptStore({ format });
        const listed = await store.list([path.join(corpus, format), path.join(corpus, 'missing-root')], {
            fileNamePrefix: 'rollout-',
        });
        for (const entry of listed) expect(path.basename(entry.filePath)).toMatch(/^rollout-/);
    });
});

describe('metadata cache', () => {
    it('re-parses only files whose mtime or size changed, and evicts beyond capacity', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-transcripts-cache-'));
        try {
            const write = (name: string, text: string) => {
                fs.writeFileSync(path.join(root, name), JSON.stringify({
                    type: 'session_meta', payload: { id: name, cwd: '/repo' },
                }) + '\n' + JSON.stringify({
                    type: 'response_item', payload: { type: 'message', role: 'user', content: text },
                }));
            };
            write('rollout-1.jsonl', 'one');
            write('rollout-2.jsonl', 'two');
            const store = new NativeTranscriptStore({ format: 'codex', capacity: 2 });

            expect((await store.list([root])).map(entry => entry.summary)).toEqual(['one', 'two']);
            expect(store.stats()).toEqual({ parsedFiles: 2, cachedFiles: 2 });

            await store.list([root]);
            expect(store.stats().parsedFiles).toBe(2);

            write('rollout-1.jsonl', 'changed');
            expect((await store.list([root])).map(entry => entry.summary)).toEqual(['changed', 'two']);
            expect(store.stats().parsedFiles).toBe(3);

            write('rollout-3.jsonl', 'three');
            await store.list([root]);
            expect(store.stats()).toEqual({ parsedFiles: 4, cachedFiles: 2 });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('rejects reading a missing transcript', async () => {
        const store = new NativeTranscriptStore({ format: 'claude' });
        await expect(store.readConversation(path.join(os.tmpdir(), 'no-such-transcript.jsonl'))).rejects.toThrow(
            /failed to read transcript/,
        );
    });

    it('rejects an unknown format on first use', () => {
        const store = new NativeTranscriptStore({ format: 'opencode' as 'codex' });
        expect(() => store.stats()).toThrow(/unknown transcript format/);
    });
});

describe('event loop', () => {
    it('stays responsive while a large transcript is parsed', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-transcripts-large-'));
        try {
            const line = (i: number) => JSON.stringify({
                type: 'assistant.message', timestamp: '2026-06-11T15:18:14.371Z',
                data: { content: `reply ${i} ` + 'x'.repeat(2000), turnId: String(i) },
            });
            const lines: string[] = [];
            for (let i = 0; i < 20_000; i++) lines.push(line(i));
            fs.mkdirSync(path.join(dir, 'big'));
            fs.writeFileSync(path.join(dir, 'big', 'events.jsonl'), lines.join('\n'));

            // Timer ticks while the native call is in flight. A parse that ran on
            // the JS thread would leave no ticks and one gap as long as the call.
            // Shared CI runners deschedule the process for 100+ ms at times, so
            // judge the typical gap (median) and the share of the call that a
            // single stall covers, never an absolute worst-case gap.
            const gaps: number[] = [];
            let last = performance.now();
            const timer = setInterval(() => {
                const now = performance.now();
                gaps.push(now - last);
                last = now;
            }, 5);
            const start = performance.now();
            const json = await loadNativeTranscripts().readCopilotSessionState(dir, 'big');
            const elapsed = performance.now() - start;
            clearInterval(timer);
            const turns = JSON.parse(json!) as unknown[];

            expect(turns).toHaveLength(20_000);
            const sorted = [...gaps].sort((a, b) => a - b);
            const median = sorted[Math.floor(sorted.length / 2)];
            const maxGap = sorted[sorted.length - 1];
            expect(gaps.length).toBeGreaterThanOrEqual(5);
            expect(median).toBeLessThan(20);
            expect(maxGap).toBeLessThan(elapsed * 0.75);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
