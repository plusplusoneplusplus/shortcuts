import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { Ic3ChatClient, TeamsOperationError, type Ic3DirectMessageOptions } from '@plusplusoneplusplus/coc-native';
import {
    MessageStore, type StoreAccount, type TeamsIc3Cursor, type TeamsIc3LiveEvent, type TeamsIc3NotifyPolicy,
} from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { TeamsMessagingManager } from './teams-messaging-manager';
import { createCache, type CacheHandle } from '../cache';

/** The slice of {@link Ic3ChatClient} the runtime uses; tests inject a fake. */
export type TeamsChatClient = Pick<Ic3ChatClient,
    'account' | 'listChats' | 'readMessages' | 'send' | 'edit' | 'delete' | 'react' | 'typing' | 'downloadImage'
    | 'markRead' | 'watch' | 'unwatch' | 'isWatching' | 'setNotifyPolicy' | 'setChatMuted' | 'chatViewed' | 'dispose'
    | 'attachStore' | 'syncStore' | 'backfill'>;

/** The slice of the local {@link MessageStore} the Messages view reads; tests inject a fake. */
export type TeamsChatsStore = Pick<MessageStore, 'conversations' | 'messages' | 'search' | 'enforceRetention' | 'close'>;

export type TeamsChatsState = 'not-configured' | 'signed-out' | 'ready';

/** What a messages subscription receives: live Teams events plus status changes. */
export type TeamsChatsEvent = TeamsIc3LiveEvent | { kind: 'status'; state: TeamsChatsState };

export interface TeamsChatsSettings {
    /** Group chat alerts: `all`, `mentionsAndReplies` (default) or `off`. */
    groups: 'all' | 'mentionsAndReplies' | 'off';
    doNotDisturb: boolean;
    muted: string[];
    /** The account whose chats the local store last held, so they show before Teams answers. */
    storeAccount?: StoreAccount;
}

export interface TeamsChatsRuntimeOptions {
    teams: Pick<TeamsMessagingManager, 'getIc3Region' | 'onIc3RegionChange'> & Partial<Pick<TeamsMessagingManager, 'adoptIc3Region'>>;
    dataDir: string;
    createClient?: (options: Ic3DirectMessageOptions) => TeamsChatClient;
    /** First retry delay after a live watch stops on its own; doubles up to a minute. */
    retryDelayMs?: number;
    /** Opens the local message store in `directory`; `null` runs without one. */
    openStore?: ((directory: string) => TeamsChatsStore) | null;
    /** Delay before a requested store sync runs, so bursts share one. */
    syncDebounceMs?: number;
    /** Whether Messages is turned on (`features.teamsMessages`); defaults to on. */
    enabled?: boolean;
}

const MAX_RETRY_MS = 60_000;
/** Regions tried, in order, when none is set. */
const REGIONS = ['amer', 'emea', 'apac'] as const;
/** A failed region search runs again on a status read after this long. */
const DETECT_RETRY_MS = 60_000;
/** Each region gets this long to list chats. */
const DETECT_TIMEOUT_MS = 20_000;
/** A sync asked for by a read runs at most this often; live changes and reconciles don't wait. */
const READ_SYNC_INTERVAL_MS = 60_000;
/** While someone watches, the store also syncs this often. */
const PERIODIC_SYNC_MS = 5 * 60_000;

/**
 * The signed-in user's Teams chats for the Messages view: one IC3 client per
 * configured region, page tokens for native cursors, and one live watch
 * shared by every subscriber. Message text is never logged.
 */
export class TeamsChatsRuntime {
    private client?: TeamsChatClient;
    private account?: { userId: string; displayName?: string };
    private lastError?: string;
    private state: TeamsChatsState = 'not-configured';
    /** Opaque page tokens for native cursors: 30 minutes, at most 500. */
    private readonly cursors: CacheHandle<TeamsIc3Cursor> = createCache({ namespace: 'teams-chats:cursors', ttlMs: 30 * 60_000, maxSize: 500 });
    private readonly subscribers = new Set<(event: TeamsChatsEvent) => void>();
    private settings: TeamsChatsSettings;
    private retryTimer?: ReturnType<typeof setTimeout>;
    private retryDelay: number;
    private generation = 0;
    private readonly unsubscribeRegion: () => void;
    private disposed = false;
    private enabled: boolean;
    private store?: TeamsChatsStore | null;
    private syncTimer?: ReturnType<typeof setTimeout>;
    private periodicTimer?: ReturnType<typeof setInterval>;
    private syncing?: Promise<void>;
    private syncAgain = false;
    private lastSyncAt = 0;
    private detecting?: Promise<void>;
    private detectedAt = 0;

