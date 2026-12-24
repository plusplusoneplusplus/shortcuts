/**
 * What somebody writes in the WhatsApp group must reach the same chat, and get
 * the same reply, from Node and coc-server.
 * `rust/server/tests/fixtures/whatsapp-requests.json` in coc-native is a script
 * with what came of each step; this runs it on Node's router, and coc-server's
 * `tests/whatsapp_requests.rs` runs it on coc-server's. `COC_RECORD_WHATSAPP=1`
 * writes the outcomes from here. The commands themselves are made up: they
 * have their own script. Nothing here reaches WhatsApp.
 */
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { expect, it, vi } from 'vitest';
import { ImageDownloadError } from '@plusplusoneplusplus/coc-native';
import { AskUserQuestionRelayHub } from '../../../src/server/messaging/ask-user-relay';
import { WhatsAppAnswerRelay, createWhatsAppQuestionTransport } from '../../../src/server/messaging/whatsapp-answer-relay';
import { WhatsAppBindings } from '../../../src/server/messaging/whatsapp-bindings';
import { WhatsAppCommandRouter } from '../../../src/server/messaging/whatsapp-command-router';
import { WhatsAppNotConnectedError } from '../../../src/server/messaging/whatsapp-messaging-manager';
import { getRepoDataPath } from '../../../src/server/paths';

vi.mock('../../../src/server/messaging/messaging-commands', async original => ({
    ...await original<object>(),
    handleMessagingCommand: async (command: any, deps: any) => {
        const { selection } = deps;
        switch (command.type) {
            case 'select-repo': selection.selectRepo(command.args); return `repo ${command.args}`;
            case 'select-topic': selection.selectTopic(selection.repoId() ?? 'none', command.args); return `topic ${command.args}`;
            case 'create-topic': selection.selectTopic(selection.repoId() ?? 'none', null); return 'new topic';
            case 'compact': return `compact ${(await deps.compactTarget())?.processId ?? '-'}`;
            case 'list-topics': return 'topic\n'.repeat(1000);
            case 'quota': throw new Error('SECRET');
            default: return `${command.type} ${selection.repoId()} ${selection.topicId(selection.repoId() ?? '')}`;
        }
    },
}));

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const FILE = path.resolve(path.dirname(nativeEntry), '..', '..', 'rust', 'server', 'tests', 'fixtures', 'whatsapp-requests.json');
const RECORD = process.env.COC_RECORD_WHATSAPP === '1';
const GROUP = 'g@g.us';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

