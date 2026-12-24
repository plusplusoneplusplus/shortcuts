/**
 * Questions of a chat must be asked in WhatsApp or Teams, and replies read as
 * answers, the same way by Node and coc-server.
 * `rust/server/tests/fixtures/whatsapp-questions.json` in coc-native is a
 * script with what came of each step; this runs it on Node's classes, and
 * coc-server's `tests/whatsapp_questions.rs` runs it on coc-server's.
 * `COC_RECORD_WHATSAPP=1` writes the outcomes from here. Teams is made up, to
 * try threads. Nothing here reaches WhatsApp or Teams.
 */
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { expect, it, vi } from 'vitest';
import type { AskUserEmitControl } from '../../../src/server/llm-tools/ask-user-tool';
import { AskUserQuestionRelayHub } from '../../../src/server/messaging/ask-user-relay';
import { createWhatsAppQuestionTransport } from '../../../src/server/messaging/whatsapp-answer-relay';
import { WhatsAppBindings } from '../../../src/server/messaging/whatsapp-bindings';
import { WhatsAppNotConnectedError } from '../../../src/server/messaging/whatsapp-messaging-manager';

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const FILE = path.resolve(path.dirname(nativeEntry), '..', '..', 'rust', 'server', 'tests', 'fixtures', 'whatsapp-questions.json');
const RECORD = process.env.COC_RECORD_WHATSAPP === '1';

/** A turn that waits for its questions, as `ask_user` holds one. */
class HeldTurn {
    private readonly waiting: Map<string, Array<() => void>>;
    private onEnd: Array<() => void> = [];
    constructor(ids: string[], private readonly told: unknown[]) { this.waiting = new Map(ids.map(id => [id, []])); }
    settle(id: string, outcome: unknown): boolean {
        const listeners = this.waiting.get(id);
        if (!listeners) {return false;}
        this.waiting.delete(id);
        this.told.push([id, outcome]);
        for (const listener of listeners) {listener();}
        return true;
    }
    end(): void {
        for (const id of [...this.waiting.keys()]) {this.settle(id, 'cancelled');}
        for (const listener of this.onEnd.splice(0)) {listener();}
    }
    readonly control: AskUserEmitControl = {
        isPending: id => this.waiting.has(id),
        waitFor: id => new Promise(resolve => { this.waiting.has(id) ? this.waiting.get(id)!.push(resolve) : resolve(); }),
        answer: (id, answer) => this.settle(id, { answer }),
        skip: id => this.settle(id, 'skipped'),
        resolveUnavailable: id => this.settle(id, 'unavailable'),
        onCancelAll: listener => { this.onEnd.push(listener); return () => {}; },
    };
}

it('asks one script of questions as coc-server does', async () => {
    const script: { steps: any[] } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-whatsapp-questions-'));
    const world: any = { connected: false, group: null, sends: [], open: {}, broken: [], accept: true, threads: {} };
    const last: Record<string, string> = {};
    let sent: unknown[] = [], submitted: unknown[] = [], told: unknown[] = [], count = 0;
    const store = {
        getProcess: async (id: string) => {
            if (world.broken.includes(id)) {throw new Error('unreadable');}
            return { pendingAskUser: (world.open[id] ?? []).map((questionId: string) => ({ questionId })) };
        },
        updateProcess: async () => {},
        getWorkspaces: async () => [{ id: 'w1' }],
    };
    const send = async (text: string, quoted?: string) => {
        sent.push([text, quoted ?? null]);
        const planned = world.sends.shift() ?? { id: `S${++count}` };
        if (planned.fail) {throw planned.fail === 'not-connected' ? new WhatsAppNotConnectedError() : new Error(planned.fail);}
        Object.assign(world, planned.then);
        if (planned.id) {[last['S-PREV'], last.LAST] = [last.LAST, planned.id];}
        return planned.id;
    };
    const open = () => {
        const bindings = new WhatsAppBindings(dataDir);
        const hub = new AskUserQuestionRelayHub({
            store: store as never,
            submitAnswers: async (...answers) => {
                submitted.push(answers);
                if (world.accept === 'no') {throw new Error('no');}
                return world.accept;
            },
        });
        hub.register(createWhatsAppQuestionTransport({ bindings, connected: () => world.connected, groupJid: () => world.group, send }));
        hub.register({
            platform: 'teams',
            locate: request => request.origin ? { chatKey: request.origin.chatKey, threadId: request.origin.threadId }
                : world.threads[request.processId] ? { chatKey: 'T', threadId: world.threads[request.processId] } : undefined,
            post: async (target, layout) => {
                sent.push([layout.question, target.threadId]);
                return last['U-LAST'] = `U${++count}`;
            },
            isPastQuestion: id => id === 'past',
        });
        return { bindings, hub };
    };
    let { bindings, hub } = open();
    const turns = new Map<string, HeldTurn>();
    const run = async (step: any): Promise<unknown> => {
        if (step.world) {Object.assign(world, structuredClone(step.world)); return null;}
        if (step.restart) {
            ({ bindings, hub } = open());
            await bindings.restore(store as never);
            return null;
        }
        if (step.add) {return bindings.add(structuredClone(step.add));}
        if (step.release) {
            const binding = bindings.findMessage(step.release)!;
            binding.releaseState = 'released';
            bindings.update(binding);
            return null;
        }
        if (step.ask) {
            const { chat, request, questions, origin, held } = step.ask;
            if (held) {turns.set(held, new HeldTurn(questions.map((q: any) => q.questionId), told));}
            const location = { processId: chat, requestId: request, origin };
            const from = hub.locateOrigin(location) ?? null;
            return hub.relay({ ...location, questions, control: turns.get(held)?.control }) ? from : false;
        }
        if (step.settle) {return turns.get(step.of)!.settle(step.settle, 'dashboard');}
        if (step.ended) {turns.get(step.ended)!.end(); return null;}
        if (step.pending) {return hub.pendingCount();}
        const { id, text, to } = step.reply;
        const said: string[] = [];
        const handled = await hub.tryAnswer(step.platform, {
            chatKey: step.chat, messageId: id, text, ...(to ? { replyToId: last[to] ?? to } : {}),
            reply: async t => { said.push(t); }, acknowledge: async () => { said.push('(answered)'); },
        });
        return handled ? said[0] ?? '(before)' : null;
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        for (const entry of script.steps) {
            [sent, submitted] = [[], []];
            told.length = 0;
            const answer = await run(entry.step);
            for (let i = 0; i < 5; i++) {await new Promise(resolve => setImmediate(resolve));}
            const outcome = JSON.parse(JSON.stringify({ answer, sent, submitted, told }));
            if (RECORD) {entry.outcome = outcome;} else {expect(outcome, JSON.stringify(entry.step)).toEqual(entry.outcome);}
        }
        if (RECORD) {fs.writeFileSync(FILE, `{"steps": [\n${script.steps.map(s => `  ${JSON.stringify(s)}`).join(',\n')}\n]}\n`);}
    } finally {
        error.mockRestore();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
