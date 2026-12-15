import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { MessagingService, MessagingState, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { GraphHttpError, type GraphChannel, type GraphListResponse, type GraphMessage, type GraphTeam } from '@plusplusoneplusplus/coc-connector/teams';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerMessagingService, type MessagingServiceDeps } from '../../src/server/rpc/messaging-service';
import { channelConversationId } from '../../src/server/rpc/messaging-channels';
import {
    channelText, MAX_CHANNEL_TEXT, TeamsChannelsRuntime, type TeamsChannelsCredential, type TeamsChannelsGraph,
} from '../../src/server/messaging/teams-channels-runtime';

const ME = 'me-oid';
const TEAM = 'team-1';
const CHANNEL = '19:general@thread.tacv2';

function gm(id: string, minute: number, userId: string, content: string, extra: Partial<GraphMessage> = {}): GraphMessage {
    return {
        id, createdDateTime: `2026-12-15T01:${String(minute).padStart(2, '0')}:00Z`,
        from: { user: { id: userId, displayName: userId === ME ? 'Me' : 'Sam Lee' } },
        body: { content, contentType: 'html' }, ...extra,
    };
}

class FakeGraph implements TeamsChannelsGraph {
    teams: GraphTeam[] = [{ id: TEAM, displayName: 'Engineering' }, { id: 'team-0', displayName: 'design' }];
    channels: Record<string, GraphChannel[]> = {
        [TEAM]: [
            { id: 'c2', displayName: 'Releases', membershipType: 'private' },
            { id: CHANNEL, displayName: 'General', membershipType: 'standard' },
        ],
        'team-0': [{ id: 'c3', displayName: 'Old', isArchived: true }],
    };
    pages: Record<string, GraphListResponse> = {};
    calls: unknown[][] = [];
    sent: unknown[][] = [];
    fail?: Error;
    teamReads = 0;
    meReads = 0;

    async getMe() { this.meReads++; return { id: ME, displayName: 'Me' }; }
    async listJoinedTeams() { this.teamReads++; if (this.fail) {throw this.fail;} return this.teams; }
    async listChannels(teamId?: string) { return [...(this.channels[teamId ?? ''] ?? [])]; }
    async listChannelMessagePage(teamId: string, channelId: string, rootId?: string, nextLink?: string,
        _signal?: AbortSignal, top?: number, expandReplies?: boolean): Promise<GraphListResponse> {
        this.calls.push([teamId, channelId, rootId, nextLink, top, expandReplies]);
        if (this.fail) {throw this.fail;}
        return this.pages[`${rootId ?? ''}|${nextLink ?? ''}`] ?? { value: [] };
    }
    async postChannelMessage(content: string, _mentions?: unknown, options?: unknown) { this.sent.push(['post', content, options]); return 'new-1'; }
    async replyToChannelMessage(parent: string, content: string, _mentions?: unknown, options?: unknown) {
        this.sent.push(['reply', parent, content, options]); return 'new-2';
    }
}

