import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AuthError, ImageDownloadError, TeamsOperationError, type InboundTeamsMessage } from '@plusplusoneplusplus/coc-native';
import { APIError } from '../../../src/server/errors';
import { FrontTeamsConnection, teamsConnectionFrontRegistration } from '../../../src/server/messaging/front-teams-connection';
import { TeamsBindingReleaseError, type TeamsAnswerRelay } from '../../../src/server/messaging/teams-answer-relay';
import { TeamsMessageNotSentError } from '../../../src/server/messaging/teams-messaging-manager';
import type { TeamsOAuthFlow } from '../../../src/server/messaging/teams-oauth-flow';
import type { MessagingConnectionOps } from '../../../src/server/rpc/messaging-connections';

const SHOWN = { status: 'disconnected', error: null, enabled: true, ic3Region: null as string | null, teamId: 't1', channelId: 'c1', tenantId: null };
const STATUS = { revision: 0, connection: 1, accountId: null as string | null, accountKey: null as string | null, shown: SHOWN };
const MESSAGE = { channelId: 'c1', messageId: 'm1', text: 'hi', senderAadId: 'ME', botAuthored: false };
const CONNECTIONS = {
    teams: { getFeatures: () => ({ oauthAvailable: true }) },
    teamsIc3OwnCommandsStatus: () => { throw new Error('not running'); },
    teamsReactionsStatus: () => ({ status: 'idle' }),
} as unknown as MessagingConnectionOps;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);

/** coc-server's side: what it was asked, and what `answer` says. */
function setup(answer: (op: string, body: any) => object = () => ({ value: null }), observe = false) {
    const calls: [string, any][] = [];
    let status = STATUS;
    const teams = new FrontTeamsConnection('data', {
        getObservabilityEnabled: () => observe,
        channel: {
            call: async (store: string, op: string, body: unknown) => {
                expect(store).toBe('teams_connection');
                await Promise.resolve();
                calls.push([op, body]);
                return { status, ...answer(op, body) } as never;
            },
        },
    });
    const { events, queries } = teamsConnectionFrontRegistration({ teamsConnection: teams, messagingConnections: CONNECTIONS });
    const seen: string[] = [];
    teams.setImageLifecycle({ start: () => { seen.push('start'); }, stop: () => { seen.push('stop'); } });
    teams.onIc3RegionChange(() => { seen.push(`region ${teams.getIc3Region()}`); });
    teams.setOAuthFlow({ cancel: () => { seen.push('sign-in ended'); } } as unknown as TeamsOAuthFlow);
    const next = (change: Partial<typeof STATUS>, shown: Partial<typeof SHOWN> = {}) =>
        status = { ...status, revision: status.revision + 1, ...change, shown: { ...status.shown, ...shown } };
    const change = (...to: Parameters<typeof next>) => events!['teams-connection-status'].handle({ status: JSON.stringify(next(...to)) });
    const say = (message: object, connection = status.connection) =>
        queries!['teams-channel-message']({ status, connection, message: { ...MESSAGE, ...message } });
    return { teams, calls, seen, next, change, say, queries: queries! };
}

function relay(over: object = {}) {
    return {
        reconnected: vi.fn(async () => {}), recordOutbound: vi.fn(), recordDiscoveredRoot: vi.fn(), recordSeenReply: vi.fn(),
        threadRoots: vi.fn(() => ['r1']), hasInbound: vi.fn(() => true),
        isOwnReply: (_: string, m: InboundTeamsMessage) => m.messageId === 'mine',
        hasSeenReply: (_: string, m: InboundTeamsMessage) => m.messageId === 'old', ...over,
    } as unknown as TeamsAnswerRelay;
}

