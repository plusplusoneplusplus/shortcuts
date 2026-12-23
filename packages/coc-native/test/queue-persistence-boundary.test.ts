/**
 * The queue persistence wrapper over the Rust decisions
 * (`rust/core/src/store/queue_persistence.rs`). The full golden replay,
 * recorded from the pre-port TypeScript, runs through coc's glue in
 * `packages/coc/test/server/queue-persistence-golden.test.ts`; the Rust
 * side replays its restore scenarios in `rust/core/tests/queue_persistence.rs`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NativeDatabase, NativeQueuePersistence, NativeQueueStore, queueChangeKind } from '../src';

const SCHEMA = `
CREATE TABLE queue_tasks (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL DEFAULT '', folder_path TEXT, type TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal', status TEXT NOT NULL DEFAULT 'queued', created_at INTEGER NOT NULL,
  started_at INTEGER, completed_at INTEGER, display_name TEXT, process_id TEXT, error TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0, concurrency_mode TEXT, frozen INTEGER NOT NULL DEFAULT 0,
  frozen_until INTEGER, admitted INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'task',
  queue_position REAL, duration_hours REAL, scope TEXT, payload TEXT NOT NULL DEFAULT '{}',
  config TEXT NOT NULL DEFAULT '{}', result TEXT, bot_control TEXT);
CREATE TABLE queue_repo_state (
  repo_id TEXT PRIMARY KEY, is_paused INTEGER NOT NULL DEFAULT 0, pause_reason TEXT,
  queue_paused INTEGER NOT NULL DEFAULT 0, queue_paused_until INTEGER, autopilot_paused INTEGER NOT NULL DEFAULT 0,
  autopilot_paused_until INTEGER, task_delay_minutes INTEGER, autopilot_task_delay_minutes INTEGER, pr_gate TEXT);
CREATE TABLE processes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT);
CREATE TABLE conversation_turns (process_id TEXT NOT NULL, turn_index INTEGER NOT NULL, role TEXT NOT NULL);
`;

let db: NativeDatabase;

beforeEach(() => {
    db = new NativeDatabase(':memory:');
    db.exec(SCHEMA);
});

afterEach(() => db.close());

const task = (id: string, extra: Record<string, unknown> = {}) => ({
    id, type: 'custom', priority: 'normal', status: 'queued', createdAt: 1, payload: { b: 1, a: 2 }, config: {}, ...extra,
});

describe('NativeQueuePersistence', () => {
    it('maps event types to the manager state they persist', () => {
        expect(queueChangeKind('added')).toBe('items');
        expect(queueChangeKind('paused')).toBe('control');
        expect(queueChangeKind('repo-gate-updated')).toBe('gate');
        expect(queueChangeKind('drain-started')).toBe('repo');
        expect(queueChangeKind('task-delay-skipped')).toBe('none');
        expect(queueChangeKind('nope')).toBe('none');
    });

    it('persists change events with their items and remembers the repo path', () => {
        const persistence = new NativeQueuePersistence(db);
        const store = new NativeQueueStore(db);
        persistence.handleChange('ws', '/repo', { type: 'added', task: task('a') }, {
            hasManager: true,
            items: [task('a'), { kind: 'pause-marker', id: 'm', createdAt: 2 }],
        });
        expect(store.getQueueItems('ws').map(item => [item.id, item.repoId])).toEqual([['a', 'ws'], ['m', 'ws']]);
        expect(store.getQueueTasks('ws')[0].payload).toEqual({ b: 1, a: 2 });
        expect(Object.keys(store.getQueueTasks('ws')[0].payload)).toEqual(['b', 'a']);
        expect(db.prepare('SELECT * FROM queue_repo_paths').all()).toEqual([{ repo_id: 'ws', root_path: '/repo' }]);

        persistence.handleChange('ws', '/repo', { type: 'paused' }, {
            hasManager: true,
            control: { queuePaused: true, queuePausedUntil: 50, autopilotPaused: false, taskDelayMinutes: 5 },
        });
        persistence.handleChange('ws', '/repo', { type: 'repo-paused' }, { hasManager: true, repoPaused: true, pauseReason: { taskId: 'a' } });
        expect(store.getQueueRepoState('ws')).toMatchObject({ isPaused: true, pauseReason: { taskId: 'a' }, queuePaused: true, queuePausedUntil: 50, taskDelayMinutes: 5 });

        persistence.handleChange('ws', '/repo', { type: 'cleared' }, { hasManager: false });
        expect(store.getQueueItems('ws')).toEqual([]);
    });

    it('plans a restart: control state, groups, running tasks and cleanup', () => {
        const store = new NativeQueueStore(db);
        let persistence = new NativeQueuePersistence(db);
        persistence.repoPathChanged('ws', '/repo');
        store.setQueueControlState('ws', { queuePaused: true, queuePausedUntil: 10, autopilotPaused: true, autopilotTaskDelayMinutes: 3 });
        store.upsertQueueTask(task('q', { repoId: 'ws' }), 0);
        store.upsertQueueTask(task('r', { repoId: 'ws', status: 'running' }));
        store.upsertQueueTask(task('c', { repoId: 'ws', type: 'chat', status: 'running', payload: { kind: 'chat', workspaceId: 'ws' } }));
        store.upsertQueueTask(task('done', { repoId: 'ws', status: 'completed' }));
        store.upsertQueueTask(task('kept', { repoId: 'other', status: 'failed' }));

        persistence = new NativeQueuePersistence(db);
        expect(persistence.loadRepoPaths()).toEqual([{ repoId: 'ws', rootPath: '/repo' }]);
        const [plan] = persistence.repoControlPlans(100);
        expect(plan).toMatchObject({ repoId: 'ws', apply: true, queuePauseActive: false, autopilotPauseActive: true, autopilotTaskDelayMinutes: 3 });
        expect(plan.expiredFix).toEqual({ queuePaused: false, autopilotPaused: true, autopilotTaskDelayMinutes: 3 });

        const queued = persistence.queuedGroups<{ id: string }>();
        expect(queued).toEqual([{ repoId: 'ws', rootPath: '/repo', count: 1, items: [expect.objectContaining({ id: 'q' })] }]);
        const running = persistence.runningGroups<Record<string, unknown>>();
        expect(running[0].items.map(t => t.id)).toEqual(['r', 'c']);

        expect(persistence.planRunningRestore(running[0].items[0], 'ws', 'fail', undefined, 100)).toEqual({ action: 'need-retention' });
        expect(persistence.planRunningRestore(running[0].items[0], 'ws', 'fail', false, 100)).toEqual({ action: 'settled' });
        expect(persistence.planRunningRestore(running[0].items[1], 'ws', 'fail', undefined, 100)).toEqual({ action: 'need-retention' });
        expect(persistence.planRunningRestore(running[0].items[1], 'ws', 'fail', false, 100))
            .toEqual({ action: 'requeue', chat: true, processId: 'queue_c' });

        expect(persistence.terminalWorkspaces()).toEqual(['ws', 'other']);
        expect(persistence.cleanTerminalTasks(new Map([['ws', new Set<string>()]]))).toBe(1);
        expect(store.getQueueTasks(undefined, ['completed', 'failed']).map(t => t.id)).toEqual(['kept']);
    });
});
