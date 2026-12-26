/**
 * A chat's own automations (`AutomationService`: crons, wake-ups and pull
 * request watches) answered by coc-server. A call that reaches Node first
 * (`?node`: phones and other computers do) must get the same answer, byte for
 * byte. Each change is made both ways, on two rows that are the same but for
 * their ids.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encodeAutomationId } from '@plusplusoneplusplus/coc-api';
import { DocumentCollection, NativeCronStore, NativeDatabase, NativeWakeupStore, PullRequestChatBindingStore } from '@plusplusoneplusplus/coc-native';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { TriggerStore } from '../../src/server/triggers/trigger-store';
import type { CronEntry } from '../../src/server/cron/cron-types';
import type { WakeupEntry } from '../../src/server/cron/wakeup-types';
import type { Trigger } from '../../src/server/triggers/trigger-types';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const REPO = 'ws-chat-automations';
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const HOUR = 3_600_000;
const FAR = at(24 * HOUR);
const NOW = at(0);

const cron = (id: string, over: Partial<CronEntry> = {}): CronEntry => ({
    id, processId: 'chat-a', description: 'Look é 😀', intervalMs: HOUR, status: 'active', createdAt: NOW, lastTickAt: null, nextTickAt: FAR,
    tickCount: 0, consecutiveFailures: 0, expiresAt: FAR, pausedReason: null, prompt: 'Check', model: null, workspaceId: REPO, ...over,
});
const wakeup = (id: string, over: Partial<WakeupEntry> = {}): WakeupEntry => ({
    id, processId: 'chat-a', prompt: 'Go on', model: null, status: 'pending', createdAt: NOW, firesAt: FAR, firedAt: null, failureReason: null, workspaceId: REPO, ...over,
});
const watch = (id: string, over: Partial<Trigger> = {}, event: object = {}): Trigger => ({
    id, workspaceId: REPO, processId: 'chat-b', status: 'active', inFlight: false, createdAt: NOW, expiresAt: FAR, lastTickAt: null, nextTickAt: FAR, revision: 1,
    event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'gh_nobody_nothing', prId: '1', pollIntervalMs: HOUR, lastSeenChecks: {}, ...event },
    action: { type: 'send-message', processId: 'chat-b', prompt: 'Fix it', mode: 'autopilot' }, ...over,
} as Trigger);

const ORIGIN = resolveCanonicalOriginId({ remoteUrl: 'https://github.com/acme/app.git', workspaceId: REPO });
/** Chats with the pull request they own; those of the sandbox own none yet. */
const OWNERS = [['maker', REPO, '21'], ['maker2', REPO, '22'], ['guest', 'sandbox-s1', ''], ['guest2', 'sandbox-s1', '']];

const CRONS = [
    cron('plain'), cron('ran', { lastTickAt: NOW, tickCount: 3, consecutiveFailures: 1, model: 'opus' }),
    cron('off', { status: 'paused', pausedReason: 'auto-paused: process failed', nextTickAt: null }), cron('paused', { status: 'paused', nextTickAt: null }),
    cron('over', { status: 'expired', nextTickAt: null }), cron('elsewhere', { workspaceId: 'ws-other' }),
    cron('old-paused', { status: 'paused', expiresAt: at(-1), nextTickAt: null }), cron('old-paused2', { status: 'paused', expiresAt: at(-1), nextTickAt: null }),
    cron('twin'), cron('twin2'),
];
const WAKEUPS = [
    wakeup('plain'), wakeup('long', { prompt: `\n  ${'é😀x'.repeat(40)}\nmore` }), wakeup('blank', { prompt: ' \n ' }), wakeup('fired', { status: 'fired', firedAt: NOW, model: 'm' }),
    wakeup('failed', { status: 'failed', firedAt: NOW, failureReason: 'no such chat' }), wakeup('usage-retry_x'), wakeup('elsewhere', { workspaceId: 'ws-other' }),
    wakeup('twin'), wakeup('twin2'),
];
const WATCHES = [
    watch('plain'), watch('off', { status: 'paused' }), watch('conflicts', {}, { repairScope: 'ci-and-conflicts', repairStatus: 'Human action required: rebase' }),
    watch('done', { status: 'disarmed', outcome: 'merged' } as Partial<Trigger>), watch('twin'), watch('twin2'),
];

