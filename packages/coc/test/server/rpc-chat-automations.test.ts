/**
 * AutomationService for a chat's own automations: its loops (crons), its
 * one-time wake-ups and its pull request watches (CI auto-fix triggers). Replaces the cron and trigger
 * REST route tests.
 */
import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code } from '@connectrpc/connect';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import {
    AutomationSchema, AutomationService, AutomationState, createCocClient, createCocTransport, decodeAutomationId, encodeAutomationId,
} from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerAutomationService, type AutomationServiceDeps } from '../../src/server/rpc/automation-service';
import { createChatAutomations, prRepairGaveUp } from '../../src/server/rpc/chat-automations';
import { NativeCronStore as CronStore } from '@plusplusoneplusplus/coc-native';
import type { CronEntry } from '../../src/server/cron/cron-types';
import { TriggerStore } from '../../src/server/triggers/trigger-store';
import type { Trigger } from '../../src/server/triggers/trigger-types';
import { NativeWakeupStore as WakeupStore } from '@plusplusoneplusplus/coc-native';
import { WakeupExecutor } from '../../src/server/cron/wakeup-executor';
import type { WakeupEntry } from '../../src/server/cron/wakeup-types';

const WS = 'ws1';
const OTHER = 'ws2';

function makeCron(overrides: Partial<CronEntry> = {}): CronEntry {
    return {
        id: `cron_${Math.random().toString(36).slice(2, 8)}`,
        processId: 'proc1',
        description: 'Check the build',
        intervalMs: 60_000,
        status: 'active',
        createdAt: new Date().toISOString(),
        lastTickAt: null,
        nextTickAt: new Date(Date.now() + 60_000).toISOString(),
        tickCount: 2,
        consecutiveFailures: 0,
        expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
        pausedReason: null,
        prompt: 'Check status',
        model: null,
        workspaceId: WS,
        ...overrides,
    };
}

function makeTrigger(overrides: Partial<Trigger> = {}): Trigger {
    return {
        id: `trigger_${Math.random().toString(36).slice(2, 8)}`,
        workspaceId: WS,
        processId: 'proc1',
        status: 'active',
        event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'origin1', prId: '42', pollIntervalMs: 60_000, lastSeenChecks: {} },
        action: { type: 'send-message', processId: 'proc1', prompt: '', mode: 'autopilot' },
        inFlight: false,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
        lastTickAt: null,
        nextTickAt: new Date(Date.now() + 60_000).toISOString(),
        revision: 0,
        ...overrides,
    } as Trigger;
}

function makeWakeup(overrides: Partial<WakeupEntry> = {}): WakeupEntry {
    return {
        id: `wakeup_${Math.random().toString(36).slice(2, 8)}`,
        processId: 'proc1',
        prompt: 'Check on the PR and report back to the user\nMore detail here',
        model: null,
        status: 'pending',
        createdAt: new Date().toISOString(),
        firesAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        firedAt: null,
        failureReason: null,
        workspaceId: WS,
        ...overrides,
    };
}

const pullRequestDraft = (fixConflicts = false) => create(AutomationSchema, {
    triggers: [{ kind: { case: 'pullRequest', value: { originId: 'origin1', prId: '42', fixConflicts } } }],
});

