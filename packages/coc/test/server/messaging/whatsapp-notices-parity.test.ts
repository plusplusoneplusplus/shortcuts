/**
 * Node and coc-server must tell a chat app the same way how the jobs it
 * started ended, and save the same rows.
 * `rust/server/tests/fixtures/whatsapp-notices.json` in coc-native is a script
 * with what came of each step; this runs it on Node's classes, and
 * coc-server's `tests/whatsapp_notices.rs` runs it on coc-server's.
 * `COC_RECORD_WHATSAPP=1` writes the outcomes from here. Teams is made up, to
 * try threads. Nothing here reaches WhatsApp or Teams.
 */
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { expect, it, vi } from 'vitest';
import { createAutoCompactionOrigins } from '../../../src/server/messaging/auto-compaction-origins';
import { MessagingJobNotices, formatJobNotice } from '../../../src/server/messaging/job-notices';
import { createWhatsAppNoticeTransport } from '../../../src/server/messaging/whatsapp-answer-relay';
import { WhatsAppBindings } from '../../../src/server/messaging/whatsapp-bindings';
import { WhatsAppNotConnectedError } from '../../../src/server/messaging/whatsapp-messaging-manager';
import { getRepoDataPath } from '../../../src/server/paths';

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const FILE = path.resolve(path.dirname(nativeEntry), '..', '..', 'rust', 'server', 'tests', 'fixtures', 'whatsapp-notices.json');
const RECORD = process.env.COC_RECORD_WHATSAPP === '1';
/** Names a long text by its start, length and hash. */
const short = (text: string) => text.length < 2000 ? text
    : `${text.slice(0, 60)} (${text.length}, ${createHash('sha256').update(text).digest('hex').slice(0, 16)})`;
const ENDED: Record<string, string> = { completed: 'taskCompleted', failed: 'taskFailed', cancelled: 'taskCancelled' };

it('tells one script of jobs as coc-server does', async () => {
    const script: { steps: any[] } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-whatsapp-notices-'));
    const world: any = { sends: [], chats: {}, tasks: [], delegations: {}, workspaces: [] };
    let sent: unknown[] = [], count = 0;
    const file = (workspace: string, archived = false) =>
        getRepoDataPath(dataDir, workspace, `messaging-job-notices${archived ? '' : '-native'}.json`);
    const saved = (workspace: string): string[] => fs.existsSync(file(workspace))
        ? JSON.parse(fs.readFileSync(file(workspace), 'utf8')).map((row: object) => short(JSON.stringify({ ...row, createdAt: 'NOW' }))) : [];
    const store = {
        getProcess: async (id: string, workspace: string) => {
            const chat = world.chats[id];
            return chat?.metadata.workspaceId === workspace ? structuredClone(chat) : undefined;
        },
        getWorkspaces: async () => world.workspaces,
    };
    const send = async (text: string, to: string | null) => {
        sent.push([short(text), to]);
        const planned = world.sends.shift() ?? { id: `S${++count}` };
        if (planned.hang) {return new Promise<string>(() => {});}
        if (planned.fail) {throw planned.fail === 'not-connected' ? new WhatsAppNotConnectedError() : new Error(planned.fail);}
        Object.assign(world, planned.then);
        return planned.id as string;
    };
    const open = () => {
        const queue = Object.assign(new EventEmitter(), { getAll: () => world.tasks });
        const bindings = new WhatsAppBindings(dataDir);
        const origins = createAutoCompactionOrigins({
            bindings, whatsappGroup: () => world.enabled ? world.group : undefined, isDeliveringAnswer: () => false,
        });
        const hub = new MessagingJobNotices({
            dataDir, store: store as never, queue: queue as never,
            delegatedJobs: { list: workspace => {
                if (world.delegations === 'broken') {throw new Error('unreadable');}
                return world.delegations[workspace] ?? [];
            } },
            locateAutoCompactionOrigin: origins.locate, authorizeAutoCompactionOrigin: origins.authorize,
        });
        hub.register(createWhatsAppNoticeTransport({
            bindings, connected: () => world.connected, groupJid: () => world.group, send: (text, quoted) => send(text, quoted ?? null),
        }));
        hub.register({
            platform: 'teams',
            connected: chatKey => world.teams && chatKey === 'T',
            post: async (_, notice) => {
                const { line, detail } = formatJobNotice(notice);
                return await send([line, detail, notice.body].filter(text => text !== undefined).join('\n'), notice.threadId ?? null) || undefined;
            },
        });
        return { queue, bindings, hub };
    };
    let { queue, bindings, hub } = open();
    const run = async (step: any): Promise<unknown> => {
        if (step.world) {Object.assign(world, structuredClone(step.world)); return null;}
        if (step.chat) {world.chats[step.chat.id] = step.chat; return null;}
        if (step.restart) {
            hub.dispose();
            ({ queue, bindings, hub } = open());
            await bindings.restore(store as never);
            await hub.restore();
            return null;
        }
        if (step.write) {
            const target = file(step.write, step.archived);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, JSON.stringify(step.rows).replaceAll('"NOW"', JSON.stringify(new Date().toISOString())));
            return null;
        }
        if (step.add) {return bindings.add(structuredClone(step.add));}
        if (step.receipt) {
            const binding = bindings.findMessage(step.receipt)!;
            bindings.update(Object.assign(binding, step.set));
            return null;
        }
        if (step.track) {
            const { chat, workspace, origin, task } = step.track;
            hub.track({ processId: chat, workspaceId: workspace, origin, taskId: task });
            return null;
        }
        if (step.result) {
            const { chat, workspace, receipt, before = 0, body, ...rest } = step.result;
            hub.queueResult({ processId: chat, workspaceId: workspace, receiptId: receipt, body: 'x'.repeat(before) + body, ...rest });
            return null;
        }
        if (step.added) {queue.emit('taskAdded', step.added); return null;}
        if (step.started) {queue.emit('taskStarted', step.started); return null;}
        if (step.ended) {queue.emit(ENDED[step.ended.status] ?? 'taskRemoved', step.ended); return null;}
        // A notice that hangs would hold this forever.
        const done = hub.reconcile(step.reconcile ?? undefined).then(() => null, () => 'failed');
        return Promise.race([done, new Promise(resolve => setTimeout(resolve, 50, 'waits'))]);
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        const before = new Map<string, string[]>();
        for (const entry of script.steps) {
            sent = [];
            const answer = await run(entry.step);
            for (let i = 0; i < 5; i++) {await new Promise(resolve => setImmediate(resolve));}
            // The rows that changed, by their place, and how many there are.
            const files: Record<string, unknown> = {};
            for (const workspace of ['w1', 'w2', 'w3', 'w4']) {
                const [now, then] = [saved(workspace), before.get(workspace) ?? []];
                const changed = now.flatMap((row, at) => row === then[at] ? [] : [[at, row]]);
                if (changed.length || now.length !== then.length) {files[workspace] = [now.length, ...changed];}
                before.set(workspace, now);
            }
            const outcome = JSON.parse(JSON.stringify({ answer, sent, files }));
            if (RECORD) {entry.outcome = outcome;} else {expect(outcome, JSON.stringify(entry.step)).toEqual(entry.outcome);}
        }
        if (RECORD) {fs.writeFileSync(FILE, `{"steps": [\n${script.steps.map(s => `  ${JSON.stringify(s)}`).join(',\n')}\n]}\n`);}
    } finally {
        error.mockRestore();
        hub.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
