import { setTimeout as delay } from 'node:timers/promises';
/**
 * GraphClient — send and receive Teams messages via Microsoft Graph API.
 *
 * This is the primary transport for the CoC Teams bridge. It uses an access token
 * obtained via `az account get-access-token --resource https://graph.microsoft.com`
 * (Azure CLI client ID: 04b07795-8ddb-461a-bbee-02f9e1bf7b46).
 *
 * Unlike the Teams MCP server (which requires McpServers.Teams.All scope preauthorized
 * only for first-party Microsoft apps), Graph API works with any Entra ID app/token
 * that has the required Teams Graph permissions.
 */

export interface GraphClientOptions {
    /** Bearer token for Microsoft Graph API. */
    bearerToken: string;
    signal?: AbortSignal;
    acquireToken?: (signal: AbortSignal, forceRefresh?: boolean) => Promise<string>;
    /** Team ID (GUID). */
    teamId?: string;
    /** Channel ID (e.g., "19:...@thread.tacv2"). */
    channelId?: string;
    /** Chat ID for 1:1 or group chats. */
    chatId?: string;
    /** Graph API base URL (default: https://graph.microsoft.com/v1.0). */
    graphBaseUrl?: string;
}

/** Native Teams file/card metadata; thumbnails are not incoming image attachments. */
export interface GraphMessageAttachment {
    id?: string;
    contentType: string;
    contentUrl?: string | null;
    name?: string | null;
    thumbnailUrl?: string | null;
}

export interface GraphMessage {
    id: string;
    body: { content: string | null; contentType?: string };
    from?: { user?: { displayName?: string; id?: string }; application?: { id?: string } };
    createdDateTime: string;
    lastModifiedDateTime?: string;
    deletedDateTime?: string | null;
    replyToId?: string;
    attachments?: GraphMessageAttachment[] | null;
    /** Present on root posts read with `expandReplies`. */
    replies?: GraphMessage[];
}

export interface GraphTeam {
    id: string;
    displayName: string;
    description?: string;
}

export interface GraphChannel {
    id: string;
    displayName: string;
    description?: string;
    isArchived?: boolean;
    membershipType?: string;
}

export interface GraphListResponse {
    value: GraphMessage[];
    '@odata.nextLink'?: string;
}

export interface GraphWriteOptions {
    contentType?: 'text' | 'html';
    signal?: AbortSignal;
}

export interface GraphChannelWriteOptions extends GraphWriteOptions {
    teamId: string;
    channelId: string;
}

/** A received HTTP response, distinct from an ambiguous transport failure. */
export class GraphHttpError extends Error {
    readonly retryAfterMs?: number;

    constructor(readonly status: number, retryAfter?: string | null, message = `Graph API POST ${status}`) {
        super(message);
        this.name = 'GraphHttpError';
        if (retryAfter?.trim()) {
            const seconds = Number(retryAfter);
            const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
            if (Number.isFinite(delay)) this.retryAfterMs = Math.max(0, delay);
        }
    }
}

export class GraphProtocolError extends Error {
    constructor() {
        super('Graph returned an invalid message response');
        this.name = 'GraphProtocolError';
    }
}

export class GraphClient {
    private readonly graphBase: string;
    private bearerToken: string;
    private teamId: string | null;
    private channelId: string | null;
    private chatId: string | null;
    private _meCache: { id: string; displayName: string } | null = null;

    constructor(private readonly opts: GraphClientOptions) {
        this.graphBase = opts.graphBaseUrl?.replace(/\/$/, '') ?? 'https://graph.microsoft.com/v1.0';
        this.bearerToken = opts.bearerToken;
        this.teamId = opts.teamId ?? null;
        this.channelId = opts.channelId ?? null;
        this.chatId = opts.chatId ?? null;
    }

    /** Update the bearer token (e.g., after refresh). */
    setBearerToken(token: string): void {
        this.bearerToken = token;
    }

    /** Update the target team. */
    setTeamId(teamId: string): void {
        this.teamId = teamId;
    }

