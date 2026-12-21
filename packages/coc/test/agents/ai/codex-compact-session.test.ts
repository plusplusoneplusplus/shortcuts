/**
 * Codex SDK Service — conversation compaction over the app-server JSON-RPC.
 *
 * `CodexSDKService.compactSession()` has no high-level SDK API, so coc-native
 * (Rust) drives a fresh `codex app-server --listen stdio://`: `thread/resume`
 * to load the persisted thread, `thread/compact/start` to rewrite the rollout
 * in place, then it waits for a `thread/compacted` notification or a
 * `contextCompaction` `item/completed` (also the snake-case variant) of that
 * thread, tracking `thread/tokenUsage/updated` context usage from
 * `tokenUsage.last.totalTokens` with a total-only fallback.
 *
 * These tests run coc-native's fake app-server
 * (`rust/core/tests/fixtures/codex_client/fake-app-server.mjs`) with the
 * frames each case needs, so the real exchange runs end to end.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CodexSDKService } from '../../../src/agents/codex-sdk-service';
import { CompactUnsupportedError, isCompactUnsupportedError } from '../../../src/agents/sdk-service-interface';
import { CODEX_PROVIDER } from '../../../src/agents/sdk-service-registry';
import { getSDKLogger, initSDKLogger, resetSDKLogger } from '../../../src/agents/logger';

const FAKE = path.resolve(__dirname, '../../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');
const THREAD_ID = 'thread-abc123';
const ENV_KEYS = ['FAKE_RPC', 'FAKE_RESUME_FRAMES', 'FAKE_COMPACT_FRAMES', 'FAKE_CODEX_LOG', 'FAKE_LOG_PARAMS', 'COC_CODEX_SESSIONS_DIR'] as const;

type Frame = { method: string; params: Record<string, unknown> };

/** A `thread/tokenUsage/updated` frame with the nested total shape. */
function usageFrame(totalTokens: number, threadId = THREAD_ID): Frame {
    return { method: 'thread/tokenUsage/updated', params: { threadId, tokenUsage: { total: { totalTokens } } } };
}

const COMPACTED: Frame = { method: 'thread/compacted', params: { threadId: THREAD_ID, turnId: 't1' } };

let logFile = '';
let sessionsDir = '';

/** A rollout `token_count` line: `last` is the occupancy, `total` the cumulative usage. */
function tokenCount(last: number, total = 500_000): string {
    return JSON.stringify({
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: { total_tokens: last }, model_context_window: 475_000 } },
    });
}

const COMPACTED_LINE = JSON.stringify({ type: 'compacted', payload: { message: '', replacement_history: [] } });

/** Write the thread's rollout; returns its path. */
function writeRollout(lines: string[]): string {
    const day = path.join(sessionsDir, '2026', '12', '21');
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, `rollout-2026-12-21T00-00-00-${THREAD_ID}.jsonl`);
    fs.writeFileSync(file, lines.map(line => `${line}\n`).join(''));
    return file;
}

/** A service (available) whose Codex is the fake app-server with these frames. */
function fakeService(options: { mode?: string; resume?: Frame[]; compact?: Frame[] } = {}): CodexSDKService {
    process.env.FAKE_RPC = options.mode ?? 'compacted';
    process.env.FAKE_RESUME_FRAMES = JSON.stringify(options.resume ?? []);
    if (options.compact) process.env.FAKE_COMPACT_FRAMES = JSON.stringify(options.compact);
    process.env.FAKE_CODEX_LOG = logFile;
    process.env.FAKE_LOG_PARAMS = '1';
    const svc = new CodexSDKService();
    vi.spyOn(svc, 'isAvailable').mockResolvedValue({ available: true });
    vi.spyOn(svc as unknown as { resolveCodexSpawn(): unknown }, 'resolveCodexSpawn')
        .mockReturnValue({ command: process.execPath, prefixArgs: [FAKE] });
    return svc;
}

/** The requests the fake received, as [method, params]. */
function requests(): Array<[string, unknown]> {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(line => line !== 'spawn').map(line => {
        const space = line.indexOf(' ');
        return [line.slice(0, space), JSON.parse(line.slice(space + 1))];
    });
}

