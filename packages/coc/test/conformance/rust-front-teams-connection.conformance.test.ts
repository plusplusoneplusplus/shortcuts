/**
 * The Teams channel bridge of a whole server: its settings, and what it refuses
 * while it is off. Nothing here is signed in, so nothing reaches Teams.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { describe, expect, it } from 'vitest';
import { createCocClient, createCocTransport, MessagingProvider, MessagingService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront } from './targets';

const why = rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Rust front Teams connection${why ? ` [skipped: ${why}]` : ''}`, () => {
    it('serves a client', async () => {
        const front = await startRustFront('127.0.0.1', { COC_SECRET_STORE: 'file' });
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
