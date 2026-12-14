import { describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    CreateMessagingGroupRequestSchema, GetMessagingConnectionRequestSchema, ListMessagingGroupsRequestSchema,
    MessagingProvider, UpdateMessagingConnectionRequestSchema,
} from '@plusplusoneplusplus/coc-api';
import { registerWhatsAppMessagingRoutes } from '../../../src/server/messaging/whatsapp-messaging-handler';
import type { WhatsAppMessagingManager } from '../../../src/server/messaging/whatsapp-messaging-manager';
import { createMessagingConnectionRpcs } from '../../../src/server/rpc/messaging-connections';
import { sendJSON } from '../../../src/server/core/api-handler';
import type { Route } from '../../../src/server/types';

const ctx = {} as never;
const code = (p: unknown) => Promise.resolve(p).then(() => Code.Ok, e => ConnectError.from(e).code);

function setup() {
    let status = { enabled: false, status: 'disconnected', qr: null, error: null as string | null };
    const manager = {
        getStatus: () => ({ ...status }),
        updateConfig: vi.fn(async (patch: Record<string, unknown>) => { status = { ...status, ...patch } as typeof status; }),
        connect: vi.fn(async () => { status = { ...status, status: 'connected' }; }),
        listGroups: vi.fn(async () => [{ jid: 'a@g.us', name: 'A' }]),
        createGroup: vi.fn(async (name: string) => ({ jid: 'n@g.us', name })),
    };
    const routes: Route[] = [];
    registerWhatsAppMessagingRoutes(routes, { dataDir: '/unused', manager: manager as unknown as WhatsAppMessagingManager });
    routes.push({ method: 'GET', pattern: '/api/messaging/teams/status', handler: (_req, res) => sendJSON(res, 200, { enabled: true }) });
    routes.push({ method: 'GET', pattern: '/api/messaging/teams/reactions/status', handler: (_req, res) => sendJSON(res, 200, { state: 'disabled' }) });
    return { manager, rpcs: createMessagingConnectionRpcs(routes) };
}

describe('MessagingService connection RPCs', () => {
    it('reads Teams status with its optional parts', async () => {
        const { rpcs } = setup();
        const answer = await rpcs.getMessagingConnection(create(GetMessagingConnectionRequestSchema, { provider: MessagingProvider.TEAMS }), ctx);
        expect(answer).toEqual({ status: { enabled: true }, ic3OwnCommands: undefined, reactions: { state: 'disabled' } });
        expect(await code(rpcs.getMessagingConnection(create(GetMessagingConnectionRequestSchema, {}), ctx))).toBe(Code.InvalidArgument);
    });

    it('saves WhatsApp config, then reconnects, answering the status', async () => {
        const { rpcs, manager } = setup();
        const saved = await rpcs.updateMessagingConnection(create(UpdateMessagingConnectionRequestSchema, {
            provider: MessagingProvider.WHATSAPP, config: { enabled: true },
        }), ctx);
        expect(saved.status).toMatchObject({ enabled: true, status: 'disconnected' });
        const reconnected = await rpcs.updateMessagingConnection(create(UpdateMessagingConnectionRequestSchema, {
            provider: MessagingProvider.WHATSAPP, reconnect: true, repair: true,
        }), ctx);
        expect(reconnected.status).toMatchObject({ status: 'connected' });
        expect(manager.connect).toHaveBeenCalledWith(true);
        expect(await code(rpcs.updateMessagingConnection(create(UpdateMessagingConnectionRequestSchema, {
            provider: MessagingProvider.WHATSAPP, config: { bogus: 1 },
        }), ctx))).toBe(Code.InvalidArgument);
        expect(await code(rpcs.updateMessagingConnection(create(UpdateMessagingConnectionRequestSchema, { provider: MessagingProvider.WHATSAPP }), ctx))).toBe(Code.InvalidArgument);
    });

    it('lists and creates WhatsApp groups only while it is on', async () => {
        const { rpcs } = setup();
        const list = create(ListMessagingGroupsRequestSchema, { provider: MessagingProvider.WHATSAPP });
        expect(await code(rpcs.listMessagingGroups(list, ctx))).toBe(Code.FailedPrecondition);
        await rpcs.updateMessagingConnection(create(UpdateMessagingConnectionRequestSchema, { provider: MessagingProvider.WHATSAPP, config: { enabled: true } }), ctx);
        expect((await rpcs.listMessagingGroups(list, ctx)).groups.map(g => [g.id, g.name])).toEqual([['a@g.us', 'A']]);
        const created = await rpcs.createMessagingGroup(create(CreateMessagingGroupRequestSchema, { provider: MessagingProvider.WHATSAPP, name: ' New ' }), ctx);
        expect(created.group).toMatchObject({ id: 'n@g.us', name: 'New' });
        expect(await code(rpcs.listMessagingGroups(create(ListMessagingGroupsRequestSchema, { provider: MessagingProvider.TEAMS }), ctx))).toBe(Code.InvalidArgument);
    });
});