    /** Update the target channel. */
    setChannelId(channelId: string): void {
        this.channelId = channelId;
    }

    /** Update the target chat. */
    setChatId(chatId: string): void {
        this.chatId = chatId;
    }

    /** Get current team ID. */
    getTeamId(): string | null {
        return this.teamId;
    }

    /** Get current channel ID. */
    getChannelId(): string | null {
        return this.channelId;
    }

    /** Get current chat ID. */
    getChatId(): string | null {
        return this.chatId;
    }

    // ── Chat (1:1 / self) discovery & creation ───────────────────

    /** Get the authenticated user's ID and display name (cached). */
    async getMe(): Promise<{ id: string; displayName: string }> {
        if (this._meCache) return this._meCache;
        this._meCache = await this.get<{ id: string; displayName: string }>(`${this.graphBase}/me`);
        return this._meCache;
    }

    /**
     * Find or create a 1:1 chat between the authenticated user and a target user.
     * For a "self-chat" (messaging yourself), pass the current user's ID.
     */
    async getOrCreateChat(targetUserId: string): Promise<string> {
        const me = await this.getMe();

        // List existing chats once
        const chats = await this.get<{ value: Array<{ id: string; chatType: string; members: Array<{ userId?: string }> }> }>(
            `${this.graphBase}/me/chats?$filter=chatType eq 'oneOnOne'&$expand=members&$top=50`
        );

        for (const chat of chats.value ?? []) {
            const memberIds = chat.members?.map((m: any) => m.userId).filter(Boolean) ?? [];

            if (targetUserId === me.id) {
                // Self-chat: all members are the current user
                const allSelf = memberIds.length > 0 && memberIds.every(id => id === me.id);
                if (allSelf) {
                    this.chatId = chat.id;
                    return chat.id;
                }
            }

            // Regular 1:1 with target user
            if (memberIds.includes(targetUserId)) {
                this.chatId = chat.id;
                return chat.id;
            }
        }

        // Create a new 1:1 chat — must include both members
        const members: any[] = [
            {
                '@odata.type': '#microsoft.graph.aadUserConversationMember',
                roles: ['owner'],
                'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${me.id}')`,
            },
            {
                '@odata.type': '#microsoft.graph.aadUserConversationMember',
                roles: ['owner'],
                'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${targetUserId}')`,
            },
        ];

