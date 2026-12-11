import { CanvasStore } from '../../src/server/canvas/canvas-store';
/**
 * Every registered snapshot domain must pass the same lifecycle contract:
 * collect (export), restoreReplace + restoreMerge (import), planWipe (dry-run),
 * and executeWipe (destructive). This harness runs each domain through that
 * full cycle against a shared fixture, then adds focused per-domain assertions
 * for counts and side effects.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import {
    EXPORT_SCHEMA_VERSION,
    type CoCExportPayload,
    type ImportResult,
} from '../../src/server/storage/export-import-types';
import {
    buildStorageWipePlan,
    collectStorageSnapshot,
    createSnapshotDomains,
    executeStorageWipePlan,
    restoreStorageSnapshotMerge,
    restoreStorageSnapshotReplace,
} from '../../src/server/storage/snapshot/registry';
import { createBrowserScreenshotsDomain } from '../../src/server/storage/snapshot/browser-screenshots-domain';
import { createCoreStoreDomain } from '../../src/server/storage/snapshot/core-store-domain';
import { createQueueDomain } from '../../src/server/storage/snapshot/queue-domain';
import { createImageBlobDomain } from '../../src/server/storage/snapshot/image-blob-domain';
import { createPreferencesDomain } from '../../src/server/storage/snapshot/preferences-domain';
import { createScheduleDomain } from '../../src/server/storage/snapshot/schedule-domain';
import { createGitOpsDomain } from '../../src/server/storage/snapshot/git-ops-domain';
import { createSentinelMirrorOutboxDomain, createSentinelTodosDomain } from '../../src/server/storage/snapshot/delegated-jobs-domain';
import { SENTINEL_MIRROR_OUTBOX_FILE, SentinelMirrorOutbox } from '../../src/server/messaging/sentinel-mirror-outbox';
import { SentinelTodoStore } from '../../src/server/sentinel-todos/sentinel-todo-store';
import { SentinelDependencyStore, type DependencyAdmissionRecord } from '../../src/server/sentinel-todos/sentinel-dependency-store';
import { SentinelRefrainStore } from '../../src/server/sentinel-refrains/refrain-store';
import { TEAMS_CHANNEL_BINDINGS_FILE } from '../../src/server/messaging/teams-channel-binding';
import { createDocumentsDomain } from '../../src/server/storage/snapshot/documents-domain';
import { DocumentCollection } from '../../src/server/storage/document-collection';

// ============================================================================
// Helpers
// ============================================================================

function createTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-domain-contract-test-'));
}

function writeJSON(filePath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

function writeYaml(filePath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, yaml.dump(data), 'utf-8');
}

function createImportResult(): ImportResult {
    return {
        importedProcesses: 0,
        importedWorkspaces: 0,
        importedQueueFiles: 0,
        importedBlobFiles: 0,
        importedScheduleFiles: 0,
        importedRepoPreferenceFiles: 0,
        errors: [],
    };
}

function emptyPayload(overrides: Partial<CoCExportPayload> = {}): CoCExportPayload {
    return {
        version: EXPORT_SCHEMA_VERSION,
        exportedAt: '2024-01-01T00:00:00Z',
        metadata: { processCount: 0, workspaceCount: 0, queueFileCount: 0 },
        processes: [],
        workspaces: [],
        queueHistory: [],
        preferences: {},
        ...overrides,
    };
}

/** Seed one representative artifact for every domain plus preserved files. */
async function seedFixture(dataDir: string, store: SqliteProcessStore): Promise<void> {
    // core-store
    await store.addProcess({
        id: 'p1', type: 'clarification', promptPreview: 'x', fullPrompt: 'x', status: 'completed', startTime: new Date(),
    });
    await store.registerWorkspace({ id: 'ws1', name: 'WS', rootPath: '/tmp/ws1' });

    // queue (file + SQLite rows)
    writeJSON(path.join(dataDir, 'repos', 'repo-1', 'queues.json'), {
        version: 3, repoRootPath: '/projects/repo-1', repoId: 'repo-1',
        pending: [{ id: 'task-a' }], history: [{ id: 'task-b' }],
    });
    const db = store.getDatabase();
    db.prepare('INSERT INTO queue_tasks (id, repo_id, type, status, priority, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('task-a', 'repo-1', 'chat', 'queued', 'normal', '{}', Date.now());
    db.prepare('INSERT INTO queue_repo_state (repo_id, is_paused) VALUES (?, ?)').run('repo-1', 0);

    // image blobs
    writeJSON(path.join(dataDir, 'blobs', 'task-1.images.json'), [{ url: 'x' }]);

    // preferences (global + per-repo)
    writeJSON(path.join(dataDir, 'preferences.json'), { global: { theme: 'dark' } });
    writeJSON(path.join(dataDir, 'repos', 'repo-1', 'preferences.json'), { defaultModel: 'gpt' });

    // schedules
    writeYaml(path.join(dataDir, 'repos', 'repo-1', 'schedules', 's1.yaml'), { id: 's1', cron: '* * * * *' });

    // git ops
    writeJSON(path.join(dataDir, 'repos', 'repo-1', 'git-ops.json'), { ops: [] });

    // machine-local browser screenshots
    const screenshot = path.join(dataDir, 'repos', 'repo-1', 'browser-screenshots', 'capture.png');
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    fs.writeFileSync(screenshot, 'machine-local screenshot');
    const canvasState = path.join(dataDir, 'repos', 'repo-1', 'canvas-ext', 'session-state', 'p-7031', 'state.txt');
    fs.mkdirSync(path.dirname(canvasState), { recursive: true });
    fs.writeFileSync(canvasState, 'machine-local canvas state');
    writeJSON(path.join(dataDir, TEAMS_CHANNEL_BINDINGS_FILE), [{ accountKey: 'fixture', teamId: 'team',
        channelId: 'channel', workspaceId: 'ws1', processId: 'p1' }]);

    // preserved (never wiped)
    fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'server: {}\n', 'utf-8');
    fs.mkdirSync(path.join(dataDir, 'skills'), { recursive: true });
}

