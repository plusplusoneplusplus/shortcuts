/**
 * What somebody writes in the Teams channel must reach the same chat, and get
 * the same reply, from Node and coc-server.
 * `rust/server/tests/fixtures/teams-requests.json` in coc-native is a script
 * with what came of each step; this runs it on Node's handler, and coc-server's
 * `tests/teams_requests.rs` runs it on coc-server's. `COC_RECORD_TEAMS=1`
 * writes the outcomes from here. The commands themselves are made up: they
 * have their own script. Nothing here reaches Teams.
 */
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { expect, it, vi } from 'vitest';
import { formatTeamsOutbound, ImageDownloadError } from '@plusplusoneplusplus/coc-native';
import { AskUserQuestionRelayHub } from '../../../src/server/messaging/ask-user-relay';
import { createTeamsMessaging } from '../../../src/server/messaging/teams-messaging-handler';

vi.mock('../../../src/server/messaging/messaging-commands', async original => ({
    ...await original<object>(),
    handleMessagingCommand: async (command: any) => `${command.type}\n`.repeat(600),
    readQuotaReply: async () => { throw new Error('no quota'); },
    compactChatReply: async (_store: unknown, _compact: unknown, target: any, args: string, _escape: unknown, origin: any) =>
        ['compact', target.workspaceId, target.processId, args, origin.connector, origin.chatKey, origin.threadId].join(' '),
}));

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const FILE = path.resolve(path.dirname(nativeEntry), '..', '..', 'rust', 'server', 'tests', 'fixtures', 'teams-requests.json');
const RECORD = process.env.COC_RECORD_TEAMS === '1';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

