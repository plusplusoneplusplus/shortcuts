import { describe, expect, it, vi } from 'vitest';

vi.unmock('../../../src/react/api/messagingConnections');
const { messagingFetch } = await import('../../../src/react/api/messagingConnections');

type Call = { url: string; body: any };

function fake(answer: (call: Call) => { status?: number; body: unknown }) {
    const calls: Call[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        const raw = init?.body;
        const text = typeof raw === 'string' ? raw : raw ? new TextDecoder().decode(raw as Uint8Array) : '';
        const call = { url: String(url), body: text ? JSON.parse(text) : undefined };
        calls.push(call);
        const { status = 200, body } = answer(call);
        return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    });
    return { f: messagingFetch({ apiBase: 'https://m.test/api', fetch }), calls };
}

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('messagingFetch over MessagingService', () => {
    it('reads Teams status and the IC3 part, 404 when the part is missing', async () => {
        const { f, calls } = fake(() => ({ body: { status: { enabled: true, status: 'connected' }, ic3OwnCommands: { state: 'connected' } } }));
        expect(await (await f('https://m.test/api/messaging/teams/status')).json()).toEqual({ enabled: true, status: 'connected' });
        expect(calls[0]).toEqual({ url: 'https://m.test/rpc/coc.v1.MessagingService/GetMessagingConnection', body: { provider: 'MESSAGING_PROVIDER_TEAMS' } });
        expect(await (await f('https://m.test/api/messaging/teams/ic3-own-commands/status')).json()).toEqual({ state: 'connected' });
        expect((await f('https://m.test/api/messaging/teams/reactions/status')).status).toBe(404);
    });

    it('saves WhatsApp config, reconnects with repair, and creates a group', async () => {
        const { f, calls } = fake(call => call.url.endsWith('/CreateMessagingGroup')
            ? { body: { group: { id: 'g@g.us', name: 'CoC' } } }
            : { body: { status: { enabled: true } } });
        expect(await (await f('/api/messaging/whatsapp/config', post({ enabled: true }))).json()).toEqual({ ok: true });
        expect(calls[0].body).toEqual({ provider: 'MESSAGING_PROVIDER_WHATSAPP', config: { enabled: true } });
        expect(await (await f('/api/messaging/whatsapp/reconnect', post({ repair: true }))).json()).toEqual({ ok: true, status: { enabled: true } });
        expect(calls[1].body).toEqual({ provider: 'MESSAGING_PROVIDER_WHATSAPP', reconnect: true, repair: true });
        const created = await f('/api/messaging/whatsapp/groups', post({ name: 'CoC' }));
        expect(created.status).toBe(201);
        expect(await created.json()).toEqual({ jid: 'g@g.us', name: 'CoC' });
    });

    it('pages attempts and binds the channel with an expected-unbound guard', async () => {
        const { f, calls } = fake(call => call.url.endsWith('/ListMessagingConnectionAttempts')
            ? { body: { attempts: [{ id: 'a1' }], total: 1, nextOffset: -1 } }
            : call.url.endsWith('/UpdateChannelBinding') ? { body: { binding: { repoId: 'ws', chatId: 'c1' } } }
                : { status: 404, body: { code: 'not_found', message: 'Teams connection history is unavailable' } });
        expect(await (await f('/api/messaging/teams/attempts?offset=0&limit=20')).json()).toEqual({ attempts: [{ id: 'a1' }], total: 1, nextOffset: null });
        expect(calls[0].body).toEqual({ provider: 'MESSAGING_PROVIDER_TEAMS', limit: 20 });
        expect(await (await f('/api/messaging/teams/channel-binding', post({ workspaceId: 'ws', processId: 'c1', expectedBinding: null }))).json())
            .toEqual({ workspaceId: 'ws', processId: 'c1' });
        expect(calls[1].body).toEqual({ binding: { repoId: 'ws', chatId: 'c1' }, expectUnbound: true });
        const missing = await f('/api/messaging/teams/attempts/abc');
        expect(missing.status).toBe(404);
        expect(await missing.json()).toEqual({ error: 'Teams connection history is unavailable' });
    });
});