    constructor(private readonly options: TeamsChatsRuntimeOptions) {
        this.retryDelay = options.retryDelayMs ?? 5_000;
        this.enabled = options.enabled ?? true;
        this.settings = this.loadSettings();
        this.configure();
        this.unsubscribeRegion = options.teams.onIc3RegionChange(() => this.configure());
    }

    get status(): { state: TeamsChatsState; account?: { userId: string; displayName?: string }; error?: string; settings: TeamsChatsSettings } {
        return { state: this.state, account: this.account, error: this.lastError, settings: { ...this.settings, muted: [...this.settings.muted] } };
    }

    /** Signs in when needed, so `status` reports the account or the failure. */
    async refreshStatus(signal?: AbortSignal): Promise<void> {
        if (!this.client) {
            if (this.enabled && !this.detecting && Date.now() - this.detectedAt >= DETECT_RETRY_MS) {this.detectRegion();}
            await this.detecting;
            return;
        }
        await this.call(async client => {
            const account = await client.account(signal);
            this.account = { userId: account.userId, displayName: account.displayName };
        }).catch(() => undefined);
    }

    /** The current client; fails when no IC3 region is configured. */
    async call<T>(work: (client: TeamsChatClient) => Promise<T>): Promise<T> {
        const client = this.client;
        if (!client) {
            throw new TeamsOperationError('Teams chats are not configured', 'ic3', 'configuration', 'not-attempted');
        }
        try {
            const result = await work(client);
            if (client === this.client) {this.setState('ready');}
            return result;
        } catch (error) {
            if (client === this.client && error instanceof TeamsOperationError && error.code === 'authentication') {
                this.lastError = 'Sign in to Teams with the Azure CLI (az login) to see your chats.';
                this.setState('signed-out');
            }
            throw error;
        }
    }

    isOwn(authorId: string | undefined): boolean {
        const me = this.account?.userId;
        return !!me && !!authorId && (authorId === me || authorId.endsWith(`:${me}`));
    }

    isMuted(chatId: string): boolean {
        return this.settings.muted.includes(chatId);
    }

    /** Stores a native cursor and returns an opaque page token for it. */
    pageToken(cursor: TeamsIc3Cursor | undefined): string {
        if (!cursor) {return '';}
        const token = randomUUID();
        this.cursors.set(token, cursor);
        return token;
    }

    /** The cursor for a page token; `undefined` for the first page. Throws for unknown or expired tokens. */
    cursor(token: string): TeamsIc3Cursor | undefined {
        if (!token) {return undefined;}
        const cursor = this.cursors.get(token);
        if (!cursor) {
            throw new TeamsOperationError('page token expired; list again from the start', 'ic3', 'invalid-target', 'not-attempted');
        }
        return cursor;
    }

    /**
     * Runs `work` on the local store for the signed-in account; `undefined`
     * when there is no store yet or no known account. Store errors fall back
     * to `undefined` too, so callers read from Teams instead.
     */
    async readStore<T>(work: (store: TeamsChatsStore, account: StoreAccount) => Promise<T>): Promise<T | undefined> {
        if (!this.client) {return undefined;}
        const store = this.openStore();
        const account = this.settings.storeAccount;
        if (!store || !account || (this.account && !sameUser(account, this.account.userId))) {return undefined;}
        try {
            return await work(store, account);
        } catch (error) {
            getLogger().warn(LogCategory.AI, `[Teams chats] local store read failed (${(error as { code?: string }).code ?? 'unknown'})`);
            return undefined;
        }
    }

