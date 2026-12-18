/**
 * Thread reminders: "Remind me" stores remindAt on an open thread's mark;
 * the sweep clears due ones, marks the chat unread and reports the project.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import {
    createRepoGroup,
    readRepoGroup,
    updateRepoGroupThreads,
    clearDueThreadReminders,
} from '../../src/server/workspaces/repo-group-workspace';
import { sweepThreadReminders } from '../../src/server/workspaces/thread-reminders';
import { createResolveProjectThreadTool, createSetThreadReminderTool } from '../../src/server/llm-tools/thread-reminder-tool';

describe('thread reminders', () => {
    let tmpDir: string;
    let store: SqliteProcessStore;
    let groupId: string;
    const at = (iso: string) => () => new Date(iso);

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-thread-reminders-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        const rootPath = path.join(tmpDir, 'checkouts', 'a');
        fs.mkdirSync(rootPath, { recursive: true });
        await store.registerWorkspace({ id: 'ws-v2-aaa', name: 'A', rootPath });
        groupId = (await createRepoGroup(tmpDir, store, { name: 'Proj', members: ['ws-v2-aaa'] })).id;
    });

    afterEach(() => {
        store.close?.();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('stores a reminder on an open thread and drops it when the thread is resolved', async () => {
        await updateRepoGroupThreads(tmpDir, groupId, { mark: { threadId: 't1', resolved: false, remindAt: '2026-12-18T09:00:00.000Z' } }, at('2026-12-15T06:00:00Z'));
        expect(readRepoGroup(tmpDir, groupId)?.threadMarks?.t1).toEqual({ resolved: false, at: '2026-12-15T06:00:00.000Z', remindAt: '2026-12-18T09:00:00.000Z' });
        await updateRepoGroupThreads(tmpDir, groupId, { mark: { threadId: 't1', resolved: true, remindAt: '2026-12-18T09:00:00.000Z' } }, at('2026-12-15T07:00:00Z'));
        expect(readRepoGroup(tmpDir, groupId)?.threadMarks?.t1).toEqual({ resolved: true, at: '2026-12-15T07:00:00.000Z' });
    });

    it('cancels a reminder with a plain open mark', async () => {
        await updateRepoGroupThreads(tmpDir, groupId, { mark: { threadId: 't1', resolved: false, remindAt: '2026-12-18T09:00:00.000Z' } });
        await updateRepoGroupThreads(tmpDir, groupId, { mark: { threadId: 't1', resolved: false } });
        expect(readRepoGroup(tmpDir, groupId)?.threadMarks?.t1?.remindAt).toBeUndefined();
    });

    it('clears only due reminders and keeps the mark time', async () => {
        await updateRepoGroupThreads(tmpDir, groupId, { mark: { threadId: 'due', resolved: false, remindAt: '2026-12-16T00:00:00.000Z' } }, at('2026-12-15T06:00:00Z'));
        await updateRepoGroupThreads(tmpDir, groupId, { mark: { threadId: 'later', resolved: false, remindAt: '2026-12-20T00:00:00.000Z' } }, at('2026-12-15T06:00:00Z'));
        expect(await clearDueThreadReminders(tmpDir, groupId, new Date('2026-12-16T00:00:01Z'))).toEqual(['due']);
        const marks = readRepoGroup(tmpDir, groupId)?.threadMarks;
        expect(marks?.due).toEqual({ resolved: false, at: '2026-12-15T06:00:00.000Z' });
        expect(marks?.later?.remindAt).toBe('2026-12-20T00:00:00.000Z');
        expect(await clearDueThreadReminders(tmpDir, groupId, new Date('2026-12-16T00:00:02Z'))).toEqual([]);
    });

    it('sweeps every project, marks local chats unread and reports each project once', async () => {
        await updateRepoGroupThreads(tmpDir, groupId, { mark: { threadId: 'queue_1', resolved: false, remindAt: '2026-12-16T00:00:00.000Z' } });
        await updateRepoGroupThreads(tmpDir, groupId, { mark: { threadId: 'sandbox:abc', resolved: false, remindAt: '2026-12-16T00:00:00.000Z' } });
        const markUnseen = vi.fn();
        const onDue = vi.fn();
        const result = await sweepThreadReminders({
            dataDir: tmpDir,
            store: { getWorkspaces: () => store.getWorkspaces(), markUnseen },
            onDue,
            now: () => new Date('2026-12-17T00:00:00Z'),
        });
        expect(result).toEqual({ [groupId]: ['queue_1', 'sandbox:abc'] });
        expect(markUnseen).toHaveBeenCalledTimes(1);
        expect(markUnseen).toHaveBeenCalledWith('queue_1');
        expect(onDue).toHaveBeenCalledWith(groupId, ['queue_1', 'sandbox:abc']);
    });

    describe('set_thread_reminder tool', () => {
        const call = (args: Record<string, unknown>) => {
            const tool = createSetThreadReminderTool({ dataDir: tmpDir, projectId: groupId, now: () => new Date('2026-12-15T06:00:00Z') });
            return (tool.handler as (a: unknown, i: unknown) => Promise<unknown>)(args, {});
        };

        it('sets a reminder N days out and cancels with 0', async () => {
            expect(await call({ thread_id: 'queue_1', days: 7 })).toEqual({ threadId: 'queue_1', remindAt: '2026-12-22T06:00:00.000Z' });
            expect(readRepoGroup(tmpDir, groupId)?.threadMarks?.queue_1?.remindAt).toBe('2026-12-22T06:00:00.000Z');
            expect(await call({ thread_id: 'queue_1', days: 0 })).toEqual({ threadId: 'queue_1', cancelled: true });
            expect(readRepoGroup(tmpDir, groupId)?.threadMarks?.queue_1?.remindAt).toBeUndefined();
        });

        it('refuses bad input and resolved threads', async () => {
            expect(await call({ thread_id: '', days: 1 })).toEqual({ error: 'thread_id is required.' });
            expect(await call({ thread_id: 'x', days: 31 })).toEqual({ error: 'days must be 0 to 30.' });
            await updateRepoGroupThreads(tmpDir, groupId, { mark: { threadId: 'done', resolved: true } });
            expect(await call({ thread_id: 'done', days: 2 })).toEqual({ error: 'That thread is resolved; reopen it before setting a reminder.' });
        });
    });

    describe('set_thread_resolved (orchestrator)', () => {
        const call = (args: unknown) => {
            const tool = createResolveProjectThreadTool({
                dataDir: tmpDir, projectId: groupId, now: () => new Date('2026-12-15T06:00:00Z'),
                sandboxThreads: async () => [{ id: 'link1', processId: 'remote_proc' }],
            });
            return (tool.handler as (a: unknown, i: unknown) => Promise<unknown>)(args, {});
        };

        it('resolves and reopens local chats by id and sandbox threads by link or process id', async () => {
            expect(await call({ thread_id: 'queue_1' })).toEqual({ threadId: 'queue_1', resolved: true });
            expect(await call({ thread_id: 'remote_proc' })).toEqual({ threadId: 'remote_proc', resolved: true });
            const marks = readRepoGroup(tmpDir, groupId)?.threadMarks;
            expect(marks?.queue_1).toEqual({ resolved: true, at: '2026-12-15T06:00:00.000Z' });
            expect(marks?.['sandbox:link1']).toEqual({ resolved: true, at: '2026-12-15T06:00:00.000Z' });
            await call({ thread_id: 'link1', resolved: false });
            expect(readRepoGroup(tmpDir, groupId)?.threadMarks?.['sandbox:link1']?.resolved).toBe(false);
            expect(await call({ thread_id: ' ' })).toEqual({ error: 'thread_id is required.' });
        });
    });
});
