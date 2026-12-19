/**
 * Covers: incremental change handling (no debounce), restore with restart
 * policies, pause state persistence, repo path tracking, dispose/cleanup,
 * and integration with createQueueInfrastructure.
 *
 * Uses real RepoQueueRegistry and TaskQueueManager with an in-memory
 * native SQLite database, plus a file-backed restart case.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import {
    RepoQueueRegistry,
    TaskQueueManager,
    SqliteQueueStore,
    SqliteProcessStore,
    initializeDatabase,
} from '@plusplusoneplusplus/forge';
import type { QueuedTask, QueueChangeEvent } from '@plusplusoneplusplus/forge';

// SDK mock — needed because MultiRepoQueueRouter → CLITaskExecutor → getCopilotSDKService
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore } from '../helpers/mock-process-store';

const sdkMocks = createMockSDKService();

vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});

import { MultiRepoQueueRouter } from '../../src/server/queue/multi-repo-queue-router';
import { SqliteQueuePersistence } from '../../src/server/queue/sqlite-queue-persistence';
import { createBotControlMetadata } from '../../src/server/messaging/bot-control-metadata';

// ============================================================================
// Helpers
// ============================================================================

let db: Database;
let dbClosed = false;
let store: SqliteQueueStore;
let registry: RepoQueueRegistry;
let bridge: MultiRepoQueueRouter;
let persistence: SqliteQueuePersistence;
const tempDirs: string[] = [];

function createBridgeAndDb() {
    db = new Database(':memory:');
    dbClosed = false;
    initializeDatabase(db);
    store = new SqliteQueueStore(db);

    registry = new RepoQueueRegistry({
        maxQueueSize: 0,
        keepHistory: true,
        maxHistorySize: 100,
    });
    const mockStore = createMockProcessStore();
    bridge = new MultiRepoQueueRouter(registry, mockStore, { autoStart: false });
    return { db, store, registry, bridge };
}

/** Create a minimal queued task. */
function makeTask(id: string, opts: Partial<QueuedTask> = {}): QueuedTask {
    return {
        id,
        type: 'custom',
        priority: 'normal',
        status: 'queued',
        createdAt: Date.now(),
        payload: {},
        config: {},
        ...opts,
    };
}