    /**
     * Asks for a store sync. `soon` waits a short debounce; otherwise a read
     * asks, and the sync runs only if the last one is over a minute old.
     */
    requestSync(reason: 'read' | 'soon' = 'read'): void {
        if (this.disposed || !this.client || !this.openStore()) {return;}
        if (reason === 'read' && (this.syncing || Date.now() - this.lastSyncAt < READ_SYNC_INTERVAL_MS)) {return;}
        if (this.syncing) {this.syncAgain = true; return;}
        clearTimeout(this.syncTimer);
        this.syncTimer = setTimeout(() => void this.syncNow(), reason === 'soon' ? (this.options.syncDebounceMs ?? 2_000) : 0);
        this.syncTimer.unref?.();
    }

    /** Reads older history of a chat into the store; resolves to how many messages arrived. */
    async backfill(chatId: string, pages = 2): Promise<number> {
        if (!this.openStore()) {return 0;}
        return this.call(async client => {
            await this.attach(client);
            return client.backfill(storeConversationId(chatId), pages);
        });
    }

    /** Runs one sync now (or joins the running one). */
    syncNow(): Promise<void> {
        if (this.syncing) {this.syncAgain = true; return this.syncing;}
        const client = this.client;
        if (!client || this.disposed) {return Promise.resolve();}
        const generation = this.generation;
        this.syncing = (async () => {
            try {
                await this.call(async c => {
                    await this.attach(c);
                    const report = await c.syncStore();
                    this.lastSyncAt = Date.now();
                    try { this.store?.enforceRetention(); } catch { /* retention runs again next sync */ }
                    if (generation === this.generation && client === this.client && (report.conversations > 0 || report.messages > 0)) {
                        this.emit({ kind: 'reconcile', reason: 'synced' });
                    }
                });
            } catch (error) {
                const code = error instanceof TeamsOperationError ? error.code : 'unknown';
                getLogger().warn(LogCategory.AI, `[Teams chats] local store sync failed (${code})`);
            } finally {
                this.syncing = undefined;
                if (this.syncAgain) {
                    this.syncAgain = false;
                    this.requestSync('soon');
                }
            }
        })();
        return this.syncing;
    }

    setMuted(chatId: string, muted: boolean): void {
        const set = new Set(this.settings.muted);
        if (muted) {set.add(chatId);} else {set.delete(chatId);}
        this.settings = { ...this.settings, muted: [...set] };
        this.saveSettings();
        if (this.client?.isWatching) {this.client.setChatMuted(chatId, muted);}
    }

    setPolicy(policy: Pick<TeamsChatsSettings, 'groups' | 'doNotDisturb'>): void {
        this.settings = { ...this.settings, ...policy };
        this.saveSettings();
        if (this.client?.isWatching) {this.client.setNotifyPolicy(this.nativePolicy());}
    }

    viewed(chatId: string): void {
        if (this.client?.isWatching) {this.client.chatViewed(chatId);}
    }

    /** Adds a live-event subscriber; the first one starts the shared watch, the last one stops it. */
    subscribe(listener: (event: TeamsChatsEvent) => void): () => void {
        this.subscribers.add(listener);
        if (this.subscribers.size === 1) {this.startWatch();}
        return () => {
            if (!this.subscribers.delete(listener) || this.subscribers.size > 0) {return;}
            clearTimeout(this.retryTimer);
            clearInterval(this.periodicTimer);
            this.periodicTimer = undefined;
            this.generation++;
            this.client?.unwatch();
        };
    }

    dispose(): void {
        this.disposed = true;
        this.unsubscribeRegion();
        clearTimeout(this.retryTimer);
        clearTimeout(this.syncTimer);
        clearInterval(this.periodicTimer);
        this.generation++;
        this.subscribers.clear();
        this.client?.dispose();
        this.client = undefined;
        this.cursors.dispose();
        try { this.store?.close(); } catch { /* already closed */ }
        this.store = null;
    }

    /**
     * Turns Messages on or off. Off drops the client, its live watch and
     * store syncs, so nothing talks to Teams until it is turned on again.
     */
    setEnabled(enabled: boolean): void {
        if (this.disposed || enabled === this.enabled) {return;}
        this.enabled = enabled;
        this.configure();
    }

