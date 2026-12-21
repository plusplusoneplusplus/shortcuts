import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
    codexRolloutSize,
    locateCodexRollout,
    readCodexRolloutContextUsage,
    readCodexRolloutModel,
    readCodexRolloutTailTokens,
    scanCodexRolloutCompactions,
} from '../src/codex-rollout';

const tokenCount = (total: number, window: number | null = null): string => JSON.stringify({
    timestamp: '2026-07-25T00:00:00.000Z',
    type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: { total_tokens: total }, model_context_window: window } },
});
const compacted = JSON.stringify({ timestamp: '2026-07-25T00:00:01.000Z', type: 'compacted', payload: { message: 'summary' } });
const turnContext = (model: string): string => JSON.stringify({ type: 'turn_context', payload: { model } });

describe('codex rollout (native)', () => {
    let root: string;
    let file: string;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-rollout-native-'));
        const dir = path.join(root, '2026', '07', '25');
        await fs.mkdir(dir, { recursive: true });
        file = path.join(dir, 'rollout-2026-07-25T00-00-00-thread-1.jsonl');
        await fs.writeFile(file, [tokenCount(900, 200_000), turnContext('gpt-x'), compacted, tokenCount(40)].join('\n') + '\n');
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    it('locates the rollout and reads usage, model and tail tokens', async () => {
        expect(await locateCodexRollout('thread-1', root)).toBe(file);
        expect(await readCodexRolloutContextUsage('thread-1', root)).toEqual({ currentTokens: 40, rolloutPath: file });
        expect(await readCodexRolloutTailTokens(file)).toBe(40);
        expect(await readCodexRolloutModel(file)).toBe('gpt-x');
        expect(await codexRolloutSize(file)).toBe((await fs.stat(file)).size);
    });

    it('scans compactions with omitted (not undefined-valued) absent fields', async () => {
        const scan = await scanCodexRolloutCompactions(file, 0);
        const offset = (tokenCount(900, 200_000) + '\n' + turnContext('gpt-x') + '\n').length;
        expect(scan).toEqual({ compactions: [{ offset, tokensBefore: 900, tokensAfter: 40 }], endOffset: (await fs.stat(file)).size, firstTokens: 900, lastTokens: 40 });
        const again = await scanCodexRolloutCompactions(file, scan.endOffset);
        expect(Object.keys(again)).toEqual(['compactions', 'endOffset']);
    });

    it('answers undefined for missing inputs and never rejects', async () => {
        const missing = path.join(root, 'missing.jsonl');
        expect(await locateCodexRollout('', root)).toBeUndefined();
        expect(await locateCodexRollout('nope', root)).toBeUndefined();
        expect(await readCodexRolloutContextUsage('thread-1', path.join(root, 'none'))).toBeUndefined();
        expect(await readCodexRolloutTailTokens(missing)).toBeUndefined();
        expect(await readCodexRolloutModel(missing)).toBeUndefined();
        expect(await codexRolloutSize(missing)).toBeUndefined();
        expect(await scanCodexRolloutCompactions(missing, 5)).toEqual({ compactions: [], endOffset: 5 });
    });
});
