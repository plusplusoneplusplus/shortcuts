import { decodeGraphHtmlEntities, GraphClient, type GraphChannel, type GraphMessage, type GraphTeam } from '@plusplusoneplusplus/coc-connector/teams';
import { createCache, type CacheHandle } from '../cache';

/** How long the joined teams and their channels are reused before Graph is asked again. */
const TEAMS_TTL_MS = 10 * 60_000;
/** Posts per page; Graph allows at most 50. */
const POSTS_PAGE = 20;
/** Reply pages read for one post before giving up (50 replies each). */
const MAX_REPLY_PAGES = 20;
/** Teams whose channels are read at the same time. */
const CHANNEL_READS = 4;
/** Longest message text kept, in UTF-16 units. */
export const MAX_CHANNEL_TEXT = 20_000;

export type TeamsChannelsState = 'off' | 'not-configured' | 'signed-out' | 'ready';

/** Thrown while Teams messages are turned off in settings. */
export class TeamsChannelsOffError extends Error {
    constructor() {
        super('Teams messages are turned off');
        this.name = 'TeamsChannelsOffError';
    }
}

/** The Teams messaging Graph sign-in (Admin > Messaging). */
export interface TeamsChannelsCredential {
    getToken(signal?: AbortSignal, forceRefresh?: boolean): Promise<string>;
    getStatus(): 'unauthenticated' | 'authenticated' | 'error';
}

export type TeamsChannelsGraph = Pick<GraphClient,
    'getMe' | 'listJoinedTeams' | 'listChannels' | 'listChannelMessagePage' | 'postChannelMessage' | 'replyToChannelMessage'>;

export interface TeamsChannelsRuntimeOptions {
    /** Throws when no tenant ID is set, which means channels are not set up. */
    credential: () => TeamsChannelsCredential;
    /** The `features.teamsMessages` switch; channels are off with it. */
    enabled?: () => boolean;
    /** For tests. */
    createGraph?: (credential: TeamsChannelsCredential) => TeamsChannelsGraph;
}

export interface ChannelTeam extends GraphTeam {
    channels: GraphChannel[];
}

export interface ChannelText {
    text: string;
    truncated: boolean;
}

export interface ChannelPostPage {
    posts: GraphMessage[];
    nextLink?: string;
}

/**
 * Teams channels for the Messages view, read and written through Microsoft
 * Graph with the Teams messaging sign-in. Holds no state but a short cache
 * of the user's teams and their own user id; channels have no live events.
 */
export class TeamsChannelsRuntime {
    private graph?: { credential: TeamsChannelsCredential; client: TeamsChannelsGraph };
    /** Joined teams with channels, and the user's own id, for the current sign-in. */
    private readonly teams: CacheHandle<ChannelTeam[]> = createCache({ namespace: 'teams-channels:teams', ttlMs: TEAMS_TTL_MS, maxSize: 1 });
    private readonly me: CacheHandle<string> = createCache({ namespace: 'teams-channels:me', ttlMs: 24 * 60 * 60_000, maxSize: 1 });

    constructor(private readonly options: TeamsChannelsRuntimeOptions) {}

    dispose(): void {
        this.teams.dispose();
        this.me.dispose();
        this.graph = undefined;
    }

    state(): TeamsChannelsState {
        if (this.options.enabled?.() === false) {return 'off';}
        let credential: TeamsChannelsCredential;
        try { credential = this.options.credential(); } catch { return 'not-configured'; }
        return credential.getStatus() === 'unauthenticated' ? 'signed-out' : 'ready';
    }

    /** The user's teams with their channels, sorted by name. */
    async listTeams(refresh: boolean, signal?: AbortSignal): Promise<ChannelTeam[]> {
        const client = this.client();
        if (refresh) {this.teams.delete('teams');}
        return abortable(this.teams.getOrCompute('teams', () => this.readTeams(client)), signal);
    }