    private configure(): void {
        if (this.disposed) {return;}
        const region = this.enabled ? this.options.teams.getIc3Region() : null;
        clearTimeout(this.retryTimer);
        this.generation++;
        this.client?.dispose();
        this.cursors.clear();
        clearTimeout(this.syncTimer);
        clearInterval(this.periodicTimer);
        this.periodicTimer = undefined;
        this.lastSyncAt = 0;
        this.account = undefined;
        this.lastError = undefined;
        this.client = region ? (this.options.createClient ?? (options => new Ic3ChatClient(options)))({ region }) : undefined;
        if (!this.enabled) {
            this.lastError = 'Messages is turned off in Admin > Teams.';
        } else if (!region) {
            this.lastError = 'Set the Teams IC3 region in Admin > Teams to see your chats.';
        }
        this.setState(region ? 'ready' : 'not-configured', true);
        if (this.client && this.subscribers.size > 0) {this.startWatch();}
    }

    /**
     * With no region set, finds the user's: the first region whose chat list
     * loads with the existing Teams sign-in is saved, so nothing needs
     * filling in. Stops at a missing sign-in; a status read tries again later.
     * Runs only when someone asks for Messages' status, never at server
     * start, so a server that doesn't use Teams never reaches it.
     */
    private detectRegion(): void {
        const adopt = this.options.teams.adoptIc3Region?.bind(this.options.teams);
        if (!adopt || this.detecting || this.disposed) {return;}
        const generation = this.generation;
        this.detecting = (async () => {
            this.lastError = 'Finding your Teams region…';
            this.emit({ kind: 'status', state: this.state });
            let signedOut = false;
            for (const region of REGIONS) {
                if (generation !== this.generation || this.disposed) {return;}
                const client = (this.options.createClient ?? (options => new Ic3ChatClient(options)))({ region });
                try {
                    await client.listChats(undefined, AbortSignal.timeout(DETECT_TIMEOUT_MS));
                    if (generation !== this.generation || this.disposed) {return;}
                    getLogger().info(LogCategory.AI, `[Teams chats] found the Teams region: ${region}`);
                    adopt(region);
                    return;
                } catch (error) {
                    if (error instanceof TeamsOperationError && error.code === 'authentication') { signedOut = true; break; }
                } finally {
                    client.dispose();
                }
            }
            if (generation !== this.generation || this.disposed) {return;}
            this.lastError = signedOut
                ? 'Sign in to Teams with the Azure CLI (az login) on the server, then reopen Messages.'
                : 'Could not find your Teams region. Set the Teams IC3 region in Admin > Teams to see your chats.';
            this.emit({ kind: 'status', state: this.state });
        })().finally(() => { this.detecting = undefined; this.detectedAt = Date.now(); });
    }

    private startWatch(): void {
        const client = this.client;
        if (!client || this.disposed) {return;}
        const generation = ++this.generation;
        const current = () => generation === this.generation && client === this.client;
        void this.call(async c => {
            if (!this.account) {
                const account = await c.account();
                this.account = { userId: account.userId, displayName: account.displayName };
            }
            await this.attach(c);
            await c.watch(this.nativePolicy(), event => {
                if (!current()) {return;}
                if (event.kind === 'stopped') {
                    getLogger().info(LogCategory.AI, `[Teams chats] live watch stopped: ${event.reason}`);
                    this.emit({ kind: 'reconcile', reason: 'restarting' });
                    this.scheduleRetry(generation);
                    return;
                }
                this.retryDelay = this.options.retryDelayMs ?? 5_000;
                // The store already has live messages; a reconcile or a change hint means it missed some.
                if (event.kind === 'reconcile' || event.kind === 'changed') {this.requestSync('soon');}
                this.emit(event);
            });
            if (!current()) {return;}
            for (const chatId of this.settings.muted) {c.setChatMuted(chatId, true);}
            if (this.openStore()) {
                this.requestSync('soon');
                clearInterval(this.periodicTimer);
                this.periodicTimer = setInterval(() => this.requestSync('soon'), PERIODIC_SYNC_MS);
                this.periodicTimer.unref?.();
            }
        }).catch(error => {
            if (!current()) {return;}
            const code = error instanceof TeamsOperationError ? error.code : 'unknown';
            getLogger().warn(LogCategory.AI, `[Teams chats] live watch failed to start (${code})`);
            this.scheduleRetry(generation);
        });
    }

