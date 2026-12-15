import { create } from '@bufbuild/protobuf';
import { timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    ChannelPostSchema, ChannelSchema, ChatMessageSchema, MessagingState, TeamSchema,
    type ChatMessage, type MessagingService,
} from '@plusplusoneplusplus/coc-api';
import { GraphHttpError, GraphProtocolError, type GraphMessage } from '@plusplusoneplusplus/coc-connector/teams';
import {
    channelText, sortOldestFirst, TeamsChannelsOffError, type TeamsChannelsRuntime, type TeamsChannelsState,
} from '../messaging/teams-channels-runtime';

export type MessagingChannelsDeps = Pick<TeamsChannelsRuntime, 'state' | 'listTeams' | 'listPosts' | 'listReplies' | 'send' | 'myId'>;

type ChannelHandlers = Pick<ServiceImpl<typeof MessagingService>, 'listTeams' | 'listChannelPosts' | 'listPostReplies' | 'sendChannelMessage'>;

/** Replies shown under each post in a channel page. */
const LATEST_REPLIES = 3;
/** Longest text a channel message may be sent with. */
const MAX_SEND_TEXT = 28_000;
const PAGE_TOKEN = 'graph:';

const STATES: Record<TeamsChannelsState, MessagingState> = {
    off: MessagingState.NOT_CONFIGURED,
    'not-configured': MessagingState.NOT_CONFIGURED,
    'signed-out': MessagingState.SIGNED_OUT,
    ready: MessagingState.READY,
};

/** The conversation id channel messages carry. */
export function channelConversationId(teamId: string, channelId: string): string {
    return `channel/${encodeURIComponent(teamId)}/${encodeURIComponent(channelId)}`;
}

/** Graph and sign-in failures as Connect errors; never provider bodies. */
export function channelError(error: unknown): ConnectError {
    if (error instanceof ConnectError) {return error;}
    if (error instanceof TeamsChannelsOffError) {
        return new ConnectError('Teams messages are turned off in Admin > Messaging', Code.FailedPrecondition);
    }
    if (error instanceof RangeError) {
        return new ConnectError('Teams channels are not set up: add the tenant ID in Admin > Messaging and sign in', Code.FailedPrecondition);
    }
    if (error instanceof GraphHttpError) {
        if (error.status === 401) {return new ConnectError('Teams sign-in was rejected; sign in again in Admin > Messaging', Code.Unauthenticated);}
        if (error.status === 403) {return new ConnectError('Teams refused access to this team or channel', Code.PermissionDenied);}
        if (error.status === 404) {return new ConnectError('Team, channel or post not found', Code.NotFound);}
        if (error.status === 429) {return new ConnectError('Teams is rate limiting requests; try again shortly', Code.ResourceExhausted);}
        if (error.status >= 500) {return new ConnectError(`Teams is unavailable (HTTP ${error.status})`, Code.Unavailable);}
        return new ConnectError(`Teams rejected the request (HTTP ${error.status})`, Code.InvalidArgument);
    }
    if (error instanceof GraphProtocolError) {return new ConnectError('Teams returned an unexpected response', Code.Internal);}
    if (error instanceof Error && error.name === 'AuthError') {
        return new ConnectError('Sign in to Teams in Admin > Messaging to use channels', Code.Unauthenticated);
    }
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        return new ConnectError('Teams request timed out', Code.DeadlineExceeded);
    }
    return new ConnectError('Teams request failed', Code.Unavailable);
}

function required(value: string, name: string): string {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
}

function time(value: string | null | undefined): Timestamp | undefined {
    if (!value) {return undefined;}
    const at = new Date(value);
    return Number.isNaN(at.getTime()) ? undefined : timestampFromDate(at);
}

function pageToken(nextLink: string | undefined): string {
    return nextLink ? PAGE_TOKEN + Buffer.from(nextLink, 'utf8').toString('base64url') : '';
}

