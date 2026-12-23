/**
 * Teams, Slack and Telegram chats for the Messages view, over the server's Connect MessagingService: status, chat list, open-chat history
 * and one live EventService messages subscription that keeps them current. A module-level store so the sidebar badge
 * and the view share one stream.
 */

import { useSyncExternalStore } from 'react';
import { create } from '@bufbuild/protobuf';
import {
    ACCOUNT_NETWORKS, channelConversationId, ChannelPostSchema, CHAT_NETWORKS, ConversationKind, GroupAlerts, networkOf, MessagingService, MessagingState, createCocClient, createCocTransport,
    parseChannelConversationId, type AccountNetwork, type ChannelPost, type ChannelRef, type ChatMessage, type ChatNetwork, type Conversation, type MessageSearchHit, type Team, type WatchMessagesResponse,
} from '@plusplusoneplusplus/coc-api';
import { getRawApiBase } from '../../utils/config';
import { watchPageEvents } from '../../api/pageWatch';
import { rpcTargetForBaseUrl } from '../../api/rpc';
import { tr } from '../../../i18n';

export type MessagingClient = ReturnType<typeof createMessagingClient>;

/** Base URL of the server's `/rpc` mount: the API base without its `/api` suffix. */
export function rpcBaseUrl(apiBase: string): string {
    if (apiBase.endsWith('/api')) {return apiBase.slice(0, -4);}
    try { return new URL(apiBase).origin; } catch { return ''; }
}

export function createMessagingClient(baseUrl = rpcBaseUrl(getRawApiBase())) {
    const client = createCocClient(MessagingService, createCocTransport({ baseUrl }));
    return {
        ...client,
        async *watchMessages(_request: unknown, options?: { signal?: AbortSignal }): AsyncGenerator<WatchMessagesResponse> {
            const signal = options?.signal ?? new AbortController().signal;
            for await (const response of watchPageEvents(rpcTargetForBaseUrl(baseUrl || undefined),
                { case: 'messages', value: {} }, signal)) {
                if (response.event.case === 'messaging') yield response.event.value;
            }
        },
    };
}

/** The account of a network other than Teams. */
export interface NetworkAccount {
    /** NOT_CONFIGURED until an account is connected. */
    state: MessagingState;
    error: string;
    workspace: string;
    /** The Slack workspace with its channels; empty for a network without channels. */
    teams: Team[];
}

export interface MessagingSnapshot {
    state: MessagingState;
    error: string;
    myName: string;
    totalUnread: number;
    conversations: Conversation[];
    conversationsLoaded: boolean;
    openChatId: string | null;
    messages: ChatMessage[];
    messagesLoading: boolean;
    /** userId -> expiry (ms) of people typing in the open chat. */
    typing: Record<string, number>;
    /** Group chat alerts and do-not-disturb for desktop notifications. */
    groups: GroupAlerts;
    doNotDisturb: boolean;
    /** Last failure of a user action, shown above the composer. */
    actionError: string;
    /** Message search over what the server has saved; empty query = no search. */
    searchQuery: string;
    searchHits: MessageSearchHit[];
    searchLoading: boolean;
    searchError: string;
    /** Teams channels (Graph sign-in), independent of the chats state. */
    channelsState: MessagingState;
    teams: Team[];
    teamsLoaded: boolean;
    teamsError: string;
    accounts: Record<AccountNetwork, NetworkAccount>;
    /** Posts of the open channel, oldest first. */
    posts: ChannelPost[];
    postsLoading: boolean;
    /** More (older) posts exist; load them with loadOlderPosts. */
    postsNextPage: string;
    /** Full reply lists read with showReplies, by post id. */
    replies: Record<string, ChatMessage[]>;
}

const NO_ACCOUNT: NetworkAccount = { state: MessagingState.UNSPECIFIED, error: '', workspace: '', teams: [] };

const TYPING_MS = 6000;
/** Replies that arrive together are read once, this long after the last. */
const CHANNEL_SETTLE_MS = 300;