it('routes one script of messages as coc-server does', async () => {
    const script: { steps: any[] } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-whatsapp-requests-'));
    const world: any = { group: GROUP, sends: [], adds: [], chats: {}, tasks: {}, projects: {}, workspaces: [], controls: false };
    let did: unknown[] = [], count = 0;
    /** The ids made up here, by the order in which they came up. */
    const ids: string[] = [];
    const known = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => {
        if (!ids.includes(id)) {ids.push(id);}
        return `T${ids.indexOf(id) + 1}`;
    });
    const receipts = (workspace: string) => {
        const file = getRepoDataPath(dataDir, workspace, 'whatsapp-native-bindings.json');
        return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).map((row: object) => known(JSON.stringify(row))) : [];
    };
    const folders = (workspace: string) => {
        const root = getRepoDataPath(dataDir, workspace, 'attachments');
        return fs.existsSync(root) ? fs.readdirSync(root).length : 0;
    };
    const selection = () => {
        const file = path.join(dataDir, 'messaging', 'whatsapp', 'native', 'state.json');
        return fs.existsSync(file) ? known(fs.readFileSync(file, 'utf8')) : '';
    };
    const store = {
        getProcess: async (id: string, workspace?: string) => {
            if (world.chats === 'broken') {throw new Error('unreadable');}
            const chat = world.chats[id];
            return chat && (!workspace || chat.metadata.workspaceId === workspace) ? structuredClone(chat) : undefined;
        },
        updateProcess: async () => {},
        getWorkspaces: async () => world.workspaces,
    };
    const queue = {
        on: () => {}, off: () => {},
        getTask: (id: string) => world.tasks[id],
        getAll: () => Object.values(world.tasks),
    };
    const send = async (text: string, quoted?: string) => {
        did.push(['send', known(text), quoted ?? null]);
        const planned = world.sends.shift() ?? {};
        if (planned.fail) {throw planned.fail === 'not-connected' ? new WhatsAppNotConnectedError() : new Error(planned.fail);}
        Object.assign(world, planned.then);
        return `S${++count}`;
    };
    const enqueue = async (workspaceId: string, prompt: string, mode: any, processId: string, id: string, botControl: any, images: any) => {
        did.push(['add', known(JSON.stringify([workspaceId, prompt, mode ?? null, processId, id])), images?.validatedImages?.length ?? 0]);
        const planned = world.adds.shift() ?? {};
        if (planned.fail !== 'refused') {
            const followUp = processId !== `queue_${id}`;
            world.tasks[id] = {
                id, type: 'chat', repoId: workspaceId, processId, status: 'queued', ...(botControl ? { botControl } : {}),
                payload: { kind: 'chat', workspaceId, prompt, relayRequestId: id, ...(followUp ? { processId } : {}) },
            };
        }
        if (planned.fail === 'unreadable') {world.tasks = {}; world.chats = 'broken';}
        if (planned.fail) {throw new Error(planned.fail);}
        return id;
    };
    const open = () => {
        const bindings = new WhatsAppBindings(dataDir, { store, queue } as never);
        const channel = { bindings, connected: () => true, groupJid: () => world.group, send };
        const questions = new AskUserQuestionRelayHub({ store: store as never, submitAnswers: async (...answers) => { did.push(['answers', answers[2]]); return true; } });
        questions.register(createWhatsAppQuestionTransport(channel));
        const answers = new WhatsAppAnswerRelay({ ...channel, store: store as never, queue: queue as never });
        const router = new WhatsAppCommandRouter({
            store: store as never, bindings, dataDir, groupJid: () => world.group, send, questions,
            enqueue, getTask: queue.getTask as never, topicQueue: queue as never,
            projectOrchestrator: async workspace => world.projects[workspace],
            getBotManagedConversationsEnabled: () => world.controls,
            react: async id => {
                did.push(['react', id]);
                if (world.reactions === 'broken') {throw new Error('no');}
            },
            queued: binding => { void answers.reconcileTask(binding.taskId); },
        });
        return { bindings, questions, router };
    };
    let { bindings, questions, router } = open();
    /** `<id>` in a step is the task of that message. */
    const real = (step: unknown) => JSON.parse(JSON.stringify(step).replace(/<(\w+)>/g, (_, id) => bindings.findMessage(id)!.taskId));
    const message = (value: any) => ({
        chatJid: value.chat ?? GROUP, senderJid: GROUP, fromMe: !value.other, messageId: value.id, text: value.text ?? '',
        ...(value.to ? { quotedMessageId: value.to } : {}),
        ...(value.images ? { images: value.images.map((kind: string) => ({
            mimeType: 'image/png',
            download: async () => {
                did.push(['download', kind]);
                if (kind === 'reset') {router.resetPendingImages();}
                else if (kind !== 'ok') {throw new ImageDownloadError(kind as never);}
                return PNG;
            },
        })) } : {}),
    });
    const run = async (step: any): Promise<unknown> => {
        if (step.world) {Object.assign(world, step.world); return null;}
        if (step.task) {
            if (step.set) {Object.assign(world.tasks[step.task], step.set);} else {delete world.tasks[step.task];}
            return null;
        }
        if (step.saved) {
            world.chats[step.saved] = { id: step.saved, ...step.as };
            return null;
        }
        if (step.restart) {
            ({ bindings, questions, router } = open());
            await bindings.restore(store as never);
            return null;
        }
        if (step.reset) {router.resetPendingImages(); return null;}
        if (step.release) {
            const binding = bindings.findMessage(step.release)!;
            binding.releaseState = 'released';
            bindings.update(binding);
            return null;
        }
        if (step.notice) {
            bindings.recordNotice({ groupJid: GROUP, workspaceId: step.workspace, processId: step.chat }, step.notice);
            return null;
        }
        if (step.ask) {return questions.relay({ processId: step.ask.chat, requestId: step.ask.request, questions: step.ask.questions });}
        const aborted = new AbortController();
        if (step.stopped) {aborted.abort();}
        const handled = (Array.isArray(step.message) ? step.message : [step.message])
            .map((one: any) => router.handle(message(one) as never, aborted.signal).then(() => 'ok', () => 'failed'));
        return Promise.all(handled);
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        let before: Record<string, any> = {};
        for (const entry of script.steps) {
            did = [];
            const answer = await run(real(entry.step));
            for (let i = 0; i < 5; i++) {await new Promise(resolve => setImmediate(resolve));}
            const now: Record<string, any> = { selection: selection() };
            for (const workspace of ['global-workspace-00', 'w1', 'w2']) {
                now[workspace] = [folders(workspace), ...receipts(workspace)];
            }
            const saved = Object.fromEntries(Object.entries(now).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])));
            before = now;
            const outcome = JSON.parse(JSON.stringify({ answer, did, saved }));
            if (RECORD) {entry.outcome = outcome;} else {expect(outcome, JSON.stringify(entry.step)).toEqual(entry.outcome);}
        }
        if (RECORD) {fs.writeFileSync(FILE, `{"steps": [\n${script.steps.map(s => `  ${JSON.stringify(s)}`).join(',\n')}\n]}\n`);}
    } finally {
        error.mockRestore();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
