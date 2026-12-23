/**
 * Pull request watches with coc-server keeping their timers
 * (`COC_STORE_OWNER_PR_WATCHES=server`), and the same with Node doing it: what
 * came due while the server was down is looked at when it is back. No GitHub is
 * signed in here, so a look ends in an error, which both must record the same way.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AutomationService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { TriggerStore } from '../../src/server/triggers/trigger-store';
import type { Trigger } from '../../src/server/triggers/trigger-types';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const REPO = 'ws-watches';
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const watch = (id: string, due: number, over: Partial<Trigger> = {}): Trigger => ({
    id, workspaceId: REPO, processId: `chat-${id}`, status: 'active', inFlight: false, createdAt: at(0), expiresAt: at(86_400_000), lastTickAt: null, nextTickAt: at(due), revision: 1,
    event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'gh_nobody_nothing', prId: '1', pollIntervalMs: 3_600_000, lastSeenChecks: {} },
    action: { type: 'send-message', processId: `chat-${id}`, prompt: 'Fix it', mode: 'autopilot' }, ...over,
});

describe.skipIf(why !== undefined)(`Rust front pull request watches${why ? ` [skipped: ${why}]` : ''}`, () => {
    const ended: Record<string, unknown> = {};

    describe.each(['server', 'node'])('owner %s', owner => {
        const ENV = { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_PR_WATCHES: owner };
        const start = (dataDir?: string) => startRustFront('127.0.0.1', ENV, false, dataDir);
        let front: RustFront;

        function rows<T>(use: (watches: TriggerStore) => T): T {
            const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
            try {
                return use(new TriggerStore(db));
            } finally {
                db.close();
            }
        }
        const transport = () => createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' });

        beforeAll(async () => {
            front = await start();
            await createClient(ProjectService, transport()).createRepo({ id: REPO, rootPath: front.dataDir, name: 'watches' });
            await front.kill();
            rows(watches => {
                for (const entry of [watch('due', -1000), watch('old', -1000, { expiresAt: at(-1) }), watch('later', 3_600_000), watch('paused', -1000, { status: 'paused' })]) {watches.insert(entry);}
            });
            front = await start(front.dataDir);
        }, 180_000);
        afterAll(() => front?.close());

        it('looks at what is due, and records how it went', async () => {
            const read = () => rows(watches => Object.fromEntries(['due', 'old', 'later', 'paused'].map(id => {
                const { status, event, inFlight, revision, nextTickAt } = watches.getById(id)!;
                return [id, { status, event, inFlight, revision, waits: nextTickAt !== null && Date.parse(nextTickAt) > Date.now() }];
            })));
            await vi.waitFor(() => {
                const { due, old } = read();
                expect(due.waits).toBe(true);
                expect(old.status).toBe('expired');
            }, { timeout: 60_000, interval: 100 });
            ended[owner] = read();
            expect(ended[owner]).toMatchObject({ due: { status: 'active', event: { repairStatus: expect.stringContaining('Provider read failed') } }, later: { status: 'active' }, paused: { status: 'paused', waits: false } });
            if (ended.node) {expect(ended.server).toEqual(ended.node);}
        }, 90_000);

        it('goes by a delete from the app', async () => {
            const automations = createClient(AutomationService, transport());
            const { automations: listed } = await automations.listAutomations({ repoId: REPO, includeChats: true });
            expect(listed.length).toBeGreaterThan(0);
            for (const { id } of listed) {await automations.deleteAutomation({ id });}
            expect(rows(watches => watches.getActive())).toEqual([]);
        }, 30_000);
    });
});
