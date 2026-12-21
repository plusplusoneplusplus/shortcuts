import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createFreehandUsageReader, freehandHome, parseFreehandJournalUsage } from '../../../src/agents/acp/freehand-usage';
import { createFreehandSpec } from '../../../src/agents/acp/freehand-provider';

function call(fields: Record<string, unknown>): string {
    return JSON.stringify({ ts: 1, turn: 1, kind: 'model_call', input_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, output_tokens: 0, cost_usd: null, ...fields }) + '\n';
}

describe('parseFreehandJournalUsage', () => {
    it('sums model calls and ignores other journal records', () => {
        const text = JSON.stringify({ kind: 'user', text: 'model_call please' }) + '\n'
            + call({ input_tokens: 1000, cached_tokens: 400, cache_write_tokens: 100, output_tokens: 50, cost_usd: 0.002 })
            + call({ input_tokens: 1200, cached_tokens: 1000, output_tokens: 80, cost_usd: 0.001 });
        const usage = parseFreehandJournalUsage(text);
        expect(usage).toMatchObject({
            inputTokens: 2200, outputTokens: 130, cacheReadTokens: 1400, cacheWriteTokens: 100,
            totalTokens: 2330, turnCount: 2, displayedUsdCostSource: 'native',
        });
        expect(usage?.actualUsdCost).toBeCloseTo(0.003);
        expect(usage?.displayedUsdCost).toBeCloseTo(0.003);
    });

    it('returns undefined when the slice holds no model call', () => {
        expect(parseFreehandJournalUsage('')).toBeUndefined();
        expect(parseFreehandJournalUsage(JSON.stringify({ kind: 'user' }) + '\n')).toBeUndefined();
    });

    it('waits for a record still being written and skips unreadable lines', () => {
        const partial = call({ input_tokens: 10 }) + '{"kind": "model_call", "input_tok';
        expect(parseFreehandJournalUsage(partial)?.inputTokens).toBe(10);
        expect(parseFreehandJournalUsage('{"kind":"model_call" oops\n' + call({ input_tokens: 5 }))?.turnCount).toBe(1);
    });

    it('leaves cost unset when Freehand cannot price the model', () => {
        const usage = parseFreehandJournalUsage(call({ input_tokens: 10, cost_usd: null }));
        expect(usage?.actualUsdCost).toBeUndefined();
        expect(usage?.displayedUsdCost).toBeUndefined();
    });

    it('fills the context meter only for a model the registry knows, skipping compaction calls', () => {
        const text = call({ input_tokens: 5000, output_tokens: 300 }) + call({ input_tokens: 9000, output_tokens: 700, purpose: 'compaction' });
        expect(parseFreehandJournalUsage(text, 'claude-opus-4.6')).toMatchObject({ currentTokens: 5300, tokenLimit: 200_000 });
        const unknown = parseFreehandJournalUsage(text, 'no-such-model');
        expect(unknown?.currentTokens).toBeUndefined();
        expect(unknown?.tokenLimit).toBeUndefined();
    });
});

describe('createFreehandUsageReader', () => {
    const dirs: string[] = [];
    afterEach(() => {
        for (const dir of dirs.splice(0)) {fs.rmSync(dir, { recursive: true, force: true });}
    });
    function home(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freehand-home-'));
        dirs.push(dir);
        return dir;
    }
    function journalOf(root: string, id: string): string {
        const dir = path.join(root, 'sessions', id, 'log');
        fs.mkdirSync(dir, { recursive: true });
        return path.join(dir, 'journal.jsonl');
    }

    it('counts only the model calls appended after the turn started', async () => {
        const root = home();
        const journal = journalOf(root, 'abc123');
        fs.writeFileSync(journal, call({ input_tokens: 999, output_tokens: 99 }));
        const reader = await createFreehandUsageReader('abc123', { home: root });
        expect(await reader!.read()).toBeUndefined();
        fs.appendFileSync(journal, call({ input_tokens: 10, output_tokens: 2 }));
        expect(await reader!.read()).toMatchObject({ inputTokens: 10, outputTokens: 2, turnCount: 1 });
        fs.appendFileSync(journal, call({ input_tokens: 20, output_tokens: 3 }));
        expect(await reader!.read()).toMatchObject({ inputTokens: 30, outputTokens: 5, turnCount: 2 });
    });

    it('reads a journal that a new session creates during the turn', async () => {
        const root = home();
        const reader = await createFreehandUsageReader('new-session', { home: root });
        expect(await reader!.read()).toBeUndefined();
        fs.writeFileSync(journalOf(root, 'new-session'), call({ input_tokens: 7 }));
        expect(await reader!.read()).toMatchObject({ inputTokens: 7 });
    });

    it('refuses ids that are not a session folder name', async () => {
        for (const id of ['', '..', '../etc', 'a/b', 'a\\b', '.hidden', 'x..y']) {
            expect(await createFreehandUsageReader(id, { home: home() })).toBeUndefined();
        }
    });

    it('uses FREEHAND_HOME, else ~/.freehand', () => {
        expect(freehandHome({ FREEHAND_HOME: path.join(os.tmpdir(), 'fh') })).toBe(path.join(os.tmpdir(), 'fh'));
        expect(freehandHome({})).toBe(path.join(os.homedir(), '.freehand'));
    });

    it('is wired into the Freehand spec', () => {
        expect(createFreehandSpec('freehand').trackUsage).toBeTypeOf('function');
    });
});