// ============================================================================
// Generic lifecycle contract — every registered domain
// ============================================================================

describe('snapshot domain contract harness', () => {
    let dataDir: string;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        dataDir = createTempDir();
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        await seedFixture(dataDir, store);
    });

    afterEach(() => {
        store.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('registers every storage domain once', () => {
        expect(createSnapshotDomains().map(domain => domain.id)).toEqual([
            'core-store', 'queue', 'image-blobs', 'preferences', 'schedules', 'git-ops',
            'browser-screenshots', 'canvas-session-workspaces', 'delegated-jobs', 'sentinel-todos', 'sentinel-mirror-outbox', 'teams-channel-bindings',
            'documents',
        ]);
    });

    for (const domain of createSnapshotDomains()) {
        describe(`domain: ${domain.id}`, () => {
            it('collect returns a well-formed CollectResult', async () => {
                const collected = await domain.collect({ dataDir, store });
                expect(collected).toBeTypeOf('object');
                expect(collected.data).toBeTypeOf('object');
                expect(collected.metadata).toBeTypeOf('object');
                expect(Array.isArray(collected.warnings)).toBe(true);
            });

            it('restoreReplace and restoreMerge accept an empty payload without throwing', async () => {
                const result = createImportResult();
                await domain.restoreReplace(emptyPayload(), { dataDir, store }, result);
                await domain.restoreMerge(emptyPayload(), { dataDir, store }, result);
                expect(result.errors).toEqual([]);
            });

            it('planWipe returns a well-formed plan and executeWipe consumes it', async () => {
                const planResult = await domain.planWipe({ dataDir, store });
                expect(planResult).toHaveProperty('plan');
                expect(planResult.counts).toBeTypeOf('object');
                expect(Array.isArray(planResult.errors)).toBe(true);

                const result = { errors: [] as string[] };
                await domain.executeWipe({ dataDir, store }, planResult.plan, result);
                expect(result.errors).toEqual([]);
            });
        });
    }
});

// ============================================================================
// Focused per-domain behavior
// ============================================================================

