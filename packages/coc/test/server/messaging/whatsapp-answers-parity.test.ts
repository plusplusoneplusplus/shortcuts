/**
 * Answers to WhatsApp must be the same whichever process sends them, and so
 * must the receipts that are saved: both read the same files.
 * `rust/server/tests/fixtures/whatsapp-answers.json` in coc-native is a script
 * with what came of each step; this runs it on Node's classes, and
 * coc-server's `tests/whatsapp_answers.rs` runs it on coc-server's.
 * `COC_RECORD_WHATSAPP=1` writes the outcomes from here. Nothing here reaches
 * WhatsApp.
 */
import { EventEmitter } from 'events';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { expect, it, vi } from 'vitest';
import { WhatsAppAnswerRelay, type WhatsAppRelayDeps } from '../../../src/server/messaging/whatsapp-answer-relay';
import { WhatsAppBindings } from '../../../src/server/messaging/whatsapp-bindings';
import { WhatsAppNotConnectedError } from '../../../src/server/messaging/whatsapp-messaging-manager';
import { getRepoDataPath } from '../../../src/server/paths';

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const FILE = path.resolve(path.dirname(nativeEntry), '..', '..', 'rust', 'server', 'tests', 'fixtures', 'whatsapp-answers.json');
const RECORD = process.env.COC_RECORD_WHATSAPP === '1';

/** The receipts of a file as text, one by one; what is not a list is one text. */
function rows(text: string | null): string[] {
    try {
        const saved: unknown = JSON.parse(text ?? '[]');
        return Array.isArray(saved) ? saved.map(row => JSON.stringify(row)) : [JSON.stringify(saved)];
    } catch {
        return [text ?? ''];
    }
}

/** How many a file has now, and those that are new. */
function difference(before: string | null, now: string | null): { count: number; rows: string[] } {
    const [had, has] = [rows(before), rows(now)];
    return { count: has.length, rows: has.filter(row => !had.includes(row)) };
}

it('answers one script of requests as coc-server does', async () => {
    const script: { steps: any[] } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-whatsapp-answers-'));
    const tasks = new Map<string, any>(), chats = new Map<string, any>();
    let world: any = { connected: false, group: null, workspaces: [], sends: [], broken: [] };
    let sent: unknown[] = [], count = 0, settled = 0;
    const store = {
        getProcess: async (id: string) => {
            if (world.broken.includes(id)) {throw new Error('unreadable');}
            return structuredClone(chats.get(id));
        },
        getWorkspaces: async () => world.workspaces,
        updateProcess: async () => {},
    };
    const queue = Object.assign(new EventEmitter(), { getTask: (id: string) => tasks.get(id), replaceBotControl: () => {} });
    const send = async (text: string, quoted: string) => {
        sent.push([text, quoted]);
        const planned = world.sends.shift() ?? { id: `S${++count}` };
        if (planned.fail) {throw planned.fail === 'not-connected' ? new WhatsAppNotConnectedError() : new Error(planned.fail);}
        Object.assign(world, planned.then);
        return planned.id;
    };
    const open = () => {
        const bindings = new WhatsAppBindings(dataDir, { store, queue } as never);
        const relay = new WhatsAppAnswerRelay({
            bindings, store, queue, send, connected: () => world.connected, groupJid: () => world.group, onSettled: () => { settled++; },
        } as unknown as WhatsAppRelayDeps);
        return { bindings, relay };
    };
    let { bindings, relay } = open();
    const receipt = (id: string) => bindings.findMessage(id)!;
    const run = async (step: any): Promise<unknown> => {
        if (step.world) {
            const { tasks: newTasks = [], chats: newChats = [], ...rest } = step.world;
            for (const task of newTasks) {tasks.set(task.id, task);}
            for (const chat of newChats) {chats.set(chat.id, chat);}
            world = { ...world, ...structuredClone(rest) };
            return null;
        }
        if (step.restart) {
            relay.dispose();
            ({ bindings, relay } = open());
            await bindings.restore(store as never);
            return bindings.entries().length;
        }
        if (step.add) {return bindings.add(structuredClone(step.add));}
        if (step.finished) {return relay.reconcileTask(step.finished);}
        if (step.reconnected) {return relay.reconnected();}
        if (step.find) {return receipt(step.find);}
        if (step.notice) {return bindings.recordNotice(step.notice, step.id);}
        if (step.question) {return bindings.recordQuestion(receipt(step.question), step.id);}
        if (step.isQuestion) {return bindings.isQuestionMessage(step.isQuestion);}
        if (step.isKnown) {return bindings.isKnownMessage(step.isKnown);}
        if (step.outbound !== undefined) {return bindings.recordOutbound(step.outbound);}
        if (step.discard) {return bindings.discardRejected(receipt(step.discard));}
        if (step.select?.repo) {bindings.selectRepo(step.select.repo); return bindings.selectedRepo;}
        if (step.select) {
            bindings.selectTopic(step.select.workspace, step.select.chat);
            return bindings.topic(step.select.workspace);
        }
        fs.writeFileSync(getRepoDataPath(dataDir, step.write, 'whatsapp-native-bindings.json'), step.text ?? JSON.stringify(step.rows));
        return null;
    };
    const saved = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    const files = { w1: getRepoDataPath(dataDir, 'w1', 'whatsapp-native-bindings.json'), w2: getRepoDataPath(dataDir, 'w2', 'whatsapp-native-bindings.json'),
        state: path.join(dataDir, 'messaging', 'whatsapp', 'native', 'state.json') };
    let before: Record<string, string | null> = {};
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        for (const entry of script.steps) {
            [sent, settled] = [[], 0];
            const answer = await run(entry.step).then(value => value ?? null, failure => ({ failure: (failure as Error).message }));
            const now = Object.fromEntries(Object.entries(files).map(([name, file]) => [name, saved(file)]));
            // Only what the step changed, to keep the script readable.
            const changed = Object.fromEntries(Object.entries(now).filter(([name, text]) => text !== (before[name] ?? null))
                .map(([name, text]) => [name, difference(before[name] ?? null, text)]));
            before = now;
            const outcome = JSON.parse(JSON.stringify({ answer, sent, settled, changed }));
            if (RECORD) {entry.outcome = outcome;} else {expect(outcome, JSON.stringify(entry.step)).toEqual(entry.outcome);}
        }
        if (RECORD) {fs.writeFileSync(FILE, `{"steps": [\n${script.steps.map(s => `  ${JSON.stringify(s)}`).join(',\n')}\n]}\n`);}
    } finally {
        relay.dispose();
        error.mockRestore();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
