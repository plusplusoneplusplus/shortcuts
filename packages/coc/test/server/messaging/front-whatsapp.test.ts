import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageDownloadError, MessagingError, type InboundWAMessage } from '@plusplusoneplusplus/coc-native';
import { FrontWhatsApp, whatsappFrontRegistration } from '../../../src/server/messaging/front-whatsapp';
import { WhatsAppNotConnectedError } from '../../../src/server/messaging/whatsapp-messaging-manager';

const directories: string[] = [];
const directory = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-whatsapp-'));
    directories.push(dir);
    return dir;
};
afterEach(() => { for (const dir of directories.splice(0)) {fs.rmSync(dir, { recursive: true, force: true });} });

const STATE = {
    revision: 1, resets: 0, connects: 0, accountKey: null as string | null, enabled: true, deviceName: 'CoC',
    groupJid: '1@g.us', groupName: 'Home', status: 'connecting', error: null, qr: null,
};
const MESSAGE = { chatJid: '1@g.us', senderJid: '1@g.us', fromMe: true, messageId: 'M1', text: 'hi' };

/** coc-server's side: what it was asked, and what `answer` says. */
function setup(answer: (op: string, body: any) => unknown = () => ({ result: null }), dataDir = directory()) {
    const calls: [string, unknown][] = [];
    let state = STATE;
    const whatsapp = new FrontWhatsApp(dataDir, {
        channel: {
            call: async (store: string, op: string, body: unknown) => {
                expect(store).toBe('whatsapp');
                await Promise.resolve();
                calls.push([op, body]);
                return (op === 'download-image' ? await answer(op, body) : { state, ...await answer(op, body) as object }) as never;
            },
        },
    });
    const { events } = whatsappFrontRegistration({ whatsapp });
    const seen = { got: [] as [InboundWAMessage, AbortSignal | undefined][], resets: 0, connects: 0, disposed: 0 };
    whatsapp.setMessageHandler(async (message, signal) => { seen.got.push([message, signal]); });
    whatsapp.setConnectionResetHandler(() => { seen.resets++; });
    whatsapp.setConnectedHandler(() => { seen.connects++; });
    whatsapp.setDisposeHandler(() => { seen.disposed++; });
    const change = async (next: Partial<typeof STATE>) => {
        state = { ...state, revision: state.revision + 1, ...next };
        await events!['whatsapp-state'].handle({ state: JSON.stringify(state) });
        await Promise.resolve();
    };
    const say = (message: object) => events!['whatsapp-message'].handle({ message: JSON.stringify({ resets: state.resets, images: [], ...MESSAGE, ...message }) });
    return { whatsapp, calls, seen, change, say, dataDir };
}

