/**
 * Answers, questions and job notices for Teams must be the same whichever
 * process sends them, and so must the receipts that are saved: both read the
 * same files. `rust/server/tests/fixtures/teams-answers.json` in coc-native is
 * a script with what came of each step; this runs it on Node's relay, and
 * coc-server's `tests/teams_answers.rs` runs it on coc-server's.
 * `$LONG` stands for its long text. `COC_RECORD_TEAMS=1` writes the outcomes from here. Nothing here reaches
 * Teams.
 */
import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { formatTeamsOutbound, TeamsOperationError } from '@plusplusoneplusplus/coc-native';
import { expect, it, vi } from 'vitest';
import { TeamsAnswerRelay } from '../../../src/server/messaging/teams-answer-relay';
import { TeamsMessageNotSentError } from '../../../src/server/messaging/teams-messaging-manager';

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const FILE = path.resolve(path.dirname(nativeEntry), '..', '..', 'rust', 'server', 'tests', 'fixtures', 'teams-answers.json');
const RECORD = process.env.COC_RECORD_TEAMS === '1';

/** Names a long text by its start, length and hash. */
const short = (text: string) => text.length < 2000 ? text
    : `${text.slice(0, 60)} (${text.length}, ${createHash('sha256').update(text).digest('hex').slice(0, 16)})`;

/** Every saved record by its path. */
function records(dataDir: string): Record<string, string> {
    const files = fs.readdirSync(dataDir, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.json')).sort();
    return Object.fromEntries(files.map(file => [file.split(path.sep).join('/'),
        fs.readFileSync(path.join(dataDir, file), 'utf8')]));
}

/** The text with its times as `past` or `in 2s`. */
const timeless = (text: string) => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, time => {
    const wait = Math.round((Date.parse(time) - Date.now()) / 1000);
    return wait > 0 ? `in ${wait}s` : 'past';
});

it('answers one script of requests as coc-server does', async () => {
    const script: { long: string; steps: any[] } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-teams-answers-'));
    const tasks = new Map<string, any>(), chats = new Map<string, any>();
    let world: any = { sends: [], broken: [] };
    let sent: unknown[] = [], count = 0;
    let relay: any;
    const set = (change: any) => {
        const { tasks: newTasks = [], chats: newChats = [], select, ...rest } = structuredClone(change);
        for (const task of newTasks) {tasks.set(task.id, task);}
        for (const chat of newChats) {chats.set(chat.id, chat);}
        if (select) {relay.receipts.select({ teamId: world.team, channelId: world.channel, id: select.root }, select);}
        world = { ...world, ...rest };
    };
    const open = () => new TeamsAnswerRelay({
        dataDir,
        store: {
            getProcess: async (id: string) => {
                if (world.broken.includes(id)) {throw new Error('unreadable');}
                return structuredClone(chats.get(id));
            },
            getWorkspaces: async () => world.workspaces,
        } as never,
        queue: Object.assign(new EventEmitter(), { getTask: (id: string) => tasks.get(id), getAll: () => [...tasks.values()] }) as never,
        isEnabled: () => world.enabled,
        target: () => ({ connected: world.connected, teamId: world.team, channelId: world.channel }),
        // As the manager sends.
        send: async (text, root) => {
            sent.push([short(formatTeamsOutbound(text, 'html')), root ?? null]);
            const { team, channel } = world;
            const planned = world.sends.shift() ?? { id: `S${++count}` };
            if (planned.fail === 'not-sent') {throw new TeamsMessageNotSentError();}
            if (planned.fail) {
                throw new TeamsOperationError(planned.fail, 'graph', 'network', planned.fail === 'unknown' ? 'unknown' : 'rejected', planned.retryAfter);
            }
            set(planned.then ?? {});
            if (root && world.enabled && planned.id) {relay.recordOutbound(team, channel, root, planned.id);}
            return planned.id;
        },
    });
    const change = (matches: (row: any) => boolean, fields: object) => {
        for (const file of Object.keys(records(dataDir)).filter(file => file.includes('teams-answer-relay'))) {
            const row = JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8'));
            if (matches(row)) {fs.writeFileSync(path.join(dataDir, file), JSON.stringify({ ...row, ...fields }));}
        }
    };
    const run = async (step: any): Promise<unknown> => {
        if (step.world) {return set(step.world);}
        if (step.restart) {
            relay?.dispose();
            relay = open();
            return relay.restore();
        }
        if (step.admit) {return relay.receipts.admit(step.admit).duplicateOf;}
        if (step.acknowledged) {return relay.acknowledged(step.acknowledged);}
        if (step.acknowledgedMessage) {
            return relay.acknowledgedMessage({ channelId: world.channel, messageId: step.acknowledgedMessage });
        }
        if (step.finished) {
            const { id, processId, repoId: workspaceId, status, payload } = step.finished;
            relay.receipts.taskEnded({ id, workspaceId, processId, status, requestId: payload.relayRequestId });
            return relay.reconcileProcess(processId, id);
        }
        if (step.reconnected) {return relay.reconnected();}
        if (step.select) {return set({ select: step.select });}
        if (step.due) {return change(row => row.nextAttemptAt, { nextAttemptAt: '2020-01-01T00:00:00.000Z' });}
        if (step.status) {return change(row => row.messageId === step.status.message, { status: step.status.status });}
        if (step.locate) {return relay.questionTransport().locate(step.locate);}
        if (step.ask) {return relay.questionTransport().post(step.place, step.ask, step.request);}
        return relay.noticeTransport().post(step.chatKey, step.notice);
    };
    let before: Record<string, string> = {};
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        for (const entry of script.steps) {
            sent = [];
            const step = JSON.parse(JSON.stringify(entry.step), (_, value) => value === '$LONG' ? script.long : value);
            const answer = await run(step).then(value => value ?? null, failure => ({ failure: (failure as Error).message }));
            const now = records(dataDir);
            // Only what the step changed, to keep the script readable.
            const saved = Object.fromEntries(Object.entries(now).filter(([file, text]) => text !== before[file])
                .map(([file, text]) => [file, timeless(text)]));
            before = now;
            const outcome = JSON.parse(JSON.stringify({ answer, sent, saved }));
            if (RECORD) {entry.outcome = outcome;} else {expect(outcome, JSON.stringify(entry.step)).toEqual(entry.outcome);}
        }
        if (RECORD) {fs.writeFileSync(FILE, `{"long": ${JSON.stringify(script.long)}, "steps": [\n${script.steps.map(s => `  ${JSON.stringify(s)}`).join(',\n')}\n]}\n`);}
    } finally {
        relay.dispose();
        error.mockRestore();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