        const res = await fetch(`${this.graphBase}/chats`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.bearerToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                chatType: 'oneOnOne',
                members,
            }),
        });

        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`Graph API create chat ${res.status}: ${text}`);
        }

        const data = await res.json() as { id: string };
        this.chatId = data.id;
        return data.id;
    }

    // ── Team/Channel discovery & creation ─────────────────────

    /** List teams the authenticated user has joined. */
    async listJoinedTeams(signal?: AbortSignal): Promise<GraphTeam[]> {
        return this.listCollection(`${this.graphBase}/me/joinedTeams`, signal);
    }

    private async listCollection<T>(collection: string, signal?: AbortSignal): Promise<T[]> {
        const values: T[] = [];
        const visited = new Set<string>();
        let next: string | undefined = collection;
        while (next) {
            const url = new URL(next);
            const expected = new URL(collection);
            if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.username || url.password
                || url.hash || visited.has(url.href) || visited.size >= 100) throw new GraphProtocolError();
            visited.add(url.href);
            const page: { value: T[]; '@odata.nextLink'?: string } = await this.get(url.href, signal);
            if (!Array.isArray(page.value) || (page['@odata.nextLink'] !== undefined
                && (typeof page['@odata.nextLink'] !== 'string' || !page['@odata.nextLink']))) throw new GraphProtocolError();
            values.push(...page.value);
            next = page['@odata.nextLink'];
        }
        return values;
    }

    /** Fresh complete membership proof for IC3 sends; never creates a chat. */
    async verifyChat(chatId: string, signal: AbortSignal): Promise<{ chatId: string; chatType: string; memberIds: string[] }> {
        const collection = `${this.graphBase}/chats/${encodeURIComponent(chatId)}`;
        const chat = await this.get<{ id: string; chatType: string }>(collection, signal);
        const members = await this.listCollection<{ userId: string }>(`${collection}/members`, signal);
        if (chat.id !== chatId || typeof chat.chatType !== 'string' || members.some(m => typeof m.userId !== 'string')) {
            throw new GraphProtocolError();
        }
        return { chatId: chat.id, chatType: chat.chatType, memberIds: members.map(m => m.userId) };
    }

    /** Find a team by display name (case-insensitive). */
    async findTeamByName(name: string): Promise<GraphTeam | undefined> {
        const teams = await this.listJoinedTeams();
        return teams.find(t => t.displayName.toLowerCase() === name.toLowerCase());
    }

    /**
     * Create a new team. Returns the team ID.
     * Note: Team creation is async in Graph — the team may not be immediately available.
     */
    async createTeam(displayName: string, description?: string): Promise<string> {
        const url = `${this.graphBase}/teams`;
        const body = {
            'template@odata.bind': `${this.graphBase}/teamsTemplates('standard')`,
            displayName,
            description: description ?? `CoC Teams bridge — ${displayName}`,
        };
        const res = await this.request(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.bearerToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        });

        if (res.status === 202) {
            // Async creation — extract team ID from Content-Location header
            const location = res.headers.get('Content-Location') ?? '';
            const match = location.match(/teams\('([^']+)'\)/);
            if (match) {
                await this.waitForTeamCreation(res.headers.get('Location') ?? location);
                return match[1];
            }
            // Fallback: poll teamsAsyncOperation from location header
            const teamId = await this.waitForTeamCreation(res.headers.get('Location') ?? res.headers.get('Content-Location'));
            if (teamId) return teamId;
            throw new Error('Team creation accepted but could not determine team ID');
        }

        if (!res.ok) {
            await res.body?.cancel();
            throw new GraphHttpError(res.status, res.headers.get('Retry-After'), `Graph API create team ${res.status}`);
        }

        const data = await res.json() as GraphTeam;
        this.opts.signal?.throwIfAborted();
        if (!data || typeof data.id !== 'string' || !data.id.trim()) throw new GraphProtocolError();
        return data.id;
    }

    /** Wait for async team creation to complete. */
    private async waitForTeamCreation(operationUrl: string | null): Promise<string | null> {
        if (!operationUrl) throw new GraphProtocolError();
        const url = new URL(operationUrl, this.graphBase + '/');
        if (url.origin !== new URL(this.graphBase).origin || url.username || url.password || url.hash
            || !/^\/v1\.0\/teams(?:\('[^']+'\)|\/[^/]+)\/operations(?:\('[^']+'\)|\/[^/]+)$/.test(url.pathname)) {
            throw new GraphProtocolError();
        }
        for (let i = 0; i < 30; i++) {
            await delay(2000, undefined, { signal: this.opts.signal });
            const data = await this.get<{ status: string; targetResourceId?: string }>(url.href);
            if (data.status === 'succeeded') return data.targetResourceId ?? null;
            if (data.status === 'failed') throw new Error('Team creation failed');
        }
        throw new Error('Team provisioning timed out; reconnect to resolve the existing team');
    }

    /** Find a channel by display name within the configured team. */
    async findChannelByName(name: string, teamId?: string): Promise<GraphChannel | undefined> {
        const tid = teamId ?? this.teamId;
        if (!tid) throw new Error('No teamId configured');
        const channels = await this.listChannels(tid);
        return channels.find(c => c.displayName.toLowerCase() === name.toLowerCase());
    }

    /** Create a channel in the team. Returns the channel ID. */
    async createChannel(displayName: string, teamId?: string, description?: string): Promise<string> {
        const tid = teamId ?? this.teamId;
        if (!tid) throw new Error('No teamId configured');
        const url = `${this.graphBase}/teams/${encodeURIComponent(tid)}/channels`;
        const res = await this.post(url, {
            displayName,
            description: description ?? `CoC bridge channel — ${displayName}`,
        });
        return res.id;
    }

    /**
     * Resolve team and channel by name, creating them if they don't exist.
     * Updates internal teamId and channelId.
     * Returns the resolved IDs.
     */
    async resolveOrCreateTeamAndChannel(teamName: string, channelName: string,
        saved?: { teamId?: string; channelId?: string }): Promise<{ teamId: string; channelId: string }> {
        const select = (items: Array<{ id: string; displayName: string }>, name: string, id?: string) => {
            if (items.some(item => !item || typeof item.id !== 'string' || !item.id
                || typeof item.displayName !== 'string')) throw new GraphProtocolError();
            const matches = items.filter(item => item.displayName.toLowerCase() === name.toLowerCase());
            const pinned = matches.find(item => item.id === id);
            if (!pinned && matches.length > 1) throw new Error('Multiple Teams targets match the configured name');
            return pinned ?? matches[0];
        };
        const team = select(await this.listJoinedTeams(), teamName, saved?.teamId);
        this.teamId = team?.id ?? await this.createTeam(teamName);
        this.opts.signal?.throwIfAborted();
        const channel = select(await this.listChannels(this.teamId), channelName,
            team?.id === saved?.teamId ? saved?.channelId : undefined);
        this.channelId = channel?.id ?? await this.createChannel(channelName, this.teamId);
        this.opts.signal?.throwIfAborted();
        return { teamId: this.teamId, channelId: this.channelId };
    }

    // ── Messaging ─────────────────────────────────────────────

    /** A single authoritative root/reply page; cursors stay scoped to this collection. */
    async listChannelMessagePage(teamId: string, channelId: string, rootId?: string,
        nextLink?: string, signal?: AbortSignal, top = 50, expandReplies = false): Promise<GraphListResponse> {
        const collection = `${this.graphBase}/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}`
            + '/messages' + (rootId ? `/${encodeURIComponent(rootId)}/replies` : '');
        const url = new URL(nextLink ?? `${collection}?$top=${top}${expandReplies && !rootId ? '&$expand=replies' : ''}`);
        const path = url.pathname.split('/');
        const expectedPath = new URL(collection).pathname.split('/');
        if (url.origin !== new URL(this.graphBase).origin || path.length !== expectedPath.length
            || path.some((segment, index) => decodeURIComponent(segment) !== decodeURIComponent(expectedPath[index]))
            || url.username || url.password || url.hash) throw new GraphProtocolError();
        signal?.throwIfAborted();
        let page: GraphListResponse;
        try { page = await this.get<GraphListResponse>(url.href, signal); }
        catch (error) {
            if (error instanceof SyntaxError) throw new GraphProtocolError();
            throw error;
        }
        signal?.throwIfAborted();
        if (!page || !Array.isArray(page.value) || page.value.some(message =>
            !message || typeof message.id !== 'string' || !message.id.trim()
            || (message.createdDateTime !== undefined && typeof message.createdDateTime !== 'string')
            || (message.deletedDateTime != null && (typeof message.deletedDateTime !== 'string'
                || !Number.isFinite(Date.parse(message.deletedDateTime))))
            || (message.body !== undefined && (typeof message.body !== 'object' || message.body === null
                || (typeof message.body.content !== 'string'
                    && !(message.body.content === null && message.deletedDateTime)))))
            || (page['@odata.nextLink'] !== undefined
                && (typeof page['@odata.nextLink'] !== 'string' || !page['@odata.nextLink']))) {
            throw new GraphProtocolError();
        }
        return page;
    }

    /** Post a message to the configured channel. Returns the message ID. */
    async postChannelMessage(content: string, mentions?: Array<{ aadId: string; displayName: string }>, options?: GraphChannelWriteOptions): Promise<string> {
        const channelId = options ? options.channelId : this.channelId;
        const teamId = options ? options.teamId : this.teamId;
        if (!channelId) throw new Error('No channelId configured');
        if (!teamId) throw new Error('No teamId configured');
        const url = `${this.graphBase}/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages`;
        const body: Record<string, unknown> = { body: { content, contentType: options?.contentType ?? 'html' } };
        if (mentions && mentions.length > 0) {
            body['mentions'] = mentions.map((m, idx) => ({
                id: idx,
                mentionText: m.displayName,
                mentioned: { user: { id: m.aadId, displayName: m.displayName } },
            }));
        }
        const res = await this.post(url, body, options?.signal);
        return res.id;
    }

    /** Reply to a thread in the configured channel. Returns the reply message ID. */
    async replyToChannelMessage(parentMessageId: string, content: string, mentions?: Array<{ aadId: string; displayName: string }>, options?: GraphChannelWriteOptions): Promise<string> {
        const channelId = options ? options.channelId : this.channelId;
        const teamId = options ? options.teamId : this.teamId;
        if (!channelId) throw new Error('No channelId configured');
        if (!teamId) throw new Error('No teamId configured');
        const url = `${this.graphBase}/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(parentMessageId)}/replies`;
        const body: Record<string, unknown> = { body: { content, contentType: options?.contentType ?? 'html' } };
        if (mentions && mentions.length > 0) {
            body['mentions'] = mentions.map((m, idx) => ({
                id: idx,
                mentionText: m.displayName,
                mentioned: { user: { id: m.aadId, displayName: m.displayName } },
            }));
        }
        const res = await this.post(url, body, options?.signal);
        return res.id;
    }

    /** Set Teams' native thumbs-up reaction on a channel root or reply. */
    async reactToChannelMessage(messageId: string, replyToMessageId?: string, options?: GraphChannelWriteOptions): Promise<void> {
        const channelId = options ? options.channelId : this.channelId;
        const teamId = options ? options.teamId : this.teamId;
        if (!channelId || !teamId) throw new Error('Teams channel Like reaction unavailable: no channel');
        const rootId = replyToMessageId ?? messageId;
        const url = `${this.graphBase}/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}`
            + `/messages/${encodeURIComponent(rootId)}`
            + (replyToMessageId ? `/replies/${encodeURIComponent(messageId)}` : '')
            + '/setReaction';
        const signal = options?.signal ?? AbortSignal.timeout(5_000);
        try {
            signal.throwIfAborted();
            const response = await this.request(url, {
                method: 'POST',
                headers: {
                    'Authorization': 'Bearer ' + this.bearerToken,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ reactionType: '👍' }),
                signal,
            });
            if (response.status !== 204) {
                await response.body?.cancel();
                throw new GraphHttpError(response.status, response.headers?.get('Retry-After'),
                    `Teams channel Like reaction rejected (HTTP ${response.status})`);
            }
        } catch (error) {
            if (signal.aborted) throw new Error('Teams channel Like reaction timed out', { cause: error });
            throw error;
        }
    }

    /** Post a message to a 1:1 or group chat. Returns the message ID. */
    async postChatMessage(content: string, chatId?: string, options?: GraphWriteOptions): Promise<string> {
        const target = chatId ?? this.chatId;
        if (!target) throw new Error('No chatId configured');
        const url = `${this.graphBase}/chats/${encodeURIComponent(target)}/messages`;
        const res = await this.post(url, { body: { content, contentType: options?.contentType ?? 'html' } }, options?.signal);
        return res.id;
    }

    /**
     * List recent channel messages (for polling).
     * @param top Number of messages to fetch (default: 20).
     */
    async listChannelMessages(opts?: { top?: number; pageSince?: string; signal?: AbortSignal }): Promise<GraphMessage[]> {
        if (!this.channelId) throw new Error('No channelId configured');
        if (!this.teamId) throw new Error('No teamId configured');
        const params = new URLSearchParams();
        if (opts?.top) params.set('$top', String(opts.top));
        const qs = params.toString() ? `?${params.toString()}` : '';
        const url = `${this.graphBase}/teams/${this.teamId}/channels/${encodeURIComponent(this.channelId)}/messages${qs}`;
        let next: string | undefined = url;
        const messages: GraphMessage[] = [];
        const visited = new Set<string>();
        while (next) {
            const parsed = new URL(next);
            if (parsed.origin !== new URL(this.graphBase).origin || parsed.username || parsed.password
                || visited.has(next) || visited.size >= 100) throw new GraphProtocolError();
            visited.add(next);
            const data: GraphListResponse = await this.get<GraphListResponse>(next, opts?.signal);
            if (!Array.isArray(data.value)) throw new GraphProtocolError();
            messages.push(...data.value);
            if (opts?.pageSince === undefined || (data.value.length > 0 && data.value.every(message =>
                Date.parse(message.lastModifiedDateTime ?? message.createdDateTime) <= Date.parse(opts.pageSince!)))) break;
            next = data['@odata.nextLink'];
        }
        return messages;
    }

    /**
     * List recent chat messages (for polling).
     */
    async listChatMessages(chatId?: string, opts?: { top?: number; orderby?: string }): Promise<GraphMessage[]> {
        const target = chatId ?? this.chatId;
        if (!target) throw new Error('No chatId configured');
        const params = new URLSearchParams();
        if (opts?.top) params.set('$top', String(opts.top));
        if (opts?.orderby) params.set('$orderby', opts.orderby);
        const qs = params.toString() ? `?${params.toString()}` : '';
        const url = `${this.graphBase}/chats/${target}/messages${qs}`;
        const data = await this.get<GraphListResponse>(url);
        return data.value ?? [];
    }

    /** List channels in the team. */
    async listChannels(teamId?: string, signal?: AbortSignal): Promise<GraphChannel[]> {
        const tid = teamId ?? this.teamId;
        if (!tid) throw new Error('No teamId configured');
        return this.listCollection(`${this.graphBase}/teams/${encodeURIComponent(tid)}/channels`, signal);
    }

    /** Verify connectivity by fetching team info. */
    async verifyConnection(): Promise<void> {
        if (!this.teamId) throw new Error('No teamId configured');
        const url = `${this.graphBase}/teams/${this.teamId}`;
        await this.get(url);
    }

    private async request(url: string, init: RequestInit): Promise<Response> {
        const signal = AbortSignal.any([...(this.opts.signal ? [this.opts.signal] : []),
            ...(init.signal ? [init.signal] : []), AbortSignal.timeout(120_000)]);
        signal.throwIfAborted();
        if (this.opts.acquireToken) this.bearerToken = await this.opts.acquireToken(signal);
        signal.throwIfAborted();
        const send = () => fetch(url, { ...init, signal, redirect: 'error',
            headers: { ...init.headers, Authorization: `Bearer ${this.bearerToken}` } });
        let response = await send();
        if (response.status === 401 && this.opts.acquireToken) {
            await response.body?.cancel();
            this.bearerToken = await this.opts.acquireToken(signal, true);
            signal.throwIfAborted();
            response = await send();
        }
        signal.throwIfAborted();
        return response;
    }

    private async post(url: string, body: unknown, signal?: AbortSignal): Promise<GraphMessage> {
        signal?.throwIfAborted();
        const res = await this.request(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.bearerToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            signal,
        });
        if (!res.ok) {
            await res.body?.cancel();
            throw new GraphHttpError(res.status, res.headers?.get('Retry-After'));
        }
        try {
            const result = await res.json() as GraphMessage;
            if (!result || typeof result.id !== 'string' || !result.id.trim()) throw new GraphProtocolError();
            return result;
        } catch (error) {
            if (error instanceof SyntaxError) throw new GraphProtocolError();
            throw error;
        }
    }

    private async get<T>(url: string, signal?: AbortSignal): Promise<T> {
        const res = await this.request(url, {
            method: 'GET',
            ...(signal ? { signal } : {}),
            headers: { 'Authorization': `Bearer ${this.bearerToken}` },
        });
        if (!res.ok) {
            await res.body?.cancel();
            throw new GraphHttpError(res.status, res.headers?.get('Retry-After'), `Graph API GET ${res.status}`);
        }
        const value = await res.json() as T;
        (signal ?? this.opts.signal)?.throwIfAborted();
        return value;
    }
}