describe('snapshot domain behavior', () => {
    let dataDir: string;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        dataDir = createTempDir();
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        await seedFixture(dataDir, store);
    });

    afterEach(() => {
        store.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('core-store: collects counts and executeWipe clears the store', async () => {
        const domain = createCoreStoreDomain();
        const collected = await domain.collect({ dataDir, store });
        expect(collected.metadata.processCount).toBe(1);
        expect(collected.metadata.workspaceCount).toBe(1);
        expect(collected.metadata).not.toHaveProperty('wikiCount');

        const planResult = await domain.planWipe({ dataDir, store });
        expect(planResult.counts).toEqual({ deletedProcesses: 1, deletedWorkspaces: 1 });

        const result = { errors: [] as string[] };
        await domain.executeWipe({ dataDir, store }, planResult.plan, result);
        expect(await store.getAllProcesses()).toHaveLength(0);
        expect(await store.getWorkspaces()).toHaveLength(0);
    });

    it('sentinel-jobs: excludes local definitions, runs and snapshots from aggregate export/import and wipes them together', async () => {
        new SentinelTodoStore(store.getDatabase());
        const jobs = new SentinelRefrainStore(store.getDatabase());
        const owner = { workspaceId: 'ws1', processId: 'p1' };
        const job = jobs.create(owner, { name: 'Local job', instructions: 'MACHINE_LOCAL_JOB_INSTRUCTIONS',
            provider: 'copilot', model: 'model' });
        const run = jobs.createRun(owner, job.id, 'manual', 'queue_job', new Date().toISOString());
        const snapshots = path.join(dataDir, 'repos', owner.workspaceId, 'sentinel-jobs');
        const file = path.join(snapshots, owner.processId, job.id, `${run.id}.json`);
        writeJSON(file, { privateSnapshotMarker: 'MACHINE_LOCAL_SNAPSHOT' });
        if (process.platform !== 'win32') fs.chmodSync(file, 0o400);
        const ctx = { dataDir, store };
        const exported = JSON.stringify(await collectStorageSnapshot(ctx));
        for (const marker of [job.id, run.id, job.instructions, 'MACHINE_LOCAL_SNAPSHOT']) {
            expect(exported).not.toContain(marker);
        }
        const domain = createSentinelTodosDomain();
        const payload = Object.assign(emptyPayload(), {
            sentinelScheduledJobs: [{ id: 'foreign-job' }], sentinelScheduledJobRuns: [{ id: 'foreign-run' }],
        });
        const imported = createImportResult();
        await domain.restoreReplace(payload, ctx, imported);
        await domain.restoreMerge(payload, ctx, imported);
        expect(imported.errors).toEqual([]);
        expect(jobs.list(owner)).toEqual([jobs.get(owner, job.id)]);
        expect(jobs.run(owner, job.id, run.id)).toEqual(run);
        const plan = await domain.planWipe(ctx);
        expect(plan.plan).toContain(snapshots);
        expect(fs.existsSync(file)).toBe(true);
        const result = { errors: [] as string[] };
        await domain.executeWipe(ctx, plan.plan, result);
        expect(result.errors).toEqual([]);
        expect(jobs.list(owner)).toEqual([]);
        expect(jobs.runs(owner, job.id)).toEqual([]);
        expect(fs.existsSync(snapshots)).toBe(false);
        expect(await store.getProcess('p1')).toBeDefined();
    });

    it('sentinel-todos: excludes items from import/export and wipes only its SQLite tables', async () => {
        const db = store.getDatabase();
        const version = db.pragma<number>('user_version', { simple: true });
        const todos = new SentinelTodoStore(db);
        const owner = { workspaceId: 'ws1', processId: 'p1' };
        const { item } = todos.create(owner, { title: 'Verify delivery' }, { actor: 'user' });
        todos.linkJob(owner, item.id, {
            processId: 'child', workspaceId: 'ws-child', kind: 'local', openLink: '#',
        });
        const source = todos.create(owner, { title: 'Prerequisite', status: 'done' }, { actor: 'user' }).item;
        todos.setDependencies(owner, item.id, todos.get(owner).items.find(candidate => candidate.id === item.id)!.revision,
            [{ itemId: source.id, condition: { kind: 'done' } }], 'user');
        const receipts = new SentinelDependencyStore(db, todos);
        const admission: DependencyAdmissionRecord = {
            itemRevision: todos.get(owner).items[0].revision, dependencies: '[]',
            taskId: 'native-task', mode: 'ralph', workspaceId: 'ws-child', sessionId: 'native-session',
        };
        receipts.reserveAdmission(owner, item.id, admission);
        receipts.startRalphStep(admission.taskId, 'iteration:1', admission.taskId);
        receipts.reserveWake(owner, { itemId: item.id, itemRevision: admission.itemRevision,
            ledgerRevision: todos.get(owner).revision, evaluatedAt: '2026-01-01T00:00:00.000Z', state: 'ready', edges: [] },
        'generation', () => 'Read the current readiness');
        receipts.persistPoll({ id: 'owner-poll', owner, nextTickAt: null });
        todos.writeCategory(owner.workspaceId, undefined, { expectedRevision: 0, name: 'Backend' });
        const operationalTables = ['sentinel_todo_category_sets', 'sentinel_dependency_admissions',
            'sentinel_dependency_ralph_starts', 'sentinel_dependency_wakes', 'sentinel_dependency_polls',
            'sentinel_todo_dependency_generations'];
        for (const table of operationalTables) expect(db.prepare(`SELECT * FROM ${table}`).all()).toHaveLength(1);
        const before = todos.get(owner);
        const domain = createSentinelTodosDomain();
        const ctx = { dataDir, store };
        expect(await domain.collect(ctx)).toEqual({ data: {}, metadata: {}, warnings: [] });
        const imported = createImportResult();
        await domain.restoreReplace(emptyPayload(), ctx, imported);
        await domain.restoreMerge(emptyPayload(), ctx, imported);
        expect(imported.errors).toEqual([]);
        expect(todos.get(owner)).toEqual(before);
        for (const table of operationalTables) expect(db.prepare(`SELECT * FROM ${table}`).all()).toHaveLength(1);
        const plan = await domain.planWipe(ctx);
        expect(todos.get(owner)).toEqual(before);
        const result = { errors: [] as string[] };
        await domain.executeWipe(ctx, plan.plan, result);
        expect(result.errors).toEqual([]);
        expect(todos.get(owner)).toEqual({ revision: 0, items: [] });
        for (const table of operationalTables) expect(db.prepare(`SELECT * FROM ${table}`).all()).toHaveLength(0);
        expect(await store.getProcess('p1')).toBeDefined();
        expect(db.prepare('SELECT id FROM queue_tasks').all()).toHaveLength(1);
        expect(db.pragma<number>('user_version', { simple: true })).toBe(version);
    });

    it('sentinel-todos: reports SQLite wipe failures and rolls back all item and job deletions', async () => {
        const db = store.getDatabase();
        const todos = new SentinelTodoStore(db);
        const owner = { workspaceId: 'ws1', processId: 'p1' };
        const { item } = todos.create(owner, { title: 'Keep evidence' }, { actor: 'user' });
        const categories = todos.writeCategory(owner.workspaceId, undefined, { expectedRevision: 0, name: 'Backend' });
        todos.linkJob(owner, item.id, {
            processId: 'child', workspaceId: 'ws-child', kind: 'local', openLink: '#',
        });
        const before = todos.get(owner);
        db.exec(`CREATE TEMP TRIGGER reject_todo_wipe BEFORE DELETE ON sentinel_todo_items
            BEGIN SELECT RAISE(ABORT, 'wipe failed'); END`);
        const domain = createSentinelTodosDomain();
        const ctx = { dataDir, store };
        const result = { errors: [] as string[] };
        await domain.executeWipe(ctx, (await domain.planWipe(ctx)).plan, result);
        expect(result.errors).toEqual([expect.stringContaining('wipe failed')]);
        expect(todos.get(owner)).toEqual(before);
        expect(todos.getCategories(owner.workspaceId)).toEqual(categories);
    });

    it('sentinel-todos: surfaces an incomplete SQLite schema instead of reporting a successful wipe', async () => {
        const db = store.getDatabase();
        new SentinelTodoStore(db);
        db.exec('DROP TABLE sentinel_todo_jobs');
        const domain = createSentinelTodosDomain();
        const ctx = { dataDir, store };
        const result = { errors: [] as string[] };
        await domain.executeWipe(ctx, (await domain.planWipe(ctx)).plan, result);
        expect(result.errors).toEqual([expect.stringContaining('missing sentinel_todo_jobs')]);
    });

    it('sentinel-mirror-outbox: receipts stay machine-local and participate in explicit wipe', async () => {
        const domain = createSentinelMirrorOutboxDomain();
        const file = path.join(dataDir, 'repos', 'repo-1', SENTINEL_MIRROR_OUTBOX_FILE);
        writeJSON(file, [{ content: 'Private delivery intent' }]);
        const ctx = { dataDir, store };
        expect(await domain.collect(ctx)).toEqual({ data: {}, metadata: {}, warnings: [] });
        const imported = createImportResult();
        await domain.restoreReplace(emptyPayload(), ctx, imported);
        await domain.restoreMerge(emptyPayload(), ctx, imported);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([{ content: 'Private delivery intent' }]);
        const plan = await domain.planWipe(ctx);
        expect(plan.plan).toEqual([file]);
        expect(fs.existsSync(file)).toBe(true);
        const result = { errors: [] as string[] };
        await domain.executeWipe(ctx, plan.plan, result);
        expect(result.errors).toEqual([]);
        expect(fs.existsSync(file)).toBe(false);
    });

    it('sentinel-mirror-outbox: SQLite ledger rows are never exported and are cleared by wipe', async () => {
        const domain = createSentinelMirrorOutboxDomain();
        const outbox = new SentinelMirrorOutbox(dataDir);
        try {
            const row = outbox.stage({
                workspaceId: 'repo-1', processId: 'sentinel', requestId: 'request', role: 'user', content: 'Private delivery intent',
                destination: { connector: 'whatsapp', chatKey: 'group', bindingId: 'binding' },
            });
            outbox.accept('repo-1', row.eventId);
            outbox.importLegacy('repo-1');
            const db = store.getDatabase();
            for (const suffix of ['requests', 'deliveries']) {
                db.exec(`INSERT INTO sentinel_mirror_${suffix}_baileys_archive SELECT * FROM sentinel_mirror_${suffix}`);
            }
            db.exec(`INSERT INTO sentinel_mirror_receipts_baileys_archive
                VALUES ('archived', 0, 'old-outbound', 'whatsapp', 'old-group', NULL, 'date')`);
            const ctx = { dataDir, store };
            expect(await domain.collect(ctx)).toEqual({ data: {}, metadata: {}, warnings: [] });
            await domain.restoreReplace(emptyPayload(), ctx, createImportResult());
            expect(outbox.list('repo-1')).toHaveLength(1);
            const result = { errors: [] as string[] };
            await domain.executeWipe(ctx, (await domain.planWipe(ctx)).plan, result);
            expect(result.errors).toEqual([]);
            expect(outbox.list('repo-1')).toEqual([]);
            expect(outbox.activeRequests(0, 10)).toEqual([]);
            expect(outbox.isImported('repo-1')).toBe(false);
            for (const suffix of ['requests', 'deliveries', 'receipts']) {
                expect(db.prepare(`SELECT * FROM sentinel_mirror_${suffix}_baileys_archive`).all()).toEqual([]);
            }
            expect(db.prepare('SELECT id FROM sentinel_mirror_migrations').all()).toEqual([{ id: 'native-whatsapp-v1' }]);
        } finally { outbox.close(); }
    });

    it('queue: counts file + rows and executeWipe deletes the queue file', async () => {
        const domain = createQueueDomain();
        const collected = await domain.collect({ dataDir, store });
        expect(collected.metadata.queueFileCount).toBe(1);

        const planResult = await domain.planWipe({ dataDir, store });
        // one queue file + one queue_tasks row + one queue_repo_state row
        expect(planResult.counts.deletedQueues).toBe(3);

        const result = { errors: [] as string[] };
        await domain.executeWipe({ dataDir, store }, planResult.plan, result);
        expect(fs.existsSync(path.join(dataDir, 'repos', 'repo-1', 'queues.json'))).toBe(false);
    });

    it('image-blobs: collects blob file and executeWipe deletes it', async () => {
        const domain = createImageBlobDomain();
        const collected = await domain.collect({ dataDir, store });
        expect(collected.metadata.blobFileCount).toBe(1);

        const planResult = await domain.planWipe({ dataDir, store });
        const result = { errors: [] as string[] };
        await domain.executeWipe({ dataDir, store }, planResult.plan, result);
        expect(fs.existsSync(path.join(dataDir, 'blobs', 'task-1.images.json'))).toBe(false);
    });

    it('preferences: collects global + repo prefs and executeWipe deletes both', async () => {
        const domain = createPreferencesDomain();
        const collected = await domain.collect({ dataDir, store });
        expect(collected.metadata.repoPreferenceCount).toBe(1);
        expect((collected.data.preferences as { global?: unknown }).global).toBeDefined();

        const planResult = await domain.planWipe({ dataDir, store });
        expect(planResult.counts.deletedRepoPreferences).toBe(1);
        expect(planResult.counts.deletedPreferences).toBe(true);

        const result = { errors: [] as string[] };
        await domain.executeWipe({ dataDir, store }, planResult.plan, result);
        expect(fs.existsSync(path.join(dataDir, 'preferences.json'))).toBe(false);
        expect(fs.existsSync(path.join(dataDir, 'repos', 'repo-1', 'preferences.json'))).toBe(false);
    });

    it('preferences: replace import preserves non-schema global keys verbatim', async () => {
        const domain = createPreferencesDomain();
        // Start clean so the write is deterministic.
        fs.rmSync(path.join(dataDir, 'preferences.json'), { force: true });
        const result = createImportResult();

        await domain.restoreReplace(
            emptyPayload({ preferences: { global: { theme: 'dark', customPref: 'preserved' } } }),
            { dataDir, store },
            result,
        );

        const written = JSON.parse(fs.readFileSync(path.join(dataDir, 'preferences.json'), 'utf-8'));
        expect(written.global.theme).toBe('dark');
        expect(written.global.customPref).toBe('preserved');
    });

    it('schedules: collects schedule YAML and executeWipe removes the dir', async () => {
        const domain = createScheduleDomain();
        const collected = await domain.collect({ dataDir, store });
        expect(collected.metadata.scheduleFileCount).toBe(1);

        const planResult = await domain.planWipe({ dataDir, store });
        const result = { errors: [] as string[] };
        await domain.executeWipe({ dataDir, store }, planResult.plan, result);
        expect(fs.existsSync(path.join(dataDir, 'repos', 'repo-1', 'schedules'))).toBe(false);
    });

    it('git-ops: contributes nothing to collect but wipes git-ops.json', async () => {
        const domain = createGitOpsDomain();
        const collected = await domain.collect({ dataDir, store });
        expect(collected.data).toEqual({});

        const planResult = await domain.planWipe({ dataDir, store });
        expect(planResult.counts.deletedGitOps).toBe(1);

        const result = { errors: [] as string[] };
        await domain.executeWipe({ dataDir, store }, planResult.plan, result);
        expect(fs.existsSync(path.join(dataDir, 'repos', 'repo-1', 'git-ops.json'))).toBe(false);
    });

    it('browser-screenshots: export excludes machine-local files', async () => {
        const domain = createBrowserScreenshotsDomain();
        expect(await domain.collect({ dataDir, store })).toEqual({ data: {}, metadata: {}, warnings: [] });
        const snapshot = JSON.stringify(await collectStorageSnapshot({ dataDir, store }));
        expect(snapshot).not.toContain('browser-screenshots');
        expect(snapshot).not.toContain('machine-local screenshot');
        expect(fs.readFileSync(path.join(dataDir, 'repos', 'repo-1', 'browser-screenshots', 'capture.png'), 'utf-8'))
            .toBe('machine-local screenshot');
    });

    it('reports dropped runtime snapshot records without restoring executable identities', async () => {
        const payload = { ...emptyPayload(), canvases: [{ type: 'extension' }, { type: 'copilot-extension' }] };
        const result = createImportResult();
        await restoreStorageSnapshotMerge(payload, { dataDir, store }, result);
        expect(result.droppedCanvasRecords).toBe(2);
        expect(new CanvasStore(dataDir).listCanvases('repo-1')).toEqual([]);
    });

    it('canvas session workspaces stay machine-local and are removed by wipe', async () => {
        const directory = path.join(dataDir, 'repos', 'repo-1', 'canvas-ext', 'session-state');
        const file = path.join(directory, 'p-7031', 'state.txt');
        const generated = path.join(dataDir, 'repos', 'repo-1', 'canvas-ext', 'generated');
        fs.mkdirSync(path.join(generated, 'p-7031', 'package'), { recursive: true });
        fs.writeFileSync(path.join(generated, 'p-7031', 'package', 'extension.mjs'), 'machine-local generated source');
        const ctx = { dataDir, store };
        expect(JSON.stringify(await collectStorageSnapshot(ctx))).not.toContain('machine-local canvas state');
        const result = createImportResult();
        await restoreStorageSnapshotReplace(emptyPayload(), ctx, result);
        await restoreStorageSnapshotMerge(emptyPayload(), ctx, result);
        expect(result.errors).toEqual([]);
        expect(fs.readFileSync(file, 'utf8')).toBe('machine-local canvas state');
        const plan = await buildStorageWipePlan(ctx);
        expect(plan.domainPlans.get('canvas-session-workspaces')).toEqual([directory, generated]);
        const wiped = { errors: [] as string[] };
        await executeStorageWipePlan(ctx, plan, wiped);
        expect(wiped.errors).toEqual([]);
        expect(fs.existsSync(directory)).toBe(false);
        expect(fs.existsSync(generated)).toBe(false);
    });

    it('Teams channel bindings remain machine-local and are removed by wipe', async () => {
        const domain = createSnapshotDomains().find(item => item.id === 'teams-channel-bindings')!;
        const file = path.join(dataDir, TEAMS_CHANNEL_BINDINGS_FILE);
        const snapshot = JSON.stringify(await collectStorageSnapshot({ dataDir, store }));
        expect(snapshot).not.toContain('accountKey');
        const result = createImportResult();
        await domain.restoreReplace(emptyPayload(), { dataDir, store }, result);
        await domain.restoreMerge(emptyPayload(), { dataDir, store }, result);
        expect(fs.existsSync(file)).toBe(true);
        const plan = await domain.planWipe({ dataDir, store });
        const wipe = { errors: [] as string[] };
        await domain.executeWipe({ dataDir, store }, plan.plan, wipe);
        expect(wipe.errors).toEqual([]);
        expect(fs.existsSync(file)).toBe(false);
    });

    it.each([
        ['replace', restoreStorageSnapshotReplace],
        ['merge', restoreStorageSnapshotMerge],
    ] as const)('browser-screenshots: %s import preserves local files and ignores screenshot data', async (_mode, restore) => {
        const screenshot = path.join(dataDir, 'repos', 'repo-1', 'browser-screenshots', 'capture.png');
        const payload = Object.assign(emptyPayload(), {
            browserScreenshots: [{ repoId: 'repo-2', filename: 'imported.png', content: 'not portable' }],
        });
        const result = createImportResult();
        await restore(payload, { dataDir, store }, result);
        expect(result.errors).toEqual([]);
        expect(fs.readFileSync(screenshot, 'utf-8')).toBe('machine-local screenshot');
        expect(fs.existsSync(path.join(dataDir, 'repos', 'repo-2', 'browser-screenshots'))).toBe(false);
    });

    it('browser-screenshots: wipe removes folders across workspaces while preserving unrelated files', async () => {
        const first = path.join(dataDir, 'repos', 'repo-1', 'browser-screenshots');
        const second = path.join(dataDir, 'repos', 'repo-2', 'browser-screenshots');
        const empty = path.join(dataDir, 'repos', 'repo-empty', 'browser-screenshots');
        fs.mkdirSync(path.join(second, 'nested'), { recursive: true });
        fs.writeFileSync(path.join(second, 'nested', 'capture.png'), 'second screenshot');
        fs.mkdirSync(empty, { recursive: true });
        const preserved = path.join(dataDir, 'repos', 'repo-2', 'other.png');
        fs.writeFileSync(preserved, 'unrelated image');
        const ctx = { dataDir, store };
        const plan = await buildStorageWipePlan(ctx);
        expect(plan.domainPlans.get('browser-screenshots')).toEqual([first, second, empty]);
        for (const directory of [first, second, empty]) expect(fs.existsSync(directory)).toBe(true);

        const result = { errors: [] as string[] };
        await executeStorageWipePlan(ctx, plan, result);
        expect(result.errors).toEqual([]);
        for (const directory of [first, second, empty]) expect(fs.existsSync(directory)).toBe(false);
        expect(fs.readFileSync(preserved, 'utf-8')).toBe('unrelated image');
        expect(fs.existsSync(path.join(dataDir, 'config.yaml'))).toBe(true);
        expect((await createBrowserScreenshotsDomain().planWipe(ctx)).plan).toEqual([]);
    });
});

describe('documents domain', () => {
    let dataDir: string;
    let store: SqliteProcessStore;
    beforeEach(() => {
        dataDir = createTempDir();
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
    });
    afterEach(() => {
        store.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('is not exported or imported, and wipe clears every collection', async () => {
        const domain = createDocumentsDomain();
        const pins = new DocumentCollection<{ v: number }>(store.getDatabase(), 'group-pins');
        pins.put('ws1', 'a', { v: 1 });
        expect((await domain.collect({ dataDir, store })).data).toEqual({});

        const result = { errors: [] as string[] };
        await domain.executeWipe({ dataDir, store }, (await domain.planWipe({ dataDir, store })).plan, result);
        expect(result.errors).toEqual([]);
        expect(pins.list('ws1')).toEqual([]);
    });
});
