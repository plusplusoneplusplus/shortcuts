/**
 * MessagingService connection checks that change nothing on the host:
 * turning Teams or WhatsApp on would connect to them, so writes stay in
 * test/server/messaging/rpc-messaging-connections.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { MessagingProvider, MessagingService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode } from './helpers';

describe.each(conformanceTargets())('Messaging connections ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    it('reads both connections, off on a fresh data directory', async () => {
        const messaging = t.client(MessagingService);
        for (const provider of [MessagingProvider.TEAMS, MessagingProvider.WHATSAPP]) {
            const { status } = await messaging.getMessagingConnection({ provider });
            expect(typeof status?.enabled).toBe('boolean');
            if (t.isolated) {expect(status?.enabled).toBe(false);}
        }
    });

    it('validates requests before touching anything', async () => {
        const messaging = t.client(MessagingService);
        await expectCode(messaging.getMessagingConnection({}), Code.InvalidArgument);
        await expectCode(messaging.updateMessagingConnection({ provider: MessagingProvider.WHATSAPP }), Code.InvalidArgument);
        await expectCode(messaging.listMessagingGroups({ provider: MessagingProvider.TEAMS }), Code.InvalidArgument);
    });

    it('refuses WhatsApp groups while WhatsApp is off', async () => {
        if (!t.isolated) {return;}
        await expectCode(t.client(MessagingService).listMessagingGroups({ provider: MessagingProvider.WHATSAPP }), Code.FailedPrecondition);
    });
});