    /** One page of a channel's root posts, newest first, each with its replies. */
    async listPosts(teamId: string, channelId: string, nextLink: string | undefined, signal?: AbortSignal): Promise<ChannelPostPage> {
        const page = await this.client().listChannelMessagePage(teamId, channelId, undefined, nextLink, signal, POSTS_PAGE, true);
        return { posts: page.value.filter(post => !post.replyToId), nextLink: page['@odata.nextLink'] };
    }

    /** Every reply to one post (up to 1,000), oldest first. */
    async listReplies(teamId: string, channelId: string, postId: string, signal?: AbortSignal): Promise<GraphMessage[]> {
        const client = this.client();
        const replies: GraphMessage[] = [];
        let next: string | undefined;
        for (let pages = 0; pages < MAX_REPLY_PAGES; pages++) {
            const page = await client.listChannelMessagePage(teamId, channelId, postId, next, signal);
            replies.push(...page.value);
            next = page['@odata.nextLink'];
            if (!next) {break;}
        }
        return sortOldestFirst(replies);
    }

    /** Posts plain text to a channel, or replies to a post; returns the new message id. */
    async send(teamId: string, channelId: string, text: string, replyToId?: string, signal?: AbortSignal): Promise<string> {
        const client = this.client();
        const options = { teamId, channelId, contentType: 'text' as const, ...(signal ? { signal } : {}) };
        return replyToId
            ? client.replyToChannelMessage(replyToId, text, undefined, options)
            : client.postChannelMessage(text, undefined, options);
    }

    /** True when the message was sent by the signed-in user. */
    async isOwn(message: GraphMessage): Promise<boolean> {
        const sender = message.from?.user?.id;
        if (!sender) {return false;}
        try { return sender === await this.myId(); } catch { return false; }
    }

    /** The signed-in user's id, read once per sign-in. */
    async myId(): Promise<string> {
        const client = this.client();
        return this.me.getOrCompute('me', () => client.getMe().then(user => user.id));
    }

    private client(): TeamsChannelsGraph {
        if (this.options.enabled?.() === false) {throw new TeamsChannelsOffError();}
        const credential = this.options.credential();
        if (this.graph?.credential !== credential) {
            const client = this.options.createGraph?.(credential) ?? new GraphClient({
                bearerToken: '',
                acquireToken: (signal, forceRefresh) => credential.getToken(signal, forceRefresh),
            });
            this.graph = { credential, client };
            this.teams.clear();
            this.me.clear();
        }
        return this.graph.client;
    }

    private async readTeams(client: TeamsChannelsGraph): Promise<ChannelTeam[]> {
        const teams = await client.listJoinedTeams();
        const result: ChannelTeam[] = [];
        for (let i = 0; i < teams.length; i += CHANNEL_READS) {
            const batch = teams.slice(i, i + CHANNEL_READS);
            result.push(...await Promise.all(batch.map(async team => ({
                ...team,
                channels: (await client.listChannels(team.id)).sort(byName),
            }))));
        }
        return result.sort(byName);
    }
}

function byName(a: { displayName: string }, b: { displayName: string }): number {
    return (a.displayName ?? '').localeCompare(b.displayName ?? '', undefined, { sensitivity: 'base' });
}

export function sortOldestFirst(messages: GraphMessage[]): GraphMessage[] {
    const at = (m: GraphMessage) => Date.parse(m.createdDateTime) || 0;
    return [...messages].sort((a, b) => at(a) - at(b));
}

function abortable<T>(value: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {return value;}
    signal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        value.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

/** Graph message HTML as plain text: line breaks kept, tags dropped, entities decoded. */
export function channelText(message: GraphMessage): ChannelText {
    const content = message.body?.content ?? '';
    const plain = message.body?.contentType === 'text' ? content : decodeGraphHtmlEntities(content
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
        .replace(/<attachment\b[^>]*>\s*<\/attachment>/gi, '')
        .replace(/<[^>]*>/g, ''));
    const text = plain.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return text.length > MAX_CHANNEL_TEXT
        ? { text: text.slice(0, MAX_CHANNEL_TEXT), truncated: true }
        : { text, truncated: false };
}