describe('a WhatsApp connection that coc-server owns', () => {
    it('knows the saved settings at once, and refuses ones that cannot be read', async () => {
        const dataDir = directory();
        const file = path.join(dataDir, 'messaging', 'whatsapp', 'native', 'config.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ enabled: true, deviceName: 'Desk', groupJid: null, groupName: null }));
        const { whatsapp, calls } = setup(undefined, dataDir);
        expect(whatsapp.getStatus()).toEqual({ enabled: true, deviceName: 'Desk', groupJid: null, groupName: null, status: 'disconnected', error: null, qr: null });
        await whatsapp.connect(true);
        expect(calls).toEqual([['configure', { dataDir }], ['connect', { repair: true }]]);
        fs.writeFileSync(file, '{"enabled":"yes"}');
        expect(() => setup(undefined, dataDir)).toThrow('Cannot read WhatsApp configuration: Invalid WhatsApp configuration');
    });

    it('asks coc-server, and throws what its own connection would', async () => {
        const answers: Record<string, unknown> = {
            send: { result: 'S1' }, groups: { failure: { kind: 'messaging', code: 'Send', delivery: 'Unknown' } },
            react: { failure: { kind: 'not-connected' } }, 'create-group': { failure: { kind: 'message', message: 'made too late' } },
        };
        const { whatsapp, calls } = setup(op => answers[op] ?? { result: null });
        expect(await whatsapp.send('hello', 'M1')).toBe('S1');
        await whatsapp.updateConfig({ groupName: null });
        const failure = await whatsapp.listGroups().catch(error => error);
        expect(failure).toBeInstanceOf(MessagingError);
        expect(failure).toMatchObject({ code: 'Send', delivery: 'Unknown', message: 'Messaging operation failed: Send (Unknown).' });
        await expect(whatsapp.react('M1')).rejects.toBeInstanceOf(WhatsAppNotConnectedError);
        await expect(whatsapp.createGroup('CoC')).rejects.toThrow('made too late');
        await whatsapp.disconnectForShutdown();
        expect(calls.slice(1)).toEqual([
            ['send', { text: 'hello', replyTo: 'M1' }], ['update', { config: { groupName: null } }], ['groups', {}],
            ['react', { messageId: 'M1' }], ['create-group', { name: 'CoC' }], ['disconnect', {}],
        ]);
    });

    it('keeps the newest state and counts what happened between two', async () => {
        const { whatsapp, seen, change } = setup();
        await change({ revision: 5, status: 'connected', connects: 1, accountKey: 'me' });
        expect([whatsapp.getStatus().status, whatsapp.getMirrorAccountKey(), seen.connects, seen.resets]).toEqual(['connected', 'me', 1, 0]);
        await change({ revision: 4, status: 'connecting', resets: 1 });
        expect([whatsapp.getStatus().status, seen.resets]).toEqual(['connected', 0]);
        // Gone and back again before this process was told.
        await change({ revision: 9, status: 'connected', connects: 2, resets: 3 });
        expect([seen.connects, seen.resets]).toEqual([2, 1]);
    });

    it('hands on messages until a reset', async () => {
        const { whatsapp, seen, change, say } = setup();
        await change({ status: 'connected' });
        say({ quotedMessageId: 'M0' });
        const [message, signal] = seen.got[0];
        expect(message).toEqual({ ...MESSAGE, quotedMessageId: 'M0' });
        expect(signal!.aborted).toBe(false);
        await change({ resets: 1 });
        expect(signal!.aborted).toBe(true);
        say({ resets: 0 });
        expect(seen.got).toHaveLength(1);
        whatsapp.setMessageHandler(async () => { throw new Error('contained'); });
        say({});
        whatsapp.dispose();
        say({});
        await change({ status: 'disconnected', resets: 2, connects: 7 });
        expect([seen.got.length, seen.resets, seen.connects, seen.disposed]).toEqual([1, 2, 0, 1]);
    });

    it('downloads the images of a message', async () => {
        const answers: Record<string, () => unknown> = {
            a: () => ({ bytes: Buffer.from('png').toString('base64') }), b: () => ({ failure: 'size-limit' }),
            c: () => { throw new Error('gone'); }, d: () => new Promise(() => {}),
        };
        const { seen, calls, change, say } = setup((op, body) => op === 'download-image' ? answers[body.id]() : { result: null });
        await change({ status: 'connected' });
        say({ images: [...'abcd'].map(id => ({ id, mimeType: 'image/png' })).concat({ id: 'e', mimeType: 'image/tiff' }) });
        const images = seen.got[0][0].images!;
        expect(images.map(image => image.mimeType)).toEqual(['image/png', 'image/png', 'image/png', 'image/png', 'image/tiff']);
        expect(await images[0].download({ maxBytes: 9, timeoutMs: 60_000 })).toEqual(Buffer.from('png'));
        expect(calls.at(-1)).toEqual(['download-image', { id: 'a', maxBytes: 9, timeoutMs: 30_000 }]);
        const code = (at: number, signal?: AbortSignal) => images[at].download({ maxBytes: 9, signal }).catch(error => {
            expect(error).toBeInstanceOf(ImageDownloadError);
            return error.code;
        });
        expect([await code(1), await code(2), await code(4), await code(0, AbortSignal.abort())]).toEqual(['size-limit', 'download', 'unsupported', 'cancelled']);
        await expect(images[0].download({ maxBytes: 0 })).rejects.toThrow(RangeError);
        const waiting = code(3);
        await vi.waitFor(() => expect(calls.at(-1)?.[1]).toMatchObject({ id: 'd' }));
        await change({ resets: 1 });
        expect(await waiting).toBe('cancelled');
        expect(await code(0)).toBe('cancelled');
    });
});
