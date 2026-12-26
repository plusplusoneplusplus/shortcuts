/**
 * MessagingService connection checks that change nothing on the host:
 * turning Teams or WhatsApp on would connect to them, so writes are tested in
 * coc-server's own tests, against stand-ins.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { MessagingProvider, MessagingService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode, itUnlessGap } from './helpers';

describe.each(conformanceTargets())('Messaging connections ($name)', (factory) => {
    const onServer = itUnlessGap(factory, 'chatApps');
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    onServer('reads both connections, off on a fresh data directory', async () => {
        const messaging = t.client(MessagingService);
        for (const provider of [MessagingProvider.TEAMS, MessagingProvider.WHATSAPP]) {
            const { status } = await messaging.getMessagingConnection({ provider });
            expect(typeof status?.enabled).toBe('boolean');
            if (t.isolated) {expect(status?.enabled).toBe(false);}
        }
    });

    onServer('validates requests before touching anything', async () => {
        const messaging = t.client(MessagingService);
        await expectCode(messaging.getMessagingConnection({}), Code.InvalidArgument);
        await expectCode(messaging.updateMessagingConnection({ provider: MessagingProvider.WHATSAPP }), Code.InvalidArgument);
        await expectCode(messaging.listMessagingGroups({ provider: MessagingProvider.TEAMS }), Code.InvalidArgument);
    });

    onServer('refuses WhatsApp groups while WhatsApp is off', async () => {
        if (!t.isolated) {return;}
        await expectCode(t.client(MessagingService).listMessagingGroups({ provider: MessagingProvider.WHATSAPP }), Code.FailedPrecondition);
    });
});
