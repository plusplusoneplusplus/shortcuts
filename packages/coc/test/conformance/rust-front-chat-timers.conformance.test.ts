/**
 * Crons and wake-ups with coc-server keeping their timers
 * (`COC_STORE_OWNER_CHAT_TIMERS=server`), and the same with Node doing it:
 * what came due while the server was down fires at the next start, once, and
 * the rows say how it went. No agent is installed here, so every message ends
 * in an error, which both must record the same way.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AutomationService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { NativeCronStore, NativeDatabase, NativeWakeupStore } from '@plusplusoneplusplus/coc-native';
import type { CronEntry } from '../../src/server/cron/cron-types';
import type { WakeupEntry } from '../../src/server/cron/wakeup-types';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const REPO = 'ws-timers';
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

const cron = (id: string, due: number, over: Partial<CronEntry> = {}): CronEntry => ({
    id, processId: `chat-${id}`, description: id, intervalMs: 3_600_000, status: 'active', createdAt: at(0), lastTickAt: null, nextTickAt: at(due),
    tickCount: 0, consecutiveFailures: 0, expiresAt: at(86_400_000), pausedReason: null, prompt: 'Check', model: null, workspaceId: REPO, ...over,
});
const wakeup = (id: string, due: number): WakeupEntry => ({
    id, processId: `chat-${id}`, prompt: id === 'wakeup_waiting' ? 'Wait for it' : 'Go on', model: null, status: 'pending', createdAt: at(0), firesAt: at(due), firedAt: null, failureReason: null, workspaceId: REPO,
});

describe.skipIf(why !== undefined)(`Rust front chat timers${why ? ` [skipped: ${why}]` : ''}`, () => {
    const ended: Record<string, unknown> = {};

    describe.each(['server', 'node', 'delivery'])('owner %s', owner => {
        // With `delivery`, coc-server sends the messages too.
        const ENV = {
            COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_CHAT_TIMERS: owner === 'node' ? 'node' : 'server',
            ...(owner === 'delivery' ? { COC_STORE_OWNER_QUEUE: 'server', COC_STORE_OWNER_CHAT_DELIVERY: 'server' } : {}),
        };
        const start = (dataDir?: string) => startRustFront('127.0.0.1', ENV, false, dataDir, ['cron:', '  enabled: true']);
        let front: RustFront;

        function rows<T>(use: (crons: NativeCronStore<CronEntry>, wakeups: NativeWakeupStore<WakeupEntry>, db: NativeDatabase) => T): T {
            const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
            try {
                return use(new NativeCronStore<CronEntry>(db), new NativeWakeupStore<WakeupEntry>(db), db);
            } finally {
                db.close();
            }
        }
        const automations = () => createClient(AutomationService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));

        beforeAll(async () => {
            front = await start();
            await createClient(ProjectService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }))
                .createRepo({ id: REPO, rootPath: front.dataDir, name: 'timers' });
            await front.kill();
            rows((crons, wakeups, db) => {
                const chat = db.prepare("INSERT INTO processes (id, type, prompt_preview, full_prompt, status, start_time, workspace_id, working_directory, metadata) VALUES (?, 'chat', '', '', ?, ?, ?, ?, ?)");
                const metadata = JSON.stringify({ type: 'chat', workspaceId: REPO });
                for (const [id, status] of [['due', 'completed'], ['broken', 'failed'], ['late', 'completed']]) {chat.run(`chat-${id}`, status, at(0), REPO, front.dataDir, metadata);}
                for (const entry of [cron('due', -1000), cron('broken', -1000), cron('old', -1000, { expiresAt: at(-1) }), cron('later', 3_600_000)]) {crons.insert(entry);}
                for (const entry of [wakeup('late', -1000), wakeup('gone', 4000), wakeup('restart-resume_x', -1000), wakeup('wakeup_waiting', 3_600_000)]) {wakeups.insert(entry);}
            });
            front = await start(front.dataDir);
        }, 180_000);
        afterAll(() => front?.close());

        it('fires what is due, and records how it went', async () => {
            const read = () => rows((crons, wakeups) => ({
                crons: Object.fromEntries(['due', 'broken', 'old', 'later'].map(id => {
                    const { status, tickCount, consecutiveFailures, pausedReason, nextTickAt } = crons.getById(id)!;
                    return [id, { status, tickCount, consecutiveFailures, pausedReason, waits: nextTickAt !== null && Date.parse(nextTickAt) > Date.now() }];
                })),
                wakeups: Object.fromEntries(['late', 'gone', 'restart-resume_x', 'wakeup_waiting'].map(id => {
                    const { status, failureReason, firedAt } = wakeups.getById(id)!;
                    return [id, { status, failureReason, fired: firedAt !== null }];
                })),
            }));
            await vi.waitFor(() => {
                const { crons, wakeups } = read();
                expect(crons.due.waits).toBe(true);
                expect(crons.old.status).toBe('expired');
                expect(crons.broken.status).toBe('paused');
                expect([wakeups.late.status, wakeups.gone.status, wakeups['restart-resume_x'].status]).not.toContain('pending');
            }, { timeout: 60_000, interval: 100 });
            ended[owner] = read();
            expect(ended[owner]).toMatchObject({
                crons: { due: { status: 'active' }, broken: { pausedReason: 'auto-paused: process failed' }, later: { status: 'active', tickCount: 0 } },
                wakeups: { 'restart-resume_x': { status: 'cancelled' }, wakeup_waiting: { status: 'pending' } },
            });
            if (ended.node) {expect(ended[owner === 'node' ? 'server' : owner]).toEqual(ended.node);}
        }, 90_000);

        it('goes by a cancel from the app', async () => {
            const { automations: listed } = await automations().listAutomations({ repoId: REPO, includeChats: true });
            const id = (name: string) => listed.find(automation => automation.name === name)!.id;
            await automations().deleteAutomation({ id: id('Wait for it') });
            await automations().deleteAutomation({ id: id('later') });
            expect(rows((crons, wakeups) => [crons.getById('later')?.status, wakeups.getById('wakeup_waiting')?.status])).toEqual(['cancelled', 'cancelled']);
        }, 30_000);
    });
});
