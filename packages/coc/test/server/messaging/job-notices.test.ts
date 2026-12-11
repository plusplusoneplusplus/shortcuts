import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toQueueProcessId, type ProcessStore, type QueuedTask } from '@plusplusoneplusplus/forge';
import type { InboundWAMessage } from '@plusplusoneplusplus/coc-connector/whatsapp';
import { MessagingJobNotices, formatJobNotice, type JobNoticeTransport, type MessagingJobOrigin } from '../../../src/server/messaging/job-notices';
import { AskUserQuestionRelayHub } from '../../../src/server/messaging/ask-user-relay';
import { WhatsAppBindings } from '../../../src/server/messaging/whatsapp-bindings';
import { createWhatsAppNoticeTransport, createWhatsAppQuestionTransport } from '../../../src/server/messaging/whatsapp-answer-relay';
import { WhatsAppCommandRouter, type WhatsAppRouterDeps } from '../../../src/server/messaging/whatsapp-command-router';
import { WhatsAppNotConnectedError } from '../../../src/server/messaging/whatsapp-messaging-manager';
import { TeamsAnswerRelay, teamsQuestionChatKey } from '../../../src/server/messaging/teams-answer-relay';
import { TeamsCommandRouter } from '../../../src/server/messaging/teams-command-router';
import { TeamsMessageNotSentError } from '../../../src/server/messaging/teams-messaging-manager';
import { DelegatedJobStore } from '../../../src/server/delegation/delegated-job-store';
import { getRepoDataPath } from '../../../src/server/paths';
import { atomicWriteJsonUnique } from '../../../src/server/shared/fs-utils';
import { sharedTestDatabase } from '../../helpers/test-database';

vi.mock('../../../src/server/shared/fs-utils', async importOriginal => {
    const actual = await importOriginal<typeof import('../../../src/server/shared/fs-utils')>();
    return { ...actual, atomicWriteJsonUnique: vi.fn(actual.atomicWriteJsonUnique) };
});

const WS = 'ws-a';
const JOB = toQueueProcessId('job-task');
const GROUP = 'group@g.us';

type Queue = EventEmitter & { getTask: (id: string) => QueuedTask | undefined; getAll: () => QueuedTask[] };

function makeQueue(tasks: QueuedTask[] = []): Queue {
    return Object.assign(new EventEmitter(), {
        getTask: (id: string) => tasks.find(task => task.id === id),
        getAll: () => tasks,
    });
}