function timestampMs(ts: { seconds: bigint; nanos: number }): number {
    return Number(ts.seconds) * 1000 + Math.floor(ts.nanos / 1e6);
}
const RETRY_MS = [1000, 3000, 10000, 30000];

export function messageTime(message: ChatMessage | undefined): number {
    return message?.sentAt ? timestampMs(message.sentAt) : 0;
}

export function conversationTime(conversation: Conversation): number {
    return conversation.lastActivityAt ? timestampMs(conversation.lastActivityAt) : messageTime(conversation.lastMessage);
}

export function conversationTitle(conversation: Conversation): string {
    if (conversation.title) {return conversation.title;}
    if (conversation.kind === ConversationKind.SELF) {return tr('messages.notesToSelf');}
    const other = conversation.lastMessage && !conversation.lastMessage.fromMe ? conversation.lastMessage.senderName : '';
    return other || (conversation.kind === ConversationKind.DIRECT ? tr('messages.directChat') : tr('messages.groupChat'));
}

function errorText(error: unknown): string {
    const message = error instanceof Error ? (error as { rawMessage?: string }).rawMessage ?? error.message : '';
    return message || tr('messages.teamsRequestFailed');
}

/** What a chat message can carry besides its text. */
export interface SendExtras {
    /** People picked with @; only those still named as `@displayName` in the text are linked. */
    mentions?: { userId: string; displayName: string }[];
    /** The message being replied to: it is quoted above the reply. */
    replyTo?: ChatMessage;
    /** PNG, JPEG, GIF or WebP files, shown inline. */
    images?: File[];
}

/** A file's bytes; FileReader where `Blob.arrayBuffer` is missing (older WebViews). */
function fileBytes(file: File): Promise<Uint8Array> {
    if (typeof file.arrayBuffer === 'function') {return file.arrayBuffer().then(buffer => new Uint8Array(buffer));}
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
        reader.onerror = () => reject(reader.error ?? new Error(tr('messages.couldNotReadTheImage')));
        reader.readAsArrayBuffer(file);
    });
}

/** The mentions still in the text, and the images' bytes. */
async function contentOf(text: string, { mentions = [], images = [] }: SendExtras) {
    return {
        mentions: mentions.filter(m => text.includes(`@${m.displayName}`)),
        images: await Promise.all(images.map(async file => ({ data: await fileBytes(file), filename: file.name || 'image', mimeType: file.type }))),
    };
}