function parsePageToken(token: string): string | undefined {
    if (!token) {return undefined;}
    if (!token.startsWith(PAGE_TOKEN)) {throw new ConnectError('page token is not valid; list again from the start', Code.InvalidArgument);}
    return Buffer.from(token.slice(PAGE_TOKEN.length), 'base64url').toString('utf8');
}

async function run<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (error) { throw channelError(error); }
}

export function channelHandlers(deps: MessagingChannelsDeps | undefined): ChannelHandlers {
    const channels = (): MessagingChannelsDeps => {
        if (!deps) {throw new ConnectError('Teams channels are not available on this server', Code.Unimplemented);}
        return deps;
    };
    const myId = async (): Promise<string | undefined> => {
        try { return await channels().myId(); } catch { return undefined; }
    };
    const message = (m: GraphMessage, conversationId: string, me: string | undefined, rootId = ''): ChatMessage => {
        const deleted = !!m.deletedDateTime;
        const { text, truncated } = deleted ? { text: '', truncated: false } : channelText(m);
        const senderId = m.from?.user?.id ?? '';
        return create(ChatMessageSchema, {
            id: m.id,
            conversationId,
            threadRootId: rootId,
            senderId,
            senderName: m.from?.user?.displayName ?? '',
            fromMe: !!me && senderId === me,
            sentAt: time(m.createdDateTime),
            editedAt: m.lastModifiedDateTime && m.lastModifiedDateTime !== m.createdDateTime && !deleted
                ? time(m.lastModifiedDateTime) : undefined,
            deleted,
            text,
            truncated,
        });
    };

    return {
        async listTeams(req, context) {
            const state = deps ? deps.state() : 'not-configured';
            if (state !== 'ready') {return { state: STATES[state], teams: [] };}
            const teams = await run(() => channels().listTeams(req.refresh, context.signal));
            return {
                state: MessagingState.READY,
                teams: teams.map(team => create(TeamSchema, {
                    id: team.id,
                    name: team.displayName ?? '',
                    description: team.description ?? '',
                    channels: team.channels.map(channel => create(ChannelSchema, {
                        id: channel.id,
                        teamId: team.id,
                        name: channel.displayName ?? '',
                        description: channel.description ?? '',
                        archived: channel.isArchived === true,
                        restricted: !!channel.membershipType && channel.membershipType !== 'standard',
                    })),
                })),
            };
        },
        async listChannelPosts(req, context) {
            const teamId = required(req.teamId, 'team_id');
            const channelId = required(req.channelId, 'channel_id');
            const nextLink = parsePageToken(req.pageToken);
            const page = await run(() => channels().listPosts(teamId, channelId, nextLink, context.signal));
            const me = await myId();
            const conversationId = channelConversationId(teamId, channelId);
            return {
                posts: page.posts.map(post => {
                    const replies = sortOldestFirst(post.replies ?? []);
                    return create(ChannelPostSchema, {
                        message: message(post, conversationId, me),
                        latestReplies: replies.slice(-LATEST_REPLIES).map(reply => message(reply, conversationId, me, post.id)),
                        replyCount: replies.length,
                    });
                }),
                nextPageToken: pageToken(page.nextLink),
            };
        },
        async listPostReplies(req, context) {
            const teamId = required(req.teamId, 'team_id');
            const channelId = required(req.channelId, 'channel_id');
            const postId = required(req.postId, 'post_id');
            const replies = await run(() => channels().listReplies(teamId, channelId, postId, context.signal));
            const me = await myId();
            const conversationId = channelConversationId(teamId, channelId);
            return { replies: replies.map(reply => message(reply, conversationId, me, postId)) };
        },
        async sendChannelMessage(req, context) {
            const teamId = required(req.teamId, 'team_id');
            const channelId = required(req.channelId, 'channel_id');
            const text = required(req.text.trim(), 'text');
            if (text.length > MAX_SEND_TEXT) {throw new ConnectError(`text is longer than ${MAX_SEND_TEXT} characters`, Code.InvalidArgument);}
            const messageId = await run(() => channels().send(teamId, channelId, text, req.replyToId || undefined, context.signal));
            return { messageId };
        },
    };
}
