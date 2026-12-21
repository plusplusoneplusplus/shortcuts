import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { openFreehandJournal, parseFreehandJournalCompactionText, parseFreehandJournalText } from '../src/index';

const call = (input: number, output: number, extra = '') =>
    `{"kind":"model_call","input_tokens":${input},"output_tokens":${output}${extra}}`;

describe('Freehand journal through the addon', () => {
    it('sums whole model_call lines', () => {
        expect(parseFreehandJournalText(`${call(10, 2, ',"cost_usd":0.1')}\n${call(5, 1)}`, 100)).toEqual({
            inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 12,
            turnCount: 1, tokenLimit: 100, currentTokens: 12, costUsd: 0.1,
        });
        expect(parseFreehandJournalText('no newline')).toBeUndefined();
    });

    it('reads compactions with byte offsets', () => {
        const first = '{"kind":"compaction","reason":"overflow","tokens_before":9}';
        expect(parseFreehandJournalCompactionText(`${first}\n{"kind":"compaction_failed","error":"x"}\n`)).toEqual([
            { offset: 0, completed: true, trigger: 'overflow', tokensBefore: 9, tokensAfter: undefined, error: undefined },
            { offset: first.length + 1, completed: false, trigger: 'other', tokensBefore: undefined, tokensAfter: undefined, error: 'x' },
        ]);
    });

    it('reads only what a session journal gained since it was opened', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'freehand-'));
        try {
            expect(await openFreehandJournal(home, '../x')).toBeUndefined();
            const journal = await openFreehandJournal(home, 'sess1');
            expect(await journal!.usage()).toBeUndefined();
            const dir = path.join(home, 'sessions', 'sess1', 'log');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'journal.jsonl'), `${call(3, 4)}\n`);
            expect((await journal!.usage())?.totalTokens).toBe(7);
            expect(await journal!.compactions()).toEqual([]);
            const later = await openFreehandJournal(home, 'sess1');
            expect(await later!.usage()).toBeUndefined();
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });
});
