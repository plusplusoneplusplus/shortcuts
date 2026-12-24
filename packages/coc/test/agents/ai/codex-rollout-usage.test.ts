import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { readCodexRolloutModel } from '@plusplusoneplusplus/coc-native';
import { readCodexRolloutContextUsage } from '../../../src/agents/codex-rollout-usage';

// ── Fixture helpers ─────────────────────────────────────────────────────────

function tokenCountLine(info: unknown): string {
    return JSON.stringify({
        timestamp: '2026-07-25T00:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'token_count', info, rate_limits: null },
    });
}

function info(totalTokens: number | null, contextWindow: number | null): Record<string, unknown> {
    return {
        total_token_usage: { total_tokens: (totalTokens ?? 0) + 100 },
        last_token_usage: totalTokens === null ? null : { total_tokens: totalTokens },
        model_context_window: contextWindow,
    };
}

async function writeRollout(
    root: string,
    threadId: string,
    lines: string[],
    opts?: { datePath?: string },
): Promise<string> {
    const dir = path.join(root, opts?.datePath ?? path.join('2026', '07', '25'));
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `rollout-2026-07-25T00-00-00-${threadId}.jsonl`);
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf8');
    return filePath;
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('readCodexRolloutContextUsage', () => {
    let root: string;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-rollout-'));
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    it('happy path: returns the LAST token_count occupancy and context window', async () => {
        await writeRollout(root, 'thread-1', [
            tokenCountLine(info(1000, 258_400)),
            JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', text: 'hi' } }),
            tokenCountLine(info(76_223, 258_400)),
        ]);

        const usage = await readCodexRolloutContextUsage('thread-1', { sessionsRoot: root });
        expect(usage?.currentTokens).toBe(76_223);
        expect(usage?.tokenLimit).toBe(258_400);
        expect(usage?.rolloutPath).toContain('thread-1');
    });

    it('null last_token_usage: skips that envelope and uses the earlier one', async () => {
        await writeRollout(root, 'thread-1', [
            tokenCountLine(info(3200, 128_000)),
            tokenCountLine(info(null, 128_000)),
        ]);

        const usage = await readCodexRolloutContextUsage('thread-1', { sessionsRoot: root });
        expect(usage?.currentTokens).toBe(3200);
    });

    it('no token_count: returns undefined', async () => {
        await writeRollout(root, 'thread-1', [
            JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', text: 'hi' } }),
            JSON.stringify({ type: 'session_meta', payload: { id: 'thread-1' } }),
        ]);

        const usage = await readCodexRolloutContextUsage('thread-1', { sessionsRoot: root });
        expect(usage).toBeUndefined();
    });

    it('missing file / wrong threadId: returns undefined, no throw', async () => {
        await writeRollout(root, 'thread-1', [tokenCountLine(info(1000, 100_000))]);

        expect(await readCodexRolloutContextUsage('thread-missing', { sessionsRoot: root })).toBeUndefined();
    });

    it('date-dir discovery: finds a file nested under YYYY/MM/DD', async () => {
        await writeRollout(root, 'thread-1', [tokenCountLine(info(2222, 128_000))], {
            datePath: path.join('2026', '01', '02'),
        });

        const usage = await readCodexRolloutContextUsage('thread-1', { sessionsRoot: root });
        expect(usage?.currentTokens).toBe(2222);
    });
});

describe('readCodexRolloutModel', () => {
    let dir: string;
    beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-rollout-model-')); });
    afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

    const turnContext = (model: string) => JSON.stringify({ timestamp: 't', type: 'turn_context', payload: { cwd: '/w', model } });
    const write = async (lines: string[]) => {
        const file = path.join(dir, 'rollout-x.jsonl');
        await fs.writeFile(file, lines.join('\n') + '\n', 'utf8');
        return file;
    };

    it('names the model of the newest turn', async () => {
        const file = await write([turnContext('gpt-old'), tokenCountLine(info(10, 100)), turnContext('gpt-6.1-sol'), tokenCountLine(info(20, 100))]);
        expect(await readCodexRolloutModel(file)).toBe('gpt-6.1-sol');
    });
});