it('routes one script of messages as coc-server does', async () => {
    const script: { steps: any[] } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-teams-requests-'));
    const world: any = { sends: [], adds: [], chats: {}, tasks: {}, workspaces: [] };
    let did: unknown[] = [], reacted: unknown[] = [], count = 0;
    /** The ids made up here by their names. One request has one name, though Node gives it two ids. */
    const names = new Map<string, string>();
    const known = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => names.get(id) ?? '?')
        .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'now');
    /** Every saved record by its path, and how many folders of images there are. */
    const records = (): Record<string, unknown> => {
        const files = fs.readdirSync(dataDir, { recursive: true, encoding: 'utf8' }).map(file => file.split(path.sep).join('/')).sort();
        return {
            ...Object.fromEntries(files.filter(file => file.endsWith('.json')).map(file => [file, known(fs.readFileSync(path.join(dataDir, file), 'utf8'))])),
            images: files.filter(file => /\/attachments\/[^/]+$/.test(file)).length,
        };
    };
    const store = {
        getProcess: async (id: string, workspace?: string) => {
            const chat = world.chats[id];
            return chat && (!workspace || chat.metadata.workspaceId === workspace) ? structuredClone(chat) : undefined;
        },
        updateProcess: async () => {},
        getWorkspaces: async () => world.workspaces.map((of: any) => ({ ...of, rootPath: of.rootPath?.replace('$DIR', dataDir) })),
    };
    const queue = { on: () => {}, off: () => {}, getTask: (id: string) => world.tasks[id], getAll: () => Object.values(world.tasks) };
    const open = () => {
        const questions = new AskUserQuestionRelayHub({ store: store as never, submitAnswers: async (...answers) => { did.push(['answers', answers[2]]); return true; } });
        let handle: any, lifecycle: any, relay: any;
        const manager = {
            getStatus: () => ({ enabled: true, status: 'connected', teamId: 'team', channelId: world.channel }),
            getMirrorAccountKey: () => world.account,
            isMirrorSender: (message: any) => message.senderAadId === 'me',
            setAnswerRelay: (own: unknown) => { relay = own; },
            setImageLifecycle: (own: unknown) => { lifecycle = own; },
            setMessageHandler: (own: unknown) => { handle = own; },
            recordEvent: (kind: string) => { did.push(['event', kind]); },
            reactToChannelMessage: async ({ messageId }: any) => {
                reacted.push(messageId);
                if (world.reactions === 'broken') {throw new Error('no');}
            },
            sendMessage: async (text: string, root?: string, source?: any) => {
                did.push(['send', formatTeamsOutbound(text, source), root ?? null]);
                if (world.sends.shift() === 'refused') {throw new Error('refused');}
                const id = `S${++count}`;
                if (root && world.enabled) {relay.recordOutbound('team', world.channel, root, id);}
                return id;
            },
        };
        createTeamsMessaging({
            dataDir, manager: manager as never, store: store as never, relayQueue: queue as never, questionRelay: questions,
            enqueueChat: async () => { throw new Error('no new chats'); },
            enqueueRelayChat: async () => { throw new Error('no new chats'); },
            executeFollowUp: async () => { throw new Error('only relayed'); },
            getAnswerRelayEnabled: () => world.enabled,
            getMessageReactionEnabled: () => !!world.reactions,
            admitRelayFollowUp: async (chat, prompt, requestId, mode, taskId, images) => {
                const name = `T${new Set(names.values()).size + 1}`;
                names.set(requestId, name).set(taskId!, name);
                const { workspaceId } = chat.metadata!;
                did.push(['add', workspaceId, chat.id, name, prompt, mode ?? null, images?.validatedImages?.length ?? 0]);
                const planned = world.adds.shift();
                if (planned !== 'refused') {
                    world.tasks[taskId!] = {
                        id: taskId, type: 'chat', repoId: workspaceId, processId: chat.id, status: 'queued',
                        payload: { kind: 'chat', workspaceId, processId: chat.id, prompt, relayRequestId: requestId, imageTempDir: images?.imageTempDir },
                    };
                }
                if (planned) {throw new Error(planned);}
                return { taskId };
            },
        });
        lifecycle.start();
        return { questions, handle, lifecycle };
    };
    let bridge = open();
    const message = (value: any) => ({
        channelId: world.channel, messageId: value.id, text: value.text ?? '',
        senderAadId: value.from === undefined ? 'me' : value.from ?? undefined, senderName: value.name,
        ...(value.to ? { replyToMessageId: value.to } : {}), ...(value.at ? { createdDateTime: value.at } : {}),
        ...(value.bot ? { botAuthored: true } : {}), ...(value.replay ? { initializationReplay: true } : {}),
        ...(value.selection ? { historicalSelectionReplay: true } : {}),
        ...(value.images ? { images: value.images.map((kind: string) => ({
            mimeType: 'image/png',
            download: async () => {
                did.push(['download', kind]);
                if (kind === 'reset') {bridge.lifecycle.stop(); bridge.lifecycle.start();}
                else if (kind === 'unbind') {world.chats = {};}
                else if (kind !== 'ok') {throw new ImageDownloadError(kind as never);}
                return PNG;
            },
        })) } : {}),
    });
    const run = async (step: any): Promise<unknown> => {
        if (step.world) {Object.assign(world, structuredClone(step.world)); return null;}
        if (step.restart) {bridge = open(); return null;}
        if (step.reset) {bridge.lifecycle.stop(); bridge.lifecycle.start(); return null;}
        if (step.ask) {return bridge.questions.relay({ processId: step.ask.chat, requestId: step.ask.request, questions: step.ask.questions, origin: step.ask.origin });}
        const observe = (kind: string) => { did.push(['event', kind]); };
        return Promise.all([step.message].flat().map((one: any) => bridge.handle(message(one), observe).then(() => 'ok', () => 'failed')));
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        let before: Record<string, unknown> = {};
        for (const entry of script.steps) {
            [did, reacted] = [[], []];
            const answer = await run(entry.step);
            for (let i = 0; i < 5; i++) {await new Promise(resolve => setImmediate(resolve));}
            const now = records();
            const saved = Object.fromEntries(Object.entries(now).filter(([file, text]) => text !== before[file]));
            const gone = Object.keys(before).filter(file => !(file in now));
            before = now;
            const outcome = JSON.parse(JSON.stringify({ answer, did, reacted, saved, gone }));
            if (RECORD) {entry.outcome = outcome;} else {expect(outcome, JSON.stringify(entry.step)).toEqual(entry.outcome);}
        }
        if (RECORD) {fs.writeFileSync(FILE, `{"steps": [\n${script.steps.map(s => `  ${JSON.stringify(s)}`).join(',\n')}\n]}\n`);}
    } finally {
        error.mockRestore();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}, 60_000);