function terminal(queue: Queue, id: string, status: 'completed' | 'failed' | 'cancelled', processId = JOB): void {
    const event = status === 'completed' ? 'taskCompleted' : status === 'failed' ? 'taskFailed' : 'taskCancelled';
    queue.emit(event, { id, repoId: WS, processId, status } as QueuedTask);
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('MessagingJobNotices', () => {
    let dataDir: string;
    let processes: Map<string, any>;
    let store: Pick<ProcessStore, 'getProcess' | 'getWorkspaces'>;
    let queue: Queue;
    let hubs: MessagingJobNotices[];
    let posted: Array<{ chatKey: string; text: string; processId: string }>;
    let online: boolean;
    let delegatedJobs: DelegatedJobStore | undefined;

    const transport = (platform: 'whatsapp' | 'teams' = 'whatsapp'): JobNoticeTransport => ({
        platform,
        connected: () => online,
        post: async (chatKey, notice) => {
            const { line, detail } = formatJobNotice(notice);
            posted.push({ chatKey, text: detail ? `${line}\n${detail}` : line, processId: notice.processId });
            return `notice-${posted.length}`;
        },
    });
    const makeHub = () => {
        const hub = new MessagingJobNotices({ dataDir, store, queue, delegatedJobs });
        hub.register(transport());
        hub.register(transport('teams'));
        hubs.push(hub);
        return hub;
    };
    const job = (turns: any[], status = 'completed', extra: Record<string, unknown> = {}) => processes.set(JOB, {
        id: JOB, status, title: 'Fix login', metadata: { workspaceId: WS, queueTaskId: 'job-task' },
        conversationTurns: turns, ...extra,
    });

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-notices-'));
        processes = new Map();
        store = {
            getWorkspaces: vi.fn().mockResolvedValue([{ id: WS, name: 'Alpha' }]),
            getProcess: vi.fn(async (id: string) => processes.get(id)),
        } as unknown as typeof store;
        queue = makeQueue();
        hubs = [];
        posted = [];
        online = true;
        delegatedJobs = undefined;
    });

    afterEach(() => {
        for (const hub of hubs) hub.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    function registerDelegation(origin: MessagingJobOrigin = { connector: 'whatsapp', chatKey: GROUP }) {
        delegatedJobs = new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir);
        vi.mocked(store.getWorkspaces).mockResolvedValue([{ id: 'ws-parent', name: 'Parent' }, { id: WS, name: 'Alpha' }] as never);
        delegatedJobs.register({ id: JOB, title: 'Fix login', parent: { workspaceId: 'ws-parent', processId: 'sentinel' },
            child: { workspaceId: WS, processId: JOB }, messagingOrigin: origin });
        return delegatedJobs;
    }

    it.each([['whatsapp', 'completed'], ['whatsapp', 'failed'], ['whatsapp', 'cancelled'],
        ['teams', 'completed'], ['teams', 'failed'], ['teams', 'cancelled']] as const)(
        'defers the original %s %s notice and suppresses it after durable parent return across restart', async (connector, status) => {
            const origin = { connector, chatKey: GROUP, ...(connector === 'teams' ? { threadId: 'original-thread' } : {}) };
            const ledger = registerDelegation(origin);
            const hub = makeHub();
            hub.track({ processId: JOB, workspaceId: WS, origin });
            job([], status);
            terminal(queue, 'job-task', status);
            await flush();
            await hub.reconcile();
            expect(posted).toEqual([]); // Registration already blocks the notice before terminal recording races it.
            ledger.recordResult('ws-parent', JOB, { terminalEventId: 'terminal', outcome: status, summary: '', links: [] });
            ledger.updateDelivery('ws-parent', JOB, 'pending', { state: 'queued', receiptId: 'review' });
            await hub.reconcile();
            expect(posted).toEqual([]); // Review admission alone is not coverage.
            online = false;
            hub.queueResult({ processId: 'sentinel', workspaceId: 'ws-parent', receiptId: 'review',
                origin, repo: 'Alpha', title: 'Fix login', body: 'Parent result', status });
            hub.dispose();
            const restarted = makeHub();
            await restarted.restore();
            online = true;
            await restarted.reconcile(); // Outbox persists even if the delegation acknowledgement was lost.
            terminal(queue, 'job-task', status);
            await flush();
            expect(posted).toHaveLength(1);
            expect(posted[0].processId).toBe('sentinel');
            expect(JSON.parse(fs.readFileSync(getRepoDataPath(dataDir, WS, 'messaging-job-notices-native.json'), 'utf8'))[0].done).toEqual(['job-task']);
            terminal(queue, 'later-child-turn', 'completed');
            await flush();
            expect(posted.map(row => row.processId)).toEqual(['sentinel', JOB]);
        });

    it.each(['pending', 'queued'] as const)('falls back to one child notice when a %s parent review fails', async state => {
        const ledger = registerDelegation();
        const hub = makeHub();
        hub.track({ processId: JOB, workspaceId: WS, origin: { connector: 'whatsapp', chatKey: GROUP } });
        job([], 'failed');
        terminal(queue, 'job-task', 'failed');
        await flush();
        ledger.recordResult('ws-parent', JOB, { terminalEventId: 'terminal', outcome: 'failed', summary: '', links: [] });
        if (state === 'queued') ledger.updateDelivery('ws-parent', JOB, 'pending', { state: 'queued', receiptId: 'review' });
        ledger.updateDelivery('ws-parent', JOB, state, { state: 'failed', reason: 'Parent unavailable or review failed.' });
        await hub.reconcile();
        await hub.reconcile();
        expect(posted).toHaveLength(1);
        expect(posted[0].processId).toBe(JOB);
    });

    it('keeps direct notices when parent return targets a different connector route', async () => {
        registerDelegation({ connector: 'whatsapp', chatKey: 'different-group' });
        const hub = makeHub();
        hub.track({ processId: JOB, workspaceId: WS, origin: { connector: 'whatsapp', chatKey: GROUP } });
        job([]);
        terminal(queue, 'job-task', 'completed');
        await flush();
        await hub.reconcile();
        expect(posted).toHaveLength(1);
    });

    it('withholds a notice on unreadable delegation state and recovers without losing it', async () => {
        const ledger = registerDelegation();
        const hub = makeHub();
        hub.track({ processId: JOB, workspaceId: WS, origin: { connector: 'whatsapp', chatKey: GROUP } });
        job([]);
        const read = vi.spyOn(ledger, 'list').mockImplementation(() => { throw new Error('ledger unavailable'); });
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        terminal(queue, 'job-task', 'completed');
        await flush();
        await expect(hub.reconcile()).rejects.toThrow('ledger unavailable');
        expect(posted).toEqual([]);
        read.mockRestore();
        ledger.recordResult('ws-parent', JOB, { terminalEventId: 'terminal', outcome: 'completed', summary: '', links: [] },
            { state: 'failed', reason: 'Parent missing' });
        await hub.reconcile();
        expect(posted).toHaveLength(1);
        log.mockRestore();
    });

    it('persists parent review output and replays once after reconnect and restart', async () => {
        online = false;
        const hub = makeHub();
        const result = { workspaceId: WS, processId: 'sentinel', origin: { connector: 'whatsapp' as const, chatKey: GROUP },
            receiptId: 'review-receipt', repo: 'Child', title: 'Job', body: 'Reviewed result', status: 'completed' as const };
        hub.queueResult(result);
        hub.queueResult({ ...result, body: 'Duplicate content' });
        const file = getRepoDataPath(dataDir, WS, 'messaging-job-notices-native.json');
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject([{ processId: 'sentinel', result: { body: 'Reviewed result' } }]);
        hub.dispose();
        const restarted = makeHub();
        await restarted.restore();
        online = true;
        await restarted.reconcile();
        expect(posted).toHaveLength(1);
        expect(posted[0]).toMatchObject({ processId: 'sentinel', chatKey: GROUP });
        restarted.queueResult(result);
        await restarted.reconcile();
        expect(posted).toHaveLength(1);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))[0].done).toEqual(['review-receipt']);
    });

    it('does not treat other parent turns as result notifications', async () => {
        online = false;
        const hub = makeHub();
        hub.queueResult({ workspaceId: WS, processId: JOB, origin: { connector: 'whatsapp', chatKey: GROUP },
            receiptId: 'review-receipt', repo: 'Child', title: 'Job', body: 'Result', status: 'completed' });
        terminal(queue, 'later-parent-turn', 'completed');
        await flush();
        const rows = JSON.parse(fs.readFileSync(getRepoDataPath(dataDir, WS, 'messaging-job-notices-native.json'), 'utf8'));
        expect(rows[0].pending).toEqual([{ taskId: 'review-receipt', status: 'completed' }]);
    });

    it('notices only the admitted compaction and recovers its completion after restart', async () => {
        const hub = makeHub();
        hub.track({ processId: JOB, workspaceId: WS, origin: { connector: 'whatsapp', chatKey: GROUP }, taskId: 'compact' });
        terminal(queue, 'other-turn', 'completed');
        await flush();
        expect(posted).toHaveLength(0);
        job([], 'running', { metadata: { workspaceId: WS, compaction: { taskId: 'compact', state: 'failed' } } });
        hub.dispose();
        await makeHub().restore();
        expect(posted).toHaveLength(1);
        expect(posted[0].text).toContain('Compaction');
        expect(posted[0].text).toContain('Later messages can continue');
        await makeHub().restore();
        expect(posted).toHaveLength(1);
    });

    it('posts one notice per terminal status with the repo and title', async () => {
        const hub = makeHub();
        hub.track({ processId: JOB, workspaceId: WS, origin: { connector: 'whatsapp', chatKey: GROUP } });
        job([{ role: 'user', content: 'do it' }, { role: 'assistant', content: 'done' }]);
        terminal(queue, 'job-task', 'completed');
        await flush();
        job([{ role: 'user', content: 'do it' }, { role: 'assistant', content: 'done' }, { role: 'user', content: 'more' }], 'cancelled');
        terminal(queue, 'follow-up-1', 'cancelled');
        await flush();
        expect(posted).toEqual([
            { chatKey: GROUP, text: 'Alpha · Fix login · ✅', processId: JOB },
            { chatKey: GROUP, text: 'Alpha · Fix login · ⏹', processId: JOB },
        ]);
    });

    it('uses safe failure text: a usage-limit reset time, never raw exception text', async () => {
        const hub = makeHub();
        hub.track({ processId: JOB, workspaceId: WS, origin: { connector: 'whatsapp', chatKey: GROUP } });
        job([{ role: 'user', content: 'do it' }], 'failed', { error: 'Usage limit reached; resets at 4pm (UTC). token=sk-secret' });
        terminal(queue, 'job-task', 'failed');
        await flush();
        job([{ role: 'user', content: 'do it' }, { role: 'user', content: 'again' }], 'failed',
            { error: 'ENOENT: /home/me/secret/path partial output' });
        terminal(queue, 'follow-up-1', 'failed');
        await flush();
        expect(posted.map(p => p.text)).toEqual([
            'Alpha · Fix login · ❌\nProvider usage limit reached. Resets at 4pm (UTC). Send a follow-up after the reset to retry.',
            'Alpha · Fix login · ❌\nThis request could not be completed.',
        ]);
        expect(posted.map(p => p.text).join()).not.toMatch(/sk-secret|ENOENT|\/home/);
    });

    it('ignores chats it does not track (dashboard-started)', async () => {
        makeHub();
        job([{ role: 'user', content: 'x' }]);
        terminal(queue, 'job-task', 'completed');
        await flush();
        expect(posted).toEqual([]);
        expect(fs.existsSync(getRepoDataPath(dataDir, WS, 'messaging-job-notices-native.json'))).toBe(false);
    });

    it('never double-sends a task, including after a restart', async () => {
        const hub = makeHub();
        hub.track({ processId: JOB, workspaceId: WS, origin: { connector: 'whatsapp', chatKey: GROUP } });
        job([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }]);
        terminal(queue, 'job-task', 'completed');
        terminal(queue, 'job-task', 'completed');
        await flush();
        hub.dispose();
        const restarted = makeHub();
        await restarted.restore();
        terminal(queue, 'job-task', 'completed');
        await flush();
        expect(posted).toHaveLength(1);
    });

    it('keeps a notice pending while disconnected and posts it on reconnect or after a restart', async () => {
        const hub = makeHub();
        hub.track({ processId: JOB, workspaceId: WS, origin: { connector: 'whatsapp', chatKey: GROUP } });
        job([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }]);
        online = false;
        terminal(queue, 'job-task', 'completed');
        await flush();
        expect(posted).toEqual([]);
        hub.dispose();
        const restarted = makeHub();
        await restarted.restore();
        expect(posted).toEqual([]);
        online = true;
        await restarted.reconcile('whatsapp');
        await restarted.reconcile('whatsapp');
        expect(posted.map(p => p.text)).toEqual(['Alpha · Fix login · ✅']);
    });

    it('notices a first turn that finished while the server was down', async () => {
        makeHub().track({ processId: JOB, workspaceId: WS, origin: { connector: 'whatsapp', chatKey: GROUP } });
        job([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }]);
        await makeHub().restore();
        expect(posted.map(p => p.text)).toEqual(['Alpha · Fix login · ✅']);
    });

    it('does not resend a notice whose send a restart interrupted', async () => {
        const file = getRepoDataPath(dataDir, WS, 'messaging-job-notices-native.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify([{
            processId: JOB, workspaceId: WS, origin: { connector: 'whatsapp', chatKey: GROUP },
            createdAt: new Date().toISOString(), done: [], pending: [], sending: 'job-task', noticeIds: [],
        }]));
        job([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }]);
        await makeHub().restore();
        terminal(queue, 'job-task', 'completed');
        await flush();
        expect(posted).toEqual([]);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))[0]).toMatchObject({ done: ['job-task'] });
    });

    it.each(['pending', 'sending', 'done'] as const)(
        'archives WhatsApp notices and preserves Teams %s evidence across two workspaces and restarts', async state => {
            const workspaces = [WS, 'ws-b'];
            vi.mocked(store.getWorkspaces).mockResolvedValue(workspaces.map(id => ({ id, name: id })) as never);
            const archives = new Map<string, string>();
            const row = (workspaceId: string, connector: 'whatsapp' | 'teams', processId: string) => ({
                workspaceId, processId, origin: { connector, chatKey: `${workspaceId}-${connector}`,
                    ...(connector === 'teams' ? { threadId: 'original-thread' } : {}) },
                createdAt: new Date().toISOString(), done: state === 'done' ? ['job-task'] : [],
                pending: state === 'pending' ? [{ taskId: 'job-task', status: 'completed' }] : [],
                ...(state === 'sending' ? { sending: 'job-task' } : {}), noticeIds: [],
            });
            for (const workspaceId of workspaces) {
                const oldWhatsApp = row(workspaceId, 'whatsapp', `old-wa-${workspaceId}`);
                const rows = [oldWhatsApp, row(workspaceId, 'teams', `teams-${workspaceId}`),
                    { ...oldWhatsApp, processId: `old-result-${workspaceId}`, taskId: 'review',
                        result: { repo: 'Repo', title: 'Result', body: 'Old result', status: 'completed' } },
                    { ...oldWhatsApp, processId: `old-compact-${workspaceId}`, taskId: 'compact', autoCompact: { turnIndex: 1 } }];
                const file = getRepoDataPath(dataDir, workspaceId, 'messaging-job-notices.json');
                fs.mkdirSync(path.dirname(file), { recursive: true });
                const bytes = JSON.stringify(rows, null, 2) + '\n';
                fs.writeFileSync(file, bytes);
                archives.set(file, bytes);
                for (const record of rows) processes.set(record.processId, {
                    id: record.processId, status: 'completed', title: 'Job',
                    metadata: { workspaceId, queueTaskId: 'job-task' },
                });
            }
            online = false;
            const hub = makeHub();
            await hub.restore();
            expect(posted).toEqual([]);
            for (const workspaceId of workspaces) {
                const file = getRepoDataPath(dataDir, workspaceId, 'messaging-job-notices-native.json');
                expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject([
                    { processId: `teams-${workspaceId}`, origin: { connector: 'teams', threadId: 'original-thread' } },
                ]);
                // A newly configured native destination keeps its owner and pending receipt.
                hub.queueResult({ workspaceId, processId: `native-${workspaceId}`, receiptId: `native-review-${workspaceId}`,
                    origin: { connector: 'whatsapp', chatKey: `native-group-${workspaceId}` },
                    repo: workspaceId, title: 'Native', body: 'Fresh result', status: 'completed' });
            }
            hub.dispose();
            const restarted = makeHub();
            await restarted.restore();
            online = true;
            await restarted.reconcile();
            expect(posted.filter(p => p.chatKey.endsWith('-teams')).map(p => p.processId).sort())
                .toEqual(state === 'pending' ? workspaces.map(id => `teams-${id}`).sort() : []);
            expect(posted.filter(p => p.chatKey.startsWith('native-group-'))).toEqual(workspaces.map(id => ({
                chatKey: `native-group-${id}`, text: `${id} · Native · ✅`, processId: `native-${id}`,
            })));
            expect(posted.some(p => p.processId.startsWith('old-'))).toBe(false);
            restarted.dispose();
            const count = posted.length;
            await makeHub().restore();
            expect(posted).toHaveLength(count);
            for (const [file, bytes] of archives) expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
        });

    it('keeps an empty native ledger authoritative over archived WhatsApp rows on every restart', async () => {
        const file = getRepoDataPath(dataDir, WS, 'messaging-job-notices.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        // Discarded WhatsApp rows do not require valid provider-specific delivery data.
        const bytes = JSON.stringify([{ origin: { connector: 'whatsapp' }, pending: 'invalid old data' }]);
        fs.writeFileSync(file, bytes);
        await makeHub().restore();
        const active = getRepoDataPath(dataDir, WS, 'messaging-job-notices-native.json');
        expect(JSON.parse(fs.readFileSync(active, 'utf8'))).toEqual([]);
        await makeHub().restore();
        expect(posted).toEqual([]);
        expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
        fs.writeFileSync(active, '{corrupt');
        await expect(makeHub().restore()).rejects.toThrow();
        expect(posted).toEqual([]); // Never fall back to the archived ledger on read failure.
    });

    it.each(['{unreadable', '{}', JSON.stringify([
        { origin: { connector: 'teams', chatKey: 'channel' }, workspaceId: 'another-workspace' },
    ])])('fails closed on invalid Teams import data without publishing an empty ledger: %s', async bytes => {
        const file = getRepoDataPath(dataDir, WS, 'messaging-job-notices.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
        await expect(makeHub().restore()).rejects.toThrow();
        expect(posted).toEqual([]);
        expect(fs.existsSync(getRepoDataPath(dataDir, WS, 'messaging-job-notices-native.json'))).toBe(false);
        expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    });

    it('retries a failed Teams import without caching or overwriting archived delivery evidence', async () => {
        const file = getRepoDataPath(dataDir, WS, 'messaging-job-notices.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const bytes = JSON.stringify([{
            workspaceId: WS, processId: JOB, origin: { connector: 'teams', chatKey: 'teams-chat' },
            createdAt: new Date().toISOString(), done: [],
            pending: [{ taskId: 'job-task', status: 'completed' }], noticeIds: [],
        }]);
        fs.writeFileSync(file, bytes);
        job([]);
        vi.mocked(atomicWriteJsonUnique).mockImplementationOnce(() => { throw new Error('import unavailable'); });
        const hub = makeHub();
        await expect(hub.restore()).rejects.toThrow('import unavailable');
        expect(posted).toEqual([]);
        expect(fs.existsSync(getRepoDataPath(dataDir, WS, 'messaging-job-notices-native.json'))).toBe(false);
        await hub.restore();
        expect(posted).toHaveLength(1);
        expect(posted[0].chatKey).toBe('teams-chat');
        hub.dispose();
        await makeHub().restore();
        expect(posted).toHaveLength(1);
        expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    });

    it('locates an origin only for connector-started turns', async () => {
        const bindings = new WhatsAppBindings(dataDir);
        bindings.add({ groupJid: GROUP, workspaceId: WS, processId: 'dispatcher', taskId: 'req-1', inboundId: 'in-1', outboundIds: [], nextPart: 0, status: 'queued' });
        const relay = new AskUserQuestionRelayHub({ store: store as unknown as ProcessStore });
        relay.register(createWhatsAppQuestionTransport({ bindings, connected: () => true, groupJid: () => GROUP, send: vi.fn() }));
        expect(relay.locateOrigin({ processId: 'dispatcher', requestId: 'req-1' })).toEqual({ connector: 'whatsapp', chatKey: GROUP });
        expect(relay.locateOrigin({ processId: 'dispatcher', requestId: 'dashboard-task' })).toBeUndefined();
    });
});

