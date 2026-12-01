/**
 * Conformance tests — verify both concrete connectors satisfy the
 * MessagingConnector contract (compile-time and runtime).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { MessagingConnector, ConnectorStatus } from '../../src/core';
import { TeamsBot } from '../../src/teams';
import { WhatsAppBot } from '../../src/whatsapp';

const CONNECTOR_STATUSES: ConnectorStatus[] = [
    'disconnected', 'connecting', 'authenticating', 'pairing', 'connected', 'busy', 'error',
];

vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    const { nativeStub } = await import('../whatsapp/native-fixture');
    return { ...actual, WhatsAppConnector: vi.fn(function(options) {
        const stub = nativeStub(options);
        stub.start.mockImplementation(async () => { options.onPairing?.({ kind: 'qr', code: 'qr-code' }); });
        return stub;
    }) };
});

describe('MessagingConnector conformance', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('TeamsBot satisfies MessagingConnector', () => {
        const bot = new TeamsBot({ mode: 'graph', teamId: 't1', onMessage: async () => {} });
        // Compile-time: assignable to the interface.
        const connector: MessagingConnector = bot;

        expect(connector.provider).toBe('teams');
        expect(connector.isConnected()).toBe(false);
        expect(CONNECTOR_STATUSES).toContain(connector.getStatus());
        expect(connector.getLastError()).toBeNull();
    });

    it('WhatsAppBot satisfies MessagingConnector', () => {
        const bot = new WhatsAppBot({ sessionDir: '/tmp/conformance', onMessage: async () => {}, printQR: false });
        const connector: MessagingConnector = bot;

        expect(connector.provider).toBe('whatsapp');
        expect(connector.isConnected()).toBe(false);
        expect(CONNECTOR_STATUSES).toContain(connector.getStatus());
        expect(connector.getLastError()).toBeNull();
    });

    it('normalizes WhatsApp native status through getStatus()', async () => {
        const bot = new WhatsAppBot({ sessionDir: '/tmp/conformance', onMessage: async () => {}, printQR: false });

        await bot.start();

        expect(bot.getNativeStatus()).toBe('qr-pending');
        expect(bot.getStatus()).toBe('pairing');
        // getStatus() only ever emits normalized values.
        expect(CONNECTOR_STATUSES).toContain(bot.getStatus());
        await bot.stop();
    });
});
