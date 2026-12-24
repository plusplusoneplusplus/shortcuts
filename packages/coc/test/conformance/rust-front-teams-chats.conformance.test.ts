/**
 * The Teams chats in coc-server (`COC_STORE_OWNER_TEAMS_CHATS=server`), end to
 * end: a live event raised there reaches a client that watches through Node or
 * coc-server, and both processes answer the methods alike. Messages is switched on and off
 * with no region set, so nothing here asks for a sign-in or reaches Teams.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create, fromJson, toJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import {
    createCocClient, createCocTransport, EventService, GroupAlerts, MessagingService, SettingScopeKind, SettingService, WatchMessagesResponseSchema, WatchRequestSchema,
} from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

describe.skipIf(why !== undefined).each([['node', 'node'], ['server', 'node'], ['server', 'server']])(`Teams chats in coc-server, MessagingService in %s, streams made by %s${why ? ` [skipped: ${why}]` : ''}`, (owner, streams) => {
    let front: RustFront;
    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_TEAMS_CHATS: 'server', COC_SERVICE_OWNER_MESSAGING_SERVICE: owner, COC_STORE_OWNER_ACCOUNT_CHATS: streams, COC_SERVICE_OWNER_EVENT_SERVICE: streams });
    }, 90_000);
    afterAll(async () => { await front?.close(); });

    it('passes live events on and answers the methods', async () => {
        const transport = createCocTransport({ baseUrl: front.url });
        const [messaging, settings, events] = [createCocClient(MessagingService, transport), createCocClient(SettingService, transport), createCocClient(EventService, transport)];
        const turn = (on: boolean) => settings.updateSettings({
            scope: { kind: SettingScopeKind.SERVER }, values: { 'features.teamsMessages': fromJson(ValueSchema, on) },
        });
        const stop = new AbortController();
        const stream = events.watch(create(WatchRequestSchema, { subscriptions: [{ id: 'm', target: { case: 'messages', value: {} } }] }), { signal: stop.signal })[Symbol.asyncIterator]();
        const seen: unknown[] = [];
        /** The next `count` Teams events of the stream. */
        const take = async (count: number) => {
            seen.length = 0;
            while (seen.length < count) {
                const { value, done } = await stream.next();
                expect(done).toBeFalsy();
                if (value.event.case !== 'messaging' || value.event.value.event.case === 'networkStatusChanged') {continue;}
                seen.push(toJson(WatchMessagesResponseSchema, value.event.value));
            }
            return seen;
        };
        const status = { statusChanged: { state: 'MESSAGING_STATE_NOT_CONFIGURED' } };
        try {
            expect(await take(2)).toEqual([status, { reconcile: { reason: 'startup' } }]);
            await turn(false);
            expect(await take(1)).toEqual([status]);
            expect(await messaging.getMessagingStatus({})).toMatchObject({ error: 'Messages is turned off in Admin > Teams.' });
            await expect(messaging.listConversations({})).rejects.toMatchObject({ rawMessage: 'Teams chats are not configured' });
            expect(await messaging.updateConversation({ updateMask: { paths: ['notify_policy'] }, notifyPolicy: { groups: GroupAlerts.OFF } }))
                .toMatchObject({ notifyPolicy: { groups: GroupAlerts.OFF } });
            await turn(true);
            expect(await take(1)).toEqual([status]);
            expect(front.log().includes('first Messages view followed here')).toBe(streams === 'server');
        } finally {
            stop.abort();
        }
    }, 60_000);
});
