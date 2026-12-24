/**
 * The Teams channel bridge owned by coc-server
 * (COC_STORE_OWNER_TEAMS_CONNECTION=server) must do what Node's does: the suite
 * of Node's own connection runs against a coc-server. Nothing here is signed
 * in, so nothing reaches Teams. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { describe, expect, it } from 'vitest';
import { FrontTeamsConnection, teamsConnectionFrontRegistration } from '../../src/server/messaging/front-teams-connection';
import { createCocClient, createCocTransport, MessagingProvider, MessagingService } from '@plusplusoneplusplus/coc-api';
import { teamsConnectionSuite } from '../helpers/teams-connection-suite';
import { rustFrontUnavailable, startFrontBesideStandIn, startRustFront } from './targets';

const why = rustFrontUnavailable();
const OWNERS = { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_TEAMS_CONNECTION: 'server' };

describe.skipIf(why !== undefined)(`Rust front Teams connection${why ? ` [skipped: ${why}]` : ''}`, () => {
    teamsConnectionSuite(async dataDir => {
        const front = await startFrontBesideStandIn(OWNERS);
        await front.channel.call('sqlite', 'open', { dataDir });
        const manager = new FrontTeamsConnection(dataDir, { channel: front.channel, getObservabilityEnabled: () => true });
        await front.serveEvents([teamsConnectionFrontRegistration({ teamsConnection: manager, messagingConnections: {} })]);
        return {
            manager,
            close: async () => {
                await manager.disconnectForShutdown();
                manager.dispose();
                await front.close();
            },
        };
    });

    it.each(['node', 'server'])('serves a client of the whole server, with its service in %s', async owner => {
        const front = await startRustFront('127.0.0.1', { ...OWNERS, COC_SECRET_STORE: 'file', COC_STORE_OWNER_TEAMS_CHATS: 'server', COC_SERVICE_OWNER_MESSAGING_SERVICE: owner });
        try {
            const client = createCocClient(MessagingService, createCocTransport({ baseUrl: front.url }));
            const provider = MessagingProvider.TEAMS;
            expect((await client.getMessagingConnection({ provider })).status).toMatchObject({ status: 'disconnected', enabled: false });
            expect((await client.updateMessagingConnection({ provider, config: { ic3Region: 'emea' } })).status).toMatchObject({ ic3Region: 'emea' });
            await expect(client.updateMessagingConnection({ provider, reconnect: true })).rejects.toThrow('Teams integration is disabled');
            await expect(client.getChannelBinding({})).rejects.toThrow('Connect Teams before configuring the channel binding');
            await expect(client.listMessagingConnectionAttempts({ provider })).rejects.toThrow('Teams connection history is unavailable');
            await expect(client.listChannelBindingChats({ repoId: 'none' })).rejects.toThrow('Select an available workspace');
        } finally {
            await front.close();
        }
    }, 60_000);
});
