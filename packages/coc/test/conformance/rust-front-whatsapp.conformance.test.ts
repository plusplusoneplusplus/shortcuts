/**
 * The WhatsApp connection in coc-server (`COC_STORE_OWNER_WHATSAPP=server`),
 * end to end: its settings are read, changed and refused alike whether Node or
 * coc-server answers. WhatsApp stays switched off, so nothing here links a
 * device or reaches WhatsApp. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCocClient, createCocTransport, MessagingProvider, MessagingService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();
const provider = MessagingProvider.WHATSAPP;

/** The answers of one server, and the settings file they left. */
async function transcript(front: RustFront): Promise<unknown[]> {
    const messaging = createCocClient(MessagingService, createCocTransport({ baseUrl: front.url }));
    const answers: unknown[] = [];
    const ask = async (request: Promise<{ status?: unknown }>) => {
        answers.push(await request.then(answer => answer.status, error => [error.code, error.rawMessage]));
    };
    const show = () => ask(messaging.getMessagingConnection({ provider }));
    await show();
    await ask(messaging.updateMessagingConnection({ provider, config: { deviceName: 'Désk "1"', groupJid: '1@g.us', groupName: 'Home' } }));
    await show();
    await ask(messaging.updateMessagingConnection({ provider, config: { groupJid: '../unsafe' } }));
    await ask(messaging.updateMessagingConnection({ provider, reconnect: true, repair: true }));
    await ask(messaging.updateMessagingConnection({ provider }));
    await ask(messaging.listMessagingGroups({ provider }) as never);
    await ask(messaging.listMessagingGroups({ provider: MessagingProvider.TEAMS }) as never);
    await ask(messaging.createMessagingGroup({ provider, name: 'CoC' }) as never);
    await ask(messaging.updateMessagingConnection({ provider, config: { enabled: false, groupJid: null } }));
    // Another network's connection is Node's.
    await ask(messaging.getMessagingConnection({ provider: MessagingProvider.UNSPECIFIED }));
    const folder = path.join(front.dataDir, 'messaging', 'whatsapp', 'native');
    answers.push(fs.readdirSync(folder), fs.readFileSync(path.join(folder, 'config.json'), 'utf8'));
    return answers;
}

describe.skipIf(why !== undefined)(`the WhatsApp connection in coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront | undefined;
    afterEach(async () => { await front?.close(); front = undefined; });

    it('answers as Node does', async () => {
        const seen: unknown[][] = [];
        for (const env of [
            {},
            { COC_STORE_OWNER_WHATSAPP: 'server' },
            { COC_STORE_OWNER_WHATSAPP: 'server', COC_STORE_OWNER_TEAMS_CHATS: 'server', COC_SERVICE_OWNER_MESSAGING_SERVICE: 'server' },
        ]) {
            front = await startRustFront('127.0.0.1', env);
            seen.push(await transcript(front));
            await front.close();
            front = undefined;
        }
        expect(seen[0][2]).toMatchObject({ enabled: false, deviceName: 'Désk "1"', groupJid: '1@g.us', status: 'disconnected' });
        expect(seen[1]).toEqual(seen[0]);
        expect(seen[2]).toEqual(seen[0]);
    }, 180_000);
});
