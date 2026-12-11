import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase, SqliteTaskGroupStore } from '@plusplusoneplusplus/forge';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { TaskGroupService } from '../../src/server/task-groups/task-group-service';
import {
    syncDreamRunToTaskGroup,
    ralphSessionToTaskGroupStatus,
    syncRalphSessionToTaskGroup,
    toTaskGroupTitle,
} from '../../src/server/task-groups/feature-sync';
import {
    RalphSessionStore,
    registerRalphSessionChangeListener,
    unregisterRalphSessionChangeListener,
} from '../../src/server/ralph/ralph-session-store';
import { DreamStore } from '../../src/server/dreams/dream-store';
import { sharedTestDatabase } from '../helpers/test-database';

const WS = 'ws-sync';

function makeService(): { service: TaskGroupService; db: NativeDatabase } {
    const db = new Database(':memory:');
    initializeDatabase(db);
    return { service: new TaskGroupService(new SqliteTaskGroupStore(db)), db };
}

describe('task-group feature sync', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-tg-sync-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('toTaskGroupTitle collapses whitespace and truncates', () => {
        expect(toTaskGroupTitle('  hello\n  world ')).toBe('hello world');
        expect(toTaskGroupTitle('')).toBeUndefined();
        expect(toTaskGroupTitle(undefined)).toBeUndefined();
        const long = 'x'.repeat(200);
        expect(toTaskGroupTitle(long)!.length).toBeLessThanOrEqual(80);
    });

    it('keeps the registry in sync across the Ralph session lifecycle via the change listener', async () => {
        const { service, db } = makeService();
        registerRalphSessionChangeListener(tmpDir, record => syncRalphSessionToTaskGroup(service, record));
        try {
            const store = new RalphSessionStore({ dataDir: tmpDir });
            await store.initSession(WS, 'session-1', {
                originalGoal: 'Build the thing end to end',
                maxIterations: 5,
            });

            let group = service.getGroup(WS, 'session-1')!;
            expect(group).toMatchObject({
                type: 'ralph',
                status: 'running',
                title: 'Build the thing end to end',
                extra: { detailStatus: 'executing', maxIterations: 5 },
            });

            await store.updateSessionRecord(WS, 'session-1', rec => ({
                ...rec!,
                currentIteration: 1,
                iterations: [
                    {
                        iteration: 1,
                        loopIndex: 1,
                        taskId: 'task-iter-1',
                        processId: 'proc-iter-1',
                        startedAt: new Date().toISOString(),
                        status: 'running',
                    },
                ],
            }));

            group = service.getGroup(WS, 'session-1')!;
            expect(group.children).toContainEqual(
                expect.objectContaining({ role: 'iteration', itemKey: '1', taskId: 'task-iter-1', processId: 'proc-iter-1' }),
            );

            await store.updateSessionRecord(WS, 'session-1', rec => ({
                ...rec!,
                phase: 'complete',
                completedAt: new Date().toISOString(),
                terminalReason: 'RALPH_COMPLETE',
                finalChecks: [
                    {
                        checkIndex: 1,
                        loopIndex: 1,
                        sourceIteration: 1,
                        taskId: 'task-check-1',
                        processId: 'proc-check-1',
                        startedAt: new Date().toISOString(),
                        status: 'completed',
                        hasGaps: false,
                    },
                ],
            }));

            group = service.getGroup(WS, 'session-1')!;
            expect(group.status).toBe('completed');
            expect(group.completedAt).toBeDefined();
            expect(group.children).toContainEqual(
                expect.objectContaining({ role: 'final-check', itemKey: 'check-1', taskId: 'task-check-1' }),
            );
        } finally {
            unregisterRalphSessionChangeListener(tmpDir);
            db.close();
        }
    });

    it('records dream runs as hidden groups with analyzer/critic links', async () => {
        const { service, db } = makeService();
        const store = new DreamStore({
            dataDir: tmpDir,
            db: sharedTestDatabase(tmpDir),
            onRunChanged: run => syncDreamRunToTaskGroup(service, run),
        });

        const run = await store.createRun({ workspaceId: WS, trigger: 'manual' });

        let group = service.getGroup(WS, run.id)!;
        expect(group).toMatchObject({ type: 'dream', status: 'running', hidden: true });
        // Hidden groups are excluded from default listings.
        expect(service.listGroups(WS).map(entry => entry.groupId)).not.toContain(run.id);
        expect(service.listGroups(WS, { includeHidden: true }).map(entry => entry.groupId)).toContain(run.id);

        await store.completeRun(WS, run.id, {
            sourceRanges: [{ processId: 'proc-src', startTurnIndex: 0, endTurnIndex: 2 }],
            candidateCardIds: [],
            analyzerProcessId: 'proc-analyzer',
            criticProcessId: 'proc-critic',
        });

        group = service.getGroup(WS, run.id)!;
        expect(group.status).toBe('completed');
        expect(group.children).toEqual([
            expect.objectContaining({ role: 'analyzer', processId: 'proc-analyzer' }),
            expect.objectContaining({ role: 'critic', processId: 'proc-critic' }),
        ]);

        db.close();
    });
});

describe('ralphSessionToTaskGroupStatus', () => {
    const base = {
        sessionId: 's', workspaceId: WS, originalGoal: 'g', maxIterations: 5,
        currentIteration: 1, startedAt: '2026-09-29T00:00:00Z', iterations: [],
    };

    it('keeps a session awaiting input in the running state', () => {
        expect(ralphSessionToTaskGroupStatus({ ...base, phase: 'awaiting-input' })).toBe('running');
    });

    it('maps a user-stopped session to completed', () => {
        expect(ralphSessionToTaskGroupStatus({ ...base, phase: 'complete', terminalReason: 'USER_STOPPED' }))
            .toBe('completed');
    });
});