/** Derive a filesystem-safe repo ID (mirrors test convention). */
function repoId(rootPath: string): string {
    return rootPath.replace(/^\/+/, '').replace(/\//g, '-');
}

beforeEach(() => {
    createBridgeAndDb();
});

function closeDb() {
    if (!dbClosed) {
        db.close();
        dbClosed = true;
    }
}

afterEach(() => {
    persistence?.dispose();
    closeDb();
    for (const tempDir of tempDirs.splice(0)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

// ============================================================================
// Constructor & Subscription
// ============================================================================

describe('SqliteQueuePersistence', () => {
    it('persists a rebound sandbox root without losing its queue, pending work or pause state', () => {
        persistence = new SqliteQueuePersistence(bridge, db);
        const workspaceId = 'sandbox-stable';
        const previous = path.resolve('previous', 'stable');
        const next = path.resolve('restored', 'stable');
        bridge.registerRepoId(workspaceId, previous);
        const ownerBridge = bridge.getOrCreateBridge(previous);
        const queue = registry.getQueueForRepo(previous);
        queue.pause();
        const taskId = queue.enqueue({ type: 'chat', priority: 'normal',
            payload: { kind: 'chat', workspaceId, workingDirectory: previous, prompt: 'Pending' }, config: {}, repoId: workspaceId });
        bridge.registerRepoId(workspaceId, next);
        expect(bridge.getBridgeByRepoId(workspaceId)).toBe(ownerBridge);
        expect(registry.getQueueForRepo(next)).toBe(queue);
        expect(queue.getTask(taskId)?.status).toBe('queued');
        expect(queue.isPaused()).toBe(true);
        queue.resume();
        expect(db.prepare('SELECT root_path FROM queue_repo_paths WHERE repo_id = ?').get(workspaceId)).toEqual({ root_path: next });
        expect(store.getQueueTasks(workspaceId).map(task => task.id)).toContain(taskId);
        expect(registry.getAllQueues().size).toBe(1);
    });

    describe('constructor', () => {
        it('creates the queue_repo_paths table', () => {
            persistence = new SqliteQueuePersistence(bridge, db);
            const tables = db.prepare(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='queue_repo_paths'"
            ).all();
            expect(tables).toHaveLength(1);
        });

        it('subscribes to bridge queueChange events', () => {
            persistence = new SqliteQueuePersistence(bridge, db);
            const rootPath = '/repo/alpha';
            const id = repoId(rootPath);
            bridge.registerRepoId(id, rootPath);
            bridge.getOrCreateBridge(rootPath);
            const qm = registry.getQueueForRepo(rootPath)!;

            // Enqueue a task — should trigger persistence via bridge event
            qm.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: id });
            const tasks = store.getQueueTasks(id);
            expect(tasks).toHaveLength(1);
        });
    });

    // ========================================================================
    // handleChange — incremental writes (no debounce)
    // ========================================================================

    describe('handleChange', () => {
        let rootPath: string;
        let rId: string;
        let qm: TaskQueueManager;

        beforeEach(() => {
            rootPath = '/repo/change-test';
            rId = repoId(rootPath);
            persistence = new SqliteQueuePersistence(bridge, db);
            bridge.registerRepoId(rId, rootPath);
            bridge.getOrCreateBridge(rootPath);
            qm = registry.getQueueForRepo(rootPath)!;
        });

        it('persists added tasks immediately (no debounce)', () => {
            const taskId = qm.enqueue({
                type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
            });
            const rows = store.getQueueTasks(rId);
            expect(rows).toHaveLength(1);
            expect(rows[0].id).toBe(taskId);
        });

        it('rolls back all admission writes when persisting queue order fails, then permits retry', () => {
            const botControl = createBotControlMetadata('teams');
            qm.enqueue({
                id: 'existing', type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
            });
            const before = store.getQueueTasks(rId);
            const taskAdded = vi.fn();
            qm.on('taskAdded', taskAdded);
            // The initial upsert succeeds; rewriting the same row's position fails.
            db.exec(`
                CREATE TRIGGER reject_queue_order BEFORE INSERT ON queue_tasks
                WHEN NEW.id = 'rejected' AND EXISTS (SELECT 1 FROM queue_tasks WHERE id = NEW.id)
                BEGIN SELECT RAISE(ABORT, 'queue order failed'); END;
            `);
            expect(() => qm.enqueue({
                id: 'rejected', type: 'custom', priority: 'high', payload: {}, repoId: rId, botControl,
                config: { prGate: { chainId: 'chain-a', autoMerge: true } },
            })).toThrow('queue order failed');
            expect(qm.getTask('rejected')).toBeUndefined();
            expect(qm.getRepoGate(rId)).toBeUndefined();
            expect(store.getQueueTasks(rId)).toEqual(before);
            expect(store.getQueueRepoState(rId)?.prGate).toBeUndefined();
            expect(taskAdded).not.toHaveBeenCalled();
            db.exec('DROP TRIGGER reject_queue_order');
            qm.enqueue({
                id: 'rejected', type: 'custom', priority: 'high', payload: {}, config: {}, repoId: rId, botControl,
            });
            expect(store.getQueueTasks(rId).map(task => task.id)).toEqual(['rejected', 'existing']);
            expect(store.getQueueTasks(rId)[0].botControl).toEqual(botControl);
            expect(store.getQueueTasks(rId)[1]).not.toHaveProperty('botControl');
            expect(taskAdded).toHaveBeenCalledTimes(1);
        });

        it('cleans durable admission when a later observer rejects it', () => {
            const taskAdded = vi.fn();
            qm.on('taskAdded', taskAdded);
            const reject = (event: QueueChangeEvent) => {
                if (event.type === 'added') throw new Error('observer failed');
            };
            bridge.on('queueChange', reject);
            expect(() => qm.enqueue({
                id: 'observer-rejected', type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
            })).toThrow('observer failed');
            expect(store.getQueueTasks(rId)).toEqual([]);
            expect(qm.getQueued()).toEqual([]);
            expect(taskAdded).not.toHaveBeenCalled();
            bridge.off('queueChange', reject);
            persistence.dispose();
            const restoredRegistry = new RepoQueueRegistry();
            const restoredBridge = new MultiRepoQueueRouter(restoredRegistry, createMockProcessStore(), { autoStart: false });
            persistence = new SqliteQueuePersistence(restoredBridge, db);
            persistence.restore();
            expect(restoredRegistry.getQueueForRepo(rootPath)!.getQueued()).toEqual([]);
            restoredBridge.dispose();
        });

        it('does not cache a failed repo mapping write and surfaces failed compensation', () => {
            db.exec(`
                CREATE TRIGGER reject_repo_mapping BEFORE INSERT ON queue_repo_paths
                BEGIN SELECT RAISE(ABORT, 'repo mapping failed'); END;
            `);
            let thrown: unknown;
            try {
                qm.enqueue({
                    id: 'mapping-rejected', type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
                });
            } catch (error) {
                thrown = error;
            }
            expect(thrown).toMatchObject({
                errors: [
                    expect.objectContaining({ message: expect.stringContaining('repo mapping failed') }),
                    expect.objectContaining({ message: expect.stringContaining('repo mapping failed') }),
                ],
            });
            expect(qm.getQueued()).toEqual([]);
            expect(store.getQueueTasks(rId)).toEqual([]);
            expect(db.prepare('SELECT * FROM queue_repo_paths').all()).toEqual([]);
            db.exec('DROP TRIGGER reject_repo_mapping');
            qm.enqueue({
                id: 'mapping-rejected', type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
            });
            expect(db.prepare('SELECT repo_id FROM queue_repo_paths').all()).toEqual([{ repo_id: rId }]);
            expect(store.getQueueTasks(rId)).toHaveLength(1);
        });

        it('two rapid adds produce two immediate writes', () => {
            qm.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId });
            qm.enqueue({ type: 'custom', priority: 'low', payload: {}, config: {}, repoId: rId });
            const rows = store.getQueueTasks(rId);
            expect(rows).toHaveLength(2);
        });

        it('handles removed event', () => {
            const taskId = qm.enqueue({
                type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
            });
            expect(store.getQueueTasks(rId)).toHaveLength(1);
            qm.removeTask(taskId);
            expect(store.getQueueTasks(rId)).toHaveLength(0);
        });

        it('handles updated event', () => {
            const taskId = qm.enqueue({
                type: 'custom', priority: 'normal', payload: {}, config: {},
                displayName: 'original', repoId: rId,
            });
            qm.updateTask(taskId, { displayName: 'updated' });
            const rows = store.getQueueTasks(rId);
            expect(rows[0].displayName).toBe('updated');
        });

        it('handles cleared event', () => {
            qm.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId });
            qm.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId });
            expect(store.getQueueTasks(rId)).toHaveLength(2);
            qm.clear();
            expect(store.getQueueTasks(rId)).toHaveLength(0);
        });

        it('handles frozen event', () => {
            const taskId = qm.enqueue({
                type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
            });
            qm.freezeTask(taskId);
            const rows = store.getQueueTasks(rId);
            expect(rows[0].frozen).toBe(true);
        });

        it('handles unfrozen event', () => {
            const taskId = qm.enqueue({
                type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
            });
            qm.freezeTask(taskId);
            qm.unfreezeTask(taskId);
            const rows = store.getQueueTasks(rId);
            expect(rows[0].frozen).toBeFalsy();
        });

        it('handles admitted event', () => {
            const taskId = qm.enqueue({
                type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
            });
            qm.admitTask(taskId);
            const rows = store.getQueueTasks(rId);
            expect(rows[0].admitted).toBe(true);
        });

        it('handles repo-paused event', () => {
            qm.pauseRepo(rId, { taskId: 't1', displayName: 'fail', failedAt: '2024-01-01' });
            const state = store.getQueueRepoState(rId);
            expect(state).toBeDefined();
            expect(state!.isPaused).toBe(true);
            expect(state!.pauseReason).toEqual({ taskId: 't1', displayName: 'fail', failedAt: '2024-01-01' });
        });

        it('handles repo-resumed event', () => {
            qm.pauseRepo(rId);
            qm.resumeRepo(rId);
            const state = store.getQueueRepoState(rId);
            expect(state).toBeDefined();
            expect(state!.isPaused).toBe(false);
        });

        it('persists repo gate activation and release immediately', () => {
            const implementTaskId = qm.enqueue({
                type: 'autopilot',
                priority: 'normal',
                payload: {},
                config: { prGate: { autoMerge: true, chainId: 'chain-1' } },
                repoId: rId,
            });
            qm.recordRepoGateBaseline(rId, 'chain-1', implementTaskId, 'a'.repeat(40));
            qm.recordRepoGateCompletion(rId, 'chain-1', implementTaskId, {
                endSha: 'b'.repeat(40),
                commitShas: ['b'.repeat(40)],
                outcome: 'commits-recorded',
            });
            expect(store.getQueueRepoState(rId)?.prGate).toEqual({
                chainId: 'chain-1',
                implementTaskId,
                baselineSha: 'a'.repeat(40),
                endSha: 'b'.repeat(40),
                commitShas: ['b'.repeat(40)],
                outcome: 'commits-recorded',
            });

            qm.releaseRepoGate(rId, 'chain-1');
            expect(store.getQueueRepoState(rId)?.prGate).toBeUndefined();
        });

        it('persists queue and autopilot timed pause state', () => {
            const queueUntil = Date.now() + 60_000;
            const autopilotUntil = Date.now() + 120_000;

            qm.pause(queueUntil);
            qm.pauseAutopilot(autopilotUntil);

            const state = store.getQueueRepoState(rId);
            expect(state).toBeDefined();
            expect(state!.queuePaused).toBe(true);
            expect(state!.queuePausedUntil).toBe(queueUntil);
            expect(state!.autopilotPaused).toBe(true);
            expect(state!.autopilotPausedUntil).toBe(autopilotUntil);
        });

        it('persists task-delay changes and keeps the setting when a wait is skipped', () => {
            qm.setTaskDelayMinutes('all', 5);
            qm.setTaskDelayMinutes('autopilot', 30);

            expect(store.getQueueRepoState(rId)).toMatchObject({
                taskDelayMinutes: 5,
                autopilotTaskDelayMinutes: 30,
            });

            const taskId = qm.enqueue({
                type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
            });
            const task = qm.markStarted(taskId)!;
            qm.markCompleted(task.id, { ok: true });
            qm.enqueue({
                type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId,
            });
            expect(qm.getStats().taskDelayUntil).toBeDefined();

            qm.skipTaskDelay('all');

            expect(qm.getStats().taskDelayUntil).toBeUndefined();
            expect(store.getQueueRepoState(rId)?.taskDelayMinutes).toBe(5);
        });

        it('handles reordered event — upserts all queued tasks', () => {
            const id1 = qm.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId });
            const id2 = qm.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId });
            qm.moveToTop(id2);
            const rows = store.getQueueTasks(rId);
            expect(rows).toHaveLength(2);
            // Both tasks should still be present after reorder
            const ids = rows.map(r => r.id).sort();
            expect(ids).toEqual([id1, id2].sort());
        });

        it('tracks repo path mapping in queue_repo_paths table', () => {
            qm.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId });
            const row = db.prepare('SELECT * FROM queue_repo_paths WHERE repo_id = ?').get(rId) as any;
            expect(row).toBeDefined();
            // root_path should be the resolved version of rootPath
            expect(row.root_path).toBeTruthy();
        });
    });

    // ========================================================================
    // restore()
    // ========================================================================

    describe('restore', () => {
        it.each(['queued', 'running'] as const)('preserves Auto provenance on %s tasks in their exact workspace', status => {
            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue' });
            for (const workspace of ['alpha', 'beta']) {
                const rootPath = path.resolve('test-repos', workspace);
                db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)')
                    .run(workspace, rootPath);
                store.upsertQueueTask(makeTask(`auto-${workspace}`, {
                    type: 'chat', repoId: workspace, status,
                    payload: {
                        kind: 'chat', mode: 'ralph', prompt: 'Continue.', workspaceId: workspace,
                        context: { autoProviderRouting: { requested: true }, ralph: { sessionId: `session-${workspace}` } },
                    },
                }));
            }
            persistence.restore();
            for (const workspace of ['alpha', 'beta']) {
                const tasks = registry.getQueueForRepo(path.resolve('test-repos', workspace)).getQueued();
                expect(tasks).toHaveLength(1);
                expect(tasks[0].repoId).toBe(workspace);
                expect(tasks[0].payload.context).toEqual({
                    autoProviderRouting: { requested: true }, ralph: { sessionId: `session-${workspace}` },
                });
            }
        });

        it('restores queued tasks from SQLite', () => {
            const rootPath = '/repo/restore-queued';
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);

            // Create persistence first (creates queue_repo_paths table), then seed
            persistence = new SqliteQueuePersistence(bridge, db);

            store.upsertQueueTask(makeTask('t1', { repoId: rId, status: 'queued' }));
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            const qm = registry.getQueueForRepo(rootPath);
            expect(qm).toBeDefined();
            expect(qm!.getQueued()).toHaveLength(1);
        });

        it('restores multiple repos', () => {
            persistence = new SqliteQueuePersistence(bridge, db);

            const roots = ['/repo/a', '/repo/b'];
            for (const root of roots) {
                const rid = repoId(root);
                bridge.registerRepoId(rid, root);
                store.upsertQueueTask(makeTask(`task-${rid}`, { repoId: rid, status: 'queued' }));
                db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rid, root);
            }

            persistence.restore();

            for (const root of roots) {
                const qm = registry.getQueueForRepo(root);
                expect(qm).toBeDefined();
                expect(qm!.getQueued()).toHaveLength(1);
            }
        });

        it('restores paused repo state', () => {
            const rootPath = '/repo/paused';
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);

            persistence = new SqliteQueuePersistence(bridge, db);

            store.setQueueRepoState(rId, true, { taskId: 'x', displayName: 'failed', failedAt: '2024-01-01' });
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            const qm = registry.getQueueForRepo(rootPath);
            expect(qm).toBeDefined();
            expect(qm!.isRepoPaused(rId)).toBe(true);
            expect(qm!.getPauseReason(rId)).toEqual({ taskId: 'x', displayName: 'failed', failedAt: '2024-01-01' });
        });

        it('restores queue and autopilot timed pause state', () => {
            const rootPath = '/repo/timed-pause';
            const rId = repoId(rootPath);
            const queueUntil = Date.now() + 60_000;
            const autopilotUntil = Date.now() + 120_000;
            bridge.registerRepoId(rId, rootPath);

            persistence = new SqliteQueuePersistence(bridge, db);
            store.setQueueControlState(rId, {
                queuePaused: true,
                queuePausedUntil: queueUntil,
                autopilotPaused: true,
                autopilotPausedUntil: autopilotUntil,
            });
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            const qm = registry.getQueueForRepo(rootPath);
            expect(qm.getStats().isPaused).toBe(true);
            expect(qm.getStats().pausedUntil).toBe(queueUntil);
            expect(qm.getStats().isAutopilotPaused).toBe(true);
            expect(qm.getStats().autopilotPausedUntil).toBe(autopilotUntil);
        });

        it('restores per-repo task delays from the same SQLite file without active deadlines', () => {
            persistence?.dispose();
            closeDb();

            const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-queue-delay-'));
            tempDirs.push(tempDir);
            const dbPath = path.join(tempDir, 'processes.db');

            db = new Database(dbPath);
            dbClosed = false;
            initializeDatabase(db);
            store = new SqliteQueueStore(db);
            registry = new RepoQueueRegistry({ maxQueueSize: 0, keepHistory: true, maxHistorySize: 100 });
            bridge = new MultiRepoQueueRouter(registry, createMockProcessStore(), { autoStart: false });
            persistence = new SqliteQueuePersistence(bridge, db);

            const configs = [
                { rootPath: '/repo/task-delay-a', all: 15, autopilot: 60 },
                { rootPath: '/repo/task-delay-b', all: 5, autopilot: 30 },
            ];
            for (const config of configs) {
                bridge.registerRepoId(repoId(config.rootPath), config.rootPath);
                bridge.getOrCreateBridge(config.rootPath);
                const manager = registry.getQueueForRepo(config.rootPath);
                manager.setTaskDelayMinutes('all', config.all);
                manager.setTaskDelayMinutes('autopilot', config.autopilot);
            }

            persistence.dispose();
            closeDb();

            db = new Database(dbPath);
            dbClosed = false;
            initializeDatabase(db);
            store = new SqliteQueueStore(db);
            registry = new RepoQueueRegistry({ maxQueueSize: 0, keepHistory: true, maxHistorySize: 100 });
            bridge = new MultiRepoQueueRouter(registry, createMockProcessStore(), { autoStart: false });
            persistence = new SqliteQueuePersistence(bridge, db);
            persistence.restore();

            for (const config of configs) {
                const restoredStats = registry.getQueueForRepo(config.rootPath).getStats();
                expect(restoredStats.taskDelayMinutes).toBe(config.all);
                expect(restoredStats.autopilotTaskDelayMinutes).toBe(config.autopilot);
                expect(restoredStats.taskDelayUntil).toBeUndefined();
                expect(restoredStats.autopilotTaskDelayUntil).toBeUndefined();
            }
        });

        it('persists boundary insertion and successor rewiring in one transaction', () => {
            const rootPath = path.join(os.tmpdir(), 'compact-boundary');
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);
            bridge.getOrCreateBridge(rootPath);
            persistence = new SqliteQueuePersistence(bridge, db);
            const manager = registry.getQueueForRepo(rootPath)!;
            const input = (id: string) => ({ id, processId: 'conversation', type: 'chat', priority: 'normal' as const,
                payload: { kind: 'chat', workspaceId: rId, processId: 'conversation' }, config: {} });
            manager.enqueue(input('active')); manager.markStarted('active');
            manager.enqueue(input('user')); manager.enqueue(input('review'));
            manager.enqueue({ ...input('compact'), payload: { kind: 'compact', workspaceId: rId } },
                { beforeQueuedProcessTasks: true });
            const persisted = store.getQueueTasks();
            expect(persisted.find(task => task.id === 'user')!.config.processPredecessorId).toBe('compact');
            expect(persisted.find(task => task.id === 'compact')!.config.processPredecessorId).toBe('active');
            expect(persisted.find(task => task.id === 'review')!.config.processPredecessorId).toBe('user');
            // A new owner restores exactly the admitted dependency graph.
            persistence.dispose(); bridge.dispose();
            registry = new RepoQueueRegistry({ keepHistory: true });
            bridge = new MultiRepoQueueRouter(registry, createMockProcessStore(), { autoStart: false });
            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue' });
            persistence.restore();
            const restored = registry.getQueueForRepo(rootPath)!;
            expect(restored.peek()!.id).toBe('active');
            restored.markStarted('active'); restored.markCompleted('active');
            expect(restored.peek()!.id).toBe('compact');
            restored.markStarted('compact'); restored.markFailed('compact', 'provider failed');
            expect(restored.peek()!.id).toBe('user');
        });

        it('restores queued compaction dependencies without cycling through a restarted earlier turn', () => {
            const rootPath = path.join(os.tmpdir(), 'compact-recovery');
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);
            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue' });
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);
            const processId = 'conversation';
            store.upsertQueueTask(makeTask('earlier', { repoId: rId, processId, status: 'running', type: 'chat',
                payload: { kind: 'chat', processId, prompt: 'earlier', workspaceId: rId } }));
            store.upsertQueueTask(makeTask('compact', { repoId: rId, processId, type: 'chat',
                payload: { kind: 'compact', processId, workspaceId: rId, customInstructions: 'keep original' },
                config: { processPredecessorId: 'earlier', retryOnFailure: false } }));
            store.upsertQueueTask(makeTask('later', { repoId: rId, processId, type: 'chat',
                payload: { kind: 'chat', processId, prompt: 'later', workspaceId: rId }, config: { processPredecessorId: 'compact' } }));
            persistence.restore();
            const manager = registry.getQueueForRepo(rootPath)!;
            expect(manager.getTask('earlier')!.config.processPredecessorId).toBeUndefined();
            expect(manager.peek()!.id).toBe('earlier');
            manager.markStarted('earlier'); manager.markCompleted('earlier');
            expect(manager.peek()!.id).toBe('compact');
            expect(manager.getTask('compact')!.payload.customInstructions).toBe('keep original');
            manager.markStarted('compact'); manager.markFailed('compact', 'failed');
            expect(manager.peek()!.id).toBe('later');
        });

        it('settles interrupted compaction despite requeue policy and releases later turns', () => {
            const rootPath = path.join(os.tmpdir(), 'compact-interrupted');
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);
            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue' });
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);
            const metadata = { type: 'chat', workspaceId: rId, compaction: {
                state: 'running', taskId: 'compact', priorStatus: 'completed', startedAt: new Date().toISOString(),
            } };
            db.prepare('INSERT INTO processes (id, workspace_id, status, start_time, metadata) VALUES (?, ?, ?, ?, ?)')
                .run('conversation', rId, 'running', new Date().toISOString(), JSON.stringify(metadata));
            store.upsertQueueTask(makeTask('compact', { repoId: rId, processId: 'conversation', status: 'running', type: 'chat',
                payload: { kind: 'compact', processId: 'conversation', workspaceId: rId } }));
            store.upsertQueueTask(makeTask('later', { repoId: rId, processId: 'conversation', config: { processPredecessorId: 'compact' } }));
            persistence.restore();
            const manager = registry.getQueueForRepo(rootPath)!;
            expect(manager.getTask('compact')).toBeUndefined();
            expect(manager.peek()!.id).toBe('later');
            const row = db.prepare('SELECT status, metadata FROM processes WHERE id = ?').get('conversation') as any;
            expect(row.status).toBe('completed');
            expect(JSON.parse(row.metadata).compaction).toMatchObject({ state: 'failed', error: 'Compaction interrupted by server restart' });
        });

        it('with running tasks + fail policy — removes from DB', () => {
            const rootPath = '/repo/fail-policy';
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);

            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'fail' });

            store.upsertQueueTask(makeTask('run1', { repoId: rId, status: 'running', startedAt: Date.now() }));
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            const qm = registry.getQueueForRepo(rootPath)!;
            expect(qm.getQueued()).toHaveLength(0);
            // History is no longer restored into in-memory — served from process store
            expect(qm.getHistory()).toHaveLength(0);

            // Task should be removed from SQLite
            expect(store.getQueueTasks(rId, ['running'])).toHaveLength(0);
        });

        it('with running tasks + requeue policy — re-enqueues at high priority', () => {
            const rootPath = '/repo/requeue-policy';
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);

            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue' });

            store.upsertQueueTask(makeTask('run1', { repoId: rId, status: 'running', startedAt: Date.now() }));
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            const qm = registry.getQueueForRepo(rootPath)!;
            expect(qm.getQueued()).toHaveLength(1);
            expect(qm.getQueued()[0].priority).toBe('high');

            // Task should be updated in SQLite to queued
            const dbTasks = store.getQueueTasks(rId, ['queued']);
            expect(dbTasks).toHaveLength(1);
            expect(dbTasks[0].priority).toBe('high');
        });

        it('with running tasks + requeue-if-retriable — requeues when retries remain', () => {
            const rootPath = '/repo/retriable';
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);

            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue-if-retriable' });

            store.upsertQueueTask(makeTask('run1', {
                repoId: rId, status: 'running', startedAt: Date.now(),
                retryCount: 0, config: { retryAttempts: 3 },
            }));
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            const qm = registry.getQueueForRepo(rootPath)!;
            expect(qm.getQueued()).toHaveLength(1);
            expect(qm.getQueued()[0].priority).toBe('high');
        });

        it('with running tasks + requeue-if-retriable — removes when no retries remain', () => {
            const rootPath = '/repo/no-retries';
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);

            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue-if-retriable' });

            store.upsertQueueTask(makeTask('run1', {
                repoId: rId, status: 'running', startedAt: Date.now(),
                retryCount: 3, config: { retryAttempts: 3 },
            }));
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            const qm = registry.getQueueForRepo(rootPath)!;
            expect(qm.getQueued()).toHaveLength(0);
            // Task is removed from DB, not restored to in-memory history
            expect(qm.getHistory()).toHaveLength(0);
            expect(store.getQueueTasks(rId, ['running'])).toHaveLength(0);
        });

        it('default restart policy is requeue-if-retriable', () => {
            const rootPath = '/repo/default-policy';
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);

            persistence = new SqliteQueuePersistence(bridge, db); // no explicit policy

            // retriable task (retryCount < retryAttempts)
            store.upsertQueueTask(makeTask('run1', {
                repoId: rId, status: 'running', startedAt: Date.now(),
                retryCount: 0, config: { retryAttempts: 1 },
            }));
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            const qm = registry.getQueueForRepo(rootPath)!;
            expect(qm.getQueued()).toHaveLength(1); // should be requeued
        });

        it('requeues a running chat that never got a process, instead of dropping it', () => {
            const rootPath = '/repo/never-started';
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);
            persistence = new SqliteQueuePersistence(bridge, db);

            store.upsertQueueTask(makeTask('chat1', {
                repoId: rId, status: 'running', startedAt: Date.now(), type: 'chat',
                payload: { kind: 'chat', workspaceId: rId },
                retryCount: 0, config: { retryAttempts: 0 },
            } as any));
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            expect(registry.getQueueForRepo(rootPath)!.getQueued()).toHaveLength(1);
        });

        it('skips repos without a stored root path', () => {
            const rId = 'orphan-repo-id';
            persistence = new SqliteQueuePersistence(bridge, db);

            store.upsertQueueTask(makeTask('t1', { repoId: rId, status: 'queued' }));
            // No entry in queue_repo_paths

            persistence.restore();

            // Task should not be restored (no rootPath mapping)
            expect(store.getQueueTasks(rId, ['queued'])).toHaveLength(1); // still in DB
        });

        it('logs a warning for queued items without a root path mapping', () => {
            const rId = 'unmapped-repo-id';
            persistence = new SqliteQueuePersistence(bridge, db);

            store.upsertQueueTask(makeTask('t1', { repoId: rId, status: 'queued' }));
            store.upsertQueueTask(makeTask('t2', { repoId: rId, status: 'queued' }));
            // No entry in queue_repo_paths

            const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

            persistence.restore();

            const warningCalls = stderrSpy.mock.calls.filter(
                ([msg]) => typeof msg === 'string' && msg.includes('Warning') && msg.includes(rId)
            );
            expect(warningCalls).toHaveLength(1);
            expect(warningCalls[0][0]).toContain('2 queued item(s)');
            stderrSpy.mockRestore();
        });

        it('cleans up terminal tasks from SQLite on restore', () => {
            const rootPath = '/repo/with-history';
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);

            persistence = new SqliteQueuePersistence(bridge, db);

            // Seed completed tasks — should be cleaned up from SQLite
            store.upsertQueueTask(makeTask('done1', { repoId: rId, status: 'completed', completedAt: Date.now() }));
            store.upsertQueueTask(makeTask('fail1', { repoId: rId, status: 'failed', error: 'oops' }));
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            // Terminal tasks are cleaned up from SQLite, not restored to in-memory history
            expect(store.getQueueTasks(rId, ['completed', 'failed'])).toHaveLength(0);
        });

        it.each(['completed', 'failed', 'cancelled'] as const)(
            'retains exact %s remote evidence without loading it into history',
            status => {
                const workspaceId = 'remote-destination';
                const pending = new Set(['pending-execution']);
                persistence = new SqliteQueuePersistence(bridge, db, {
                    getRetainedTerminalTaskIds: owner => owner === workspaceId ? pending : new Set(),
                });
                store.upsertQueueTask(makeTask('pending-execution', {
                    repoId: workspaceId, status, processId: 'exact-child',
                    payload: { kind: 'chat', workspaceId, processId: 'exact-child' },
                    result: 'exact response', error: 'exact failure',
                }));
                store.upsertQueueTask(makeTask('unrelated', { repoId: workspaceId, status }));
                store.upsertQueueTask(makeTask('other-execution', { repoId: 'other-workspace', status }));

                // Retention does not depend on a queue root mapping or a live manager.
                persistence.restore();
                expect(persistence.getRetainedTerminalTask(workspaceId, 'pending-execution')).toMatchObject({
                    id: 'pending-execution', repoId: workspaceId, status,
                    processId: 'exact-child', result: 'exact response', error: 'exact failure',
                });
                expect(persistence.getRetainedTerminalTask('other-workspace', 'pending-execution')).toBeUndefined();
                expect(persistence.getRetainedTerminalTask(workspaceId, 'unrelated')).toBeUndefined();
                expect(bridge.createAggregateQueueFacade().getHistory()).toEqual([]);
                expect(store.getQueueTasks().map(task => task.id)).toEqual(['pending-execution']);

                pending.clear();
                expect(persistence.getRetainedTerminalTask(workspaceId, 'pending-execution')).toBeUndefined();
                persistence.restore();
                expect(store.getQueueTasks()).toEqual([]);
            },
        );

        it('keeps unreadable-workspace evidence without blocking other workspace cleanup', () => {
            persistence = new SqliteQueuePersistence(bridge, db, {
                getRetainedTerminalTaskIds: owner => {
                    if (owner === 'damaged-workspace') throw new Error('Unreadable admission ledger');
                    return new Set();
                },
            });
            store.upsertQueueTask(makeTask('damaged-evidence', { repoId: 'damaged-workspace', status: 'failed' }));
            store.upsertQueueTask(makeTask('unrelated', { repoId: 'healthy-workspace', status: 'completed' }));
            const log = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                expect(() => persistence.restore()).not.toThrow();
                expect(store.getQueueTasks().map(task => task.id)).toEqual(['damaged-evidence']);
                expect(() => persistence.getRetainedTerminalTask('damaged-workspace', 'damaged-evidence')).toThrow();
            } finally {
                log.mockRestore();
            }
        });

        it.each(['fail', 'requeue-if-retriable'] as const)(
            'preserves pending remote running tasks as failed evidence under %s policy',
            restartPolicy => {
                const rootPath = path.join(process.cwd(), 'remote-running');
                const workspaceId = 'remote-running';
                persistence = new SqliteQueuePersistence(bridge, db, {
                    restartPolicy,
                    getRetainedTerminalTaskIds: () => new Set(['remote-running']),
                });
                db.prepare('INSERT INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(workspaceId, rootPath);
                store.upsertQueueTask(makeTask('remote-running', {
                    repoId: workspaceId, status: 'running', type: 'chat',
                    payload: { kind: 'chat', workspaceId }, processId: 'queue_remote-running',
                }));
                store.upsertQueueTask(makeTask('unrelated-running', { repoId: workspaceId, status: 'running' }));

                persistence.restore();
                expect(persistence.getRetainedTerminalTask(workspaceId, 'remote-running')).toMatchObject({
                    id: 'remote-running', status: 'failed', error: 'Task interrupted by server restart',
                });
                expect(store.getQueueTasks().map(task => task.id)).toEqual(['remote-running']);
                expect(registry.getQueueForRepo(rootPath)!.getHistory()).toEqual([]);
            },
        );

        it('retains exact cancelled remote evidence instead of requeueing its cancelled process', () => {
            const workspaceId = 'remote-cancelled';
            const rootPath = path.join(process.cwd(), workspaceId);
            const taskId = 'cancelled-execution';
            const processId = `queue_${taskId}`;
            persistence = new SqliteQueuePersistence(bridge, db, {
                restartPolicy: 'requeue',
                getRetainedTerminalTaskIds: () => new Set([taskId]),
            });
            db.prepare('INSERT INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(workspaceId, rootPath);
            db.prepare('INSERT INTO processes (id, workspace_id, status, start_time, metadata) VALUES (?, ?, ?, ?, ?)')
                .run(processId, workspaceId, 'cancelled', new Date().toISOString(), JSON.stringify({ queueTaskId: taskId }));
            store.upsertQueueTask(makeTask(taskId, {
                repoId: workspaceId, status: 'running', type: 'chat', processId,
                payload: { kind: 'chat', workspaceId },
            }));

            persistence.restore();
            expect(persistence.getRetainedTerminalTask(workspaceId, taskId)).toMatchObject({
                id: taskId, status: 'cancelled', processId, error: 'Task cancelled before server restart',
            });
            expect(registry.getQueueForRepo(rootPath)!.getQueued()).toEqual([]);
        });

        it('registers repo IDs with the bridge during restore', () => {
            // Create fresh bridge without pre-registered IDs
            const freshStore = createMockProcessStore();
            const freshRegistry = new RepoQueueRegistry({ maxQueueSize: 0, keepHistory: true, maxHistorySize: 100 });
            const freshBridge = new MultiRepoQueueRouter(freshRegistry, freshStore, { autoStart: false });

            persistence = new SqliteQueuePersistence(freshBridge, db);

            const rootPath = '/repo/register-test';
            const rId = repoId(rootPath);
            store.upsertQueueTask(makeTask('t1', { repoId: rId, status: 'queued' }));
            db.prepare('INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(rId, rootPath);

            persistence.restore();

            // The bridge should now know about the repoId mapping
            expect(freshBridge.getRepoIdForPath(rootPath)).toBe(rId);
            persistence.dispose();
            registry = freshRegistry;
            bridge = freshBridge;
        });
    });

    // ========================================================================
    // dispose()
    // ========================================================================

    describe('dispose', () => {
        it('unsubscribes all change listeners', () => {
            const rootPath = '/repo/dispose-test';
            const rId = repoId(rootPath);
            persistence = new SqliteQueuePersistence(bridge, db);
            bridge.registerRepoId(rId, rootPath);
            bridge.getOrCreateBridge(rootPath);
            const qm = registry.getQueueForRepo(rootPath)!;

            // First enqueue persists
            qm.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId });
            expect(store.getQueueTasks(rId)).toHaveLength(1);

            persistence.dispose();

            // Clear DB to verify no further writes
            store.clearQueueTasks(rId);

            // Further enqueue should NOT persist (listener removed)
            qm.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId });
            expect(store.getQueueTasks(rId)).toHaveLength(0);
        });

        it('removes bridge-level listener', () => {
            persistence = new SqliteQueuePersistence(bridge, db);
            persistence.dispose();

            // After dispose, a new repo should not trigger persistence
            const rootPath = '/repo/post-dispose';
            const rId = repoId(rootPath);
            bridge.registerRepoId(rId, rootPath);
            bridge.getOrCreateBridge(rootPath);
            const qm = registry.getQueueForRepo(rootPath)!;
            qm.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: rId });
            expect(store.getQueueTasks(rId)).toHaveLength(0);
        });
    });

    // ========================================================================
    // Round-trip: enqueue → persist → new persistence → restore
    // ========================================================================

    describe('round-trip', () => {
        it.each([
            ['teams', 'queued'], ['teams', 'running'],
            ['whatsapp', 'queued'], ['whatsapp', 'running'],
        ] as const)('restores %s provenance for %s work without leaking to another workspace', (source, status) => {
            const rootPath = path.join(os.tmpdir(), 'bot-queue-managed');
            const otherRoot = path.join(os.tmpdir(), 'bot-queue-ordinary');
            const rId = 'ws-managed';
            const otherId = 'ws-ordinary';
            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue' });
            bridge.registerRepoId(rId, rootPath);
            bridge.registerRepoId(otherId, otherRoot);
            bridge.getOrCreateBridge(rootPath);
            bridge.getOrCreateBridge(otherRoot);
            const qm = registry.getQueueForRepo(rootPath)!;
            const botControl = createBotControlMetadata(source);
            const taskId = qm.enqueue({
                type: 'chat', repoId: rId, priority: 'normal', config: {}, botControl,
                payload: { kind: 'chat', prompt: 'request', workspaceId: rId, provider: 'codex' },
            });
            registry.getQueueForRepo(otherRoot)!.enqueue({
                type: 'chat', repoId: otherId, priority: 'normal', config: {},
                payload: { kind: 'chat', prompt: 'ordinary', workspaceId: otherId },
            });
            if (status === 'running') qm.markStarted(taskId);
            expect(store.getQueueTasks(rId)[0].botControl).toEqual(botControl);
            persistence.dispose();

            registry = new RepoQueueRegistry({ maxQueueSize: 0 });
            bridge = new MultiRepoQueueRouter(registry, createMockProcessStore(), { autoStart: false });
            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue' });
            persistence.restore();
            const restoredTask = registry.getQueueForRepo(rootPath)!.getQueued()[0];
            expect(restoredTask).toMatchObject({ repoId: rId, botControl, payload: { workspaceId: rId, provider: 'codex' } });
            expect(store.getQueueTasks(rId)[0].botControl).toEqual(botControl);
            expect(registry.getQueueForRepo(otherRoot)!.getQueued()[0]).not.toHaveProperty('botControl');
            expect(store.getQueueTasks(otherId)[0]).not.toHaveProperty('botControl');
        });

        it.each(['queued', 'running'] as const)('retains %s repair priority and barriers within its workspace on recovery', status => {
            const root = path.join(os.tmpdir(), 'repair-owner');
            const otherRoot = path.join(os.tmpdir(), 'repair-other');
            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue' });
            bridge.registerRepoId('owner', root);
            bridge.registerRepoId('other', otherRoot);
            bridge.getOrCreateBridge(root);
            bridge.getOrCreateBridge(otherRoot);
            const owner = registry.getQueueForRepo(root)!;
            owner.enqueue({ id: 'normal', type: 'chat', priority: 'normal', repoId: 'owner',
                payload: { kind: 'chat', mode: 'autopilot', workspaceId: 'owner' }, config: {} });
            owner.enqueue({ id: 'repair', processId: 'queue_owner', type: 'chat', priority: 'high', repoId: 'owner',
                payload: { kind: 'chat', mode: 'autopilot', processId: 'queue_owner', workspaceId: 'owner',
                    context: { source: 'trigger', triggerId: 'monitor', deliveryId: 'repair' } },
                config: { respectQueueBarriers: true } });
            if (status === 'running') owner.markStarted('repair');
            const marker = owner.insertPauseMarker(-1);
            owner.pauseAutopilot();
            registry.getQueueForRepo(otherRoot)!.enqueue({ id: 'other-normal', type: 'chat', priority: 'normal', repoId: 'other',
                payload: { kind: 'chat', mode: 'autopilot', workspaceId: 'other' }, config: {} });
            persistence.dispose();
            registry = new RepoQueueRegistry({ isExclusive: task => task.payload.mode === 'autopilot' });
            bridge = new MultiRepoQueueRouter(registry, createMockProcessStore(), { autoStart: false });
            persistence = new SqliteQueuePersistence(bridge, db, { restartPolicy: 'requeue' });
            persistence.restore();
            const restored = registry.getQueueForRepo(root)!;
            expect(restored.getTask('repair')).toMatchObject({ priority: 'high', repoId: 'owner',
                config: { respectQueueBarriers: true }, payload: { workspaceId: 'owner', context: { deliveryId: 'repair' } } });
            expect(restored.peek()?.id).toBe(marker);
            restored.removePauseMarker(marker);
            expect(restored.peek()).toBeUndefined();
            restored.resumeAutopilot();
            expect(restored.peek()?.id).toBe('repair');
            expect(registry.getQueueForRepo(otherRoot)!.getQueued().map(task => [task.id, task.priority])).toEqual([['other-normal', 'normal']]);
        });

        it('restores an active repo gate and keeps non-chain work held', () => {
            const rootPath = '/repo/gated-roundtrip';
            const rId = repoId(rootPath);
            persistence = new SqliteQueuePersistence(bridge, db);
            bridge.registerRepoId(rId, rootPath);
            bridge.getOrCreateBridge(rootPath);
            const qm = registry.getQueueForRepo(rootPath)!;

            const implementId = qm.enqueue({
                type: 'autopilot',
                priority: 'normal',
                payload: {},
                config: { prGate: { autoMerge: true, chainId: 'chain-1' } },
                repoId: rId,
            });
            qm.enqueue({
                type: 'autopilot', priority: 'high', payload: {}, config: {}, repoId: rId,
            });
            persistence.dispose();

            const freshRegistry = new RepoQueueRegistry({ maxQueueSize: 0, keepHistory: true, maxHistorySize: 100 });
            const freshBridge = new MultiRepoQueueRouter(freshRegistry, createMockProcessStore(), { autoStart: false });
            const freshPersistence = new SqliteQueuePersistence(freshBridge, db);
            freshPersistence.restore();

            const freshQm = freshRegistry.getQueueForRepo(rootPath)!;
            expect(freshQm.getRepoGate(rId)).toEqual({
                chainId: 'chain-1',
                implementTaskId: implementId,
            });
            expect(freshQm.peek()?.id).toBe(implementId);
            freshQm.markStarted(implementId);
            expect(freshQm.peek()).toBeUndefined();

            freshPersistence.dispose();
            registry = freshRegistry;
            bridge = freshBridge;
        });

        it('save then restore preserves queue state', () => {
            const rootPath = '/repo/roundtrip';
            const rId = repoId(rootPath);
            persistence = new SqliteQueuePersistence(bridge, db);
            bridge.registerRepoId(rId, rootPath);
            bridge.getOrCreateBridge(rootPath);
            const qm = registry.getQueueForRepo(rootPath)!;

            // Enqueue tasks
            const id1 = qm.enqueue({ type: 'custom', priority: 'normal', payload: { msg: 'hello' }, config: {}, repoId: rId, displayName: 'Task 1' });
            const id2 = qm.enqueue({ type: 'custom', priority: 'high', payload: { msg: 'world' }, config: {}, repoId: rId, displayName: 'Task 2' });

            qm.pauseRepo(rId);

            persistence.dispose();

            // Create new persistence + bridge to simulate restart
            const freshMockStore = createMockProcessStore();
            const freshRegistry = new RepoQueueRegistry({ maxQueueSize: 0, keepHistory: true, maxHistorySize: 100 });
            const freshBridge = new MultiRepoQueueRouter(freshRegistry, freshMockStore, { autoStart: false });

            const freshPersistence = new SqliteQueuePersistence(freshBridge, db);
            freshPersistence.restore();

            const freshQm = freshRegistry.getQueueForRepo(rootPath);
            expect(freshQm).toBeDefined();
            expect(freshQm!.getQueued()).toHaveLength(2);
            expect(freshQm!.isRepoPaused(rId)).toBe(true);

            const names = freshQm!.getQueued().map(t => t.displayName).sort();
            expect(names).toEqual(['Task 1', 'Task 2']);

            freshPersistence.dispose();
            // Reassign for afterEach cleanup
            registry = freshRegistry;
            bridge = freshBridge;
        });

        it('tasks without explicit repoId survive enqueue → persist → restore', () => {
            const rootPath = '/repo/no-explicit-repoid';
            const rId = repoId(rootPath);
            persistence = new SqliteQueuePersistence(bridge, db);
            bridge.registerRepoId(rId, rootPath);
            bridge.getOrCreateBridge(rootPath);
            const qm = registry.getQueueForRepo(rootPath)!;

            // Enqueue WITHOUT repoId — mimics the bug scenario
            qm.enqueue({ type: 'custom', priority: 'normal', payload: { msg: 'no-repo-id' }, config: {}, displayName: 'Orphan Task' });

            // Verify the task was persisted with enriched repoId (safety net in handleChange)
            const rows = store.getQueueTasks(rId);
            expect(rows).toHaveLength(1);
            expect(rows[0].repoId).toBe(rId);
            expect(rows[0].displayName).toBe('Orphan Task');

            persistence.dispose();

            // Simulate restart
            const freshMockStore = createMockProcessStore();
            const freshRegistry = new RepoQueueRegistry({ maxQueueSize: 0, keepHistory: true, maxHistorySize: 100 });
            const freshBridge = new MultiRepoQueueRouter(freshRegistry, freshMockStore, { autoStart: false });

            const freshPersistence = new SqliteQueuePersistence(freshBridge, db);
            freshPersistence.restore();

            const freshQm = freshRegistry.getQueueForRepo(rootPath);
            expect(freshQm).toBeDefined();
            expect(freshQm!.getQueued()).toHaveLength(1);
            expect(freshQm!.getQueued()[0].displayName).toBe('Orphan Task');

            freshPersistence.dispose();
            registry = freshRegistry;
            bridge = freshBridge;
        });
    });

    // ========================================================================
    // Paused-but-empty repos
    // ========================================================================

    describe('paused-but-empty repos', () => {
        it('preserves pause state even when queue is empty', () => {
            const rootPath = '/repo/paused-empty';
            const rId = repoId(rootPath);
            persistence = new SqliteQueuePersistence(bridge, db);
            bridge.registerRepoId(rId, rootPath);
            bridge.getOrCreateBridge(rootPath);
            const qm = registry.getQueueForRepo(rootPath)!;

            // Pause the repo (no tasks)
            qm.pauseRepo(rId);
            persistence.dispose();

            // Simulate restart
            const freshMockStore = createMockProcessStore();
            const freshRegistry = new RepoQueueRegistry({ maxQueueSize: 0, keepHistory: true, maxHistorySize: 100 });
            const freshBridge = new MultiRepoQueueRouter(freshRegistry, freshMockStore, { autoStart: false });

            const freshPersistence = new SqliteQueuePersistence(freshBridge, db);
            freshPersistence.restore();

            const freshQm = freshRegistry.getQueueForRepo(rootPath);
            expect(freshQm).toBeDefined();
            expect(freshQm!.isRepoPaused(rId)).toBe(true);

            freshPersistence.dispose();
            registry = freshRegistry;
            bridge = freshBridge;
        });
    });

    // ========================================================================
    // Images stay inline
    // ========================================================================

    describe('image handling', () => {
        it('preserves image data inline in payload JSON', () => {
            const rootPath = '/repo/images';
            const rId = repoId(rootPath);
            persistence = new SqliteQueuePersistence(bridge, db);
            bridge.registerRepoId(rId, rootPath);
            bridge.getOrCreateBridge(rootPath);
            const qm = registry.getQueueForRepo(rootPath)!;

            const base64Image = 'data:image/png;base64,iVBORw0KGgoAAAANS';
            qm.enqueue({
                type: 'custom', priority: 'normal',
                payload: { images: [base64Image], prompt: 'describe' },
                config: {}, repoId: rId,
            });

            const rows = store.getQueueTasks(rId);
            expect(rows).toHaveLength(1);
            expect((rows[0].payload as any).images).toEqual([base64Image]);
        });
    });
});

