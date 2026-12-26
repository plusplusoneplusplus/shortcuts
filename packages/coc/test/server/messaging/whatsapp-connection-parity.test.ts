/**
 * The WhatsApp connection must act the same whichever process has it.
 * `rust/server/tests/fixtures/whatsapp-connection.json` in coc-native is a
 * script of requests and of what a made-up WhatsApp does, with what came of
 * each step, its keys on disk included, so either can go on where the other
 * stopped; this runs it on Node's connection, and coc-server's
 * `tests/whatsapp.rs` runs it on coc-server's. `COC_RECORD_WHATSAPP=1` writes
 * the outcomes from here. Nothing here reaches WhatsApp.
 */
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { expect, it, vi } from 'vitest';
import { fromJson, toJson, type DescMessage, type DescMethod } from '@bufbuild/protobuf';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import { codeToString } from '@connectrpc/connect/protocol-connect';
import { MessagingService } from '@plusplusoneplusplus/coc-api';
import { MessagingError, type BotOptions, type BotStatus, type InboundWAMessage, type MessagingErrorCode } from '@plusplusoneplusplus/coc-native';
import { createMessagingConnectionRpcs } from '../../../src/server/rpc/messaging-connections';
import { createWhatsAppMessaging } from '../../../src/server/messaging/whatsapp-messaging-handler';
import { WhatsAppMessagingManager } from '../../../src/server/messaging/whatsapp-messaging-manager';

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const FILE = path.resolve(path.dirname(nativeEntry), '..', '..', 'rust', 'server', 'tests', 'fixtures', 'whatsapp-connection.json');
const RECORD = process.env.COC_RECORD_WHATSAPP === '1';

/** How the bot words what WhatsApp's `code` means for a read and for a write. */
const CODES: Record<string, MessagingErrorCode> = { Start: 'Connection', Groups: 'Read' };
const UNCERTAIN = ['Send', 'Timeout'];
const failure = (code: string, write: boolean) =>
    new MessagingError(CODES[code] ?? code as MessagingErrorCode, write && UNCERTAIN.includes(code) ? 'Unknown' : 'NotAttempted');

it('runs one script of a WhatsApp connection as coc-server does', async () => {
    const script: { steps: any[] } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-whatsapp-parity-'));
    const directory = path.join(dataDir, 'messaging', 'whatsapp', 'native');
    const keysFile = path.join(directory, 'auth', 'whatsapp.db');
    const keys = () => fs.existsSync(keysFile) ? fs.readFileSync(keysFile, 'utf8') : null;
    let calls: string[] = [], got: unknown[] = [], sent = 0, groups = 0, resets = 0, connects = 0;
    let options: BotOptions | undefined;
    const failures: { op: string; code: string }[] = [];
    const check = (op: string, write = true) => {
        const at = failures.findIndex(f => f.op === op);
        if (at >= 0) {throw failure(failures.splice(at, 1)[0].code, write);}
    };
    const createBot = async (made: BotOptions) => {
        options = made;
        const status = (now: BotStatus) => made.onStatusChange?.(now);
        calls.push(`bot ${made.deviceName} ${path.relative(directory, made.sessionDir)} images=${made.receiveImages}`);
        return {
            start: async () => {
                calls.push('start');
                status('connecting');
                // Like WhatsApp's keys, these change with every use, and without the old ones the phone has to link again.
                fs.mkdirSync(made.sessionDir, { recursive: true });
                fs.writeFileSync(keysFile, `${keys() ?? 'linked'}+`);
                try { check('start', false); } catch (error) { status('disconnected'); throw error; }
                status('connected');
            },
            stop: async () => { calls.push('stop'); status('disconnected'); },
            send: async (jid: string, text: string, sendOptions?: { replyToId?: string }) => {
                calls.push(`send ${jid} ${text} ${sendOptions?.replyToId ?? ''}`);
                check('send');
                return `S${++sent}`;
            },
            react: async (jid: string, id: string, emoji: string) => { calls.push(`react ${jid} ${id} ${emoji}`); check('react'); },
            listGroups: async () => { calls.push('groups'); check('groups', false); return [{ jid: '1@g.us', name: 'Home' }]; },
            createGroup: async (name: string) => {
                calls.push(`create ${name}`);
                status('creating-group');
                try { check('createGroup'); } finally { status('connected'); }
                return `9${++groups}@g.us`;
            },
            getMirrorAccountKey: () => 'account',
        };
    };
    const start = () => {
        const manager = new WhatsAppMessagingManager(dataDir, { createBot });
        manager.setMessageHandler(async message => { got.push(message); });
        manager.setConnectionResetHandler(() => { resets++; });
        manager.setConnectedHandler(() => { connects++; });
        const { ops } = createWhatsAppMessaging({ dataDir, manager });
        const transport = createRouterTransport(router => { router.service(MessagingService, createMessagingConnectionRpcs({ whatsapp: ops })); });
        return { manager, transport };
    };
    let { manager, transport } = start();
    /** What a bot of WhatsApp's own does with a message before it passes it on. */
    const passes = (m: InboundWAMessage) => m.chatJid === m.senderJid && m.chatJid !== 'status@broadcast' && m.text !== '';
    const run = async (step: any): Promise<unknown> => {
        if (step.call) {
            const method = Object.values(MessagingService.method).find(m => m.name === step.call) as DescMethod & { input: DescMessage; output: DescMessage };
            try {
                const answer = await transport.unary(method as never, undefined, undefined, undefined, fromJson(method.input, step.request) as never);
                return toJson(method.output, answer.message as never);
            } catch (error) {
                const { code, rawMessage } = ConnectError.from(error, Code.Internal);
                return { code: codeToString(code), message: rawMessage };
            }
        }
        if (step.fail) {failures.push({ op: step.fail, code: step.code}); return null;}
        if (step.bot) {
            const { status, qr, message } = step.bot;
            if (status) {options?.onStatusChange?.(status);}
            if (qr) {options?.onQR?.(qr);}
            if (message && passes(message)) {await options?.onMessage(message);}
            return null;
        }
        if (step.savedAgain) {
            await manager.disconnectForShutdown();
            ({ manager, transport } = start());
            return manager.getStatus();
        }
        try {
            const answer = step.do === 'send' ? await manager.send(step.text, step.reply)
                : step.do === 'react' ? await manager.react(step.id)
                    : step.do === 'connect' ? await manager.connect() : await manager.disconnect();
            return answer ?? null;
        } catch (error) {
            return { failure: (error as Error).message };
        }
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        for (const entry of script.steps) {
            [calls, got, resets, connects] = [[], [], 0, 0];
            const answer = await run(entry.step);
            await new Promise(resolve => setTimeout(resolve, 0));
            const file = path.join(directory, 'config.json');
            const saved = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
            const outcome = JSON.parse(JSON.stringify({ answer, status: manager.getStatus(), saved, keys: keys(), calls, got, resets, connects }));
            if (RECORD) {entry.outcome = outcome;} else {expect(outcome, JSON.stringify(entry.step)).toEqual(entry.outcome);}
        }
        if (RECORD) {fs.writeFileSync(FILE, `{"steps": [\n${script.steps.map(s => `  ${JSON.stringify(s)}`).join(',\n')}\n]}\n`);}
    } finally {
        error.mockRestore();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