describe('CodexSDKService.compactSession — app-server stdio RPC', () => {
    beforeEach(() => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-compact-'));
        logFile = path.join(dir, 'log.txt');
        // No rollout unless a test writes one, whatever ~/.codex holds.
        sessionsDir = path.join(dir, 'sessions');
        fs.mkdirSync(sessionsDir);
        process.env.COC_CODEX_SESSIONS_DIR = sessionsDir;
    });

    afterEach(() => {
        for (const key of ENV_KEYS) delete process.env[key];
        vi.restoreAllMocks();
        resetSDKLogger();
    });

    it('drives the handshake → thread/resume → compact/start flow and reports tokensRemoved', async () => {
        const svc = fakeService({ resume: [usageFrame(1000)], compact: [usageFrame(300), COMPACTED] });
        expect(await svc.compactSession(THREAD_ID)).toEqual({
            success: true,
            tokensRemoved: 700,
            messagesRemoved: 0,
            // The last observed total is the post-compaction usage snapshot.
            contextUsage: { currentTokens: 300 },
        });
        expect(requests()).toEqual([
            ['initialize', { clientInfo: { name: 'coc', title: 'Copilot of Copilot', version: '0.1.0' }, capabilities: null }],
            ['initialized', {}],
            ['thread/resume', { threadId: THREAD_ID }],
            ['thread/compact/start', { threadId: THREAD_ID }],
        ]);
        svc.dispose();
    });

    it('reads tokensRemoved from the rollout occupancy around the compacted record (no usage frames)', async () => {
        // Codex's real sequence: the cumulative total stays put, the occupancy drops.
        const file = writeRollout([tokenCount(281_820, 34_288_055)]);
        const svc = fakeService();
        const compact = (svc as unknown as { compactOnAppServer(id: string): Promise<unknown> }).compactOnAppServer.bind(svc);
        vi.spyOn(svc as unknown as { compactOnAppServer(id: string): Promise<unknown> }, 'compactOnAppServer').mockImplementation(async (id: string) => {
            const done = await compact(id);
            fs.appendFileSync(file, `${COMPACTED_LINE}\n${tokenCount(98_454, 34_288_055)}\n`);
            return done;
        });
        expect(await svc.compactSession(THREAD_ID)).toEqual({
            success: true, tokensRemoved: 183_366, messagesRemoved: 0, contextUsage: { currentTokens: 98_454 },
        });
    });

    it('never reports a negative count when the summary outgrows a tiny chat', async () => {
        const file = writeRollout([tokenCount(24_944)]);
        const svc = fakeService();
        const compact = (svc as unknown as { compactOnAppServer(id: string): Promise<unknown> }).compactOnAppServer.bind(svc);
        vi.spyOn(svc as unknown as { compactOnAppServer(id: string): Promise<unknown> }, 'compactOnAppServer').mockImplementation(async (id: string) => {
            const done = await compact(id);
            fs.appendFileSync(file, `${COMPACTED_LINE}\n${tokenCount(25_019)}\n`);
            return done;
        });
        expect(await svc.compactSession(THREAD_ID)).toEqual({
            success: true, tokensRemoved: 0, messagesRemoved: 0, contextUsage: { currentTokens: 25_019 },
        });
    });

    it('falls back to the usage frames when the rollout gained no compacted record', async () => {
        writeRollout([tokenCount(5000)]);
        const svc = fakeService({ resume: [usageFrame(1000)], compact: [usageFrame(400), COMPACTED] });
        expect(await svc.compactSession(THREAD_ID)).toEqual({
            success: true, tokensRemoved: 600, messagesRemoved: 0, contextUsage: { currentTokens: 400 },
        });
    });

    it('reports tokensRemoved: 0 (never negative) when token usage is unavailable', async () => {
        const svc = fakeService({ compact: [COMPACTED] });
        expect(await svc.compactSession(THREAD_ID)).toEqual({ success: true, tokensRemoved: 0, messagesRemoved: 0 });
        svc.dispose();
    });

    it('settles on a forward-compatible context_compaction item/completed (no thread/compacted)', async () => {
        const svc = fakeService({
            resume: [usageFrame(800)],
            compact: [usageFrame(200), { method: 'item/completed', params: { threadId: THREAD_ID, item: { item_type: 'context_compaction', id: 'c1' } } }],
        });
        expect(await svc.compactSession(THREAD_ID)).toEqual({
            success: true, tokensRemoved: 600, messagesRemoved: 0, contextUsage: { currentTokens: 200 },
        });
        svc.dispose();
    });

    it('settles only on its own thread\'s contextCompaction item and uses current context, not cumulative usage', async () => {
        const item = (threadId?: string): Frame => ({ method: 'item/completed', params: {
            ...(threadId ? { threadId } : {}), turnId: 'turn-compact', item: { type: 'contextCompaction', id: 'compact-1' },
        } });
        const svc = fakeService({
            // v2 ThreadTokenUsage has cumulative `total` and context occupancy `last`.
            resume: [{ method: 'thread/tokenUsage/updated', params: {
                threadId: THREAD_ID, tokenUsage: { total: { totalTokens: 14_992_467 }, last: { totalTokens: 219_059 } },
            } }],
            compact: [
                { method: 'thread/tokenUsage/updated', params: {
                    threadId: THREAD_ID, tokenUsage: { total: { totalTokens: 15_214_425 }, last: { totalTokens: 26_379 } },
                } },
                item(undefined),
                item('other-thread'),
                { method: 'thread/compacted', params: { threadId: 'other-thread' } },
                item(THREAD_ID),
                usageFrame(1),
            ],
        });
        expect(await svc.compactSession(THREAD_ID)).toEqual({
            success: true, tokensRemoved: 192_680, messagesRemoved: 0, contextUsage: { currentTokens: 26_379 },
        });
        svc.dispose();
    });

    it('tracks the LAST tokenUsage frame as the post-compaction total across many frames', async () => {
        const svc = fakeService({
            resume: [usageFrame(5000)],
            compact: [usageFrame(4000), usageFrame(2500), usageFrame(900), COMPACTED],
        });
        expect(await svc.compactSession(THREAD_ID)).toEqual({
            success: true, tokensRemoved: 4100, messagesRemoved: 0, contextUsage: { currentTokens: 900 },
        });
        svc.dispose();
    });

    it('ignores tokenUsage frames belonging to another thread', async () => {
        const svc = fakeService({
            resume: [usageFrame(99_999, 'other-thread'), usageFrame(1000)],
            compact: [usageFrame(1, 'other-thread'), usageFrame(400), COMPACTED],
        });
        expect(await svc.compactSession(THREAD_ID)).toEqual({
            success: true, tokensRemoved: 600, messagesRemoved: 0, contextUsage: { currentTokens: 400 },
        });
        svc.dispose();
    });

    it('rejects with a thread-id-naming error when thread/resume fails (unknown thread)', async () => {
        const svc = fakeService();
        await expect(svc.compactSession('missing')).rejects.toThrow('Codex thread/resume failed for thread missing: thread not found');
        svc.dispose();
    });

    it('maps a -32601 method-not-found on compact/start to CompactUnsupportedError', async () => {
        const svc = fakeService({ mode: 'unsupported' });
        const err = await svc.compactSession(THREAD_ID).catch(e => e);
        expect(err).toBeInstanceOf(CompactUnsupportedError);
        expect(isCompactUnsupportedError(err)).toBe(true);
        expect(err.provider).toBe(CODEX_PROVIDER);
        svc.dispose();
    });

    it('rejects with the compact/start error message', async () => {
        const svc = fakeService({ mode: 'compact-error' });
        await expect(svc.compactSession(THREAD_ID)).rejects.toThrow('compaction failed');
        svc.dispose();
    });

    it('rejects with captured stderr + exit code when the app-server exits before completing', async () => {
        const svc = fakeService({ mode: 'exit' });
        await expect(svc.compactSession(THREAD_ID)).rejects.toThrow(
            'Codex app-server stdio exited before completing compaction (exit code 4): crashed while compacting',
        );
        svc.dispose();
    });

    it('rejects with the spawn error when codex cannot start', async () => {
        const svc = fakeService();
        vi.spyOn(svc as unknown as { resolveCodexSpawn(): unknown }, 'resolveCodexSpawn')
            .mockReturnValue({ command: 'coc-no-such-codex-binary', prefixArgs: [] });
        await expect(svc.compactSession(THREAD_ID)).rejects.toThrow(/coc-no-such-codex-binary/);
        svc.dispose();
    });

    it('ignores Sentinel customInstructions: sends { threadId } only and warns', async () => {
        initSDKLogger({ level: 'silent' });
        const warn = vi.spyOn(getSDKLogger(), 'warn').mockImplementation(() => {});
        const svc = fakeService({ compact: [COMPACTED] });
        await svc.compactSession(THREAD_ID, 'Preserve active goals, decisions and next actions.');
        expect(requests().find(([method]) => method === 'thread/compact/start')?.[1]).toEqual({ threadId: THREAD_ID });
        expect(warn).toHaveBeenCalledWith({ provider: CODEX_PROVIDER, sessionId: THREAD_ID },
            'Codex compaction ignores customInstructions (thread/compact/start accepts threadId only)');
        svc.dispose();
    });

    it('rejects when disposed', async () => {
        const svc = new CodexSDKService();
        svc.dispose();
        await expect(svc.compactSession(THREAD_ID)).rejects.toThrow(/disposed/);
    });

    it('rejects when the SDK is unavailable', async () => {
        const svc = new CodexSDKService();
        vi.spyOn(svc, 'isAvailable').mockResolvedValue({ available: false, error: 'Codex SDK not installed' });
        await expect(svc.compactSession(THREAD_ID)).rejects.toThrow(/Codex SDK not installed/);
        svc.dispose();
    });
});