    /** The local store, opened on first use; `null` when it can't be opened. */
    private openStore(): TeamsChatsStore | null {
        if (this.store !== undefined || this.disposed) {return this.store ?? null;}
        const open = this.options.openStore === undefined
            ? (directory: string) => new MessageStore({ directory })
            : this.options.openStore;
        if (!open) {return this.store = null;}
        try {
            this.store = open(path.join(this.options.dataDir, 'messaging', 'store'));
        } catch (error) {
            getLogger().warn(LogCategory.AI, `[Teams chats] local message store unavailable (${(error as { code?: string }).code ?? 'unknown'})`);
            this.store = null;
        }
        return this.store;
    }

    /** Attaches the store to the client's session and remembers whose chats it holds. */
    private async attach(client: TeamsChatClient): Promise<void> {
        const store = this.openStore();
        if (!store) {return;}
        const account = await client.attachStore(store as MessageStore);
        const saved = this.settings.storeAccount;
        if (saved?.provider !== account.provider || saved.userId !== account.userId) {
            this.settings = { ...this.settings, storeAccount: { provider: account.provider, userId: account.userId } };
            this.saveSettings();
        }
    }

    private scheduleRetry(generation: number): void {
        if (generation !== this.generation || this.subscribers.size === 0 || this.disposed) {return;}
        clearTimeout(this.retryTimer);
        const delay = this.retryDelay;
        this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS);
        this.retryTimer = setTimeout(() => {
            if (generation === this.generation && this.subscribers.size > 0) {this.startWatch();}
        }, delay);
        this.retryTimer.unref?.();
    }

    private setState(state: TeamsChatsState, force = false): void {
        if (state === 'ready') {this.lastError = this.client ? undefined : this.lastError;}
        if (!force && state === this.state) {return;}
        this.state = state;
        this.emit({ kind: 'status', state });
    }

    private emit(event: TeamsChatsEvent): void {
        for (const listener of [...this.subscribers]) {
            try { listener(event); } catch { /* one subscriber never stops the others */ }
        }
    }

    private nativePolicy(): TeamsIc3NotifyPolicy {
        return { groups: this.settings.groups, doNotDisturb: this.settings.doNotDisturb };
    }

    private settingsPath(): string {
        return path.join(this.options.dataDir, 'messaging', 'teams-chats.json');
    }

    private loadSettings(): TeamsChatsSettings {
        const fallback: TeamsChatsSettings = { groups: 'mentionsAndReplies', doNotDisturb: false, muted: [] };
        try {
            const raw = JSON.parse(fs.readFileSync(this.settingsPath(), 'utf8')) as Partial<TeamsChatsSettings>;
            return {
                groups: raw.groups === 'all' || raw.groups === 'off' ? raw.groups : 'mentionsAndReplies',
                doNotDisturb: raw.doNotDisturb === true,
                muted: Array.isArray(raw.muted) ? raw.muted.filter((id): id is string => typeof id === 'string') : [],
                storeAccount: raw.storeAccount && typeof raw.storeAccount.provider === 'string' && typeof raw.storeAccount.userId === 'string'
                    ? { provider: raw.storeAccount.provider, userId: raw.storeAccount.userId } : undefined,
            };
        } catch {
            return fallback;
        }
    }

    private saveSettings(): void {
        const file = this.settingsPath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2));
        fs.renameSync(tmp, file);
    }
}

/** The store's id for an IC3 chat id: `chat/` plus the id with every non-alphanumeric byte percent-encoded. */
export function storeConversationId(chatId: string): string {
    return `chat/${Array.from(new TextEncoder().encode(chatId), byte => {
        const c = String.fromCharCode(byte);
        return /[A-Za-z0-9]/.test(c) ? c : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }).join('')}`;
}

/** The IC3 chat id for a store conversation id; `undefined` for channels, threads or malformed ids. */
export function chatIdFromStore(conversationId: string): string | undefined {
    if (!conversationId.startsWith('chat/')) {return undefined;}
    try {
        const id = decodeURIComponent(conversationId.slice('chat/'.length));
        return id || undefined;
    } catch {
        return undefined;
    }
}

/** True when a store account and a Teams user id name the same user (store ids may carry an `8:orgid:` prefix). */
function sameUser(account: StoreAccount, userId: string): boolean {
    return account.userId === userId || account.userId.endsWith(`:${userId}`) || userId.endsWith(`:${account.userId}`);
}