/** Images one message may carry, and the largest one, as Teams allows. */
export const MAX_IMAGES = 10;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export class MessagingStore {
    /** Object URLs of inline images read for the open chat. */
    private readonly images = new Map<string, Promise<string>>();
    private snapshot: MessagingSnapshot = {
        state: MessagingState.UNSPECIFIED, error: '', myName: '', totalUnread: 0, conversations: [], conversationsLoaded: false,
        openChatId: null, messages: [], messagesLoading: false, typing: {}, actionError: '',
        groups: GroupAlerts.MENTIONS_AND_REPLIES, doNotDisturb: false,
        searchQuery: '', searchHits: [], searchLoading: false, searchError: '',
        channelsState: MessagingState.UNSPECIFIED, teams: [], teamsLoaded: false, teamsError: '',
        accounts: { slack: NO_ACCOUNT, telegram: NO_ACCOUNT },
        posts: [], postsLoading: false, postsNextPage: '', replies: {},
    };
    private searchGeneration = 0;
    private readonly listeners = new Set<() => void>();
    private users = 0;
    private abort?: AbortController;
    private retry = 0;
    private retryTimer?: ReturnType<typeof setTimeout>;
    private openGeneration = 0;
    private channelTimer?: ReturnType<typeof setTimeout>;

    constructor(private readonly client: MessagingClient) {}

    get = (): MessagingSnapshot => this.snapshot;

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };

    /** Starts the status read and live stream on first use; stops them after the last user. */
    retain(): () => void {
        if (this.users++ === 0) {this.start();}
        return () => {
            if (--this.users === 0) {this.stop();}
        };
    }

    /** Reads the chats of every connected network; one that fails keeps the chats already shown. */
    async loadConversations(): Promise<void> {
        let error = '';
        const read = async (network: ChatNetwork): Promise<Conversation[]> => {
            const { provider } = CHAT_NETWORKS[network];
            const all: Conversation[] = [];
            let pageToken = '';
            do {
                const page = await this.client.listConversations({ pageToken, provider });
                all.push(...page.conversations);
                pageToken = page.nextPageToken;
            } while (pageToken && all.length < 200);
            return all;
        };
        const all = (await Promise.all(this.readableNetworks().map(network => read(network).catch(e => {
            error = errorText(e);
            return this.snapshot.conversations.filter(c => networkOf(c.id) === network);
        })))).flat().sort((a, b) => conversationTime(b) - conversationTime(a));
        this.set({ conversations: all, conversationsLoaded: true, ...(error ? { error } : {}) });
        const open = all.find(c => c.id === this.snapshot.openChatId);
        if (open?.unread && this.snapshot.messages.length) {this.markOpenChatRead();}
    }

    private readableNetworks(): ChatNetwork[] {
        const { state, accounts } = this.snapshot;
        return [
            ...(state === MessagingState.NOT_CONFIGURED ? [] : ['teams' as const]),
            ...ACCOUNT_NETWORKS.filter(network => accounts[network].state === MessagingState.READY),
        ];
    }

    /** Searches saved messages; the latest call wins. An empty query clears the search. */
    async search(query: string): Promise<void> {
        const generation = ++this.searchGeneration;
        const trimmed = query.trim();
        if (!trimmed) {
            this.set({ searchQuery: '', searchHits: [], searchLoading: false, searchError: '' });
            return;
        }
        this.set({ searchQuery: trimmed, searchLoading: true, searchError: '' });
        try {
            const answers = await Promise.all(this.readableNetworks().map(network =>
                this.client.searchMessages({ query: trimmed, limit: 50, provider: CHAT_NETWORKS[network].provider })));
            const at = (hit: MessageSearchHit) => hit.sentAt ? timestampMs(hit.sentAt) : 0;
            const hits = answers.flatMap(answer => answer.hits).sort((a, b) => at(b) - at(a));
            if (generation === this.searchGeneration) {this.set({ searchHits: hits, searchLoading: false });}
        } catch (error) {
            if (generation === this.searchGeneration) {this.set({ searchHits: [], searchLoading: false, searchError: errorText(error) });}
        }
    }

    async open(chatId: string | null): Promise<void> {
        if (chatId !== this.snapshot.openChatId) {this.dropImages();}
        const generation = ++this.openGeneration;
        const channel = parseChannelConversationId(chatId);
        if (channel) {
            if (chatId === this.snapshot.openChatId && this.snapshot.posts.length) {return;}
            this.set({ openChatId: chatId, messages: [], typing: {}, messagesLoading: false, actionError: '',
                posts: [], postsLoading: true, postsNextPage: '', replies: {} });
            await this.reloadPosts(channel, generation);
            if (generation === this.openGeneration) {this.markOpenChatRead(true);}
            return;
        }
        if (chatId === this.snapshot.openChatId && this.snapshot.messages.length) {return;}
        this.set({ openChatId: chatId, messages: [], typing: {}, messagesLoading: !!chatId, actionError: '',
            posts: [], postsLoading: false, postsNextPage: '', replies: {} });
        if (!chatId) {return;}
        await this.reloadMessages(chatId, generation);
        if (generation !== this.openGeneration) {return;}
        this.markOpenChatRead(true);
    }

    /** Reads the user's teams and channels; `refresh` skips the server's cache. */
    async loadTeams(refresh = false): Promise<void> {
        try {
            const res = await this.client.listTeams({ refresh });
            this.set({ channelsState: res.state, teams: res.teams, teamsLoaded: true, teamsError: '' });
        } catch (error) {
            this.set({ teamsLoaded: true, teamsError: errorText(error) });
        }
    }

    /** Follows an account that was just connected or disconnected; a new one gets the notification choices shown here. */
    async accountChanged(connected: boolean): Promise<void> {
        if (connected) {await this.setNotifyPolicy(this.snapshot.groups, this.snapshot.doNotDisturb);}
        await this.refreshStatus();
    }

    /** Reads the state of every network, then follows live messages when one is set up. */
    async refreshStatus(): Promise<void> {
        const states = await Promise.all([this.readTeamsStatus(), ...ACCOUNT_NETWORKS.map(network => this.readAccount(network))]);
        if (states.some(state => state !== MessagingState.UNSPECIFIED && state !== MessagingState.NOT_CONFIGURED)) {this.watch();}
    }

    private async readTeamsStatus(): Promise<MessagingState> {
        try {
            const status = await this.client.getMessagingStatus({});
            this.set({
                state: status.state, error: status.error, myName: status.account?.displayName ?? '',
                groups: status.notifyPolicy?.groups || GroupAlerts.MENTIONS_AND_REPLIES, doNotDisturb: status.notifyPolicy?.doNotDisturb ?? false,
            });
            return status.state;
        } catch (error) {
            this.set({ error: errorText(error) });
            return MessagingState.UNSPECIFIED;
        }
    }

    private async readAccount(network: AccountNetwork): Promise<MessagingState> {
        const { provider } = CHAT_NETWORKS[network];
        try {
            const status = await this.client.getMessagingStatus({ provider });
            // A server that does not know the network answers with its Teams account.
            const state = status.account?.provider === provider ? status.state : MessagingState.NOT_CONFIGURED;
            const connected = state === MessagingState.READY && this.snapshot.accounts[network].state !== MessagingState.READY;
            this.setAccount(network, { state, error: status.error, workspace: status.account?.workspaceName ?? '' });
            if (state === MessagingState.NOT_CONFIGURED) {
                this.setAccount(network, { teams: [] });
                this.set({ conversations: this.snapshot.conversations.filter(c => networkOf(c.id) !== network) });
            }
            if (connected) {void this.refreshAll();}
            return state;
        } catch {
            return this.snapshot.accounts[network].state;
        }
    }

    private setAccount(network: AccountNetwork, patch: Partial<NetworkAccount>): void {
        const { accounts } = this.snapshot;
        this.set({ accounts: { ...accounts, [network]: { ...accounts[network], ...patch } } });
    }

    /** Re-reads the newest posts of the open channel (keeps older pages already shown). */
    async refreshChannel(): Promise<void> {
        const channel = parseChannelConversationId(this.snapshot.openChatId);
        if (channel) {await this.reloadPosts(channel, this.openGeneration, true);}
    }

    async loadOlderPosts(): Promise<void> {
        const channel = parseChannelConversationId(this.snapshot.openChatId);
        const pageToken = this.snapshot.postsNextPage;
        if (!channel || !pageToken || this.snapshot.postsLoading) {return;}
        const generation = this.openGeneration;
        this.set({ postsLoading: true });
        try {
            const page = await this.client.listChannelPosts({ ...channel, pageToken });
            if (generation !== this.openGeneration) {return;}
            const known = new Set(this.snapshot.posts.map(p => p.message?.id));
            const older = [...page.posts].reverse().filter(p => !known.has(p.message?.id));
            this.set({ posts: [...older, ...this.snapshot.posts], postsNextPage: page.nextPageToken, postsLoading: false });
        } catch (error) {
            if (generation === this.openGeneration) {this.set({ postsLoading: false, actionError: errorText(error) });}
        }
    }

    /** Reads every reply to one post of the open channel. */
    async showReplies(postId: string): Promise<void> {
        const channel = parseChannelConversationId(this.snapshot.openChatId);
        if (!channel) {return;}
        const generation = this.openGeneration;
        try {
            const { replies } = await this.client.listPostReplies({ ...channel, postId });
            if (generation === this.openGeneration) {this.set({ replies: { ...this.snapshot.replies, [postId]: replies } });}
        } catch (error) {
            if (generation === this.openGeneration) {this.set({ actionError: errorText(error) });}
        }
    }

    /** Starts a post in the open channel, or replies to one. */
    async sendToChannel(text: string, replyToId = '', extras: SendExtras = {}): Promise<boolean> {
        const conversationId = this.snapshot.openChatId ?? '';
        const channel = parseChannelConversationId(conversationId);
        if (!channel || (!text.trim() && !extras.images?.length)) {return false;}
        try {
            if (networkOf(conversationId) !== 'teams') {
                await this.client.sendChatMessage({ conversationId, text, threadRootId: replyToId, ...await contentOf(text, extras) });
            } else {
                await this.client.sendChannelMessage({ ...channel, text, replyToId });
            }
            this.set({ actionError: '' });
            await this.refreshChannel();
            if (replyToId && this.snapshot.replies[replyToId]) {await this.showReplies(replyToId);}
            return true;
        } catch (error) {
            this.set({ actionError: errorText(error) });
            return false;
        }
    }

    /** Sends to the open chat: text, people to @mention, a message to quote and images to show inline. */
    async send(text: string, extras: SendExtras = {}): Promise<boolean> {
        const chatId = this.snapshot.openChatId;
        if (!chatId || (!text.trim() && !extras.images?.length)) {return false;}
        try {
            const quoted = extras.replyTo;
            // Slack replies in a thread, which belongs to its first message.
            const slack = networkOf(chatId) === 'slack';
            await this.client.sendChatMessage({
                conversationId: chatId, text, ...await contentOf(text, extras),
                threadRootId: slack && quoted ? quoted.threadRootId || quoted.id : '',
                quote: quoted && !slack ? {
                    messageId: quoted.id, senderId: quoted.senderId, senderName: quoted.fromMe ? this.snapshot.myName : quoted.senderName,
                    preview: quoted.text.slice(0, 200),
                } : undefined,
            });
            this.set({ actionError: '' });
            if (chatId === this.snapshot.openChatId) {void this.reloadMessages(chatId, this.openGeneration);}
            return true;
        } catch (error) {
            this.set({ actionError: errorText(error) });
            return false;
        }
    }

    /**
     * An object URL for one inline image of the open chat, read once and kept
     * until the chat changes. Rejects when the server can't read it.
     */
    image(attachmentId: string): Promise<string> {
        const chatId = this.snapshot.openChatId;
        if (!chatId) {return Promise.reject(new Error(tr('messages.noChatOpen')));}
        const key = `${chatId}\n${attachmentId}`;
        let url = this.images.get(key);
        if (!url) {
            url = this.client.getChatImage({ conversationId: chatId, attachmentId }).then(({ data, mimeType }) =>
                URL.createObjectURL(new Blob([data as BlobPart], { type: mimeType || 'application/octet-stream' })));
            url.catch(() => this.images.delete(key));
            this.images.set(key, url);
        }
        return url;
    }

    private dropImages(): void {
        for (const url of this.images.values()) {void url.then(u => URL.revokeObjectURL(u), () => undefined);}
        this.images.clear();
    }

    async edit(messageId: string, text: string): Promise<void> {
        const chatId = this.snapshot.openChatId;
        if (!chatId) {return;}
        await this.action(() => this.client.editChatMessage({ conversationId: chatId, messageId, text }));
    }

    async remove(messageId: string): Promise<void> {
        const chatId = this.snapshot.openChatId;
        if (!chatId) {return;}
        await this.action(() => this.client.deleteChatMessage({ conversationId: chatId, messageId }));
    }

    async react(messageId: string, reaction: string): Promise<void> {
        const chatId = this.snapshot.openChatId;
        if (!chatId) {return;}
        await this.action(() => this.client.setReaction({ conversationId: chatId, messageId, reaction }));
    }

    async setMuted(chatId: string, muted: boolean): Promise<void> {
        await this.action(() => this.client.updateConversation({ conversationId: chatId, muted, updateMask: { paths: ['muted'] } }));
        this.set({ conversations: this.snapshot.conversations.map(c => c.id === chatId ? { ...c, muted } : c) });
    }

    async setNotifyPolicy(groups: GroupAlerts, doNotDisturb: boolean): Promise<void> {
        await this.action(async () => {
            const res = await this.client.updateConversation({ notifyPolicy: { groups, doNotDisturb }, updateMask: { paths: ['notify_policy'] } });
            this.set({ groups: res.notifyPolicy?.groups ?? groups, doNotDisturb: res.notifyPolicy?.doNotDisturb ?? doNotDisturb });
        });
    }

    typingNow(): void {
        const chatId = this.snapshot.openChatId;
        if (chatId) {this.client.sendTyping({ conversationId: chatId }).catch(() => undefined);}
    }

    /** Applies one live event; exported for tests. */
    apply(response: WatchMessagesResponse): void {
        const event = response.event;
        const s = this.snapshot;
        const patch: Partial<MessagingSnapshot> = {};
        if (event.case && event.case !== 'statusChanged' && event.case !== 'networkStatusChanged' && event.case !== 'reconcile' && event.case !== 'typing') {
            patch.totalUnread = response.totalUnread;
        }
        const channel = event.case === 'messageAdded' || event.case === 'messageEdited' || event.case === 'messageDeleted' || event.case === 'conversationChanged'
            ? parseChannelConversationId(event.value.conversationId) : null;
        if (channel) {
            this.set(patch);
            this.applyToChannel(channel, event);
            return;
        }
        switch (event.case) {
            case 'networkStatusChanged': {
                const { provider } = event.value;
                const network = ACCOUNT_NETWORKS.find(n => CHAT_NETWORKS[n].provider === provider);
                if (network) {void this.readAccount(network);}
                break;
            }
            case 'statusChanged':
                patch.state = event.value.state;
                if (event.value.state === MessagingState.READY && s.state !== MessagingState.READY) {void this.refreshAll();}
                break;
            case 'reconcile':
                void this.refreshAll();
                break;
            case 'messageAdded':
            case 'messageEdited': {
                const message = event.value;
                if (message.conversationId === s.openChatId) {
                    const exists = s.messages.some(m => m.id === message.id);
                    patch.messages = exists ? s.messages.map(m => m.id === message.id ? message : m) : [...s.messages, message];
                    const typing = { ...s.typing };
                    delete typing[message.senderId];
                    patch.typing = typing;
                }
                const conversation = s.conversations.find(c => c.id === message.conversationId);
                if (!conversation) {
                    void this.loadConversations();
                } else if (event.case === 'messageAdded') {
                    const updated: Conversation = {
                        ...conversation, lastMessage: message, lastActivityAt: message.sentAt ?? conversation.lastActivityAt,
                        unread: conversation.unread || (!message.fromMe && message.conversationId !== s.openChatId),
                    };
                    patch.conversations = [updated, ...s.conversations.filter(c => c.id !== conversation.id)];
                }
                if (event.case === 'messageAdded' && message.conversationId === s.openChatId && !message.fromMe) {
                    queueMicrotask(() => this.markOpenChatRead());
                }
                break;
            }
            case 'messageDeleted':
                if (event.value.conversationId === s.openChatId) {
                    patch.messages = s.messages.map(m => m.id === event.value.messageId ? { ...m, deleted: true, text: '', html: '' } : m);
                }
                break;
            case 'typing':
                if (event.value.conversationId === s.openChatId) {
                    patch.typing = { ...s.typing, [event.value.userId]: Date.now() + TYPING_MS };
                    setTimeout(() => this.expireTyping(), TYPING_MS + 50);
                }
                break;
            case 'conversationChanged':
                if (event.value.conversationId === s.openChatId) {void this.reloadMessages(event.value.conversationId, this.openGeneration);}
                break;
            case 'cleared':
                patch.conversations = s.conversations.map(c => c.id === event.value.conversationId ? { ...c, unread: false } : c);
                break;
            default:
                break;
        }
        this.set(patch);
    }

    /** A live event in a channel; Teams channels have none. */
    private applyToChannel(channel: ChannelRef, event: WatchMessagesResponse['event']): void {
        const s = this.snapshot;
        const isOpen = channelConversationId(channel.teamId, channel.channelId) === s.openChatId;
        if (event.case === 'messageAdded' && !isOpen) {
            if (!event.value.fromMe) {this.setChannelUnread(channel, true);}
            return;
        }
        if (!isOpen) {return;}
        const replace = (id: string, change: (message: ChatMessage) => ChatMessage) => this.set({
            posts: s.posts.map(p => p.message?.id === id ? { ...p, message: change(p.message) } : p),
            replies: Object.fromEntries(Object.entries(s.replies).map(([root, list]) => [root, list.map(m => m.id === id ? change(m) : m)])),
        });
        if (event.case === 'messageEdited') {
            replace(event.value.id, () => event.value);
        } else if (event.case === 'messageDeleted') {
            replace(event.value.messageId, m => ({ ...m, deleted: true, text: '', html: '' }));
        } else if (event.case === 'messageAdded' && !event.value.threadRootId) {
            const message = event.value;
            if (!s.posts.some(p => p.message?.id === message.id)) {
                this.set({ posts: [...s.posts, create(ChannelPostSchema, { message })] });
            }
            if (!message.fromMe) {this.markOpenChatRead();}
        } else {
            // A reply, or a change the event does not describe: read again, once for a burst.
            const root = event.case === 'messageAdded' ? event.value.threadRootId : '';
            clearTimeout(this.channelTimer);
            this.channelTimer = setTimeout(() => {
                void this.refreshChannel();
                if (this.snapshot.replies[root]) {void this.showReplies(root);}
            }, CHANNEL_SETTLE_MS);
        }
    }

    private setChannelUnread({ teamId, channelId }: ChannelRef, unread: boolean): void {
        const network = networkOf(teamId);
        if (network === 'teams') {return;}
        this.setAccount(network, { teams: this.snapshot.accounts[network].teams.map(team => team.id !== teamId ? team
            : { ...team, channels: team.channels.map(c => c.id === channelId ? { ...c, unread } : c) }) });
    }

    private start(): void {
        void this.refreshStatus();
        void this.loadTeams();
    }

    private stop(): void {
        clearTimeout(this.retryTimer);
        clearTimeout(this.channelTimer);
        this.abort?.abort();
        this.abort = undefined;
    }

    private watch(): void {
        if (this.users === 0 || this.abort) {return;}
        const abort = this.abort = new AbortController();
        void (async () => {
            try {
                for await (const response of this.client.watchMessages({}, { signal: abort.signal })) {
                    this.retry = 0;
                    this.apply(response);
                }
            } catch { /* reconnect below */ }
            if (this.abort !== abort || abort.signal.aborted) {return;}
            this.abort = undefined;
            const delay = RETRY_MS[Math.min(this.retry++, RETRY_MS.length - 1)];
            this.retryTimer = setTimeout(() => this.watch(), delay);
        })();
    }

    private async refreshAll(): Promise<void> {
        await Promise.all([this.loadConversations(), ...ACCOUNT_NETWORKS.map(network => this.loadChannels(network))]);
        const chatId = this.snapshot.openChatId;
        if (parseChannelConversationId(chatId)) {await this.refreshChannel();}
        else if (chatId) {await this.reloadMessages(chatId, this.openGeneration);}
    }

    private async loadChannels(network: AccountNetwork): Promise<void> {
        if (this.snapshot.accounts[network].state !== MessagingState.READY) {return;}
        try {
            this.setAccount(network, { teams: (await this.client.listTeams({ provider: CHAT_NETWORKS[network].provider })).teams });
        } catch { /* the channels already listed stay */ }
    }

    private async reloadMessages(chatId: string, generation: number): Promise<void> {
        try {
            const page = await this.client.listChatMessages({ conversationId: chatId });
            if (generation !== this.openGeneration) {return;}
            const messages = [...page.messages].sort((a, b) => messageTime(a) - messageTime(b));
            this.set({ messages, messagesLoading: false });
        } catch (error) {
            if (generation === this.openGeneration) {this.set({ messagesLoading: false, actionError: errorText(error) });}
        }
    }

    /** The newest page of posts; with `keepOlder`, older pages already shown stay below it. */
    private async reloadPosts(channel: ChannelRef, generation: number, keepOlder = false): Promise<void> {
        try {
            const page = await this.client.listChannelPosts({ ...channel });
            if (generation !== this.openGeneration) {return;}
            const newest = [...page.posts].reverse();
            if (keepOlder && this.snapshot.posts.length > newest.length) {
                const fresh = new Set(newest.map(p => p.message?.id));
                const older = this.snapshot.posts.filter(p => !fresh.has(p.message?.id));
                const oldestFresh = newest[0]?.message ? messageTime(newest[0].message) : Infinity;
                this.set({ posts: [...older.filter(p => messageTime(p.message) < oldestFresh), ...newest], postsLoading: false });
                return;
            }
            this.set({ posts: newest, postsNextPage: page.nextPageToken, postsLoading: false });
        } catch (error) {
            if (generation === this.openGeneration) {this.set({ postsLoading: false, actionError: errorText(error) });}
        }
    }

    private markOpenChatRead(viewed = false): void {
        const s = this.snapshot;
        const chatId = s.openChatId;
        const channel = parseChannelConversationId(chatId);
        if (!chatId || (channel && networkOf(chatId) === 'teams')) {return;}
        const last = [...(channel ? s.posts.flatMap(p => p.message ?? []) : s.messages)].reverse().find(m => !m.deleted);
        const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
        const updateMask: string[] = [];
        if (last && visible) {updateMask.push('read_message_id');}
        if (viewed) {updateMask.push('viewed');}
        if (updateMask.length === 0) {return;}
        const conversation = s.conversations.find(c => c.id === chatId);
        if (conversation?.unread) {
            this.set({ conversations: s.conversations.map(c => c.id === chatId ? { ...c, unread: false } : c) });
        }
        if (channel && last && visible) {this.setChannelUnread(channel, false);}
        this.client.updateConversation({
            conversationId: chatId, readMessageId: last?.id ?? '', viewed, updateMask: { paths: updateMask },
        }).catch(() => undefined);
    }

    private expireTyping(): void {
        const now = Date.now();
        const typing = Object.fromEntries(Object.entries(this.snapshot.typing).filter(([, until]) => until > now));
        if (Object.keys(typing).length !== Object.keys(this.snapshot.typing).length) {this.set({ typing });}
    }

    private async action(work: () => Promise<unknown>): Promise<void> {
        try {
            await work();
            this.set({ actionError: '' });
        } catch (error) {
            this.set({ actionError: errorText(error) });
        }
    }

    private set(patch: Partial<MessagingSnapshot>): void {
        if (Object.keys(patch).length === 0) {return;}
        this.snapshot = { ...this.snapshot, ...patch };
        for (const listener of [...this.listeners]) {listener();}
    }
}

let shared: MessagingStore | undefined;

export function getMessagingStore(): MessagingStore {
    shared ??= new MessagingStore(createMessagingClient());
    return shared;
}

/** Test hook: replace the shared store. */
export function setMessagingStoreForTests(store: MessagingStore | undefined): void {
    shared = store;
}

export function useMessaging(store: MessagingStore = getMessagingStore()): MessagingSnapshot {
    return useSyncExternalStore(store.subscribe, store.get, store.get);
}