describe.skipIf(why !== undefined)(`Rust front chat automations${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;

    function rows<T>(use: (crons: NativeCronStore<CronEntry>, wakeups: NativeWakeupStore<WakeupEntry>, watches: TriggerStore) => T): T {
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        try {
            return use(new NativeCronStore<CronEntry>(db), new NativeWakeupStore<WakeupEntry>(db), new TriggerStore(db));
        } finally {
            db.close();
        }
    }

    /** `?node` sends a request through Node. */
    async function post(service: string, method: string, request: object, node = false): Promise<string> {
        const answer = await fetch(`${front.url}/rpc/coc.v1.${service}/${method}${node ? '?node' : ''}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
        });
        return `${answer.status} ${await answer.text()}`;
    }
    const call = (method: string, request: object, node = false) => post('AutomationService', method, request, node);

    beforeAll(async () => {
        const start = (dataDir?: string) => startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_CHAT_TIMERS: 'server', COC_STORE_OWNER_PR_WATCHES: 'server', COC_STORE_OWNER_SCHEDULES: 'server',
            COC_SERVICE_OWNER_AUTOMATION_SERVICE: 'server',
        }, false, dataDir, ['cron:', '  enabled: true']);
        front = await start();
        for (const id of [REPO, 'ws-other']) {expect(await post('ProjectService', 'CreateRepo', { id, rootPath: path.join(front.dataDir, 'repos'), name: id })).toMatch(/^200/);}
        await front.kill();
        rows((crons, wakeups, watches) => {
            for (const entry of CRONS) {crons.insert(entry);}
            for (const entry of WAKEUPS) {wakeups.insert(entry);}
            for (const entry of WATCHES) {watches.insert(entry);}
        });
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        for (const [id, workspace, pr] of OWNERS) {
            db.prepare("INSERT INTO processes (id, type, prompt_preview, full_prompt, status, start_time, workspace_id, metadata, working_directory) VALUES (?, 'chat', '', '', 'completed', ?, ?, ?, ?)")
                .run(`queue_${id}`, NOW, workspace, JSON.stringify({ type: 'chat', workspaceId: workspace }), front.dataDir);
            if (pr) {new PullRequestChatBindingStore(db).bind(ORIGIN, pr, id);}
        }
        const sandbox = { id: 's1', title: 'S', status: 'ready', branch: 'coc/s1', rootPath: path.join(front.dataDir, 's1'), workspaceId: 'sandbox-s1', createdAt: NOW, repos: [{ name: 'app', url: 'https://github.com/acme/app.git', path: path.join(front.dataDir, 's1', 'app') }] };
        new DocumentCollection(db, 'sandboxes').put('_server', 's1', sandbox);
        db.close();
        front = await start(front.dataDir);
        // Until then the lists leave them out.
        await vi.waitFor(() => { for (const on of [/chat timers: \d/, /pull request watches: \d/]) {expect(front.log()).toMatch(on);} }, 30_000);
        expect(await call('CreateAutomation', { repoId: REPO, automation: { name: 'Daily', action: { prompt: 'go' }, triggers: [{ cron: { expression: '0 3 1 1 *' } }] } })).toMatch(/^200/);
    }, 180_000);
    afterAll(() => front?.close());

    it('reads them, directly and through Node', async () => {
        const reads: [string, object][] = [
            ['ListAutomations', { repoId: REPO, includeChats: true }], ['ListAutomations', { includeChats: true }], ['ListAutomations', { repoId: REPO }],
            ...['chat-a', 'chat-b', 'nobody'].flatMap((chatId): [string, object][] => [['ListAutomations', { chatId }], ['ListAutomations', { repoId: REPO, chatId }]]),
            ...[...CRONS.map(({ id }) => `chat-cron:${id}`), ...WAKEUPS.map(({ id }) => `chat-wakeup:${id}`), ...WATCHES.map(({ id }) => `chat-watch:${id}`), 'chat-cron:none', 'chat-watch:']
                .flatMap((key): [string, object][] => ['GetAutomation', 'ListAutomationRuns'].map(method => [method, { id: encodeAutomationId(REPO, key) }])),
        ];
        for (const [method, request] of reads) {
            expect(await call(method, request), `${method} ${JSON.stringify(request)}`).toBe(await call(method, request, true));
        }
        const { automations } = JSON.parse((await call('ListAutomations', { repoId: REPO, includeChats: true })).slice(4));
        // The schedule, every cron and watch of the repo, and the wake-ups that wait.
        expect(automations).toHaveLength(1 + 9 + 5 + WATCHES.length);
    }, 60_000);

    it('changes them', async () => {
        /** What a change answers and leaves, with ids and times named. */
        const change = async (kind: string, id: string, method: string, over: object, node: boolean) => {
            const key = encodeAutomationId(REPO, `chat-${kind}:${id}`);
            const answer = await call(method, method === 'UpdateAutomation' ? { automation: { id: key, ...over }, updateMask: Object.keys(over).join() } : { id: key }, node);
            const row = rows((crons, wakeups, watches) => (kind === 'cron' ? crons : kind === 'wakeup' ? wakeups : watches).getById(id));
            return `${answer}\n${JSON.stringify(row)}`.replaceAll(key, 'KEY').replaceAll(`"${id}"`, '"ID"')
                .replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, value => value === FAR ? 'FAR' : Math.abs(Date.parse(value) - Date.now() - HOUR) < 60_000 ? 'NEXT' : 'TIME');
        };
        const state = (name: string) => ['UpdateAutomation', { state: `AUTOMATION_STATE_${name}` }] as const;
        const steps = [state('PAUSED'), state('PAUSED'), state('ACTIVE'), state('ACTIVE'), state('STOPPED'), ['UpdateAutomation', { name: 'x' }], ['RunAutomation', {}], ['DeleteAutomation', {}], state('ACTIVE'), ['DeleteAutomation', {}]] as const;
        for (const [kind, id] of [['cron', 'twin'], ['cron', 'old-paused'], ['wakeup', 'twin'], ['watch', 'twin']]) {
            for (const [index, [method, over]] of steps.entries()) {
                const server = await change(kind, id, method, over, false);
                expect(server, `${kind} ${index} ${method}`).toBe(await change(kind, `${id}2`, method, over, true));
            }
        }
        expect(rows((crons, wakeups, watches) => [crons.getById('twin')?.status, wakeups.getById('twin')?.status, watches.getById('twin') ?? null])).toEqual(['cancelled', 'cancelled', null]);
    }, 60_000);

    it('creates pull request watches', async () => {
        /** What a request for a chat answers and leaves; the call through Node is for the chat's twin. */
        const create = async (chat: string, pr: string, over: object, node: boolean) => {
            const [name, number] = node ? [`${chat}2`, String(Number(pr) + 1)] : [chat, pr];
            const pullRequest = { originId: ORIGIN, prId: pr && number, fixConflicts: 'wide' in over };
            const answer = await call('CreateAutomation', {
                repoId: REPO, chatId: `queue_${name}`, automation: { triggers: [{ pullRequest }] }, ...over, wide: undefined,
            }, node);
            const left = rows((crons, wakeups, watches) => watches.getAll().filter(({ processId }) => processId === `queue_${name}`));
            const id = left[0]?.id ?? 'none';
            return `${answer}\n${JSON.stringify(left)}`.replaceAll(encodeAutomationId(left[0]?.workspaceId ?? REPO, `chat-watch:${id}`), 'KEY').replaceAll(id, 'ID')
                .replaceAll(`queue_${name}"`, 'queue_CHAT"')
                // Before the numbers: a time can hold one that looks like a pull request's.
                .replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, value => `+${Math.round((Date.parse(value) - Date.now()) / 60_000)}min`)
                .replace(/\b([234])[12]\b/g, 'PR$1');
        };
        const cases: [string, string, object][] = [
            ['maker', '21', {}], ['maker', '21', {}], ['maker', '21', { wide: true }], ['maker', '21', { runOnce: true }], ['maker', '', {}], ['maker', '31', {}],
            ['maker', '21', { repoId: 'ws-other' }], ['maker', '21', { automation: { triggers: [] } }], ['maker', '21', { automation: undefined }], ['maker', '21', { validateOnly: true }],
            ['nobody', '21', {}], ['guest', '41', { repoId: 'sandbox-s1' }], ['guest', '41', { repoId: 'sandbox-s1', runOnce: true }], ['guest', '21', { repoId: 'sandbox-s1' }],
        ];
        for (const [chat, pr, over] of cases) {
            const server = await create(chat, pr, over, false);
            expect(server, `${chat} ${pr} ${JSON.stringify(over)}`).toBe(await create(chat, pr, over, true));
        }
        const made = rows((crons, wakeups, watches) => watches.getAll().filter(({ event }) => event.type === 'condition-monitor' && event.originId === ORIGIN));
        expect(made.map(({ processId }) => processId).sort()).toEqual(['queue_guest', 'queue_guest2', 'queue_maker', 'queue_maker2']);
    }, 60_000);
});
