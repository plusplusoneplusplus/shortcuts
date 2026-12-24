/**
 * Pull request watches with coc-server keeping their timers
 * (`COC_STORE_OWNER_PR_WATCHES=server`), and the same with Node doing it: what
 * came due while the server was down is looked at when it is back. No GitHub is
 * signed in there, so a look ends in an error, which both must record the same way.
 * With a made-up GitHub, both must read the same things and judge them alike.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AutomationService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { TriggerStore } from '../../src/server/triggers/trigger-store';
import type { Trigger } from '../../src/server/triggers/trigger-types';
import { GITHUB_TOKEN, startFakeGitHub, type FakePull } from '../helpers/fake-github';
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

    it('reads and judges a pull request like the Node server', async () => {
        const pull = (number: number, over: Partial<FakePull> = {}): FakePull => ({
            number, title: `Change ${number}`, head: String(number).repeat(40), base: 'f'.repeat(40), diff: '', createdAt: '2026-03-01T00:00:00Z', ...over,
        });
        const remote = 'https://github.com/acme/app.git';
        const look = async (owner: string) => {
            const github = await startFakeGitHub([
                pull(1), pull(2, { state: 'closed', merged: true }), pull(3, { mergeable: false }), pull(4, { ci: 'broken' }), pull(5, { ci: 'network' }), pull(6, { mergeable: false }),
            ], {});
            const env = { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_PR_WATCHES: owner, COC_TEST_GITHUB_API: github.url };
            let front = await startRustFront('127.0.0.1', env);
            const { dataDir } = front;
            const use = <T>(work: (watches: TriggerStore) => T): T => {
                const db = new NativeDatabase(path.join(dataDir, 'processes.db'));
                try {
                    return work(new TriggerStore(db));
                } finally {
                    db.close();
                }
            };
            try {
                const root = path.join(dataDir, 'app');
                fs.mkdirSync(root);
                execFileSync('git', ['init', '-q'], { cwd: root });
                execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: root });
                await createClient(ProjectService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' })).createRepo({ id: REPO, rootPath: root, name: 'app' });
                await front.kill();
                fs.writeFileSync(path.join(dataDir, 'providers.json'), JSON.stringify({ providers: { github: { token: GITHUB_TOKEN } } }));
                const originId = resolveCanonicalOriginId({ remoteUrl: remote, workspaceId: REPO });
                const ids = ['1', '2', '3', '4', '5', '6', '9'];
                use(watches => {
                    for (const prId of ids) {
                        const row = watch(prId, -1000);
                        watches.insert({ ...row, event: { ...row.event, originId, prId, ...(prId === '3' ? { repairScope: 'ci-and-conflicts' } : {}) } } as Trigger);
                    }
                });
                github.takeRequests();
                front = await startRustFront('127.0.0.1', env, false, dataDir);
                const read = () => use(watches => ids.map(id => watches.getById(id)!));
                await vi.waitFor(() => {
                    for (const row of read()) {expect(row.status !== 'active' || (row.lastTickAt ?? '') !== '' || JSON.stringify(row.event).includes('Provider read failed'), JSON.stringify(row)).toBe(true);}
                    // Sending a fix fails, since the chats do not exist; it is tried again later.
                    for (const row of read().slice(2, 4)) {expect(row.event).toHaveProperty('repairDelivery.retryAt');}
                }, { timeout: 60_000, interval: 100 });
                const named = JSON.stringify(read()).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'UUID').replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, 'TIME').replace(/"retryAt":\d+/g, '"retryAt":0');
                return { rows: JSON.parse(named) as Trigger[], requests: github.takeRequests() };
            } finally {
                await front.close();
                await github.close();
            }
        };
        const [server, node] = await Promise.all([look('server'), look('node')]);
        expect(server).toEqual(node);
        expect(node.rows.map(({ status }) => status)).toEqual(['active', 'disarmed', 'active', 'active', 'active', 'active', 'active']);
        expect(node.requests).toContainEqual(expect.stringContaining('/actions/runs/5/rerun-failed-jobs'));
        expect(JSON.stringify(node.rows[3])).toContain('é is wrong');
        expect(JSON.stringify(node.rows[2])).toContain('conflict');
    }, 120_000);
});
