/**
 * Conformance tests — verify the Teams connector satisfies the
 * MessagingConnector contract (compile-time and runtime).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { MessagingConnector, ConnectorStatus } from '../../src/connector-view';
import { TeamsBot } from '../../src/index';

const CONNECTOR_STATUSES: ConnectorStatus[] = [
    'disconnected', 'connecting', 'authenticating', 'pairing', 'connected', 'busy', 'error',
];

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
});
