/**
 * Pull request watches behind coc-server, which keeps their timers: what came
 * due while the server was down is looked at when it is back. No GitHub is
 * signed in there, so a look ends in an error that is recorded. With a made-up
 * GitHub the pull requests are read and judged.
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
import { everythingInRust } from '../helpers/rust-switches';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const REPO = 'ws-watches';
const SETUPS = [
    ['a Node server', { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_PR_WATCHES: 'server' }],
    ['no Node server', { ...everythingInRust(true), COC_SERVER_WITHOUT_NODE: '1' }],
] as const;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const watch = (id: string, due: number, over: Partial<Trigger> = {}): Trigger => ({
    id, workspaceId: REPO, processId: `chat-${id}`, status: 'active', inFlight: false, createdAt: at(0), expiresAt: at(86_400_000), lastTickAt: null, nextTickAt: at(due), revision: 1,
    event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'gh_nobody_nothing', prId: '1', pollIntervalMs: 3_600_000, lastSeenChecks: {} },
    action: { type: 'send-message', processId: `chat-${id}`, prompt: 'Fix it', mode: 'autopilot' }, ...over,
});

describe.skipIf(why !== undefined).each(SETUPS)(`Rust front pull request watches with %s${why ? ` [skipped: ${why}]` : ''}`, (_, watches) => {
    describe('after a restart', () => {
        const start = (dataDir?: string) => startRustFront('127.0.0.1', watches, false, dataDir);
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
            expect(read()).toMatchObject({ due: { status: 'active', event: { repairStatus: expect.stringContaining('Could not read the pull request') } }, later: { status: 'active' }, paused: { status: 'paused', waits: false } });
        }, 90_000);

        it('goes by a delete from the app', async () => {
            const automations = createClient(AutomationService, transport());
            const { automations: listed } = await automations.listAutomations({ repoId: REPO, includeChats: true });
            expect(listed.length).toBeGreaterThan(0);
            for (const { id } of listed) {await automations.deleteAutomation({ id });}
            expect(rows(watches => watches.getActive())).toEqual([]);
        }, 30_000);
    });

    it('reads and judges pull requests', async () => {
        const pull = (number: number, over: Partial<FakePull> = {}): FakePull => ({
            number, title: `Change ${number}`, head: String(number).repeat(40), base: 'f'.repeat(40), diff: '', createdAt: '2026-03-01T00:00:00Z', ...over,
        });
        const remote = 'https://github.com/acme/app.git';
        const look = async () => {
            const github = await startFakeGitHub([
                pull(1), pull(2, { state: 'closed', merged: true }), pull(3, { mergeable: false }), pull(4, { ci: 'broken' }), pull(5, { ci: 'network' }), pull(6, { mergeable: false }),
            ], {});
            const env = { ...watches, COC_TEST_GITHUB_API: github.url };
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
                    for (const row of read()) {expect(row.status !== 'active' || (row.lastTickAt ?? '') !== '' || JSON.stringify(row.event).includes('Could not read the pull request'), JSON.stringify(row)).toBe(true);}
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
        const { rows, requests } = await look();
        expect(rows.map(({ status }) => status)).toEqual(['active', 'disarmed', 'active', 'active', 'active', 'active', 'active']);
        const events = Object.fromEntries(rows.map(({ id, event }) => [id, event]));
        const key = (number: number) => JSON.stringify(['github', 'github.com', 'acme/app', number]);
        const checked = { 'check-11': 'success', 'check-12': 'running', 'status-21': 'success' };
        expect(events[1]).toMatchObject({ lastSeenChecks: checked, attemptSha: '1'.repeat(40), attemptCount: 0, prKey: key(1) });
        expect(events[1]).not.toHaveProperty('repairStatus');
        expect(events[3]).toMatchObject({
            lastSeenChecks: checked, attemptCount: 0, conflictAwaitingHead: '3'.repeat(40),
            conflictAttempts: { [JSON.stringify([key(3), '3'.repeat(40), 'f'.repeat(40)])]: 1 },
            repairDelivery: { state: 'pending', attempts: 1, prAutoFix: { kind: 'conflict', prNumber: '3', prUrl: 'https://github.com/acme/app/pull/3' }, prompt: expect.stringContaining('PR #3 has a confirmed merge conflict') },
        });
        expect(events[4]).toMatchObject({
            lastSeenChecks: { 'check-4': 'failure', 'status-21': 'success' }, attemptCount: 1,
            repairDelivery: { state: 'pending', attempts: 1, headSha: '4'.repeat(40), prAutoFix: { kind: 'ci', prNumber: '4', failingChecks: 1 }, prompt: expect.stringContaining('é is wrong') },
        });
        const rerun = 'Re-ran 1 job that failed on CI infrastructure (network timeout)';
        expect(events[5]).toMatchObject({ attemptCount: 0, repairStatus: rerun, infraReruns: { runs: { 'github.com/acme/app/5': 1 }, note: rerun } });
        expect(events[6]).toMatchObject({ attemptCount: 0, repairStatus: 'Merge conflict requires explicit conflict repair authorization' });
        expect(events[9]).toMatchObject({ lastSeenChecks: {}, repairStatus: expect.stringContaining('Could not read the pull request') });
        expect(rows.filter(({ inFlight }) => inFlight).map(({ id }) => id)).toEqual(['3', '4']);
        expect(requests.filter(request => !request.startsWith('GET '))).toEqual([expect.stringContaining('/actions/runs/5/rerun-failed-jobs')]);
    }, 120_000);
});