describe('a Teams connection that coc-server owns', () => {
    it('names the data directory and this machine first', async () => {
        const { teams, calls } = setup();
        expect(teams.getStatus()).toMatchObject({ enabled: false, status: 'disconnected' });
        expect(await teams.readStatus()).toEqual(SHOWN);
        expect(calls).toEqual([['configure', { dataDir: path.resolve('data'), hostname: os.hostname() }], ['status', {}]]);
    });

    it('follows the status, and drops an older one', async () => {
        const { teams, seen, change } = setup();
        await teams.readStatus();
        expect(seen.splice(0)).toEqual(['sign-in ended']);
        await change({ accountId: 'me', accountKey: 'key' }, { status: 'connected' });
        await change({}, { ic3Region: 'emea' });
        expect(seen.splice(0)).toEqual(['start', 'region emea']);
        expect(teams.getMirrorAccountKey()).toBe('key');
        expect([{}, { botAuthored: true }, { senderAadId: 'other' }, { senderAadId: undefined }].map(over => teams.isMirrorSender({ ...MESSAGE, ...over })))
            .toEqual([true, false, false, undefined]);
        teams.changed({ ...STATUS, shown: { ...SHOWN, status: 'error' } } as never);
        expect(teams.getStatus().status).toBe('connected');
        await change({ connection: 2 });
        await change({ connection: 3 }, { status: 'disconnected' });
        expect(seen).toEqual(['sign-in ended', 'stop', 'start', 'sign-in ended', 'stop']);
    });

    it('throws what the connection in this process throws', async () => {
        const errors = {
            update: { kind: 'invalid', message: 'tenantId must be a GUID' }, connect: { kind: 'failed', message: 'no' }, react: { kind: 'not-sent', message: '' },
            send: { kind: 'send', message: 'Graph request failed (HTTP 429)', code: 'rate-limited', outcome: 'rejected', retryAfterMs: 3000 },
        } as Record<string, object>;
        const { teams } = setup(op => errors[op] ? { error: errors[op] } : { value: null });
        await expect(teams.updateConfig({ tenantId: 'x' })).rejects.toThrow(new RangeError('tenantId must be a GUID'));
        await expect(teams.connect()).rejects.toThrow('no');
        await expect(teams.reactToChannelMessage(MESSAGE)).rejects.toBeInstanceOf(TeamsMessageNotSentError);
        const refused = await teams.sendMessage('hi').catch(error => error);
        expect(refused).toBeInstanceOf(TeamsOperationError);
        expect(refused).toMatchObject({ code: 'rate-limited', outcome: 'rejected', retryAfterMs: 3000 });
    });

    it('ends a connection whose relay did not come back', async () => {
        const { teams, calls } = setup();
        const reconnected = vi.fn().mockRejectedValueOnce(new TeamsBindingReleaseError([])).mockRejectedValueOnce(new Error('broken'));
        teams.setAnswerRelay(relay({ reconnected }), undefined, () => true);
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        await teams.connect();
        expect(log).toHaveBeenCalledWith('[teams-answer-relay] Binding release reconciliation failed');
        log.mockRestore();
        await expect(teams.connect()).rejects.toThrow('broken');
        expect(calls.slice(1)).toEqual([['connect', { observe: false }], ['connect', { observe: false }], ['disconnect', { error: 'broken' }]]);
    });

    it('handles a message for its connection, and answers why it could not', async () => {
        const { teams, calls, change, say } = setup(op => ({ value: op === 'send' ? { messageId: 's1', teamId: 't1', channelId: 'c1' } : null }), true);
        await change({ connection: 4 }, { status: 'connected' });
        expect(await say({})).toEqual({ error: 'Teams command router is unavailable' });
        const answers = relay();
        teams.setAnswerRelay(answers, undefined, () => true);
        const handler = vi.fn(async (message: InboundTeamsMessage, observe: (type: 'command-admitted') => void) => {
            observe('command-admitted');
            await teams.sendMessage('**yes**', message.replyToMessageId);
            if (message.text === 'bad') {throw new Error('busy');}
        });
        teams.setMessageHandler(handler as never);
        expect(await say({ replyToMessageId: 'r1' })).toEqual({});
        await teams.sendMessage('later');
        const [event, reply, later] = calls.slice(1);
        expect(event).toEqual(['event', { type: 'command-admitted', reason: undefined, connection: 4, observe: true }]);
        expect(reply).toEqual(['send', { html: expect.stringContaining('<strong>yes</strong>'), replyTo: 'r1', connection: 4, observe: true }]);
        expect(later[1]).toMatchObject({ replyTo: undefined, connection: undefined });
        expect(answers.recordOutbound).toHaveBeenCalledExactlyOnceWith('t1', 'c1', 'r1', 's1');
        expect(answers.recordSeenReply).toHaveBeenCalledExactlyOnceWith('t1', expect.objectContaining({ messageId: 'm1' }));
        expect(await say({ text: 'bad' })).toEqual({ error: 'busy' });
        expect(await say({}, 3)).toEqual({});
        expect(handler).toHaveBeenCalledTimes(2);
    });

    it('tells the threads it has', async () => {
        const { teams, queries } = setup();
        const answers = relay();
        let enabled = true;
        teams.setAnswerRelay(answers, undefined, () => enabled);
        const messages = ['mine', 'old', 'new'].map(messageId => ({ ...MESSAGE, messageId, images: ['x'] }));
        const threads = { teamId: 't1', channelId: 'c1', found: [messages[2]] };
        expect(await queries['teams-channel-threads'](threads)).toEqual({ readReplies: true, observe: false, roots: ['r1'] });
        expect(answers.recordDiscoveredRoot).toHaveBeenCalledExactlyOnceWith('t1', { ...MESSAGE, messageId: 'new' });
        expect(await queries['teams-channel-known']({ teamId: 't1', messages })).toEqual(['own', 'seen', null]);
        enabled = false;
        expect(await queries['teams-channel-threads'](threads)).toEqual({ readReplies: false, observe: false, roots: [] });
        expect(await queries['teams-channel-known']({ teamId: 't1', messages })).toEqual([null, null, null]);
    });

    it('loads an image of a message when it is asked for', async () => {
        const image = vi.fn().mockReturnValueOnce({ value: { mimeType: 'image/png', data: PNG.toString('base64') } }).mockReturnValue({ value: { code: 'size-limit' } });
        const { teams, calls, change, say } = setup(op => op === 'image' ? image() : { value: null });
        await change({ connection: 2 }, { status: 'connected' });
        let images: NonNullable<InboundTeamsMessage['images']> = [];
        teams.setMessageHandler(async message => { images = message.images!; });
        await say({ images: ['https://graph/1', null] });
        expect(await images[0].download({ maxBytes: 100 })).toEqual(PNG);
        expect(images[0].mimeType).toBe('image/png');
        expect(calls.at(-1)).toEqual(['image', { url: 'https://graph/1', maxBytes: 100, connection: 2 }]);
        await expect(images[0].download({ maxBytes: 5 })).rejects.toEqual(new ImageDownloadError('size-limit'));
        await expect(images[1].download({ maxBytes: 5 })).rejects.toEqual(new ImageDownloadError('unsupported'));
    });

    it('tells which parts of Teams run here, and connects with its answers', async () => {
        const { teams, queries, calls } = setup(op => op === 'connect' && calls.length > 2 ? { error: { kind: 'failed', message: 'Teams integration is disabled' } } : { value: null });
        const answers = relay();
        teams.setAnswerRelay(answers, undefined, () => true);
        expect(await queries['teams-connection-parts']({})).toEqual({ features: { oauthAvailable: true }, ownCommands: undefined, reactions: { status: 'idle' } });
        expect(await queries['teams-connection-connect']({})).toEqual({});
        expect(answers.reconnected).toHaveBeenCalledOnce();
        expect(await queries['teams-connection-connect']({})).toEqual({ error: 'Teams integration is disabled' });
    });

    it('signs in through coc-server', async () => {
        const answers: Record<string, object> = {
            'sign-in': { value: { id: 's1', authorizationUrl: 'https://login' } }, 'sign-in-done': { value: { code: null } },
        };
        const { teams, calls } = setup(op => answers[op] ?? { value: null });
        const signIn = teams.getMessagingSignIn();
        signIn.cancelSignIn();
        expect(await signIn.beginBrowser()).toEqual({ authorizationUrl: 'https://login' });
        await signIn.wait();
        answers['sign-in-done'] = { value: { code: 'AccountMismatch' } };
        await expect(signIn.wait()).rejects.toEqual(new AuthError('AccountMismatch'));
        signIn.cancelSignIn();
        await vi.waitFor(() => expect(calls.at(-1)).toEqual(['cancel-sign-in', { id: 's1' }]));
        expect(calls.slice(1).map(([op, body]) => [op, body.id])).toEqual(
            [['sign-in', undefined], ['sign-in-done', 's1'], ['sign-in-done', 's1'], ['cancel-sign-in', 's1']]);
    });

    it('starts a sign-in for coc-server, or says why not', async () => {
        const { teams } = setup();
        const ask = (startSignIn?: () => Promise<unknown>) => teamsConnectionFrontRegistration({
            teamsConnection: teams, messagingConnections: { teams: { startSignIn } } as unknown as MessagingConnectionOps,
        }).queries!['teams-connection-sign-in']({});
        expect(await ask()).toEqual({ error: 'Teams sign-in is unavailable', kind: 'unavailable' });
        expect(await ask(async () => ({ requestId: 'r' }))).toEqual({ signIn: { requestId: 'r' } });
        expect(await ask(async () => { throw new APIError(400, 'no tenant'); })).toEqual({ error: 'no tenant', kind: 'invalid' });
        expect(await ask(async () => { throw new APIError(500, 'busy'); })).toEqual({ error: 'busy', kind: 'failed' });
    });

    it('answers nothing while Node owns the connection', async () => {
        const { events, queries } = teamsConnectionFrontRegistration({ teamsConnection: undefined, messagingConnections: {} });
        events!['teams-connection-status'].handle({ status: '{}' });
        for (const query of Object.values(queries!)) {expect(await query({})).toBeUndefined();}
    });
});