describe('Connect RPC: AutomationService chat automations', () => {
    let server: http.Server | undefined;
    let crons: CronStore;
    let triggers: TriggerStore;
    let wakeups: WakeupStore;
    let wakeupExecutor: WakeupExecutor;
    let scheduler: { cancel: ReturnType<typeof vi.fn> };
    let executor: { armTimer: ReturnType<typeof vi.fn>; disarmTimer: ReturnType<typeof vi.fn> };
    let manager: { arm: ReturnType<typeof vi.fn>; disarm: ReturnType<typeof vi.fn>; repairNow: ReturnType<typeof vi.fn> };
    let resolveWorkspaceId: ReturnType<typeof vi.fn>;
    let emit: ReturnType<typeof vi.fn>;
    let baseUrl: string;

    beforeEach(async () => {
        crons = new CronStore(new Database(':memory:'));
        triggers = new TriggerStore(new Database(':memory:'));
        wakeups = new WakeupStore(new Database(':memory:'));
        scheduler = { cancel: vi.fn() };
        wakeupExecutor = new WakeupExecutor({
            store: wakeups, processStore: {} as never, scheduler: scheduler as never, executeFollowUp: vi.fn(),
        });
        executor = { armTimer: vi.fn(), disarmTimer: vi.fn() };
        manager = { arm: vi.fn(), disarm: vi.fn(), repairNow: vi.fn(async () => undefined) };
        resolveWorkspaceId = vi.fn(async (processId: string) => (processId === 'proc-other' ? OTHER : WS));
        emit = vi.fn();
        const schedules = {
            getSchedules: () => [], getSchedule: () => undefined, registerWorkspacePath: async () => undefined,
        } as unknown as AutomationServiceDeps['manager'];
        const handle = createRpcHandler(router => registerAutomationService(router, {
            dataDir: '/nonexistent',
            store: { getWorkspaces: async () => [{ id: WS, name: 'one', rootPath: '' }, { id: OTHER, name: 'two', rootPath: '' }] } as never,
            manager: schedules,
            chats: createChatAutomations({
                crons: { store: crons, executor: executor as never, emit, resolveWorkspaceId },
                triggers: { store: triggers, manager: manager as never, emit, resolveWorkspaceId },
                wakeups: { store: wakeups, executor: wakeupExecutor },
            }),
        }));
        server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
        server = undefined;
    });

    const client = () => createCocClient(AutomationService, createCocTransport({ baseUrl }));
    const cronId = (c: CronEntry, ws = WS) => encodeAutomationId(ws, `chat-cron:${c.id}`);
    const watchId = (t: Trigger, ws = WS) => encodeAutomationId(ws, `chat-watch:${t.id}`);

    describe('chat loops', () => {
        it('lists a chat\'s loops only when asked for chats', async () => {
            const mine = makeCron({ id: 'c1' });
            crons.insert(mine);
            crons.insert(makeCron({ id: 'c2', processId: 'proc2' }));
            crons.insert(makeCron({ id: 'c3', workspaceId: OTHER, processId: 'proc-other' }));

            const byChat = (await client().listAutomations({ chatId: 'proc1' })).automations;
            expect(byChat).toHaveLength(1);
            expect(byChat[0]).toMatchObject({
                id: cronId(mine), name: 'Check the build', repoId: WS, chatId: 'proc1', state: AutomationState.ACTIVE, runCount: 2,
                action: { prompt: 'Check status' },
            });
            expect(byChat[0].triggers[0].kind).toMatchObject({ case: 'interval', value: { intervalMs: 60_000n } });
            expect(byChat[0].nextRunAt).toBeDefined();
            expect(byChat[0].expiresAt).toBeDefined();

            expect((await client().listAutomations({ repoId: WS })).automations).toEqual([]);
            const repoChats = (await client().listAutomations({ repoId: WS, includeChats: true })).automations;
            expect(repoChats.map(a => decodeAutomationId(a.id)?.scheduleId).sort()).toEqual(['chat-cron:c1', 'chat-cron:c2']);
            expect((await client().listAutomations({ includeChats: true })).automations).toHaveLength(3);
        });

        it('pauses and resumes a loop through state, arming and disarming its timer', async () => {
            const c = makeCron({ id: 'c1' });
            crons.insert(c);
            const paused = (await client().updateAutomation({
                automation: { id: cronId(c), state: AutomationState.PAUSED }, updateMask: { paths: ['state'] },
            })).automation!;
            expect(paused).toMatchObject({ state: AutomationState.PAUSED, stateReason: 'user-paused' });
            expect(executor.disarmTimer).toHaveBeenCalledWith('c1');
            expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'cron-paused' }));
            await expect(client().updateAutomation({
                automation: { id: cronId(c), state: AutomationState.PAUSED }, updateMask: { paths: ['state'] },
            })).rejects.toMatchObject({ code: Code.FailedPrecondition });

            const resumed = (await client().updateAutomation({
                automation: { id: cronId(c), state: AutomationState.ACTIVE }, updateMask: { paths: ['state'] },
            })).automation!;
            expect(resumed.state).toBe(AutomationState.ACTIVE);
            expect(executor.armTimer).toHaveBeenCalledTimes(1);
        });

        it('marks an expired loop expired instead of resuming it', async () => {
            const c = makeCron({ id: 'c1', status: 'paused', pausedReason: 'user-paused', expiresAt: new Date(Date.now() - 1000).toISOString() });
            crons.insert(c);
            await expect(client().updateAutomation({
                automation: { id: cronId(c), state: AutomationState.ACTIVE }, updateMask: { paths: ['state'] },
            })).rejects.toMatchObject({ code: Code.FailedPrecondition });
            expect(crons.getById('c1')?.status).toBe('expired');
            expect((await client().getAutomation({ id: cronId(c) })).automation).toMatchObject({ state: AutomationState.STOPPED, stateReason: 'expired' });
        });

        it('cancels a loop on delete and keeps it listed as stopped', async () => {
            const c = makeCron({ id: 'c1' });
            crons.insert(c);
            await client().deleteAutomation({ id: cronId(c) });
            expect(crons.getById('c1')?.status).toBe('cancelled');
            expect(executor.disarmTimer).toHaveBeenCalledWith('c1');
            expect((await client().getAutomation({ id: cronId(c) })).automation?.state).toBe(AutomationState.STOPPED);
        });

        it('takes only state, and refuses run and other states', async () => {
            const c = makeCron({ id: 'c1' });
            crons.insert(c);
            await expect(client().updateAutomation({
                automation: { id: cronId(c), name: 'x' }, updateMask: { paths: ['name'] },
            })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().updateAutomation({
                automation: { id: cronId(c), state: AutomationState.STOPPED }, updateMask: { paths: ['state'] },
            })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().runAutomation({ id: cronId(c) })).rejects.toMatchObject({ code: Code.FailedPrecondition });
            expect((await client().listAutomationRuns({ id: cronId(c) })).runs).toEqual([]);
        });

        it('hides another workspace\'s loop and backfills a legacy loop\'s workspace', async () => {
            crons.insert(makeCron({ id: 'c1', workspaceId: OTHER }));
            await expect(client().getAutomation({ id: encodeAutomationId(WS, 'chat-cron:c1') })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(client().deleteAutomation({ id: encodeAutomationId(WS, 'chat-cron:c1') })).rejects.toMatchObject({ code: Code.NotFound });
            expect(crons.getById('c1')?.status).toBe('active');

            crons.insert(makeCron({ id: 'legacy', workspaceId: undefined }));
            await client().getAutomation({ id: encodeAutomationId(WS, 'chat-cron:legacy') });
            expect(crons.getById('legacy')?.workspaceId).toBe(WS);
        });
    });

    describe('pull request watches', () => {
        it('creates a watch for a chat and reuses it, upgrading to conflicts in place', async () => {
            const made = (await client().createAutomation({ repoId: WS, chatId: 'proc1', automation: pullRequestDraft() })).automation!;
            expect(made).toMatchObject({ repoId: WS, chatId: 'proc1', state: AutomationState.ACTIVE });
            expect(made.triggers[0].kind).toMatchObject({ case: 'pullRequest', value: { originId: 'origin1', prId: '42', fixConflicts: false } });
            expect(manager.arm).toHaveBeenCalled();

            const again = (await client().createAutomation({ repoId: WS, chatId: 'proc1', automation: pullRequestDraft(true) })).automation!;
            expect(again.id).toBe(made.id);
            expect(again.triggers[0].kind.value).toMatchObject({ fixConflicts: true });
            expect(triggers.getAll()).toHaveLength(1);
            expect((await client().listAutomations({ chatId: 'proc1' })).automations.map(a => a.id)).toEqual([made.id]);
        });

        it('sends a one-time CI fix with run_once, without conflict authority', async () => {
            const once = (await client().createAutomation({ repoId: WS, chatId: 'proc1', runOnce: true, automation: pullRequestDraft(true) })).automation!;
            const stored = triggers.getById(decodeAutomationId(once.id)!.scheduleId.slice('chat-watch:'.length))!;
            expect(stored.status).toBe('paused');
            expect(stored.event).toMatchObject({ repairScope: 'ci' });
            expect(manager.repairNow).toHaveBeenCalledWith(stored.id);
        });

        it('rejects a chat automation without exactly one pull_request trigger, and run_once without a chat', async () => {
            await expect(client().createAutomation({ repoId: WS, chatId: 'proc1', automation: create(AutomationSchema, {}) }))
                .rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().createAutomation({ repoId: WS, runOnce: true, automation: pullRequestDraft() }))
                .rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('refuses a watch whose chat belongs to another workspace', async () => {
            await expect(client().createAutomation({ repoId: WS, chatId: 'proc-other', automation: pullRequestDraft() }))
                .rejects.toMatchObject({ code: Code.InvalidArgument });
            expect(triggers.getAll()).toHaveLength(0);
        });

        it('pauses, resumes and refuses to resume an expired watch', async () => {
            const t = makeTrigger({ id: 't1' });
            triggers.insert(t);
            const paused = (await client().updateAutomation({ automation: { id: watchId(t), state: AutomationState.PAUSED }, updateMask: { paths: ['state'] } })).automation!;
            expect(paused.state).toBe(AutomationState.PAUSED);
            expect(manager.disarm).toHaveBeenCalledWith('t1');
            const resumed = (await client().updateAutomation({ automation: { id: watchId(t), state: AutomationState.ACTIVE }, updateMask: { paths: ['state'] } })).automation!;
            expect(resumed.state).toBe(AutomationState.ACTIVE);
            expect(manager.arm).toHaveBeenCalled();

            const old = makeTrigger({ id: 't2', status: 'paused', expiresAt: new Date(Date.now() - 1000).toISOString() });
            triggers.insert(old);
            await expect(client().updateAutomation({ automation: { id: watchId(old), state: AutomationState.ACTIVE }, updateMask: { paths: ['state'] } }))
                .rejects.toMatchObject({ code: Code.FailedPrecondition });
            expect(triggers.getById('t2')?.status).toBe('expired');
        });

        it('deletes a watch, keeping one with a fix in flight disarmed', async () => {
            const idle = makeTrigger({ id: 't1' });
            const busy = makeTrigger({ id: 't2', inFlight: true });
            triggers.insert(idle);
            triggers.insert(busy);
            expect((await client().getAutomation({ id: watchId(busy) })).automation?.running).toBe(true);
            await client().deleteAutomation({ id: watchId(idle) });
            await client().deleteAutomation({ id: watchId(busy) });
            expect(triggers.getById('t1')).toBeFalsy();
            expect(triggers.getById('t2')).toMatchObject({ status: 'disarmed', inFlight: true });
        });

        it('hides bound and other workspaces\' triggers', async () => {
            triggers.insert(makeTrigger({ id: 't1', workspaceId: OTHER }));
            triggers.insert(makeTrigger({ id: 't2', binding: { kind: 'sentinel-todo' } as never }));
            await expect(client().getAutomation({ id: encodeAutomationId(WS, 'chat-watch:t1') })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(client().deleteAutomation({ id: encodeAutomationId(WS, 'chat-watch:t2') })).rejects.toMatchObject({ code: Code.NotFound });
            expect((await client().listAutomations({ repoId: WS, includeChats: true })).automations).toEqual([]);
        });
    });

    describe('chat wake-ups', () => {
        const wakeupId = (w: WakeupEntry, ws = WS) => encodeAutomationId(ws, `chat-wakeup:${w.id}`);

        it('lists pending agent wake-ups as one-time chat automations', async () => {
            const mine = makeWakeup({ id: 'wakeup_a' });
            wakeups.insert(mine);
            wakeups.insert(makeWakeup({ id: 'wakeup_fired', status: 'fired', firedAt: new Date().toISOString() }));
            wakeups.insert(makeWakeup({ id: 'usage-retry_x' }));
            wakeups.insert(makeWakeup({ id: 'restart-resume_y' }));
            wakeups.insert(makeWakeup({ id: 'wakeup_other', workspaceId: OTHER, processId: 'proc-other' }));
            wakeups.insert(makeWakeup({ id: 'wakeup_legacy', workspaceId: undefined }));

            const repoChats = (await client().listAutomations({ repoId: WS, includeChats: true })).automations;
            expect(repoChats).toHaveLength(1);
            expect(repoChats[0]).toMatchObject({
                id: wakeupId(mine), name: 'Check on the PR and report back to the user', repoId: WS, chatId: 'proc1',
                state: AutomationState.ACTIVE, action: { prompt: mine.prompt },
            });
            expect(repoChats[0].triggers[0].kind.case).toBe('once');
            expect(repoChats[0].nextRunAt).toBeDefined();

            expect((await client().listAutomations({ chatId: 'proc1' })).automations.map(a => a.id)).toEqual([wakeupId(mine)]);
            expect((await client().listAutomations({ includeChats: true })).automations.map(a => decodeAutomationId(a.id)?.scheduleId).sort())
                .toEqual(['chat-wakeup:wakeup_a', 'chat-wakeup:wakeup_other']);
        });

        it('lists a project orchestrator\'s wake-up under its project', async () => {
            const project = 'group-abc';
            const w = makeWakeup({ id: 'wakeup_p', workspaceId: project, processId: 'orch1' });
            wakeups.insert(w);
            const listed = (await client().listAutomations({ projectId: project, projectOnly: true, includeChats: true })).automations;
            expect(listed).toHaveLength(1);
            expect(listed[0]).toMatchObject({ id: wakeupId(w, project), projectId: project, repoId: '', chatId: 'orch1' });
        });

        it('cancels a wake-up on delete, disarming its timer', async () => {
            const w = makeWakeup({ id: 'wakeup_a' });
            wakeups.insert(w);
            await client().deleteAutomation({ id: wakeupId(w) });
            expect(wakeups.getById('wakeup_a')?.status).toBe('cancelled');
            expect(scheduler.cancel).toHaveBeenCalledWith('wakeup:wakeup_a');
            expect((await client().listAutomations({ repoId: WS, includeChats: true })).automations).toEqual([]);
            // Deleting it again is a quiet no-op; getting it shows it stopped.
            await client().deleteAutomation({ id: wakeupId(w) });
            expect((await client().getAutomation({ id: wakeupId(w) })).automation).toMatchObject({ state: AutomationState.STOPPED, stateReason: 'cancelled' });
        });

        it('refuses pause, internal wake-ups and other workspaces', async () => {
            const w = makeWakeup({ id: 'wakeup_a' });
            wakeups.insert(w);
            wakeups.insert(makeWakeup({ id: 'usage-retry_x' }));
            await expect(client().updateAutomation({
                automation: { id: wakeupId(w), state: AutomationState.PAUSED }, updateMask: { paths: ['state'] },
            })).rejects.toMatchObject({ code: Code.FailedPrecondition });
            await expect(client().deleteAutomation({ id: encodeAutomationId(WS, 'chat-wakeup:usage-retry_x') })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(client().deleteAutomation({ id: wakeupId(w, OTHER) })).rejects.toMatchObject({ code: Code.NotFound });
            expect(wakeups.getById('usage-retry_x')?.status).toBe('pending');
            expect(wakeups.getById('wakeup_a')?.status).toBe('pending');
        });
    });
});

describe('prRepairGaveUp', () => {
    it('flags statuses that need a person, not in-progress ones', () => {
        expect(prRepairGaveUp('Conflict repair retry budget exhausted; human action required')).toBe(true);
        expect(prRepairGaveUp('Conflict repair produced no new head or an ambiguous resolution; human action required')).toBe(true);
        expect(prRepairGaveUp('Repairing confirmed merge conflict')).toBe(false);
        expect(prRepairGaveUp('Waiting for current-head CI')).toBe(false);
        expect(prRepairGaveUp(undefined)).toBe(false);
    });
});