describe('WhatsApp job notices', () => {
    let dataDir: string;
    let bindings: WhatsAppBindings;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-job-notices-'));
        bindings = new WhatsAppBindings(dataDir);
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const notice = { workspaceId: WS, processId: JOB, repo: 'Alpha', title: 'Fix login', status: 'completed' as const };

    it('posts unquoted plain text and binds the notice to the job', async () => {
        const send = vi.fn().mockResolvedValue('notice-1');
        const transport = createWhatsAppNoticeTransport({ bindings, connected: () => true, groupJid: () => GROUP, send });
        expect(await transport.post(GROUP, notice)).toBe('notice-1');
        expect(send).toHaveBeenCalledWith('Alpha · Fix login · ✅');
        const restarted = new WhatsAppBindings(dataDir);
        await restarted.restore({ getWorkspaces: async () => [{ id: WS }] } as never);
        expect(restarted.findMessage('notice-1')).toMatchObject({ workspaceId: WS, processId: JOB, notice: true });
        expect(bindings.isKnownMessage('notice-1')).toBe(true);
    });

    it('posts a parent review despite topic selection changes and binds replies to the parent', async () => {
        bindings.selectRepo('different-workspace');
        bindings.selectTopic('different-workspace', 'different-topic');
        const send = vi.fn().mockResolvedValue('parent-result');
        const transport = createWhatsAppNoticeTransport({ bindings, connected: () => true, groupJid: () => GROUP, send });
        await transport.post(GROUP, { ...notice, operation: 'result', processId: 'sentinel', body: 'Review & next step' });
        expect(send).toHaveBeenCalledWith('Alpha · Fix login · ✅\n\nReview & next step');
        expect(bindings.findMessage('parent-result')).toMatchObject({ workspaceId: WS, processId: 'sentinel' });
        expect(bindings.selectedRepo).toBe('different-workspace');
        expect(bindings.topic('different-workspace')).toBe('different-topic');
    });

    it('does not retry a multipart review after an already posted part', async () => {
        const send = vi.fn().mockResolvedValueOnce('first-part').mockRejectedValueOnce(new WhatsAppNotConnectedError());
        const transport = createWhatsAppNoticeTransport({ bindings, connected: () => true, groupJid: () => GROUP, send });
        await expect(transport.post(GROUP, { ...notice, operation: 'result', body: 'Long answer. '.repeat(2000) }))
            .rejects.toBeInstanceOf(WhatsAppNotConnectedError);
        expect(bindings.findMessage('first-part')).toMatchObject({ processId: JOB });
    });

    it('reports a definitely-unsent notice as undefined', async () => {
        const send = vi.fn().mockRejectedValue(new WhatsAppNotConnectedError());
        const transport = createWhatsAppNoticeTransport({ bindings, connected: () => true, groupJid: () => GROUP, send });
        expect(await transport.post(GROUP, notice)).toBeUndefined();
        expect(transport.connected('other@g.us')).toBe(false);
    });

    it('routes a quote-reply to the job, keeps its mode and the dispatcher selection', async () => {
        const store = {
            getWorkspaces: vi.fn().mockResolvedValue([{ id: WS, name: 'Alpha' }, { id: 'ws-d', name: 'Dispatch' }]),
            getAllProcesses: vi.fn().mockResolvedValue([]),
            getProcess: vi.fn(async (id: string) => id === JOB ? { id: JOB, metadata: { workspaceId: WS, mode: 'autopilot' } } : undefined),
        } as unknown as WhatsAppRouterDeps['store'];
        bindings.selectRepo('ws-d');
        bindings.selectTopic('ws-d', 'dispatcher');
        bindings.recordNotice({ groupJid: GROUP, workspaceId: WS, processId: JOB }, 'notice-1');
        const enqueue = vi.fn().mockResolvedValue('queued');
        const router = new WhatsAppCommandRouter({
            store, bindings, groupJid: () => GROUP, enqueue,
            send: vi.fn().mockResolvedValue('out'), react: vi.fn().mockResolvedValue(undefined),
        });
        const msg: InboundWAMessage = {
            chatJid: GROUP, senderJid: GROUP, participantJid: 'me', fromMe: true,
            messageId: 'reply-1', text: 'also add tests', quotedMessageId: 'notice-1',
        };
        await router.handle(msg);
        // Plain text passes no mode; the server's follow-up resolver keeps autopilot.
        expect(enqueue).toHaveBeenCalledWith(WS, 'also add tests', undefined, JOB, expect.any(String), undefined);
        expect(bindings.selectedRepo).toBe('ws-d');
        expect(bindings.topic('ws-d')).toBe('dispatcher');
        expect(bindings.topic(WS)).toBeNull();
        // The follow-up is a normal request binding, so its answer is relayed as usual.
        expect(bindings.findMessage('reply-1')).toMatchObject({ processId: JOB, status: 'queued' });
    });
});