describe('Connect RPC: MessagingService channels', () => {
    let server: http.Server | undefined;
    let runtime: TeamsChannelsRuntime | undefined;
    let baseUrl: string;

    async function start(options: { tenant?: boolean; status?: 'unauthenticated' | 'authenticated'; enabled?: boolean; graph?: FakeGraph } = {}) {
        const credential: TeamsChannelsCredential = {
            getToken: async () => 'token',
            getStatus: () => options.status ?? 'authenticated',
        };
        const graph = options.graph ?? new FakeGraph();
        runtime = new TeamsChannelsRuntime({
            credential: () => { if (options.tenant === false) {throw new RangeError('no tenant');} return credential; },
            enabled: () => options.enabled !== false,
            createGraph: () => graph,
        });
        const channels = runtime;
        const handleRpc = createRpcHandler(router => registerMessagingService(router, {} as MessagingServiceDeps, undefined, { channels }));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        return graph;
    }

    afterEach(async () => {
        runtime?.dispose();
        if (server) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server!.close(() => resolve()));
        }
        server = undefined;
    });

    const client = () => createCocClient(MessagingService, createCocTransport({ baseUrl }));

    it('reports the channel state before any Graph call', async () => {
        const graph = await start({ tenant: false });
        expect((await client().listTeams({})).state).toBe(MessagingState.NOT_CONFIGURED);
        await expect(client().listChannelPosts({ teamId: TEAM, channelId: CHANNEL })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        expect(graph.calls).toEqual([]);
        await afterEachClose();

        await start({ status: 'unauthenticated' });
        expect(await client().listTeams({})).toMatchObject({ state: MessagingState.SIGNED_OUT, teams: [] });
        await afterEachClose();

        await start({ enabled: false });
        expect((await client().listTeams({})).state).toBe(MessagingState.NOT_CONFIGURED);
        await expect(client().sendChannelMessage({ teamId: TEAM, channelId: CHANNEL, text: 'hi' }))
            .rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: expect.stringMatching(/turned off/) });
    });

    async function afterEachClose() {
        runtime?.dispose();
        server!.closeAllConnections();
        await new Promise<void>(resolve => server!.close(() => resolve()));
        server = undefined;
    }

    it('lists teams and channels sorted by name, cached until refresh', async () => {
        const graph = await start();
        const res = await client().listTeams({});
        expect(res.state).toBe(MessagingState.READY);
        expect(res.teams.map(t => t.name)).toEqual(['design', 'Engineering']);
        expect(res.teams[1].channels.map(c => [c.name, c.restricted, c.archived, c.teamId])).toEqual([
            ['General', false, false, TEAM], ['Releases', true, false, TEAM],
        ]);
        expect(res.teams[0].channels[0].archived).toBe(true);
        await client().listTeams({});
        expect(graph.teamReads).toBe(1);
        await client().listTeams({ refresh: true });
        expect(graph.teamReads).toBe(2);
    });

    it('reads posts with their latest replies, marks own messages and pages with opaque tokens', async () => {
        const graph = new FakeGraph();
        graph.pages['|'] = {
            value: [
                gm('p2', 30, 'sam', '<p>Heads up &amp; thanks</p><p>second line</p>', {
                    replies: [gm('r1', 31, ME, 'one'), gm('r4', 34, 'sam', 'four'), gm('r2', 32, 'sam', 'two'), gm('r3', 33, ME, 'three')],
                }),
                gm('p1', 10, ME, 'deleted', { deletedDateTime: '2026-12-15T01:11:00Z', body: { content: null } }),
            ],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/teams/team-1/channels/x/messages?$skiptoken=abc',
        };
        await start({ graph });
        const res = await client().listChannelPosts({ teamId: TEAM, channelId: CHANNEL });
        expect(graph.calls[0]).toEqual([TEAM, CHANNEL, undefined, undefined, 20, true]);
        expect(res.posts).toHaveLength(2);
        const [first, second] = res.posts;
        expect(first.message).toMatchObject({ id: 'p2', conversationId: channelConversationId(TEAM, CHANNEL), text: 'Heads up & thanks\nsecond line', fromMe: false });
        expect(first.replyCount).toBe(4);
        expect(first.latestReplies.map(r => [r.id, r.threadRootId, r.fromMe])).toEqual([['r2', 'p2', false], ['r3', 'p2', true], ['r4', 'p2', false]]);
        expect(second.message).toMatchObject({ id: 'p1', deleted: true, text: '', fromMe: true });
        expect(res.nextPageToken).toMatch(/^graph:/);

        await client().listChannelPosts({ teamId: TEAM, channelId: CHANNEL, pageToken: res.nextPageToken });
        expect(graph.calls[1][3]).toBe('https://graph.microsoft.com/v1.0/teams/team-1/channels/x/messages?$skiptoken=abc');
        await expect(client().listChannelPosts({ teamId: TEAM, channelId: CHANNEL, pageToken: 'nope' }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().listChannelPosts({ teamId: '', channelId: CHANNEL })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('reads every reply page of a post oldest first', async () => {
        const graph = new FakeGraph();
        graph.pages['p1|'] = { value: [gm('r3', 33, 'sam', 'c'), gm('r2', 32, 'sam', 'b')], '@odata.nextLink': 'next' };
        graph.pages['p1|next'] = { value: [gm('r1', 31, ME, 'a')] };
        await start({ graph });
        const res = await client().listPostReplies({ teamId: TEAM, channelId: CHANNEL, postId: 'p1' });
        expect(res.replies.map(r => [r.id, r.threadRootId, r.fromMe])).toEqual([['r1', 'p1', true], ['r2', 'p1', false], ['r3', 'p1', false]]);
    });

    it('posts and replies as plain text', async () => {
        const graph = await start();
        expect((await client().sendChannelMessage({ teamId: TEAM, channelId: CHANNEL, text: '  hello <b> ' })).messageId).toBe('new-1');
        expect((await client().sendChannelMessage({ teamId: TEAM, channelId: CHANNEL, replyToId: 'p1', text: 'yes' })).messageId).toBe('new-2');
        expect(graph.sent[0].slice(0, 2)).toEqual(['post', 'hello <b>']);
        expect(graph.sent[0][2]).toMatchObject({ teamId: TEAM, channelId: CHANNEL, contentType: 'text' });
        expect(graph.sent[1].slice(0, 3)).toEqual(['reply', 'p1', 'yes']);
        await expect(client().sendChannelMessage({ teamId: TEAM, channelId: CHANNEL, text: '   ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('maps Graph failures to Connect codes without provider bodies', async () => {
        const graph = new FakeGraph();
        await start({ graph });
        const cases: [Error, Code][] = [
            [new GraphHttpError(401), Code.Unauthenticated],
            [new GraphHttpError(403), Code.PermissionDenied],
            [new GraphHttpError(404), Code.NotFound],
            [new GraphHttpError(429), Code.ResourceExhausted],
            [new GraphHttpError(503), Code.Unavailable],
            [Object.assign(new Error('LoginRequired'), { name: 'AuthError' }), Code.Unauthenticated],
        ];
        for (const [error, code] of cases) {
            graph.fail = error;
            await expect(client().listChannelPosts({ teamId: TEAM, channelId: CHANNEL })).rejects.toMatchObject({ code });
        }
        await expect(client().listTeams({ refresh: true })).rejects.toMatchObject({ code: Code.Unauthenticated });
        graph.fail = undefined;
        expect((await client().listTeams({})).teams).toHaveLength(2);
    });

    it('leaves channel RPCs unimplemented when the server has no channels runtime', async () => {
        const handleRpc = createRpcHandler(router => registerMessagingService(router, {} as MessagingServiceDeps));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        expect((await client().listTeams({})).state).toBe(MessagingState.NOT_CONFIGURED);
        await expect(client().listChannelPosts({ teamId: TEAM, channelId: CHANNEL })).rejects.toMatchObject({ code: Code.Unimplemented });
    });
});

describe('channelText', () => {
    it('turns Teams HTML into plain text and caps its length', () => {
        expect(channelText(gm('1', 0, 'x', '<div>Hi&nbsp;<at id="0">Sam</at></div><div>line<br>two</div><attachment id="a"></attachment>')))
            .toEqual({ text: 'Hi Sam\nline\ntwo', truncated: false });
        expect(channelText(gm('1', 0, 'x', '<b>x</b>', { body: { content: '<b>x</b>', contentType: 'text' } })).text).toBe('<b>x</b>');
        const long = channelText(gm('1', 0, 'x', 'a'.repeat(MAX_CHANNEL_TEXT + 5)));
        expect(long).toEqual({ text: 'a'.repeat(MAX_CHANNEL_TEXT), truncated: true });
    });
});
