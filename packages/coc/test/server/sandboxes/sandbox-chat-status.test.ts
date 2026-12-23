import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { sandboxChats, withRunningProgress } from '../../../src/server/sandboxes/sandbox-service';

describe('sandbox chat lifecycle status', () => {
    it.each(['completed', 'failed', 'cancelled'] as const)('does not expose old pending questions after %s', status => {
        const chat = sandboxChats([{ id: 'chat', status, pendingAskUser: [{ id: 'old' }], startTime: new Date() } as AIProcess])[0];
        expect(chat.status).toBe(status);
        expect(chat.pendingAskUserCount).toBeUndefined();
    });

    it.each(['completed', 'failed'] as const)('keeps a posted question open after %s', status => {
        const chat = sandboxChats([{ id: 'chat', status, pendingAskUser: [{ id: 'old', batchId: 'b0' }, { id: 'posted', batchId: 'b1', detached: true }], startTime: new Date() } as unknown as AIProcess])[0];
        expect(chat.pendingAskUserCount).toBe(1);
        expect(chat.pendingAskUserBatchId).toBe('b1');
    });

    it('keeps a current running question', () => {
        const chat = sandboxChats([{ id: 'chat', status: 'running', pendingAskUser: [{ id: 'current' }], startTime: new Date() } as AIProcess])[0];
        expect(chat.pendingAskUserCount).toBe(1);
    });

    it('shows a pending restart resume only while the interrupted run is still failed', () => {
        const restartResume = { interruptedAt: '2026-12-14T01:00:01.000Z', firesAt: '2026-12-14T01:00:11.000Z', attempt: 1, wakeupId: 'restart-resume_a' };
        const failed = sandboxChats([{ id: 'chat', status: 'failed', metadata: { type: 'chat', restartResume }, startTime: new Date() } as AIProcess])[0];
        expect(failed.restartResumeAt).toBe('2026-12-14T01:00:11.000Z');
        const fired = sandboxChats([{ id: 'chat', status: 'failed', metadata: { type: 'chat', restartResume: { ...restartResume, fired: true } }, startTime: new Date() } as AIProcess])[0];
        expect(fired.restartResumeAt).toBeUndefined();
        const running = sandboxChats([{ id: 'chat', status: 'running', metadata: { type: 'chat', restartResume }, startTime: new Date() } as AIProcess])[0];
        expect(running.restartResumeAt).toBeUndefined();
    });

    it('shows a usage-limit wait only while failed with a known end', () => {
        const retry = { provider: 'codex', failedAt: '2026-12-14T01:00:00.000Z', firesAt: '2026-12-14T09:07:00.000Z', resetsAt: '2026-12-14T09:06:00.000Z', attempt: 1, wakeupId: 'w' };
        const waiting = sandboxChats([{ id: 'chat', status: 'failed', metadata: { type: 'chat', usageLimitRetry: retry }, startTime: new Date() } as AIProcess])[0];
        expect(waiting.usageLimitRetryAt).toBe(retry.firesAt);
        expect(waiting.usageLimitProvider).toBe('codex');
        const noEnd = sandboxChats([{ id: 'chat', status: 'failed', metadata: { type: 'chat', usageLimitRetry: { ...retry, resetsAt: undefined } }, startTime: new Date() } as AIProcess])[0];
        expect(noEnd.usageLimitRetryAt).toBeUndefined();
        const cancelled = sandboxChats([{ id: 'chat', status: 'failed', metadata: { type: 'chat' }, startTime: new Date() } as AIProcess])[0];
        expect(cancelled.usageLimitRetryAt).toBeUndefined();
    });

    describe('running progress', () => {
        const base = { processId: 'chat', status: 'running', activityAt: '2026-12-21T09:41:42.000Z' } as const;

        it('moves activity to the last output, rounded down to the minute', () => {
            const chat = withRunningProgress([{ ...base, lastOutputAt: '2026-12-21T10:25:59.900Z' }])[0];
            expect(chat.activityAt).toBe('2026-12-21T10:25:00.000Z');
        });

        it('never moves activity back', () => {
            expect(withRunningProgress([{ ...base, lastOutputAt: '2026-12-21T09:00:00.000Z' }])[0].activityAt).toBe(base.activityAt);
        });

        it('shows the live status until the chat has a reply', () => {
            expect(withRunningProgress([{ ...base, liveStatus: 'Running: npm test' }])[0].lastReplyPreview).toBe('Running: npm test');
            expect(withRunningProgress([{ ...base, liveStatus: 'Running: npm test', lastReplyPreview: 'Looking.' }])[0].lastReplyPreview).toBe('Looking.');
        });

        it('leaves a finished chat alone', () => {
            const done = { ...base, status: 'completed', lastOutputAt: '2026-12-21T10:25:59.900Z', liveStatus: 'x' } as const;
            expect(withRunningProgress([done])[0]).toEqual(done);
        });
    });

    describe('against a real store', () => {
        afterEach(() => { vi.useRealTimers(); });

        it('keeps activityAt within a minute of tool work and previews the live status', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            const start = new Date('2026-12-21T09:41:42.000Z');
            vi.setSystemTime(start);
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-'));
            const store = new SqliteProcessStore({ dbPath: path.join(dir, 'p.db') });
            try {
                await store.addProcess({
                    id: 'live', type: 'ai', promptPreview: 'p', fullPrompt: 'p', status: 'running', startTime: start,
                    metadata: { type: 'ai', workspaceId: 'ws', liveStatus: { text: 'Running: npm test', at: start.toISOString() } },
                } as AIProcess);
                const observe = async () => {
                    const { entries } = await store.getProcessSummaries({ workspaceId: 'ws' });
                    const entry = entries[0];
                    return withRunningProgress([{
                        processId: entry.id, status: entry.status, activityAt: entry.activityAt,
                        liveStatus: entry.liveStatus, lastOutputAt: entry.lastOutputAt, lastReplyPreview: entry.lastReplyPreview,
                    }])[0];
                };
                const lags: number[] = [];
                for (let minute = 1; minute <= 45; minute += 1) {
                    vi.setSystemTime(new Date(start.getTime() + minute * 60_000 + 20_000));
                    store.emitProcessEvent('live', { type: 'tool-start', toolCallId: `t${minute}`, toolName: 'bash' } as never);
                    const chat = await observe();
                    lags.push(Date.now() - Date.parse(chat.activityAt!));
                    expect(chat.lastReplyPreview).toBe('Running: npm test');
                    store.emitProcessEvent('live', { type: 'tool-complete', toolCallId: `t${minute}` } as never);
                }
                expect(Math.max(...lags)).toBeLessThan(60_000);
            } finally {
                store.close?.();
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    });
});