describe('Teams job notices', () => {
    let dataDir: string;
    let processes: Map<string, any>;
    let store: ProcessStore;
    let send: ReturnType<typeof vi.fn>;
    let relays: TeamsAnswerRelay[];
    const chatKey = teamsQuestionChatKey('team-1', 'channel-1');
    const notice = { workspaceId: WS, processId: JOB, repo: 'A<b>', title: 'Fix & ship', status: 'failed' as const, detail: 'This request could not be completed.' };

    const makeRelay = () => {
        const relay = new TeamsAnswerRelay({
            dataDir, store, queue: makeQueue(), isEnabled: () => true,
            target: () => ({ connected: true, teamId: 'team-1', channelId: 'channel-1' }), send,
        });
        relays.push(relay);
        return relay;
    };

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-job-notices-'));
        processes = new Map([[JOB, { id: JOB, status: 'completed', metadata: { workspaceId: WS, mode: 'autopilot' } }]]);
        store = {
            getWorkspaces: vi.fn().mockResolvedValue([{ id: WS, name: 'A' }, { id: 'ws-d', name: 'D' }]),
            getProcess: vi.fn(async (id: string) => processes.get(id)),
        } as unknown as ProcessStore;
        send = vi.fn().mockResolvedValue('notice-root');
        relays = [];
    });
    afterEach(() => {
        for (const relay of relays) relay.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('posts a top-level safe-HTML notice whose thread routes to the job, across restarts', async () => {
        const transport = makeRelay().noticeTransport();
        expect(await transport.post(chatKey, notice)).toBe('notice-root');
        expect(send).toHaveBeenCalledWith('<p>A&lt;b&gt; · Fix &amp; ship · ❌</p><p>This request could not be completed.</p>');
        expect(send.mock.calls[0][1]).toBeUndefined();

        const restored = makeRelay();
        await restored.restore();
        expect(restored.threadRoots('team-1', 'channel-1')).toContain('notice-root');
        const reply = { messageId: 'reply-1', channelId: 'channel-1', text: 'also add tests', replyToMessageId: 'notice-root', senderAadId: 'u' };
        expect((await restored.resolveThread(reply))?.process?.id).toBe(JOB);
    });

    it('returns safe review text to the original thread without changing selection', async () => {
        const relay = makeRelay();
        await relay.noticeTransport().post(chatKey, { ...notice, operation: 'result', processId: 'sentinel',
            threadId: 'original-thread', body: 'Review <script>bad()</script> & next step' });
        expect(send.mock.calls[0][1]).toBe('original-thread');
        expect(send.mock.calls[0][0]).not.toContain('<script>');
        expect(send.mock.calls[0][0]).toContain('next step');
        expect(relay.threadRoots('team-1', 'channel-1')).not.toContain('notice-root');
    });

    it('does not retry a multipart review after an already posted Teams part', async () => {
        send.mockResolvedValueOnce('first-part').mockRejectedValueOnce(new TeamsMessageNotSentError());
        const relay = makeRelay();
        await expect(relay.noticeTransport().post(chatKey, { ...notice, operation: 'result',
            body: 'Long answer. '.repeat(4000), threadId: 'original-thread' })).rejects.toBeInstanceOf(TeamsMessageNotSentError);
        expect(send).toHaveBeenCalledTimes(2);
    });

    it('reports a definite send rejection as undefined and skips other channels', async () => {
        send.mockRejectedValue(new TeamsMessageNotSentError());
        const transport = makeRelay().noticeTransport();
        expect(await transport.post(chatKey, notice)).toBeUndefined();
        expect(transport.connected(teamsQuestionChatKey('team-1', 'other'))).toBe(false);
    });

    it('a reply in the notice thread follows up the job without touching user selection', async () => {
        const relay = makeRelay();
        await relay.noticeTransport().post(chatKey, notice);
        const admitFollowUp = vi.fn().mockResolvedValue({ duplicate: false });
        const sendReply = vi.fn().mockResolvedValue(undefined);
        const acknowledgeFollowUp = vi.fn().mockResolvedValue(undefined);
        const router = new TeamsCommandRouter({
            store, dataDir, enqueueChat: vi.fn(), executeFollowUp: vi.fn(), sendReply,
            isAnswerRelayEnabled: () => true,
            resolveThreadReply: msg => relay.resolveThread(msg),
            admitFollowUp, acknowledgeFollowUp,
        });
        const reply = { messageId: 'reply-1', channelId: 'channel-1', text: 'also add tests', replyToMessageId: 'notice-root', senderAadId: 'u' };
        await router.handle(reply);
        expect(admitFollowUp).toHaveBeenCalledWith(reply, expect.objectContaining({ id: JOB }), 'also add tests', undefined);
        // Thread follow-ups are acknowledged silently (Like), not with a reply.
        expect(acknowledgeFollowUp).toHaveBeenCalledWith(reply);
        expect(sendReply).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(dataDir, 'teams-user-state.json'))).toBe(false);
    });
});