// ============================================================================
// Integration: createQueueInfrastructure selects SqliteQueuePersistence
// ============================================================================

describe('createQueueInfrastructure integration', () => {
    it('uses SqliteQueuePersistence when store is SqliteProcessStore', async () => {
        const { createQueueInfrastructure } = await import('../../src/server/infrastructure/queue-infrastructure');
        const os = await import('os');
        const path = await import('path');
        const fs = await import('fs');

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qi-sqlite-test-'));
        const dbPath = path.join(tmpDir, 'test.db');
        const sqliteStore = new SqliteProcessStore({ dbPath });

        try {
            const infra = createQueueInfrastructure(
                sqliteStore,
                tmpDir,
                { queue: { autoStart: false } },
                30000,
                undefined,
                undefined,
                () => ({ broadcast: () => {} }) as any,
            );

            expect(infra.queuePersistence).toBeInstanceOf(SqliteQueuePersistence);
            infra.queuePersistence.dispose();
        } finally {
            sqliteStore.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('creates in-memory DB when store is not SqliteProcessStore', async () => {
        const { createQueueInfrastructure } = await import('../../src/server/infrastructure/queue-infrastructure');
        const { SqliteQueuePersistence } = await import('../../src/server/queue/sqlite-queue-persistence');
        const os = await import('os');
        const path = await import('path');
        const fs = await import('fs');

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qi-file-test-'));
        const mockStore = createMockProcessStore();

        try {
            const infra = createQueueInfrastructure(
                mockStore,
                tmpDir,
                { queue: { autoStart: false } },
                30000,
                undefined,
                undefined,
                () => ({ broadcast: () => {} }) as any,
            );

            expect(infra.queuePersistence).toBeInstanceOf(SqliteQueuePersistence);
            infra.queuePersistence.dispose();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
